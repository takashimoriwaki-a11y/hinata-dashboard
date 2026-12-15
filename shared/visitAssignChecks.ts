/**
 * 自動割当てのチェック。
 * プロンプト①のルール（キャンセル除外・担当＋同行・開始時刻・担当者不問の次回訪問）をコードで再現した「正解」と、
 * Gemini（②ダブルチェック後）の回答を突き合わせる。問題が1つでもあれば自動確定しない。
 * ただし次回訪問日時はCSVから機械的に決まるため、先に applyCsvNextVisits でCSVの値に置き換える（違っても止めない）。
 */
import { cleanPersonName, type ZestVisit } from "./zestCsv";
import type { MatchStats, RawAssignment } from "./visitAssignParser";

export type ExpectedVisit = {
  patientName: string;
  start: string;
  nextVisitDate: string;
  nextVisitTime: string;
  /** 次回予定の担当職員がZESTで未設定 */
  nextIsUnassigned: boolean;
  line: number;
  /** この職員がその訪問の担当か同行か */
  role: VisitRole;
};
export type VisitRole = "main" | "companion";
export type ExpectedAssignment = { staffName: string; visits: ExpectedVisit[] };

/**
 * CSVから対象日の職員別リストと次回訪問日時を計算する。
 * - 有効な訪問 = 利用者名あり かつ キャンセルでない
 * - 担当職員が空欄の行は対象日のリストに入れない（→ unassignedOnTarget として報告）。
 *   ただし次回訪問の検索では、担当職員が空欄（担当未定）の予定も有効な予定として含める
 * - 同行職員1がいれば、その職員のリストにも入れる（role="companion"）
 * - 同行職員2は扱わない（→ companion2OnTarget として報告し、チェックで止める）
 * - 次回 = 同じ利用者（利用者IDがあればIDで判定）の有効な訪問のうち、(日付, 開始時刻) がこの訪問より後で最も近いもの。担当者は問わない
 */
export function computeExpectedAssignments(
  visits: ZestVisit[],
  targetDate: string,
): {
  assignments: ExpectedAssignment[];
  unassignedOnTarget: ZestVisit[];
  missingStartOnTarget: ZestVisit[];
  companion2OnTarget: ZestVisit[];
} {
  const valid = visits.filter((v) => !v.cancelled);
  const byPatient = new Map<string, ZestVisit[]>();
  for (const v of valid) {
    const list = byPatient.get(v.patientKey) ?? [];
    list.push(v);
    byPatient.set(v.patientKey, list);
  }
  const sortKey = (v: ZestVisit) => `${v.date} ${v.start || "99:99"} ${String(v.line).padStart(6, "0")}`;
  byPatient.forEach((list) => list.sort((a, b) => sortKey(a).localeCompare(sortKey(b))));

  const onTarget = valid.filter((v) => v.date === targetDate).sort((a, b) => sortKey(a).localeCompare(sortKey(b)));
  const unassignedOnTarget = onTarget.filter((v) => !v.staffName);
  const missingStartOnTarget = onTarget.filter((v) => !v.start);
  const companion2OnTarget = onTarget.filter((v) => !!v.companion2Name);

  const byStaff = new Map<string, ExpectedVisit[]>();
  for (const v of onTarget) {
    const list = byPatient.get(v.patientKey)!;
    const next = list.find((o) => o !== v && sortKey(o) > sortKey(v) && (o.date > v.date || o.start > v.start));
    const ev: Omit<ExpectedVisit, "role"> = {
      patientName: v.patientName,
      start: v.start,
      nextVisitDate: next?.date ?? "",
      nextVisitTime: next ? next.start : "unspecified",
      nextIsUnassigned: !!next && !next.staffName,
      line: v.line,
    };
    const roles: Array<[string | null, VisitRole]> = [[v.staffName, "main"], [v.companionName, "companion"]];
    for (const [staff, role] of roles) {
      if (!staff) continue;
      const list = byStaff.get(staff) ?? [];
      list.push({ ...ev, role });
      byStaff.set(staff, list);
    }
  }

  return {
    assignments: Array.from(byStaff.entries()).map(([staffName, vs]) => ({ staffName, visits: vs })),
    unassignedOnTarget,
    missingStartOnTarget,
    companion2OnTarget,
  };
}

/**
 * AIの回答（②）の各行が、CSV上でその職員の「担当」か「同行」かを判定する（比較の件数内訳用）。
 * runAssignmentChecks と同じく、職員ごと・利用者ごとに出現順で対応づける。CSVに対応する行がなければ null。
 * 戻り値は aiAssignments と同じ形（[職員][訪問]）。
 */
export function annotateVisitRoles(
  expected: Pick<ReturnType<typeof computeExpectedAssignments>, "assignments">,
  aiAssignments: RawAssignment[],
): Array<Array<VisitRole | null>> {
  const key = (s: string) => cleanPersonName(s);
  const remaining = new Map(
    expected.assignments.map((e) => [key(e.staffName), e.visits.map((v) => ({ v, used: false }))]),
  );
  return aiAssignments.map((a) => {
    const pool = remaining.get(key(a.userName)) ?? [];
    return a.visits.map((v) => {
      const hit = pool.find((x) => !x.used && key(x.v.patientName) === key(v.patientName));
      if (!hit) return null;
      hit.used = true;
      return hit.v.role;
    });
  });
}

export type CheckProblem = {
  kind:
    | "csv_unassigned"
    | "csv_missing_start"
    | "csv_companion2"
    | "ai_mentions_unassigned"
    | "ai_empty"
    | "unparsed_line"
    | "unmatched_user"
    | "unmatched_patient"
    | "missing_staff"
    | "extra_staff"
    | "missing_visit"
    | "extra_visit"
    | "next_visit_mismatch"
    | "order_mismatch";
  message: string;
  /** 画面（管理者のみ）で見せる詳細。氏名を含むため Chat・サーバーログには出さない */
  detail?: CheckProblemDetail;
};

/** 問題の詳細（どの利用者・職員の、何が違ったか） */
export type CheckProblemDetail = {
  staffName?: string;
  patientName?: string;
  /** ①②（AI）の値 */
  ai?: string;
  /** CSV／コードで計算した値 */
  csv?: string;
  /** 補足（CSVの行番号など） */
  note?: string;
};

const UNASSIGNED_RE = /未割り?当て?|未割付|担当(?:者|職員)?(?:なし|未定|未設定)/;

function fmtNext(date: string, time: string): string {
  if (!date) return "未定";
  const [, m, d] = date.split("-").map(Number);
  return time && time !== "unspecified" ? `${m}/${d} ${time}` : `${m}/${d}（時刻なし）`;
}

/** 次回訪問をCSVの値に直した1件（問題ではないので止めない）。氏名を含むため Chat・サーバーログには出さない */
export type NextVisitCorrection = {
  kind: "next_visit_corrected";
  message: string;
  detail: CheckProblemDetail;
};

/**
 * AIの回答の次回訪問日時を、CSVから計算した値に置き換える。違っていたものは corrections に残す。
 * - 対応づけは runAssignmentChecks と同じ（職員ごと・利用者ごとに出現順）
 * - CSVから次回の日時が計算できない訪問（期間内に次の予定がない・次の予定の開始時刻が空欄）は置き換えない。
 *   AIと食い違えば runAssignmentChecks の next_visit_mismatch で止まる
 * - CSVに対応する訪問がない行はそのまま（extra_visit などで止まる）
 */
export function applyCsvNextVisits(
  expected: Pick<ReturnType<typeof computeExpectedAssignments>, "assignments">,
  aiAssignments: RawAssignment[],
): { assignments: RawAssignment[]; corrections: NextVisitCorrection[] } {
  const key = (s: string) => cleanPersonName(s);
  const remaining = new Map(
    expected.assignments.map((e) => [
      key(e.staffName),
      { staffName: e.staffName, visits: e.visits.map((v) => ({ v, used: false })) },
    ]),
  );
  const corrections: NextVisitCorrection[] = [];
  const assignments = aiAssignments.map((a) => {
    const pool = remaining.get(key(a.userName));
    return {
      ...a,
      visits: a.visits.map((v) => {
        const hit = pool?.visits.find((x) => !x.used && key(x.v.patientName) === key(v.patientName));
        if (!pool || !hit) return v;
        hit.used = true;
        const ev = hit.v;
        if (!ev.nextVisitDate || !/^\d{2}:\d{2}$/.test(ev.nextVisitTime)) return v;
        if (v.nextVisitDate === ev.nextVisitDate && v.nextVisitTime === ev.nextVisitTime) return v;
        const ai = fmtNext(v.nextVisitDate, v.nextVisitTime || "");
        const csv = fmtNext(ev.nextVisitDate, ev.nextVisitTime);
        const note = ev.nextIsUnassigned ? "CSVの次回予定は担当職員が未設定です" : undefined;
        corrections.push({
          kind: "next_visit_corrected",
          message:
            `${pool.staffName}：${ev.patientName}さんの次回訪問をCSVの値に直しました（AI：${ai} → CSV：${csv}）` +
            (note ? `※${note}` : ""),
          detail: { staffName: pool.staffName, patientName: ev.patientName, ai, csv, ...(note ? { note } : {}) },
        });
        return { ...v, nextVisitDate: ev.nextVisitDate, nextVisitTime: ev.nextVisitTime };
      }),
    };
  });
  return { assignments, corrections };
}

export function runAssignmentChecks(input: {
  targetDate: string;
  expected: ReturnType<typeof computeExpectedAssignments>;
  /** ②の回答を解析し、次回訪問をCSVの値に直した結果（マスタ照合前の生の名前） */
  aiAssignments: RawAssignment[];
  unparsedLines: string[];
  /** ①・②の回答本文（「未割当て」の記載チェック用） */
  answerTexts: Array<{ label: string; text: string }>;
  /** マスタ照合結果 */
  matchStats: MatchStats;
  unmatchedUserNames: string[];
  unmatchedPatientNames: string[];
}): CheckProblem[] {
  const problems: CheckProblem[] = [];
  const { expected } = input;

  // --- CSV（ZEST）側 ---
  for (const v of expected.unassignedOnTarget) {
    problems.push({
      kind: "csv_unassigned",
      message: `ZESTで担当職員が未設定の訪問があります：${v.patientName}さん ${v.start || "時刻なし"}（CSV ${v.line}行目）`,
      detail: { patientName: v.patientName, csv: `${v.start || "時刻なし"} 担当職員なし`, note: `CSV ${v.line}行目` },
    });
  }
  for (const v of expected.missingStartOnTarget) {
    problems.push({
      kind: "csv_missing_start",
      message: `開始時刻が空欄の訪問があります：${v.patientName}さん（CSV ${v.line}行目）`,
      detail: { patientName: v.patientName, csv: "開始時刻なし", note: `CSV ${v.line}行目` },
    });
  }

  for (const v of expected.companion2OnTarget) {
    problems.push({
      kind: "csv_companion2",
      message:
        `同行職員2が入っている訪問があります（自動割当ては同行職員1までしか扱えません）：` +
        `${v.patientName}さん ${v.start || "時刻なし"} 同行職員2：${v.companion2Name}（CSV ${v.line}行目）`,
      detail: {
        patientName: v.patientName,
        csv: `${v.start || "時刻なし"} 同行職員2：${v.companion2Name}`,
        note: `CSV ${v.line}行目`,
      },
    });
  }

  // --- AIの回答本文 ---
  for (const { label, text } of input.answerTexts) {
    const lines = text.split(/\r?\n/).filter((l) => UNASSIGNED_RE.test(l));
    for (const l of lines) {
      problems.push({
        kind: "ai_mentions_unassigned",
        message: `${label}の回答に未割当ての記載があります：${l.trim()}`,
        detail: { ai: `${label}：${l.trim()}` },
      });
    }
  }
  if (input.aiAssignments.length === 0) {
    problems.push({ kind: "ai_empty", message: "②の回答から【職員名】のリストを読み取れませんでした" });
  }
  for (const l of input.unparsedLines) {
    problems.push({ kind: "unparsed_line", message: `解析できない行があります：${l}`, detail: { ai: l } });
  }

  // --- マスタ照合（プレビューの未マッチ） ---
  for (const n of input.unmatchedUserNames) {
    problems.push({ kind: "unmatched_user", message: `職員がダッシュボードに見つかりません：${n}`, detail: { staffName: n } });
  }
  for (const n of input.unmatchedPatientNames) {
    problems.push({ kind: "unmatched_patient", message: `利用者がダッシュボードに見つかりません：${n}`, detail: { patientName: n } });
  }

  // --- CSVから計算した正解との突き合わせ ---
  const key = (s: string) => cleanPersonName(s);
  const aiByStaff = new Map<string, RawAssignment>();
  for (const a of input.aiAssignments) {
    const k = key(a.userName);
    const existing = aiByStaff.get(k);
    if (existing) existing.visits.push(...a.visits);
    else aiByStaff.set(k, { userName: a.userName, visits: [...a.visits] });
  }
  const expByStaff = new Map(expected.assignments.map((e) => [key(e.staffName), e]));

  for (const [k, e] of Array.from(expByStaff.entries())) {
    const ai = aiByStaff.get(k);
    if (!ai) {
      problems.push({
        kind: "missing_staff",
        message: `職員が回答から抜けています：${e.staffName}（${e.visits.length}件：${e.visits.map((v) => v.patientName).join("、")}）`,
        detail: {
          staffName: e.staffName,
          ai: "なし",
          csv: `${e.visits.length}件：${e.visits.map((v) => `${v.patientName} ${v.start}`).join("、")}`,
        },
      });
      continue;
    }

    // 利用者ごとに出現順で対応づける（同日2回訪問にも対応）
    const aiRemaining = ai.visits.map((v, i) => ({ v, i, used: false }));
    const pairedAiOrder: number[] = [];
    for (const ev of e.visits) {
      const hit = aiRemaining.find((x) => !x.used && key(x.v.patientName) === key(ev.patientName));
      if (!hit) {
        problems.push({
          kind: "missing_visit",
          message: `${e.staffName}：${ev.patientName}さん（${ev.start}）が回答にありません`,
          detail: { staffName: e.staffName, patientName: ev.patientName, ai: "なし", csv: `${ev.start} の訪問` },
        });
        continue;
      }
      hit.used = true;
      pairedAiOrder.push(hit.i);
      const aiTime = hit.v.nextVisitTime || "";
      const sameDate = hit.v.nextVisitDate === ev.nextVisitDate;
      const sameTime =
        ev.nextVisitTime === "unspecified"
          ? !hit.v.nextVisitDate
          : aiTime === ev.nextVisitTime;
      if (!sameDate || !sameTime) {
        problems.push({
          kind: "next_visit_mismatch",
          message:
            `${e.staffName}：${ev.patientName}さんの次回訪問が違います（AI：${fmtNext(hit.v.nextVisitDate, aiTime)} ／ CSV：${fmtNext(ev.nextVisitDate, ev.nextVisitTime)}）` +
            (ev.nextIsUnassigned ? "※CSVの次回予定は担当職員が未設定です" : ""),
          detail: {
            staffName: e.staffName,
            patientName: ev.patientName,
            ai: fmtNext(hit.v.nextVisitDate, aiTime),
            csv: fmtNext(ev.nextVisitDate, ev.nextVisitTime),
            ...(ev.nextIsUnassigned ? { note: "CSVの次回予定は担当職員が未設定です" } : {}),
          },
        });
      }
    }
    for (const x of aiRemaining.filter((x) => !x.used)) {
      problems.push({
        kind: "extra_visit",
        message: `${ai.userName}：${x.v.patientName}さんはCSVの対象日の訪問にありません`,
        detail: {
          staffName: ai.userName,
          patientName: x.v.patientName,
          ai: `訪問あり（次回 ${fmtNext(x.v.nextVisitDate, x.v.nextVisitTime || "")}）`,
          csv: "対象日の訪問なし",
        },
      });
    }
    const sorted = [...pairedAiOrder].sort((a, b) => a - b);
    if (pairedAiOrder.some((n, i) => n !== sorted[i])) {
      problems.push({
        kind: "order_mismatch",
        message: `${e.staffName}：訪問順が開始時刻順になっていません（CSV：${e.visits.map((v) => `${v.patientName} ${v.start}`).join(" → ")}）`,
        detail: {
          staffName: e.staffName,
          ai: pairedAiOrder.map((i) => ai.visits[i].patientName).join(" → "),
          csv: e.visits.map((v) => `${v.patientName} ${v.start}`).join(" → "),
        },
      });
    }
  }
  for (const [k, ai] of Array.from(aiByStaff.entries())) {
    if (!expByStaff.has(k)) {
      problems.push({
        kind: "extra_staff",
        message: `CSVでは対象日に訪問がない職員が回答に含まれています：${ai.userName}（${ai.visits.length}件）`,
        detail: {
          staffName: ai.userName,
          ai: `${ai.visits.length}件：${ai.visits.map((v) => v.patientName).join("、")}`,
          csv: "対象日の訪問なし",
        },
      });
    }
  }

  return problems;
}
