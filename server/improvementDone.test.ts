import { describe, expect, it } from "vitest";
import { attachImprovementDone, parseImprovementDoneMap, updateImprovementDoneMap } from "./improvementDone";

describe("業務改善意見箱の済", () => {
  it("壊れた値・空は空の記録として読む", () => {
    expect(parseImprovementDoneMap(null)).toEqual({});
    expect(parseImprovementDoneMap("not json")).toEqual({});
    expect(parseImprovementDoneMap("[1,2]")).toEqual({});
    expect(parseImprovementDoneMap('{"3":{"at":1,"by":"森脇 崇"},"x":{"at":2},"4":{"by":"a"}}')).toEqual({
      "3": { at: 1, by: "森脇 崇" },
    });
  });

  it("済にする・未対応に戻す", () => {
    const m1 = updateImprovementDoneMap({}, 5, true, "森脇 崇", 100);
    expect(m1).toEqual({ "5": { at: 100, by: "森脇 崇" } });
    const m2 = updateImprovementDoneMap(m1, 5, false, "森脇 崇", 200);
    expect(m2).toEqual({});
    expect(m1).toEqual({ "5": { at: 100, by: "森脇 崇" } }); // 元は変えない
  });

  it("一覧は未対応が先、済は後ろ（それぞれ元の新しい順）", () => {
    const rows = [{ id: 3 }, { id: 2 }, { id: 1 }];
    const out = attachImprovementDone(rows, { "2": { at: 9, by: "A" } });
    expect(out.map((r) => r.id)).toEqual([3, 1, 2]);
    expect(out[2]).toEqual({ id: 2, doneAt: 9, doneByName: "A" });
    expect(out[0].doneAt).toBeNull();
  });
});
