/**
 * DingTalk media download helpers.
 *
 * Two-step flow:
 * 1. POST downloadCode to DingTalk API → get a temporary downloadUrl
 * 2. GET the downloadUrl → arraybuffer
 *
 * 日本語
 * DingTalk のメディア（画像・ファイル等）ダウンロード用ヘルパー。
 *
 * 2 段階の流れ:
 * 1. downloadCode を DingTalk API に POST → 一時的な downloadUrl を得る
 * 2. その downloadUrl を GET → バイト列を得る
 */

// 【補足】このファイルの役割: 受信メッセージに添付された画像・ファイルを取得する。
// DingtalkAdapter.ts の受信処理（downloadCode を見つけたとき）から downloadMedia() が呼ばれ、
// 得たバッファはエージェントへの入力（添付ファイル）として渡される。index.ts からも再エクスポートされる。

const DOWNLOAD_API =
  'https://api.dingtalk.com/v1.0/robot/messageFiles/download';

// 【補足】ダウンロード結果。Buffer は Node.js のバイト列型（Java の byte[] に相当）。
export interface MediaFile {
  buffer: Buffer;
  mimeType: string;
}

/**
 * Download a media file from DingTalk using a downloadCode.
 *
 * @param downloadCode - The code from incoming message richText/content
 * @param robotCode - The bot's clientId (appKey)
 * @param accessToken - A valid DingTalk access token
 * @returns MediaFile with buffer and mimeType, or null on failure
 *
 * 日本語
 * downloadCode を使って DingTalk からメディアファイルをダウンロードする。
 * - downloadCode: 受信メッセージの richText/content に含まれるコード
 * - robotCode: ボットの clientId（appKey）
 * - accessToken: 有効な DingTalk アクセストークン
 * - 戻り値: buffer と mimeType を持つ MediaFile。失敗時は null
 * 【補足】例外を投げず、あらゆる失敗を null + 標準エラー出力へのログで表す設計。
 * 呼び出し側は null なら添付なしとして処理を続けられる。
 */
export async function downloadMedia(
  downloadCode: string,
  robotCode: string,
  accessToken: string,
): Promise<MediaFile | null> {
  if (!downloadCode || !robotCode || !accessToken) {
    return null;
  }

  try {
    // Step 1: Get downloadUrl from DingTalk API
    // 手順 1: DingTalk API から downloadUrl を取得する
    const apiResp = await fetch(DOWNLOAD_API, {
      method: 'POST',
      headers: {
        'x-acs-dingtalk-access-token': accessToken,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ downloadCode, robotCode }),
    });

    if (!apiResp.ok) {
      const detail = await apiResp.text().catch(() => '');
      process.stderr.write(
        `[DingTalk] downloadMedia API failed: HTTP ${apiResp.status} ${detail}\n`,
      );
      return null;
    }

    // 【補足】レスポンスの形が版によって異なるため、トップレベルの downloadUrl と
    // data.downloadUrl の両方を見る。`??` は左辺が null/undefined のときだけ右辺を使う演算子。
    const payload = (await apiResp.json()) as Record<string, unknown>;
    const downloadUrl =
      (payload['downloadUrl'] as string) ??
      ((payload['data'] as Record<string, unknown>)?.['downloadUrl'] as string);

    if (!downloadUrl) {
      process.stderr.write(
        `[DingTalk] downloadMedia: no downloadUrl in response\n`,
      );
      return null;
    }

    // Step 2: Download the actual file. Bound the request so a stalled CDN
    // connection can't hang the streaming loop below indefinitely (matches
    // the Feishu adapter).
    // 手順 2: 実ファイルをダウンロードする。CDN 接続が止まっても下のストリーム読み込みループが
    // 無期限に固まらないよう、リクエストに時間制限を付ける（Feishu アダプターと同じ方針）。
    // 【補足】AbortSignal.timeout(30_000) は 30 秒後に自動で中断される中断シグナル（AbortSignal）。
    const fileResp = await fetch(downloadUrl, {
      signal: AbortSignal.timeout(30_000),
    });
    if (!fileResp.ok) {
      process.stderr.write(
        `[DingTalk] downloadMedia file fetch failed: HTTP ${fileResp.status}\n`,
      );
      return null;
    }

    const MAX_DOWNLOAD_BYTES = 50 * 1024 * 1024; // 50 MB （上限 50 MB）
    const contentLength = fileResp.headers.get('content-length');
    if (contentLength && parseInt(contentLength, 10) > MAX_DOWNLOAD_BYTES) {
      // Release the connection instead of letting the unread body pin it
      // until GC.
      // 未読のボディが GC まで接続を握り続けないよう、ここで明示的に解放する。
      await fileResp.body?.cancel();
      process.stderr.write(
        `[DingTalk] downloadMedia rejected: size ${contentLength} exceeds ${MAX_DOWNLOAD_BYTES} byte limit\n`,
      );
      return null;
    }

    const mimeType =
      fileResp.headers.get('content-type') || 'application/octet-stream';

    // Stream-read with size enforcement (handles chunked transfer without Content-Length)
    // サイズ上限を守りながらストリームで読み込む（Content-Length の無い chunked 転送にも対応）
    // 【補足】Content-Length は信用できない／存在しない場合があるため、実際に受け取った
    // バイト数を数え、上限を超えた時点で読み込みを中止する（メモリ枯渇対策）。
    const reader = fileResp.body?.getReader();
    if (!reader) {
      return null;
    }
    const chunks: Buffer[] = [];
    let totalSize = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalSize += value.byteLength;
      if (totalSize > MAX_DOWNLOAD_BYTES) {
        // Await the cancel so a stream error during teardown surfaces here
        // instead of becoming an unhandled rejection (matches the body.cancel
        // above).
        // cancel を await することで、後始末中のストリームエラーが未処理の Promise 拒否
        // （unhandled rejection）にならず、ここで表面化する（上の body.cancel と同じ）。
        await reader.cancel();
        process.stderr.write(
          `[DingTalk] downloadMedia rejected: actual size exceeds ${MAX_DOWNLOAD_BYTES} byte limit\n`,
        );
        return null;
      }
      chunks.push(Buffer.from(value));
    }
    const buffer = Buffer.concat(chunks);

    return { buffer, mimeType };
  } catch (err) {
    process.stderr.write(
      `[DingTalk] downloadMedia error: ${err instanceof Error ? err.message : err}\n`,
    );
    return null;
  }
}
