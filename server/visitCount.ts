/**
 * ホーム画面「訪問件数」の読み先と計算（Googleスプレッドシートは読むだけ）
 *
 * - 実績：料金表集計（「■2026年度　3チーム料金表集計」など）の月タブ「YYYY.M」
 * - 目標：件数管理表「ひなた 訪問件数 目標・実績・見込み管理（ZEST連動）」の
 *         「ダッシュボード出力」A12:H18（「全体」行）
 * - 「今月」は日本時間で決める（サーバーの時計が世界標準時でも1/1 0時に切り替わる）
 *
 * ここにはシートを読む処理を置かず、受け取った値を解釈する関数だけを置く（テストしやすくするため）。
 */

/** 料金表集計の既定のファイル（■2026年度・2026.1〜2026.12）。2027年からの年ごとのファイルは環境変数 VISIT_COUNT_SHEET_IDS で足す */
export const VISIT_COUNT_DEFAULT_SHEET_ID = "1rS_ZMccLCy-XcRxbxlhTfNwhaCesdX7DBSZggjQUH58";

/** 件数管理表（目標の読み先） */
export const VISIT_TARGET_SHEET_ID = "1uEuJtzXsO5p7aQg9gfis5nPWHVhyata33D0KyV9Reeg";
export const VISIT_TARGET_RANGE = "'ダッシュボード出力'!A12:H18";

export interface YearMonth {
  year: number;
  month: number; // 1〜12
}

/** 日本時間での年月 */
export function jstYearMonth(now: Date = new Date()): YearMonth {
  const jst = new Date(now.getTime() + 9 * 60 * 60 * 1000);
  return { year: jst.getUTCFullYear(), month: jst.getUTCMonth() + 1 };
}

export function prevYearMonth(ym: YearMonth): YearMonth {
  return ym.month === 1 ? { year: ym.year - 1, month: 12 } : { year: ym.year, month: ym.month - 1 };
}

/** 料金表集計の月タブ名（例: 2027.1） */
export function monthTabName(ym: YearMonth): string {
  return `${ym.year}.${ym.month}`;
}

/** 件数管理表の月の書き方（例: 2027-01） */
export function yearMonthKey(ym: YearMonth): string {
  return `${ym.year}-${String(ym.month).padStart(2, "0")}`;
}

/**
 * 料金表集計を探すファイルの候補。
 * 環境変数 VISIT_COUNT_SHEET_IDS（カンマ・空白区切り）に書いたファイルを先に探し、最後に既定のファイルを探す。
 * 新しい年度のファイルができたら、そのIDをこの環境変数に足す（ひなたDBの専用アカウントへの共有も必要）。
 */
export function visitCountSheetIds(envValue: string | undefined): string[] {
  const fromEnv = (envValue ?? "")
    .split(/[\s,、]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  return Array.from(new Set([...fromEnv, VISIT_COUNT_DEFAULT_SHEET_ID]));
}

/** 候補のファイルのうち、指定したタブを持つ最初のファイルのID（なければ null） */
export function pickSheetIdForTab(
  candidates: { id: string; titles: string[] }[],
  tabName: string,
): string | null {
  for (const c of candidates) {
    if (c.titles.some((t) => t.trim() === tabName)) return c.id;
  }
  return null;
}

export function parseSheetNumber(val: string | undefined | null): number | null {
  if (val === undefined || val === null) return null;
  const s = String(val).replace(/[,，\s]/g, "");
  if (s === "") return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

export interface StationTarget {
  /** 件数管理表の当月（yyyy-mm） */
  month: string;
  /** 当月の月目標（サブ0.5換算込み） */
  monthTarget: number;
  /** 当月の稼働日 */
  workDays: number;
  /** 当月の経過稼働日（前日まで） */
  elapsedWorkDays: number;
  /** 当月の前日までの目標 */
  targetToYesterday: number;
}

export type StationTargetResult =
  | { ok: true; target: StationTarget }
  | { ok: false; reason: string };

/**
 * 「ダッシュボード出力」A12:H18 から「全体」行の目標を取り出す。
 * 列：A チーム / B 当月（yyyy-mm） / C 月目標 / D 稼働日 / E 経過稼働日（前日まで） / F 前日までの目標
 */
export function parseStationTarget(rows: string[][], expectedMonth: string): StationTargetResult {
  const row = rows.find((r) => (r?.[0] ?? "").trim() === "全体");
  if (!row) return { ok: false, reason: "「全体」の行が見つかりません" };

  const month = (row[1] ?? "").trim();
  if (month !== expectedMonth) {
    return { ok: false, reason: `件数管理表の月（${month || "空欄"}）が今月（${expectedMonth}）と違います` };
  }

  const monthTarget = parseSheetNumber(row[2]);
  const workDays = parseSheetNumber(row[3]);
  const elapsedWorkDays = parseSheetNumber(row[4]);
  const targetToYesterday = parseSheetNumber(row[5]);
  if (monthTarget === null || monthTarget <= 0) return { ok: false, reason: "月目標が読めません" };
  if (workDays === null || workDays <= 0) return { ok: false, reason: "稼働日が読めません" };
  if (elapsedWorkDays === null || elapsedWorkDays < 0) return { ok: false, reason: "経過稼働日が読めません" };
  if (targetToYesterday === null || targetToYesterday < 0) return { ok: false, reason: "前日までの目標が読めません" };

  return { ok: true, target: { month, monthTarget, workDays, elapsedWorkDays, targetToYesterday } };
}

export function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

/** 日本時間の「昨日」を料金表の日付ラベルの形（例: 12/22）で返す */
export function jstYesterdayLabel(now: Date = new Date()): string {
  const y = new Date(now.getTime() + 9 * 60 * 60 * 1000 - 24 * 60 * 60 * 1000);
  return `${y.getUTCMonth() + 1}/${y.getUTCDate()}`;
}

export interface TargetToDate {
  /** 実績の最終日までの目標 */
  target: number;
  /** 実績の最終日までの稼働日 */
  elapsedWorkDays: number;
}

/**
 * 実績の最終日（料金表に入力済みの最後の日）までの目標。
 * - 最終日が昨日なら、件数管理表の「前日までの目標」をそのまま使う（職員ごとの稼働日で積み上げた正確な値）。
 * - 料金表の入力が遅れていて最終日が昨日より前なら、料金表集計の目標累計（P列）の進み具合（その日の値 ÷ 月末の値）で
 *   件数管理表の月目標を按分する。P列は稼働日だけ増えるので、稼働日の数え方は件数管理表と同じになる
 *   （今井さんの水曜休みなど職員ごとの差は按分では反映されず、1件前後ずれることがある）。
 * - 実績がまだない・P列が読めないときは「前日までの目標」を使う。
 */
export function targetToLastActual(
  target: StationTarget,
  lastActualLabel: string,
  yesterdayLabel: string,
  pAtLastActual: number,
  pMonthEnd: number,
): TargetToDate {
  const yesterday = { target: target.targetToYesterday, elapsedWorkDays: target.elapsedWorkDays };
  if (!lastActualLabel || lastActualLabel === yesterdayLabel) return yesterday;
  if (!(pAtLastActual > 0) || !(pMonthEnd > 0) || pAtLastActual > pMonthEnd) return yesterday;
  const ratio = pAtLastActual / pMonthEnd;
  const prorated = round1(target.monthTarget * ratio);
  // 按分した値が「前日までの目標」を超えることはない（入力が遅れている場合だけ使うため）
  if (prorated > target.targetToYesterday) return yesterday;
  return { target: prorated, elapsedWorkDays: Math.round(target.workDays * ratio) };
}

/** 件数管理表「ZEST予定」タブ（A 日付 / B 職員名 / C 件数 / D 区分 …） */
export const VISIT_ZEST_RANGE = "'ZEST予定'!A2:D4000";

/**
 * サブ（同行）の件数を ZEST から数える。
 * 料金表のサブ（K列）は加算の請求ができる同行だけを数えているため、ひなたDBでは使わない。
 * 森脇崇・東さん・チーム内・他チームの同行をすべて数える方針（2026-12-21 決定）に合わせ、
 * 件数管理表が取り込んでいる ZEST の予定（キャンセルを除く）から、区分「同行」の件数を足す。
 * - 対象は今月の1日〜実績の最終日（料金表に入力済みの最後の日。例 "12/22"）。メインと同じ日までにそろえる。
 * - 職員名が「未割当」の行は数えない。
 * 実績の最終日が読めないときは null（呼び出し側で料金表の値を使う）。
 */
export function sumZestSubVisits(
  rows: string[][],
  ym: YearMonth,
  lastActualLabel: string,
): number | null {
  const m = /^(\d{1,2})\/(\d{1,2})$/.exec((lastActualLabel ?? "").trim());
  if (!m || Number(m[1]) !== ym.month) return null;
  const lastDay = Number(m[2]);
  let total = 0;
  for (const r of rows) {
    if ((r?.[3] ?? "").trim() !== "同行") continue;
    if ((r?.[1] ?? "").trim() === "未割当") continue;
    const d = /^(\d{4})\/(\d{1,2})\/(\d{1,2})$/.exec((r?.[0] ?? "").trim());
    if (!d) continue;
    if (Number(d[1]) !== ym.year || Number(d[2]) !== ym.month || Number(d[3]) > lastDay) continue;
    const n = parseSheetNumber(r[2]);
    if (n !== null && n > 0) total += n;
  }
  return total;
}
