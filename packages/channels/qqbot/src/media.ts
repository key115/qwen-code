/**
 * QQ Bot inbound media helpers.
 *
 * QQ does not document how long an attachment URL stays valid, so callers
 * download immediately rather than storing the URL.
 *
 * 日本語
 * QQ Bot の受信メディア用ヘルパー。
 *
 * QQ は添付ファイルの URL がどれだけの期間有効かを文書化していないため、呼び出し側は URL を
 * 保存せず、すぐにダウンロードする。
 */

// 【補足】このファイルの役割: 受信メッセージの添付ファイル（画像・動画・ファイル・音声）を分類し、
// 安全にダウンロードする。主な呼び出し元は packages/channels/qqbot/src/QQChannel.ts の
// inboundMedia()（classifyQQAttachment で分類）と attachInboundMedia()（downloadQQAttachment で取得し、
// 一時ディレクトリに保存してエージェントに渡す）。
// セキュリティ上の要点: (1) https のみ・ホストの許可リストで SSRF（サーバーサイドリクエストフォージェリ）を防ぐ、
// (2) リダイレクトを拒否、(3) サイズ上限をストリーミング読み込み中にも検査してメモリ枯渇を防ぐ、
// (4) MIME 型は申告値よりも実データのマジックバイトを優先する。

// 【補足】種類ごとのダウンロードサイズ上限（バイト）と、1 メッセージあたりに処理する添付の最大数。

export const QQ_IMAGE_MAX_BYTES = 8 * 1024 * 1024;
export const QQ_VIDEO_MAX_BYTES = 20 * 1024 * 1024;
export const QQ_FILE_MAX_BYTES = 20 * 1024 * 1024;
export const QQ_VOICE_MAX_BYTES = 20 * 1024 * 1024;
export const QQ_MAX_ATTACHMENTS = 5;

/**
 * Hosts QQ serves attachments from. The allowlist is the SSRF guard, so an
 * unknown host is rejected rather than fetched. `qq.com.cn` is included
 * because the platform serves attachments from `multimedia.nt.qq.com.cn`.
 * Converted voice WAVs come from the exact host `qqbot.ugcimg.cn`; other
 * `ugcimg.cn` names stay rejected.
 *
 * 日本語
 * QQ が添付ファイルを配信するホスト。この許可リストが SSRF 対策のガードなので、未知のホストは
 * 取得せずに拒否する。`qq.com.cn` を含めているのは、プラットフォームが `multimedia.nt.qq.com.cn`
 * から添付ファイルを配信しているため。変換済みの音声 WAV は完全一致のホスト `qqbot.ugcimg.cn` から
 * 来る。それ以外の `ugcimg.cn` のホスト名は引き続き拒否する。
 * 【補足】サフィックスが '.qq.com' のように先頭にドットを含むので、'evilqq.com' のような
 * 紛らわしいホストは一致しない（'qq.com' そのものも一致しない）。
 */
const ALLOWED_HOST_SUFFIXES = ['.qq.com', '.qq.com.cn'];
const ALLOWED_EXACT_HOSTS = ['qqbot.ugcimg.cn'];

// 【補足】文字列リテラルのユニオン型。Java の enum に相当するが、実行時の値は単なる文字列。
export type QQAttachmentKind = 'image' | 'video' | 'file' | 'voice';

export interface QQDownloadedAttachment {
  buffer: Buffer;
  mimeType: string;
}

// 【補足】QQ の content_type から添付の種類を判定する。未対応の型（webp 等）は undefined を返し、
// 呼び出し元（QQChannel.ts の inboundMedia()）で除外される。'file' と 'voice' は MIME 型ではなく
// QQ 独自の値。
export function classifyQQAttachment(
  contentType: string | undefined,
): QQAttachmentKind | undefined {
  switch (contentType) {
    case 'image/jpeg':
    case 'image/png':
    case 'image/gif':
      return 'image';
    case 'video/mp4':
      return 'video';
    case 'file':
      return 'file';
    case 'voice':
      return 'voice';
    default:
      return undefined;
  }
}

// 【補足】添付ファイルを検証付きでダウンロードし、バッファと推定 MIME 型を返す。
// 処理の流れ:
//  1. URL を解析し、https であること・ホストが許可リストに含まれることを確認する
//  2. 30 秒のタイムアウト（AbortSignal.timeout）付き、リダイレクト禁止（redirect: 'error'）で fetch する
//     （リダイレクトを許すと許可リスト外のホストに誘導される恐れがあるため）
//  3. Content-Length が上限を超えていれば本体を読まずに打ち切る
//  4. 本体をチャンク単位で読み、累計が上限を超えた時点で中断する（Content-Length 偽装への対策）
//  5. 結合したバッファから MIME 型を決める
// 失敗時は Error を投げ、呼び出し元（attachInboundMedia）は stderr にログを出してその添付だけをスキップする。
export async function downloadQQAttachment(
  url: string,
  maxBytes: number,
  declaredContentType?: string,
): Promise<QQDownloadedAttachment> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('invalid attachment URL');
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`attachment URL must use https: ${parsed.protocol}`);
  }
  const host = parsed.hostname.toLowerCase();
  const hostAllowed =
    ALLOWED_EXACT_HOSTS.includes(host) ||
    ALLOWED_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix));
  if (!hostAllowed) {
    throw new Error(`attachment host not allowed: ${host}`);
  }

  const response = await fetch(url, {
    signal: AbortSignal.timeout(30_000),
    redirect: 'error',
  });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }
  const declaredLength = response.headers.get('content-length');
  if (declaredLength && Number(declaredLength) > maxBytes) {
    // Release the connection instead of letting the unread body pin it.
    // 日本語: 未読の本体が接続を占有し続けないよう、接続を解放する。
    await response.body?.cancel();
    throw new Error(
      `declared size ${declaredLength} exceeds ${maxBytes} bytes`,
    );
  }

  // 【補足】response.body は Web Streams API の ReadableStream。getReader() で取得したリーダーの
  // read() を await でループし、done が true になるまで Uint8Array のチャンクを受け取る。
  const reader = response.body?.getReader();
  if (!reader) throw new Error('attachment response has no body');
  const chunks: Buffer[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new Error(`size exceeds ${maxBytes} bytes`);
    }
    chunks.push(Buffer.from(value));
  }
  const buffer = Buffer.concat(chunks);
  return { buffer, mimeType: resolveMimeType(buffer, declaredContentType) };
}

// 【補足】MIME 型の決定順: (1) 先頭バイトから画像形式を判定（sniff）できればそれを使う、
// (2) 申告された content_type が video/mp4 か image/* ならそれを使う（'; charset=...' 等は除去）、
// (3) それ以外は application/octet-stream。'file' や 'voice' のような QQ 独自の値はここで (3) になる。
function resolveMimeType(
  data: Buffer,
  declaredContentType: string | undefined,
): string {
  const sniffed = sniffImageMime(data);
  if (sniffed) return sniffed;
  const declared = declaredContentType?.split(';')[0]?.trim().toLowerCase();
  if (declared && (declared === 'video/mp4' || declared.startsWith('image/'))) {
    return declared;
  }
  return 'application/octet-stream';
}

// 【補足】ファイル先頭のマジックバイトで画像形式を判定する。
// PNG: 89 50 4E 47（"\x89PNG"）、GIF: 47 49 46（"GIF"）、JPEG: FF D8 FF。
function sniffImageMime(data: Buffer): string | undefined {
  if (
    data[0] === 0x89 &&
    data[1] === 0x50 &&
    data[2] === 0x4e &&
    data[3] === 0x47
  ) {
    return 'image/png';
  }
  if (data[0] === 0x47 && data[1] === 0x49 && data[2] === 0x46) {
    return 'image/gif';
  }
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
    return 'image/jpeg';
  }
  return undefined;
}
