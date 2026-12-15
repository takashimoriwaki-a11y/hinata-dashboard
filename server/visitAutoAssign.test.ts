/**
 * ZEST CSV 自動割当て（プロンプト①のルール再現・照合チェック・プロンプト準備）のユニットテスト
 */
import { describe, it, expect } from "vitest";
import { analyzeZestCsv, cleanPersonName, normalizeTime } from "../shared/zestCsv";
import { parseAssignmentText, parseNextVisitFields } from "../shared/visitAssignParser";
import { annotateVisitRoles, computeExpectedAssignments, runAssignmentChecks } from "../shared/visitAssignChecks";
import { compareAssignments, formatCountWithRoles, rowsToAssignments } from "../shared/visitAssignCompare";
import {
  evaluateAutoAssignAnswer,
  fillPromptDates,
  finalizeAutoAssign,
  findVisitAssignPrompts,
  prepareCsvForAutoAssign,
  type AssignPayload,
} from "./visitAutoAssign";
import {
  appendRunLog,
  decideAutoAssign,
  describeRunOutcome,
  parseAutoConfirm,
  parseRunLog,
  type RunLogEntry,
} from "../shared/visitAutoAssignRun";

const utf8 = (s: string) => new TextEncoder().encode(s);
const TODAY = "2026-12-08";
const TARGET = "2026-12-09";

// 実際の ZEST エクスポート（events_YYYYMMDD-YYYYMMDD_事業所名.csv）と同じ54列・全セル引用符・UTF-8 BOM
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
const HEADER = quote(ZEST_HEADER_NAMES);
let seq = 0;
function row(cols: {
  date: string; start: string; end?: string; pl?: string; pf?: string; pid?: string; sl?: string; sf?: string;
  cl?: string; cf?: string; c2l?: string; c2f?: string; cancel?: string; general?: string;
}) {
  const general = cols.general != null;
  const v: Record<string, string> = {
    ID: `ev${++seq}`,
    予定種別: general ? "一般予定" : "サービスプラン予定",
    タイトル: cols.general ?? "",
    職員ロック: "FALSE",
    日時固定: "FALSE",
    キャンセル: general ? "" : (cols.cancel ?? "FALSE"),
    "利用者（姓）": cols.pl ?? "",
    "利用者（名）": cols.pf ?? "",
    利用者ID: general ? "" : (cols.pid ?? `p-${cols.pl ?? ""}${cols.pf ?? ""}`),
    サービス: general ? "" : "精神科訪問看護",
    日付: cols.date,
    開始時刻: cols.start,
    終了時刻: cols.end ?? "",
    必読チェック: "FALSE",
    "担当職員（姓）": general ? "" : (cols.sl ?? ""),
    "担当職員（名）": general ? "" : (cols.sf ?? ""),
    "同行職員1（姓）": cols.cl ?? "",
    "同行職員1（名）": cols.cf ?? "",
    "同行職員2（姓）": cols.c2l ?? "",
    "同行職員2（名）": cols.c2f ?? "",
    非公開予定: general ? "公開" : "",
    "参加者（姓）": general ? (cols.sl ?? "") : "",
    "参加者（名）": general ? (cols.sf ?? "") : "",
  };
  return quote(ZEST_HEADER_NAMES.map((h) => v[h] ?? ""));
}

/** 対象日 12/9 の典型的なCSV */
const SAMPLE = [
  HEADER,
  // 森本：田中(9:00) → 次回は12/11 西原担当（担当者不問）
  row({ date: TARGET, start: "09:00", end: "10:00", pl: "🐶田中", pf: "花子", sl: "森本", sf: "智保" }),
  // 森本：佐藤 同日2回（11:00, 15:00）→ 1回目の次回は同日15:00
  row({ date: TARGET, start: "11:00", end: "12:00", pl: "佐藤", pf: "太郎", sl: "森本", sf: "智保" }),
  row({ date: TARGET, start: "15:00", end: "16:00", pl: "佐藤", pf: "太郎", sl: "森本", sf: "智保" }),
  // 西原：鈴木 同行に森本 → 森本のリストにも入る。次回は 12/10 がキャンセル → 12/16
  row({ date: TARGET, start: "13:00", end: "14:00", pl: "鈴木", pf: "一郎", sl: "西原", sf: "ゆかり", cl: "森本", cf: "智保" }),
  // キャンセル行：対象外
  row({ date: TARGET, start: "16:30", end: "17:00", pl: "高橋", pf: "誠一", sl: "西原", sf: "ゆかり", cancel: "TRUE" }),
  // 一般予定（利用者なし）
  row({ date: TARGET, start: "17:00", end: "18:00", general: "会議", sl: "西原", sf: "ゆかり" }),
  row({ date: "2026-12-10", start: "10:00", end: "11:00", pl: "鈴木", pf: "一郎", sl: "西原", sf: "ゆかり", cancel: "True" }),
  row({ date: "2026-12-11", start: "09:30", end: "10:30", pl: "🐶田中", pf: "花子", sl: "西原", sf: "ゆかり" }),
  row({ date: "2026-12-16", start: "14:00", end: "15:00", pl: "鈴木", pf: "一郎", sl: "森本", sf: "智保" }),
  // 佐藤の2回目以降の予定なし → 2回目の次回は「未定」
].join("\r\n");
const SAMPLE_BYTES = new Uint8Array([0xef, 0xbb, 0xbf, ...utf8(SAMPLE)]);

const CORRECT_ANSWER = `【森本智保】
［田中花子］次回訪問日時12月11日9時30分
［佐藤太郎］次回訪問日時12月9日15時00分
［鈴木一郎］次回訪問日時12月16日14時00分
［佐藤太郎］次回訪問日時未定

【西原ゆかり】
［鈴木一郎］次回訪問日時12月16日14時00分`;

describe("名前・時刻の正規化", () => {
  it.each([
    ["🐶田中", "田中"],
    ["🥕 佐藤 太郎", "佐藤太郎"],
    ["🔔鈴木🐞", "鈴木"],
    ["❤️高橋", "高橋"],
    ["ﾔﾏﾀﾞ", "ヤマダ"],
    ["佐々木", "佐々木"],
    ["小野ー", "小野ー"],
  ])("cleanPersonName(%s) = %s", (input, expected) => {
    expect(cleanPersonName(input)).toBe(expected);
  });

  it.each([["9:00", "09:00"], ["09:30:00", "09:30"], ["１４：０５", "14:05"], ["", ""], ["25:00", ""]])(
    "normalizeTime(%s) = %s",
    (input, expected) => expect(normalizeTime(input)).toBe(expected),
  );
});

describe("analyzeZestCsv（ZEST列あり）", () => {
  it("有効な訪問（利用者あり・キャンセル以外）だけを日付別に数える", () => {
    const { analysis } = analyzeZestCsv(SAMPLE_BYTES, { todayKey: TODAY });
    expect(analysis.encoding).toBe("utf-8-bom");
    expect(analysis.dateColumn.headerName).toBe("日付");
    expect(analysis.missingColumns).toEqual([]);
    expect(analysis.cancelledCount).toBe(2);
    expect(analysis.generalEventCount).toBe(1);
    expect(analysis.dates.find((d) => d.date === TARGET)?.count).toBe(4);
    expect(analysis.dates.find((d) => d.date === "2026-12-10")?.count).toBe(0);
    expect(analysis.suggestedDate).toBe(TARGET);
  });

  it("会議だけの日は対象日にしない", () => {
    const csv = [
      HEADER,
      row({ date: "2026-12-12", start: "10:00", general: "会議", sl: "森本", sf: "智保" }),
      row({ date: "2026-12-14", start: "9:00", pl: "田中", pf: "花子", sl: "森本", sf: "智保" }),
    ].join("\n");
    expect(analyzeZestCsv(utf8(csv), { todayKey: "2026-12-11" }).analysis.suggestedDate).toBe("2026-12-14");
  });

  it("担当職員が空欄の訪問を日付ごとに数える", () => {
    const csv = [HEADER, row({ date: TARGET, start: "9:00", pl: "田中", pf: "花子" })].join("\n");
    expect(analyzeZestCsv(utf8(csv), { todayKey: TODAY }).analysis.dates[0].unassignedCount).toBe(1);
  });
});

describe("computeExpectedAssignments（プロンプト①のルール）", () => {
  const prepared = prepareCsvForAutoAssign(SAMPLE_BYTES, TODAY, TARGET);
  const expected = computeExpectedAssignments(prepared.visits, TARGET);

  it("担当＋同行で職員別に並べ、開始時刻順・担当者不問で次回を探す", () => {
    const byStaff = Object.fromEntries(
      expected.assignments.map((a) => [a.staffName, a.visits.map((v) => [v.patientName, v.nextVisitDate, v.nextVisitTime])]),
    );
    expect(byStaff).toEqual({
      森本智保: [
        ["田中花子", "2026-12-11", "09:30"], // 次回は別職員（西原）の予定
        ["佐藤太郎", TARGET, "15:00"], // 同日2回目の開始時刻
        ["鈴木一郎", "2026-12-16", "14:00"], // 同行。12/10はキャンセルなので飛ばす
        ["佐藤太郎", "", "unspecified"], // 以降の予定なし → 未定
      ],
      西原ゆかり: [["鈴木一郎", "2026-12-16", "14:00"]],
    });
    expect(expected.unassignedOnTarget).toEqual([]);
  });

  it("正しい回答なら問題0件", () => {
    const parsed = parseAssignmentText(CORRECT_ANSWER, TARGET);
    const problems = runAssignmentChecks({
      targetDate: TARGET,
      expected,
      aiAssignments: parsed.assignments,
      unparsedLines: parsed.unparsedLines,
      answerTexts: [{ label: "①", text: CORRECT_ANSWER }, { label: "②", text: CORRECT_ANSWER }],
      matchStats: { totalUsers: 2, totalVisits: 5, unmatchedUsers: 0, unmatchedPatients: 0 },
      unmatchedUserNames: [],
      unmatchedPatientNames: [],
    });
    expect(problems).toEqual([]);
  });

  const check = (answer: string, extra: Partial<Parameters<typeof runAssignmentChecks>[0]> = {}) => {
    const parsed = parseAssignmentText(answer, TARGET);
    return runAssignmentChecks({
      targetDate: TARGET,
      expected,
      aiAssignments: parsed.assignments,
      unparsedLines: parsed.unparsedLines,
      answerTexts: [{ label: "②", text: answer }],
      matchStats: { totalUsers: 0, totalVisits: 0, unmatchedUsers: 0, unmatchedPatients: 0 },
      unmatchedUserNames: [],
      unmatchedPatientNames: [],
      ...extra,
    }).map((p) => p.kind);
  };

  it("終了時刻を次回にしていたら next_visit_mismatch", () => {
    expect(check(CORRECT_ANSWER.replace("12月11日9時30分", "12月11日10時30分"))).toEqual(["next_visit_mismatch"]);
  });

  it("キャンセル予定を次回にしていたら next_visit_mismatch", () => {
    expect(check(CORRECT_ANSWER.replace(/12月16日14時00分/g, "12月10日10時00分"))).toEqual([
      "next_visit_mismatch",
      "next_visit_mismatch",
    ]);
  });

  it("同行の抜け・余分な利用者・順番違いを検出", () => {
    const missingCompanion = CORRECT_ANSWER.replace("［鈴木一郎］次回訪問日時12月16日14時00分\n［佐藤太郎］次回訪問日時未定", "［佐藤太郎］次回訪問日時未定");
    expect(check(missingCompanion)).toEqual(["missing_visit"]);
    expect(check(CORRECT_ANSWER + "\n［高橋誠一］次回訪問日時12月20日9時00分")).toEqual(["extra_visit"]);
    const swapped = CORRECT_ANSWER.replace(
      "［田中花子］次回訪問日時12月11日9時30分\n［佐藤太郎］次回訪問日時12月9日15時00分",
      "［佐藤太郎］次回訪問日時12月9日15時00分\n［田中花子］次回訪問日時12月11日9時30分",
    );
    expect(check(swapped)).toEqual(["order_mismatch"]);
  });

  it("職員の抜け・CSVにない職員を検出", () => {
    const onlyMorimoto = CORRECT_ANSWER.split("\n\n")[0];
    expect(check(onlyMorimoto)).toEqual(["missing_staff"]);
    expect(check(CORRECT_ANSWER + "\n\n【山田花子】\n［田中花子］次回訪問日時12月11日9時30分")).toEqual(["extra_staff"]);
  });

  it("回答に「未割当て」があれば止める（①②どちらでも）", () => {
    expect(check(CORRECT_ANSWER, { answerTexts: [{ label: "①", text: "【未割当て】\n［田中花子］…" }] })).toEqual([
      "ai_mentions_unassigned",
    ]);
  });

  it("プレビューの未マッチがあれば止める", () => {
    expect(check(CORRECT_ANSWER, { unmatchedUserNames: ["西原ゆかり"], unmatchedPatientNames: ["田中花子（森本智保）"] })).toEqual([
      "unmatched_user",
      "unmatched_patient",
    ]);
  });

  it("解析できない行・空の回答を検出", () => {
    expect(check(CORRECT_ANSWER.replace("［佐藤太郎］次回訪問日時未定", "［佐藤太郎］次回は相談"))).toEqual(["unparsed_line"]);
    expect(check("承知しました。")).toContain("ai_empty");
  });

  it("ZESTで担当職員が未設定の訪問があれば止める", () => {
    const csv = SAMPLE + "\r\n" + row({ date: TARGET, start: "10:00", pl: "山本", pf: "次郎" });
    const p = prepareCsvForAutoAssign(utf8(csv), TODAY, TARGET);
    const e = computeExpectedAssignments(p.visits, TARGET);
    expect(e.unassignedOnTarget.map((v) => v.patientName)).toEqual(["山本次郎"]);
  });
});

describe("担当職員・利用者IDの扱い", () => {
  it("次回訪問の検索には担当職員が未設定（担当未定）の予定も含める", () => {
    const csv = [
      HEADER,
      row({ date: TARGET, start: "09:00", pl: "🔔山本", pf: "次郎", sl: "森本", sf: "智保" }),
      row({ date: "2026-12-10", start: "13:00", pl: "🔔山本", pf: "次郎" }), // 担当未定
      row({ date: "2026-12-11", start: "10:00", pl: "🔔山本", pf: "次郎", sl: "西原", sf: "ゆかり" }),
    ].join("\n");
    const e = computeExpectedAssignments(prepareCsvForAutoAssign(utf8(csv), TODAY, TARGET).visits, TARGET);
    expect(e.assignments[0].visits[0]).toMatchObject({ nextVisitDate: "2026-12-10", nextVisitTime: "13:00", nextIsUnassigned: true });
    expect(e.unassignedOnTarget).toEqual([]);
  });

  it("同姓同名でも利用者IDが違えば別の利用者として次回を探す", () => {
    const csv = [
      HEADER,
      row({ date: TARGET, start: "09:00", pl: "🐞中村", pf: "和子", pid: "A", sl: "森本", sf: "智保" }),
      row({ date: "2026-12-10", start: "09:00", pl: "🥕中村", pf: "和子", pid: "B", sl: "西原", sf: "ゆかり" }),
      row({ date: "2026-12-14", start: "11:00", pl: "🐞中村", pf: "和子", pid: "A", sl: "西原", sf: "ゆかり" }),
    ].join("\n");
    const e = computeExpectedAssignments(prepareCsvForAutoAssign(utf8(csv), TODAY, TARGET).visits, TARGET);
    expect(e.assignments[0].visits[0]).toMatchObject({ patientName: "中村和子", nextVisitDate: "2026-12-14", nextVisitTime: "11:00" });
  });
});

describe("parseNextVisitFields の年補完", () => {
  it("12月の対象日で1月の次回は翌年", () => {
    expect(parseNextVisitFields("［田中花子］次回訪問日時1月5日9時00分", "2026-12-28").nextVisitDate).toBe("2027-01-05");
    expect(parseNextVisitFields("［田中花子］次回訪問日時12月30日9時00分", "2026-12-28").nextVisitDate).toBe("2026-12-30");
  });
});

describe("prepareCsvForAutoAssign", () => {
  it("Geminiに渡すCSVは必要な列・対象日以降・キャンセル/一般予定なし", () => {
    const p = prepareCsvForAutoAssign(utf8(SAMPLE), TODAY, TARGET);
    const lines = p.sourceCsv.split("\n");
    expect(lines[0]).toBe("日付,開始時刻,終了時刻,利用者（姓）,利用者（名）,担当職員（姓）,担当職員（名）,同行職員1（姓）,同行職員1（名）,キャンセル");
    expect(p.sourceRowCount).toBe(6);
    expect(p.sourceCsv).not.toContain("TRUE");
    expect(p.sourceCsv).not.toContain("True");
    expect(lines[1]).toBe("2026-12-09,09:00,10:00,🐶田中,花子,森本,智保,,,FALSE");
  });

  it("列が足りないCSV・訪問のない対象日はエラー", () => {
    expect(() => prepareCsvForAutoAssign(utf8("日付,利用者\n2026/12/09,田中\n"), TODAY, TARGET)).toThrow(/必要な列/);
    expect(() => prepareCsvForAutoAssign(utf8(SAMPLE), TODAY, "2026-12-12")).toThrow(/訪問がありません/);
    expect(() => prepareCsvForAutoAssign(utf8(SAMPLE), TODAY, TODAY)).toThrow(/明日以降/);
  });
});

describe("プロンプト準備", () => {
  it("①の「基準とする日付」に今日と対象日を書き込む", () => {
    const body = "# 基準とする日付\n・今日の日付：【2026年月日】\n・明日の日付（対象日）：【2026年月日】\n※CSV内の…";
    const filled = fillPromptDates(body, TODAY, "2026-12-12");
    expect(filled).toContain("・今日の日付：【2026年12月8日】");
    expect(filled).toContain("・明日の日付（対象日）：【2026年12月12日】（CSVの日付列では 2026-12-12）");
    expect(filled).toContain("※CSV内の…");
  });

  it("日付行がないプロンプトには先頭に追記する", () => {
    expect(fillPromptDates("出力してください", TODAY, TARGET)).toMatch(/^# 基準とする日付（システム指定）/);
  });

  it("タイトルで①②を見つける", () => {
    const base = { body: "", sortOrder: 0, updatedAt: null };
    const r = findVisitAssignPrompts([
      { ...base, id: 1, title: "議事録まとめ" },
      { ...base, id: 2, title: "②スケジュール割り当て（ダブルチェック）" },
      { ...base, id: 3, title: "①スケジュール割り当て" },
    ]);
    expect([r.prompt1.id, r.prompt2.id]).toEqual([3, 2]);
    expect(() => findVisitAssignPrompts([{ ...base, id: 1, title: "①スケジュール割り当て" }])).toThrow(/②/);
  });
});

describe("同行職員2のチェック", () => {
  const base = [
    HEADER,
    row({ date: TARGET, start: "09:00", pl: "🐶田中", pf: "花子", sl: "森本", sf: "智保", cl: "西原", cf: "ゆかり", c2l: "山田", c2f: "花子" }),
    row({ date: TARGET, start: "11:00", pl: "佐藤", pf: "太郎", sl: "森本", sf: "智保" }),
  ];
  const kinds = (csvLines: string[]) => {
    const p = prepareCsvForAutoAssign(utf8(csvLines.join("\n")), TODAY, TARGET);
    const e = computeExpectedAssignments(p.visits, TARGET);
    return runAssignmentChecks({
      targetDate: TARGET, expected: e, aiAssignments: [], unparsedLines: [], answerTexts: [],
      matchStats: { totalUsers: 0, totalVisits: 0, unmatchedUsers: 0, unmatchedPatients: 0 },
      unmatchedUserNames: [], unmatchedPatientNames: [],
    });
  };

  it("対象日に同行職員2が入っている訪問があれば止める（行番号・氏名つき）", () => {
    const problems = kinds(base).filter((p) => p.kind === "csv_companion2");
    expect(problems).toHaveLength(1);
    expect(problems[0].message).toBe(
      "同行職員2が入っている訪問があります（自動割当ては同行職員1までしか扱えません）：田中花子さん 09:00 同行職員2：山田花子（CSV 2行目）",
    );
  });

  it("対象日以外・キャンセル行の同行職員2では止めない", () => {
    const lines = [
      HEADER,
      row({ date: TARGET, start: "11:00", pl: "佐藤", pf: "太郎", sl: "森本", sf: "智保" }),
      row({ date: "2026-12-10", start: "09:00", pl: "佐藤", pf: "太郎", sl: "森本", sf: "智保", c2l: "山田", c2f: "花子" }),
      row({ date: TARGET, start: "13:00", pl: "鈴木", pf: "一郎", sl: "森本", sf: "智保", c2l: "山田", c2f: "花子", cancel: "TRUE" }),
    ];
    expect(kinds(lines).map((p) => p.kind)).not.toContain("csv_companion2");
  });

  it("同行職員2の列がないCSVでも動く（任意列）", () => {
    const header = ZEST_HEADER_NAMES.filter((h) => !h.startsWith("同行職員2"));
    const csv = [quote(header), quote(header.map((h) => ({ 日付: TARGET, 開始時刻: "09:00", "利用者（姓）": "田中", "利用者（名）": "花子", "担当職員（姓）": "森本", "担当職員（名）": "智保", キャンセル: "FALSE" } as Record<string, string>)[h] ?? ""))].join("\n");
    const p = prepareCsvForAutoAssign(utf8(csv), TODAY, TARGET);
    expect(p.visits[0].companion2Name).toBeNull();
    expect(computeExpectedAssignments(p.visits, TARGET).companion2OnTarget).toEqual([]);
  });
});

describe("担当／同行の内訳", () => {
  const prepared = prepareCsvForAutoAssign(SAMPLE_BYTES, TODAY, TARGET);
  const expected = computeExpectedAssignments(prepared.visits, TARGET);

  it("正解の各行に role が付く（同行は同行職員のリスト側だけ companion）", () => {
    expect(Object.fromEntries(expected.assignments.map((a) => [a.staffName, a.visits.map((v) => v.role)]))).toEqual({
      森本智保: ["main", "main", "companion", "main"],
      西原ゆかり: ["main"],
    });
  });

  it("AIの回答の各行に role を付ける（CSVにない行は null）", () => {
    const parsed = parseAssignmentText(CORRECT_ANSWER + "\n［高橋誠一］次回訪問日時12月20日9時00分", TARGET);
    // 追加した行は最後のブロック（西原）に入る
    expect(annotateVisitRoles(expected, parsed.assignments)).toEqual([
      ["main", "main", "companion", "main"],
      ["main", null],
    ]);
  });

  it("12/9と同じ規模（訪問55件・うち同行9件）なら「64件（担当55＋同行9）」と表示", () => {
    const staffNames = [["德地", "一"], ["岡田", "二"], ["山本", "三"], ["本", "四"], ["河内", "五"], ["森脇", "六"], ["松田", "七"], ["松本", "八"], ["義永", "九"], ["西原", "十"]];
    const lines = [HEADER];
    for (let i = 0; i < 55; i++) {
      const [sl, sf] = staffNames[i % staffNames.length];
      const comp = i < 9 ? staffNames[(i + 1) % staffNames.length] : null;
      const hh = String(8 + Math.floor(i / 6)).padStart(2, "0");
      const mm = String((i % 6) * 10).padStart(2, "0");
      lines.push(row({ date: TARGET, start: `${hh}:${mm}`, pl: "🔔利用者", pf: `${i}号`, pid: `P${i}`, sl, sf, cl: comp?.[0], cf: comp?.[1] }));
    }
    const e = computeExpectedAssignments(prepareCsvForAutoAssign(utf8(lines.join("\n")), TODAY, TARGET).visits, TARGET);
    expect(e.assignments.flatMap((a) => a.visits).length).toBe(64);

    // AIの回答＝正解、手作業＝同じ内容（DBの行）として比較する
    const aiText = e.assignments
      .map((a) => `【${a.staffName}】\n` + a.visits.map((v) => `［${v.patientName}］次回訪問日時未定`).join("\n"))
      .join("\n\n");
    const parsed = parseAssignmentText(aiText, TARGET);
    const roles = annotateVisitRoles(e, parsed.assignments);
    const auto = parsed.assignments.map((a, i) => ({
      userId: i + 1, userName: a.userName,
      visits: a.visits.map((v, j) => ({ ...v, role: roles[i][j] })),
    }));
    const manual = rowsToAssignments(parsed.assignments.flatMap((a, i) =>
      a.visits.map((v, j) => ({ userId: i + 1, userName: a.userName, slotIndex: j, patientName: v.patientName, nextVisitDate: null, nextVisitTime: "unspecified" })),
    ));
    const r = compareAssignments(auto, manual);
    expect(r.diffs).toEqual([]);
    expect(formatCountWithRoles(r.matchedVisits, r.matchedByRole)).toBe("64件（担当55＋同行9）");
  });
});

describe("自動確定（本番運用）", () => {
  // CORRECT_ANSWER に出てくる職員・利用者をダッシュボードに登録済みとする
  const STAFF = [
    { id: 1, name: "森本智保" },
    { id: 2, name: "西原ゆかり" },
  ];
  const PATIENTS = ["田中花子", "佐藤太郎", "鈴木一郎", "山本次郎"].map((name, i) => ({ id: 100 + i, name, team: "A", active: 1 }));
  const NOW = new Date("2026-12-08T11:00:00Z");

  const run = async (csvBytes: Uint8Array, autoConfirm: boolean, answer2 = CORRECT_ANSWER) => {
    const prepared = prepareCsvForAutoAssign(csvBytes, TODAY, TARGET);
    const ev = evaluateAutoAssignAnswer({
      prepared, targetDate: TARGET, answer1: CORRECT_ANSWER, answer2, staff: STAFF, patients: PATIENTS,
    });
    const calls: AssignPayload[] = [];
    const out = await finalizeAutoAssign({
      targetDate: TARGET,
      autoConfirm,
      problems: ev.problems,
      corrections: ev.corrections,
      preview: ev.preview,
      now: NOW,
      ranBy: "管理者",
      assign: async (payload) => {
        calls.push(payload);
        return { insertedCount: payload.assignments.reduce((n, a) => n + a.visits.length, 0), userCount: payload.assignments.length };
      },
    });
    return { ...out, calls, problems: ev.problems, corrections: ev.corrections };
  };

  it("オンで問題0件 → 確定される（保存処理が呼ばれ、記録は「確定」）", async () => {
    const r = await run(SAMPLE_BYTES, true);
    expect(r.problems).toEqual([]);
    expect(r.decision).toBe("confirm");
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0].date).toBe(TARGET);
    expect(r.calls[0].assignments.map((a) => [a.userId, a.visits.length])).toEqual([[1, 4], [2, 1]]);
    expect(r.result).toEqual({ insertedCount: 5, userCount: 2 });
    expect(r.logEntry).toMatchObject({
      date: TARGET, outcome: "confirmed", autoConfirm: true, staffCount: 2, visitCount: 5, insertedCount: 5, problemCount: 0, reasons: [],
    });
    expect(describeRunOutcome(r.logEntry)).toBe("確定しました（2名・5件）");
  });

  it("オンで未割当あり → 止まる（保存処理は呼ばれず、理由が記録に残る）", async () => {
    // 対象日に担当職員が空欄の訪問を追加
    const csv = SAMPLE + "\r\n" + row({ date: TARGET, start: "10:00", pl: "山本", pf: "次郎" });
    const r = await run(utf8(csv), true);
    expect(r.problems.map((p) => p.kind)).toEqual(["csv_unassigned"]);
    expect(r.decision).toBe("stop");
    expect(r.calls).toHaveLength(0);
    expect(r.result).toBeNull();
    expect(r.logEntry).toMatchObject({ outcome: "stopped", autoConfirm: true, problemCount: 1 });
    expect(r.logEntry.reasons).toEqual([{ kind: "csv_unassigned", label: "ZESTで担当職員が未設定", count: 1 }]);
    // 理由の種類（Chatにも使う）と一行説明には氏名を入れない。氏名は管理画面用の詳細だけに入る
    expect(JSON.stringify(r.logEntry.reasons)).not.toContain("山本");
    expect(describeRunOutcome(r.logEntry)).not.toContain("山本");
    expect(r.logEntry.details).toEqual([
      expect.objectContaining({ kind: "csv_unassigned", patientName: "山本次郎", note: "CSV 11行目" }),
    ]);
    expect(describeRunOutcome(r.logEntry)).toBe("止めました：ZESTで担当職員が未設定1件");
  });

  it("オンでも同行職員2・CSVとの差があれば止まる／オフなら問題0件でも確定しない", async () => {
    const c2 = SAMPLE + "\r\n" + row({ date: TARGET, start: "18:00", pl: "山本", pf: "次郎", sl: "森本", sf: "智保", c2l: "西原", c2f: "ゆかり" });
    const r1 = await run(utf8(c2), true);
    expect(r1.decision).toBe("stop");
    expect(r1.calls).toHaveLength(0);
    expect(r1.problems.map((p) => p.kind)).toContain("csv_companion2");

    const r2 = await run(SAMPLE_BYTES, false);
    expect(r2.decision).toBe("trial");
    expect(r2.calls).toHaveLength(0);
    expect(r2.logEntry.outcome).toBe("trial");
  });

  // 森本の田中（CSV 12/11 09:30）を誤った日時に、西原の鈴木（CSV 12/16 14:00）を未定にした回答
  const WRONG_NEXT = CORRECT_ANSWER.replace("12月11日9時30分", "12月10日14時00分").replace(
    /(【西原ゆかり】\n［鈴木一郎］次回訪問日時)12月16日14時00分/,
    "$1未定",
  );

  it("次回訪問だけが違う → 確定し、確定データの次回訪問はCSVの値になる", async () => {
    const r = await run(SAMPLE_BYTES, true, WRONG_NEXT);
    expect(r.problems).toEqual([]);
    expect(r.decision).toBe("confirm");
    // 正しい回答のときと同じ確定データになる（同日2回の佐藤・次回なしの佐藤も含む）
    const correct = await run(SAMPLE_BYTES, true);
    expect(r.calls).toEqual(correct.calls);
    expect(r.calls[0].assignments.map((a) => a.visits.map((v) => [v.patientName, v.nextVisitDate, v.nextVisitTime]))).toEqual([
      [
        ["田中花子", "2026-12-11", "09:30"],
        ["佐藤太郎", "2026-12-09", "15:00"],
        ["鈴木一郎", "2026-12-16", "14:00"],
        ["佐藤太郎", "", "unspecified"],
      ],
      [["鈴木一郎", "2026-12-16", "14:00"]],
    ]);
    expect(r.logEntry).toMatchObject({ outcome: "confirmed", problemCount: 0, reasons: [], nextVisitCorrectedCount: 2 });
    expect(r.logEntry.details).toEqual([
      expect.objectContaining({
        label: "補正：次回訪問をCSVの値に直した", patientName: "田中花子", staffName: "森本智保", ai: "12/10 14:00", csv: "12/11 09:30",
      }),
      expect.objectContaining({ patientName: "鈴木一郎", staffName: "西原ゆかり", ai: "未定", csv: "12/16 14:00" }),
    ]);
    expect(describeRunOutcome(r.logEntry)).toBe("確定しました（2名・5件／次回訪問補正2件）");
    // 補正がなければ記録に残さない
    expect(correct.logEntry.nextVisitCorrectedCount).toBeUndefined();
    expect(correct.logEntry.details).toBeUndefined();
  });

  it("次回訪問の違い＋未割当 → 止まる（補正は理由に数えない）", async () => {
    const csv = SAMPLE + "\r\n" + row({ date: TARGET, start: "10:00", pl: "山本", pf: "次郎" });
    const r = await run(utf8(csv), true, WRONG_NEXT);
    expect(r.decision).toBe("stop");
    expect(r.calls).toHaveLength(0);
    expect(r.problems.map((p) => p.kind)).toEqual(["csv_unassigned"]);
    expect(r.logEntry).toMatchObject({ outcome: "stopped", problemCount: 1, nextVisitCorrectedCount: 2 });
    expect(r.logEntry.details?.map((d) => d.kind)).toEqual(["csv_unassigned", "next_visit_corrected", "next_visit_corrected"]);
    expect(describeRunOutcome(r.logEntry)).toBe("止めました：ZESTで担当職員が未設定1件／次回訪問補正2件");
  });

  it("CSVから次回の日時を計算できない訪問で、AIが日時を答えた → これまでどおり止まる", async () => {
    // 佐藤の2回目はCSVに次の予定がない
    const r1 = await run(SAMPLE_BYTES, true, CORRECT_ANSWER.replace("［佐藤太郎］次回訪問日時未定", "［佐藤太郎］次回訪問日時12月20日9時00分"));
    expect(r1.decision).toBe("stop");
    expect(r1.calls).toHaveLength(0);
    expect(r1.problems.map((p) => p.kind)).toEqual(["next_visit_mismatch"]);
    expect(r1.corrections).toEqual([]);

    // 田中の次の予定は開始時刻が空欄
    const noTime = SAMPLE.replace('"2026-12-11","09:30"', '"2026-12-11",""');
    expect(noTime).not.toBe(SAMPLE);
    const r2 = await run(utf8(noTime), true);
    expect(r2.decision).toBe("stop");
    expect(r2.problems.map((p) => p.kind)).toEqual(["next_visit_mismatch"]);
  });

  it("設定の初期値はオン、明示的に false を保存したときだけオフ", () => {
    expect(parseAutoConfirm(null)).toBe(true);
    expect(parseAutoConfirm("")).toBe(true);
    expect(parseAutoConfirm("true")).toBe(true);
    expect(parseAutoConfirm("false")).toBe(false);
    expect(decideAutoAssign(true, [])).toBe("confirm");
    expect(decideAutoAssign(true, [{}])).toBe("stop");
    expect(decideAutoAssign(false, [])).toBe("trial");
  });

  it("実行記録は新しい順に最大件数まで残す", () => {
    const e = (ranAt: string): RunLogEntry => ({
      date: TARGET, ranAt, outcome: "trial", autoConfirm: false, staffCount: 0, visitCount: 0, problemCount: 0, reasons: [],
    });
    let log: RunLogEntry[] = [];
    for (let i = 0; i < 5; i++) log = appendRunLog(log, e(`2026-12-0${i + 1}T00:00:00Z`), 3);
    expect(log.map((x) => x.ranAt.slice(0, 10))).toEqual(["2026-12-05", "2026-12-04", "2026-12-03"]);
    expect(parseRunLog("壊れたJSON")).toEqual([]);
  });
});
