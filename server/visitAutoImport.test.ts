/**
 * 訪問割当て自動取込（受け口・19:40の自動実行・CSVの選び方・期間チェック・Chat通知）のテスト
 */
import { describe, it, expect, vi } from "vitest";
import {
  addDaysKey,
  checkCsvPeriod,
  formatAutoImportChat,
  inboxPurgeBefore,
  jstMs,
  nextAutoImportRunAt,
  parseAutoImportEnabled,
  parseAutoImportTime,
  pickManualTargetDate,
  promptBaseDayKey,
  selectEveningCsv,
  shouldRunAutoImport,
} from "../shared/visitAutoImport";
import { appendRunLog, describeRunOutcome, type RunLogEntry } from "../shared/visitAutoAssignRun";
import { handleZestCsvInbox, inboxKeyMatches } from "./visitAssignInbox";
import {
  __resetAutoImportLockForTest,
  getLastManualRerun,
  previewManualRerunTarget,
  runVisitAutoImportIfDue,
  runVisitAutoImportNow,
  startVisitAutoImportNow,
  type AutoImportDeps,
} from "./visitAutoImport";
import { runAutoAssignStep1, runAutoAssignStep2, type AutoAssignDeps } from "./visitAutoAssignRunner";
import {
  buildSourceMessage,
  evaluateAutoAssignAnswer,
  fillPromptDates,
  finalizeAutoAssign,
  prepareCsvForAutoAssign,
  type AssignPayload,
  type GeminiTurn,
} from "./visitAutoAssign";

// ===== ZEST CSV（実際のエクスポートと同じ54列・全セル引用符・UTF-8 BOM） =====
const ZEST_HEADER_NAMES = [
  "ID", "予定種別", "タイトル", "職員ロック", "日時固定", "キャンセル", "キャンセル理由", "利用者（姓）", "利用者（名）", "利用者ID",
  "利用者番号", "サービス", "サービスID", "サービス提供時間", "予備時間（前）", "予備時間（後）", "職種", "同行職員1の職種", "同行職員2の職種",
  "性別", "日付", "開始時刻", "終了時刻", "開始可能時間帯（From）", "開始可能時間帯（To）", "看護オプション", "処置オプション",
  "サービスプラン内容", "予定メモ", "必読チェック", "担当職員（姓）", "担当職員（名）", "担当職員ID", "同行職員1（姓）", "同行職員1（名）",
  "同行職員1ID", "同行職員1加算なしチェック", "同行職員2（姓）", "同行職員2（名）", "同行職員2ID", "同行職員2加算なしチェック", "会議URL",
  "場所", "非公開予定", "所要時間", "参加者（姓）", "参加者（名）", "参加者ID", "地域連携機関", "地域連携者（姓）", "地域連携者（名）",
  "対象職員（姓）", "対象職員（名）", "対象職員ID",
];
const quote = (cells: string[]) => cells.map((c) => `"${c.replace(/"/g, '""')}"`).join(",");
let seq = 0;
function row(cols: { date: string; start: string; end: string; pl: string; pf: string; sl: string; sf: string }) {
  const v: Record<string, string> = {
    ID: `ev${++seq}`,
    予定種別: "サービスプラン予定",
    職員ロック: "FALSE",
    日時固定: "FALSE",
    キャンセル: "FALSE",
    "利用者（姓）": cols.pl,
    "利用者（名）": cols.pf,
    利用者ID: `p-${cols.pl}${cols.pf}`,
    サービス: "精神科訪問看護",
    日付: cols.date,
    開始時刻: cols.start,
    終了時刻: cols.end,
    必読チェック: "FALSE",
    "担当職員（姓）": cols.sl,
    "担当職員（名）": cols.sf,
  };
  return quote(ZEST_HEADER_NAMES.map((h) => v[h] ?? ""));
}
function csvBytes(rows: string[]): Uint8Array {
  return new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode([quote(ZEST_HEADER_NAMES), ...rows].join("\r\n"))]);
}
const toB64 = (b: Uint8Array) => Buffer.from(b).toString("base64");

// 金曜 12/11 の夜に、次の訪問日 12/14（月）〜14日後 12/28 のCSVが届く想定
const TODAY = "2026-12-11";
const TARGET = "2026-12-14";
const EVENING_FILE = "events_20261214-20261228_こころの訪問看護ステーションひなた.csv";
const NOON_FILE = "events_20261211-20261214_こころの訪問看護ステーションひなた.csv";
const EVENING_ROWS = [
  row({ date: TARGET, start: "09:00", end: "10:00", pl: "田中", pf: "花子", sl: "森本", sf: "智保" }),
  row({ date: "2026-12-16", start: "10:00", end: "11:00", pl: "田中", pf: "花子", sl: "西原", sf: "ゆかり" }),
  row({ date: "2026-12-28", start: "09:00", end: "10:00", pl: "田中", pf: "花子", sl: "森本", sf: "智保" }),
];
const EVENING_BYTES = csvBytes(EVENING_ROWS);
const NOON_BYTES = csvBytes([
  row({ date: TODAY, start: "09:00", end: "10:00", pl: "田中", pf: "花子", sl: "森本", sf: "智保" }),
  row({ date: TARGET, start: "09:00", end: "10:00", pl: "田中", pf: "花子", sl: "森本", sf: "智保" }),
]);
const ANSWER = "【森本智保】\n［田中花子］次回訪問日時12月16日10時00分";
const PROMPTS = [
  { id: 1, title: "①スケジュール割り当て", body: "・今日の日付：\n・明日の日付：\n指示①", sortOrder: 0, updatedAt: null },
  { id: 2, title: "②スケジュール割り当て（ダブルチェック）", body: "指示②", sortOrder: 1, updatedAt: null },
];
const STAFF = [{ id: 1, name: "森本智保" }, { id: 2, name: "西原ゆかり" }];
const PATIENTS = [{ id: 10, name: "田中花子", team: "天理", active: 1 }];

const at = (hm: string, day = TODAY) => {
  const [h, m] = hm.split(":").map(Number);
  return jstMs(day, h, m);
};

type Inbox = { id: number; fileName: string; receivedAt: number; body: Uint8Array };

function makeDeps(opts: {
  inbox?: Inbox[];
  now?: number;
  assigned?: string[];
  autoConfirm?: boolean;
  enabled?: boolean;
  lastRun?: string | null;
  answer?: string;
  gemini?: (turns: GeminiTurn[]) => Promise<string>;
}) {
  const chats: string[] = [];
  const logs: RunLogEntry[] = [];
  const replaced: Array<{ date: string; by: { id: number; name: string } }> = [];
  const payloads: AssignPayload[] = [];
  const geminiCalls: GeminiTurn[][] = [];
  let lastRun = opts.lastRun ?? null;
  const assigned = new Set(opts.assigned ?? []);
  const inbox = opts.inbox ?? [];
  const deps: AutoImportDeps = {
    getSharedPrompts: async () => PROMPTS,
    callGemini:
      opts.gemini ??
      (async (turns) => {
        geminiCalls.push(turns);
        return opts.answer ?? ANSWER;
      }),
    getStaff: async () => STAFF,
    getPatients: async () => PATIENTS,
    getAutoConfirm: async () => opts.autoConfirm ?? true,
    replaceAssignments: async (payload, by) => {
      replaced.push({ date: payload.date, by });
      payloads.push(payload);
      assigned.add(payload.date);
      return { insertedCount: payload.assignments.reduce((n, a) => n + a.visits.length, 0), userCount: payload.assignments.length };
    },
    addRunLog: async (e) => {
      logs.push(e);
    },
    saveVisitDays: async () => {},
    nowMs: () => opts.now ?? at("19:40"),
    time: { h: 19, m: 40 },
    isEnabled: async () => opts.enabled ?? true,
    getLastRun: async () => lastRun,
    setLastRun: async (k) => {
      lastRun = k;
    },
    listInbox: async () => inbox.map(({ id, fileName, receivedAt }) => ({ id, fileName, receivedAt })),
    getInboxBody: async (id) => {
      const r = inbox.find((x) => x.id === id);
      return r ? toB64(r.body) : null;
    },
    purgeInbox: async () => 0,
    hasAssignments: async (d) => assigned.has(d),
    getNextVisitDay: async () => TARGET,
    postChat: async (t) => {
      chats.push(t);
    },
  };
  return { deps, chats, logs, replaced, payloads, geminiCalls, getLastRun: () => lastRun };
}

const noon: Inbox = { id: 1, fileName: NOON_FILE, receivedAt: at("11:41"), body: NOON_BYTES };
/** CSVに次の予定がない（次回訪問を計算できない）夕方のCSV。AIが日時を答えると止まる */
const eveningNoNext: Inbox = { id: 3, fileName: EVENING_FILE, receivedAt: at("19:31"), body: csvBytes(EVENING_ROWS.slice(0, 1)) };
const evening: Inbox = { id: 2, fileName: EVENING_FILE, receivedAt: at("19:31"), body: EVENING_BYTES };

// ===== 受け口 =====
describe("受け口（POST /api/visit-assign/zest-csv-inbox）", () => {
  const save = vi.fn(async () => ({ id: 7, receivedAt: at("19:31") }));

  it("合言葉が違えば401で拒否し、保存しない", async () => {
    save.mockClear();
    const r = await handleZestCsvInbox(
      { key: "wrong", body: { fileName: EVENING_FILE, csvBase64: toB64(EVENING_BYTES) } },
      { expectedKey: "correct-secret-key", save },
    );
    expect(r.status).toBe(401);
    expect(save).not.toHaveBeenCalled();
    const r2 = await handleZestCsvInbox({ key: undefined, body: {} }, { expectedKey: "correct-secret-key", save });
    expect(r2.status).toBe(401);
  });

  it("合言葉が未設定なら受け付けない（503）", async () => {
    const r = await handleZestCsvInbox({ key: "x", body: {} }, { expectedKey: "", save });
    expect(r.status).toBe(503);
  });

  it("合言葉が合えばファイル名とCSV（base64）を保存する。中身が空・base64でなければ400", async () => {
    save.mockClear();
    const r = await handleZestCsvInbox(
      { key: "correct-secret-key", body: { fileName: EVENING_FILE, csvBase64: toB64(EVENING_BYTES) } },
      { expectedKey: "correct-secret-key", save },
    );
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(true);
    expect(save).toHaveBeenCalledWith({ fileName: EVENING_FILE, csvBase64: toB64(EVENING_BYTES) });
    const bad = await handleZestCsvInbox(
      { key: "correct-secret-key", body: { fileName: EVENING_FILE, csvBase64: "これは不正" } },
      { expectedKey: "correct-secret-key", save },
    );
    expect(bad.status).toBe(400);
  });

  it("合言葉の比較は長さ違いでも落ちない", () => {
    expect(inboxKeyMatches("abc", "abcd")).toBe(false);
    expect(inboxKeyMatches(" abcd ", "abcd")).toBe(true);
  });
});

// ===== CSVの選び方・保存期間 =====
describe("使うCSVの選び方", () => {
  it("今日18:45以降に受け取ったうち最新の1つを選ぶ（昼のCSVは使わない）", () => {
    const later = { id: 3, fileName: EVENING_FILE, receivedAt: at("19:35") };
    expect(selectEveningCsv([noon, evening, later], at("19:40"))?.id).toBe(3);
    expect(selectEveningCsv([noon], at("19:40"))).toBeNull();
    expect(selectEveningCsv([{ id: 4, fileName: EVENING_FILE, receivedAt: at("18:44") }], at("19:40"))).toBeNull();
    expect(selectEveningCsv([{ id: 5, fileName: EVENING_FILE, receivedAt: at("18:45") }], at("19:40"))?.id).toBe(5);
  });

  it("今日かどうかは受信日時で決める（昨日の夕方に受け取ったCSVは使わない。ファイル名の日付は見ない）", () => {
    const yesterday = { id: 6, fileName: `events_${TODAY.replace(/-/g, "")}-20261225_x.csv`, receivedAt: at("19:31", "2026-12-10") };
    expect(selectEveningCsv([yesterday], at("19:40"))).toBeNull();
  });

  it("7日より古いCSVは削除の対象になる", () => {
    const now = at("19:40");
    const cutoff = inboxPurgeBefore(now);
    expect(at("19:39", "2026-12-04") < cutoff).toBe(true);
    expect(at("19:41", "2026-12-04") < cutoff).toBe(false);
  });
});

// ===== 実行時刻 =====
describe("実行時刻", () => {
  it("既定は19:40。環境変数 HH:MM で変えられる", () => {
    expect(parseAutoImportTime(undefined)).toEqual({ h: 19, m: 40 });
    expect(parseAutoImportTime("20:05")).toEqual({ h: 20, m: 5 });
    expect(parseAutoImportTime("25:00")).toEqual({ h: 19, m: 40 });
    expect(parseAutoImportEnabled("")).toBe(true);
    expect(parseAutoImportEnabled("false")).toBe(false);
  });

  it("19:40を過ぎていて今日まだなら実行。実行済みなら実行しない（再起動しても二重にならない）", () => {
    const time = { h: 19, m: 40 };
    expect(shouldRunAutoImport({ nowMs: at("19:39"), time, lastRunKey: null })).toBe(false);
    expect(shouldRunAutoImport({ nowMs: at("19:40"), time, lastRunKey: null })).toBe(true);
    expect(shouldRunAutoImport({ nowMs: at("21:10"), time, lastRunKey: "2026-12-10" })).toBe(true);
    expect(shouldRunAutoImport({ nowMs: at("19:41"), time, lastRunKey: TODAY })).toBe(false);
    expect(shouldRunAutoImport({ nowMs: at("23:30"), time, lastRunKey: null })).toBe(false);
  });

  it("次回実行時刻：実行前は今日19:40、実行後は明日19:40", () => {
    const time = { h: 19, m: 40 };
    expect(nextAutoImportRunAt({ nowMs: at("10:00"), time, lastRunKey: null })).toBe(new Date(at("19:40")).toISOString());
    expect(nextAutoImportRunAt({ nowMs: at("19:45"), time, lastRunKey: TODAY })).toBe(
      new Date(at("19:40", "2026-12-12")).toISOString(),
    );
  });
});

// ===== 期間チェック =====
describe("CSVの期間チェック（対象日〜14日後）", () => {
  const dates = [
    { date: TARGET, count: 1 },
    { date: "2026-12-28", count: 1 },
  ];
  it("対象日から始まり14日後まで入っていれば問題なし", () => {
    expect(checkCsvPeriod({ targetDate: TARGET, fileName: EVENING_FILE, dates })).toBeNull();
    expect(addDaysKey(TARGET, 14)).toBe("2026-12-28");
  });
  it("開始日が対象日と違えば止める", () => {
    expect(checkCsvPeriod({ targetDate: TARGET, fileName: NOON_FILE, dates })).toMatch(/開始日/);
  });
  it("14日後まで入っていなければ止める", () => {
    expect(
      checkCsvPeriod({ targetDate: TARGET, fileName: "events_20261214-20261221_x.csv", dates }),
    ).toMatch(/14日後/);
  });
  it("ファイル名から期間が読めないときは訪問のある日で判断する", () => {
    expect(checkCsvPeriod({ targetDate: TARGET, fileName: "zest.csv", dates })).toBeNull();
    expect(checkCsvPeriod({ targetDate: TARGET, fileName: "zest.csv", dates: dates.slice(0, 1) })).toMatch(/14日後/);
  });
});

// ===== 19:40の自動取込 =====
describe("自動取込（19:40）", () => {
  it("夕方のCSVで①②を実行し、問題0件なら「自動取込」として確定する（Chatは送らない）", async () => {
    const t = makeDeps({ inbox: [noon, evening] });
    const r = await runVisitAutoImportIfDue(t.deps);
    expect(r).toMatchObject({ status: "confirmed", targetDate: TARGET, chatSent: false });
    expect(t.replaced).toEqual([{ date: TARGET, by: { id: 0, name: "自動取込" } }]);
    expect(t.logs).toHaveLength(1);
    expect(t.logs[0]).toMatchObject({ outcome: "confirmed", ranBy: "自動取込", date: TARGET });
    expect(t.chats).toEqual([]);
    expect(t.getLastRun()).toBe(TODAY);
  });

  it("CSVの全期間（対象日〜14日後）が①②に渡る", async () => {
    const t = makeDeps({ inbox: [evening] });
    await runVisitAutoImportIfDue(t.deps);
    expect(t.geminiCalls).toHaveLength(2);
    const source = t.geminiCalls[0][0].text;
    for (const d of [TARGET, "2026-12-16", "2026-12-28"]) expect(source).toContain(d);
    // ②は①と同じソースの会話の続き
    expect(t.geminiCalls[1][0].text).toBe(source);
    expect(t.geminiCalls[1][2].text).toBe("指示②");
  });

  it("18:45より前に受け取ったCSV（昼のCSV）しかなければ取り込まず、Chatで知らせる", async () => {
    const t = makeDeps({ inbox: [noon] });
    const r = await runVisitAutoImportIfDue(t.deps);
    expect(r).toMatchObject({ status: "missing_csv", targetDate: TARGET, chatSent: true });
    expect(t.geminiCalls).toHaveLength(0);
    expect(t.replaced).toHaveLength(0);
    expect(t.chats).toHaveLength(1);
    expect(t.chats[0]).toContain("夕方のZEST CSVが届いていません");
    expect(t.chats[0]).toContain("12/14（月）");
    expect(t.logs[0]).toMatchObject({ outcome: "stopped", ranBy: "自動取込" });
  });

  it("CSVが届いていなくても、次の訪問日が確定済みならChatは送らない", async () => {
    const t = makeDeps({ inbox: [], assigned: [TARGET] });
    const r = await runVisitAutoImportIfDue(t.deps);
    expect(r).toMatchObject({ status: "missing_csv_already_assigned", chatSent: false });
    expect(t.chats).toEqual([]);
    expect(t.logs).toEqual([]);
  });

  it("対象日が確定済みなら上書きせず、通知もしない（Geminiも呼ばない）", async () => {
    const t = makeDeps({ inbox: [evening], assigned: [TARGET] });
    const r = await runVisitAutoImportIfDue(t.deps);
    expect(r).toMatchObject({ status: "already_assigned", targetDate: TARGET, chatSent: false });
    expect(t.replaced).toEqual([]);
    expect(t.geminiCalls).toHaveLength(0);
    expect(t.chats).toEqual([]);
  });

  it("開始日が対象日と違うCSVは確定せずに止め、Chatで知らせる", async () => {
    const t = makeDeps({
      inbox: [{ id: 9, fileName: "events_20261211-20261228_x.csv", receivedAt: at("19:31"), body: EVENING_BYTES }],
    });
    const r = await runVisitAutoImportIfDue(t.deps);
    expect(r).toMatchObject({ status: "period_stop", chatSent: true });
    expect(t.geminiCalls).toHaveLength(0);
    expect(t.replaced).toEqual([]);
    expect(t.chats[0]).toContain("開始日");
  });

  it("14日後まで入っていないCSVは確定せずに止め、Chatで知らせる", async () => {
    const t = makeDeps({
      inbox: [{ id: 9, fileName: "events_20261214-20261220_x.csv", receivedAt: at("19:31"), body: EVENING_BYTES }],
    });
    const r = await runVisitAutoImportIfDue(t.deps);
    expect(r).toMatchObject({ status: "period_stop", chatSent: true });
    expect(t.replaced).toEqual([]);
    expect(t.chats[0]).toContain("14日後");
  });

  it("チェックで問題があって止まったら、直後にChatで理由を送る（氏名は書かない）", async () => {
    const t = makeDeps({ inbox: [eveningNoNext], answer: "【森本智保】\n［田中花子］次回訪問日時12月20日10時00分" });
    const r = await runVisitAutoImportIfDue(t.deps);
    expect(r).toMatchObject({ status: "stopped", targetDate: TARGET, chatSent: true });
    expect(t.replaced).toEqual([]);
    expect(t.logs[0]).toMatchObject({ outcome: "stopped", ranBy: "自動取込" });
    expect(t.chats[0]).toContain("止めました");
    expect(t.chats[0]).toContain("次回訪問の違い");
    for (const name of ["田中", "花子", "森本", "智保", "西原"]) expect(t.chats[0]).not.toContain(name);
  });

  it("エラーで止まったら、直後にChatで知らせて実行記録に残す", async () => {
    const t = makeDeps({
      inbox: [evening],
      gemini: async () => {
        throw new Error("Gemini 503");
      },
    });
    const r = await runVisitAutoImportIfDue(t.deps);
    expect(r).toMatchObject({ status: "error", targetDate: TARGET, chatSent: true });
    expect(t.chats[0]).toContain("エラーで止まりました");
    expect(t.chats[0]).toContain("Gemini 503");
    expect(t.logs[0]).toMatchObject({ outcome: "error", ranBy: "自動取込" });
  });

  it("自動確定がオフ（試行）なら確定しない", async () => {
    const t = makeDeps({ inbox: [evening], autoConfirm: false });
    const r = await runVisitAutoImportIfDue(t.deps);
    expect(r.status).toBe("trial");
    expect(t.replaced).toEqual([]);
  });

  it("自動取込がオフなら何もしない。今日実行済み・19:40前も何もしない", async () => {
    const off = makeDeps({ inbox: [evening], enabled: false });
    expect((await runVisitAutoImportIfDue(off.deps)).status).toBe("disabled");
    expect(off.geminiCalls).toHaveLength(0);

    const done = makeDeps({ inbox: [evening], lastRun: TODAY });
    expect((await runVisitAutoImportIfDue(done.deps)).status).toBe("not_time");

    const early = makeDeps({ inbox: [evening], now: at("19:39") });
    expect((await runVisitAutoImportIfDue(early.deps)).status).toBe("not_time");
  });

  it("Chatの文面に氏名を書かない（CSVが届いていないとき）", () => {
    const t = formatAutoImportChat({ kind: "missing_csv", targetDate: TARGET, time: { h: 19, m: 40 } });
    expect(t).toContain("19:40");
    expect(t).toContain("18:45");
  });
});

// ===== 停止理由の詳細 =====
const MISMATCH_ANSWER = "【森本智保】\n［田中花子］次回訪問日時12月20日10時00分";

describe("停止理由の詳細（管理画面用）", () => {
  it("次回訪問の違いで止めたとき、利用者名・担当職員・①②の値・CSVの値を実行記録に残す", async () => {
    const t = makeDeps({ inbox: [eveningNoNext], answer: MISMATCH_ANSWER });
    await runVisitAutoImportIfDue(t.deps);
    const log = t.logs[0];
    expect(log).toMatchObject({ outcome: "stopped", problemCount: 1 });
    expect(log.details).toEqual([
      expect.objectContaining({
        kind: "next_visit_mismatch",
        label: "次回訪問の違い（CSVとの差）",
        patientName: "田中花子",
        staffName: "森本智保",
        ai: "12/20 10:00",
        csv: "未定",
      }),
    ]);
    // reasons（Chatにも使う）には氏名を入れない
    expect(JSON.stringify(log.reasons)).not.toMatch(/田中|花子|森本|智保/);
  });

  it("詳細があってもChatの文面は今と同じで、氏名は入らない", async () => {
    const t = makeDeps({ inbox: [eveningNoNext], answer: MISMATCH_ANSWER });
    await runVisitAutoImportIfDue(t.deps);
    expect(t.chats).toHaveLength(1);
    expect(t.chats[0]).toBe(
      formatAutoImportChat({
        kind: "stopped",
        targetDate: TARGET,
        time: { h: 19, m: 40 },
        reasons: [{ label: "次回訪問の違い（CSVとの差）", count: 1 }],
      }),
    );
    for (const name of ["田中", "花子", "森本", "智保", "西原", "12/20"]) expect(t.chats[0]).not.toContain(name);
  });

  it("サーバーログに氏名を出さない", async () => {
    const spies = [vi.spyOn(console, "log"), vi.spyOn(console, "error"), vi.spyOn(console, "warn")].map((s) =>
      s.mockImplementation(() => {}),
    );
    try {
      const t = makeDeps({ inbox: [eveningNoNext], answer: MISMATCH_ANSWER });
      await runVisitAutoImportIfDue(t.deps);
      const out = spies.flatMap((s) => s.mock.calls.map((c) => c.map(String).join(" "))).join("\n");
      for (const name of ["田中", "花子", "森本", "智保", "西原"]) expect(out).not.toContain(name);
    } finally {
      spies.forEach((s) => s.mockRestore());
    }
  });

  it("CSVの期間で止めたときも、理由の説明を詳細に残す", async () => {
    const t = makeDeps({
      inbox: [{ id: 9, fileName: "events_20261214-20261220_x.csv", receivedAt: at("19:31"), body: EVENING_BYTES }],
    });
    await runVisitAutoImportIfDue(t.deps);
    expect(t.logs[0].details?.[0]).toMatchObject({ kind: "auto_import_csv_period", label: "CSVの期間が合わない" });
    expect(t.logs[0].details?.[0].message).toContain("14日後");
  });

  it("氏名を含む詳細は7日を過ぎた記録から消す（件数と理由の種類は残す）", () => {
    const now = at("19:40");
    const old: RunLogEntry = {
      date: "2026-12-01",
      ranAt: new Date(now - 8 * 86400000).toISOString(),
      outcome: "stopped",
      autoConfirm: true,
      staffCount: 1,
      visitCount: 1,
      problemCount: 1,
      reasons: [{ kind: "next_visit_mismatch", label: "次回訪問の違い（CSVとの差）", count: 1 }],
      details: [{ kind: "next_visit_mismatch", label: "x", message: "田中花子", patientName: "田中花子" }],
    };
    const fresh: RunLogEntry = { ...old, date: TARGET, ranAt: new Date(now).toISOString() };
    const next = appendRunLog([old], fresh, 60, now);
    expect(next[0].details).toHaveLength(1);
    expect(next[1].details).toBeUndefined();
    expect(next[1].reasons).toEqual(old.reasons);
  });
});

// ===== 次回訪問の補正（CSVの値を正とする） =====
describe("次回訪問がCSVと違っても、CSVの値に直して確定する", () => {
  const csvNext = { patientName: "田中花子", nextVisitDate: "2026-12-16", nextVisitTime: "10:00" };
  const expectCorrected = (t: ReturnType<typeof makeDeps>) => {
    expect(t.payloads).toHaveLength(1);
    expect(t.payloads[0].assignments[0].visits).toEqual([expect.objectContaining(csvNext)]);
    expect(t.logs[0]).toMatchObject({ outcome: "confirmed", problemCount: 0, nextVisitCorrectedCount: 1 });
    expect(t.logs[0].details).toEqual([
      expect.objectContaining({
        kind: "next_visit_corrected", patientName: "田中花子", staffName: "森本智保", ai: "12/20 10:00", csv: "12/16 10:00",
      }),
    ]);
    expect(describeRunOutcome(t.logs[0])).toBe("確定しました（1名・1件／次回訪問補正1件）");
    expect(t.chats).toEqual([]);
  };

  it("19:40の自動取込（Chatは送らず、サーバーログに氏名を出さない）", async () => {
    const spies = [vi.spyOn(console, "log"), vi.spyOn(console, "error"), vi.spyOn(console, "warn")].map((s) =>
      s.mockImplementation(() => {}),
    );
    try {
      const t = makeDeps({ inbox: [evening], answer: MISMATCH_ANSWER });
      expect(await runVisitAutoImportIfDue(t.deps)).toMatchObject({ status: "confirmed", chatSent: false });
      expectCorrected(t);
      const out = spies.flatMap((s) => s.mock.calls.map((c) => c.map(String).join(" "))).join("\n");
      for (const name of ["田中", "花子", "森本", "智保", "西原"]) expect(out).not.toContain(name);
    } finally {
      spies.forEach((s) => s.mockRestore());
    }
  });

  it("受信済みCSVで今すぐ再実行", async () => {
    const t = makeDeps({ inbox: [evening], answer: MISMATCH_ANSWER, now: at("21:00") });
    expect((await runVisitAutoImportNow(t.deps, { id: 7, name: "管理者A" })).status).toBe("confirmed");
    expectCorrected(t);
  });

  it("管理画面へのCSV手動投入（画面に返すプレビューもCSVの値）", async () => {
    const t = makeDeps({});
    const r = await runAutoAssignStep2(t.deps, {
      bytes: EVENING_BYTES, todayKey: TODAY, targetDate: TARGET, answer1: ANSWER, assignedBy: { id: 5, name: "管理者" },
    });
    // makeDeps の既定の回答は正しいので補正なし
    expect(r.corrections).toEqual([]);
    const t2 = makeDeps({ answer: MISMATCH_ANSWER });
    const r2 = await runAutoAssignStep2(t2.deps, {
      bytes: EVENING_BYTES, todayKey: TODAY, targetDate: TARGET, answer1: MISMATCH_ANSWER, assignedBy: { id: 5, name: "管理者" },
    });
    expect(r2.decision).toBe("confirm");
    expect(r2.corrections).toHaveLength(1);
    expect(r2.preview.assignments[0].visits[0]).toMatchObject(csvNext);
    expectCorrected(t2);
  });

  it("補正の詳細も7日で消え、件数は残る", () => {
    const now = at("19:40");
    const old: RunLogEntry = {
      date: "2026-12-01", ranAt: new Date(now - 8 * 86400000).toISOString(), outcome: "confirmed", autoConfirm: true,
      staffCount: 1, visitCount: 1, insertedCount: 1, problemCount: 0, reasons: [], nextVisitCorrectedCount: 1,
      details: [{ kind: "next_visit_corrected", label: "x", message: "田中花子", patientName: "田中花子" }],
    };
    const [, kept] = appendRunLog([old], { ...old, ranAt: new Date(now).toISOString() }, 60, now);
    expect(kept.details).toBeUndefined();
    expect(describeRunOutcome(kept)).toBe("確定しました（1名・1件／次回訪問補正1件）");
  });
});

// ===== 受信済みCSVで今すぐ再実行 =====
describe("受信済みCSVで今すぐ再実行", () => {
  const ADMIN = { id: 7, name: "管理者A" };

  it("最後に受け取ったCSVで19:40と同じ処理を行い、実行者・assignedByは押した人。Chatは送らない", async () => {
    const t = makeDeps({ inbox: [noon, evening], now: at("21:00") });
    const r = await runVisitAutoImportNow(t.deps, ADMIN);
    expect(r).toMatchObject({ status: "confirmed", targetDate: TARGET, chatSent: false });
    expect(t.replaced).toEqual([{ date: TARGET, by: ADMIN }]);
    expect(t.logs[0]).toMatchObject({ outcome: "confirmed", ranBy: "管理者A" });
    expect(t.chats).toEqual([]);
    // 19:40 の「今日は実行した」には触らない
    expect(t.getLastRun()).toBeNull();
  });

  it("確定済みの日は上書きしない（Geminiも呼ばない）", async () => {
    const t = makeDeps({ inbox: [evening], assigned: [TARGET], now: at("21:00") });
    const r = await runVisitAutoImportNow(t.deps, ADMIN);
    expect(r).toMatchObject({ status: "already_assigned", targetDate: TARGET });
    expect(t.replaced).toEqual([]);
    expect(t.geminiCalls).toHaveLength(0);
    expect(t.chats).toEqual([]);
  });

  it("問題があれば止めて、詳細を押した人の名前で残す（Chatは送らない）", async () => {
    const t = makeDeps({ inbox: [eveningNoNext], answer: MISMATCH_ANSWER, now: at("21:00") });
    const r = await runVisitAutoImportNow(t.deps, ADMIN);
    expect(r.status).toBe("stopped");
    expect(t.replaced).toEqual([]);
    expect(t.logs[0]).toMatchObject({ outcome: "stopped", ranBy: "管理者A" });
    expect(t.logs[0].details?.[0]).toMatchObject({ patientName: "田中花子", ai: "12/20 10:00", csv: "未定" });
    expect(t.chats).toEqual([]);
  });

  it("18:45より前に受け取ったCSVでも、最後に受け取ったものを使う（期間が合わなければ止める）", async () => {
    const t = makeDeps({ inbox: [noon], now: at("12:00") });
    const r = await runVisitAutoImportNow(t.deps, ADMIN);
    expect(r.status).toBe("period_stop");
    expect(t.replaced).toEqual([]);
    expect(t.logs[0]).toMatchObject({ outcome: "stopped", ranBy: "管理者A" });
  });

  it("受け取ったCSVがなければ何もしない", async () => {
    const t = makeDeps({ inbox: [] });
    expect((await runVisitAutoImportNow(t.deps, ADMIN)).status).toBe("no_inbox_csv");
    expect(t.logs).toEqual([]);
  });

  it("実行中は二重に始めず、19:40の実行も待たせる", async () => {
    __resetAutoImportLockForTest();
    let open!: () => void;
    const gate = new Promise<void>((res) => (open = res));
    const t = makeDeps({
      inbox: [evening],
      now: at("21:00"),
      gemini: async () => {
        await gate;
        return ANSWER;
      },
    });
    expect(startVisitAutoImportNow(t.deps, ADMIN)).toEqual({ started: true });
    expect(startVisitAutoImportNow(t.deps, ADMIN)).toEqual({ started: false });
    // 19:40 は見送り、「今日は実行した」とは記録しない（次の1分でもう一度試す）
    const scheduled = makeDeps({ inbox: [evening] });
    expect((await runVisitAutoImportIfDue(scheduled.deps)).status).toBe("busy");
    expect(scheduled.getLastRun()).toBeNull();
    open();
    await vi.waitFor(() => expect(getLastManualRerun()).toMatchObject({ status: "confirmed", ranBy: "管理者A" }));
    expect(t.replaced).toEqual([{ date: TARGET, by: ADMIN }]);
    // 終わればまた始められる
    expect((await runVisitAutoImportIfDue(scheduled.deps)).status).toBe("confirmed");
  });
});

// ===== 再実行・手動CSVの対象日（CSVの開始日・今日以降）=====
describe("再実行の対象日（CSVの開始日。今日も含む）", () => {
  const ADMIN = { id: 7, name: "管理者A" };
  // evening は 12/14（月）〜12/28 のCSV
  const DAY_BEFORE = "2026-12-13";
  const NEXT_DAY = "2026-12-15";

  it("当日の朝（12/14 04:00）に12/14開始のCSVで再実行 → 対象日12/14で実行され、①には前日を「今日」として渡す", async () => {
    const t = makeDeps({ inbox: [evening], now: at("04:00", TARGET) });
    const r = await runVisitAutoImportNow(t.deps, ADMIN);
    expect(r).toMatchObject({ status: "confirmed", targetDate: TARGET });
    expect(t.replaced).toEqual([{ date: TARGET, by: ADMIN }]);
    const first = t.geminiCalls[0][0].text;
    expect(first).toContain(`（CSVの日付列では ${TARGET}）`);
    expect(first).toMatch(/今日の日付：【2026年12月13日/);
  });

  it("前日夜（12/13 21:00）に12/14開始のCSVで再実行 → 対象日12/14", async () => {
    const t = makeDeps({ inbox: [evening], now: at("21:00", DAY_BEFORE) });
    const r = await runVisitAutoImportNow(t.deps, ADMIN);
    expect(r).toMatchObject({ status: "confirmed", targetDate: TARGET });
    expect(t.geminiCalls[0][0].text).toMatch(/今日の日付：【2026年12月13日/);
  });

  it("開始日が昨日のCSV → 「CSVが古いため止めました」と実行記録に残して止まる（Geminiは呼ばない）", async () => {
    const t = makeDeps({ inbox: [evening], now: at("09:00", NEXT_DAY) });
    const r = await runVisitAutoImportNow(t.deps, ADMIN);
    expect(r).toMatchObject({ status: "stale_csv", targetDate: TARGET, chatSent: false });
    expect(t.geminiCalls).toHaveLength(0);
    expect(t.replaced).toEqual([]);
    expect(t.logs).toHaveLength(1);
    expect(t.logs[0]).toMatchObject({ outcome: "stopped", ranBy: "管理者A", date: NEXT_DAY });
    expect(t.logs[0].reasons[0]).toMatchObject({ kind: "auto_import_csv_stale", label: "CSVが古いため止めました" });
    expect(t.chats).toEqual([]);
  });

  it("当日の朝でも、対象日が確定済みなら上書きせず止まる", async () => {
    const t = makeDeps({ inbox: [evening], now: at("04:00", TARGET), assigned: [TARGET] });
    const r = await runVisitAutoImportNow(t.deps, ADMIN);
    expect(r).toMatchObject({ status: "already_assigned", targetDate: TARGET });
    expect(t.geminiCalls).toHaveLength(0);
    expect(t.replaced).toEqual([]);
  });

  it("19:40の自動取込の対象日は変わらない（今日より後の最初の訪問日）", async () => {
    // 12/14 19:31 に 12/14 開始のCSVが届いても、19:40 は今日（12/14）を対象にしない
    const sameDay: Inbox = { id: 3, fileName: EVENING_FILE, receivedAt: at("19:31", TARGET), body: EVENING_BYTES };
    const t = makeDeps({ inbox: [sameDay], now: at("19:40", TARGET) });
    const r = await runVisitAutoImportIfDue(t.deps);
    expect(r).toMatchObject({ status: "period_stop", targetDate: "2026-12-16" });
    expect(t.replaced).toEqual([]);
    // 前日夜の通常のケースはこれまでどおり
    const normal = makeDeps({ inbox: [evening] });
    expect(await runVisitAutoImportIfDue(normal.deps)).toMatchObject({ status: "confirmed", targetDate: TARGET });
    expect(normal.geminiCalls[0][0].text).toMatch(/今日の日付：【2026年12月11日/);
  });

  it("押す前の対象日の下見：当日・確定済み・古いCSV・CSVなし", async () => {
    expect(await previewManualRerunTarget(makeDeps({ inbox: [evening] }).deps, at("04:00", TARGET))).toEqual({
      status: "ok",
      date: TARGET,
      alreadyAssigned: false,
    });
    expect(
      await previewManualRerunTarget(makeDeps({ inbox: [evening], assigned: [TARGET] }).deps, at("04:00", TARGET)),
    ).toMatchObject({ status: "ok", date: TARGET, alreadyAssigned: true });
    expect(await previewManualRerunTarget(makeDeps({ inbox: [evening] }).deps, at("09:00", NEXT_DAY))).toMatchObject({
      status: "stale",
      date: TARGET,
    });
    expect(await previewManualRerunTarget(makeDeps({ inbox: [] }).deps, at("09:00", NEXT_DAY))).toMatchObject({ status: "no_csv" });
  });

  it("pickManualTargetDate / promptBaseDayKey", () => {
    const dates = [
      { date: "2026-12-14", count: 0 },
      { date: "2026-12-15", count: 3 },
      { date: "2026-12-16", count: 2 },
    ];
    expect(pickManualTargetDate(dates, "2026-12-15")).toEqual({ kind: "ok", date: "2026-12-15" });
    expect(pickManualTargetDate(dates, "2026-12-14")).toEqual({ kind: "ok", date: "2026-12-15" });
    expect(pickManualTargetDate(dates, "2026-12-16")).toEqual({ kind: "stale", date: "2026-12-15" });
    expect(pickManualTargetDate([{ date: "2026-12-15", count: 0 }], "2026-12-15")).toEqual({ kind: "none" });
    expect(promptBaseDayKey("2026-12-15", "2026-12-15")).toBe("2026-12-14");
    expect(promptBaseDayKey("2026-12-15", "2026-12-14")).toBe("2026-12-14");
    expect(promptBaseDayKey("2026-12-17", "2026-12-15")).toBe("2026-12-15");
  });
});

// ===== 手動実行（ZEST CSVから自動作成）が今と同じであること =====
describe("手動実行（画面の①→②）は今までと同じ", () => {
  it("①②に渡す会話・照合・確定判断が、共通化前の処理と同じ結果になる", async () => {
    const t = makeDeps({});
    const deps: AutoAssignDeps = t.deps;
    const bytes = EVENING_BYTES;
    const r1 = await runAutoAssignStep1(deps, { bytes, todayKey: TODAY, targetDate: TARGET });
    const r2 = await runAutoAssignStep2(deps, {
      bytes,
      todayKey: TODAY,
      targetDate: TARGET,
      answer1: r1.answer1,
      ranBy: "管理者",
      assignedBy: { id: 5, name: "管理者" },
    });

    // 共通化前（routers.ts にあった処理）と同じ手順で計算した結果
    const prepared = prepareCsvForAutoAssign(bytes, TODAY, TARGET);
    const first = buildSourceMessage(prepared.sourceCsv, fillPromptDates(PROMPTS[0].body, TODAY, TARGET));
    expect(t.geminiCalls[0]).toEqual([{ role: "user", text: first }]);
    expect(t.geminiCalls[1]).toEqual([
      { role: "user", text: first },
      { role: "model", text: ANSWER },
      { role: "user", text: PROMPTS[1].body },
    ]);
    const old = evaluateAutoAssignAnswer({ prepared, targetDate: TARGET, answer1: ANSWER, answer2: ANSWER, staff: STAFF, patients: PATIENTS });
    const oldFinal = await finalizeAutoAssign({
      targetDate: TARGET,
      autoConfirm: true,
      problems: old.problems,
      corrections: old.corrections,
      preview: old.preview,
      ranBy: "管理者",
      assign: async () => ({ insertedCount: 1, userCount: 1 }),
    });
    expect(r2.preview).toEqual(old.preview);
    expect(r2.problems).toEqual(old.problems);
    expect(r2.decision).toBe(oldFinal.decision);
    expect(r2.decision).toBe("confirm");
    expect(r2.result).toEqual({ insertedCount: 1, userCount: 1 });
    expect(t.replaced).toEqual([{ date: TARGET, by: { id: 5, name: "管理者" } }]);
    expect(t.logs[0]).toMatchObject({ outcome: "confirmed", ranBy: "管理者" });
    expect(r1).toMatchObject({ prompt1Title: PROMPTS[0].title, prompt2Title: PROMPTS[1].title });
  });
});
