/**
 * ZEST 訪問予定CSVの読み込み・日付別集計・対象日決定
 * サーバー（自動割当て）と画面の両方から使う。DBには依存しない。
 *
 * 列構成はZESTの出力設定に依存するため、日付列はヘッダー名と値の両方から自動検出する。
 */

export type CsvEncoding = "utf-8" | "utf-8-bom" | "shift_jis";

/** バイト列を文字列に変換（UTF-8 BOM → UTF-8（厳密） → Shift_JIS の順で判定） */
export function decodeCsvBytes(bytes: Uint8Array): { text: string; encoding: CsvEncoding } {
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return { text: new TextDecoder("utf-8").decode(bytes.subarray(3)), encoding: "utf-8-bom" };
  }
  try {
    return { text: new TextDecoder("utf-8", { fatal: true }).decode(bytes), encoding: "utf-8" };
  } catch {
    return { text: new TextDecoder("shift_jis").decode(bytes), encoding: "shift_jis" };
  }
}

/** RFC4180準拠のCSVパース（ダブルクォート・""エスケープ・セル内改行・CRLF対応） */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else {
      cell += ch;
    }
  }
  if (cell !== "" || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  // 完全な空行は除外
  return rows.filter((r) => r.some((c) => c.trim() !== ""));
}

function toFullWidthFree(s: string): string {
  return s
    .replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/[／]/g, "/")
    .replace(/[－ー−]/g, "-")
    .replace(/[．]/g, ".");
}

function ymd(y: number, m: number, d: number): string | null {
  if (m < 1 || m > 12 || d < 1 || d > 31) return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

function addDaysKey(key: string, days: number): string {
  const [y, m, d] = key.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dt.toISOString().slice(0, 10);
}

/**
 * セルの値を YYYY-MM-DD に変換。日付として読めなければ null。
 * 対応: 2026/12/09, 2026-12-09, 2026.12.9, 2026年12月9日, 令和は非対応
 *       年なしの 12/9, 12月9日 は todayKey から前後半年以内になる年を補う
 *       末尾の (水)・時刻 などは無視する
 */
export function parseDateCell(cell: string, todayKey: string): string | null {
  const s = toFullWidthFree(cell).trim();
  if (!s) return null;

  const full = s.match(/^(\d{4})\s*[\/\-.年]\s*(\d{1,2})\s*[\/\-.月]\s*(\d{1,2})\s*日?(?:$|[\s(（T])/);
  if (full) return ymd(Number(full[1]), Number(full[2]), Number(full[3]));

  const noYear = s.match(/^(\d{1,2})\s*[\/月]\s*(\d{1,2})\s*日?(?:$|[\s(（])/);
  if (noYear) {
    const m = Number(noYear[1]);
    const d = Number(noYear[2]);
    const baseYear = Number(todayKey.slice(0, 4));
    // 前後半年以内に収まる年を選ぶ（12月に1月分を読む場合など）
    for (const y of [baseYear, baseYear + 1, baseYear - 1]) {
      const key = ymd(y, m, d);
      if (!key) continue;
      const diff = (Date.parse(key) - Date.parse(todayKey)) / 86400000;
      if (diff >= -183 && diff <= 183) return key;
    }
    return null;
  }
  return null;
}

const DATE_HEADER_RE = /(訪問日|予定日|提供日|実施日|サービス日|年月日|日付|日程)/;

export type DateColumnDetection = {
  columnIndex: number;
  headerRowIndex: number | null;
  headerName: string | null;
};

/**
 * 日付列を検出する。
 * 各列で「今日の前後2か月の日付として読めるセルの割合」を出し、最も高い列を選ぶ（同率ならヘッダー名が日付らしい列、次に左の列）。
 */
export function detectDateColumn(rows: string[][], todayKey: string): DateColumnDetection | null {
  if (rows.length === 0) return null;
  const width = Math.max(...rows.map((r) => r.length));
  let best: { idx: number; ratio: number; headerHit: boolean } | null = null;

  for (let c = 0; c < width; c++) {
    // 割合は「最初の日付セル以降」で数える（上にあるタイトル行・ヘッダー行は分母に入れない）
    let filled = 0;
    let dates = 0;
    let headerHit = false;
    let started = false;
    for (const r of rows) {
      const v = (r[c] ?? "").trim();
      if (!v) continue;
      const key = parseDateCell(v, todayKey);
      if (!key && !started) {
        if (DATE_HEADER_RE.test(v)) headerHit = true;
        continue;
      }
      started = true;
      filled++;
      // 訪問予定は今日の前後2か月程度に収まる。生年月日・契約日などの列を除外するため窓内のみ数える
      if (key && key >= addDaysKey(todayKey, -31) && key <= addDaysKey(todayKey, 62)) dates++;
    }
    if (dates === 0 || filled === 0) continue;
    const ratio = dates / filled;
    if (
      !best ||
      ratio > best.ratio + 1e-9 ||
      (Math.abs(ratio - best.ratio) < 1e-9 && headerHit && !best.headerHit)
    ) {
      best = { idx: c, ratio, headerHit };
    }
  }
  // 半分以上が日付でない列は採用しない（備考欄などに日付が混じっているだけの可能性）
  if (!best || best.ratio < 0.5) return null;

  // ヘッダー行 = 最初の日付行より前で、日付列セルが空でない最後の行
  const firstDataRow = rows.findIndex((r) => parseDateCell(r[best!.idx] ?? "", todayKey) !== null);
  let headerRowIndex: number | null = null;
  for (let i = firstDataRow - 1; i >= 0; i--) {
    if ((rows[i][best.idx] ?? "").trim()) {
      headerRowIndex = i;
      break;
    }
  }
  return {
    columnIndex: best.idx,
    headerRowIndex,
    headerName: headerRowIndex != null ? rows[headerRowIndex][best.idx].trim() : null,
  };
}

// ============================================================
// ZEST の列（プロンプト①の「CSVデータの解釈ルール」に対応）
// ============================================================

export const ZEST_COLUMNS = {
  date: "日付",
  start: "開始時刻",
  end: "終了時刻",
  patientLast: "利用者（姓）",
  patientFirst: "利用者（名）",
  staffLast: "担当職員（姓）",
  staffFirst: "担当職員（名）",
  companionLast: "同行職員1（姓）",
  companionFirst: "同行職員1（名）",
  cancel: "キャンセル",
} as const;
export type ZestColumnKey = keyof typeof ZEST_COLUMNS;

/**
 * あれば使う列。
 * - 利用者ID：同姓同名の利用者を区別するため
 * - 同行職員2：自動割当ては同行職員1までしか扱わないため、入っていれば止める（チェック用に読むだけ）
 */
export const ZEST_OPTIONAL_COLUMNS = {
  patientId: "利用者ID",
  companion2Last: "同行職員2（姓）",
  companion2First: "同行職員2（名）",
} as const;
export type ZestOptionalColumnKey = keyof typeof ZEST_OPTIONAL_COLUMNS;

function normalizeHeader(s: string): string {
  return toFullWidthFree(s)
    .replace(/[（]/g, "(")
    .replace(/[）]/g, ")")
    .replace(/[\s　]/g, "")
    .trim();
}

/** ヘッダー行から ZEST の各列の位置を探す。見つからない列は missing に入る */
export function resolveZestColumns(header: string[]): {
  columns: Partial<Record<ZestColumnKey | ZestOptionalColumnKey, number>>;
  missing: string[];
} {
  const normalized = header.map(normalizeHeader);
  const columns: Partial<Record<ZestColumnKey | ZestOptionalColumnKey, number>> = {};
  for (const [key, name] of Object.entries(ZEST_OPTIONAL_COLUMNS) as Array<[ZestOptionalColumnKey, string]>) {
    const idx = normalized.indexOf(normalizeHeader(name));
    if (idx >= 0) columns[key] = idx;
  }
  const missing: string[] = [];
  for (const [key, name] of Object.entries(ZEST_COLUMNS) as Array<[ZestColumnKey, string]>) {
    const idx = normalized.indexOf(normalizeHeader(name));
    if (idx >= 0) columns[key] = idx;
    else missing.push(name);
  }
  return { columns, missing };
}

const NON_NAME_CHARS = new RegExp("[^\\p{L}\\p{N}]", "gu");

/**
 * 人名から絵文字・記号・空白をすべて取り除く（🐶田中 → 田中）。
 * NFKC で半角カナ・合成済みでない濁点をそろえてから、文字（漢字・かな・英字）と数字だけを残す。
 */
export function cleanPersonName(s: string): string {
  return s.normalize("NFKC").replace(NON_NAME_CHARS, "");
}

/** "9:00" "09:00:00" "９時" → "09:00"。読めなければ "" */
export function normalizeTime(s: string): string {
  const m = toFullWidthFree(s).trim().match(/^(\d{1,2})\s*[:：時]\s*(\d{1,2})?/);
  if (!m) return "";
  const h = Number(m[1]);
  const mi = m[2] != null ? Number(m[2]) : 0;
  if (h > 23 || mi > 59) return "";
  return `${String(h).padStart(2, "0")}:${String(mi).padStart(2, "0")}`;
}

function isCancelled(s: string): boolean {
  return /^(true|1|はい|○|◯|済)$/i.test(toFullWidthFree(s).trim());
}

export type ZestVisit = {
  /** CSV上の行番号（1始まり、ヘッダー行も数える） */
  line: number;
  date: string;
  start: string;
  patientName: string;
  /** 同じ利用者かどうかの判定キー（利用者IDがあればID、なければ氏名） */
  patientKey: string;
  /** 担当職員（姓＋名）。空欄なら null（ZEST上で未割当て） */
  staffName: string | null;
  companionName: string | null;
  /** 同行職員2（姓＋名）。自動割当ての対象外なので、入っていればチェックで止める */
  companion2Name: string | null;
  cancelled: boolean;
};

/**
 * 利用者名がある行（＝訪問予定。会議などの一般予定は除く）を取り出す。キャンセル行も cancelled=true で含める。
 */
export function extractZestVisits(
  rows: string[][],
  headerRowIndex: number,
  columns: Partial<Record<ZestColumnKey | ZestOptionalColumnKey, number>>,
  todayKey: string,
): ZestVisit[] {
  const cell = (r: string[], key: ZestColumnKey | ZestOptionalColumnKey) => {
    const idx = columns[key];
    return idx == null ? "" : (r[idx] ?? "").trim();
  };
  const joinName = (r: string[], last: ZestColumnKey | ZestOptionalColumnKey, first: ZestColumnKey | ZestOptionalColumnKey) =>
    cleanPersonName(cell(r, last) + cell(r, first));

  const visits: ZestVisit[] = [];
  for (let i = headerRowIndex + 1; i < rows.length; i++) {
    const r = rows[i];
    const date = parseDateCell(cell(r, "date"), todayKey);
    if (!date) continue;
    if (!cell(r, "patientLast") && !cell(r, "patientFirst")) continue; // 一般予定
    const patientName = joinName(r, "patientLast", "patientFirst");
    if (!patientName) continue;
    const staffName = cell(r, "staffLast") ? joinName(r, "staffLast", "staffFirst") || null : null;
    const companionName = cell(r, "companionLast") || cell(r, "companionFirst")
      ? joinName(r, "companionLast", "companionFirst") || null
      : null;
    const companion2Name = cell(r, "companion2Last") || cell(r, "companion2First")
      ? joinName(r, "companion2Last", "companion2First") || null
      : null;
    visits.push({
      line: i + 1,
      date,
      start: normalizeTime(cell(r, "start")),
      patientName,
      patientKey: cell(r, "patientId") ? `id:${cell(r, "patientId")}` : `name:${patientName}`,
      staffName,
      companionName: companionName && companionName !== staffName ? companionName : null,
      companion2Name,
      cancelled: isCancelled(cell(r, "cancel")),
    });
  }
  return visits;
}

export type DateSummary = {
  date: string;
  /** 訪問件数（ZEST列があれば有効な訪問のみ、なければ行数） */
  count: number;
  /** 担当職員が空欄の訪問件数（ZEST上の未割当て） */
  unassignedCount: number;
  /** 0=日 … 6=土 */
  dow: number;
  isHoliday: boolean;
  /** 対象範囲（翌日〜） */
  isFuture: boolean;
};

export type ZestCsvAnalysis = {
  encoding: CsvEncoding;
  header: string[];
  dateColumn: DateColumnDetection;
  /** 日付として読めたデータ行数 */
  rowCount: number;
  /** ヘッダー以降で日付が読めなかった行数（合計行・空欄行など） */
  skippedRowCount: number;
  /** 今日以前の行数（対象外） */
  pastRowCount: number;
  /** ZESTの列が揃っていない場合の不足列名（空なら有効な訪問だけを数えている） */
  missingColumns: string[];
  /** キャンセル行数 */
  cancelledCount: number;
  /** 利用者名のない一般予定の行数 */
  generalEventCount: number;
  dates: DateSummary[];
  suggestedDate: string | null;
};

export class ZestCsvError extends Error {}

/**
 * 対象日の決定：今日より後で、訪問が1件以上ある最初の日。
 * 土曜・日曜・祝日でも訪問があれば対象にする（カレンダーではなく実際の予定で決める）。
 */
export function pickTargetDate(dates: Array<{ date: string; count: number }>, todayKey: string): string | null {
  const future = dates.filter((d) => d.date > todayKey && d.count > 0).sort((a, b) => a.date.localeCompare(b.date));
  return future[0]?.date ?? null;
}

export function analyzeZestCsv(
  bytes: Uint8Array,
  opts: {
    todayKey: string;
    isHoliday?: (year: number, month: number, day: number) => boolean;
  },
): { analysis: ZestCsvAnalysis; rows: string[][] } {
  const { text, encoding } = decodeCsvBytes(bytes);
  const rows = parseCsv(text);
  if (rows.length === 0) throw new ZestCsvError("CSVが空です");

  const dateColumn = detectDateColumn(rows, opts.todayKey);
  if (!dateColumn) {
    throw new ZestCsvError(`日付の列が見つかりません（先頭行: ${rows[0].slice(0, 8).join(" / ")}）`);
  }

  const header = dateColumn.headerRowIndex != null ? rows[dateColumn.headerRowIndex] : [];
  const startRow = (dateColumn.headerRowIndex ?? -1) + 1;
  const { columns, missing } = resolveZestColumns(header);
  const useZest = missing.length === 0;
  const counts = new Map<string, number>();
  const unassigned = new Map<string, number>();
  let rowCount = 0;
  let skippedRowCount = 0;
  let pastRowCount = 0;
  let datedRows = 0;

  for (let i = startRow; i < rows.length; i++) {
    const key = parseDateCell(rows[i][dateColumn.columnIndex] ?? "", opts.todayKey);
    if (!key) skippedRowCount++;
    else datedRows++;
  }

  let cancelledCount = 0;
  let generalEventCount = 0;
  if (useZest) {
    const visits = extractZestVisits(rows, dateColumn.headerRowIndex!, columns, opts.todayKey);
    generalEventCount = datedRows - visits.length;
    for (const v of visits) {
      if (v.cancelled) {
        cancelledCount++;
        continue;
      }
      rowCount++;
      if (v.date <= opts.todayKey) pastRowCount++;
      counts.set(v.date, (counts.get(v.date) ?? 0) + 1);
      if (!v.staffName) unassigned.set(v.date, (unassigned.get(v.date) ?? 0) + 1);
    }
  } else {
    for (let i = startRow; i < rows.length; i++) {
      const key = parseDateCell(rows[i][dateColumn.columnIndex] ?? "", opts.todayKey);
      if (!key) continue;
      rowCount++;
      if (key <= opts.todayKey) pastRowCount++;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }

  // 翌日から最終日まで、訪問0件の日も並べる（空いている日が見えるように）
  const keys = [...counts.keys()].sort();
  const dates: DateSummary[] = [];
  if (keys.length > 0) {
    const first = keys[0];
    const last = keys[keys.length - 1];
    for (let k = first; k <= last; k = addDaysKey(k, 1)) {
      const [y, m, d] = k.split("-").map(Number);
      dates.push({
        date: k,
        count: counts.get(k) ?? 0,
        unassignedCount: unassigned.get(k) ?? 0,
        dow: new Date(Date.UTC(y, m - 1, d)).getUTCDay(),
        isHoliday: opts.isHoliday ? opts.isHoliday(y, m, d) : false,
        isFuture: k > opts.todayKey,
      });
    }
  }

  return {
    analysis: {
      encoding,
      header,
      dateColumn,
      rowCount,
      skippedRowCount,
      pastRowCount,
      missingColumns: missing,
      cancelledCount,
      generalEventCount,
      dates,
      suggestedDate: pickTargetDate(dates, opts.todayKey),
    },
    rows,
  };
}
