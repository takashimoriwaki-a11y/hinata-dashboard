/**
 * 訪問割当て自動取込の受け口：Apps Script から ZEST CSV を受け取り、DBに保存する。
 * POST /api/visit-assign/zest-csv-inbox
 *   ヘッダー X-Inbox-Key: 合言葉（環境変数 VISIT_ASSIGN_INBOX_KEY）
 *   本文 JSON: { fileName: string, csvBase64: string }
 * 受け取って保存するだけで、割当ては実行しない（毎日19:40の自動取込が使う）。CSVの中身はログに出さない。
 */
import { timingSafeEqual } from "crypto";

const MAX_BASE64_LENGTH = 14_000_000;

/** 合言葉を時間差の出ない方法で比べる */
export function inboxKeyMatches(given: string | null | undefined, expected: string): boolean {
  if (!given) return false;
  const a = Buffer.from(given.trim());
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export type InboxRequest = { key: string | null | undefined; body: unknown };
export type InboxResponse = { status: number; body: Record<string, unknown> };

export async function handleZestCsvInbox(
  req: InboxRequest,
  deps: {
    expectedKey: string | null | undefined;
    save: (input: { fileName: string; csvBase64: string }) => Promise<{ id: number; receivedAt: number }>;
  },
): Promise<InboxResponse> {
  const expected = deps.expectedKey?.trim();
  if (!expected) return { status: 503, body: { ok: false, error: "受け口の合言葉が未設定です" } };
  if (!inboxKeyMatches(req.key, expected)) {
    console.warn("[VisitAutoImport] 受け口：合言葉が違うため拒否しました");
    return { status: 401, body: { ok: false, error: "合言葉が違います" } };
  }
  const body = (req.body ?? {}) as { fileName?: unknown; csvBase64?: unknown };
  const fileName = typeof body.fileName === "string" ? body.fileName.trim() : "";
  const csvBase64 = typeof body.csvBase64 === "string" ? body.csvBase64.replace(/\s+/g, "") : "";
  if (!fileName || !csvBase64 || csvBase64.length > MAX_BASE64_LENGTH || !/^[A-Za-z0-9+/]+=*$/.test(csvBase64)) {
    return { status: 400, body: { ok: false, error: "fileName と csvBase64（base64）が必要です" } };
  }
  try {
    const saved = await deps.save({ fileName, csvBase64 });
    console.log(
      `[VisitAutoImport] CSVを受け取りました #${saved.id} ${fileName} ${Math.round((csvBase64.length * 3) / 4 / 1024)}KB`,
    );
    return { status: 200, body: { ok: true, id: saved.id, receivedAt: new Date(saved.receivedAt).toISOString() } };
  } catch (e) {
    console.error("[VisitAutoImport] 受け口で保存に失敗:", e instanceof Error ? e.message : e);
    return { status: 500, body: { ok: false, error: "保存に失敗しました" } };
  }
}
