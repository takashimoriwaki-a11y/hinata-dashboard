/**
 * 祝日判定（振替休日の修正）と「次の訪問日」の決定のユニットテスト
 */
import { describe, it, expect } from "vitest";
import { isJapaneseHoliday } from "../shared/japaneseHolidays";
import { getNextVisitDay, isVisitDay, mergeVisitDays, parseVisitDayStore, type VisitDayStore } from "../shared/visitDays";

const h = (key: string) => {
  const [y, m, d] = key.split("-").map(Number);
  return isJapaneseHoliday(y, m, d);
};

describe("isJapaneseHoliday", () => {
  it.each([
    "2026-05-06", // 5/3(日) → 5/4・5/5 は祝日なので振替は 5/6（以前は判定できていなかった）
    "2020-05-06", // 同上
    "2023-01-02", // 元日が日曜
    "2024-02-12", // 建国記念の日が日曜
    "2026-09-22", // 国民の休日（敬老の日9/21と秋分の日9/23の間）
    "2027-01-11", // 成人の日
    "2026-11-03",
  ])("%s は祝日", (key) => expect(h(key)).toBe(true));

  it.each(["2026-05-07", "2026-12-09", "2024-02-13", "2026-12-29"])("%s は祝日でない", (key) => {
    expect(h(key)).toBe(false);
  });
});

const store = (days: Record<string, number>): VisitDayStore => ({ updatedAt: "2026-12-08T00:00:00Z", days });

describe("getNextVisitDay", () => {
  it("CSVがなければカレンダー（土日祝を飛ばす）", () => {
    expect(getNextVisitDay("2026-12-11", null)).toEqual({ date: "2026-12-14", source: "calendar" }); // 金→月
    expect(getNextVisitDay("2027-01-08", null)).toEqual({ date: "2027-01-12", source: "calendar" }); // 成人の日を飛ばす
  });

  it("祝日でもCSVで訪問があれば訪問日", () => {
    const s = store({ "2027-01-09": 0, "2027-01-10": 0, "2027-01-11": 42 });
    expect(getNextVisitDay("2027-01-08", s)).toEqual({ date: "2027-01-11", source: "csv" });
  });

  it("土曜に訪問があれば土曜", () => {
    expect(getNextVisitDay("2026-12-11", store({ "2026-12-12": 3 })).date).toBe("2026-12-12");
  });

  it("CSVで訪問0件の平日（年末年始など）は飛ばす", () => {
    const s = store({ "2026-12-29": 0, "2026-12-30": 0, "2026-12-31": 0, "2027-01-01": 0, "2027-01-02": 0, "2027-01-03": 0, "2027-01-04": 50 });
    expect(getNextVisitDay("2026-12-28", s)).toEqual({ date: "2027-01-04", source: "csv" });
  });

  it("CSVの範囲外はカレンダーで判断", () => {
    expect(getNextVisitDay("2026-12-23", store({ "2026-12-09": 55, "2026-12-23": 57 }))).toEqual({
      date: "2026-12-24",
      source: "calendar",
    });
  });
});

describe("isVisitDay", () => {
  it("今日がCSVで訪問ありなら祝日でも訪問日（20:00リマインドを動かす）", () => {
    expect(isVisitDay("2027-01-11", store({ "2027-01-11": 42 }))).toEqual({ visitDay: true, source: "csv" });
    expect(isVisitDay("2027-01-11", null)).toEqual({ visitDay: false, source: "calendar" });
  });
});

describe("mergeVisitDays / parseVisitDayStore", () => {
  it("新しいCSVの範囲は上書き、それ以外は残し、30日より前は捨てる", () => {
    const prev = store({ "2026-10-01": 10, "2026-12-08": 50, "2026-12-09": 40 });
    const merged = mergeVisitDays(prev, [{ date: "2026-12-09", count: 55 }, { date: "2026-12-10", count: 63 }], "2026-12-08",
      new Date("2026-12-08T10:00:00Z"));
    expect(merged).toEqual({
      updatedAt: "2026-12-08T10:00:00.000Z",
      days: { "2026-12-08": 50, "2026-12-09": 55, "2026-12-10": 63 },
    });
  });

  it("壊れた値は null", () => {
    expect(parseVisitDayStore("")).toBeNull();
    expect(parseVisitDayStore("{broken")).toBeNull();
    expect(parseVisitDayStore('{"days":{"2026-12-09":1},"updatedAt":"x"}')?.days["2026-12-09"]).toBe(1);
  });
});
