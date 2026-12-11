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
 * DB・Gemini・Chat は deps で受け取る（テストで差し替えるため）。
 */
import { ZestCsvError } from "../shared/zestCsv";
import { summarizeProblems, type RunLogEntry } from "../shared/visitAutoAssignRun";
import {
  AUTO_IMPORT_RAN_BY,
  autoImportStopLog,
  checkCsvPeriod,
  formatAutoImportChat,
  jstDateKey,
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
  | "error";

export type AutoImportResult = { status: AutoImportStatus; targetDate?: string; chatSent: boolean };

async function sendChat(deps: AutoImportDeps, text: string): Promise<boolean> {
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
  // 先に「今日は実行した」と記録する（途中で再起動しても二重に動かない。取りこぼしは20:00リマインドが拾う）
  await deps.setLastRun(todayKey);
  if (!(await deps.isEnabled())) {
    console.log(`[VisitAutoImport] ${todayKey} 自動取込はオフです`);
    return { status: "disabled", chatSent: false };
  }
  await deps.purgeInbox(nowMs).catch((e) => console.error("[VisitAutoImport] 古いCSVの削除に失敗:", e));
  return runVisitAutoImport(deps, nowMs, todayKey);
}

async function runVisitAutoImport(deps: AutoImportDeps, nowMs: number, todayKey: string): Promise<AutoImportResult> {
  let targetDate: string | undefined;
  try {
    const csv = selectEveningCsv(await deps.listInbox(), nowMs);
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
        }),
      );
      const chatSent = await sendChat(deps, formatAutoImportChat({ kind: "missing_csv", targetDate: next, time: deps.time }));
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
    if (!analysis.suggestedDate) {
      const next = await deps.getNextVisitDay(todayKey);
      if (await deps.hasAssignments(next)) return { status: "missing_csv_already_assigned", targetDate: next, chatSent: false };
      const reason = { kind: "auto_import_no_target", label: "CSVに今日より後の訪問がない", count: 1 };
      await addLog(deps, autoImportStopLog({ targetDate: next, nowMs, autoConfirm: await deps.getAutoConfirm(), reason }));
      const chatSent = await sendChat(deps, formatAutoImportChat({ kind: "stopped", targetDate: next, time: deps.time, reasons: [reason] }));
      return { status: "no_target", targetDate: next, chatSent };
    }
    targetDate = analysis.suggestedDate;

    // 手作業（または先の実行）で確定した日は上書きしない。通知もしない
    if (await deps.hasAssignments(targetDate)) {
      console.log(`[VisitAutoImport] 対象日 ${targetDate} は確定済みのため上書きしません`);
      return { status: "already_assigned", targetDate, chatSent: false };
    }

    const periodProblem = checkCsvPeriod({ targetDate, fileName: csv.fileName, dates: analysis.dates });
    if (periodProblem) {
      console.log(`[VisitAutoImport] 対象日 ${targetDate} CSVの期間が合わないため止めます：${periodProblem}`);
      const reason = { kind: "auto_import_csv_period", label: "CSVの期間が合わない", count: 1 };
      await addLog(deps, autoImportStopLog({ targetDate, nowMs, autoConfirm: await deps.getAutoConfirm(), reason }));
      const chatSent = await sendChat(
        deps,
        formatAutoImportChat({ kind: "stopped", targetDate, time: deps.time, reasons: [], detail: periodProblem }),
      );
      return { status: "period_stop", targetDate, chatSent };
    }

    const r = await runAutoAssignAll(deps, {
      bytes,
      todayKey,
      targetDate,
      ranBy: AUTO_IMPORT_RAN_BY,
      assignedBy: AUTO_IMPORT_ASSIGNED_BY,
    });
    if (r.decision === "confirm" && r.result) {
      console.log(`[VisitAutoImport] 対象日 ${targetDate} を確定しました（${r.result.userCount}名・${r.result.insertedCount}件）`);
      return { status: "confirmed", targetDate, chatSent: false };
    }
    if (r.decision === "trial") {
      const chatSent = await sendChat(deps, formatAutoImportChat({ kind: "trial", targetDate, time: deps.time }));
      return { status: "trial", targetDate, chatSent };
    }
    const chatSent = await sendChat(
      deps,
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
      ranBy: AUTO_IMPORT_RAN_BY,
    });
    // CSVの先頭行の中身はChatに出さない（氏名が入りうるため）
    const detail = e instanceof ZestCsvError ? message.replace(/（先頭行[:：].*$/, "") : message;
    const chatSent = await sendChat(deps, formatAutoImportChat({ kind: "error", targetDate: date, time: deps.time, detail }));
    return { status: "error", targetDate: date, chatSent };
  }
}
