/**
 * 訪問割当て自動化：「自動確定する」の設定と実行記録（サーバーの app_settings に保存。全端末共通）
 * 実行記録の reasons（Chat にも使う）には氏名を入れない（件数と止まった理由の種類だけ）。
 * 問題ごとの詳細（details）には利用者・職員の氏名が入る。管理画面（管理者）だけに返し、
 * Chat・サーバーログには出さない。受信CSVと同じく7日を過ぎた記録からは消す。
 */
import type { CheckProblem, CheckProblemDetail, NextVisitCorrection } from "./visitAssignChecks";

export const AUTO_CONFIRM_SETTING_KEY = "visit_assign_auto_confirm";
export const RUN_LOG_SETTING_KEY = "visit_assign_run_log";
export const RUN_LOG_MAX = 60;
/** 1回の実行で残す詳細の上限（app_settings が大きくなりすぎないように） */
export const RUN_LOG_DETAILS_MAX = 50;
/** 詳細（氏名を含む）を残す日数。受信CSVの保存期間と同じ */
export const RUN_LOG_DETAILS_RETENTION_DAYS = 7;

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

/** 次回訪問の補正（止める理由ではない）の表示名 */
export const NEXT_VISIT_CORRECTED_LABEL = "補正：次回訪問をCSVの値に直した";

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

/** 問題1件の詳細（画面用。氏名を含む） */
export type RunProblemDetail = CheckProblemDetail & {
  kind: string;
  label: string;
  /** 照合処理が出した説明文 */
  message: string;
};

/** 問題・次回訪問の補正 → 実行記録に残す詳細（上限 RUN_LOG_DETAILS_MAX 件） */
export function problemDetails(
  problems: ReadonlyArray<Pick<CheckProblem | NextVisitCorrection, "kind" | "message" | "detail">>,
  max = RUN_LOG_DETAILS_MAX,
): RunProblemDetail[] {
  return problems.slice(0, max).map((p) => ({
    kind: p.kind,
    label: p.kind === "next_visit_corrected" ? NEXT_VISIT_CORRECTED_LABEL : (PROBLEM_KIND_LABELS[p.kind] ?? p.kind),
    message: p.message,
    ...(p.detail ?? {}),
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
  /** AIの次回訪問がCSVと違い、CSVの値に直した件数（0件なら入れない） */
  nextVisitCorrectedCount?: number;
  /** 問題と次回訪問の補正の詳細（氏名を含む。管理画面だけに出す。7日を過ぎたら消す） */
  details?: RunProblemDetail[];
  /** 詳細が多すぎて省いた件数 */
  detailsOmitted?: number;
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

/** 氏名を含む詳細を、保存期間（7日）を過ぎた記録から消す */
export function dropOldRunLogDetails(log: RunLogEntry[], nowMs: number): RunLogEntry[] {
  const limit = nowMs - RUN_LOG_DETAILS_RETENTION_DAYS * 24 * 60 * 60 * 1000;
  return log.map((e) => {
    if (!e.details || Date.parse(e.ranAt) >= limit) return e;
    const { details: _d, detailsOmitted: _o, ...rest } = e;
    return rest;
  });
}

/** 新しい記録を先頭に追加し、新しい順に最大 RUN_LOG_MAX 件残す（古い記録の詳細は消す） */
export function appendRunLog(
  prev: RunLogEntry[],
  entry: RunLogEntry,
  max = RUN_LOG_MAX,
  nowMs = Date.now(),
): RunLogEntry[] {
  return dropOldRunLogDetails([entry, ...prev].sort((a, b) => b.ranAt.localeCompare(a.ranAt)).slice(0, max), nowMs);
}

/** 画面表示用の一行説明 */
export function describeRunOutcome(e: RunLogEntry): string {
  const corrected = e.nextVisitCorrectedCount ? `／次回訪問補正${e.nextVisitCorrectedCount}件` : "";
  switch (e.outcome) {
    case "confirmed":
      return `確定しました（${e.staffCount}名・${e.insertedCount ?? e.visitCount}件${corrected}）`;
    case "stopped":
      return `止めました：${e.reasons.map((r) => `${r.label}${r.count}件`).join("、")}${corrected}`;
    case "trial":
      return e.problemCount > 0
        ? `試行（確定せず）：問題${e.problemCount}件（${e.reasons.map((r) => `${r.label}${r.count}件`).join("、")}${corrected}）`
        : `試行（確定せず）：問題なし（${e.staffCount}名・${e.visitCount}件${corrected}）`;
    case "error":
      return `エラーで止まりました：${e.error ?? "不明なエラー"}`;
  }
}
