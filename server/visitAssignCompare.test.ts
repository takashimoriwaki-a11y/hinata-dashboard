/**
 * 試行モード：自動割当てと手作業の割当ての比較（shared/visitAssignCompare.ts）
 */
import { describe, it, expect } from "vitest";
import { compareAssignments, formatCountWithRoles, rowsToAssignments } from "../shared/visitAssignCompare";

const dbRow = (userId: number, userName: string, slotIndex: number, patientName: string, d: string | null, t: string | null) => ({
  userId, userName, slotIndex, patientName, nextVisitDate: d, nextVisitTime: t,
});

const manualRows = [
  dbRow(1, "森本智保", 1, "佐藤太郎", "2026-12-09", "15:00"),
  dbRow(1, "森本智保", 0, "田中花子", "2026-12-11", "09:30"),
  dbRow(1, "森本智保", 2, "佐藤太郎", null, "unspecified"),
  dbRow(2, "西原ゆかり", 0, "鈴木一郎", "2026-12-16", "14:00"),
];

const auto = [
  {
    userId: 1, userName: "森本智保",
    visits: [
      { patientName: "田中花子", nextVisitDate: "2026-12-11", nextVisitTime: "09:30" },
      { patientName: "佐藤太郎", nextVisitDate: "2026-12-09", nextVisitTime: "15:00" },
      { patientName: "佐藤太郎", nextVisitDate: "", nextVisitTime: "unspecified" },
    ],
  },
  { userId: 2, userName: "西原ゆかり", visits: [{ patientName: "鈴木 一郎", nextVisitDate: "2026-12-16", nextVisitTime: "14:00" }] },
];

describe("rowsToAssignments", () => {
  it("職員ごとにまとめ、slotIndex順に並べる", () => {
    const r = rowsToAssignments(manualRows);
    expect(r[0].visits.map((v) => v.patientName)).toEqual(["田中花子", "佐藤太郎", "佐藤太郎"]);
  });
});

describe("compareAssignments", () => {
  it("同じ内容なら差分0（未定の表し方・氏名の空白の違いは同じとみなす）", () => {
    const r = compareAssignments(auto, rowsToAssignments(manualRows));
    expect(r).toEqual({
      diffs: [],
      matchedVisits: 4,
      matchedByRole: { main: 0, companion: 0, unknown: 4 }, // role を付けていない自動側は「不明」
      autoVisits: 4,
      manualVisits: 4,
    });
  });

  it("次回訪問日時・利用者・職員・順番の差を出す", () => {
    const changed = [
      {
        ...auto[0],
        visits: [
          auto[0].visits[1], // 順番入れ替え
          { ...auto[0].visits[0], nextVisitTime: "10:30" }, // 次回違い
          { patientName: "山本次郎", nextVisitDate: "", nextVisitTime: "unspecified" }, // 自動だけ
        ],
      },
      { userId: 3, userName: "山田花子", visits: [{ patientName: "高橋誠一", nextVisitDate: "", nextVisitTime: "" }] },
    ];
    const r = compareAssignments(changed, rowsToAssignments(manualRows));
    expect(r.diffs.map((d) => d.kind).sort()).toEqual(
      ["next_visit_diff", "order_diff", "staff_only_auto", "staff_only_manual", "visit_only_auto", "visit_only_manual"].sort(),
    );
    expect(r.diffs.find((d) => d.kind === "next_visit_diff")?.message).toBe(
      "森本智保：田中花子さんの次回が違います（自動：12/11 10:30 ／ 手作業：12/11 09:30）",
    );
    expect(r.matchedVisits).toBe(1);
  });
});

describe("件数の内訳", () => {
  it("自動側の role で一致件数を担当・同行に分ける", () => {
    const withRoles = [
      { ...auto[0], visits: auto[0].visits.map((v, i) => ({ ...v, role: i === 2 ? ("companion" as const) : ("main" as const) })) },
      { ...auto[1], visits: auto[1].visits.map((v) => ({ ...v, role: "main" as const })) },
    ];
    const r = compareAssignments(withRoles, rowsToAssignments(manualRows));
    expect(r.matchedByRole).toEqual({ main: 3, companion: 1, unknown: 0 });
    expect(formatCountWithRoles(r.matchedVisits, r.matchedByRole)).toBe("4件（担当3＋同行1）");
  });

  it("差分で一致しなかった行は内訳に入れない", () => {
    const withRoles = [
      { ...auto[0], visits: auto[0].visits.map((v, i) => ({ ...v, role: "main" as const, nextVisitTime: i === 0 ? "10:30" : v.nextVisitTime })) },
      { ...auto[1], visits: auto[1].visits.map((v) => ({ ...v, role: "companion" as const })) },
    ];
    const r = compareAssignments(withRoles, rowsToAssignments(manualRows));
    expect(r.matchedVisits).toBe(3);
    expect(r.matchedByRole).toEqual({ main: 2, companion: 1, unknown: 0 });
  });

  it("内訳が不明な行があれば「不明」を付ける", () => {
    expect(formatCountWithRoles(64, { main: 55, companion: 9, unknown: 0 })).toBe("64件（担当55＋同行9）");
    expect(formatCountWithRoles(5, { main: 3, companion: 1, unknown: 1 })).toBe("5件（担当3＋同行1＋不明1）");
  });
});
