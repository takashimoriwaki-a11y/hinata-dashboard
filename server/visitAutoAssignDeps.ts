/**
 * 訪問割当て自動化の実処理（DB・Gemini・Google Chat）をつなぐ。
 * 画面（routers.ts）と自動取込（_core/index.ts のスケジューラー）の両方がここから deps を受け取る。
 */
import {
  addVisitAutoAssignRunLog,
  getAllPatientsIncludingInactive,
  getAllStaff,
  getSharedPrompts,
  getVisitAssignCsvInboxBody,
  getVisitAutoConfirm,
  getVisitAutoImportEnabled,
  getVisitAutoImportLastRun,
  getVisitDayStore,
  hasDailyVisitAssignmentsForDate,
  isJapaneseHoliday,
  listVisitAssignCsvInbox,
  purgeOldVisitAssignCsvInbox,
  replaceDailyVisitAssignments,
  saveVisitDaysFromCsv,
  setVisitAutoImportLastRun,
} from "./db";
import { broadcastEvent } from "./_core/sse";
import { callGemini } from "./visitAutoAssign";
import type { AutoAssignDeps } from "./visitAutoAssignRunner";
import type { AutoImportDeps } from "./visitAutoImport";
import { getNextVisitDay } from "../shared/visitDays";
import { parseAutoImportTime } from "../shared/visitAutoImport";

export function createAutoAssignDeps(): AutoAssignDeps {
  return {
    getSharedPrompts,
    callGemini,
    getStaff: getAllStaff,
    getPatients: () => getAllPatientsIncludingInactive(),
    getAutoConfirm: getVisitAutoConfirm,
    replaceAssignments: replaceDailyVisitAssignments,
    addRunLog: addVisitAutoAssignRunLog,
    saveVisitDays: saveVisitDaysFromCsv,
    isHoliday: isJapaneseHoliday,
    onConfirmed: () => broadcastEvent("dailyVisitAssignments"),
  };
}

/** 自動取込の実行時刻（環境変数 VISIT_ASSIGN_AUTO_IMPORT_TIME="HH:MM"、既定 19:40） */
export function getAutoImportTime() {
  return parseAutoImportTime(process.env.VISIT_ASSIGN_AUTO_IMPORT_TIME);
}

/** 未登録リマインドと同じ Google Chat（GOOGLE_CHAT_CHECKOUT_WEBHOOK_URL）へ送る */
export async function postVisitAssignChat(text: string): Promise<void> {
  const webhookUrl = process.env.GOOGLE_CHAT_CHECKOUT_WEBHOOK_URL?.trim();
  if (!webhookUrl) {
    console.warn("[VisitAutoImport] GOOGLE_CHAT_CHECKOUT_WEBHOOK_URL が未設定のため Chat 送信をスキップします");
    return;
  }
  const res = await fetch(webhookUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json; charset=UTF-8" },
    body: JSON.stringify({ text }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`Google Chat Webhook失敗: ${res.status} ${body}`);
  }
}

export function createAutoImportDeps(): AutoImportDeps {
  return {
    ...createAutoAssignDeps(),
    nowMs: () => Date.now(),
    time: getAutoImportTime(),
    isEnabled: getVisitAutoImportEnabled,
    getLastRun: getVisitAutoImportLastRun,
    setLastRun: setVisitAutoImportLastRun,
    listInbox: listVisitAssignCsvInbox,
    getInboxBody: getVisitAssignCsvInboxBody,
    purgeInbox: purgeOldVisitAssignCsvInbox,
    hasAssignments: hasDailyVisitAssignmentsForDate,
    getNextVisitDay: async (todayKey) => getNextVisitDay(todayKey, await getVisitDayStore()).date,
    postChat: postVisitAssignChat,
  };
}
