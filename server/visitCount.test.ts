import { describe, expect, it } from "vitest";
import {
  VISIT_COUNT_DEFAULT_SHEET_ID,
  jstYearMonth,
  jstYesterdayLabel,
  monthTabName,
  parseStationTarget,
  pickSheetIdForTab,
  prevYearMonth,
  sumZestSubVisits,
  targetToLastActual,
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

describe("targetToLastActual（実績の最終日までの目標）", () => {
  const dec = { month: "2026-12", monthTarget: 1468.5, workDays: 22, elapsedWorkDays: 16, targetToYesterday: 1068 };

  it("実績が昨日まで入っていれば件数管理表の前日までの目標", () => {
    expect(targetToLastActual(dec, "12/22", "12/22", 1068, 1468.5)).toEqual({ target: 1068, elapsedWorkDays: 16 });
  });

  it("料金表の入力が1日遅れていれば、その日までの分に按分する（12/23未明・実績は12/21まで）", () => {
    // 料金表集計のP列：12/21 = 1001.3、月末 = 1468.5（15/22稼働日）
    expect(targetToLastActual(dec, "12/21", "12/22", 1001.3, 1468.5)).toEqual({ target: 1001.3, elapsedWorkDays: 15 });
  });

  it("P列が読めない・実績がないときは前日までの目標", () => {
    expect(targetToLastActual(dec, "12/21", "12/22", 0, 0)).toEqual({ target: 1068, elapsedWorkDays: 16 });
    expect(targetToLastActual(dec, "", "12/22", 0, 1468.5)).toEqual({ target: 1068, elapsedWorkDays: 16 });
  });

  it("料金表の月目標が件数管理表と違っても、進み具合の割合で按分する（2027.1は郡山分の567件だけ入力）", () => {
    const jan = { month: "2027-01", monthTarget: 1217.75, workDays: 19, elapsedWorkDays: 3, targetToYesterday: 192.3 };
    // P列：1/5 = 59.68、月末 = 567（2/19稼働日）
    expect(targetToLastActual(jan, "1/5", "1/6", 59.68, 567)).toEqual({ target: 128.2, elapsedWorkDays: 2 });
  });

  it("jstYesterdayLabel は日本時間の昨日", () => {
    expect(jstYesterdayLabel(new Date("2026-12-22T17:40:00Z"))).toBe("12/22"); // 12/23 2:40（日本時間）
    expect(jstYesterdayLabel(new Date("2026-12-31T15:30:00Z"))).toBe("12/31"); // 1/1 0:30
  });
});

describe("sumZestSubVisits（サブはZESTの同行をすべて数える）", () => {
  const rows = [
    ["2026/12/1", "岡田萌実", "2", "同行"],
    ["2026/12/1", "岡田萌実", "4", "通常"],
    ["2026/12/2", "森脇崇", "1", "同行"],
    ["2026/12/22", "東", "3", "同行"],
    ["2026/12/23", "本智保", "5", "同行"],   // 実績の最終日より後
    ["2026/12/20", "未割当", "1", "同行"],   // 未割当は数えない
    ["2027/1/4", "松本千恵", "2", "同行"],    // 翌月
    ["", "", "", ""],
  ];
  const dec = { year: 2026, month: 12 };

  it("今月1日〜実績の最終日の同行を足す（森脇・東・他チームも含む）", () => {
    expect(sumZestSubVisits(rows, dec, "12/22")).toBe(6);
    expect(sumZestSubVisits(rows, dec, "12/1")).toBe(2);
  });

  it("実績の最終日が読めない・月が違うときは null", () => {
    expect(sumZestSubVisits(rows, dec, "")).toBeNull();
    expect(sumZestSubVisits(rows, dec, "1/4")).toBeNull();
  });

  it("翌月は翌月の分だけ", () => {
    expect(sumZestSubVisits(rows, { year: 2027, month: 1 }, "1/4")).toBe(2);
  });
});
