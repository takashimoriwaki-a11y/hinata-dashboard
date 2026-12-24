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

### 次回訪問日時はCSVの値を正とする
- 確定する次回訪問日時は、CSVから計算した値（`computeExpectedAssignments`）を使う。AI（①②）の値は比較にだけ使い、違っても止めない（`applyCsvNextVisits`）。19:40・再実行ボタン・画面の手動CSVのすべてに効く。
- CSVから日時を計算できない訪問（期間内に次の予定がない・次の予定の開始時刻が空欄）は直さない。AIの値と食い違えば `next_visit_mismatch`（次回訪問の違い）で止める。
- 直した件数は実行記録の `nextVisitCorrectedCount`、1件ごとの内容は `details`（`next_visit_corrected`）に残す。止める理由（`reasons`・`problemCount`）には数えない。補正して確定しても Chat は送らない。

### 停止理由の詳細と再実行ボタン
- 実行記録（`app_settings` の `visit_assign_run_log`）の各回に `details`（問題ごとの種類・利用者名・担当職員・①②の値・CSVから計算した値）を残す。`reasons` と一行説明には氏名を入れない。
  - 詳細は管理画面（`autoAssignSettings`、管理者のみ）だけに返す。Chat とサーバーログには出さない。
  - 氏名を含む詳細は7日を過ぎた記録から消す（`appendRunLog` → `dropOldRunLogDetails`）。1回あたり50件まで。
  - 画面の実行記録で、詳細のある行を押すと開く。
- 「受信済みCSVで今すぐ再実行」（tRPC `rerunAutoImportNow`、`startVisitAutoImportNow`）
  - 受け口で最後に受け取ったCSV（時刻は問わない）で、19:40 と同じ処理を1回実行する。停止条件・確定済みの日を上書きしないルールは同じ。
  - 対象日だけは 19:40 と違う（`pickManualTargetDate`）：CSVの開始日（訪問がある最初の日）。今日（JST）以降なら実行（今日も含む。当日の朝に当日分をやり直せる）。今日より前なら「CSVが古いため止めました」を実行記録に残して止める。
  - ①②のプロンプトに渡す「今日」は `promptBaseDayKey`（対象日が今日なら前日、明日以降なら本当の今日）。
  - ボタンの横に押す前の対象日を出す（`autoAssignSettings` の `autoImport.rerunTarget`、`previewManualRerunTarget`）。
  - 実行記録の実行者と assignedBy は押した人。Chat は送らない。`visit_assign_auto_import_last_run` には触らない。
  - ①②は時間がかかるので裏で実行し、すぐ返す。実行中は画面が5秒ごとに読み直す。
  - 19:40 と再実行は同時に動かない（ロック）。19:40 が実行中にぶつかったら、その分は見送って次の1分で実行する。

### 管理画面にCSVを手で入れる場合
- 対象日の初期値は再実行ボタンと同じ決め方（CSVの開始日・今日以降。今日も選べる）。19:40 の自動取込とは別。
- 対象日が今日のときは、実行前に確認ダイアログを出す。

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

## ホーム画面「訪問件数」（`server/visitCount.ts`・`getVisitData`）

- 「今月」は日本時間で決める（`jstYearMonth`）。サーバーの時計が世界標準時でも 1/1 0時に切り替わる。
- 実績：メインは料金表集計の月タブ「YYYY.M」の E列（メイン累計）。実績の最終日＝料金表に入力済みの最後の日。
  - サブは件数管理表「ZEST予定」タブの区分「同行」を、今月1日〜実績の最終日まで足す（`sumZestSubVisits`）。森脇崇・東さん・チーム内・他チームの同行をすべて数える方針（2026-12-21）。料金表のサブ（K列・L列）は加算の請求ができる同行だけなので使わない。ZEST予定が読めないときだけ料金表の L列・Q列に戻し、画面に「サブ：料金表（請求分のみ）」と出す。
  - 合計（メイン換算）＝メイン＋サブ÷2。
  - タブは候補のファイルから順に探す（`visitCountSheetIds`）：環境変数 `VISIT_COUNT_SHEET_IDS`（カンマ区切り・任意）→ 既定の「■2026年度　3チーム料金表集計」。2027年からは1月始まりの年ごとのファイル（「■2027年度　3チーム料金表集計」ID 19bVwX7aqcmVz1G8ukp938SqBMtVd0anpE0SeukmCR14）。本番の環境変数に設定済み（2026-12-23）。毎年1月の新しいファイルができたら、そのIDを環境変数の先頭に足し、ひなたDBの専用アカウント2つに閲覧者で共有する（コピーで作ると共有は引き継がれる）。
  - 今月のタブがなければ `status: "no_sheet"` を返し、画面は「今月の料金表集計がまだありません」と出す。
- 目標：件数管理表（ID 1uEuJtzXsO5p7aQg9gfis5nPWHVhyata33D0KyV9Reeg）の「ダッシュボード出力」A12:H18 の「全体」行（C 月目標・D 稼働日・E 経過稼働日・F 前日までの目標）。比べるのは「実績の最終日までの目標」：最終日が昨日なら F列、料金表の入力が遅れている日は月目標を料金表集計P列の進み具合で按分（`targetToLastActual`）。読むだけ（A3:G8・I〜K列は別の自動処理が使う）。B列の月が今月と違う・読めないときは目標を空にして理由を出す（料金表に手で入れた目標には切り替えない）。
  - 切替日・職員ごとの1日目標は件数管理表の「設定」タブで変える。ひなたDB側の変更は不要。
- 前月の目標・実績は料金表集計の値（P・Q・R列）のまま。
- 結果は1分間サーバーで使い回す（スプレッドシートを読む回数を抑えるため）。

## 業務改善意見箱の「済」（`server/improvementDone.ts`・`ImprovementBox.tsx`）

- 管理者・特級管理者が提案ごとに「済にする／未対応に戻す」を押せる（tRPC `improvement.setDone`）。
- 済の記録は提案テーブルに列を足さず、`app_settings` の `improvement_done` に JSON（`{"提案ID": {"at": ms, "by": "名前"}}`）で持つ。本番DBのマイグレーションは不要。
- 一覧（`improvement.list`）は未対応が先・済は後ろ。画面では済を隠し、「済の提案を表示（n件）」で開く。済の提案は取り消し線と「済：日付（名前）」を出す。

## テスト
- `npx vitest run`：環境変数が必要なテスト5件（gemini / google-oauth / sheets）は、ローカルでは以前から失敗する。
