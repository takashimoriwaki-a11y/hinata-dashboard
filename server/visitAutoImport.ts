/**
 * 訪問割当て自動取込：毎日19:40（JST）に、今日18:45以降に受け取った最新のZEST CSVで
 * 管理画面の「ZEST CSVから自動作成」と同じ処理（読込→①→②・照合・確定判断）を実行する。
 *
 * - 対象日の決め方（pickTargetDate）・停止条件・確定判断（finalizeAutoAssign）は画面と同じ
 * - 対象日がすでに確定済み（割当てあり）なら上書きせず、何も送らずに終える
 * - CSVが届いていなければ取り込まず Chat へ知らせる（対象日が確定済みなら送らない）
 * - CSVの期間が「対象日〜14日後」でなければ確定せずに止めて Chat へ知らせる
 * - 止まった・エラーのときは直後に Chat へ理由を送る（氏名は書かない）
 *
 * 管理画面の「受信済みCSVで今すぐ再実行」（runVisitAutoImportNow）も同じ処理を使う。
 * そのときは受け口で最後に受け取ったCSVを使い、実行者は押した人、Chat は送らない（結果は画面に出す）。
 * 再実行の対象日だけは 19:40 と決め方が違う：CSVの開始日（今日以降。当日の朝に当日分をやり直せる）。
 * 停止条件・確定済みの日は上書きしないルールは同じ。
 *
 * DB・Gemini・Chat は deps で受け取る（テストで差し替えるため）。
 */
import { analyzeZestCsv, ZestCsvError } from "../shared/zestCsv";
import { summarizeProblems, type RunLogEntry } from "../shared/visitAutoAssignRun";
import {
  AUTO_IMPORT_RAN_BY,
  autoImportStopLog,
  checkCsvPeriod,
  formatAutoImportChat,
  jstDateKey,
  pickManualTargetDate,
  promptBaseDayKey,
  selectEveningCsv,
  shouldRunAutoImport,
  type InboxCsvMeta,
} from "../shared/visitAutoImport";
import { loadZestCsvForAutoAssign, runAutoAssignAll, type AutoAssignDeps } from "./visitAutoAssignRunner";

/** 自動取込で割当てを保存するときの assignedBy（ログインユーザーではないため 0） */
export const AUTO_IMPORT_ASSIGNED_BY = { id: 0, name: AUTO_IMPORT_RAN_BY };

export type AutoImportDeps = AutoAssignDeps & {
  nowMs: () => number;
  time: { h: number; m: number };
  isEnabled: () => Promise<boolean>;
  getLastRun: () => Promise<string | null>;
  setLastRun: (dateKey: string) => Promise<void>;
  listInbox: () => Promise<InboxCsvMeta[]>;
  getInboxBody: (id: number) => Promise<string | null>;
  purgeInbox: (nowMs: number) => Promise<number>;
  hasAssignments: (date: string) => Promise<boolean>;
  /** CSVが届いていないときの「次の訪問日」（20:00リマインドと同じ決め方） */
  getNextVisitDay: (todayKey: string) => Promise<string>;
  postChat: (text: string) => Promise<void>;
};

export type AutoImportStatus =
  | "disabled"
  | "not_time"
  | "missing_csv"
  | "missing_csv_already_assigned"
  | "no_target"
  | "already_assigned"
  | "period_stop"
  | "confirmed"
  | "stopped"
  | "trial"
  | "error"
  /** 再実行ボタン：CSVの開始日が今日より前（CSVが古い） */
  | "stale_csv"
  /** 別の実行（19:40 または再実行ボタン）が動いている */
  | "busy"
  /** 再実行ボタン：受け口にCSVが1つもない */
  | "no_inbox_csv";

export type AutoImportResult = { status: AutoImportStatus; targetDate?: string; chatSent: boolean };

/** 1回の実行の設定（19:40 と再実行ボタンで違うところ） */
type RunOptions = {
  /** 受信CSVの一覧から使うものを選ぶ */
  pickCsv: (rows: InboxCsvMeta[]) => InboxCsvMeta | null;
  ranBy: string;
  assignedBy: { id: number; name: string };
  /** 止まった・エラーのとき Chat へ送るか */
  notify: boolean;
  /**
   * 対象日の決め方
   * - next_visit_day：19:40 の自動取込。今日より後で訪問がある最初の日
   * - csv_start：再実行ボタン。CSVの開始日（今日以降。今日も含む）
   */
  targetMode: "next_visit_day" | "csv_start";
};

/** 19:40 の自動取込と再実行ボタンが同時に動かないようにする */
let running: { startedAt: number; ranBy: string } | null = null;

/** 実行中かどうか（画面表示用） */
export function getAutoImportRunning(): { startedAt: number; ranBy: string } | null {
  return running;
}

async function withLock<T>(ranBy: string, nowMs: number, fn: () => Promise<T>): Promise<T | null> {
  if (running) return null;
  running = { startedAt: nowMs, ranBy };
  try {
    return await fn();
  } finally {
    running = null;
  }
}

/** テスト用：ロックを外す */
export function __resetAutoImportLockForTest() {
  running = null;
}

async function sendChat(deps: AutoImportDeps, opts: RunOptions, text: string): Promise<boolean> {
  if (!opts.notify) return false;
  try {
    await deps.postChat(text);
    return true;
  } catch (e) {
    console.error("[VisitAutoImport] Google Chat への送信に失敗:", e);
    return false;
  }
}

async function addLog(deps: AutoImportDeps, entry: RunLogEntry): Promise<void> {
  await deps.addRunLog(entry).catch((e) => console.error("[VisitAutoImport] 実行記録の保存に失敗:", e));
}

/**
 * 1分ごとに呼ぶ。実行時刻（既定19:40）を過ぎていて今日まだ実行していなければ実行する。
 * force=true は時刻・実行済みの判定を飛ばす（テスト用）。
 */
export async function runVisitAutoImportIfDue(deps: AutoImportDeps, opts: { force?: boolean } = {}): Promise<AutoImportResult> {
  const nowMs = deps.nowMs();
  const todayKey = jstDateKey(nowMs);
  if (!opts.force) {
    if (!shouldRunAutoImport({ nowMs, time: deps.time, lastRunKey: await deps.getLastRun() })) {
      return { status: "not_time", chatSent: false };
    }
  }
  // 再実行ボタンの処理中なら、この分は見送る（「実行した」とは記録しないので次の1分で実行する）
  if (running) return { status: "busy", chatSent: false };
  // 先に「今日は実行した」と記録する（途中で再起動しても二重に動かない。取りこぼしは20:00リマインドが拾う）
  await deps.setLastRun(todayKey);
  if (!(await deps.isEnabled())) {
    console.log(`[VisitAutoImport] ${todayKey} 自動取込はオフです`);
    return { status: "disabled", chatSent: false };
  }
  await deps.purgeInbox(nowMs).catch((e) => console.error("[VisitAutoImport] 古いCSVの削除に失敗:", e));
  const opts19: RunOptions = {
    pickCsv: (rows) => selectEveningCsv(rows, nowMs),
    ranBy: AUTO_IMPORT_RAN_BY,
    assignedBy: AUTO_IMPORT_ASSIGNED_BY,
    notify: true,
    targetMode: "next_visit_day",
  };
  const r = await withLock(AUTO_IMPORT_RAN_BY, nowMs, () => runVisitAutoImport(deps, nowMs, todayKey, opts19));
  return r ?? { status: "busy", chatSent: false };
}

/** 受信CSVのうち最後に受け取ったもの */
export function selectLatestCsv<T extends InboxCsvMeta>(rows: readonly T[]): T | null {
  if (rows.length === 0) return null;
  return [...rows].sort((a, b) => b.receivedAt - a.receivedAt || b.id - a.id)[0];
}

/**
 * 管理画面の「受信済みCSVで今すぐ再実行」。受け口で最後に受け取ったCSVで、19:40 と同じ処理を今すぐ1回実行する。
 * 対象日はCSVの開始日（今日以降なら実行。今日より前なら「CSVが古い」で止める）。19:40 とはここだけ違う。
 * 停止条件・確定済みの日は上書きしないルールは 19:40 と同じ。
 * 実行記録の実行者・割当ての assignedBy は押した人。Chat は送らない（結果は画面の実行記録に出す）。
 * 19:40 の「今日は実行した」の記録や自動取込のオン/オフには関係しない。
 */
export async function runVisitAutoImportNow(
  deps: AutoImportDeps,
  user: { id: number; name: string },
): Promise<AutoImportResult> {
  const nowMs = deps.nowMs();
  const todayKey = jstDateKey(nowMs);
  const opts: RunOptions = {
    pickCsv: selectLatestCsv,
    ranBy: user.name,
    assignedBy: user,
    notify: false,
    targetMode: "csv_start",
  };
  const r = await withLock(user.name, nowMs, async () => {
    if (!selectLatestCsv(await deps.listInbox())) return { status: "no_inbox_csv" as const, chatSent: false };
    return runVisitAutoImport(deps, nowMs, todayKey, opts);
  });
  return r ?? { status: "busy", chatSent: false };
}

async function runVisitAutoImport(
  deps: AutoImportDeps,
  nowMs: number,
  todayKey: string,
  opts: RunOptions,
): Promise<AutoImportResult> {
  let targetDate: string | undefined;
  try {
    const csv = opts.pickCsv(await deps.listInbox());
    if (!csv) {
      const next = await deps.getNextVisitDay(todayKey);
      if (await deps.hasAssignments(next)) {
        console.log(`[VisitAutoImport] ${todayKey} 夕方のCSVなし。次の訪問日 ${next} は確定済みのため何もしません`);
        return { status: "missing_csv_already_assigned", targetDate: next, chatSent: false };
      }
      console.log(`[VisitAutoImport] ${todayKey} 夕方のCSVが届いていません（次の訪問日 ${next}）`);
      await addLog(
        deps,
        autoImportStopLog({
          targetDate: next,
          nowMs,
          autoConfirm: await deps.getAutoConfirm(),
          reason: { kind: "auto_import_no_csv", label: "夕方のCSVが届いていない", count: 1 },
          ranBy: opts.ranBy,
        }),
      );
      const chatSent = await sendChat(deps, opts, formatAutoImportChat({ kind: "missing_csv", targetDate: next, time: deps.time }));
      return { status: "missing_csv", targetDate: next, chatSent };
    }

    const body = await deps.getInboxBody(csv.id);
    if (!body) throw new Error("受け取ったCSVを読み出せませんでした");
    const bytes = new Uint8Array(Buffer.from(body, "base64"));

    // 読込（画面の「CSVを読み込む」と同じ。訪問日の保存も行う）
    const analysis = await loadZestCsvForAutoAssign(deps, bytes, todayKey);
    console.log(
      `[VisitAutoImport] ${todayKey} CSV#${csv.id} 受信=${new Date(csv.receivedAt).toISOString()} rows=${analysis.rowCount} suggested=${analysis.suggestedDate}`,
    );
    if (opts.targetMode === "csv_start") {
      // 再実行ボタン：対象日＝CSVの開始日（今日以降）
      const t = pickManualTargetDate(analysis.dates, todayKey);
      if (t.kind !== "ok") {
        const reason =
          t.kind === "stale"
            ? { kind: "auto_import_csv_stale", label: "CSVが古いため止めました", count: 1 }
            : { kind: "auto_import_no_target", label: "CSVに訪問がない", count: 1 };
        const detail =
          t.kind === "stale" ? `CSVの開始日（${t.date}）が今日（${todayKey}）より前です` : "CSVに訪問がありません";
        console.log(`[VisitAutoImport] 再実行 ${todayKey} 止めます：${detail}`);
        await addLog(
          deps,
          autoImportStopLog({ targetDate: todayKey, nowMs, autoConfirm: await deps.getAutoConfirm(), reason, detail, ranBy: opts.ranBy }),
        );
        return { status: t.kind === "stale" ? "stale_csv" : "no_target", targetDate: t.kind === "stale" ? t.date : undefined, chatSent: false };
      }
      targetDate = t.date;
    } else if (!analysis.suggestedDate) {
      const next = await deps.getNextVisitDay(todayKey);
      if (await deps.hasAssignments(next)) return { status: "missing_csv_already_assigned", targetDate: next, chatSent: false };
      const reason = { kind: "auto_import_no_target", label: "CSVに今日より後の訪問がない", count: 1 };
      await addLog(
        deps,
        autoImportStopLog({ targetDate: next, nowMs, autoConfirm: await deps.getAutoConfirm(), reason, ranBy: opts.ranBy }),
      );
      const chatSent = await sendChat(deps, opts, formatAutoImportChat({ kind: "stopped", targetDate: next, time: deps.time, reasons: [reason] }));
      return { status: "no_target", targetDate: next, chatSent };
    } else {
      targetDate = analysis.suggestedDate;
    }

    // 手作業（または先の実行）で確定した日は上書きしない。通知もしない
    if (await deps.hasAssignments(targetDate)) {
      console.log(`[VisitAutoImport] 対象日 ${targetDate} は確定済みのため上書きしません`);
      return { status: "already_assigned", targetDate, chatSent: false };
    }

    const periodProblem = checkCsvPeriod({ targetDate, fileName: csv.fileName, dates: analysis.dates });
    if (periodProblem) {
      console.log(`[VisitAutoImport] 対象日 ${targetDate} CSVの期間が合わないため止めます：${periodProblem}`);
      const reason = { kind: "auto_import_csv_period", label: "CSVの期間が合わない", count: 1 };
      await addLog(
        deps,
        autoImportStopLog({
          targetDate,
          nowMs,
          autoConfirm: await deps.getAutoConfirm(),
          reason,
          detail: periodProblem,
          ranBy: opts.ranBy,
        }),
      );
      const chatSent = await sendChat(
        deps,
        opts,
        formatAutoImportChat({ kind: "stopped", targetDate, time: deps.time, reasons: [], detail: periodProblem }),
      );
      return { status: "period_stop", targetDate, chatSent };
    }

    // ①②のプロンプトは「今日」「明日（対象日）」の形。当日分のやり直しでは前日を「今日」として渡す（19:40 は今日のまま）
    const r = await runAutoAssignAll(deps, {
      bytes,
      todayKey: opts.targetMode === "csv_start" ? promptBaseDayKey(targetDate, todayKey) : todayKey,
      targetDate,
      ranBy: opts.ranBy,
      assignedBy: opts.assignedBy,
    });
    if (r.decision === "confirm" && r.result) {
      console.log(`[VisitAutoImport] 対象日 ${targetDate} を確定しました（${r.result.userCount}名・${r.result.insertedCount}件）`);
      return { status: "confirmed", targetDate, chatSent: false };
    }
    if (r.decision === "trial") {
      const chatSent = await sendChat(deps, opts, formatAutoImportChat({ kind: "trial", targetDate, time: deps.time }));
      return { status: "trial", targetDate, chatSent };
    }
    const chatSent = await sendChat(
      deps,
      opts,
      formatAutoImportChat({ kind: "stopped", targetDate, time: deps.time, reasons: summarizeProblems(r.problems) }),
    );
    return { status: "stopped", targetDate, chatSent };
  } catch (e) {
    const message = (e instanceof Error ? e.message : String(e)).slice(0, 200);
    console.error(`[VisitAutoImport] エラー（対象日 ${targetDate ?? "未定"}）:`, message);
    const date = targetDate ?? (await deps.getNextVisitDay(todayKey).catch(() => todayKey));
    await addLog(deps, {
      date,
      ranAt: new Date(nowMs).toISOString(),
      outcome: "error",
      autoConfirm: await deps.getAutoConfirm().catch(() => true),
      staffCount: 0,
      visitCount: 0,
      problemCount: 0,
      reasons: [],
      error: message,
      ranBy: opts.ranBy,
    });
    // CSVの先頭行の中身はChatに出さない（氏名が入りうるため）
    const detail = e instanceof ZestCsvError ? message.replace(/（先頭行[:：].*$/, "") : message;
    const chatSent = await sendChat(deps, opts, formatAutoImportChat({ kind: "error", targetDate: date, time: deps.time, detail }));
    return { status: "error", targetDate: date, chatSent };
  }
}

export type ManualRerunResult = AutoImportResult & { ranBy: string; startedAt: number; finishedAt: number };

/** 再実行ボタンの最後の結果（画面表示用。サーバーを再起動すると消える。実行記録は別に残る） */
let lastManualRerun: ManualRerunResult | null = null;

export function getLastManualRerun(): ManualRerunResult | null {
  return lastManualRerun;
}

/**
 * 再実行ボタン：①②は Gemini の待ち時間が長く、1つのリクエストで待つと通信が切れるため、
 * 裏で実行を始めてすぐ返す。結果は実行記録と getLastManualRerun() で画面に出す。
 * 別の実行が動いていれば始めない（started=false）。
 */
export function startVisitAutoImportNow(
  deps: AutoImportDeps,
  user: { id: number; name: string },
): { started: boolean } {
  if (running) return { started: false };
  const startedAt = deps.nowMs();
  // runVisitAutoImportNow はロックを同期的に取るので、この時点で running が入る
  void runVisitAutoImportNow(deps, user)
    .then((r) => {
      lastManualRerun = { ...r, ranBy: user.name, startedAt, finishedAt: deps.nowMs() };
      console.log(`[VisitAutoImport] 再実行ボタン 結果: ${r.status} 対象日=${r.targetDate ?? "-"}`);
    })
    .catch((e) => {
      console.error("[VisitAutoImport] 再実行ボタンでエラー:", e instanceof Error ? e.message : e);
      lastManualRerun = { status: "error", chatSent: false, ranBy: user.name, startedAt, finishedAt: deps.nowMs() };
    });
  return { started: true };
}

export type RerunTargetPreview = {
  /** ok：実行できる / stale：CSVが古い / none：CSVに訪問がない / no_csv：受け取ったCSVがない / unreadable：読めない */
  status: "ok" | "stale" | "none" | "no_csv" | "unreadable";
  date: string | null;
  /** 対象日が確定済み（押しても上書きしない） */
  alreadyAssigned: boolean;
};

/** 再実行ボタンを押す前に、対象日を画面に出すための下見（DBには何も書かない） */
export async function previewManualRerunTarget(
  deps: Pick<AutoImportDeps, "listInbox" | "getInboxBody" | "hasAssignments">,
  nowMs: number,
): Promise<RerunTargetPreview> {
  const todayKey = jstDateKey(nowMs);
  const csv = selectLatestCsv(await deps.listInbox());
  if (!csv) return { status: "no_csv", date: null, alreadyAssigned: false };
  try {
    const body = await deps.getInboxBody(csv.id);
    if (!body) return { status: "unreadable", date: null, alreadyAssigned: false };
    const { analysis } = analyzeZestCsv(new Uint8Array(Buffer.from(body, "base64")), { todayKey });
    const t = pickManualTargetDate(analysis.dates, todayKey);
    if (t.kind === "none") return { status: "none", date: null, alreadyAssigned: false };
    if (t.kind === "stale") return { status: "stale", date: t.date, alreadyAssigned: false };
    return { status: "ok", date: t.date, alreadyAssigned: await deps.hasAssignments(t.date) };
  } catch {
    return { status: "unreadable", date: null, alreadyAssigned: false };
  }
}
