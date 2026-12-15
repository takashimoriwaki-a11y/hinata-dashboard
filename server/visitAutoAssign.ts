/**
 * ZEST CSV → 共有プロンプト①②（Gemini）→ 解析 → CSV照合 の自動割当て処理（サーバー側）
 * NotebookLM で「ソースにCSVを追加 → ①を実行 → 続けて②を実行」していたのと同じ会話構造で Gemini を呼ぶ。
 */
import { ENV } from "./_core/env";
import {
  analyzeZestCsv,
  extractZestVisits,
  resolveZestColumns,
  ZEST_COLUMNS,
  ZestCsvError,
  type ZestVisit,
} from "../shared/zestCsv";

import {
  matchAssignments,
  parseAssignmentText,
  type MatchStats,
  type ParsedAssignment,
} from "../shared/visitAssignParser";
import {
  applyCsvNextVisits,
  computeExpectedAssignments,
  runAssignmentChecks,
  type CheckProblem,
  type NextVisitCorrection,
} from "../shared/visitAssignChecks";
import {
  decideAutoAssign,
  problemDetails,
  RUN_LOG_DETAILS_MAX,
  summarizeProblems,
  type AutoAssignDecision,
  type RunLogEntry,
} from "../shared/visitAutoAssignRun";

export const VISIT_ASSIGN_MODEL = process.env.VISIT_ASSIGN_GEMINI_MODEL || "gemini-2.5-pro";

type PromptRow = { id: number; title: string; body: string; sortOrder: number; updatedAt: Date | string | null };

/**
 * 共有プロンプトからタイトルで①②を探す。
 * ①：タイトルに「①」と「スケジュール割り当て（割当て）」を含み、「ダブルチェック」を含まない
 * ②：タイトルに「②」と「ダブルチェック」を含む
 */
export function findVisitAssignPrompts(prompts: PromptRow[]): { prompt1: PromptRow; prompt2: PromptRow } {
  const isSchedule = (t: string) => /スケジュール割り?当/.test(t);
  const pick = (cands: PromptRow[], label: string) => {
    if (cands.length === 0) {
      throw new ZestCsvError(`共有プロンプト「${label}」が見つかりません（タイトルを確認してください）`);
    }
    return [...cands].sort((a, b) => a.sortOrder - b.sortOrder || a.id - b.id)[0];
  };
  const prompt1 = pick(
    prompts.filter((p) => p.title.includes("①") && isSchedule(p.title) && !p.title.includes("ダブルチェック")),
    "①スケジュール割り当て",
  );
  const prompt2 = pick(
    prompts.filter((p) => p.title.includes("②") && p.title.includes("ダブルチェック")),
    "②スケジュール割り当て（ダブルチェック）",
  );
  return { prompt1, prompt2 };
}

function jpDate(key: string): string {
  const [y, m, d] = key.split("-").map(Number);
  return `${y}年${m}月${d}日`;
}

/** プロンプト①の「基準とする日付」に今日・対象日を書き込む。行が見つからなければ先頭に追記する */
export function fillPromptDates(body: string, todayKey: string, targetDate: string): string {
  let filled = body;
  let hits = 0;
  filled = filled.replace(/^(\s*[・･]?\s*今日の日付\s*[:：]).*$/m, (_, p1) => {
    hits++;
    return `${p1}【${jpDate(todayKey)}】`;
  });
  filled = filled.replace(/^(\s*[・･]?\s*明日の日付.*?[:：]).*$/m, (_, p1) => {
    hits++;
    return `${p1}【${jpDate(targetDate)}】（CSVの日付列では ${targetDate}）`;
  });
  if (hits < 2) {
    filled =
      `# 基準とする日付（システム指定）\n・今日の日付：【${jpDate(todayKey)}】\n` +
      `・対象日：【${jpDate(targetDate)}】（CSVの日付列では ${targetDate}）\n\n` +
      filled;
  }
  return filled;
}

function csvEscape(s: string): string {
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export type PreparedCsv = {
  todayKey: string;
  targetDate: string;
  visits: ZestVisit[];
  /** Gemini に渡すCSV（プロンプトで使う列だけ・対象日以降・一般予定とキャンセル行を除いたもの） */
  sourceCsv: string;
  sourceRowCount: number;
};

/** CSVを読み、ZESTの列が揃っているか確認し、Geminiに渡すソースを作る */
export function prepareCsvForAutoAssign(bytes: Uint8Array, todayKey: string, targetDate: string): PreparedCsv {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(targetDate)) throw new ZestCsvError("対象日の形式が正しくありません");
  if (targetDate <= todayKey) throw new ZestCsvError("対象日は明日以降を指定してください");

  const { analysis, rows } = analyzeZestCsv(bytes, { todayKey });
  if (analysis.dateColumn.headerRowIndex == null) throw new ZestCsvError("CSVの見出し行が見つかりません");
  const header = rows[analysis.dateColumn.headerRowIndex];
  const { columns, missing } = resolveZestColumns(header);
  if (missing.length > 0) {
    throw new ZestCsvError(`ZESTのCSVに必要な列がありません：${missing.join("、")}`);
  }
  if (!analysis.dates.some((d) => d.date === targetDate && d.count > 0)) {
    throw new ZestCsvError(`CSVに ${targetDate} の訪問がありません`);
  }

  const visits = extractZestVisits(rows, analysis.dateColumn.headerRowIndex, columns, todayKey);

  // ソースCSV：プロンプト①が参照する列のみ。対象日以降の有効な訪問だけに絞り、AIの取り違えの余地を減らす
  const keys = Object.keys(ZEST_COLUMNS) as Array<keyof typeof ZEST_COLUMNS>;
  const dateByLine = new Map(visits.filter((v) => !v.cancelled && v.date >= targetDate).map((v) => [v.line, v.date]));
  const out: string[] = [keys.map((k) => ZEST_COLUMNS[k]).join(",")];
  for (let i = analysis.dateColumn.headerRowIndex + 1; i < rows.length; i++) {
    const date = dateByLine.get(i + 1);
    if (!date) continue;
    const r = rows[i];
    out.push(
      keys
        .map((k) => {
          const raw = (r[columns[k]!] ?? "").trim();
          if (k === "date") return date; // YYYY-MM-DD にそろえる
          return csvEscape(raw);
        })
        .join(","),
    );
  }

  return { todayKey, targetDate, visits, sourceCsv: out.join("\n"), sourceRowCount: out.length - 1 };
}

const SYSTEM_INSTRUCTION = `あなたは訪問看護ステーションのスケジュール解析AIです。
ユーザーの最初のメッセージに「ソース」としてZESTのスケジュールCSVが添付されています。
回答は必ずこのソースだけを根拠にしてください。ソースにない人名・日付・時刻を作ってはいけません。
指示された出力フォーマット以外の文章（挨拶・説明・注釈・引用番号）は出力しないでください。`;

export type GeminiTurn = { role: "user" | "model"; text: string };

export function buildSourceMessage(sourceCsv: string, prompt1Body: string): string {
  return `【ソース：ZESTスケジュールCSV】\n\`\`\`csv\n${sourceCsv}\n\`\`\`\n\n${prompt1Body}`;
}

export async function callGemini(turns: GeminiTurn[]): Promise<string> {
  if (!ENV.geminiApiKey) throw new Error("GEMINI_API_KEY is not configured");
  const { GoogleGenAI } = await import("@google/genai");
  const ai = new GoogleGenAI({ apiKey: ENV.geminiApiKey });
  const result = await ai.models.generateContent({
    model: VISIT_ASSIGN_MODEL,
    contents: turns.map((t) => ({ role: t.role, parts: [{ text: t.text }] })),
    config: {
      systemInstruction: SYSTEM_INSTRUCTION,
      temperature: 0,
    },
  });
  const text = (result.text ?? "").trim();
  if (!text) throw new Error("Geminiから空の回答が返りました");
  return text;
}

// ===== ②の回答のチェックと、確定するかどうかの判断 =====

/**
 * ②の回答を解析し、マスタ照合・CSVから計算した正解との突き合わせを行う（Geminiは呼ばない）。
 * 次回訪問日時はCSVから計算した値を正とする。AIと違っても止めず、preview（＝確定データ）をCSVの値にして corrections に残す。
 */
export function evaluateAutoAssignAnswer(input: {
  prepared: Pick<PreparedCsv, "visits">;
  targetDate: string;
  answer1: string;
  answer2: string;
  staff: Array<{ id: number; name: string | null }>;
  patients: Array<{ id: number; name: string; team: string | null; active?: number | null }>;
}) {
  const parsed = parseAssignmentText(input.answer2, input.targetDate);
  const expected = computeExpectedAssignments(input.prepared.visits, input.targetDate);
  const { assignments, corrections } = applyCsvNextVisits(expected, parsed.assignments);
  const preview = matchAssignments(assignments, input.staff, input.patients);
  const problems = runAssignmentChecks({
    targetDate: input.targetDate,
    expected,
    aiAssignments: assignments,
    unparsedLines: parsed.unparsedLines,
    answerTexts: [
      { label: "①", text: input.answer1 },
      { label: "②", text: input.answer2 },
    ],
    matchStats: preview.stats,
    unmatchedUserNames: preview.assignments.filter((a) => !a.matched).map((a) => a.userName),
    unmatchedPatientNames: preview.assignments.flatMap((a) =>
      a.visits.filter((v) => !v.matched).map((v) => `${v.patientName}（${a.userName}）`),
    ),
  });
  return { parsed, preview, expected, problems, corrections };
}

export type AssignPayload = {
  date: string;
  assignments: Array<{
    userId: number;
    userName: string;
    visits: ParsedAssignment["visits"];
  }>;
};

/**
 * 「自動確定する」と問題の件数から、確定する／止める／試行（確定しない）を決め、確定するときだけ assign を呼ぶ。
 * 結果は実行記録（RunLogEntry）として返す。問題が1件でもあれば、自動確定がオンでも assign は呼ばない。
 */
export async function finalizeAutoAssign(input: {
  targetDate: string;
  autoConfirm: boolean;
  problems: CheckProblem[];
  /** 次回訪問をCSVの値に直した件（止める理由にはしない。実行記録に残すだけ） */
  corrections: NextVisitCorrection[];
  preview: { assignments: ParsedAssignment[]; stats: MatchStats };
  assign: (payload: AssignPayload) => Promise<{ insertedCount: number; userCount: number }>;
  now?: Date;
  ranBy?: string;
}): Promise<{
  decision: AutoAssignDecision;
  result: { insertedCount: number; userCount: number } | null;
  logEntry: RunLogEntry;
}> {
  const decision = decideAutoAssign(input.autoConfirm, input.problems);
  // 詳細は止めた理由を先に、補正を後に並べる（上限を超えたら補正から省く）
  const detailItems = [...input.problems, ...input.corrections];
  const base = {
    date: input.targetDate,
    ranAt: (input.now ?? new Date()).toISOString(),
    autoConfirm: input.autoConfirm,
    staffCount: input.preview.stats.totalUsers,
    visitCount: input.preview.stats.totalVisits,
    problemCount: input.problems.length,
    reasons: summarizeProblems(input.problems),
    ...(input.corrections.length > 0 ? { nextVisitCorrectedCount: input.corrections.length } : {}),
    ...(detailItems.length > 0 ? { details: problemDetails(detailItems) } : {}),
    ...(detailItems.length > RUN_LOG_DETAILS_MAX ? { detailsOmitted: detailItems.length - RUN_LOG_DETAILS_MAX } : {}),
    ...(input.ranBy ? { ranBy: input.ranBy } : {}),
  };
  if (decision !== "confirm") {
    return { decision, result: null, logEntry: { ...base, outcome: decision === "stop" ? "stopped" : "trial" } };
  }
  // 問題0件なら未マッチの職員はいないが、念のため userId のない職員は保存しない
  const assignments = input.preview.assignments
    .filter((a): a is ParsedAssignment & { userId: number } => a.userId !== null)
    .map((a) => ({ userId: a.userId, userName: a.userName, visits: a.visits }));
  const result = await input.assign({ date: input.targetDate, assignments });
  return { decision, result, logEntry: { ...base, outcome: "confirmed", insertedCount: result.insertedCount } };
}
