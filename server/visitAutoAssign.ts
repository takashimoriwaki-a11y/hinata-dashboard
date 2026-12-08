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
