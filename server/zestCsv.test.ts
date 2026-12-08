/**
 * ZEST訪問予定CSV読み込み（shared/zestCsv.ts）のユニットテスト
 */
import { describe, it, expect } from "vitest";
import {
  analyzeZestCsv,
  decodeCsvBytes,
  detectDateColumn,
  parseCsv,
  parseDateCell,
  pickTargetDate,
  ZestCsvError,
} from "../shared/zestCsv";
import { isJapaneseHoliday } from "./db";

const utf8 = (s: string) => new TextEncoder().encode(s);

describe("decodeCsvBytes", () => {
  it("UTF-8 BOM付きを判定してBOMを除く", () => {
    const bytes = new Uint8Array([0xef, 0xbb, 0xbf, ...utf8("訪問日,利用者")]);
    expect(decodeCsvBytes(bytes)).toEqual({ text: "訪問日,利用者", encoding: "utf-8-bom" });
  });

  it("BOMなしUTF-8", () => {
    expect(decodeCsvBytes(utf8("訪問日")).encoding).toBe("utf-8");
  });

  it("Shift_JIS（UTF-8として不正なバイト列）", () => {
    // 「訪問日」の Shift_JIS: 96 4B 96 E2 93 FA
    const bytes = new Uint8Array([0x96, 0x4b, 0x96, 0xe2, 0x93, 0xfa]);
    expect(decodeCsvBytes(bytes)).toEqual({ text: "訪問日", encoding: "shift_jis" });
  });
});

describe("parseCsv", () => {
  it("ダブルクォート・エスケープ・セル内改行・CRLF・空行", () => {
    const text = 'a,"b,c","d""e"\r\n\r\n"x\ny",2,3\r\n';
    expect(parseCsv(text)).toEqual([
      ["a", "b,c", 'd"e'],
      ["x\ny", "2", "3"],
    ]);
  });

  it("末尾に改行がなくても最終行を読む", () => {
    expect(parseCsv("a,b\n1,2")).toEqual([["a", "b"], ["1", "2"]]);
  });
});

describe("parseDateCell", () => {
  const today = "2026-12-08";
  it.each([
    ["2026/12/09", "2026-12-09"],
    ["2026-12-9", "2026-12-09"],
    ["2026年12月9日", "2026-12-09"],
    ["2026/12/09(水)", "2026-12-09"],
    ["2026/12/09 9:30", "2026-12-09"],
    ["２０２６／１２／０９", "2026-12-09"],
    ["12/9", "2026-12-09"],
    ["12月9日（水）", "2026-12-09"],
    ["1/5", "2027-01-05"], // 年末に翌年1月分
  ])("%s → %s", (input, expected) => {
    expect(parseDateCell(input, today)).toBe(expected);
  });

  it.each(["", "田中花子", "9:30", "2026/02/30", "13/1", "合計"])("%s は日付でない", (input) => {
    expect(parseDateCell(input, today)).toBeNull();
  });
});

describe("detectDateColumn", () => {
  it("生年月日の列ではなく訪問日の列を選ぶ", () => {
    const rows = [
      ["生年月日", "利用者名", "訪問日", "開始"],
      ["1950/04/01", "田中花子", "2026/12/09", "9:00"],
      ["1962/11/20", "佐藤太郎", "2026/12/10", "10:00"],
    ];
    expect(detectDateColumn(rows, "2026-12-08")).toEqual({
      columnIndex: 2,
      headerRowIndex: 0,
      headerName: "訪問日",
    });
  });

  it("タイトル行が先頭にあってもヘッダー行を見つける", () => {
    const rows = [
      ["訪問予定一覧"],
      ["日付", "職員", "利用者"],
      ["2026/12/09", "森本", "田中"],
    ];
    expect(detectDateColumn(rows, "2026-12-08")?.headerRowIndex).toBe(1);
  });

  it("日付列がなければ null", () => {
    expect(detectDateColumn([["職員", "利用者"], ["森本", "田中"]], "2026-12-08")).toBeNull();
  });
});

describe("pickTargetDate", () => {
  it("今日より後で訪問がある最初の日（0件の日は飛ばす）", () => {
    const dates = [
      { date: "2026-12-08", count: 5 },
      { date: "2026-12-09", count: 0 },
      { date: "2026-12-10", count: 3 },
    ];
    expect(pickTargetDate(dates, "2026-12-08")).toBe("2026-12-10");
  });

  it("訪問がなければ null", () => {
    expect(pickTargetDate([{ date: "2026-12-07", count: 2 }], "2026-12-08")).toBeNull();
  });
});

describe("analyzeZestCsv", () => {
  it("祝日でも訪問があれば対象日にする（金曜→祝日の月曜）", () => {
    // 2027-01-08(金) 時点で、1/9(土)・1/10(日)は訪問なし、1/11(月・成人の日)に訪問あり
    const csv = [
      "訪問日,職員,利用者",
      "2027/01/11,森本,田中",
      "2027/01/11,西原,佐藤",
      "2027/01/12,森本,鈴木",
      "合計,,3",
    ].join("\r\n");
    const { analysis } = analyzeZestCsv(utf8(csv), { todayKey: "2027-01-08", isHoliday: isJapaneseHoliday });
    expect(analysis.suggestedDate).toBe("2027-01-11");
    expect(analysis.rowCount).toBe(3);
    expect(analysis.skippedRowCount).toBe(1);
    const jan11 = analysis.dates.find((d) => d.date === "2027-01-11");
    expect(jan11).toMatchObject({ count: 2, dow: 1, isHoliday: true, isFuture: true });
  });

  it("土曜に訪問があれば土曜を対象日にする", () => {
    const csv = "日付,利用者\n2026/12/12,田中\n2026/12/14,佐藤\n";
    const { analysis } = analyzeZestCsv(utf8(csv), { todayKey: "2026-12-11" });
    expect(analysis.suggestedDate).toBe("2026-12-12");
    // 間の日曜（0件）も一覧に並ぶ
    expect(analysis.dates.map((d) => [d.date, d.count])).toEqual([
      ["2026-12-12", 1],
      ["2026-12-13", 0],
      ["2026-12-14", 1],
    ]);
  });

  it("今日以前の行は数えるが対象日にはしない", () => {
    const csv = "日付,利用者\n2026/12/08,田中\n2026/12/09,佐藤\n";
    const { analysis } = analyzeZestCsv(utf8(csv), { todayKey: "2026-12-08" });
    expect(analysis.pastRowCount).toBe(1);
    expect(analysis.suggestedDate).toBe("2026-12-09");
  });

  it("日付列がないCSVはエラー", () => {
    expect(() => analyzeZestCsv(utf8("職員,利用者\n森本,田中\n"), { todayKey: "2026-12-08" })).toThrow(ZestCsvError);
  });
});
