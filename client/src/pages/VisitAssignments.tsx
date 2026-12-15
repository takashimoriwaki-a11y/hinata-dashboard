/**
 * 訪問予定一括割り当てページ（管理者+特級管理者専用）
 * 全職員分の訪問予定をテキストで一括入力 → 解析 → 各職員のアカウントに保存
 * 【職員名】形式はブラウザ側でルール解析（サーバーAI待ちで固まらない）
 */
import { Fragment, useEffect, useRef, useState } from "react";
import { trpc } from "@/lib/trpc";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Loader2, Sparkles, AlertCircle, CheckCircle2, X, Calendar, FileSpreadsheet, Bot, OctagonX } from "lucide-react";
import { toast } from "sonner";

import {
  matchAssignments,
  parseRuleBased,
  type ParsedAssignment,
} from "@shared/visitAssignParser";
import {
  compareAssignments,
  formatCountWithRoles,
  rowsToAssignments,
  type ComparableAssignment,
  type CompareResult,
} from "@shared/visitAssignCompare";
import { describeRunOutcome, NEXT_VISIT_CORRECTED_LABEL, type RunProblemDetail } from "@shared/visitAutoAssignRun";

const DOW_LABELS = ["日", "月", "火", "水", "木", "金", "土"];

// 試行モードの見比べ記録（この端末のブラウザだけに保存。氏名は保存しない）
// 「自動確定する」と実行記録はサーバーに保存（全端末共通）
const TRIAL_HISTORY_KEY = "visitAutoAssign.trialHistory";
type TrialHistoryEntry = {
  date: string;
  comparedAt: string;
  problems: number;
  autoVisits: number;
  manualVisits: number;
  matchedVisits: number;
  /** matchedVisits の内訳（この項目を追加する前の記録にはない） */
  matchedByRole?: { main: number; companion: number; unknown: number };
  diffs: number;
};
function loadStorage<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}
function saveStorage(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // 保存できなくても動作は続ける
  }
}

/** ArrayBuffer → base64（大きいファイルでもスタックを溢れさせないよう分割） */
function arrayBufferToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...Array.from(bytes.subarray(i, i + chunk)));
  }
  return btoa(binary);
}

/** 再実行ボタンの結果 → 表示文 */
/** "2026-12-15" → "12/15(火)" */
function formatShortDate(key: string): string {
  const [y, m, d] = key.split("-").map(Number);
  return `${m}/${d}(${"日月火水木金土"[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]})`;
}

/** 再実行ボタンの横に出す、押す前の対象日 */
function describeRerunTarget(t: { status: string; date: string | null; alreadyAssigned: boolean }): string {
  switch (t.status) {
    case "ok":
      return `対象日：${formatShortDate(t.date!)}${t.alreadyAssigned ? "（確定済みのため上書きしません）" : ""}`;
    case "stale":
      return `対象日なし：CSVが古いです（開始日 ${formatShortDate(t.date!)}）`;
    case "none":
      return "対象日なし：CSVに訪問がありません";
    case "no_csv":
      return "対象日なし：受け取ったCSVがありません";
    default:
      return "対象日：CSVを読めませんでした";
  }
}

function describeRerunStatus(status: string): string {
  switch (status) {
    case "confirmed":
      return "確定しました";
    case "stopped":
      return "問題があったため止めました（下の実行記録の詳細を見てください）";
    case "period_stop":
      return "CSVの期間が合わないため止めました";
    case "trial":
      return "試行モードのため確定していません";
    case "already_assigned":
    case "missing_csv_already_assigned":
      return "対象日は確定済みのため上書きしませんでした";
    case "no_target":
      return "CSVに訪問がありません";
    case "stale_csv":
      return "CSVが古いため止めました（CSVの開始日が今日より前）";
    case "no_inbox_csv":
      return "受け取ったCSVがありません";
    case "busy":
      return "別の実行中だったため実行しませんでした";
    case "error":
      return "エラーで止まりました";
    default:
      return status;
  }
}

/** 次回訪問をCSVの値に直した件の一覧（止めた理由ではない） */
function CorrectionList({ corrections }: { corrections?: Array<{ message: string }> }) {
  if (!corrections || corrections.length === 0) return null;
  return (
    <div className="text-xs rounded-md p-3 bg-amber-50 dark:bg-amber-900/20 text-amber-800 dark:text-amber-300">
      <p className="font-semibold">{NEXT_VISIT_CORRECTED_LABEL}{corrections.length}件</p>
      <ul className="space-y-0.5 list-disc pl-4 mt-1 max-h-48 overflow-y-auto">
        {corrections.map((c, i) => <li key={i}>{c.message}</li>)}
      </ul>
    </div>
  );
}

/** 実行記録の詳細（止めた理由と次回訪問の補正を1件ずつ。氏名を含むため管理画面だけで表示する） */
function RunLogDetails({ details, omitted }: { details: RunProblemDetail[]; omitted?: number }) {
  const hasCompare = details.some((d) => d.ai !== undefined || d.csv !== undefined);
  return (
    <div className="space-y-1">
      <table className="w-full text-xs bg-background rounded border">
        <thead>
          <tr className="text-muted-foreground text-left">
            <th className="py-1 px-2 font-medium">種類</th>
            <th className="py-1 px-2 font-medium">利用者</th>
            <th className="py-1 px-2 font-medium">担当職員</th>
            {hasCompare && <th className="py-1 px-2 font-medium">①②（AI）の値</th>}
            {hasCompare && <th className="py-1 px-2 font-medium">CSVから計算した値</th>}
          </tr>
        </thead>
        <tbody>
          {details.map((d, i) => (
            <tr key={i} className="border-t border-border align-top">
              <td className="py-1 px-2 whitespace-nowrap">{d.label}</td>
              <td className="py-1 px-2 whitespace-nowrap">{d.patientName ? `${d.patientName}さん` : "—"}</td>
              <td className="py-1 px-2 whitespace-nowrap">{d.staffName ?? "—"}</td>
              {hasCompare && <td className="py-1 px-2 text-red-600 dark:text-red-400">{d.ai ?? "—"}</td>}
              {hasCompare && <td className="py-1 px-2 text-green-700 dark:text-green-400">{d.csv ?? "—"}</td>}
            </tr>
          ))}
        </tbody>
      </table>
      <ul className="list-disc pl-5 text-muted-foreground">
        {details.map((d, i) => (
          <li key={i}>
            {d.message}
            {d.note && !d.message.includes(d.note) ? `（${d.note}）` : ""}
          </li>
        ))}
      </ul>
      {omitted ? <p className="text-muted-foreground">ほか{omitted}件は省略しました</p> : null}
      <p className="text-muted-foreground">利用者・職員の名前を含む詳細は7日で消えます（件数と理由の種類は残ります）。</p>
    </div>
  );
}

export default function VisitAssignments() {
  const [text, setText] = useState("");
  const [previewData, setPreviewData] = useState<{
    assignments: ParsedAssignment[];
    stats: { totalUsers: number; totalVisits: number; unmatchedUsers: number; unmatchedPatients: number };
  } | null>(null);
  const [localParsing, setLocalParsing] = useState(false);

  // 今日の日付
  const today = new Date();
  const todayStr = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
  const [date, setDate] = useState(todayStr);
  // 対象日付の初期値＝次の訪問日（CSVで保存した訪問日を優先。土日祝でも訪問があればその日）
  const dateTouchedRef = useRef(false);
  const { data: nextVisitDay } = trpc.dailyVisitAssignments.nextVisitDay.useQuery();
  useEffect(() => {
    if (nextVisitDay && !dateTouchedRef.current) setDate(nextVisitDay.date);
  }, [nextVisitDay]);

  // ZEST CSV
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [csvFileName, setCsvFileName] = useState<string | null>(null);
  const csvBase64Ref = useRef<string | null>(null);
  const [isDragOver, setIsDragOver] = useState(false);
  const prepareCsvMutation = trpc.dailyVisitAssignments.prepareFromCsv.useMutation({
    onSuccess: (data) => {
      if (data.suggestedDate) {
        dateTouchedRef.current = true;
        setDate(data.suggestedDate);
        toast.success(`CSVを読み込みました（${data.rowCount}件）。対象日を ${data.suggestedDate} にしました`);
      } else if (data.staleStartDate) {
        toast.warning(`CSVが古いため対象日を選べません（CSVの開始日 ${data.staleStartDate} が今日より前です）`);
      } else {
        toast.warning("CSVに訪問が見つかりません");
      }
    },
    onError: (err) => toast.error(`CSV読み込みエラー: ${err.message}`),
  });
  const csvSummary = prepareCsvMutation.data;

  const handleCsvFile = async (file: File | undefined) => {
    if (!file) return;
    if (file.size > 10 * 1024 * 1024) {
      toast.error("ファイルが大きすぎます（10MBまで）");
      return;
    }
    setCsvFileName(file.name);
    setAuto(null);
    const csvBase64 = arrayBufferToBase64(await file.arrayBuffer());
    csvBase64Ref.current = csvBase64;
    prepareCsvMutation.mutate({ csvBase64, fileName: file.name });
  };

  // ===== 自動割当て（①→②→照合→確定） =====
  type AutoState = {
    phase: "step1" | "step2" | "assigning" | "done" | "stopped" | "error" | "trial";
    targetDate: string;
    answer1?: string;
    answer2?: string;
    prompt1Title?: string;
    prompt2Title?: string;
    model?: string;
    problems?: Array<{ kind: string; message: string }>;
    /** 次回訪問をCSVの値に直した件（止める理由ではない） */
    corrections?: Array<{ message: string }>;
    error?: string;
    result?: { userCount: number; insertedCount: number };
    /** 試行モード：自動の結果（比較用） */
    autoPreview?: ComparableAssignment[];
    /** 試行モード：手作業の割当てとの比較。null = 手作業の割当てがまだない */
    comparison?: CompareResult | null;
    comparing?: boolean;
  };
  // 自動確定：サーバーに保存（初期値オン）。実際に確定するかはサーバーが設定と問題の件数で判断する
  // 19:40 または再実行ボタンの処理中は、終わるまで5秒ごとに読み直す（結果を実行記録に出すため）
  const autoSettingsQuery = trpc.dailyVisitAssignments.autoAssignSettings.useQuery(undefined, {
    refetchInterval: (q) => (q.state.data?.autoImport.running ? 5000 : false),
  });
  const autoConfirm = autoSettingsQuery.data?.autoConfirm ?? true;
  const runLog = autoSettingsQuery.data?.runLog ?? [];
  const setAutoConfirmMutation = trpc.dailyVisitAssignments.setAutoConfirm.useMutation({
    onSuccess: (data) => {
      utils.dailyVisitAssignments.autoAssignSettings.setData(undefined, (prev) =>
        prev ? { ...prev, autoConfirm: data.autoConfirm } : prev,
      );
      void utils.dailyVisitAssignments.autoAssignSettings.invalidate();
      toast.success(data.autoConfirm ? "自動確定をオンにしました（全端末共通）" : "自動確定をオフ（試行モード）にしました（全端末共通）");
    },
    onError: (err) => toast.error(`設定を保存できませんでした: ${err.message}`),
  });
  const setAutoConfirm = (v: boolean) => setAutoConfirmMutation.mutate({ autoConfirm: v });
  // 自動取込：毎日19:40に、Apps Scriptから届いた夕方のZEST CSVで自動割当てを実行する（サーバーに保存。初期値オン）
  const autoImport = autoSettingsQuery.data?.autoImport;
  const setAutoImportMutation = trpc.dailyVisitAssignments.setAutoImport.useMutation({
    onSuccess: (data) => {
      void utils.dailyVisitAssignments.autoAssignSettings.invalidate();
      toast.success(data.enabled ? "自動取込をオンにしました（全端末共通）" : "自動取込をオフにしました（全端末共通）");
    },
    onError: (err) => toast.error(`設定を保存できませんでした: ${err.message}`),
  });
  // 受信済みCSVで今すぐ再実行（19:40 と同じ処理。裏で実行し、結果は実行記録に出る）
  const rerunMutation = trpc.dailyVisitAssignments.rerunAutoImportNow.useMutation({
    onSuccess: () => {
      void utils.dailyVisitAssignments.autoAssignSettings.invalidate();
      toast.success("受信済みCSVで再実行を始めました。①②の実行に数分かかります。結果は下の実行記録に出ます");
    },
    onError: (err) => toast.error(`再実行できませんでした: ${err.message}`),
  });
  const autoImportRunning = autoImport?.running ?? null;
  const rerunTarget = autoImport?.rerunTarget ?? null;
  const prevRunningRef = useRef<boolean>(false);
  useEffect(() => {
    // 実行が終わったら、割当ての表示も読み直す
    if (prevRunningRef.current && !autoImportRunning) void utils.dailyVisitAssignments.invalidate();
    prevRunningRef.current = !!autoImportRunning;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- utils はこの下で宣言（描画中に参照しない）
  }, [autoImportRunning]);
  const [openRunLog, setOpenRunLog] = useState<string | null>(null);
  const formatJstDateTime = (iso: string | null | undefined) => {
    if (!iso) return "なし";
    const d = new Date(iso);
    return d.toLocaleString("ja-JP", { timeZone: "Asia/Tokyo", month: "numeric", day: "numeric", weekday: "short", hour: "2-digit", minute: "2-digit" });
  };
  const [trialHistory, setTrialHistory] = useState<TrialHistoryEntry[]>(() => loadStorage(TRIAL_HISTORY_KEY, []));
  const [auto, setAuto] = useState<AutoState | null>(null);
  const step1Mutation = trpc.dailyVisitAssignments.autoAssignStep1.useMutation();
  const step2Mutation = trpc.dailyVisitAssignments.autoAssignStep2.useMutation();
  const autoRunning = auto?.phase === "step1" || auto?.phase === "step2" || auto?.phase === "assigning";
  const targetDayInCsv = csvSummary?.dates.find((d) => d.date === date && d.count > 0);

  const runAutoAssign = async () => {
    const csvBase64 = csvBase64Ref.current;
    if (!csvBase64 || !targetDayInCsv) return;
    const targetDate = date;
    if (
      csvSummary &&
      targetDate === csvSummary.todayKey &&
      !window.confirm(`対象日が今日（${targetDate}）です。当日分を${autoConfirm ? "やり直し、問題0件なら今の割当てを上書きします" : "試行します"}。よろしいですか？`)
    )
      return;
    if (autoConfirm) setPreviewData(null);
    let state: AutoState = { phase: "step1", targetDate };
    setAuto(state);
    try {
      const r1 = await step1Mutation.mutateAsync({ csvBase64, targetDate });
      state = { ...state, phase: "step2", answer1: r1.answer1, prompt1Title: r1.prompt1Title, prompt2Title: r1.prompt2Title, model: r1.model };
      setAuto(state);

      // ②の実行・照合・（自動確定オンで問題0件なら）確定までサーバーで行う
      const r2 = await step2Mutation.mutateAsync({ csvBase64, targetDate, answer1: r1.answer1 });
      state = { ...state, answer2: r2.answer2, problems: r2.problems, corrections: r2.corrections };
      void utils.dailyVisitAssignments.autoAssignSettings.invalidate();

      // 試行モード：確定せず、手作業の割当てと比較する。
      // 下のプレビューには出さない（誤って「割り当てる」を押して手作業の結果を上書きしないため）
      if (r2.decision === "trial") {
        // 各行にCSV上の役割（担当／同行）を付けて比較する（件数の内訳表示用）
        const autoPreview: ComparableAssignment[] = r2.preview.assignments.map((a, i) => ({
          userId: a.userId,
          userName: a.userName,
          visits: a.visits.map((v, j) => ({ ...v, role: r2.previewRoles[i]?.[j] ?? null })),
        }));
        state = { ...state, phase: "trial", autoPreview };
        setAuto(state);
        await compareWithManual(state);
        return;
      }

      setPreviewData(r2.preview);
      if (r2.decision === "stop" || !r2.result) {
        setAuto({ ...state, phase: "stopped" });
        toast.error(`チェックで ${r2.problems.length} 件の問題が見つかったため、割り当てを止めました`);
        return;
      }

      // 問題0件 → サーバーで確定済み（「訪問割当て」→「OK」に相当）
      const result = r2.result;
      utils.dailyVisitAssignments.getAllByDate.invalidate({ date: targetDate });
      setAuto({ ...state, phase: "done", result });
      toast.success(`✅ ${targetDate}：${result.userCount}名に合計${result.insertedCount}件を割り当てました`);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setAuto({ ...state, phase: "error", error: message });
      void utils.dailyVisitAssignments.autoAssignSettings.invalidate();
      toast.error(`自動割当てエラー: ${message}`);
    }
  };

  /** 試行モード：その日に手作業で割り当て済みの内容（DB）を取り直して比較する */
  const compareWithManual = async (base: AutoState) => {
    if (!base.autoPreview) return;
    setAuto({ ...base, comparing: true });
    try {
      const { assignments: rows } = await utils.client.dailyVisitAssignments.getAllByDate.query({ date: base.targetDate });
      if (rows.length === 0) {
        setAuto({ ...base, comparing: false, comparison: null });
        return;
      }
      const comparison = compareAssignments(base.autoPreview, rowsToAssignments(rows));
      setAuto({ ...base, comparing: false, comparison });
      const entry: TrialHistoryEntry = {
        date: base.targetDate,
        comparedAt: new Date().toISOString(),
        problems: base.problems?.length ?? 0,
        autoVisits: comparison.autoVisits,
        manualVisits: comparison.manualVisits,
        matchedVisits: comparison.matchedVisits,
        matchedByRole: comparison.matchedByRole,
        diffs: comparison.diffs.length,
      };
      setTrialHistory((prev) => {
        const next = [entry, ...prev.filter((e) => e.date !== entry.date)]
          .sort((a, b) => b.date.localeCompare(a.date))
          .slice(0, 30);
        saveStorage(TRIAL_HISTORY_KEY, next);
        return next;
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setAuto({ ...base, comparing: false });
      toast.error(`比較エラー: ${message}`);
    }
  };

  const utils = trpc.useUtils();
  const { data: staffList = [] } = trpc.staff.listForForm.useQuery();
  const { data: patientList = [] } = trpc.patients.listAll.useQuery({});

  const parseMutation = trpc.dailyVisitAssignments.bulkParse.useMutation({
    onSuccess: (data) => {
      setPreviewData(data);
      if (data.stats.unmatchedUsers > 0 || data.stats.unmatchedPatients > 0) {
        toast.warning(`プレビュー作成完了（職員未マッチ: ${data.stats.unmatchedUsers}名 / 利用者未マッチ: ${data.stats.unmatchedPatients}名）`);
      } else {
        toast.success(`プレビュー作成完了（${data.stats.totalUsers}名 / ${data.stats.totalVisits}件）`);
      }
    },
    onError: (err) => toast.error(`AI解析エラー: ${err.message}`),
  });

  const assignMutation = trpc.dailyVisitAssignments.bulkAssign.useMutation({
    onSuccess: (data) => {
      toast.success(`✅ ${data.userCount}名の職員に合計${data.insertedCount}件の訪問予定を割り当てました`);
      setText("");
      setPreviewData(null);
      utils.dailyVisitAssignments.getAllByDate.invalidate({ date });
    },
    onError: (err) => toast.error(`割り当てエラー: ${err.message}`),
  });

  const isParsing = localParsing || parseMutation.isPending;

  const handleParse = () => {
    if (!text.trim()) {
      toast.warning("テキストを入力してください");
      return;
    }

    const raw = parseRuleBased(text, date);

    // 【職員名】形式ならサーバーAIを呼ばず即プレビュー
    if (raw.length > 0) {
      setLocalParsing(true);
      try {
        if (staffList.length === 0 || patientList.length === 0) {
          toast.error("職員・利用者一覧の読み込み中です。数秒後にもう一度押してください");
          return;
        }
        const matched = matchAssignments(raw, staffList, patientList);
        setPreviewData(matched);
        if (matched.stats.unmatchedUsers > 0 || matched.stats.unmatchedPatients > 0) {
          toast.warning(`プレビュー作成完了（職員未マッチ: ${matched.stats.unmatchedUsers}名 / 利用者未マッチ: ${matched.stats.unmatchedPatients}名）`);
        } else {
          toast.success(`プレビュー作成完了（${matched.stats.totalUsers}名 / ${matched.stats.totalVisits}件）`);
        }
      } finally {
        setLocalParsing(false);
      }
      return;
    }

    // 【職員名】形式でない場合のみサーバーAIへ
    parseMutation.mutate({ text });
  };

  const handleAssign = () => {
    if (!previewData) return;
    // 未マッチの職員は除外
    const validAssignments = previewData.assignments
      .filter(a => a.userId !== null)
      .map(a => ({
        userId: a.userId!,
        userName: a.userName,
        visits: a.visits,
      }));
    if (validAssignments.length === 0) {
      toast.error("マッチした職員がいません");
      return;
    }
    const problemNote = auto?.phase === "stopped" && auto.problems?.length
      ? `\n\n⚠️ 自動チェックで ${auto.problems.length} 件の問題が出ています。内容を確認したうえで進めてください。`
      : "";
    if (!window.confirm(`${date}の${validAssignments.length}名分の訪問予定を割り当てます。\n（既存の割り当ては上書きされます）よろしいですか？${problemNote}`)) {
      return;
    }
    assignMutation.mutate({ date, assignments: validAssignments });
  };

  return (
    <div className="space-y-4">
      {/* ZEST CSV から自動作成 */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <FileSpreadsheet className="w-5 h-5" />
            ZEST CSVから自動作成
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          <div
            onDragOver={(e) => { e.preventDefault(); setIsDragOver(true); }}
            onDragLeave={() => setIsDragOver(false)}
            onDrop={(e) => {
              e.preventDefault();
              setIsDragOver(false);
              void handleCsvFile(e.dataTransfer.files?.[0]);
            }}
            onClick={() => fileInputRef.current?.click()}
            className={`border-2 border-dashed rounded-lg p-4 text-center text-sm cursor-pointer transition-colors ${
              isDragOver ? "border-purple-500 bg-purple-50 dark:bg-purple-900/20" : "border-border hover:bg-muted/50"
            }`}
          >
            {prepareCsvMutation.isPending ? (
              <span className="inline-flex items-center gap-1 text-muted-foreground">
                <Loader2 className="w-4 h-4 animate-spin" />読み込み中...
              </span>
            ) : (
              <span className="text-muted-foreground">
                {csvFileName ? `📄 ${csvFileName}（クリックで選び直し）` : "ZESTの訪問予定CSVをここにドロップ、またはクリックして選択"}
              </span>
            )}
            <input
              ref={fileInputRef}
              type="file"
              accept=".csv,text/csv"
              className="hidden"
              onChange={(e) => {
                void handleCsvFile(e.target.files?.[0]);
                e.target.value = "";
              }}
            />
          </div>

          {csvSummary && (
            <div className="space-y-2">
              <div className="text-xs text-muted-foreground">
                {csvSummary.rowCount}件読み込み（日付列: {csvSummary.dateColumn.headerName ?? `${csvSummary.dateColumn.columnIndex + 1}列目`}
                {" / "}文字コード: {csvSummary.encoding}
                {csvSummary.pastRowCount > 0 && ` / 今日以前 ${csvSummary.pastRowCount}件は対象外`}
                {csvSummary.skippedRowCount > 0 && ` / 日付なし ${csvSummary.skippedRowCount}行を除外`}）
              </div>
              <div className="flex flex-wrap gap-1.5">
                {csvSummary.dates.filter((d) => d.date >= csvSummary.todayKey).map((d) => {
                  const [, m, dd] = d.date.split("-").map(Number);
                  const offDay = d.dow === 0 || d.dow === 6 || d.isHoliday;
                  const selected = d.date === date;
                  return (
                    <button
                      key={d.date}
                      type="button"
                      disabled={d.count === 0}
                      onClick={() => {
                        dateTouchedRef.current = true;
                        setDate(d.date);
                      }}
                      className={`text-xs px-2 py-1 rounded border transition-colors ${
                        selected
                          ? "bg-purple-600 border-purple-600 text-white"
                          : d.count === 0
                            ? "border-border text-muted-foreground/50 cursor-not-allowed"
                            : "border-border hover:bg-muted"
                      }`}
                      title={d.count === 0 ? "訪問なし" : "この日を対象日にする"}
                    >
                      <span className={!selected && offDay ? "text-red-600 dark:text-red-400" : ""}>
                        {m}/{dd}({DOW_LABELS[d.dow]}{d.isHoliday ? "・祝" : ""})
                      </span>{" "}
                      {d.count}件
                      {d.unassignedCount > 0 && (
                        <span className={selected ? "" : "text-red-600 dark:text-red-400"}>（未割当{d.unassignedCount}）</span>
                      )}
                    </button>
                  );
                })}
              </div>
              {csvSummary.suggestedDate && (
                <p className="text-xs text-muted-foreground">
                  対象日は「CSVの開始日（今日以降・今日も可）」を自動で選んでいます。当日の朝に当日分をやり直せます。
                  19:40の自動取込（今日より後で訪問がある最初の日）とは別の決め方です。
                </p>
              )}
              {csvSummary.staleStartDate && (
                <p className="text-xs text-red-600 dark:text-red-400">
                  CSVが古いため対象日を自動で選んでいません（CSVの開始日 {csvSummary.staleStartDate} が今日より前です）。
                </p>
              )}
              {csvSummary.missingColumns.length > 0 && (
                <p className="text-xs text-red-600 dark:text-red-400">
                  ZESTの列が足りないため自動割当てできません（不足：{csvSummary.missingColumns.join("、")}）
                </p>
              )}
            </div>
          )}

          <label className="flex items-start gap-2 text-sm cursor-pointer select-none">
            <input
              type="checkbox"
              className="mt-1"
              checked={autoConfirm}
              disabled={autoRunning || autoSettingsQuery.isLoading || setAutoConfirmMutation.isPending}
              onChange={(e) => {
                if (e.target.checked && !window.confirm("自動確定をオンにします。チェックで問題が0件のときは、確認なしで割り当てを確定（上書き）します。よろしいですか？")) return;
                setAutoConfirm(e.target.checked);
              }}
            />
            <span>
              自動確定する
              <span className="block text-xs text-muted-foreground">
                {autoConfirm
                  ? "オン：チェックで問題0件なら確定まで自動で行います（問題が1件でもあれば止めます）。設定はサーバーに保存され、全端末共通です"
                  : "オフ（試行モード）：確定せず、手作業で割り当てた内容と比べます。設定はサーバーに保存され、全端末共通です"}
              </span>
            </span>
          </label>

          <label className="flex items-start gap-2 text-sm cursor-pointer select-none">
            <input
              type="checkbox"
              className="mt-1"
              checked={autoImport?.enabled ?? true}
              disabled={autoSettingsQuery.isLoading || setAutoImportMutation.isPending}
              onChange={(e) => setAutoImportMutation.mutate({ enabled: e.target.checked })}
            />
            <span>
              自動取込：{(autoImport?.enabled ?? true) ? "オン" : "オフ"}
              <span className="block text-xs text-muted-foreground">
                毎日{autoImport?.time ?? "19:40"}に、18:45以降に届いた最新のZEST CSVで上と同じ処理を実行します（確定済みの日は上書きしません）。
              </span>
              <span className="block text-xs text-muted-foreground">
                次回実行：{(autoImport?.enabled ?? true) ? formatJstDateTime(autoImport?.nextRunAt) : "停止中"}
                {" ／ "}最後にCSVを受け取った日時：{formatJstDateTime(autoImport?.lastReceivedAt)}
              </span>
            </span>
          </label>

          <div className="flex flex-wrap items-center gap-2 pl-6">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={!autoImport?.lastReceivedAt || !!autoImportRunning || rerunMutation.isPending}
              onClick={() => {
                if (
                  !window.confirm(
                    `受け口で最後に受け取ったCSV（${formatJstDateTime(autoImport?.lastReceivedAt)}受信）で、` +
                      `${rerunTarget?.date ? `対象日 ${formatShortDate(rerunTarget.date)} の` : ""}` +
                      `${autoImport?.time ?? "19:40"}と同じ処理（①②→照合→問題0件なら確定）を今すぐ1回実行します。\n` +
                      "確定済みの日は上書きしません。Chatへの通知はしません。よろしいですか？",
                  )
                )
                  return;
                rerunMutation.mutate();
              }}
            >
              {autoImportRunning || rerunMutation.isPending ? (
                <Loader2 className="h-4 w-4 mr-1 animate-spin" />
              ) : (
                <Bot className="h-4 w-4 mr-1" />
              )}
              受信済みCSVで今すぐ再実行
            </Button>
            {rerunTarget && (
              <span
                className={`text-xs font-semibold ${
                  rerunTarget.status === "ok" && !rerunTarget.alreadyAssigned ? "" : "text-red-600 dark:text-red-400"
                }`}
              >
                {describeRerunTarget(rerunTarget)}
              </span>
            )}
            <span className="text-xs text-muted-foreground">
              {autoImportRunning
                ? `実行中（${autoImportRunning.ranBy}・${formatJstDateTime(autoImportRunning.startedAt)}開始）…`
                : autoImport?.lastManualRerun
                  ? `前回の再実行：${describeRerunStatus(autoImport.lastManualRerun.status)}` +
                    `${autoImport.lastManualRerun.targetDate ? `（対象日 ${autoImport.lastManualRerun.targetDate}）` : ""}` +
                    `・${autoImport.lastManualRerun.ranBy}・${formatJstDateTime(autoImport.lastManualRerun.finishedAt)}`
                  : "対象日はCSVの開始日（今日以降・今日も可）。止める条件・確定済みの日は上書きしないルールは自動取込と同じです"}
            </span>
          </div>

          {csvSummary && csvSummary.missingColumns.length === 0 && (
            <div className="flex items-center justify-end gap-2">
              {targetDayInCsv && (
                <span className="text-xs text-muted-foreground">
                  対象日 {date}（{targetDayInCsv.count}件）
                </span>
              )}
              <Button
                onClick={runAutoAssign}
                disabled={autoRunning || !targetDayInCsv}
                className="bg-purple-600 hover:bg-purple-700 text-white"
              >
                {autoRunning ? (
                  <><Loader2 className="w-4 h-4 mr-1 animate-spin" />実行中...</>
                ) : (
                  <><Bot className="w-4 h-4 mr-1" />{autoConfirm ? "①②を実行して自動割当て" : "①②を実行して比較（試行）"}</>
                )}
              </Button>
            </div>
          )}

          {auto && (
            <div className="space-y-2 border-t pt-3">
              <ol className="text-sm space-y-1">
                {([
                  ["step1", "① スケジュール割り当て（Gemini）"],
                  ["step2", "② ダブルチェック（Gemini）＋CSV照合"],
                  ["assigning", auto.phase === "trial" ? "手作業の割当てと比較（試行モード：確定しない）" : "割り当て確定"],
                ] as const).map(([key, label], i) => {
                  const order = ["step1", "step2", "assigning", "done"];
                  const cur =
                    auto.phase === "stopped" ? 2
                    : auto.phase === "trial" ? (auto.comparing ? 2 : 3)
                    : auto.phase === "error" ? -1
                    : order.indexOf(auto.phase);
                  const doneStep = cur > i || auto.phase === "done";
                  const active = cur === i && auto.phase !== "done";
                  const stoppedHere = auto.phase === "stopped" && i === 2;
                  return (
                    <li key={key} className="flex items-center gap-2">
                      {stoppedHere ? (
                        <OctagonX className="w-4 h-4 text-red-600" />
                      ) : active ? (
                        <Loader2 className="w-4 h-4 animate-spin text-purple-600" />
                      ) : doneStep ? (
                        <CheckCircle2 className="w-4 h-4 text-green-600" />
                      ) : (
                        <span className="w-4 h-4 rounded-full border border-border inline-block" />
                      )}
                      <span className={stoppedHere ? "text-red-700 dark:text-red-400 font-medium" : ""}>
                        {stoppedHere ? "割り当てを止めました（問題あり）" : label}
                      </span>
                    </li>
                  );
                })}
              </ol>

              {auto.phase === "done" && auto.result && (
                <div className="text-sm rounded-md p-3 bg-green-50 dark:bg-green-900/20 text-green-800 dark:text-green-300">
                  ✅ {auto.targetDate} の訪問予定を {auto.result.userCount}名・{auto.result.insertedCount}件 割り当てました（チェック問題 0件{auto.corrections?.length ? `／次回訪問補正 ${auto.corrections.length}件` : ""}）
                </div>
              )}

              {auto.phase === "trial" && (
                <div className="space-y-2">
                  <div
                    className={`text-sm rounded-md p-3 ${
                      auto.problems && auto.problems.length > 0
                        ? "bg-red-50 dark:bg-red-900/20 text-red-800 dark:text-red-300"
                        : "bg-green-50 dark:bg-green-900/20 text-green-800 dark:text-green-300"
                    }`}
                  >
                    <p className="font-semibold">
                      自動チェック：{auto.problems && auto.problems.length > 0
                        ? `問題 ${auto.problems.length} 件（自動確定オンなら止まっていました）`
                        : "問題 0 件（自動確定オンなら確定していました）"}
                    </p>
                    {auto.problems && auto.problems.length > 0 && (
                      <ul className="text-xs space-y-0.5 list-disc pl-4 mt-1 max-h-48 overflow-y-auto">
                        {auto.problems.map((p, i) => <li key={i}>{p.message}</li>)}
                      </ul>
                    )}
                  </div>

                  <div className="rounded-md p-3 border border-border space-y-1">
                    <div className="flex items-center justify-between gap-2">
                      <p className="text-sm font-semibold">手作業の割当てとの比較（{auto.targetDate}）</p>
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={auto.comparing}
                        onClick={() => void compareWithManual(auto)}
                      >
                        {auto.comparing ? <Loader2 className="w-3 h-3 animate-spin" /> : "再比較"}
                      </Button>
                    </div>
                    {auto.comparison === null && (
                      <p className="text-xs text-muted-foreground">
                        この日の手作業の割当てはまだありません。いつもの手順（NotebookLM → 貼り付け → 割り当て）で割り当てた後に「再比較」を押してください。
                      </p>
                    )}
                    {auto.comparison && (
                      <>
                        <p className={`text-sm ${auto.comparison.diffs.length === 0 ? "text-green-700 dark:text-green-400" : "text-amber-700 dark:text-amber-400"}`}>
                          {auto.comparison.diffs.length === 0
                            ? `✅ 完全一致 ${formatCountWithRoles(auto.comparison.matchedVisits, auto.comparison.matchedByRole)}`
                            : `差分 ${auto.comparison.diffs.length} 件（一致 ${formatCountWithRoles(auto.comparison.matchedVisits, auto.comparison.matchedByRole)} ／ 自動 ${auto.comparison.autoVisits}件 ／ 手作業 ${auto.comparison.manualVisits}件）`}
                        </p>
                        {auto.comparison.diffs.length > 0 && (
                          <ul className="text-xs space-y-0.5 list-disc pl-4 max-h-48 overflow-y-auto">
                            {auto.comparison.diffs.map((d, i) => <li key={i}>{d.message}</li>)}
                          </ul>
                        )}
                      </>
                    )}
                  </div>
                </div>
              )}

              {auto.phase === "error" && (
                <div className="text-sm rounded-md p-3 bg-red-50 dark:bg-red-900/20 text-red-800 dark:text-red-300">
                  エラーで止まりました：{auto.error}
                </div>
              )}

              {auto.phase === "stopped" && auto.problems && (
                <div className="rounded-md p-3 bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 space-y-1">
                  <p className="text-sm font-semibold text-red-800 dark:text-red-300">
                    チェックで {auto.problems.length} 件の問題が見つかったため、確定していません
                  </p>
                  <ul className="text-xs text-red-800 dark:text-red-300 space-y-0.5 list-disc pl-4 max-h-64 overflow-y-auto">
                    {auto.problems.map((p, i) => (
                      <li key={i}>{p.message}</li>
                    ))}
                  </ul>
                  <p className="text-xs text-muted-foreground pt-1">
                    ZESTやダッシュボードの登録を直してからCSVを取り直して再実行するか、下のプレビューを確認して手動で割り当ててください。
                  </p>
                </div>
              )}

              {(auto.phase === "done" || auto.phase === "trial" || auto.phase === "stopped") && (
                <CorrectionList corrections={auto.corrections} />
              )}

              {(auto.answer1 || auto.answer2) && (
                <details className="text-xs">
                  <summary className="cursor-pointer text-muted-foreground">
                    Geminiの回答を見る（{auto.model}／{auto.prompt1Title}・{auto.prompt2Title}）
                  </summary>
                  <div className="grid gap-2 md:grid-cols-2 mt-2">
                    {auto.answer1 && (
                      <div>
                        <div className="font-medium mb-1">①の回答</div>
                        <pre className="whitespace-pre-wrap bg-muted rounded p-2 max-h-80 overflow-y-auto">{auto.answer1}</pre>
                      </div>
                    )}
                    {auto.answer2 && (
                      <div>
                        <div className="font-medium mb-1">②の回答（割り当てに使用。次回訪問はCSVの値を優先）</div>
                        <pre className="whitespace-pre-wrap bg-muted rounded p-2 max-h-80 overflow-y-auto">{auto.answer2}</pre>
                      </div>
                    )}
                  </div>
                </details>
              )}
            </div>
          )}

          {runLog.length > 0 && (
            <details className="text-xs border-t pt-3" open>
              <summary className="cursor-pointer text-muted-foreground">
                自動割当ての実行記録（直近{runLog.length}回・サーバーに保存）
              </summary>
              <div className="overflow-x-auto mt-2">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="text-muted-foreground text-left">
                      <th className="py-1 pr-2 font-medium">対象日</th>
                      <th className="py-1 pr-2 font-medium">結果</th>
                      <th className="py-1 pr-2 font-medium">実行日時</th>
                      <th className="py-1 font-medium">実行者</th>
                    </tr>
                  </thead>
                  <tbody>
                    {runLog.slice(0, 14).map((e) => {
                      const hasDetails = (e.details?.length ?? 0) > 0;
                      const isOpen = openRunLog === e.ranAt;
                      return (
                      <Fragment key={e.ranAt}>
                      <tr
                        className={`border-t border-border align-top ${hasDetails ? "cursor-pointer hover:bg-muted/50" : ""}`}
                        onClick={hasDetails ? () => setOpenRunLog(isOpen ? null : e.ranAt) : undefined}
                        title={hasDetails ? "押すと止めた理由・補正の詳細を開きます" : undefined}
                      >
                        <td className="py-1 pr-2 whitespace-nowrap">{e.date}</td>
                        <td
                          className={`py-1 pr-2 ${
                            e.outcome === "confirmed"
                              ? "text-green-700 dark:text-green-400"
                              : e.outcome === "trial"
                                ? "text-muted-foreground"
                                : "text-red-600 dark:text-red-400"
                          }`}
                        >
                          {e.outcome === "confirmed" ? "✅ " : e.outcome === "trial" ? "" : "⛔ "}
                          {describeRunOutcome(e)}
                          {hasDetails && (
                            <span className="ml-1 text-muted-foreground underline">{isOpen ? "詳細を閉じる" : "詳細"}</span>
                          )}
                        </td>
                        <td className="py-1 pr-2 whitespace-nowrap text-muted-foreground">
                          {new Date(e.ranAt).toLocaleString("ja-JP", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })}
                        </td>
                        <td className="py-1 whitespace-nowrap text-muted-foreground">{e.ranBy ?? ""}</td>
                      </tr>
                      {hasDetails && isOpen && (
                        <tr className="bg-muted/30">
                          <td colSpan={4} className="p-2">
                            <RunLogDetails details={e.details ?? []} omitted={e.detailsOmitted} />
                          </td>
                        </tr>
                      )}
                      </Fragment>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </details>
          )}

          {trialHistory.length > 0 && (
            <details className="text-xs border-t pt-3">
              <summary className="cursor-pointer text-muted-foreground">
                試行モードの見比べ記録（{trialHistory.length}日分・この端末に保存）
              </summary>
              <div className="overflow-x-auto mt-2">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="text-muted-foreground text-left">
                      <th className="py-1 pr-2 font-medium">対象日</th>
                      <th className="py-1 pr-2 font-medium">チェック</th>
                      <th className="py-1 pr-2 font-medium">手作業との比較</th>
                      <th className="py-1 font-medium">比較した日時</th>
                    </tr>
                  </thead>
                  <tbody>
                    {trialHistory.map((h) => (
                      <tr key={h.date} className="border-t border-border">
                        <td className="py-1 pr-2 whitespace-nowrap">{h.date}</td>
                        <td className={`py-1 pr-2 whitespace-nowrap ${h.problems > 0 ? "text-red-600 dark:text-red-400" : "text-green-700 dark:text-green-400"}`}>
                          {h.problems > 0 ? `問題${h.problems}件` : "問題なし"}
                        </td>
                        <td className={`py-1 pr-2 whitespace-nowrap ${h.diffs > 0 ? "text-amber-700 dark:text-amber-400" : "text-green-700 dark:text-green-400"}`}>
                          {(() => {
                            const matched = h.matchedByRole ? formatCountWithRoles(h.matchedVisits, h.matchedByRole) : `${h.matchedVisits}件`;
                            return h.diffs === 0 ? `完全一致 ${matched}` : `差分${h.diffs}件（一致${matched}/手作業${h.manualVisits}）`;
                          })()}
                        </td>
                        <td className="py-1 whitespace-nowrap text-muted-foreground">
                          {new Date(h.comparedAt).toLocaleString("ja-JP", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </details>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Calendar className="w-5 h-5" />
            訪問予定一括割り当て
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="text-sm text-muted-foreground space-y-1">
            <p>📋 全職員分の訪問予定を一括入力 → 解析 → 各職員のアカウントに保存します</p>
            <p>💡 【職員名】形式はすぐプレビューできます（AI待ちしません）</p>
            <p className="text-amber-600 dark:text-amber-400">⚠️ 既存の割り当ては<strong>上書き</strong>されます</p>
          </div>

          <div>
            <label className="text-xs font-medium text-foreground mb-1 block">対象日付</label>
            <input
              type="date"
              value={date}
              onChange={(e) => {
                dateTouchedRef.current = true;
                setDate(e.target.value);
              }}
              className="text-sm border rounded-md px-3 py-2 bg-background"
            />
          </div>

          <div>
            <label className="text-xs font-medium text-foreground mb-1 block">
              訪問予定テキスト
            </label>
            <Textarea
              value={text}
              onChange={(e) => setText(e.target.value)}
              placeholder={`例:
【森本智保】
1. 田中花子 次回5/8 14:00
2. 佐藤太郎 次回5/10 9:30

【西原ゆかり】
1. 鈴木一郎 次回5/8 10:00
2. 高橋誠一`}
              rows={10}
              className="text-sm font-mono"
              disabled={isParsing}
            />
          </div>

          <div className="flex gap-2 justify-end">
            <Button
              onClick={handleParse}
              disabled={isParsing || !text.trim()}
              className="bg-purple-600 hover:bg-purple-700 text-white"
            >
              {isParsing ? (
                <><Loader2 className="w-4 h-4 mr-1 animate-spin" />解析中...</>
              ) : (
                <><Sparkles className="w-4 h-4 mr-1" />AI解析してプレビュー</>
              )}
            </Button>
          </div>
        </CardContent>
      </Card>

      {/* プレビュー */}
      {previewData && (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center justify-between">
              <span>プレビュー</span>
              <button
                onClick={() => setPreviewData(null)}
                className="p-1 hover:bg-muted rounded"
              >
                <X className="w-4 h-4" />
              </button>
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            {/* 統計 */}
            <div className="flex flex-wrap gap-2 text-xs">
              <span className="px-2 py-1 rounded bg-blue-100 dark:bg-blue-900/30 text-blue-800 dark:text-blue-300">
                職員 {previewData.stats.totalUsers}名
              </span>
              <span className="px-2 py-1 rounded bg-green-100 dark:bg-green-900/30 text-green-800 dark:text-green-300">
                訪問予定 {previewData.stats.totalVisits}件
              </span>
              {previewData.stats.unmatchedUsers > 0 && (
                <span className="px-2 py-1 rounded bg-red-100 dark:bg-red-900/30 text-red-800 dark:text-red-300">
                  職員未マッチ {previewData.stats.unmatchedUsers}名
                </span>
              )}
              {previewData.stats.unmatchedPatients > 0 && (
                <span className="px-2 py-1 rounded bg-amber-100 dark:bg-amber-900/30 text-amber-800 dark:text-amber-300">
                  利用者未マッチ {previewData.stats.unmatchedPatients}名
                </span>
              )}
            </div>

            {/* 職員ごとのプレビュー */}
            <div className="space-y-3">
              {previewData.assignments.map((a, i) => (
                <div
                  key={i}
                  className={`border rounded-lg p-3 ${
                    a.matched ? "border-border" : "border-red-300 dark:border-red-700 bg-red-50/50 dark:bg-red-900/10"
                  }`}
                >
                  <div className="flex items-center gap-2 mb-2">
                    {a.matched ? (
                      <CheckCircle2 className="w-4 h-4 text-green-600" />
                    ) : (
                      <AlertCircle className="w-4 h-4 text-red-600" />
                    )}
                    <span className="font-semibold">{a.userName}</span>
                    {!a.matched && (
                      <span className="text-xs px-2 py-0.5 rounded bg-red-100 dark:bg-red-900/40 text-red-800 dark:text-red-300">
                        職員不明（保存スキップ）
                      </span>
                    )}
                    <span className="text-xs text-muted-foreground ml-auto">
                      {a.visits.length}件
                    </span>
                  </div>
                  <div className="space-y-1 pl-6">
                    {a.visits.map((v, j) => (
                      <div
                        key={j}
                        className={`flex items-center gap-2 text-sm ${
                          !v.matched ? "text-amber-700 dark:text-amber-400" : ""
                        }`}
                      >
                        <span className="text-xs text-muted-foreground w-5">{j + 1}.</span>
                        <span className="font-medium">{v.patientName}</span>
                        {v.team && (
                          <span className="text-[10px] px-1.5 py-0.5 rounded bg-muted">
                            {v.team}
                          </span>
                        )}
                        {!v.matched && (
                          <span className="text-[10px] px-1.5 py-0.5 rounded bg-amber-100 dark:bg-amber-900/40 text-amber-800 dark:text-amber-300">
                            未マッチ
                          </span>
                        )}
                        {v.nextVisitDate && (
                          <span className="text-xs text-muted-foreground ml-auto">
                            次回: {v.nextVisitDate}
                            {v.nextVisitTime === "unspecified" ? "（時間未定）" : v.nextVisitTime ? ` ${v.nextVisitTime}` : ""}
                          </span>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </div>

            {/* 確定ボタン */}
            <div className="flex gap-2 justify-end pt-2 border-t">
              <Button
                variant="outline"
                onClick={() => setPreviewData(null)}
                disabled={assignMutation.isPending}
              >
                キャンセル
              </Button>
              <Button
                onClick={handleAssign}
                disabled={assignMutation.isPending}
                className="bg-primary"
              >
                {assignMutation.isPending ? (
                  <><Loader2 className="w-4 h-4 mr-1 animate-spin" />割り当て中...</>
                ) : (
                  <>{previewData.assignments.filter(a => a.userId !== null).length}名に割り当てる</>
                )}
              </Button>
            </div>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
