/**
 * 訪問割当て自動化：「自動確定する」の設定と実行記録（サーバーの app_settings に保存。全端末共通）
 * 実行記録には利用者・職員の氏名を残さない（件数と止まった理由の種類だけ）。
 */
import type { CheckProblem } from "./visitAssignChecks";

export const AUTO_CONFIRM_SETTING_KEY = "visit_assign_auto_confirm";
export const RUN_LOG_SETTING_KEY = "visit_assign_run_log";
export const RUN_LOG_MAX = 60;

/** 設定値 → 自動確定するか。未設定（初回）はオン */
export function parseAutoConfirm(raw: string | null | undefined): boolean {
  return raw !== "false";
}

export type AutoAssignDecision = "confirm" | "stop" | "trial";

/**
 * 確定するかどうかの判断。問題が1件でもあれば、自動確定がオンでも止める。
 */
export function decideAutoAssign(autoConfirm: boolean, problems: ReadonlyArray<unknown>): AutoAssignDecision {
  if (problems.length > 0) return autoConfirm ? "stop" : "trial";
  return autoConfirm ? "confirm" : "trial";
}

export const PROBLEM_KIND_LABELS: Record<CheckProblem["kind"], string> = {
  csv_unassigned: "ZESTで担当職員が未設定",
  csv_missing_start: "開始時刻が空欄",
  csv_companion2: "同行職員2あり",
  ai_mentions_unassigned: "回答に未割当ての記載",
  ai_empty: "回答を読み取れない",
  unparsed_line: "解析できない行",
  unmatched_user: "職員がダッシュボードにいない",
  unmatched_patient: "利用者がダッシュボードにいない",
  missing_staff: "職員の抜け（CSVとの差）",
  extra_staff: "余分な職員（CSVとの差）",
  missing_visit: "訪問の抜け（CSVとの差）",
  extra_visit: "余分な訪問（CSVとの差）",
  next_visit_mismatch: "次回訪問の違い（CSVとの差）",
  order_mismatch: "訪問順の違い（CSVとの差）",
};

export type RunReason = { kind: string; label: string; count: number };

/** 問題を種類ごとに数える（氏名は含めない） */
export function summarizeProblems(problems: ReadonlyArray<Pick<CheckProblem, "kind">>): RunReason[] {
  const counts = new Map<string, number>();
  for (const p of problems) counts.set(p.kind, (counts.get(p.kind) ?? 0) + 1);
  return Array.from(counts.entries()).map(([kind, count]) => ({
    kind,
    label: PROBLEM_KIND_LABELS[kind as CheckProblem["kind"]] ?? kind,
    count,
  }));
}

export type RunLogEntry = {
  /** 対象日 YYYY-MM-DD */
  date: string;
  /** 実行日時（ISO） */
  ranAt: string;
  /** confirmed=確定した / stopped=問題ありで止めた / trial=試行モード（確定しない） / error=エラーで止まった */
  outcome: "confirmed" | "stopped" | "trial" | "error";
  /** 実行時の「自動確定する」 */
  autoConfirm: boolean;
  /** AIの回答（②）の職員数・訪問行数 */
  staffCount: number;
  visitCount: number;
  /** 確定した件数（outcome=confirmed のとき） */
  insertedCount?: number;
  problemCount: number;
  reasons: RunReason[];
  /** outcome=error のときのエラー内容（短く切る） */
  error?: string;
  ranBy?: string;
};

export function parseRunLog(raw: string | null | undefined): RunLogEntry[] {
  if (!raw) return [];
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? (v as RunLogEntry[]) : [];
  } catch {
    return [];
  }
}

/** 新しい記録を先頭に追加し、新しい順に最大 RUN_LOG_MAX 件残す */
export function appendRunLog(prev: RunLogEntry[], entry: RunLogEntry, max = RUN_LOG_MAX): RunLogEntry[] {
  return [entry, ...prev].sort((a, b) => b.ranAt.localeCompare(a.ranAt)).slice(0, max);
}

/** 画面表示用の一行説明 */
export function describeRunOutcome(e: RunLogEntry): string {
  switch (e.outcome) {
    case "confirmed":
      return `確定しました（${e.staffCount}名・${e.insertedCount ?? e.visitCount}件）`;
    case "stopped":
      return `止めました：${e.reasons.map((r) => `${r.label}${r.count}件`).join("、")}`;
    case "trial":
      return e.problemCount > 0
        ? `試行（確定せず）：問題${e.problemCount}件（${e.reasons.map((r) => `${r.label}${r.count}件`).join("、")}）`
        : `試行（確定せず）：問題なし（${e.staffCount}名・${e.visitCount}件）`;
    case "error":
      return `エラーで止まりました：${e.error ?? "不明なエラー"}`;
  }
}
