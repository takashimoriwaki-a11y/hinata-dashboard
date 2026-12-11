# hinata-dashboard

## 訪問割当ての自動取込（ZEST CSV → 19:40 に自動割当て）

### 流れ
1. Claude の定期タスクが ZEST の CSV を Apps Script「ZEST予定CSV_ドライブ保存（Claude用）」へ送る。保存は1日2回。
   - 11:41：当日〜次の訪問日（確認用。自動割当てには使わない）
   - 19:31：次の訪問日〜その14日後（Chat 変更の反映（〜18:43）が終わった後の最新。土日も毎日）
2. Apps Script はドライブに保存したあと、`sendZestCsvToDashboard_()`（`scripts/apps-script/zest-csv-to-dashboard.gs`）で同じ CSV をサーバーへ送る。
   - 送り先：`POST /api/visit-assign/zest-csv-inbox`
   - ヘッダー：`X-Inbox-Key`（合言葉）
   - 本文：`{ fileName, csvBase64 }`
   - 送信に失敗しても、ドライブへの保存は成功として返す。
3. サーバーは受け取った CSV を `visit_assign_csv_inbox` テーブルに保存する（`server/visitAssignInbox.ts`）。受け取るだけで、割当ては実行しない。
   - 利用者名を含むため、7日より前のものは自動で消す。
   - テーブルは初回利用時に `CREATE TABLE IF NOT EXISTS` で作る（`drizzle/0081_*.sql` と同じ定義）。手でマイグレーションする必要はない。
4. 毎日 19:40（JST）に `server/visitAutoImport.ts` が動く（`_core/index.ts` の `setInterval`）。
   - 使う CSV：今日 18:45 以降に受け取ったうち、最新の1つ。今日のものかどうかは受信日時で判断し、ファイル名の日付は見ない。
   - CSV がなければ取り込まず、Chat に「夕方のCSVが届いていません」と送る。次の訪問日が確定済みなら送らない。
   - 対象日は `pickTargetDate`（今日より後で訪問がある最初の日）で決める。
   - 対象日が確定済み（割当てあり）なら上書きせず、何も送らずに終える。土日の夜は通常これで終わる。
   - CSV の期間が「対象日〜14日後」でなければ（開始日が違う・14日後まで入っていない）、確定せずに止めて Chat に送る。
   - 上の条件を通れば、画面と同じ処理（読込 → ① → ②・照合 → `finalizeAutoAssign`）を実行する。CSV は全期間をそのまま①②に渡す。
   - 止まった日・エラーの日は、実行直後に Chat へ理由を送る。氏名は書かない。
   - 実行記録の実行者と割当ての assignedByName は「自動取込」（assignedBy=0）。
   - 実行した日は `app_settings` の `visit_assign_auto_import_last_run` に記録する。再起動しても同じ日に二重には動かない。19:40 を過ぎて再起動した場合は、23:00 までなら追いかけて実行する。
5. 20:00 の未登録リマインド（`scheduleVisitAssignReminder`）は安全網としてそのまま残す。

### 共通の処理
`server/visitAutoAssignRunner.ts` に処理をまとめている。画面の「ZEST CSVから自動作成」（tRPC の `prepareFromCsv` / `autoAssignStep1` / `autoAssignStep2`）と自動取込の両方がここを使う。
- 画面は、Gemini の待ち時間で通信が切れないよう、①と②を別々のリクエストで呼ぶ。
- 自動取込は `runAutoAssignAll` で①と②を続けて呼ぶ。
- DB・Gemini・Chat は deps で受け取る（実際の接続は `server/visitAutoAssignDeps.ts`）。テストは `server/visitAutoImport.test.ts`。

### 設定
- 環境変数
  - `VISIT_ASSIGN_INBOX_KEY`（必須）：受け口の合言葉。未設定なら受け口は 503 を返す。
  - `VISIT_ASSIGN_AUTO_IMPORT_TIME`（任意）：実行時刻 `HH:MM`。既定は 19:40。
  - `GOOGLE_CHAT_CHECKOUT_WEBHOOK_URL`：通知先。未登録リマインドと同じ。
- 管理画面（訪問割当て）のカードで「自動取込：オン/オフ」を切り替える。サーバーに保存され、初期値はオン。カードには次回の実行時刻と、最後に CSV を受け取った日時も出る。
- Apps Script のスクリプトプロパティ
  - `DASHBOARD_INBOX_URL`：`https://hinata.kokoronohinata.com/api/visit-assign/zest-csv-inbox`
  - `DASHBOARD_INBOX_KEY`：`VISIT_ASSIGN_INBOX_KEY` と同じ値

### 注意
- CSV の中身・利用者名・職員名をログや Chat に出さない。
- 対象日の決め方、停止条件、`finalizeAutoAssign` を変えると、画面と自動取込の両方に効く。

## テスト
- `npx vitest run`：環境変数が必要なテスト5件（gemini / google-oauth / sheets）は、ローカルでは以前から失敗する。
