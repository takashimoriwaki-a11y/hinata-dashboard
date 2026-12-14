/**
 * 訪問割当て自動化の画面用API（tRPC）のテスト
 * - 実行記録の詳細（氏名を含む）は管理者だけに返す
 * - 「受信済みCSVで今すぐ再実行」は押した人の名前で実行し、確定済みの日は上書きしない
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { TrpcContext } from "./_core/context";
import type { RunLogEntry } from "../shared/visitAutoAssignRun";
import type { AutoImportDeps } from "./visitAutoImport";

const state = vi.hoisted(() => ({
  runLog: [] as unknown[],
  inbox: [] as Array<{ id: number; fileName: string; receivedAt: number }>,
  deps: null as unknown,
}));

vi.mock("./db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./db")>()),
  getVisitAutoConfirm: vi.fn(async () => true),
  getVisitAutoAssignRunLog: vi.fn(async () => state.runLog),
  getVisitAutoImportEnabled: vi.fn(async () => true),
  getVisitAutoImportLastRun: vi.fn(async () => null),
  listVisitAssignCsvInbox: vi.fn(async () => state.inbox),
}));

vi.mock("./visitAutoAssignDeps", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./visitAutoAssignDeps")>()),
  createAutoImportDeps: () => state.deps,
}));

import { appRouter } from "./routers";
import { getLastManualRerun } from "./visitAutoImport";

function ctxFor(role: "admin" | "super_admin" | "user", name = "管理者A"): TrpcContext {
  return {
    user: {
      id: 7,
      openId: "u7",
      email: "a@example.com",
      name,
      loginMethod: "google",
      role,
      createdAt: new Date(),
      updatedAt: new Date(),
      lastSignedIn: new Date(),
    } as NonNullable<TrpcContext["user"]>,
    req: { protocol: "https", headers: {} } as TrpcContext["req"],
    res: {} as TrpcContext["res"],
  };
}

const STOPPED: RunLogEntry = {
  date: "2026-12-15",
  ranAt: new Date().toISOString(),
  outcome: "stopped",
  autoConfirm: true,
  staffCount: 5,
  visitCount: 20,
  problemCount: 1,
  reasons: [{ kind: "next_visit_mismatch", label: "次回訪問の違い（CSVとの差）", count: 1 }],
  details: [
    {
      kind: "next_visit_mismatch",
      label: "次回訪問の違い（CSVとの差）",
      message: "森本智保：田中花子さんの次回訪問が違います（AI：12/20 10:00 ／ CSV：12/16 10:00）",
      staffName: "森本智保",
      patientName: "田中花子",
      ai: "12/20 10:00",
      csv: "12/16 10:00",
    },
  ],
  ranBy: "自動取込",
};

beforeEach(() => {
  state.runLog = [STOPPED];
  state.inbox = [];
  state.deps = null;
});

describe("autoAssignSettings（実行記録）", () => {
  it("止めた記録の詳細（利用者名・担当職員・①②の値・CSVの値）を管理者に返す", async () => {
    const r = await appRouter.createCaller(ctxFor("admin")).dailyVisitAssignments.autoAssignSettings();
    expect(r.runLog[0].details?.[0]).toMatchObject({
      patientName: "田中花子",
      staffName: "森本智保",
      ai: "12/20 10:00",
      csv: "12/16 10:00",
    });
    expect(r.autoImport.running).toBeNull();
  });

  it("管理者でなければ返さない", async () => {
    await expect(appRouter.createCaller(ctxFor("user")).dailyVisitAssignments.autoAssignSettings()).rejects.toThrow(
      "管理者のみ",
    );
  });
});

describe("rerunAutoImportNow（受信済みCSVで今すぐ再実行）", () => {
  function fakeDeps(opts: { assigned: string[] }) {
    const replaced: string[] = [];
    const logs: RunLogEntry[] = [];
    const chats: string[] = [];
    const gemini = vi.fn(async () => "");
    const deps = {
      nowMs: () => Date.now(),
      time: { h: 19, m: 40 },
      listInbox: async () => state.inbox,
      // 対象日は CSV から決まる。ここでは確定済みかどうかの判定までで止まることを見る
      getInboxBody: async () => null,
      hasAssignments: async (d: string) => opts.assigned.includes(d),
      replaceAssignments: async (p: { date: string }) => {
        replaced.push(p.date);
        return { insertedCount: 0, userCount: 0 };
      },
      addRunLog: async (e: RunLogEntry) => {
        logs.push(e);
      },
      getAutoConfirm: async () => true,
      getNextVisitDay: async () => "2026-12-15",
      postChat: async (t: string) => {
        chats.push(t);
      },
      callGemini: gemini,
    } as unknown as AutoImportDeps;
    return { deps, replaced, logs, chats, gemini };
  }

  it("管理者でなければ実行できない", async () => {
    state.inbox = [{ id: 1, fileName: "a.csv", receivedAt: Date.now() }];
    await expect(appRouter.createCaller(ctxFor("user")).dailyVisitAssignments.rerunAutoImportNow()).rejects.toThrow(
      "管理者のみ",
    );
  });

  it("受け取ったCSVがなければ始めない", async () => {
    await expect(appRouter.createCaller(ctxFor("admin")).dailyVisitAssignments.rerunAutoImportNow()).rejects.toThrow(
      "CSVがありません",
    );
  });

  it("押した人の名前で裏で実行し、結果を画面用APIで返す（読めないCSVはエラーとして押した人の名前で記録、Chatは送らない）", async () => {
    state.inbox = [{ id: 3, fileName: "events_20261215-20261229_x.csv", receivedAt: Date.now() }];
    const f = fakeDeps({ assigned: [] });
    state.deps = f.deps;
    const r = await appRouter.createCaller(ctxFor("super_admin", "管理者B")).dailyVisitAssignments.rerunAutoImportNow();
    expect(r.started).toBe(true);
    await vi.waitFor(() => expect(getLastManualRerun()?.ranBy).toBe("管理者B"));
    expect(getLastManualRerun()?.status).toBe("error");
    expect(f.logs[0]).toMatchObject({ outcome: "error", ranBy: "管理者B" });
    expect(f.replaced).toEqual([]);
    expect(f.chats).toEqual([]);
    const s = await appRouter.createCaller(ctxFor("admin")).dailyVisitAssignments.autoAssignSettings();
    expect(s.autoImport.lastManualRerun).toMatchObject({ status: "error", ranBy: "管理者B" });
  });
});
