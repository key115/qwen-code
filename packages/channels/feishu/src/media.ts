/**
 * Feishu media download helpers.
 *
 * Downloads images, files, audio, and video from Feishu using the
 * Open API: GET /im/v1/messages/:message_id/resources/:file_key
 *
 * 日本語
 * Feishu のメディアダウンロード用ヘルパー。
 * Open API（GET /im/v1/messages/:message_id/resources/:file_key）を使って、
 * 画像・ファイル・音声・動画を Feishu からダウンロードする。
 */

// 【補足】このファイルの役割: ユーザーが Feishu で送った画像やファイルのバイナリを取得する。
// 呼び出し元: FeishuAdapter.ts の受信メッセージ処理（画像 / ファイルメッセージを解析する箇所）で
// downloadMedia() が呼ばれ、取得したバッファはエージェントへの添付として渡される。
// index.ts からも再エクスポートされている。アクセストークン（tenant_access_token）は呼び出し側が取得して渡す。

const BASE_URL = 'https://open.feishu.cn/open-apis';

/** Validate Feishu ID format to prevent path traversal in URL interpolation. （URL に埋め込む Feishu の ID の形式を検証し、パストラバーサルを防ぐ） */
// 【補足】英数字と `_ . : -` だけを許可する。`/` を含められないので、ID に `../` などを仕込んで
// 別の API パスにアクセスさせることはできない。
const FEISHU_ID_RE = /^[a-zA-Z0-9_.:-]+$/;

// 【補足】ダウンロード結果。buffer は Node.js の Buffer（バイト列）、mimeType は Content-Type ヘッダーの値。
export interface MediaFile {
  buffer: Buffer;
  mimeType: string;
}

/**
 * Download a media file from Feishu.
 *
 *
 * 日本語
 * Feishu からメディアファイルを 1 つダウンロードする。
 *
 * 【補足】失敗時は例外を投げず null を返し、原因は標準エラーに出す（受信処理全体を止めないため）。
 * サイズ上限は 50 MB。Content-Length で事前に拒否し、Content-Length がない（chunked 転送）場合も
 * ストリームで読みながら累計サイズを確認して超えた時点で中断する。タイムアウトは 30 秒。
 *
 * @param messageId - The message ID containing the resource（リソースを含むメッセージの ID）
 * @param fileKey - The file_key or image_key from the message content（メッセージ内容中の file_key または image_key）
 * @param resourceType - 'image' or 'file'（'image' か 'file'）
 * @param accessToken - A valid tenant access token（有効なテナントアクセストークン）
 * @returns MediaFile with buffer and mimeType, or null on failure（buffer と mimeType を持つ MediaFile。失敗時は null）
 */
export async function downloadMedia(
  messageId: string,
  fileKey: string,
  resourceType: 'image' | 'file',
  accessToken: string,
): Promise<MediaFile | null> {
  if (
    !messageId ||
    !fileKey ||
    !accessToken ||
    !FEISHU_ID_RE.test(messageId) ||
    !FEISHU_ID_RE.test(fileKey)
  ) {
    return null;
  }

  try {
    const url = `${BASE_URL}/im/v1/messages/${messageId}/resources/${fileKey}?type=${resourceType}`;
    const resp = await fetch(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
      signal: AbortSignal.timeout(30_000),
    });

    if (!resp.ok) {
      const detail = await resp.text().catch(() => '');
      process.stderr.write(
        `[Feishu] downloadMedia failed: HTTP ${resp.status} ${detail}\n`,
      );
      return null;
    }

    const MAX_DOWNLOAD_BYTES = 50 * 1024 * 1024; // 50 MB （50 MB）
    const contentLength = resp.headers.get('content-length');
    if (contentLength && parseInt(contentLength, 10) > MAX_DOWNLOAD_BYTES) {
      // Release the connection instead of letting the unread body pin it
      // until GC.
      // 読まれないままの本文が GC までコネクションを占有し続けないよう、明示的に解放する。
      await resp.body?.cancel();
      process.stderr.write(
        `[Feishu] downloadMedia rejected: size ${contentLength} exceeds ${MAX_DOWNLOAD_BYTES} byte limit\n`,
      );
      return null;
    }

    const mimeType =
      resp.headers.get('content-type') || 'application/octet-stream';

    // Stream-read with size enforcement (handles chunked transfer without Content-Length)
    // サイズ上限を守りながらストリームで読み込む（Content-Length のない chunked 転送にも対応）。
    // 【補足】getReader() は Web Streams API の ReadableStreamDefaultReader。read() は
    // { done, value } を返し、value は Uint8Array のチャンク。
    const reader = resp.body?.getReader();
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
        // （unhandled rejection）にならず、ここ（外側の catch）で捕捉されるようにする（上の body.cancel と同じ方針）。
        await reader.cancel();
        process.stderr.write(
          `[Feishu] downloadMedia rejected: actual size exceeds ${MAX_DOWNLOAD_BYTES} byte limit\n`,
        );
        return null;
      }
      chunks.push(Buffer.from(value));
    }
    const buffer = Buffer.concat(chunks);

    return { buffer, mimeType };
  } catch (err) {
    process.stderr.write(
      `[Feishu] downloadMedia error: ${err instanceof Error ? err.message : err}\n`,
    );
    return null;
  }
}
