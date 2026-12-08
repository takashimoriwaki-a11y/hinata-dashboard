/**
 * 試行モード用：自動割当ての結果と、手作業で割り当て済みの内容（daily_visit_assignments）を比較する。
 * 本番で自動確定を使う前に、数日分の結果が手作業と一致するかを確かめるためのもの。
 */
import { normalizeName } from "./visitAssignParser";

export type ComparableVisit = {
  patientName: string;
  nextVisitDate: string | null;
  nextVisitTime: string | null;
  /** 自動側のみ：CSV上でこの職員が担当か同行か（件数の内訳表示用。不明なら null/undefined） */
  role?: "main" | "companion" | null;
};
export type ComparableAssignment = {
  userId: number | null;
  userName: string;
  visits: ComparableVisit[];
};

export type CompareDiff = {
  kind: "staff_only_auto" | "staff_only_manual" | "visit_only_auto" | "visit_only_manual" | "next_visit_diff" | "order_diff";
  message: string;
};

export type CompareResult = {
  diffs: CompareDiff[];
  /** 利用者・次回訪問日時まで一致した行の件数（職員ごとの行。同行の訪問は担当・同行の2行になる） */
  matchedVisits: number;
  /** matchedVisits の内訳（自動側の role で数える） */
  matchedByRole: { main: number; companion: number; unknown: number };
  autoVisits: number;
  manualVisits: number;
};

/** DBの割当て行（slotIndex順に並んでいなくてもよい）を職員ごとにまとめる */
export function rowsToAssignments(
  rows: Array<{
    userId: number;
    userName: string;
    slotIndex: number;
    patientName: string;
    nextVisitDate: string | null;
    nextVisitTime: string | null;
  }>,
): ComparableAssignment[] {
  const byUser = new Map<number, { userName: string; rows: typeof rows }>();
  for (const r of rows) {
    const e = byUser.get(r.userId) ?? { userName: r.userName, rows: [] };
    e.rows.push(r);
    byUser.set(r.userId, e);
  }
  return Array.from(byUser.entries()).map(([userId, e]) => ({
    userId,
    userName: e.userName,
    visits: [...e.rows].sort((a, b) => a.slotIndex - b.slotIndex),
  }));
}

/** 次回訪問日時を比較用にそろえる。日付なし（未定）は時刻を見ない */
function nextKey(v: ComparableVisit): string {
  if (!v.nextVisitDate) return "未定";
  const t = v.nextVisitTime && v.nextVisitTime !== "unspecified" ? v.nextVisitTime : "";
  return `${v.nextVisitDate} ${t}`.trim();
}

function fmtNext(v: ComparableVisit): string {
  if (!v.nextVisitDate) return "未定";
  const [, m, d] = v.nextVisitDate.split("-").map(Number);
  const t = v.nextVisitTime && v.nextVisitTime !== "unspecified" ? ` ${v.nextVisitTime}` : "";
  return `${m}/${d}${t}`;
}

export function compareAssignments(auto: ComparableAssignment[], manual: ComparableAssignment[]): CompareResult {
  const staffKey = (a: ComparableAssignment) => (a.userId != null ? `id:${a.userId}` : `name:${normalizeName(a.userName)}`);
  const autoMap = new Map(auto.map((a) => [staffKey(a), a]));
  const manualMap = new Map(manual.map((a) => [staffKey(a), a]));
  const diffs: CompareDiff[] = [];
  let matchedVisits = 0;
  const matchedByRole = { main: 0, companion: 0, unknown: 0 };
  const count = (list: ComparableAssignment[]) => list.reduce((n, a) => n + a.visits.length, 0);

  for (const [k, m] of Array.from(manualMap.entries())) {
    const a = autoMap.get(k);
    if (!a) {
      diffs.push({
        kind: "staff_only_manual",
        message: `${m.userName}：手作業にだけあります（${m.visits.map((v) => v.patientName).join("、")}）`,
      });
      continue;
    }
    const remaining = a.visits.map((v, i) => ({ v, i, used: false }));
    const pairedOrder: number[] = [];
    for (const mv of m.visits) {
      const hit = remaining.find((x) => !x.used && normalizeName(x.v.patientName) === normalizeName(mv.patientName));
      if (!hit) {
        diffs.push({ kind: "visit_only_manual", message: `${m.userName}：${mv.patientName}さんは手作業にだけあります` });
        continue;
      }
      hit.used = true;
      pairedOrder.push(hit.i);
      if (nextKey(hit.v) === nextKey(mv)) {
        matchedVisits++;
        if (hit.v.role === "main") matchedByRole.main++;
        else if (hit.v.role === "companion") matchedByRole.companion++;
        else matchedByRole.unknown++;
      } else {
        diffs.push({
          kind: "next_visit_diff",
          message: `${m.userName}：${mv.patientName}さんの次回が違います（自動：${fmtNext(hit.v)} ／ 手作業：${fmtNext(mv)}）`,
        });
      }
    }
    for (const x of remaining.filter((x) => !x.used)) {
      diffs.push({ kind: "visit_only_auto", message: `${a.userName}：${x.v.patientName}さんは自動にだけあります` });
    }
    const sorted = [...pairedOrder].sort((x, y) => x - y);
    if (pairedOrder.some((n, i) => n !== sorted[i])) {
      diffs.push({
        kind: "order_diff",
        message: `${m.userName}：訪問順が違います（自動：${a.visits.map((v) => v.patientName).join(" → ")} ／ 手作業：${m.visits.map((v) => v.patientName).join(" → ")}）`,
      });
    }
  }
  for (const [k, a] of Array.from(autoMap.entries())) {
    if (!manualMap.has(k)) {
      diffs.push({
        kind: "staff_only_auto",
        message: `${a.userName}：自動にだけあります（${a.visits.map((v) => v.patientName).join("、")}）`,
      });
    }
  }

  return { diffs, matchedVisits, matchedByRole, autoVisits: count(auto), manualVisits: count(manual) };
}

/** 「64件（担当55＋同行9）」の形にする。内訳が不明な行があれば「＋不明n」を付ける */
export function formatCountWithRoles(total: number, byRole: { main: number; companion: number; unknown: number }): string {
  const parts = [`担当${byRole.main}`, `同行${byRole.companion}`];
  if (byRole.unknown > 0) parts.push(`不明${byRole.unknown}`);
  return `${total}件（${parts.join("＋")}）`;
}
