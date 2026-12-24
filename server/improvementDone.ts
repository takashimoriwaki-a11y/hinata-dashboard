/**
 * 業務改善意見箱の「済」の記録。
 * 提案テーブルに列を足さずに済むよう、app_settings の 1 キーに JSON で持つ
 * （本番DBのマイグレーションを手で流す必要がないため）。
 *   { "<提案ID>": { "at": 済にした日時(ms), "by": "済にした人の名前" } }
 */

export const IMPROVEMENT_DONE_SETTING_KEY = "improvement_done";

export interface ImprovementDoneEntry {
  at: number;
  by: string;
}

export type ImprovementDoneMap = Record<string, ImprovementDoneEntry>;

/** 保存されている JSON を読む（壊れていれば空として扱う） */
export function parseImprovementDoneMap(raw: string | null | undefined): ImprovementDoneMap {
  if (!raw) return {};
  try {
    const obj = JSON.parse(raw) as unknown;
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return {};
    const out: ImprovementDoneMap = {};
    for (const [id, v] of Object.entries(obj as Record<string, unknown>)) {
      const e = v as Partial<ImprovementDoneEntry> | null;
      if (!/^\d+$/.test(id) || !e || typeof e.at !== "number") continue;
      out[id] = { at: e.at, by: typeof e.by === "string" ? e.by : "" };
    }
    return out;
  } catch {
    return {};
  }
}

/** 済にする／未対応に戻す（新しいオブジェクトを返す） */
export function updateImprovementDoneMap(
  map: ImprovementDoneMap,
  id: number,
  done: boolean,
  byName: string,
  now: number,
): ImprovementDoneMap {
  const next: ImprovementDoneMap = { ...map };
  const key = String(id);
  if (done) next[key] = { at: now, by: byName };
  else delete next[key];
  return next;
}

/** 提案一覧に済の情報を付ける（未対応が先・それぞれ新しい順のまま） */
export function attachImprovementDone<T extends { id: number }>(
  rows: T[],
  map: ImprovementDoneMap,
): Array<T & { doneAt: number | null; doneByName: string | null }> {
  const withDone = rows.map((r) => {
    const e = map[String(r.id)];
    return { ...r, doneAt: e ? e.at : null, doneByName: e ? e.by : null };
  });
  return [...withDone.filter((r) => r.doneAt === null), ...withDone.filter((r) => r.doneAt !== null)];
}
