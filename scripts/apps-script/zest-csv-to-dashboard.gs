/**
 * ZEST予定CSV_ドライブ保存（Claude用）に追加する関数：
 * ドライブに保存したCSVを、ひなたダッシュボードの受け口へもそのまま送る。
 *
 * 使い方：doPost の中で「ドライブに保存したあと」に、保存したファイル（またはBlob）を渡して呼ぶ。
 *   const file = folder.createFile(blob);      // ← 既存の保存処理（変数名は既存コードに合わせる）
 *   sendZestCsvToDashboard_(file);              // ← この1行を追加
 *
 * スクリプトプロパティ（コードに直接書かない）：
 *   DASHBOARD_INBOX_URL … https://hinata.kokoronohinata.com/api/visit-assign/zest-csv-inbox
 *   DASHBOARD_INBOX_KEY … Railway の VISIT_ASSIGN_INBOX_KEY と同じ合言葉
 *
 * 送信に失敗しても例外を投げない（ドライブ保存は成功のまま返し、Claudeの定期タスクの動きを変えない）。
 * 戻り値は結果の短い説明（ログ用）。CSVの中身はログに出さない。
 */
function sendZestCsvToDashboard_(fileOrBlob) {
  try {
    var props = PropertiesService.getScriptProperties();
    var url = props.getProperty('DASHBOARD_INBOX_URL');
    var key = props.getProperty('DASHBOARD_INBOX_KEY');
    if (!url || !key) {
      console.warn('ダッシュボード送信：スクリプトプロパティ DASHBOARD_INBOX_URL / DASHBOARD_INBOX_KEY が未設定のため送りません');
      return 'skipped: not configured';
    }
    var blob = (fileOrBlob && typeof fileOrBlob.getBlob === 'function') ? fileOrBlob.getBlob() : fileOrBlob;
    var fileName = (fileOrBlob && typeof fileOrBlob.getName === 'function') ? fileOrBlob.getName() : blob.getName();
    var res = UrlFetchApp.fetch(url, {
      method: 'post',
      contentType: 'application/json',
      headers: { 'X-Inbox-Key': key },
      payload: JSON.stringify({
        fileName: fileName,
        // ZESTのCSVの文字コード（Shift_JIS/UTF-8）をそのまま保つため、バイト列をbase64で送る
        csvBase64: Utilities.base64Encode(blob.getBytes())
      }),
      muteHttpExceptions: true
    });
    var code = res.getResponseCode();
    if (code !== 200) {
      console.warn('ダッシュボード送信：失敗 HTTP ' + code + ' ' + res.getContentText().slice(0, 200));
      return 'failed: HTTP ' + code;
    }
    console.log('ダッシュボード送信：成功 ' + fileName);
    return 'ok';
  } catch (e) {
    console.warn('ダッシュボード送信：エラー ' + e);
    return 'failed: ' + e;
  }
}
