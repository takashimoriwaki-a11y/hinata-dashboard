/**
 * 日本の祝日判定（固定日・ハッピーマンデー・春分秋分・振替休日・国民の休日）
 * server/db.ts から移設。年末年始など事業所独自の休みは含まない（訪問日はZEST CSVの予定で判断する）。
 */

function getNthMonday(year: number, monthIndex: number, n: number): number {
  const first = new Date(year, monthIndex, 1);
  const firstDow = first.getDay();
  const firstMonday = 1 + ((1 - firstDow + 7) % 7);
  return firstMonday + (n - 1) * 7;
}

const cache = new Map<number, Set<string>>();

/** その年の祝日を "M-D" の集合で返す */
function holidaysOf(year: number): Set<string> {
  const cached = cache.get(year);
  if (cached) return cached;

  const key = (m: number, d: number) => `${m}-${d}`;
  const base = new Set<string>();
  const add = (m: number, d: number) => base.add(key(m, d));

  add(1, 1); // 元日
  add(1, getNthMonday(year, 0, 2)); // 成人の日
  add(2, 11); // 建国記念の日
  add(2, 23); // 天皇誕生日
  const vernal = Math.floor(20.8431 + 0.242194 * (year - 1980) - Math.floor((year - 1980) / 4));
  add(3, vernal); // 春分の日
  add(4, 29); // 昭和の日
  add(5, 3); // 憲法記念日
  add(5, 4); // みどりの日
  add(5, 5); // こどもの日
  add(7, getNthMonday(year, 6, 3)); // 海の日
  add(8, 11); // 山の日
  add(9, getNthMonday(year, 8, 3)); // 敬老の日
  const autumnal = Math.floor(23.2488 + 0.242194 * (year - 1980) - Math.floor((year - 1980) / 4));
  add(9, autumnal); // 秋分の日
  add(10, getNthMonday(year, 9, 2)); // スポーツの日
  add(11, 3); // 文化の日
  add(11, 23); // 勤労感謝の日

  const holidays = new Set(base);

  // 国民の休日（前日と翌日が祝日の平日）
  for (let m = 1; m <= 12; m++) {
    const daysInMonth = new Date(year, m, 0).getDate();
    for (let d = 2; d < daysInMonth; d++) {
      if (!base.has(key(m, d)) && base.has(key(m, d - 1)) && base.has(key(m, d + 1)) && new Date(year, m - 1, d).getDay() !== 0) {
        holidays.add(key(m, d));
      }
    }
  }

  // 振替休日：日曜の祝日のあと、最も近い「祝日でない日」（例：5/3が日曜なら5/6）
  for (const h of Array.from(base)) {
    const [m, d] = h.split("-").map(Number);
    if (new Date(year, m - 1, d).getDay() !== 0) continue;
    const cursor = new Date(year, m - 1, d + 1);
    while (holidays.has(key(cursor.getMonth() + 1, cursor.getDate())) && cursor.getFullYear() === year) {
      cursor.setDate(cursor.getDate() + 1);
    }
    if (cursor.getFullYear() === year) holidays.add(key(cursor.getMonth() + 1, cursor.getDate()));
  }

  cache.set(year, holidays);
  return holidays;
}

export function isJapaneseHoliday(year: number, month: number, day: number): boolean {
  return holidaysOf(year).has(`${month}-${day}`);
}
