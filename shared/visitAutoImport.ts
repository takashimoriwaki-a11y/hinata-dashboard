/**
 * 訪問割当て自動取込（ZEST CSV を Apps Script から受け取り、毎日 19:40 に自動割当てを実行する）の判断ロジック。
 * DB・Gemini・Chat を使わない純粋な関数だけを置く（テストしやすくするため）。
 *
 * Chat の文面・実行記録には利用者・職員の氏名を書かない（日付・件数・止まった理由の種類だけ）。
 */
import type { RunLogEntry, RunReason } from "./visitAutoAssignRun";

export const AUTO_IMPORT_SETTING_KEY = "visit_assign_auto_import";
/** 自動取込を実行した日（JST の YYYY-MM-DD）。再起動しても同じ日に二重で動かないようにする */
export const AUTO_IMPORT_LAST_RUN_KEY = "visit_assign_auto_import_last_run";
/** 実行記録・割当ての「実行者」 */
export const AUTO_IMPORT_RAN_BY = "自動取込";
/** 受け取ったCSVを残す日数（利用者名を含むため、これより古いものは消す） */
export const INBOX_RETENTION_DAYS = 7;
/** この時刻（JST）以降に受け取ったCSVだけを使う（11:41 の昼のCSVでは割り当てない） */
export const EVENING_CUTOFF = { h: 18, m: 45 };
/** 既定の実行時刻（JST） */
export const DEFAULT_AUTO_IMPORT_TIME = { h: 19, m: 40 };
/** 再起動などで実行時刻を過ぎていた場合も、この時刻（JST）までなら追いかけて実行する */
export const AUTO_IMPORT_CATCH_UP_UNTIL = { h: 23, m: 0 };
/** CSVに入っているべき期間（対象日から何日後まで） */
export const REQUIRED_CSV_SPAN_DAYS = 14;

const JST_OFFSET_MS = 9 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** 設定値 → 自動取込がオンか。未設定（初回）はオン */
export function parseAutoImportEnabled(raw: string | null | undefined): boolean {
  return raw !== "false";
}

/** 環境変数の "HH:MM" を読む。読めなければ 19:40 */
export function parseAutoImportTime(raw: string | null | undefined): { h: number; m: number } {
  const m = (raw ?? "").trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return { ...DEFAULT_AUTO_IMPORT_TIME };
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) return { ...DEFAULT_AUTO_IMPORT_TIME };
  return { h, m: min };
}

export function formatHm(t: { h: number; m: number }): string {
  return `${String(t.h).padStart(2, "0")}:${String(t.m).padStart(2, "0")}`;
}

/** エポックミリ秒 → JST の YYYY-MM-DD */
export function jstDateKey(ms: number): string {
  return new Date(ms + JST_OFFSET_MS).toISOString().slice(0, 10);
}

/** エポックミリ秒 → JST の 0時からの分 */
function jstMinutesOfDay(ms: number): number {
  const d = new Date(ms + JST_OFFSET_MS);
  return d.getUTCHours() * 60 + d.getUTCMinutes();
}

/** JST の日付と時刻 → エポックミリ秒 */
export function jstMs(dateKey: string, h: number, m: number): number {
  const [y, mo, d] = dateKey.split("-").map(Number);
  return Date.UTC(y, mo - 1, d, h, m) - JST_OFFSET_MS;
}

export function addDaysKey(key: string, days: number): string {
  const [y, m, d] = key.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

export type InboxCsvMeta = { id: number; fileName: string; receivedAt: number };

/**
 * 自動取込に使うCSVを選ぶ：今日（JST）18:45 以降に受け取ったもののうち、最新の1つ。
 * 今日のものかどうかは受信日時で決める（ファイル名の日付は対象日から始まるため使わない）。
 */
export function selectEveningCsv<T extends InboxCsvMeta>(rows: readonly T[], nowMs: number): T | null {
  const today = jstDateKey(nowMs);
  const from = jstMs(today, EVENING_CUTOFF.h, EVENING_CUTOFF.m);
  const cands = rows.filter((r) => r.receivedAt >= from && r.receivedAt <= nowMs);
  if (cands.length === 0) return null;
  return [...cands].sort((a, b) => b.receivedAt - a.receivedAt || b.id - a.id)[0];
}

/** 保存期限より古い受信CSVを消す基準（これより前に受け取ったものを消す） */
export function inboxPurgeBefore(nowMs: number): number {
  return nowMs - INBOX_RETENTION_DAYS * DAY_MS;
}

/** 今この時刻に自動取込を実行するか（1分ごとに呼ぶ） */
export function shouldRunAutoImport(input: {
  nowMs: number;
  time: { h: number; m: number };
  lastRunKey: string | null;
}): boolean {
  const today = jstDateKey(input.nowMs);
  if (input.lastRunKey === today) return false;
  const min = jstMinutesOfDay(input.nowMs);
  const start = input.time.h * 60 + input.time.m;
  const until = AUTO_IMPORT_CATCH_UP_UNTIL.h * 60 + AUTO_IMPORT_CATCH_UP_UNTIL.m;
  return min >= start && min < Math.max(until, start + 1);
}

/** 次回の実行予定（ISO）。今日まだ実行していなければ今日の実行時刻、実行済み（または追いかけ時刻を過ぎた）なら明日 */
export function nextAutoImportRunAt(input: {
  nowMs: number;
  time: { h: number; m: number };
  lastRunKey: string | null;
}): string {
  const today = jstDateKey(input.nowMs);
  const todayRun = jstMs(today, input.time.h, input.time.m);
  if (input.lastRunKey !== today) {
    if (input.nowMs < todayRun) return new Date(todayRun).toISOString();
    if (shouldRunAutoImport(input)) return new Date(input.nowMs).toISOString();
  }
  return new Date(jstMs(addDaysKey(today, 1), input.time.h, input.time.m)).toISOString();
}

/** ZEST のファイル名 events_YYYYMMDD-YYYYMMDD_事業所名.csv から期間を読む（読めなければ null） */
export function parseZestFileNameRange(fileName: string): { start: string; end: string } | null {
  const m = fileName.match(/(\d{4})(\d{2})(\d{2})-(\d{4})(\d{2})(\d{2})/);
  if (!m) return null;
  return { start: `${m[1]}-${m[2]}-${m[3]}`, end: `${m[4]}-${m[5]}-${m[6]}` };
}

/**
 * 自動取込のCSVの期間チェック。①②で利用者ごとの次回訪問日時を出すため、
 * CSVは「対象日〜対象日の14日後」が入っている必要がある。
 * 期間はファイル名から読む（読めなければ訪問のある最初と最後の日で代用）。
 * 問題なければ null、あれば理由（氏名を含まない）を返す。
 */
export function checkCsvPeriod(input: {
  targetDate: string;
  fileName: string;
  dates: ReadonlyArray<{ date: string; count: number }>;
}): string | null {
  const visitDates = input.dates.filter((d) => d.count > 0).map((d) => d.date).sort();
  const fromName = parseZestFileNameRange(input.fileName);
  const start = fromName?.start ?? visitDates[0];
  const end = fromName?.end ?? visitDates[visitDates.length - 1];
  if (!start || !end) return "CSVに訪問がありません";
  const requiredEnd = addDaysKey(input.targetDate, REQUIRED_CSV_SPAN_DAYS);
  if (start !== input.targetDate) {
    return `CSVの開始日（${start}）が対象日（${input.targetDate}）と違います`;
  }
  if (visitDates[0] && visitDates[0] < input.targetDate) {
    return `CSVに対象日（${input.targetDate}）より前の訪問（${visitDates[0]}）が入っています`;
  }
  if (end < requiredEnd) {
    return `CSVの期間が${end}までで、対象日の${REQUIRED_CSV_SPAN_DAYS}日後（${requiredEnd}）まで入っていません`;
  }
  return null;
}

/**
 * 手動の実行（「受信済みCSVで今すぐ再実行」と、管理画面にCSVを手で入れる場合）の対象日の決め方。
 * 19:40 の自動取込（今日より後で訪問がある最初の日）とは別で、当日の朝に当日分をやり直せるようにする。
 * - 対象日＝CSVの開始日（CSVに訪問がある最初の日）
 * - その日が今日（JST）以降なら ok（今日も含む）
 * - 今日より前なら stale（CSVが古い）
 * - 訪問がなければ none
 */
export type ManualTarget =
  | { kind: "ok"; date: string }
  | { kind: "stale"; date: string }
  | { kind: "none" };

export function pickManualTargetDate(
  dates: ReadonlyArray<{ date: string; count: number }>,
  todayKey: string,
): ManualTarget {
  const first = dates.filter((d) => d.count > 0).map((d) => d.date).sort()[0];
  if (!first) return { kind: "none" };
  return first >= todayKey ? { kind: "ok", date: first } : { kind: "stale", date: first };
}

/**
 * ①②のプロンプトに渡す「今日」。プロンプトは「今日」と「明日（対象日）」の形で書かれているため、
 * 対象日が今日のとき（当日の朝のやり直し）は前日を「今日」として渡す。対象日が明日以降なら本当の今日のまま。
 */
export function promptBaseDayKey(targetDate: string, todayKey: string): string {
  const dayBefore = addDaysKey(targetDate, -1);
  return dayBefore < todayKey ? dayBefore : todayKey;
}

/** 「M/D（曜）」 */
export function shortJpDate(key: string): string {
  const [y, m, d] = key.split("-").map(Number);
  const dow = "日月火水木金土"[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
  return `${m}/${d}（${dow}）`;
}

export type AutoImportChatKind = "missing_csv" | "stopped" | "trial" | "error";

/** Google Chat に送る文面（氏名は書かない） */
export function formatAutoImportChat(input: {
  kind: AutoImportChatKind;
  targetDate: string;
  time: { h: number; m: number };
  reasons?: ReadonlyArray<Pick<RunReason, "label" | "count">>;
  detail?: string;
}): string {
  const title = `⚠️ 訪問割当て 自動取込（${formatHm(input.time)}）`;
  const day = `次の訪問日（${shortJpDate(input.targetDate)}）`;
  const manual = "ひなたダッシュボードの管理画面（訪問割当て）から割り当てをお願いします。";
  const lines: string[] = [title, ""];
  switch (input.kind) {
    case "missing_csv":
      lines.push(
        `夕方のZEST CSVが届いていません（今日${formatHm(EVENING_CUTOFF)}以降の受信なし）。`,
        `${day}の割り当ては自動作成していません。`,
        "",
        manual,
      );
      break;
    case "stopped":
      lines.push(`${day}の自動割り当てを止めました（確定していません）。`, "", "理由：");
      for (const r of input.reasons ?? []) lines.push(`・${r.label}${r.count > 1 ? ` ${r.count}件` : ""}`);
      if (input.detail) lines.push(`・${input.detail}`);
      lines.push("", manual);
      break;
    case "trial":
      lines.push(
        `「自動確定する」がオフ（試行モード）のため、${day}の割り当ては確定していません。`,
        "",
        manual,
      );
      break;
    case "error":
      lines.push(`${day}の自動割り当てがエラーで止まりました（確定していません）。`, "", `内容：${input.detail ?? "不明なエラー"}`, "", manual);
      break;
  }
  return lines.join("\n");
}

/** 自動取込で止まったときの実行記録 */
export function autoImportStopLog(input: {
  targetDate: string;
  nowMs: number;
  autoConfirm: boolean;
  reason: RunReason;
  /** 止めた理由の説明（期間チェックの内容など。画面の詳細に出す） */
  detail?: string;
  /** 実行者（既定は「自動取込」） */
  ranBy?: string;
}): RunLogEntry {
  return {
    date: input.targetDate,
    ranAt: new Date(input.nowMs).toISOString(),
    outcome: "stopped",
    autoConfirm: input.autoConfirm,
    staffCount: 0,
    visitCount: 0,
    problemCount: 1,
    reasons: [input.reason],
    details: [{ kind: input.reason.kind, label: input.reason.label, message: input.detail ?? input.reason.label }],
    ranBy: input.ranBy ?? AUTO_IMPORT_RAN_BY,
  };
}
