/**
 * 訪問割当て自動化の実行処理（読込 → ステップ1（①）→ ステップ2（②・照合・確定判断））。
 * 管理画面の「ZEST CSVから自動作成」（tRPC の prepareFromCsv / autoAssignStep1 / autoAssignStep2）と、
 * 毎日19:40の自動取込（visitAutoImport.ts）の両方がこの関数を使う。
 * 画面は Gemini の待ち時間で通信が切れないよう①と②を別々のリクエストで呼ぶが、中身は同じ関数。
 *
 * DB・Gemini は deps で受け取る（テストで差し替えるため）。
 */
import { analyzeZestCsv, type ZestCsvAnalysis } from "../shared/zestCsv";
import { annotateVisitRoles } from "../shared/visitAssignChecks";
import type { RunLogEntry } from "../shared/visitAutoAssignRun";
import {
  buildSourceMessage,
  evaluateAutoAssignAnswer,
  fillPromptDates,
  finalizeAutoAssign,
  findVisitAssignPrompts,
  prepareCsvForAutoAssign,
  VISIT_ASSIGN_MODEL,
  type AssignPayload,
  type GeminiTurn,
} from "./visitAutoAssign";

type PromptRow = Parameters<typeof findVisitAssignPrompts>[0][number];

export type AutoAssignDeps = {
  getSharedPrompts: () => Promise<PromptRow[]>;
  callGemini: (turns: GeminiTurn[]) => Promise<string>;
  getStaff: () => Promise<Array<{ id: number; name: string | null }>>;
  getPatients: () => Promise<Array<{ id: number; name: string; team: string | null; active?: number | null }>>;
  getAutoConfirm: () => Promise<boolean>;
  replaceAssignments: (
    payload: AssignPayload,
    assignedBy: { id: number; name: string },
  ) => Promise<{ insertedCount: number; userCount: number }>;
  addRunLog: (entry: RunLogEntry) => Promise<void>;
  saveVisitDays: (dates: ZestCsvAnalysis["dates"], todayKey: string) => Promise<void>;
  isHoliday?: (year: number, month: number, day: number) => boolean;
  /** 確定したとき（画面の再読込通知） */
  onConfirmed?: () => void;
};

/** 読込：CSVを解析し、ZESTの列が揃っていれば訪問日として保存（20:00リマインド・対象日の初期値に使う） */
export async function loadZestCsvForAutoAssign(
  deps: Pick<AutoAssignDeps, "saveVisitDays" | "isHoliday">,
  bytes: Uint8Array,
  todayKey: string,
): Promise<ZestCsvAnalysis> {
  const { analysis } = analyzeZestCsv(bytes, { todayKey, isHoliday: deps.isHoliday });
  if (analysis.missingColumns.length === 0) {
    await deps.saveVisitDays(analysis.dates, todayKey).catch((e) =>
      console.error("[VisitAssign] 訪問日の保存に失敗:", e),
    );
  }
  return analysis;
}

function firstTurn(sourceCsv: string, prompt1Body: string, todayKey: string, targetDate: string): GeminiTurn {
  return { role: "user", text: buildSourceMessage(sourceCsv, fillPromptDates(prompt1Body, todayKey, targetDate)) };
}

/** ステップ1：CSVをソースにして共有プロンプト①を実行 */
export async function runAutoAssignStep1(
  deps: Pick<AutoAssignDeps, "getSharedPrompts" | "callGemini">,
  input: { bytes: Uint8Array; todayKey: string; targetDate: string },
) {
  const prepared = prepareCsvForAutoAssign(input.bytes, input.todayKey, input.targetDate);
  const { prompt1, prompt2 } = findVisitAssignPrompts(await deps.getSharedPrompts());
  const startedAt = Date.now();
  const answer1 = await deps.callGemini([firstTurn(prepared.sourceCsv, prompt1.body, input.todayKey, input.targetDate)]);
  console.log(
    `[VisitAutoAssign] step1 ${input.targetDate} rows=${prepared.sourceRowCount} model=${VISIT_ASSIGN_MODEL} ${Date.now() - startedAt}ms`,
  );
  return {
    answer1,
    prompt1Title: prompt1.title,
    prompt2Title: prompt2.title,
    sourceRowCount: prepared.sourceRowCount,
    model: VISIT_ASSIGN_MODEL,
  };
}

/**
 * ステップ2：①の回答に続けて②（ダブルチェック）を実行し、解析・マスタ照合・CSV照合を行い、
 * 「自動確定する」がオンで問題0件のときだけ確定（上書き保存）する。結果は実行記録に残す。
 */
export async function runAutoAssignStep2(
  deps: AutoAssignDeps,
  input: {
    bytes: Uint8Array;
    todayKey: string;
    targetDate: string;
    answer1: string;
    ranBy?: string;
    assignedBy: { id: number; name: string };
  },
) {
  const prepared = prepareCsvForAutoAssign(input.bytes, input.todayKey, input.targetDate);
  const { prompt1, prompt2 } = findVisitAssignPrompts(await deps.getSharedPrompts());
  const startedAt = Date.now();
  const answer2 = await deps.callGemini([
    firstTurn(prepared.sourceCsv, prompt1.body, input.todayKey, input.targetDate),
    { role: "model", text: input.answer1 },
    { role: "user", text: prompt2.body },
  ]);

  const [staff, patients] = await Promise.all([deps.getStaff(), deps.getPatients()]);
  const { parsed, preview, expected, problems, corrections } = evaluateAutoAssignAnswer({
    prepared,
    targetDate: input.targetDate,
    answer1: input.answer1,
    answer2,
    staff,
    patients,
  });

  // 確定するかどうかはサーバーの設定で決める。問題が1件でもあれば、自動確定がオンでも確定しない
  const autoConfirm = await deps.getAutoConfirm();
  const { decision, result, logEntry } = await finalizeAutoAssign({
    targetDate: input.targetDate,
    autoConfirm,
    problems,
    corrections,
    preview,
    ranBy: input.ranBy,
    assign: (payload) => deps.replaceAssignments(payload, input.assignedBy),
  });
  if (result) deps.onConfirmed?.();
  await deps.addRunLog(logEntry).catch((e) => console.error("[VisitAutoAssign] 実行記録の保存に失敗:", e));
  console.log(
    `[VisitAutoAssign] step2 ${input.targetDate} staff=${preview.stats.totalUsers} visits=${preview.stats.totalVisits} ` +
      `problems=${problems.length} corrected=${corrections.length} decision=${decision}${result ? ` inserted=${result.insertedCount}` : ""} ${Date.now() - startedAt}ms`,
  );
  return {
    answer2,
    preview,
    decision,
    autoConfirm,
    result,
    logEntry,
    /** preview.assignments と同じ形で、各行がCSV上の「担当」か「同行」か（CSVにない行は null） */
    previewRoles: annotateVisitRoles(expected, parsed.assignments),
    problems,
    /** 次回訪問をCSVの値に直した件（preview は直したあとの値） */
    corrections,
    expectedStats: {
      staffCount: expected.assignments.length,
      visitCount: expected.assignments.reduce((n, a) => n + a.visits.length, 0),
      mainCount: expected.assignments.reduce((n, a) => n + a.visits.filter((v) => v.role === "main").length, 0),
      companionCount: expected.assignments.reduce(
        (n, a) => n + a.visits.filter((v) => v.role === "companion").length,
        0,
      ),
    },
  };
}

/** ①→②を続けて実行する（自動取込用。画面と同じステップ関数を順に呼ぶだけ） */
export async function runAutoAssignAll(
  deps: AutoAssignDeps,
  input: { bytes: Uint8Array; todayKey: string; targetDate: string; ranBy?: string; assignedBy: { id: number; name: string } },
) {
  const r1 = await runAutoAssignStep1(deps, input);
  const r2 = await runAutoAssignStep2(deps, { ...input, answer1: r1.answer1 });
  return { ...r1, ...r2 };
}
