import "dotenv/config";
import express from "express";
import { createServer } from "http";
import net from "net";
import { createExpressMiddleware } from "@trpc/server/adapters/express";
import { registerLocalAuthRoutes } from "./localAuth";
import { registerGoogleAuthRoutes } from "./googleAuth";
import { appRouter } from "../routers";
import { createContext } from "./context";
import { serveStatic, setupVite } from "./vite";
import { deleteAllTodayScreenshots, moveTomorrowToToday, rotateScheduleDays, getTodayDueTasks, getPatients, getAllUsers, getCommentsByDate, deleteCommentsByDate, cleanupExpiredDeletedTasks, getAlcoholCheckSpreadsheet, getUncheckedOutStaffForReminder, isJstWeekdayNotHoliday, hasDailyVisitAssignmentsForDate, getVisitDayStore } from "../db";
import { getNextVisitDay, isVisitDay } from "../../shared/visitDays";
import { getTodayJstKey } from "../../shared/patientTaskFilter";
import { notifyOwner } from "./notification";
import multer from "multer";
import { ENV } from "./env";

function isPortAvailable(port: number): Promise<boolean> {
  return new Promise(resolve => {
    const server = net.createServer();
    server.listen(port, () => {
      server.close(() => resolve(true));
    });
    server.on("error", () => resolve(false));
  });
}

async function findAvailablePort(startPort: number = 3000): Promise<number> {
  for (let port = startPort; port < startPort + 20; port++) {
    if (await isPortAvailable(port)) {
      return port;
    }
  }
  throw new Error(`No available port found starting from ${startPort}`);
}

async function startServer() {
  const app = express();
  const server = createServer(app);
  // Configure body parser with larger size limit for file uploads
  app.use(express.json({ limit: "50mb" }));
  app.use(express.urlencoded({ limit: "50mb", extended: true }));
　// CDN/プロキシのキャッシュを無効化（API レスポンスのみ）
app.use("/api", (_req, res, next) => {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, private");
  res.setHeader("Pragma", "no-cache");
  next();
});
  // ヘルスチェックエンドポイント（Railway等のデプロイ監視用）
  // 認証不要、DBアクセスなしで即座にレスポンスを返す
  app.get("/api/health", (_req, res) => {
    res.status(200).json({
      status: "ok",
      timestamp: new Date().toISOString(),
      uptime: process.uptime(),
    });
  });

  // 訪問割当て自動取込：Apps Script から ZEST CSV を受け取る（合言葉 VISIT_ASSIGN_INBOX_KEY 必須）
  // 受け取って保存するだけで、割当ては実行しない（毎日19:40の自動取込が使う）。CSVの中身はログに出さない
  app.post("/api/visit-assign/zest-csv-inbox", async (req, res) => {
    const { handleZestCsvInbox } = await import("../visitAssignInbox");
    const { saveVisitAssignCsvInbox } = await import("../db");
    const r = await handleZestCsvInbox(
      { key: req.get("x-inbox-key"), body: req.body },
      { expectedKey: process.env.VISIT_ASSIGN_INBOX_KEY, save: (input) => saveVisitAssignCsvInbox(input) },
    );
    res.status(r.status).json(r.body);
  });

  // ローカル認証エンドポイント（/api/auth/login, /api/auth/logout, /api/auth/setup）
  registerLocalAuthRoutes(app);
  // Google OAuth認証エンドポイント（/api/auth/google, /api/auth/google/callback）
  registerGoogleAuthRoutes(app);

  // 音声文字起こしエンドポイント /api/transcribe
  // Gemini Audio API で医療用語特化の文字起こしを実行
  // context パラメータで画面ごとの医療用語プロンプトを最適化
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 16 * 1024 * 1024 } });

  // 固有名詞キャッシュ（5分間有効）
  let _namesCache: { staffNames: string[]; patientNames: string[]; expiresAt: number } | null = null;

  async function getDynamicNames(): Promise<{ staffNames: string[]; patientNames: string[] }> {
    const now = Date.now();
    if (_namesCache && now < _namesCache.expiresAt) {
      return { staffNames: _namesCache.staffNames, patientNames: _namesCache.patientNames };
    }
    try {
      const [allUsers, allPatients] = await Promise.all([
        getAllUsers(),
        getPatients(),
      ]);
      const staffNames = allUsers
        .map((u: { id: number; name: string | null; team: string | null }) => u.name)
        .filter((n): n is string => !!n && n.trim().length > 0);
      const patientNames = allPatients
        .map((p: { name: string }) => p.name)
        .filter((n): n is string => !!n && n.trim().length > 0);
      _namesCache = { staffNames, patientNames, expiresAt: now + 5 * 60 * 1000 };
      return { staffNames, patientNames };
    } catch (e) {
      console.warn("[transcribe] Failed to fetch dynamic names:", e);
      return { staffNames: [], patientNames: [] };
    }
  }

  /**
   * コンテキスト別の医療用語プロンプトを返す
   * context: 'clinical_notes' | 'task' | 'schedule_change' | 'message' | 'general'
   */
  function getMedicalPrompt(context: string, staffNames: string[] = [], patientNames: string[] = []): string {
    const BASE_TERMS = `
訪問看護・精神科・認知症ケアの専門用語を正確に認識してください。

【精神科・精神疾患関連】
統合失調症、双極性障害（躁うつ病）、うつ病、不安障害、パニック障害、強迫性障害（OCD）、
PTSD（心的外傷後ストレス障害）、解離性障害、パーソナリティ障害、発達障害（ASD・ADHD）、
知的障害、てんかん、アルコール依存症、薬物依存症、摂食障害、睡眠障害、
幻覚（幻聴・幻視）、妄想（被害妄想・誇大妄想）、陽性症状、陰性症状、
陽転、陰転、急性増悪、寛解、再燃、再発、自傷行為、希死念慮、希死念慮消退、
デポ剤、クロザピン、リスペリドン、オランザピン、アリピプラゾール、クエチアピン、
ハロペリドール、フルフェナジン、レボメプロマジン、ペロスピロン、
SSRI、SNRI、三環系抗うつ薬、MAO阻害薬、気分安定薬、抗不安薬、睡眠薬、
リチウム、バルプロ酸、カルバマゼピン、ラモトリギン、
ベンゾジアゼピン系、非ベンゾジアゼピン系、

【認知症関連】
アルツハイマー型認知症、レビー小体型認知症、血管性認知症、前頭側頭型認知症、
BPSD（行動・心理症状）、周辺症状、中核症状、見当識障害、記憶障害、
失語、失行、失認、実行機能障害、徘徊、興奮、攻撃性、不眠、昼夜逆転、
幻視、妄想（物盗られ妄想）、うつ状態、アパシー、食行動異常、
ドネペジル（アリセプト）、ガランタミン（レミニール）、リバスチグミン（イクセロン・リバスタッチ）、
メマンチン（メマリー）、
MMSE、HDS-R、CDR、NPI、DBD、

【訪問看護・在宅ケア関連】
訪問看護、訪問看護指示書、訪問看護計画書、訪問看護報告書、
精神科訪問看護、精神科認定看護師、
ケアマネジャー（ケアマネ）、相談支援専門員、精神保健福祉士（PSW）、作業療法士（OT）、
主治医、処方箋、服薬管理、服薬確認、服薬指導、
ADL（日常生活動作）、IADL（手段的日常生活動作）、
セルフケア、生活リズム、社会復帰、就労支援、
グループホーム、障害者支援施設、デイケア、デイサービス、
地域包括支援センター、自立支援協議会、
障害福祉サービス、障害支援区分、受給者証、
精神障害者保健福祉手帳、障害年金、
入院（任意入院・医療保護入院・措置入院）、退院支援、地域移行、
にも包括（精神障害にも対応した地域包括ケアシステム）、

【バイタルサイン・身体所見】
血圧、脈拍、体温、SpO2（酸素飽和度）、呼吸数、
高血圧、低血圧、頻脈、徐脈、不整脈、
浮腫（むくみ）、チアノーゼ、黄疸、

【看護記録・医療文書関連】
SOAP、アセスメント、看護計画、看護診断、看護介入、評価、
経過記録、申し送り、サマリー、退院サマリー、
次回訪問日時、伝達先、伝達方法、

【施設・組織名・地域名】
ひなた、こころの訪問看護ステーションひなた、光陽、株式会社光陽、あかり、生活介護事業所あかり、
ハートランドしぎ、医療法人ハートランドしぎ、
大和郡山市、天理市、奈良県、安堵町、斑鳩町、川西町、三郷町、王寺町、上牧町、広陵町、
郡山北部、郡山南部、
ZEST、iBow、
大和郡山病院、奈良県立医科大学附属病院、天理市立病院、南奈良総合医療センター、
奈良県西和医療センター、吉田病院、三笠病院、やまと精神医療センター、
大和郡山市保健センター、天理市保健センター、
地域活動支援センター、就労継続支援、就労移行支援、放課後等デイサービス、
ショートステイ、短期入所、グループホーム、障害者支援施設、共同生活援助、

【訪問看護算定・制度関連】
精神科訪問看護基本療養費、精神科複数回訪問加算、精神科緊急訪問看護加算、
長時間精神科訪問看護加算、精神科訪問看護指示書、特別訪問看護指示書、
医療保険、介護保険、障害福祉サービス、自立支援医療（精神通院）、
訪問看護ステーション、管理者、統括所長、

【よく使う略語・口語表現】
ケアマネ、ケアマネジャー、ヘルパー、OT（作業療法士）、PT（理学療法士）、ST（言語聴覚士）、
PSW（精神保健福祉士）、SW（ソーシャルワーカー）、Dr（ドクター・医師）、
Ns（ナース・看護師）、CW（ケースワーカー）、
バイタル、BP（血圧）、HR（心拍数）、RR（呼吸数）、BT（体温）、
Sp（SpO2・酸素飽和度）、GCS、JCS、
ADL、IADL、QOL、
`;

    const contextPrompts: Record<string, string> = {
      clinical_notes: `${BASE_TERMS}

【病状の経過記録に特化した追加指示】
以下の表現を正確に認識してください：
- 症状の変化：「改善」「悪化」「増悪」「軽快」「安定」「不安定」「波がある」「変わらない」
- 精神状態：「落ち着いている」「不穏」「興奮状態」「混乱」「錯乱」「意識清明」「緊張感がある」「フラット」
- 服薬状況：「服薬できている」「服薬拒否」「飲み忘れ」「自己中断」「過量服薬」「追加服薬」「剤形」「注射」
- 生活状況：「自室にこもっている」「外出できている」「食事摂取できている」「睡眠がとれている」「清潔できている」
- 家族状況：「家族の負担が大きい」「介護疲れ」「家族支援が必要」「家族の理解が得られている」
- 訪問時の様子：「笑顔が見られた」「アイコンタクトあり」「会話のキャッチボールができた」「話しかけに応じる」
- 身体状況：「浮腫（むくみ）」「血圧高め」「血圧低め」「顔色不良」「呼吸苦しい」「座位保持」「食欲低下」
- 全体的な印象：「活気がある」「元気そう」「表情が明るい」「小話ができた」「主動的に話してくれた」
`,
      task: `${BASE_TERMS}

【業務タスク記録に特化した追加指示】
以下の表現を正確に認識してください：
- 書類関連：「受給者証」「指示書」「計画書」「報告書」「同意書」「契約書」「診断書」
- 連絡関連：「主治医への報告」「ケアマネへの連絡」「家族への説明」「相談支援専門員への連絡」
- 期日表現：「今日中に」「明日まで」「今週中に」「来週月曜日」「今月末」「月初め」
- 担当者：スタッフ名・チーム名を正確に認識すること
`,
      schedule_change: `${BASE_TERMS}

【スケジュール変更連絡に特化した追加指示】
以下の表現を正確に認識してください：
- 変更種別：「訪問日時変更」「訪問キャンセル」「訪問追加」「会議追加」「会議変更」
- 理由：「体調不良」「入院」「外出」「通院」「受診」「デイサービス」「施設入所」「訪問拒否」「急用」
- 日時表現：「明日の午前10時」「来週月曜の14時」「今日の午後3時半」を正確に認識
- チーム名：「身体チーム」「天理チーム」「郡山北部チーム」「郡山南部チーム」
`,
      message: `${BASE_TERMS}

【チーム申し送りメッセージに特化した追加指示】
以下の表現を正確に認識してください：
- 緊急度：「至急」「緊急」「要確認」「重要」「要注意」
- 申し送り表現：「本日の申し送り」「引き継ぎ事項」「確認事項」「共有事項」
- 対応状況：「対応済み」「対応中」「未対応」「要フォロー」
`,
      handoff_memo: `${BASE_TERMS}

【訪問後の申し送り内容に特化した追加指示】
スタッフが訪問後に、次の担当者やチームへ共有する内容を話しています。以下を特に正確に認識してください：
- 申し送り表現：「申し送り」「引き継ぎ」「共有」「確認してほしい」「次回確認」「要フォロー」「要注意」「継続確認」
- 利用者の状態：「表情」「発語」「睡眠」「食事」「服薬」「拒薬」「飲み忘れ」「頓服」「不穏」「落ち着いている」「不安」「幻聴」「妄想」「希死念慮」
- 家族・関係機関：「家族」「母」「父」「娘」「息子」「ケアマネ」「相談支援専門員」「主治医」「ヘルパー」「グループホーム」
- 訪問看護の確認事項：「バイタル」「BP」「SpO2」「体温」「浮腫」「疼痛」「転倒」「清潔」「入浴」「排泄」「水分摂取」
- 書類・制度：「受給者証」「自立支援」「保険証」「同意書」「計画書」「報告書」「指示書」
- 日時・頻度：「次回」「明日」「来週」「午前」「午後」「何時」「何日」「週1回」「週2回」

文字起こし方針：
1. 音声の内容を忠実に文字起こしする。ここでは要約や整文はしない。
2. 訂正表現（「違う」「じゃなくて」「やっぱり」「ちゃう」など）も聞こえた通りに残す。
3. 利用者名・スタッフ名・施設名は登録名候補を参考にし、最も近い固有名詞を正確に表記する。
4. 医療・看護・福祉用語を一般語に崩さない。
5. 数値、日時、回数、単位を落とさない。
`,
    };

    // 動的固有名詞セクションを追加
    const dynamicSection = (() => {
      const parts: string[] = [];
      if (staffNames.length > 0) {
        parts.push(`【登録スタッフ名（正確に認識すること）】\n${staffNames.join('、')}`);
      }
      if (patientNames.length > 0) {
        parts.push(`【登録利用者名（正確に認識すること）】\n${patientNames.join('、')}`);
      }
      return parts.length > 0 ? `\n\n${parts.join('\n\n')}` : '';
    })();

    const basePrompt = contextPrompts[context] || `${BASE_TERMS}\n訪問看護ステーションの業務音声を正確に文字起こしてください。`;
    return basePrompt + dynamicSection;
  }

  /**
   * Gemini Audio API を使って音声を文字起こしする
   * 医療専門用語に強い最高品質の音声認識
   */
  async function transcribeWithGemini(
    audioBuffer: Buffer,
    mimeType: string,
    context: string,
    staffNames: string[] = [],
    patientNames: string[] = [],
    feedbackCorrections: Array<{ wrongValue: string | null; correctValue: string | null }> = []
  ): Promise<string> {
    const geminiApiKey = ENV.geminiApiKey;
    if (!geminiApiKey) throw new Error("Gemini API key not configured");

    const { GoogleGenAI } = await import("@google/genai");
    const ai = new GoogleGenAI({ apiKey: geminiApiKey });

    // 音声データをBase64エンコード
    const audioBase64 = audioBuffer.toString("base64");

    // MIMEタイプの正規化（Geminiがサポートする形式に変換）
    const supportedMimeTypes: Record<string, string> = {
      "audio/webm": "audio/webm",
      "audio/webm;codecs=opus": "audio/webm",
      "audio/mp4": "audio/mp4",
      "audio/m4a": "audio/mp4",
      "audio/mpeg": "audio/mpeg",
      "audio/mp3": "audio/mpeg",
      "audio/wav": "audio/wav",
      "audio/ogg": "audio/ogg",
    };
    const normalizedMime = supportedMimeTypes[mimeType] || supportedMimeTypes[mimeType.split(";")[0]] || "audio/webm";

    const medicalPrompt = getMedicalPrompt(context, staffNames, patientNames);

    // 過去の誤変換フィードバックをプロンプトに反映
    const feedbackSection = feedbackCorrections.length > 0
      ? `\n\n【過去の誤認識・補正履歴（必ず正しい認識を優先すること）】\n${feedbackCorrections
        .filter(f => f.wrongValue && f.correctValue)
        .map(f => `「${f.wrongValue}」 → 正しくは「${f.correctValue}」`)
        .join('\n')}`
      : '';

    const systemInstruction = `あなたは訪問看護ステーション「こころの訪問看護ステーションひなた」専属の音声認識専門AIです。
精神科・認知症・在宅医療の専門用語、奈良県大和郡山市・天理市の地域固有の施設名・人名に精通しており、スタッフの発話を最高精度で文字起こします。

【絶対に守るべき指示】
1. 音声の内容をそのまま忠実に文字起こしすること（要約・解釈・補足・修正は一切不要）
2. 医療専門用語・薬剤名・施設名・固有名詞は正確に認識すること
3. 言い間違いや訂正表現（「じゃなくて」「ちゃう」「あかん」「違う」「訂正」など）もそのまま起こすこと
4. 数字・日付・時刻は正確に認識すること（「じゅうはちにち」→「18日」など漢数字・読み上げも正確に変換）
5. 人名（利用者名・スタッフ名）は聴こえた通りに起こすこと
6. チーム名（身体・天理・郡山北部・郡山南部）を正確に認識すること
7. 文字起こし結果のみを返すこと（説明文・注釈・補足は絶対に不要）
8. 無音・雑音のみの場合は空文字を返すこと

${medicalPrompt}${feedbackSection}`;

    const result = await ai.models.generateContent({
      model: "gemini-2.5-pro",
      contents: [
        {
          role: "user",
          parts: [
            {
              inlineData: {
                mimeType: normalizedMime,
                data: audioBase64,
              },
            },
            {
              text: "この音声を文字起こしてください。音声の内容をそのまま忠実に書き起こし、文字起こし結果のみを返してください。",
            },
          ],
        },
      ],
      config: {
        systemInstruction,
        temperature: 0,
      },
    });

    const text = result.text?.trim() ?? "";
    if (!text) throw new Error("Gemini returned empty transcription");
    return text;
  }

  app.post("/api/transcribe", upload.single("audio"), async (req, res) => {
    try {
      if (!req.file) {
        res.status(400).json({ error: "音声ファイルがありません" });
        return;
      }
      const context = (req.body?.context as string) || "general";
      const mimeType = req.file.mimetype || "audio/webm";
      const audioBuffer = req.file.buffer;

      // DBから登録済みスタッフ名・利用者名を取得（5分キャッシュ）
      const { staffNames, patientNames } = await getDynamicNames();
      console.log(`[transcribe] Dynamic names: ${staffNames.length} staff, ${patientNames.length} patients`);

      // 過去の誤変換フィードバックをDBから取得（プロンプト強化用）
      let feedbackCorrections: Array<{ wrongValue: string | null; correctValue: string | null }> = [];
      try {
        const { getRecentVoiceFeedbacks } = await import("../db");
        feedbackCorrections = await getRecentVoiceFeedbacks(context, 20);
        if (feedbackCorrections.length > 0) {
          console.log(`[transcribe] Loaded ${feedbackCorrections.length} feedback corrections for context=${context}`);
        }
      } catch (fbErr) {
        console.warn("[transcribe] Failed to load feedback corrections:", fbErr);
      }

      // Gemini Audio API で音声文字起こし（医療用語対応）
      if (!ENV.geminiApiKey) {
        res.status(500).json({ error: "音声認識サービス（Gemini）が設定されていません" });
        return;
      }
      try {
        const text = await transcribeWithGemini(Buffer.from(audioBuffer), mimeType, context, staffNames, patientNames, feedbackCorrections);
        console.log(`[transcribe] Gemini success (context=${context}), length=${text.length}`);
        res.json({ text, engine: "gemini" });
        return;
      } catch (geminiErr) {
        console.error("[transcribe] Gemini failed:", geminiErr instanceof Error ? geminiErr.message : geminiErr);
        res.status(500).json({ error: `文字起こし失敗: ${geminiErr instanceof Error ? geminiErr.message : "不明なエラー"}` });
        return;
      }
    } catch (e) {
      console.error("[transcribe] error:", e);
      res.status(500).json({ error: "内部エラー" });
    }
  });

  // 音声認識誤変換フィードバックエンドポイント /api/voice-feedback
  // 誤変換を記録し、次回の認識精度向上に活用する
  app.post("/api/voice-feedback", async (req, res) => {
    try {
      const { wrongText, correctedText, context } = req.body as {
        wrongText: string;
        correctedText: string;
        context?: string;
      };
      if (!wrongText || !correctedText) {
        res.status(400).json({ error: "wrongText と correctedText は必須です" });
        return;
      }
      // フィードバックをDBに保存（次回の認識精度向上に活用）
      console.log(`[voice-feedback] context=${context || "general"} | wrong: "${wrongText}" → corrected: "${correctedText}"`);
      try {
        const { saveVoiceFeedback } = await import("../db");
        await saveVoiceFeedback({
          wrongText,
          correctedText,
          context: context || "general",
        });
      } catch (dbErr) {
        console.warn("[voice-feedback] DB save failed:", dbErr);
      }
      res.json({ ok: true });
    } catch (e) {
      console.error("[voice-feedback] error:", e);
      res.status(500).json({ error: "内部エラー" });
    }
  });

  // スクリーンショット画像取得エンドポイント（Base64データをDBから取得して返す）
  app.get("/api/screenshot/:id", async (req, res) => {
    try {
      const { getScreenshotById } = await import("../db");
      const id = parseInt(req.params.id);
      if (isNaN(id)) {
        res.status(400).json({ error: "Invalid ID" });
        return;
      }
      const screenshot = await getScreenshotById(id);
      if (!screenshot) {
        res.status(404).json({ error: "Not found" });
        return;
      }
      // imageDataがある場合はBase64から画像を返す
      if (screenshot.imageData) {
        const base64Data = screenshot.imageData.replace(/^data:image\/\w+;base64,/, "");
        const mimeMatch = screenshot.imageData.match(/^data:(image\/\w+);base64,/);
        const mimeType = mimeMatch ? mimeMatch[1] : "image/png";
        const buffer = Buffer.from(base64Data, "base64");
        res.set("Content-Type", mimeType);
        res.set("Cache-Control", "public, max-age=3600");
        res.send(buffer);
      } else if (screenshot.imageUrl) {
        // S3 URLの場合はリダイレクト
        res.redirect(screenshot.imageUrl);
      } else {
        res.status(404).json({ error: "No image data" });
      }
    } catch (e) {
      console.error("[screenshot] error:", e);
      res.status(500).json({ error: "Internal error" });
    }
  });

  // Excelインポートエンドポイント
  const excelUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });

  // 利用者インポート /api/import/patients
  app.post("/api/import/patients", excelUpload.single("file"), async (req, res) => {
    try {
      if (!req.file) { res.status(400).json({ error: "ファイルがありません" }); return; }
      const XLSX = await import("xlsx");
      const wb = XLSX.read(req.file.buffer, { type: "buffer" });
      // 最初のシートを使用
      const sheetName = wb.SheetNames[0];
      const ws = wb.Sheets[sheetName];
      // テンプレート構造: 1行目タイトル・2行目説明・3行目ヘッダー・4〜7行目記入例・8行目以降データ
      // range:2 → 3行目をヘッダーとして読み込み（記入例行4〜7行目もデータとして読まれる）
      const rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(ws, { range: 2, defval: "" });
      const VALID_TEAMS = ["身体", "天理", "郡山北部", "郡山南部"];
      const TEAM_EXAMPLE = "例：身体・天理・郡山北部・郡山南部";
      const patients: Array<{ name: string; team: string; nameKana?: string; active?: number; patientCode?: string }> = [];
      const errors: string[] = [];
      let skipped = 0;
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        // ヘッダー行キーを柔軟に取得（★付きも対応）
        const name = String(row["★ 氏名"] ?? row["氏名"] ?? "").trim();
        const team = String(row["★ チーム"] ?? row["チーム"] ?? "").trim();
        const nameKana = String(row["ふりがな"] ?? "").trim();
        const patientCode = String(row["利用者ID"] ?? row["ID"] ?? "").trim();
        const activeRaw = row["有効フラグ（1=有効 / 0=無効）"] ?? row["有効フラグ"] ?? 1;
        const active = Number(activeRaw) === 0 ? 0 : 1;
        if (!name) { skipped++; continue; } // 空行スキップ
        // 記入例行をスキップ（i=0〜3 は 4〜7行目 = 記入例）
        if (i < 4) { skipped++; continue; }
        // 実際のExcel行番号（range:2で読むとi=0が4行目、i=4が8行目）
        const excelRowNum = i + 4;
        if (!VALID_TEAMS.includes(team)) {
          errors.push(`${excelRowNum}行目：チーム名が正しくありません（${TEAM_EXAMPLE}）`);
          continue;
        }
        patients.push({ name, team, nameKana: nameKana || undefined, active, patientCode: patientCode || undefined });
      }
      if (patients.length === 0 && errors.length > 0) {
        res.status(400).json({ error: "インポートできる行がありませんでした", errors, skipped }); return;
      }
      // DB登録（同名氏名は上書き更新）
      const { batchCreatePatients } = await import("../db");
      const result = await batchCreatePatients(patients);
      res.json({ success: true, created: result.created, updated: result.updated, count: result.created + result.updated, skipped, errors });
    } catch (e) {
      console.error("[import/patients] error:", e);
      res.status(500).json({ error: "インポート処理中にエラーが発生しました" });
    }
  });

  // 職員インポート /api/import/staff
  app.post("/api/import/staff", excelUpload.single("file"), async (req, res) => {
    try {
      if (!req.file) { res.status(400).json({ error: "ファイルがありません" }); return; }
      const XLSX = await import("xlsx");
      const wb = XLSX.read(req.file.buffer, { type: "buffer" });
      const sheetName = wb.SheetNames[0];
      const ws = wb.Sheets[sheetName];
      const rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(ws, { range: 2, defval: "" });
      const VALID_TEAMS = ["身体", "天理", "郡山北部", "郡山南部", "事務員", "全チーム"];
      const staffList: Array<{ name: string; nameKana?: string; email: string; password: string; team: string; role: "admin" | "user"; numberPlate?: string }> = [];
      const errors: string[] = [];
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        const name = String(row["★ 氏名"] ?? row["氏名"] ?? "").trim();
        const nameKana = String(row["よみがな"] ?? "").trim() || undefined;
        const email = String(row["★ メールアドレス"] ?? row["メールアドレス"] ?? "").trim().toLowerCase();
        const password = String(row["★ 初期パスワード"] ?? row["初期パスワード"] ?? "Pass1234").trim();
        const team = String(row["★ チーム"] ?? row["チーム"] ?? "").trim();
        const roleRaw = String(row["管理者・スタッフ（admin / user）"] ?? row["権限（admin / user）"] ?? row["権限"] ?? "user").trim().toLowerCase();
        const role: "admin" | "user" = roleRaw === "admin" ? "admin" : "user";
        const numberPlate = String(row["ナンバープレート"] ?? "").trim() || undefined;
        if (!name) continue;
        if (!email || !email.includes("@")) { errors.push(`${i + 4}行目: メールアドレスが無効です`); continue; }
        if (!VALID_TEAMS.includes(team)) { errors.push(`${i + 4}行目: チーム「${team}」は無効です（身体/天理/郡山北部/郡山南部/事務員/全チーム）`); continue; }
        staffList.push({ name, nameKana, email, password, team, role, numberPlate });
      }
      if (staffList.length === 0 && errors.length > 0) {
        res.status(400).json({ error: "インポートできる行がありませんでした", errors }); return;
      }
      // DB登録
      const { batchCreateStaff } = await import("../db");
      const { count, skipped } = await batchCreateStaff(staffList);
      res.json({ success: true, count, skipped, errors });
    } catch (e) {
      console.error("[import/staff] error:", e);
      res.status(500).json({ error: "インポート処理中にエラーが発生しました" });
    }
  });

  // 利用者テンプレートダウンロード /api/template/patients
  app.get("/api/template/patients", async (_req, res) => {
    try {
      const XLSX = await import("xlsx");
      const wb = XLSX.utils.book_new();
      // ヘッダー説明行
      const headerInfo = [
        ["「利用者一括登録テンプレート」"],
        ["★マークの列は必須です。8行目以降にデータを入力してください（4〜7行目は記入例です）。"],
        ["利用者ID", "★ 氏名", "ふりがな", "★ チーム", "有効フラグ（1=有効 / 0=無効）"],
        ["P001", "山田 太郎", "やまだ たろう", "身体", "1"],
        ["P002", "鈴木 花子", "すずき はなこ", "天理", "1"],
        ["", "田中 一郎", "", "郡山北部", "1"],
        ["", "佐藤 二郎", "", "郡山南部", "1"],
      ];
      const ws = XLSX.utils.aoa_to_sheet(headerInfo);
      // 列幅設定
      ws["!cols"] = [{ wch: 12 }, { wch: 20 }, { wch: 20 }, { wch: 14 }, { wch: 30 }];
      XLSX.utils.book_append_sheet(wb, ws, "利用者");
      const buf = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
      res.setHeader("Content-Disposition", 'attachment; filename*=UTF-8\'\'%E5%88%A9%E7%94%A8%E8%80%85%E3%83%86%E3%83%B3%E3%83%97%E3%83%AC%E3%83%BC%E3%83%88.xlsx');
      res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
      res.send(buf);
    } catch (e) {
      console.error("[template/patients] error:", e);
      res.status(500).json({ error: "テンプレート生成に失敗しました" });
    }
  });

  // 職員テンプレートダウンロード /api/template/staff
  app.get("/api/template/staff", async (_req, res) => {
    try {
      const XLSX = await import("xlsx");
      const wb = XLSX.utils.book_new();
      const headerInfo = [
        ["【職員一括登録テンプレート】"],
        ["★マークの列は必須です。3行目以降にデータを入力してください。メール重複はスキップされます。"],
        ["★ 氏名", "よみがな", "管理者・スタッフ（admin / user）", "★ チーム", "★ メールアドレス", "ナンバープレート"],
        ["山田 太郎", "やまだ たろう", "user", "身体", "yamada@example.com", "大和 12-34 あ 5678"],
        ["鈴木 花子", "すずき はなこ", "user", "天理", "suzuki@example.com", ""],
        ["田中 一郎", "たなか いちろう", "user", "郡山北部", "tanaka@example.com", ""],
        ["佐藤 二郎", "さとう じろう", "admin", "郡山南部", "sato@example.com", ""],
      ];
      const ws = XLSX.utils.aoa_to_sheet(headerInfo);
      ws["!cols"] = [{ wch: 20 }, { wch: 20 }, { wch: 24 }, { wch: 14 }, { wch: 30 }, { wch: 22 }];
      XLSX.utils.book_append_sheet(wb, ws, "職員一覧（インポート用）");
      const buf = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
      res.setHeader("Content-Disposition", 'attachment; filename*=UTF-8\'\'%E8%81%B7%E5%93%A1%E3%83%86%E3%83%B3%E3%83%97%E3%83%AC%E3%83%BC%E3%83%88.xlsx');
      res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
      res.send(buf);
    } catch (e) {
      console.error("[template/staff] error:", e);
      res.status(500).json({ error: "テンプレート生成に失敗しました" });
    }
  });

  // 利用者エクスポート /api/export/patients
  // 現在登録されている全利用者（有効・退所済含む）をExcelとしてダウンロード
  // ダウンロードしたファイルはそのままインポートテンプレートとして使用可能
  app.get("/api/export/patients", async (req, res) => {
    try {
      // 認証チェック（localAuth / Google OAuth 両方ともlocalAuthのJWTを発行するため1系統で十分）
      const { parse: parseCookieHeader } = await import("cookie");
      const { COOKIE_NAME } = await import("../../shared/const");
      const cookieHeader = req.headers.cookie;
      const cookies = cookieHeader ? parseCookieHeader(cookieHeader) : {};
      const sessionToken = cookies[COOKIE_NAME];
      const { verifySessionToken } = await import("./localAuth");
      const session = await verifySessionToken(sessionToken);
      if (!session) { res.status(401).json({ error: "認証が必要です" }); return; }

      const { getDb } = await import("../db");
      const { patients } = await import("../../drizzle/schema");
      const { asc } = await import("drizzle-orm");

      const db = await getDb();
      if (!db) {
        res.status(500).json({ error: "データベースに接続できません" });
        return;
      }

      const allPatients = await db
        .select()
        .from(patients)
        .orderBy(asc(patients.team), asc(patients.name));

      const XLSX = await import("xlsx");
      const wb = XLSX.utils.book_new();

      // ヘッダー行（インポートテンプレートと同じ形式）
      const headerRows = [
        ["「利用者エクスポートデータ」 ※このファイルに行を追加してそのままインポートできます"],
        ["★マークの列は必須です。4行目以降がデータです。有効フラグ：1=有効 / 0=退所済"],
        ["利用者ID", "★ 氏名", "ふりがな", "★ チーム", "有効フラグ（1=有効 / 0=無効）"],
      ];

      // データ行
      const dataRows = allPatients.map((p) => [
        p.patientCode ?? "",
        p.name,
        p.nameKana ?? "",
        p.team,
        p.active,
      ]);

      const ws = XLSX.utils.aoa_to_sheet([...headerRows, ...dataRows]);

      // 列幅設定
      ws["!cols"] = [
        { wch: 12 },  // 利用者ID
        { wch: 20 },  // 氏名
        { wch: 20 },  // ふりがな
        { wch: 14 },  // チーム
        { wch: 30 },  // 有効フラグ
      ];

      // ヘッダー行のスタイル（太字・背景色）
      // 3行目（ヘッダー行）のセルに背景色を設定
      const headerCols = ["A", "B", "C", "D", "E"];
      for (const col of headerCols) {
        const cellRef = `${col}3`;
        if (ws[cellRef]) {
          ws[cellRef].s = {
            font: { bold: true },
            fill: { fgColor: { rgb: "D6E4F0" } },
          };
        }
      }

      XLSX.utils.book_append_sheet(wb, ws, "利用者");

      const buf = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
      const now = new Date();
      const dateStr = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}${String(now.getDate()).padStart(2, "0")}`;
      const filename = encodeURIComponent(`ひなた_利用者一覧_${dateStr}.xlsx`);
      res.setHeader("Content-Disposition", `attachment; filename*=UTF-8''${filename}`);
      res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
      res.send(buf);
    } catch (e) {
      console.error("[export/patients] error:", e);
      res.status(500).json({ error: "エクスポート処理中にエラーが発生しました" });
    }
  });

  // ========== SSE（Server-Sent Events）リアルタイム同期 ==========
  // 認証済みユーザーが /api/events に接続すると、他職員の更新通知をリアルタイムで受け取れる
  const { addSseClient, removeSseClient } = await import("./sse");

  app.get("/api/events", (req, res) => {
    // SSEヘッダーを設定
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no"); // Nginx バッファリング無効化
    res.flushHeaders();

    // クライアントを登録
    addSseClient(res);

    // 接続確立を通知
    res.write(`event: connected\ndata: ${JSON.stringify({ ts: Date.now() })}\n\n`);

    // 30秒ごとにハートビートを送信（接続維持＋クライアントの切断検知用）
    // 正式なイベント形式で送信することで、クライアント側で接続状態を確認できる
    const heartbeat = setInterval(() => {
      try {
        res.write(`event: heartbeat\ndata: ${JSON.stringify({ ts: Date.now() })}\n\n`);
      } catch {
        clearInterval(heartbeat);
      }
    }, 30_000);

    // クライアント切断時のクリーンアップ
    req.on("close", () => {
      clearInterval(heartbeat);
      removeSseClient(res);
    });
  });

  // tRPC API
  app.use(
    "/api/trpc",
    createExpressMiddleware({
      router: appRouter,
      createContext,
    })
  );
  // development mode uses Vite, production mode uses static files
  if (process.env.NODE_ENV === "development") {
    await setupVite(app, server);
  } else {
    serveStatic(app);
  }

  const preferredPort = parseInt(process.env.PORT || "3000");
  const port = await findAvailablePort(preferredPort);

  if (port !== preferredPort) {
    console.log(`Port ${preferredPort} is busy, using port ${port} instead`);
  }

  server.listen(port, () => {
    console.log(`Server running on http://localhost:${port}/`);
  });
}

startServer().catch(console.error);

// ========== 申し送りコメントをスプレッドシートに転記する ==========
// 指定日付の申し送りコメントを「申し送り・コメント履歴」タブに転記する
async function exportCommentsToSheet(dateStr: string): Promise<void> {
  const VISIT_RECORD_SHEET_ID = "1WOZQ5rI0Fu57nWaiGwComPS_DdEwPgNR6zeOmyrqKpo"; // ひなた_次回訪問日時（同じスプレッドシートに新タブを追加）
  const COMMENT_SHEET_NAME = "申し送り・コメント履歴";

  const email = process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL;
  const privateKey = process.env.GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY;
  if (!email || !privateKey) {
    console.warn("[CommentExport] サービスアカウント設定がありません。スキップします。");
    return;
  }

  const { GoogleAuth } = await import("google-auth-library");
  const auth = new GoogleAuth({
    credentials: { client_email: email, private_key: privateKey.replace(/\\n/g, "\n") },
    scopes: ["https://www.googleapis.com/auth/spreadsheets"],
  });
  const client = await auth.getClient();
  const tokenObj = await client.getAccessToken();
  const token = tokenObj.token;
  if (!token) {
    throw new Error("[CommentExport] 認証トークン取得失敗");
  }

  // 今日のコメントを取得
  const comments = await getCommentsByDate(dateStr);
  if (comments.length === 0) {
    console.log(`[CommentExport] ${dateStr} のコメントは0件。スキップします。`);
    await deleteCommentsByDate(dateStr);
    return;
  }

  // 「申し送り・コメント履歴」シートが存在するか確認
  const metaRes = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${VISIT_RECORD_SHEET_ID}?fields=sheets.properties`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!metaRes.ok) throw new Error(`[CommentExport] シートメタ取得失敗: ${await metaRes.text()}`);
  const meta = await metaRes.json() as { sheets: { properties: { sheetId: number; title: string } }[] };
  const existingSheet = meta.sheets.find(s => s.properties.title === COMMENT_SHEET_NAME);

  let commentSheetId: number;

  if (!existingSheet) {
    // 新タブを作成
    const addSheetRes = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${VISIT_RECORD_SHEET_ID}:batchUpdate`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        requests: [{
          addSheet: {
            properties: {
              title: COMMENT_SHEET_NAME,
              gridProperties: { rowCount: 1000, columnCount: 6 },
            },
          },
        }],
      }),
    });
    if (!addSheetRes.ok) throw new Error(`[CommentExport] シート作成失敗: ${await addSheetRes.text()}`);
    const addSheetData = await addSheetRes.json() as { replies: { addSheet: { properties: { sheetId: number } } }[] };
    commentSheetId = addSheetData.replies[0].addSheet.properties.sheetId;

    // ヘッダー行を追加
    const headerRes = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${VISIT_RECORD_SHEET_ID}/values/${encodeURIComponent(COMMENT_SHEET_NAME + "!A1")}?valueInputOption=USER_ENTERED`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        range: `${COMMENT_SHEET_NAME}!A1`,
        majorDimension: "ROWS",
        values: [["日付", "チーム", "投稿者", "コメント内容", "投稿日時", "リアクション"]],
      }),
    });
    if (!headerRes.ok) console.warn(`[CommentExport] ヘッダー追加失敗: ${await headerRes.text()}`);

    // ヘッダー行の書式設定（太字・背景色）
    await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${VISIT_RECORD_SHEET_ID}:batchUpdate`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        requests: [
          {
            repeatCell: {
              range: { sheetId: commentSheetId, startRowIndex: 0, endRowIndex: 1, startColumnIndex: 0, endColumnIndex: 6 },
              cell: {
                userEnteredFormat: {
                  backgroundColor: { red: 0.18, green: 0.38, blue: 0.54 },
                  textFormat: { bold: true, foregroundColor: { red: 1, green: 1, blue: 1 }, fontSize: 10 },
                  horizontalAlignment: "CENTER",
                  verticalAlignment: "MIDDLE",
                },
              },
              fields: "userEnteredFormat(backgroundColor,textFormat,horizontalAlignment,verticalAlignment)",
            },
          },
          { updateDimensionProperties: { range: { sheetId: commentSheetId, dimension: "ROWS", startIndex: 0, endIndex: 1 }, properties: { pixelSize: 36 }, fields: "pixelSize" } },
          { updateDimensionProperties: { range: { sheetId: commentSheetId, dimension: "COLUMNS", startIndex: 0, endIndex: 1 }, properties: { pixelSize: 120 }, fields: "pixelSize" } }, // 日付
          { updateDimensionProperties: { range: { sheetId: commentSheetId, dimension: "COLUMNS", startIndex: 1, endIndex: 2 }, properties: { pixelSize: 100 }, fields: "pixelSize" } }, // チーム
          { updateDimensionProperties: { range: { sheetId: commentSheetId, dimension: "COLUMNS", startIndex: 2, endIndex: 3 }, properties: { pixelSize: 100 }, fields: "pixelSize" } }, // 投稿者
          { updateDimensionProperties: { range: { sheetId: commentSheetId, dimension: "COLUMNS", startIndex: 3, endIndex: 4 }, properties: { pixelSize: 400 }, fields: "pixelSize" } }, // コメント
          { updateDimensionProperties: { range: { sheetId: commentSheetId, dimension: "COLUMNS", startIndex: 4, endIndex: 5 }, properties: { pixelSize: 150 }, fields: "pixelSize" } }, // 投稿日時
          { updateDimensionProperties: { range: { sheetId: commentSheetId, dimension: "COLUMNS", startIndex: 5, endIndex: 6 }, properties: { pixelSize: 200 }, fields: "pixelSize" } }, // リアクション
          { updateSheetProperties: { properties: { sheetId: commentSheetId, gridProperties: { frozenRowCount: 1 } }, fields: "gridProperties.frozenRowCount" } },
        ],
      }),
    });
  } else {
    commentSheetId = existingSheet.properties.sheetId;
  }

  // コメントデータを行に変換
  const rows = comments.map(c => {
    const jstDate = new Date(c.createdAt.getTime() + 9 * 60 * 60 * 1000);
    const timeStr = jstDate.toISOString().slice(0, 16).replace("T", " ");
    return [
      dateStr,         // 日付（YYYY-MM-DD）
      c.team,          // チーム名
      c.userName,      // 投稿者
      c.content,       // コメント内容
      timeStr,         // 投稿日時
      "",              // リアクション（後で追記可能）
    ];
  });

  // データをシートに追記
  const appendRes = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${VISIT_RECORD_SHEET_ID}/values/${encodeURIComponent(COMMENT_SHEET_NAME + "!A:F")}:append?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ range: `${COMMENT_SHEET_NAME}!A:F`, majorDimension: "ROWS", values: rows }),
  });
  if (!appendRes.ok) throw new Error(`[CommentExport] データ追記失敗: ${await appendRes.text()}`);

  // 転記完了後にDBから削除
  await deleteCommentsByDate(dateStr);
  console.log(`[CommentExport] ${comments.length}件のコメントを転記しました: ${dateStr}`);
}

// ========== 毎日23:59に訪問スケジュールスクショをローテーション ==========
// 「今日」のスクショを削除し、「明日」のスクショを「今日」に移動する
function scheduleDailyRotation() {
  const checkInterval = 60 * 1000; // 1分ごとにチェック
  let lastRotatedDate = "";

  setInterval(async () => {
    const now = new Date();
    const jstNow = new Date(now.getTime() + 9 * 60 * 60 * 1000); // UTC+9（JST）
    const h = jstNow.getUTCHours();
    const m = jstNow.getUTCMinutes();
    const dateStr = jstNow.toISOString().slice(0, 10);

    // 23:59〜23:59（1分間）に実行（同じ日に1回だけ）
    if (h === 23 && m === 59 && lastRotatedDate !== dateStr) {
      lastRotatedDate = dateStr;
      try {
        console.log(`[ScheduleRotation] ${dateStr} 23:59 - 今日のスクショを削除し、明日を今日に移動します`);
        // 1. 今日のコメントをスプレッドシートに転記してから削除
        try {
          await exportCommentsToSheet(dateStr);
          console.log(`[ScheduleRotation] 申し送りコメント転記完了: ${dateStr}`);
        } catch (commentErr) {
          console.error(`[ScheduleRotation] 申し送りコメント転記エラー:`, commentErr);
          // 転記失敗でもローテーションは続行
        }
        // 2. スクショのローテーション（今日→削除、明日→今日・2日後→明日・3日後→2日後・4日後→3日後）
        const rotateResult = await rotateScheduleDays();
        console.log(`[ScheduleRotation] 完了 - 削除:${rotateResult.deleted}件, シフト:${rotateResult.shifted}件`);
      } catch (e) {
        console.error(`[ScheduleRotation] エラー:`, e);
      }
    }
  }, checkInterval);

  console.log("[ScheduleRotation] 毎日23:59のスクショローテーションスケジューラーを開始しました");
}

scheduleDailyRotation();

// ========== 毎朝5:00（JST）にタスク期日リマインダーを通知 ==========
function scheduleTaskReminder() {
  const checkInterval = 60 * 1000; // 1分ごとにチェック
  let lastReminderDate = "";

  setInterval(async () => {
    const now = new Date();
    const jstNow = new Date(now.getTime() + 9 * 60 * 60 * 1000); // UTC+9（JST）
    const h = jstNow.getUTCHours();
    const m = jstNow.getUTCMinutes();
    const dateStr = jstNow.toISOString().slice(0, 10);

    // 毎朝5:00（JST）に1回だけ実行
    if (h === 5 && m === 0 && lastReminderDate !== dateStr) {
      lastReminderDate = dateStr;
      try {
        console.log(`[TaskReminder] ${dateStr} 05:00 - 今日が期日のタスクを確認します`);
        const todayTasks = await getTodayDueTasks();

        if (todayTasks.length === 0) {
          console.log(`[TaskReminder] 今日が期日のタスクはありません`);
          return;
        }

        // 通知内容を組み立てる
        const taskLines = todayTasks.map((t, i) => {
          const timeStr = t.dueDate
            ? ` (${new Date(t.dueDate).toLocaleTimeString("ja-JP", { hour: "2-digit", minute: "2-digit", timeZone: "Asia/Tokyo" })})`
            : "";
          const assignStr = t.assignType === "all"
            ? "全員"
            : t.assignType === "team"
            ? `${t.assignTeam}チーム`
            : t.assignUserName ?? "個人";
          return `${i + 1}. ${t.text}${timeStr} [${assignStr}] (作成: ${t.createdByName})`;
        }).join("\n");

        const title = `📋 本日期日のタスク ${todayTasks.length}件`;
        const content = `${dateStr} に期日を迎えるタスクがあります。\n\n${taskLines}\n\nダッシュボードで確認してください。`;

        const success = await notifyOwner({ title, content });
        if (success) {
          console.log(`[TaskReminder] ${todayTasks.length}件のタスクリマインダーを送信しました`);
        } else {
          console.warn(`[TaskReminder] 通知の送信に失敗しました`);
        }
      } catch (e) {
        console.error(`[TaskReminder] エラー:`, e);
      }
    }
  }, checkInterval);

  console.log("[TaskReminder] 毎朝5:00のタスクリマインダースケジューラーを開始しました");
}

scheduleTaskReminder();

// ========== 毎日0:00（JST）に次回訪問日時から1週間経過した行をスプレッドシートから削除 ==========
function scheduleSheetCleanup() {
  const checkInterval = 60 * 1000; // 1分ごとにチェック
  let lastCleanedDate = "";

  setInterval(async () => {
    const now = new Date();
    const jstNow = new Date(now.getTime() + 9 * 60 * 60 * 1000); // UTC+9（JST）
    const h = jstNow.getUTCHours();
    const m = jstNow.getUTCMinutes();
    const dateStr = jstNow.toISOString().slice(0, 10);

    // 毎日0:00（JST）に1回だけ実行
    if (h === 0 && m === 0 && lastCleanedDate !== dateStr) {
      lastCleanedDate = dateStr;
      try {
        console.log(`[SheetCleanup] ${dateStr} 00:00 - 次回訪問日時から1週間経過した行を削除します`);
        await deleteExpiredSheetRows();
        console.log(`[SheetCleanup] 完了`);
      } catch (e) {
        console.error(`[SheetCleanup] エラー:`, e);
      }
    }
  }, checkInterval);

  console.log("[SheetCleanup] 毎日0:00のスプレッドシート自動削除スケジューラーを開始しました");
}

async function deleteExpiredSheetRows() {
  const { VISIT_RECORD_SHEET_ID } = await import("../visitRecordSheetExport");
  const CLEANUP_SHEET_NAMES = ["身体", "天理", "郡山北部", "郡山南部", "その他", "シート1"];

  const { getSetting } = await import("../db");
  const retentionDaysStr = await getSetting("sheet_cleanup_days", "7");
  const retentionDays = parseInt(retentionDaysStr, 10) || 7;
  console.log(`[SheetCleanup] 保持期間: ${retentionDays}日`);

  const email = process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL;
  const privateKey = process.env.GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY;
  if (!email || !privateKey) {
    console.warn("[SheetCleanup] サービスアカウント設定がありません。スキップします。");
    return;
  }

  const { GoogleAuth } = await import("google-auth-library");
  const auth = new GoogleAuth({
    credentials: { client_email: email, private_key: privateKey.replace(/\\n/g, "\n") },
    scopes: ["https://www.googleapis.com/auth/spreadsheets"],
  });
  const client = await auth.getClient();
  const tokenObj = await client.getAccessToken();
  const token = tokenObj.token;
  if (!token) {
    console.warn("[SheetCleanup] 認証トークン取得失敗。スキップします。");
    return;
  }

  const metaRes = await fetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${VISIT_RECORD_SHEET_ID}?fields=sheets.properties`,
    { headers: { Authorization: `Bearer ${token}` } },
  );
  if (!metaRes.ok) {
    console.error("[SheetCleanup] シートID取得失敗");
    return;
  }
  const meta = await metaRes.json() as {
    sheets?: Array<{ properties?: { sheetId?: number; title?: string } }>;
  };
  const sheetIdByTitle = new Map<string, number>();
  for (const s of meta.sheets ?? []) {
    const title = s.properties?.title;
    const sheetId = s.properties?.sheetId;
    if (title && sheetId !== undefined) sheetIdByTitle.set(title, sheetId);
  }

  const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000);
  let totalDeleted = 0;

  for (const sheetName of CLEANUP_SHEET_NAMES) {
    const sheetId = sheetIdByTitle.get(sheetName);
    if (sheetId === undefined) {
      console.log(`[SheetCleanup] タブ「${sheetName}」なし。スキップ。`);
      continue;
    }

    const getUrl = `https://sheets.googleapis.com/v4/spreadsheets/${VISIT_RECORD_SHEET_ID}/values/${encodeURIComponent(sheetName + "!A:I")}`;
    const getRes = await fetch(getUrl, { headers: { Authorization: `Bearer ${token}` } });
    if (!getRes.ok) {
      console.error(`[SheetCleanup] 「${sheetName}」データ取得失敗: ${await getRes.text()}`);
      continue;
    }

    const data = await getRes.json() as { values?: string[][] };
    const rows: string[][] = data.values ?? [];
    if (rows.length <= 1) {
      console.log(`[SheetCleanup] 「${sheetName}」データ行なし。`);
      continue;
    }

    const deleteRowIndexes: number[] = [];
    for (let i = 1; i < rows.length; i++) {
      const nextVisitStr = rows[i][4];
      if (!nextVisitStr) continue;

      const cleaned = String(nextVisitStr).replace(/（時間未定）/g, "").trim();
      const m = cleaned.match(/(\d{4})[/-](\d{1,2})[/-](\d{1,2})(?:\s+(\d{1,2}):(\d{2}))?/);
      if (!m) continue;
      const iso = `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}T${(m[4] ?? "00").padStart(2, "0")}:${m[5] ?? "00"}:00+09:00`;
      const nextVisitDate = new Date(iso);
      if (isNaN(nextVisitDate.getTime())) continue;

      if (nextVisitDate < cutoff) {
        deleteRowIndexes.push(i);
      }
    }

    if (deleteRowIndexes.length === 0) {
      console.log(`[SheetCleanup] 「${sheetName}」削除対象なし。`);
      continue;
    }

    console.log(`[SheetCleanup] 「${sheetName}」${deleteRowIndexes.length}行を削除`);

    const sortedDesc = [...deleteRowIndexes].sort((a, b) => b - a);
    const deleteRequests = sortedDesc.map((rowIndex) => ({
      deleteDimension: {
        range: {
          sheetId,
          dimension: "ROWS" as const,
          startIndex: rowIndex,
          endIndex: rowIndex + 1,
        },
      },
    }));

    const batchRes = await fetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${VISIT_RECORD_SHEET_ID}:batchUpdate`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ requests: deleteRequests }),
      },
    );

    if (!batchRes.ok) {
      console.error(`[SheetCleanup] 「${sheetName}」削除失敗: ${await batchRes.text()}`);
      continue;
    }

    totalDeleted += deleteRowIndexes.length;
    console.log(`[SheetCleanup] 「${sheetName}」${deleteRowIndexes.length}行の削除完了`);
  }

  console.log(`[SheetCleanup] 合計 ${totalDeleted} 行を削除しました`);
}

scheduleSheetCleanup();

function parseScheduleChangeSheetDate(str: string | undefined): Date | null {
  if (!str) return null;
  const cleaned = String(str).replace(/（時間未定）/g, "").trim();
  const m = cleaned.match(/(\d{4})[/-](\d{1,2})[/-](\d{1,2})(?:\s+(\d{1,2}):(\d{2}))?/);
  if (!m) return null;
  const iso = `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}T${(m[4] ?? "00").padStart(2, "0")}:${m[5] ?? "00"}:00+09:00`;
  const d = new Date(iso);
  return isNaN(d.getTime()) ? null : d;
}

/** F列・G列のうち遅い（未来側）日付を削除判定の基準とする。F・Gが空のときはL列から受診日・予定日を抽出 */
function extractDateFromScheduleNote(note: string | undefined): Date | null {
  if (!note) return null;
  const labeled = note.match(/(?:受診日|診察日|訪問診療日|予定日)\s*[:：]\s*(\d{4}[/-]\d{1,2}[/-]\d{1,2}(?:\s+\d{1,2}:\d{2})?)/);
  const dateStr = labeled?.[1] ?? note.match(/(\d{4}[/-]\d{1,2}[/-]\d{1,2}(?:\s+\d{1,2}:\d{2})?)/)?.[1];
  if (!dateStr) return null;
  return parseScheduleChangeSheetDate(dateStr);
}

function getScheduleChangeRowBasisDate(row: string[]): Date | null {
  const fromDate = parseScheduleChangeSheetDate(row[5]); // F: 変更前日時
  const toDate = parseScheduleChangeSheetDate(row[6]);   // G: 変更後日時
  if (fromDate || toDate) {
    if (fromDate && toDate) {
      return fromDate.getTime() >= toDate.getTime() ? fromDate : toDate;
    }
    return fromDate ?? toDate;
  }
  // F・Gが空のときはL列（変更理由・備考）の受診日・予定日を基準にする
  return extractDateFromScheduleNote(row[11]);
}

async function deleteExpiredScheduleChangeSheetRows(retentionDays: number) {
  const SCHEDULE_CHANGE_SHEET_ID = "1ki462aQRaNTj5FrI_1MJ1OyATFGqODz6HCtmuriIDEU";
  const CLEANUP_SHEET_NAMES = ["身体", "天理", "郡山北部", "郡山南部", "スケジュール変更連絡"];

  const email = process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL;
  const privateKey = process.env.GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY;
  if (!email || !privateKey) {
    console.warn("[ScheduleChangeSheetCleanup] サービスアカウント設定がありません。スキップします。");
    return;
  }

  const { GoogleAuth } = await import("google-auth-library");
  const auth = new GoogleAuth({
    credentials: { client_email: email, private_key: privateKey.replace(/\\n/g, "\n") },
    scopes: ["https://www.googleapis.com/auth/spreadsheets"],
  });
  const client = await auth.getClient();
  const tokenObj = await client.getAccessToken();
  const token = tokenObj.token;
  if (!token) {
    console.warn("[ScheduleChangeSheetCleanup] 認証トークン取得失敗。スキップします。");
    return;
  }

  const metaRes = await fetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${SCHEDULE_CHANGE_SHEET_ID}?fields=sheets.properties`,
    { headers: { Authorization: `Bearer ${token}` } },
  );
  if (!metaRes.ok) {
    console.error("[ScheduleChangeSheetCleanup] シートID取得失敗");
    return;
  }
  const meta = await metaRes.json() as {
    sheets?: Array<{ properties?: { sheetId?: number; title?: string } }>;
  };
  const sheetIdByTitle = new Map<string, number>();
  for (const s of meta.sheets ?? []) {
    const title = s.properties?.title;
    const sheetId = s.properties?.sheetId;
    if (title && sheetId !== undefined) sheetIdByTitle.set(title, sheetId);
  }

  const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000);
  let totalDeleted = 0;

  for (const sheetName of CLEANUP_SHEET_NAMES) {
    const sheetId = sheetIdByTitle.get(sheetName);
    if (sheetId === undefined) {
      console.log(`[ScheduleChangeSheetCleanup] タブ「${sheetName}」なし。スキップ。`);
      continue;
    }

    const getUrl = `https://sheets.googleapis.com/v4/spreadsheets/${SCHEDULE_CHANGE_SHEET_ID}/values/${encodeURIComponent(sheetName + "!A:P")}`;
    const getRes = await fetch(getUrl, { headers: { Authorization: `Bearer ${token}` } });
    if (!getRes.ok) {
      console.error(`[ScheduleChangeSheetCleanup] 「${sheetName}」データ取得失敗: ${await getRes.text()}`);
      continue;
    }

    const data = await getRes.json() as { values?: string[][] };
    const rows: string[][] = data.values ?? [];
    if (rows.length <= 1) {
      console.log(`[ScheduleChangeSheetCleanup] 「${sheetName}」データ行なし。`);
      continue;
    }

    const deleteRowIndexes: number[] = [];
    for (let i = 1; i < rows.length; i++) {
      const basisDate = getScheduleChangeRowBasisDate(rows[i]);
      if (!basisDate) continue;
      if (basisDate < cutoff) {
        deleteRowIndexes.push(i);
      }
    }

    if (deleteRowIndexes.length === 0) {
      console.log(`[ScheduleChangeSheetCleanup] 「${sheetName}」削除対象なし。`);
      continue;
    }

    console.log(`[ScheduleChangeSheetCleanup] 「${sheetName}」${deleteRowIndexes.length}行を削除`);

    const sortedDesc = [...deleteRowIndexes].sort((a, b) => b - a);
    const deleteRequests = sortedDesc.map((rowIndex) => ({
      deleteDimension: {
        range: {
          sheetId,
          dimension: "ROWS" as const,
          startIndex: rowIndex,
          endIndex: rowIndex + 1,
        },
      },
    }));

    const batchRes = await fetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${SCHEDULE_CHANGE_SHEET_ID}:batchUpdate`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ requests: deleteRequests }),
      },
    );

    if (!batchRes.ok) {
      console.error(`[ScheduleChangeSheetCleanup] 「${sheetName}」削除失敗: ${await batchRes.text()}`);
      continue;
    }

    totalDeleted += deleteRowIndexes.length;
    console.log(`[ScheduleChangeSheetCleanup] 「${sheetName}」${deleteRowIndexes.length}行の削除完了`);
  }

  console.log(`[ScheduleChangeSheetCleanup] 合計 ${totalDeleted} 行を削除しました`);
}

// ========== 毎日0:02（JST）に3日経過した申し送り内容をアーカイブタブへ移動 ==========
const HANDOFF_MEMO_SPREADSHEET_SETTING_KEY = "handoff_memo_spreadsheet_id";
const HANDOFF_MEMO_TEAMS = ["身体", "天理", "郡山北部", "郡山南部"] as const;
const HANDOFF_MEMO_HEADERS = ["転記日", "転記時刻", "チーム", "利用者名", "スタッフ名", "申し送り内容"];

function scheduleHandoffMemoArchiveCleanup() {
  const checkInterval = 60 * 1000; // 1分ごとにチェック
  let lastArchivedDate = "";

  setInterval(async () => {
    const now = new Date();
    const jstNow = new Date(now.getTime() + 9 * 60 * 60 * 1000);
    const h = jstNow.getUTCHours();
    const m = jstNow.getUTCMinutes();
    const dateStr = jstNow.toISOString().slice(0, 10);

    if (h === 0 && m === 2 && lastArchivedDate !== dateStr) {
      lastArchivedDate = dateStr;
      try {
        console.log(`[HandoffMemoArchive] ${dateStr} 00:02 - 3日経過した申し送り内容をアーカイブします`);
        await archiveExpiredHandoffMemos(jstNow);
        console.log("[HandoffMemoArchive] 完了");
      } catch (e) {
        console.error("[HandoffMemoArchive] エラー:", e);
      }
    }
  }, checkInterval);

  console.log("[HandoffMemoArchive] 毎日0:02の申し送りアーカイブスケジューラーを開始しました");
}

function parseHandoffMemoDateKey(value: string | undefined): number | null {
  if (!value) return null;
  const match = value.trim().match(/^(\d{4})[/-](\d{1,2})[/-](\d{1,2})$/);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (!year || !month || !day) return null;
  return year * 10000 + month * 100 + day;
}

function formatHandoffMemoJstDateKey(date: Date): number {
  return date.getUTCFullYear() * 10000 + (date.getUTCMonth() + 1) * 100 + date.getUTCDate();
}

function buildHandoffMemoGroupedRows(dataRows: string[][]): string[][] {
  const grouped: string[][] = [HANDOFF_MEMO_HEADERS];
  let currentDate = "";

  for (const row of dataRows) {
    const date = row[0] ?? "";
    if (date !== currentDate) {
      if (grouped.length > 1) grouped.push(["", "", "", "", "", ""]);
      grouped.push([date, "", "", "", "", ""]);
      currentDate = date;
    }
    grouped.push([
      row[0] ?? "",
      row[1] ?? "",
      row[2] ?? "",
      row[3] ?? "",
      row[4] ?? "",
      row[5] ?? "",
    ]);
  }

  return grouped;
}

async function getHandoffMemoAccessToken(): Promise<string | null> {
  const email = process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL;
  const privateKey = process.env.GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY;
  if (!email || !privateKey) {
    console.warn("[HandoffMemoArchive] サービスアカウント設定がありません。スキップします。");
    return null;
  }

  const { GoogleAuth } = await import("google-auth-library");
  const auth = new GoogleAuth({
    credentials: { client_email: email, private_key: privateKey.replace(/\\n/g, "\n") },
    scopes: ["https://www.googleapis.com/auth/spreadsheets"],
  });
  const client = await auth.getClient();
  const tokenObj = await client.getAccessToken();
  return tokenObj.token ?? null;
}

async function ensureHandoffMemoArchiveTab(spreadsheetId: string, archiveSheetName: string, token: string): Promise<void> {
  const metaRes = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}?fields=sheets.properties`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!metaRes.ok) {
    const text = await metaRes.text();
    throw new Error(`申し送りシート情報取得失敗: ${text}`);
  }

  const meta = await metaRes.json() as { sheets?: { properties?: { title?: string } }[] };
  const exists = (meta.sheets ?? []).some(sheet => sheet.properties?.title === archiveSheetName);
  if (!exists) {
    const addRes = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}:batchUpdate`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ requests: [{ addSheet: { properties: { title: archiveSheetName } } }] }),
    });
    if (!addRes.ok) {
      const text = await addRes.text();
      throw new Error(`申し送りアーカイブタブ作成失敗: ${text}`);
    }
  }

  const headerRes = await fetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${encodeURIComponent(`${archiveSheetName}!A1:F1`)}`,
    { headers: { Authorization: `Bearer ${token}` } }
  );
  const headerData = headerRes.ok ? await headerRes.json() as { values?: string[][] } : { values: [] };
  if (headerData.values?.[0]?.[0] !== HANDOFF_MEMO_HEADERS[0]) {
    const updateRes = await fetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${encodeURIComponent(`${archiveSheetName}!A1:F1`)}?valueInputOption=USER_ENTERED`,
      {
        method: "PUT",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ values: [HANDOFF_MEMO_HEADERS] }),
      }
    );
    if (!updateRes.ok) {
      const text = await updateRes.text();
      throw new Error(`申し送りアーカイブヘッダー更新失敗: ${text}`);
    }
  }
}

async function appendHandoffMemoArchiveRows(
  spreadsheetId: string,
  archiveSheetName: string,
  archiveRows: string[][],
  token: string,
): Promise<void> {
  if (archiveRows.length === 0) return;

  const existingRes = await fetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${encodeURIComponent(`${archiveSheetName}!A:F`)}`,
    { headers: { Authorization: `Bearer ${token}` } }
  );
  const existingData = existingRes.ok ? await existingRes.json() as { values?: string[][] } : { values: [] };
  const existingRows = existingData.values ?? [];
  const lastNonEmptyDate = [...existingRows].reverse().find(row => row.some(cell => String(cell ?? "").trim()))?.[0] ?? "";
  const rowsToAppend: string[][] = [];
  let currentDate = lastNonEmptyDate;

  for (const row of archiveRows) {
    const rowDate = row[0] ?? "";
    if (rowDate !== currentDate) {
      if (existingRows.length > 1 || rowsToAppend.length > 0) rowsToAppend.push(["", "", "", "", "", ""]);
      rowsToAppend.push([rowDate, "", "", "", "", ""]);
      currentDate = rowDate;
    }
    rowsToAppend.push(row);
  }

  const appendRes = await fetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${encodeURIComponent(`${archiveSheetName}!A:F`)}:append?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ values: rowsToAppend }),
    }
  );
  if (!appendRes.ok) {
    const text = await appendRes.text();
    throw new Error(`申し送りアーカイブ追記失敗: ${text}`);
  }
}

async function archiveExpiredHandoffMemos(jstNow: Date) {
  const { getSetting } = await import("../db");
  const spreadsheetId = await getSetting(HANDOFF_MEMO_SPREADSHEET_SETTING_KEY, "");
  if (!spreadsheetId) {
    console.log("[HandoffMemoArchive] 申し送り用スプレッドシート未作成のためスキップします");
    return;
  }

  const token = await getHandoffMemoAccessToken();
  if (!token) return;

  const cutoffDate = new Date(jstNow.getTime() - 3 * 24 * 60 * 60 * 1000);
  const cutoffKey = formatHandoffMemoJstDateKey(cutoffDate);

  for (const team of HANDOFF_MEMO_TEAMS) {
    const currentSheetName = team;
    const archiveSheetName = `${team}_アーカイブ`;
    await ensureHandoffMemoArchiveTab(spreadsheetId, archiveSheetName, token);

    const valuesRes = await fetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${encodeURIComponent(`${currentSheetName}!A:F`)}`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    if (!valuesRes.ok) {
      const text = await valuesRes.text();
      console.warn(`[HandoffMemoArchive] ${currentSheetName} の取得に失敗しました: ${text}`);
      continue;
    }

    const valuesData = await valuesRes.json() as { values?: string[][] };
    const rows = valuesData.values ?? [];
    if (rows.length <= 1) continue;

    const dataRows = rows.slice(1).filter(row => {
      const hasDate = !!String(row[0] ?? "").trim();
      const hasTime = !!String(row[1] ?? "").trim();
      return hasDate && hasTime;
    });
    const archiveRows: string[][] = [];
    const remainingRows: string[][] = [];

    for (const row of dataRows) {
      const dateKey = parseHandoffMemoDateKey(row[0]);
      if (dateKey !== null && dateKey <= cutoffKey) {
        archiveRows.push(row);
      } else {
        remainingRows.push(row);
      }
    }

    if (archiveRows.length === 0) continue;

    await appendHandoffMemoArchiveRows(spreadsheetId, archiveSheetName, archiveRows, token);

    const rebuiltRows = buildHandoffMemoGroupedRows(remainingRows);
    const clearRes = await fetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${encodeURIComponent(`${currentSheetName}!A:F`)}:clear`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      }
    );
    if (!clearRes.ok) {
      const text = await clearRes.text();
      throw new Error(`申し送り現行タブクリア失敗: ${currentSheetName}: ${text}`);
    }

    const updateRes = await fetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${encodeURIComponent(`${currentSheetName}!A1:F${rebuiltRows.length}`)}?valueInputOption=USER_ENTERED`,
      {
        method: "PUT",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ values: rebuiltRows }),
      }
    );
    if (!updateRes.ok) {
      const text = await updateRes.text();
      throw new Error(`申し送り現行タブ更新失敗: ${currentSheetName}: ${text}`);
    }

    console.log(`[HandoffMemoArchive] ${team}: ${archiveRows.length}件をアーカイブしました`);
  }
}

scheduleHandoffMemoArchiveCleanup();

// ========== 毎朝5:05（JST）にゴミ箱の30日超過タスクを自動完全削除 ==========
function scheduleTrashCleanup() {
  const checkInterval = 60 * 1000; // 1分ごとにチェック
  let lastCleanupDate = "";
  setInterval(async () => {
    const now = new Date();
    const jstNow = new Date(now.getTime() + 9 * 60 * 60 * 1000); // UTC+9（JST）
    const h = jstNow.getUTCHours();
    const m = jstNow.getUTCMinutes();
    const dateStr = jstNow.toISOString().slice(0, 10);
    // 毎朝5:05（JST）に1回だけ実行（タスクリマインダーの5分後）
    if (h === 5 && m === 5 && lastCleanupDate !== dateStr) {
      lastCleanupDate = dateStr;
      try {
        console.log(`[TrashCleanup] ${dateStr} 05:05 - ゴミ箱の30日超過タスクを削除します`);
        const deletedCount = await cleanupExpiredDeletedTasks();
        if (deletedCount > 0) {
          console.log(`[TrashCleanup] ${deletedCount}件の期限切れタスクを完全削除しました`);
          await notifyOwner({
            title: `🗑️ ゴミ箱自動クリーンアップ完了`,
            content: `${dateStr} に削除から30日以上経過したタスクを ${deletedCount}件 完全削除しました。`,
          });
        } else {
          console.log(`[TrashCleanup] 削除対象のタスクはありませんでした`);
        }
      } catch (e) {
        console.error(`[TrashCleanup] エラー:`, e);
      }
    }
  }, checkInterval);
  console.log("[TrashCleanup] 毎朝5:05のゴミ箱自動クリーンアップスケジューラーを開始しました");
}
scheduleTrashCleanup();

// ========== 25-31日（JST）に翌月分アルコールチェックスプレッドシートを自動作成・DB登録（堅牢版） ==========
// 旧仕様: 25日9:00ちょうどの1分間のみ → サーバー再起動で取りこぼしリスクあり
// 新仕様: 25-31日の毎時0分 + サーバー起動時にも実行 → 取りこぼし防止
function scheduleNextMonthAlcoholSheet() {
  const checkInterval = 60 * 1000; // 1分ごとにチェック
  let lastCreatedMonth = "";

  // 翌月分のアルコールチェックシートを作成する処理（cron + 起動時の両方から呼ぶ）
  async function tryCreateNextMonthAlcoholSheet() {
    const now = new Date();
    const jstNow = new Date(now.getTime() + 9 * 60 * 60 * 1000);
    const currentYear = jstNow.getUTCFullYear();
    const currentMonth = jstNow.getUTCMonth() + 1;
    const monthKey = `${currentYear}-${String(currentMonth).padStart(2, '0')}`;

    // 同じ月で一度処理済みならスキップ
    if (lastCreatedMonth === monthKey) return;

    // 翌月の年・月を計算
    const nextMonth = currentMonth === 12 ? 1 : currentMonth + 1;
    const nextYear = currentMonth === 12 ? currentYear + 1 : currentYear;
    const nextMonthLabel = `${nextYear}年${nextMonth}月`;

    try {
      // 既に登録済みの場合はスキップ
      const existing = await getAlcoholCheckSpreadsheet(nextYear, nextMonth);
      if (existing) {
        console.log(`[AlcoholSheetAuto] ${nextMonthLabel}は既に登録済みです（ID: ${existing.spreadsheetId}）。スキップします。`);
        lastCreatedMonth = monthKey; // その月の処理は完了とみなす
        return;
      }

      console.log(`[AlcoholSheetAuto] ${nextMonthLabel}のアルコールチェックスプレッドシートを自動作成します`);

      // 出退勤側（autoCreateTimesheetSpreadsheet）と同様に、フォルダ対応の共通関数へ委譲する。
      // これにより、前倒し作成でも共有フォルダ（ALCOHOL_FOLDER_ID）内への作成・共有設定・概要シート整備・DB登録が
      // まとめて正しく行われる。旧仕様の生fetch生成はサービスアカウントのマイドライブ直下に作成され共有もされなかったため廃止。
      const { autoCreateAlcoholCheckSpreadsheet } = await import("../routers");
      const newSpreadsheetId = await autoCreateAlcoholCheckSpreadsheet(nextYear, nextMonth);
      if (!newSpreadsheetId) {
        console.error(`[AlcoholSheetAuto] ${nextMonthLabel}分のスプレッドシート作成に失敗しました`);
        return;
      }

      console.log(`[AlcoholSheetAuto] ${nextMonthLabel}のスプレッドシートを作成・登録しました（ID: ${newSpreadsheetId}）`);
      lastCreatedMonth = monthKey; // 成功したらフラグセット

      // 管理者に通知
      await notifyOwner({
        title: `📋 ${nextMonthLabel}アルコールチェックシート自動作成完了`,
        content: `${nextMonthLabel}分のアルコールチェック記録スプレッドシートを自動作成しました。\nスプレッドシートID: ${newSpreadsheetId}\nhttps://docs.google.com/spreadsheets/d/${newSpreadsheetId}`,
      });
    } catch (e) {
      console.error(`[AlcoholSheetAuto] エラー:`, e);
    }
  }

  // 25-31日の毎時0分にチェック（24回 × 7日 = 168回のチャンス）
  setInterval(async () => {
    const now = new Date();
    const jstNow = new Date(now.getTime() + 9 * 60 * 60 * 1000);
    const m = jstNow.getUTCMinutes();
    const d = jstNow.getUTCDate();

    // 25-31日の毎時0分に実行
    if (d >= 25 && d <= 31 && m === 0) {
      await tryCreateNextMonthAlcoholSheet();
    }
  }, checkInterval);

  // サーバー起動時にも一度実行（25-31日なら）
  (async () => {
    const now = new Date();
    const jstNow = new Date(now.getTime() + 9 * 60 * 60 * 1000);
    const d = jstNow.getUTCDate();
    if (d >= 25 && d <= 31) {
      console.log(`[AlcoholSheetAuto] サーバー起動時チェック（${d}日）`);
      await tryCreateNextMonthAlcoholSheet();
    }
  })();

  console.log("[AlcoholSheetAuto] 25-31日の毎時0分・サーバー起動時に翌月スプレッドシート自動作成スケジューラーを開始しました");
}
scheduleNextMonthAlcoholSheet();

// ========== 25-31日（JST）に翌月分出退勤スプレッドシートを自動作成・DB登録（堅牢版） ==========
// 旧仕様: 25日9:05ちょうどの1分間のみ → サーバー再起動で取りこぼしリスクあり
// 新仕様: 25-31日の毎時5分 + サーバー起動時にも実行 → 取りこぼし防止
function scheduleNextMonthTimesheetSheet() {
  const checkInterval = 60 * 1000; // 1分ごとにチェック
  let lastCreatedMonth = "";

  // 翌月分の出退勤シートを作成する処理（cron + 起動時の両方から呼ぶ）
  async function tryCreateNextMonthTimesheet() {
    const now = new Date();
    const jstNow = new Date(now.getTime() + 9 * 60 * 60 * 1000);
    const currentYear = jstNow.getUTCFullYear();
    const currentMonth = jstNow.getUTCMonth() + 1;
    const monthKey = `${currentYear}-${String(currentMonth).padStart(2, '0')}`;

    // 同じ月で一度処理済みならスキップ
    if (lastCreatedMonth === monthKey) return;

    // 翌月の年・月を計算
    const nextMonth = currentMonth === 12 ? 1 : currentMonth + 1;
    const nextYear = currentMonth === 12 ? currentYear + 1 : currentYear;
    const nextMonthLabel = `${nextYear}年${nextMonth}月`;

    try {
      // 既に登録済みかチェック
      const { getTimesheetSpreadsheets } = await import("../db");
      const existing = await getTimesheetSpreadsheets(nextYear, nextMonth);
      if (existing && existing.length > 0) {
        console.log(`[TimesheetSheetAuto] ${nextMonthLabel}分は既に登録済みのためスキップ`);
        lastCreatedMonth = monthKey; // その月の処理は完了とみなす
        return;
      }

      console.log(`[TimesheetSheetAuto] ${nextMonthLabel}分のスプレッドシートを自動作成します`);

      // 翌月スプレッドシートを自動作成
      const { autoCreateTimesheetSpreadsheet } = await import("../routers");
      const newSpreadsheetId = await autoCreateTimesheetSpreadsheet(nextYear, nextMonth);
      if (!newSpreadsheetId) {
        console.error(`[TimesheetSheetAuto] ${nextMonthLabel}分のスプレッドシート作成に失敗しました`);
        return;
      }

      console.log(`[TimesheetSheetAuto] ${nextMonthLabel}分のスプレッドシートを作成しました: ${newSpreadsheetId}`);
      lastCreatedMonth = monthKey; // 成功したらフラグセット

      // 管理者に通知
      await notifyOwner({
        title: `📊 ${nextMonthLabel}出退勤シート自動作成完了`,
        content: `${nextMonthLabel}分の出退勤記録スプレッドシートを自動作成しました。\nスプレッドシートID: ${newSpreadsheetId}\nhttps://docs.google.com/spreadsheets/d/${newSpreadsheetId}`,
      });
    } catch (e) {
      console.error(`[TimesheetSheetAuto] エラー:`, e);
    }
  }

  // 25-31日の毎時5分にチェック（アルコールシートと5分ずらす）
  setInterval(async () => {
    const now = new Date();
    const jstNow = new Date(now.getTime() + 9 * 60 * 60 * 1000);
    const m = jstNow.getUTCMinutes();
    const d = jstNow.getUTCDate();

    // 25-31日の毎時5分に実行
    if (d >= 25 && d <= 31 && m === 5) {
      await tryCreateNextMonthTimesheet();
    }
  }, checkInterval);

  // サーバー起動時にも一度実行（25-31日なら）
  (async () => {
    const now = new Date();
    const jstNow = new Date(now.getTime() + 9 * 60 * 60 * 1000);
    const d = jstNow.getUTCDate();
    if (d >= 25 && d <= 31) {
      console.log(`[TimesheetSheetAuto] サーバー起動時チェック（${d}日）`);
      await tryCreateNextMonthTimesheet();
    }
  })();

  console.log("[TimesheetSheetAuto] 25-31日の毎時5分・サーバー起動時に翌月出退勤スプレッドシート自動作成スケジューラーを開始しました");
}
scheduleNextMonthTimesheetSheet();

// ========== 毎日0:05（JST）にスケジュール変更連絡をtoDatetimeから3日後に自動削除 ==========
function scheduleScheduleChangeCleanup() {
  const checkInterval = 60 * 1000; // 1分ごとにチェック
  let lastCleanedDate = "";

  setInterval(async () => {
    const now = new Date();
    const jstNow = new Date(now.getTime() + 9 * 60 * 60 * 1000);
    const h = jstNow.getUTCHours();
    const m = jstNow.getUTCMinutes();
    const dateStr = jstNow.toISOString().slice(0, 10);

    // 毎日0:05（JST）に1回だけ実行
    if (h === 0 && m === 5 && lastCleanedDate !== dateStr) {
      lastCleanedDate = dateStr;
      try {
        const dbModule = await import("../db");
        // DB設定値から削除日数を取得（デフォルト: 3日）
        const deleteDaysStr = await dbModule.getSetting("schedule_change_delete_days", "7");
        const deleteDays = parseInt(deleteDaysStr, 10) || 3;
        console.log(`[ScheduleChangeCleanup] ${dateStr} 00:05 - toDatetimeから${deleteDays}日経過したスケジュール変更連絡を削除します`);
        const { scheduleChanges } = await import("../../drizzle/schema");
        const { drizzle } = await import("drizzle-orm/mysql2");
        const mysql = await import("mysql2/promise");
        const { lt } = await import("drizzle-orm");

        const connection = await mysql.default.createConnection(process.env.DATABASE_URL!);
        const drizzleDb = drizzle(connection);

        // 設定日数前の日時（JST）
        const cutoffDate = new Date(jstNow.getTime() - deleteDays * 24 * 60 * 60 * 1000);
        const cutoffStr = cutoffDate.toISOString().slice(0, 16); // "YYYY-MM-DDTHH:mm"

        const { or, and, isNotNull, inArray, notInArray } = await import("drizzle-orm");

        // 予定登録系の種別リスト
        const scheduleTypes = [
          "schedule_visit",
          "schedule_short_stay",
          "schedule_special_instruction",
          "schedule_hospitalization",
          "schedule_discharge",
          "schedule_new_contract",
          "schedule_visit_doctor",
          "schedule_other",
        ] as const;

        // 終了日基準の種別（ショートステイ・特別指示書）
        const endDateTypes = ["schedule_short_stay", "schedule_special_instruction"] as const;
        // 開始日基準の種別（受診・入院・退院・新規契約・訪問診療同席）
        const startDateTypes = ["schedule_visit", "schedule_hospitalization", "schedule_discharge", "schedule_new_contract", "schedule_visit_doctor"] as const;

        // (1) 通常の変更連絡: toDatetime が設定されていて、設定日数以上前のレコードを削除（予定登録系は除外）
        const result1 = await drizzleDb
          .delete(scheduleChanges)
          .where(
            and(
              lt(scheduleChanges.toDatetime, cutoffStr),
              // @ts-ignore
              notInArray(scheduleChanges.changeType, [...scheduleTypes]),
            )
          );

        // (2) 終了日基準の種別（ショートステイ・特別指示書）: scheduleEndDate から削除日数以上前
        const result2 = await drizzleDb
          .delete(scheduleChanges)
          .where(
            and(
              // @ts-ignore
              inArray(scheduleChanges.changeType, [...endDateTypes]),
              isNotNull(scheduleChanges.scheduleEndDate),
              lt(scheduleChanges.scheduleEndDate, cutoffStr),
            )
          );

        // (3) 開始日基準の種別（受診・入院・退院・新規契約・訪問診療同席）: scheduleStartDate から削除日数以上前
        const result3 = await drizzleDb
          .delete(scheduleChanges)
          .where(
            and(
              // @ts-ignore
              inArray(scheduleChanges.changeType, [...startDateTypes]),
              isNotNull(scheduleChanges.scheduleStartDate),
              lt(scheduleChanges.scheduleStartDate, cutoffStr),
            )
          );

        const deletedCount1 = (result1 as any)[0]?.affectedRows ?? 0;
        const deletedCount2 = (result2 as any)[0]?.affectedRows ?? 0;
        const deletedCount3 = (result3 as any)[0]?.affectedRows ?? 0;
        const totalDeleted = deletedCount1 + deletedCount2 + deletedCount3;
        console.log(`[ScheduleChangeCleanup] ${totalDeleted}件削除（通常:${deletedCount1}件, 終了日基準:${deletedCount2}件, 開始日基準:${deletedCount3}件）（${deleteDays}日以前）`);

        await connection.end();

        // スプレッドシートの古い行も削除（F列・G列の遅い方を基準）
        await deleteExpiredScheduleChangeSheetRows(deleteDays);
      } catch (e) {
        console.error(`[ScheduleChangeCleanup] エラー:`, e);
      }
    }
  }, checkInterval);

  console.log("[ScheduleChangeCleanup] 毎日0:05のスケジュール変更連絡自動削除スケジューラーを開始しました");
}
scheduleScheduleChangeCleanup();

// ========== 毎日20:00 / 21:00（JST）に未退勤職員をGoogle Chatスペースへ通知 ==========
async function postCheckoutReminderToGoogleChat(hourLabel: string): Promise<void> {
  const webhookUrl = process.env.GOOGLE_CHAT_CHECKOUT_WEBHOOK_URL?.trim();
  if (!webhookUrl) {
    console.warn("[CheckoutReminder] GOOGLE_CHAT_CHECKOUT_WEBHOOK_URL が未設定のためスキップします");
    return;
  }

  const first = await getUncheckedOutStaffForReminder();
  if (first.length === 0) {
    console.log(`[CheckoutReminder] ${hourLabel} - 未退勤職員なし（投稿しません）`);
    return;
  }

  // 送信直前に再確認（20:00ちょうど退勤との競合を減らす）
  await new Promise((resolve) => setTimeout(resolve, 3000));
  const staff = await getUncheckedOutStaffForReminder();
  if (staff.length === 0) {
    console.log(`[CheckoutReminder] ${hourLabel} - 再確認で未退勤なし（投稿しません）`);
    return;
  }
  if (staff.length < first.length) {
    const remain = new Set(staff.map((s) => s.userId));
    const dropped = first.filter((s) => !remain.has(s.userId)).map((s) => s.userName);
    console.log(`[CheckoutReminder] ${hourLabel} - 再確認で除外: ${dropped.join(", ")}`);
  }

  const nameLines = staff.map((s) => `・${s.userName}`).join("\n");
  const text = [
    `⏰ 退勤打刻リマインド（${hourLabel}）`,
    `出勤済み・退勤未打刻：${staff.length}名`,
    "",
    nameLines,
    "",
    "ひなたダッシュボードから退勤打刻をお願いします。",
  ].join("\n");

  const res = await fetch(webhookUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json; charset=UTF-8" },
    body: JSON.stringify({ text }),
  });

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`Google Chat Webhook失敗: ${res.status} ${body}`);
  }

  console.log(`[CheckoutReminder] ${hourLabel} - ${staff.length}名をGoogle Chatへ投稿しました`);
}

function scheduleCheckoutReminder() {
  const checkInterval = 60 * 1000; // 1分ごとにチェック
  const sentKeys = new Set<string>();

  setInterval(async () => {
    const now = new Date();
    const jstNow = new Date(now.getTime() + 9 * 60 * 60 * 1000);
    const h = jstNow.getUTCHours();
    const m = jstNow.getUTCMinutes();
    const dateStr = jstNow.toISOString().slice(0, 10);

    // 20:00 / 21:00（JST）に各1回
    if (m !== 0 || (h !== 20 && h !== 21)) return;

    const key = `${dateStr}-${h}`;
    if (sentKeys.has(key)) return;
    sentKeys.add(key);

    // 古いキーを掃除（直近2日分以外）
    for (const k of [...sentKeys]) {
      if (!k.startsWith(dateStr) && !k.startsWith(
        new Date(jstNow.getTime() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
      )) {
        sentKeys.delete(k);
      }
    }

    try {
      const hourLabel = `${String(h).padStart(2, "0")}:00`;
      console.log(`[CheckoutReminder] ${dateStr} ${hourLabel} - 未退勤職員を確認します`);
      await postCheckoutReminderToGoogleChat(hourLabel);
    } catch (e) {
      console.error(`[CheckoutReminder] エラー:`, e);
      // 失敗時は同日同時刻の再試行を許可
      sentKeys.delete(key);
    }
  }, checkInterval);

  console.log("[CheckoutReminder] 毎日20:00/21:00の退勤リマインドスケジューラーを開始しました");
}
scheduleCheckoutReminder();

// ========== 訪問日の20:00（JST）に次の訪問日の訪問予定未割り当てをGoogle Chatへ通知 ==========
async function postVisitAssignReminderToGoogleChat(): Promise<void> {
  const webhookUrl = process.env.GOOGLE_CHAT_CHECKOUT_WEBHOOK_URL?.trim();
  if (!webhookUrl) {
    console.warn("[VisitAssignReminder] GOOGLE_CHAT_CHECKOUT_WEBHOOK_URL が未設定のためスキップします");
    return;
  }

  const store = await getVisitDayStore();
  const { date: nextBizDay, source } = getNextVisitDay(getTodayJstKey(), store);
  const hasAssignments = await hasDailyVisitAssignmentsForDate(nextBizDay);
  if (hasAssignments) {
    console.log(`[VisitAssignReminder] 次の訪問日 ${nextBizDay}（${source}）は割り当て済み（投稿しません）`);
    return;
  }

  const [y, m, d] = nextBizDay.split("-").map(Number);
  const dow = "日月火水木金土"[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
  const text = [
    "⚠️ 訪問予定割り当てリマインド（20:00）",
    "",
    `次の訪問日（${m}/${d}（${dow}））の訪問先割り当てが、まだ登録されていません。`,
    "",
    "割当担当者の方へ",
    "ひなたダッシュボードの管理画面から割り当てをお願いします。",
  ].join("\n");

  const res = await fetch(webhookUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json; charset=UTF-8" },
    body: JSON.stringify({ text }),
  });

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`Google Chat Webhook失敗: ${res.status} ${body}`);
  }

  console.log(`[VisitAssignReminder] 次の訪問日 ${nextBizDay}（${source}）の未割り当てをGoogle Chatへ投稿しました`);
}

function scheduleVisitAssignReminder() {
  const checkInterval = 60 * 1000;
  const sentKeys = new Set<string>();

  setInterval(async () => {
    const now = new Date();
    const jstNow = new Date(now.getTime() + 9 * 60 * 60 * 1000);
    const h = jstNow.getUTCHours();
    const m = jstNow.getUTCMinutes();
    const dateStr = jstNow.toISOString().slice(0, 10);

    // 20:00（JST）。今日が訪問日（ZEST CSVで訪問あり。CSVの範囲外なら平日かつ祝日でない日）のときだけ
    if (m !== 0 || h !== 20) return;
    try {
      if (!isVisitDay(getTodayJstKey(now), await getVisitDayStore()).visitDay) return;
    } catch (e) {
      console.error("[VisitAssignReminder] 訪問日の判定に失敗（カレンダーで判定します）:", e);
      if (!isJstWeekdayNotHoliday(now)) return;
    }

    const key = `${dateStr}-visit-assign`;
    if (sentKeys.has(key)) return;
    sentKeys.add(key);

    for (const k of [...sentKeys]) {
      if (!k.startsWith(dateStr) && !k.startsWith(
        new Date(jstNow.getTime() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
      )) {
        sentKeys.delete(k);
      }
    }

    try {
      console.log(`[VisitAssignReminder] ${dateStr} 20:00 - 翌営業日の割り当てを確認します`);
      await postVisitAssignReminderToGoogleChat();
    } catch (e) {
      console.error(`[VisitAssignReminder] エラー:`, e);
      sentKeys.delete(key);
    }
  }, checkInterval);

  console.log("[VisitAssignReminder] 訪問日20:00の訪問予定割り当てリマインドスケジューラーを開始しました");
}
scheduleVisitAssignReminder();

// ========== 訪問割当て自動取込（毎日19:40 JST。VISIT_ASSIGN_AUTO_IMPORT_TIME で変更可） ==========
// 今日18:45以降に受け取った最新の ZEST CSV で、管理画面の「ZEST CSVから自動作成」と同じ処理を実行する。
// 実行した日は DB（app_settings）に記録するので、再起動しても同じ日に二重には動かない
function scheduleVisitAutoImport() {
  let running = false;
  setInterval(async () => {
    if (running) return;
    running = true;
    try {
      const { createAutoImportDeps } = await import("../visitAutoAssignDeps");
      const { runVisitAutoImportIfDue } = await import("../visitAutoImport");
      const result = await runVisitAutoImportIfDue(createAutoImportDeps());
      if (result.status !== "not_time") {
        console.log(`[VisitAutoImport] 結果: ${result.status} 対象日=${result.targetDate ?? "-"} Chat=${result.chatSent ? "送信" : "なし"}`);
      }
    } catch (e) {
      console.error("[VisitAutoImport] スケジューラーでエラー:", e);
    } finally {
      running = false;
    }
  }, 60 * 1000);
  console.log("[VisitAutoImport] 訪問割当て自動取込スケジューラーを開始しました");
}
scheduleVisitAutoImport();
