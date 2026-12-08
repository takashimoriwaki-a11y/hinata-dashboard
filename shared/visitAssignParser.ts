/**
 * 訪問割当てテキスト（【職員名】＋［利用者名］次回訪問日時…）のルール解析と、職員・利用者マスタとの照合。
 * 画面（手動貼り付け）とサーバー（CSVからの自動割当て）で共通利用する。
 */

export type RawVisit = { patientName: string; nextVisitDate: string; nextVisitTime: string };
export type RawAssignment = { userName: string; visits: RawVisit[] };

export type ParsedAssignment = {
  userId: number | null;
  userName: string;
  matched: boolean;
  visits: Array<{
    patientId: number | null;
    patientName: string;
    team: string | null;
    nextVisitDate: string;
    nextVisitTime: string;
    matched: boolean;
  }>;
};

export type MatchStats = { totalUsers: number; totalVisits: number; unmatchedUsers: number; unmatchedPatients: number };

export function normalizeName(s: string): string {
  return s.replace(/[\s　]/g, "");
}

/** 月日だけの日付に年を補う。対象日より1か月以上前になる場合は翌年とみなす（12月に1月分を読む場合） */
function inferYear(month: number, day: number, baseDateKey: string): number {
  const baseYear = Number(baseDateKey.slice(0, 4));
  const key = `${baseYear}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  const diffDays = (Date.parse(key) - Date.parse(baseDateKey)) / 86400000;
  return diffDays < -31 ? baseYear + 1 : baseYear;
}

/**
 * 1行を解析。「次回訪問日時10月29日8時45分」「次回5/8 14:00」「次回訪問日時未定」などに対応。
 * @param baseDateKey 年の補完に使う基準日（対象日）YYYY-MM-DD
 */
export function parseNextVisitFields(line: string, baseDateKey: string): RawVisit {
  let rest = line
    .replace(/^\s*(?:\d+[\.\)、．]|[・\-＊*])\s*/, "")
    .replace(/様\s*$/, "")
    .trim();
  let nextVisitDate = "";
  let nextVisitTime = "";

  const nextMatch = rest.match(
    /次回(?:訪問日時)?\s*[:：]?\s*(\d{1,2})[\/／月](\d{1,2})日?(?:\s*[（(][^）)]*[）)])?(?:\s*(\d{1,2})[:：時](\d{0,2})分?)?/
  );
  if (nextMatch) {
    const m = Number(nextMatch[1]);
    const d = Number(nextMatch[2]);
    const y = inferYear(m, d, baseDateKey);
    nextVisitDate = `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
    if (nextMatch[3] != null) {
      const hh = String(Number(nextMatch[3])).padStart(2, "0");
      const mm = nextMatch[4] ? String(Number(nextMatch[4])).padStart(2, "0") : "00";
      nextVisitTime = `${hh}:${mm}`;
    }
    rest = rest.slice(0, nextMatch.index).trim();
  } else {
    const unspec = rest.match(/次回(?:訪問日時)?\s*[:：]?\s*(未定|不明)/);
    if (unspec) {
      nextVisitTime = "unspecified";
      rest = rest.slice(0, unspec.index).trim();
    }
  }

  // ［氏名］で始まる行は括弧の中を氏名とする（後ろに余計な文字があっても氏名に混ぜない）
  const bracketed = rest.match(/^[［\[]\s*([^］\]]+?)\s*[］\]]/);
  const patientName = (bracketed ? bracketed[1] : rest)
    .replace(/^[［\[]\s*/, "")
    .replace(/\s*[］\]]$/, "")
    .replace(/\s+/g, " ")
    .trim();

  return { patientName, nextVisitDate, nextVisitTime };
}

/**
 * 【職員名】形式をルール解析。
 * unparsedLines: 職員ブロック内にあるのに訪問として読めなかった行（自動割当てのチェックに使う）
 */
export function parseAssignmentText(
  text: string,
  baseDateKey: string,
): { assignments: RawAssignment[]; unparsedLines: string[] } {
  const blocks = text.split(/(?=【[^】]+】)/).map((b) => b.trim()).filter(Boolean);
  const assignments: RawAssignment[] = [];
  const unparsedLines: string[] = [];
  for (const block of blocks) {
    const header = block.match(/^【([^】]+)】/);
    if (!header) continue; // 最初の【より前の前置き文
    const userName = header[1].trim();
    const body = block.slice(header[0].length);
    const visits: RawVisit[] = [];
    for (const rawLine of body.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      if (!/^(?:\d+[\.\)、．]|[・\-＊*]|[［\[])/.test(line) && !/次回/.test(line)) {
        unparsedLines.push(`【${userName}】${line}`);
        continue;
      }
      const v = parseNextVisitFields(line, baseDateKey);
      if (!v.patientName || (!v.nextVisitDate && v.nextVisitTime !== "unspecified")) {
        unparsedLines.push(`【${userName}】${line}`);
        if (!v.patientName) continue;
      }
      visits.push(v);
    }
    assignments.push({ userName, visits });
  }
  return { assignments, unparsedLines };
}

/** 従来互換：【職員名】形式の解析結果のみ返す */
export function parseRuleBased(text: string, baseDateKey: string): RawAssignment[] {
  return parseAssignmentText(text, baseDateKey).assignments;
}

export function matchAssignments(
  raw: RawAssignment[],
  staffList: Array<{ id: number; name: string | null }>,
  patientList: Array<{ id: number; name: string; team: string | null; active?: number | null }>,
): { assignments: ParsedAssignment[]; stats: MatchStats } {
  const staff = staffList.filter((u): u is { id: number; name: string } => !!u.name);
  const activePatients = patientList.filter((p) => p.active == null || p.active === 1);
  let unmatchedUsers = 0;
  let unmatchedPatients = 0;
  let totalVisits = 0;

  const assignments = raw.map((a) => {
    const aNorm = normalizeName(a.userName);
    let matchedUser = staff.find((u) => u.name === a.userName);
    if (!matchedUser) matchedUser = staff.find((u) => normalizeName(u.name) === aNorm);
    if (!matchedUser) {
      matchedUser = staff.find((u) => {
        const uNorm = normalizeName(u.name);
        return uNorm.includes(aNorm) || aNorm.includes(uNorm);
      });
    }
    if (!matchedUser) unmatchedUsers++;

    const visits = a.visits.map((v) => {
      const vNorm = normalizeName(v.patientName);
      let matchedPatient = activePatients.find((p) => p.name === v.patientName);
      if (!matchedPatient) matchedPatient = activePatients.find((p) => normalizeName(p.name) === vNorm);
      if (!matchedPatient) {
        matchedPatient = activePatients.find((p) => {
          const pNorm = normalizeName(p.name);
          return pNorm.includes(vNorm) || vNorm.includes(pNorm);
        });
      }
      if (!matchedPatient) unmatchedPatients++;
      totalVisits++;
      return {
        patientId: matchedPatient?.id ?? null,
        patientName: matchedPatient?.name ?? v.patientName,
        team: matchedPatient?.team ?? null,
        nextVisitDate: v.nextVisitDate || "",
        nextVisitTime: v.nextVisitTime || "",
        matched: !!matchedPatient,
      };
    });

    return {
      userId: matchedUser?.id ?? null,
      userName: matchedUser?.name ?? a.userName,
      matched: !!matchedUser,
      visits,
    };
  });

  return {
    assignments,
    stats: { totalUsers: raw.length, totalVisits, unmatchedUsers, unmatchedPatients },
  };
}
