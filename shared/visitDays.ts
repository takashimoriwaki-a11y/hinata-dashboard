/**
 * 「次の訪問日」の決定。
 * ZEST CSVを読み込んだときに保存した日付別の訪問件数（VisitDayStore）を優先し、
 * CSVの範囲外の日だけカレンダー（土日祝は休み）で判断する。
 * → 祝日でも訪問があれば訪問日、訪問のない平日（年末年始など）は訪問日でない、と扱える。
 */
import { isJapaneseHoliday } from "./japaneseHolidays";

export const VISIT_DAYS_SETTING_KEY = "visit_assign_visit_days";

export type VisitDayStore = {
  updatedAt: string;
  /** YYYY-MM-DD → 有効な訪問件数（0 = CSVの範囲内で訪問なし） */
  days: Record<string, number>;
};

export function addDaysKey(key: string, days: number): string {
  const [y, m, d] = key.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

function isCalendarBusinessDay(key: string): boolean {
  const [y, m, d] = key.split("-").map(Number);
  const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return dow !== 0 && dow !== 6 && !isJapaneseHoliday(y, m, d);
}

/** CSV（の日付別件数）を保存済みデータに重ねる。CSVの範囲の日は上書きし、30日より前は捨てる */
export function mergeVisitDays(
  prev: VisitDayStore | null,
  dates: Array<{ date: string; count: number }>,
  todayKey: string,
  now: Date = new Date(),
): VisitDayStore {
  const days: Record<string, number> = {};
  const cutoff = addDaysKey(todayKey, -30);
  for (const [k, v] of Object.entries(prev?.days ?? {})) {
    if (k >= cutoff) days[k] = v;
  }
  for (const d of dates) days[d.date] = d.count;
  return { updatedAt: now.toISOString(), days };
}

/** その日が訪問日か。CSVの範囲内ならCSVで、範囲外ならカレンダーで判断する */
export function isVisitDay(key: string, store: VisitDayStore | null): { visitDay: boolean; source: "csv" | "calendar" } {
  const count = store?.days[key];
  if (count != null) return { visitDay: count > 0, source: "csv" };
  return { visitDay: isCalendarBusinessDay(key), source: "calendar" };
}

/** 今日より後で最初の訪問日（14日以内に見つからなければ、14日後のカレンダー上の営業日まで探す） */
export function getNextVisitDay(todayKey: string, store: VisitDayStore | null): { date: string; source: "csv" | "calendar" } {
  for (let i = 1; i <= 30; i++) {
    const key = addDaysKey(todayKey, i);
    const r = isVisitDay(key, store);
    if (r.visitDay) return { date: key, source: r.source };
  }
  return { date: addDaysKey(todayKey, 1), source: "calendar" };
}

export function parseVisitDayStore(raw: string | null | undefined): VisitDayStore | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw);
    return v && typeof v === "object" && v.days && typeof v.days === "object" ? (v as VisitDayStore) : null;
  } catch {
    return null;
  }
}
