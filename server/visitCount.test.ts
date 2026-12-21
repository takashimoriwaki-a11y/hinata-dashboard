import { describe, expect, it } from "vitest";
import {
  VISIT_COUNT_DEFAULT_SHEET_ID,
  jstYearMonth,
  monthTabName,
  parseStationTarget,
  pickSheetIdForTab,
  prevYearMonth,
  visitCountSheetIds,
  yearMonthKey,
} from "./visitCount";

describe("jstYearMonth（今月は日本時間で決める）", () => {
  it("12/31 23:59（日本時間）はまだ12月", () => {
    expect(jstYearMonth(new Date("2026-12-31T14:59:00Z"))).toEqual({ year: 2026, month: 12 });
  });
  it("1/1 0:30（日本時間）＝世界標準時の12/31 15:30 は1月", () => {
    const ym = jstYearMonth(new Date("2026-12-31T15:30:00Z"));
    expect(ym).toEqual({ year: 2027, month: 1 });
    expect(monthTabName(ym)).toBe("2027.1");
    expect(yearMonthKey(ym)).toBe("2027-01");
  });
  it("1月の前月は前年の12月", () => {
    expect(prevYearMonth({ year: 2027, month: 1 })).toEqual({ year: 2026, month: 12 });
    expect(prevYearMonth({ year: 2026, month: 12 })).toEqual({ year: 2026, month: 11 });
  });
});

describe("visitCountSheetIds（料金表集計を探すファイル）", () => {
  it("環境変数のファイルを先に、既定のファイルを最後に探す", () => {
    expect(visitCountSheetIds("aaa, bbb")).toEqual(["aaa", "bbb", VISIT_COUNT_DEFAULT_SHEET_ID]);
  });
  it("環境変数が空なら既定のファイルだけ・重複は1つにする", () => {
    expect(visitCountSheetIds(undefined)).toEqual([VISIT_COUNT_DEFAULT_SHEET_ID]);
    expect(visitCountSheetIds(VISIT_COUNT_DEFAULT_SHEET_ID)).toEqual([VISIT_COUNT_DEFAULT_SHEET_ID]);
  });
});

describe("pickSheetIdForTab（月タブを持つファイルを選ぶ）", () => {
  const candidates = [
    { id: "new", titles: ["2027.3"] },
    { id: "old", titles: ["2027.1", "2026.12"] },
  ];
  it("タブがあるファイルを返す", () => {
    expect(pickSheetIdForTab(candidates, "2027.1")).toBe("old");
    expect(pickSheetIdForTab(candidates, "2027.3")).toBe("new");
  });
  it("どこにもなければ null（画面は『料金表集計がまだありません』）", () => {
    expect(pickSheetIdForTab(candidates, "2027.2")).toBeNull();
  });
  it("2027.1 と 2027.10 を取り違えない", () => {
    expect(pickSheetIdForTab([{ id: "x", titles: ["2027.10"] }], "2027.1")).toBeNull();
  });
});

describe("parseStationTarget（ダッシュボード出力 A12:H18 の読み取り）", () => {
  // 2026-12-21 時点の実際の値
  const rows = [
    ["チーム", "当月（yyyy-mm）", "当月 月目標", "当月 稼働日", "当月 経過稼働日（前日まで）", "当月 前日までの目標", "翌月 月目標", "翌月 稼働日"],
    ["郡山南部", "2026-12", "324.5", "22", "14", "206.5", "291.5", "19"],
    ["郡山北部", "2026-12", "330", "22", "14", "210", "294.5", "19"],
    ["身体", "2026-12", "462", "22", "14", "294", "399", "19"],
    ["天理", "2026-12", "352", "22", "14", "224", "232.75", "19"],
    ["全体", "2026-12", "1,468.5", "22", "14", "934.5", "1217.75", "19"],
    ["翌月（yyyy-mm）", "2027-01"],
  ];

  it("全体の月目標・前日までの目標を読む", () => {
    expect(parseStationTarget(rows, "2026-12")).toEqual({
      ok: true,
      target: { month: "2026-12", monthTarget: 1468.5, workDays: 22, elapsedWorkDays: 14, targetToYesterday: 934.5 },
    });
  });

  it("件数管理表の月が今月と違えば使わない", () => {
    const r = parseStationTarget(rows, "2027-01");
    expect(r.ok).toBe(false);
  });

  it("月初（経過稼働日0・前日までの目標0）は使える", () => {
    const jan = [["全体", "2027-01", "1217.75", "19", "0", "0"]];
    expect(parseStationTarget(jan, "2027-01")).toEqual({
      ok: true,
      target: { month: "2027-01", monthTarget: 1217.75, workDays: 19, elapsedWorkDays: 0, targetToYesterday: 0 },
    });
  });

  it("全体の行がない・数字が読めないときは使わない", () => {
    expect(parseStationTarget([], "2026-12").ok).toBe(false);
    expect(parseStationTarget([["全体", "2026-12", "#REF!", "22", "14", "934.5"]], "2026-12").ok).toBe(false);
    expect(parseStationTarget([["全体", "2026-12", "1468.5", "0", "14", "934.5"]], "2026-12").ok).toBe(false);
  });
});
