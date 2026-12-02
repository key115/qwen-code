// 【補足】このファイルの役割: エージェントの返信テキスト中の画像マーカー `[IMAGE: /絶対パス]` を検出し、
// 画像ファイルを安全に読み込んで DingTalk にアップロードする（送信方向＝outbound）。
// - DingtalkAdapter.ts の返信送信処理が findImageMarkers → readValidatedImage → uploadDingTalkImage の順に呼び、
//   得た media_id で画像メッセージを送り、マーカーは replaceImageMarkers で置き換える。
// - エージェントには DingtalkAdapter.ts の IMAGE_INSTRUCTIONS（システム指示）でマーカーの書き方を教えている。
// - ストリーミング表示中の未完成マーカーは sanitizeStreamingImageMarkers / stripPartialImageMarker で
//   「[Image pending]」に置き換える（status-card-controller.ts / interaction-presenter.ts から利用）。
// 【補足】セキュリティ: LLM が任意パスを指定できてしまうため、絶対パス・拡張子・許可ディレクトリ
// （ワークスペースか一時ディレクトリ）・サイズ・ファイル先頭のマジックバイトをすべて検証する。
import {
  closeSync,
  fstatSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, extname, isAbsolute, relative } from 'node:path';

const MEDIA_UPLOAD_API = 'https://oapi.dingtalk.com/media/upload';
const MEDIA_UPLOAD_TIMEOUT_MS = 30_000;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.bmp']);
// 【補足】DingTalk 旧 API（oapi）の errcode のうち、アクセストークン不正・期限切れを表すもの。
// これらは authFailure=true として呼び出し側でトークンを取り直すきっかけにする。
const AUTH_ERROR_CODES = new Set([40014, 42001]);

// 【補足】テキスト中のマーカー位置（start〜end は UTF-16 インデックス、end は排他的）と指定パス。

export interface ImageMarker {
  start: number;
  end: number;
  path: string;
}

// 【補足】検証済みの画像データ。Buffer<ArrayBuffer> はジェネリクスで中身のバッファ種別まで指定した型。
export interface ValidatedImage {
  data: Buffer<ArrayBuffer>;
  fileName: string;
  mimeType: string;
}

// 【補足】アップロード失敗。authFailure が true なら認証エラー（トークン再取得で回復しうる）。
// outbound-file.ts のファイルアップロードでも同じ例外型を使う。
export class DingTalkMediaUploadError extends Error {
  constructor(
    message: string,
    readonly authFailure: boolean,
  ) {
    super(message);
    this.name = 'DingTalkMediaUploadError';
  }
}

// 【補足】Markdown のコード部分（`...` のインラインコードや ``` のコードブロック）を空白で塗りつぶした
// 同じ長さの文字列を返す。改行と文字位置は保たれるので、マスク後に見つけた位置を元テキストにそのまま使える。
// 目的: コード例として書かれた `[IMAGE: ...]` を実際の画像送信指示と誤認しないため。
// 閉じのバッククォートが無い場合、3 個未満ならその行末まで、3 個以上（コードブロック）なら末尾までをコード扱い。
function maskCode(text: string): string {
  const masked = text.split('');
  const blank = (start: number, end: number) => {
    for (let i = start; i < end; i++) {
      if (masked[i] !== '\n') masked[i] = ' ';
    }
  };

  let offset = 0;
  while (offset < text.length) {
    if (text[offset] === '`') {
      let runLength = 1;
      while (text[offset + runLength] === '`') runLength++;
      const delimiter = '`'.repeat(runLength);
      const closing = text.indexOf(delimiter, offset + runLength);
      const newline =
        runLength >= 3 ? -1 : text.indexOf('\n', offset + runLength);
      const closesBeforeNewline =
        closing !== -1 && (newline === -1 || closing < newline);
      const end = closesBeforeNewline
        ? closing + runLength
        : newline === -1
          ? text.length
          : newline;
      blank(offset, end);
      offset = end;
      continue;
    }
    offset++;
  }

  return masked.join('');
}

// 【補足】コード外にある `[IMAGE: path]` を大文字小文字を問わずすべて探す（g フラグ + matchAll）。
export function findImageMarkers(text: string): ImageMarker[] {
  const visibleText = maskCode(text);
  const markerPattern = /\[IMAGE:\s*([^\]\r\n]+)\]/gi;
  const markers: ImageMarker[] = [];

  for (const match of visibleText.matchAll(markerPattern)) {
    const path = match[1]?.trim();
    if (!path || match.index === undefined) continue;
    markers.push({
      start: match.index,
      end: match.index + match[0].length,
      path,
    });
  }

  return markers;
}

export function replaceImageMarkers(
  text: string,
  markers: readonly ImageMarker[],
  replacements: readonly string[],
): string {
  if (markers.length !== replacements.length) {
    throw new Error('Image marker replacement count mismatch');
  }

  // 【補足】後ろから置換するのは、前から置換すると文字数が変わり以降のマーカー位置がずれるため。
  // `markers[i]!` の `!` は「undefined ではない」とコンパイラに伝える非 null 表明。
  let result = text;
  for (let i = markers.length - 1; i >= 0; i--) {
    const marker = markers[i]!;
    result =
      result.slice(0, marker.start) +
      replacements[i]! +
      result.slice(marker.end);
  }
  return result;
}

export function stripPartialImageMarker(text: string): string {
  const visibleText = maskCode(text);
  // Require at least the 'I' of 'IMAGE' so a bare trailing '[' (code output,
  // a link split mid-stream) survives instead of becoming a false
  // '[Image pending]' claim in final user-visible text.
  // 少なくとも 'IMAGE' の 'I' までを要求する。こうすることで末尾の単なる '['（コード出力や、
  // ストリーム途中で分割されたリンク）が、最終的にユーザーに見えるテキストで誤った
  // '[Image pending]' 表示に化けずに残る。
  // 【補足】ストリーミング中は `[IMA` のように途中までしか届いていないマーカーが末尾に来うる。
  // その未完成部分を隠し、生のパスがユーザーに一瞬見えるのを防ぐ。
  const partialMarker = /\[I(?:M(?:A(?:G(?:E(?::[^\]\r\n]*)?)?)?)?)?$/i.exec(
    visibleText,
  );
  if (partialMarker?.index === undefined) return text;
  return `${text.slice(0, partialMarker.index)}[Image pending]`;
}

// 【補足】ストリーミング表示用: 完成したマーカーも未完成のマーカーもすべて '[Image pending]' にする
// （実際の画像は最終送信時にアップロードされる）。
export function sanitizeStreamingImageMarkers(text: string): string {
  const markers = findImageMarkers(text);
  return stripPartialImageMarker(
    replaceImageMarkers(
      text,
      markers,
      markers.map(() => '[Image pending]'),
    ),
  );
}

// 【補足】realPath が directory 配下（または同一）かを判定する。相対パスが '..' で始まる、
// あるいは絶対パスになる（Windows の別ドライブ等）場合は外側とみなす（パストラバーサル対策）。
function isInside(realPath: string, directory: string): boolean {
  const pathFromDirectory = relative(directory, realPath);
  return (
    pathFromDirectory === '' ||
    (!pathFromDirectory.startsWith('..') && !isAbsolute(pathFromDirectory))
  );
}

// 【補足】ファイル先頭のマジックバイトから画像形式を判定する（PNG: 89 50 4E 47、JPEG: FF D8 FF、
// GIF: "GIF"、BMP: "BM"）。拡張子だけを偽装した非画像ファイルの送信を防ぐ。
function detectImageMime(data: Buffer): string {
  if (
    data[0] === 0x89 &&
    data[1] === 0x50 &&
    data[2] === 0x4e &&
    data[3] === 0x47
  ) {
    return 'image/png';
  }
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
    return 'image/jpeg';
  }
  if (data[0] === 0x47 && data[1] === 0x49 && data[2] === 0x46) {
    return 'image/gif';
  }
  if (data[0] === 0x42 && data[1] === 0x4d) {
    return 'image/bmp';
  }
  throw new Error('Unrecognized image format');
}

// 【補足】検証手順:
// 1. 絶対パスであること 2. 許可された拡張子であること
// 3. realpathSync でシンボリックリンクを解決し、実体がワークスペースか一時ディレクトリ配下にあること
// 4. 通常ファイルで 20 MB 以下であること 5. マジックバイトの形式が拡張子と一致すること
// 同じファイルディスクリプタ（descriptor）で stat・読み込みを行うのは、検証後にファイルが
// 差し替えられる競合（TOCTOU）を避けるため【推測】。finally で必ず close する。
export function readValidatedImage(
  imagePath: string,
  options: {
    workspaceDir: string;
    temporaryDir?: string;
  },
): ValidatedImage {
  if (!isAbsolute(imagePath)) {
    throw new Error(`Image path must be absolute: ${imagePath}`);
  }

  const extension = extname(imagePath).toLowerCase();
  if (!IMAGE_EXTENSIONS.has(extension)) {
    throw new Error(`Image extension not allowed: ${extension}`);
  }

  let realPath: string;
  try {
    realPath = realpathSync(imagePath);
  } catch {
    throw new Error(`Image file not found: ${imagePath}`);
  }
  const allowedDirectories = [
    realpathSync(options.workspaceDir),
    realpathSync(options.temporaryDir ?? tmpdir()),
  ];
  if (!allowedDirectories.some((directory) => isInside(realPath, directory))) {
    throw new Error(`Image path outside allowed directories: ${realPath}`);
  }

  const descriptor = openSync(realPath, 'r');
  try {
    const stats = fstatSync(descriptor);
    if (!stats.isFile()) {
      throw new Error(`Not a regular file: ${realPath}`);
    }
    if (stats.size > MAX_IMAGE_BYTES) {
      throw new Error(
        `Image too large: ${stats.size} bytes (max ${MAX_IMAGE_BYTES})`,
      );
    }

    const header = Buffer.alloc(16);
    const bytesRead = readSync(descriptor, header, 0, header.length, 0);
    const mimeType = detectImageMime(header.subarray(0, bytesRead));
    const expectedMime: Record<string, string> = {
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.gif': 'image/gif',
      '.bmp': 'image/bmp',
    };
    if (mimeType !== expectedMime[extension]) {
      throw new Error(
        `Image type mismatch: ${extension} expects ${expectedMime[extension]} but got ${mimeType}`,
      );
    }

    return {
      data: readFileSync(descriptor),
      fileName: basename(realPath),
      mimeType,
    };
  } finally {
    closeSync(descriptor);
  }
}

// 【補足】API のエラーメッセージをログ・例外に載せる前に、アクセストークンを伏せ字にし、
// 改行・タブを空白にして 200 文字に切り詰める（トークン漏えいとログ汚染の防止）。
function sanitizeApiMessage(message: unknown, accessToken: string): string {
  const value = String(message ?? '');
  return (accessToken ? value.replaceAll(accessToken, '[redacted]') : value)
    .replace(/[\r\n\t]+/g, ' ')
    .slice(0, 200);
}

// 【補足】画像を DingTalk の旧メディアアップロード API（oapi.dingtalk.com/media/upload）へ
// multipart/form-data で送り、メッセージ送信に使う media_id を返す。
// - ネットワーク失敗・JSON 不正・HTTP エラー・errcode≠0・media_id 欠落はすべて DingTalkMediaUploadError。
// - HTTP 401 か認証系 errcode のときだけ authFailure=true。
// - アップロードは 30 秒でタイムアウトする。
export async function uploadDingTalkImage(
  image: ValidatedImage,
  accessToken: string,
): Promise<string> {
  const form = new FormData();
  form.append(
    'media',
    new Blob([image.data], { type: image.mimeType }),
    image.fileName,
  );

  let response: Response;
  try {
    const url = new URL(MEDIA_UPLOAD_API);
    url.searchParams.set('access_token', accessToken);
    url.searchParams.set('type', 'image');
    response = await fetch(url, {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(MEDIA_UPLOAD_TIMEOUT_MS),
    });
  } catch {
    throw new DingTalkMediaUploadError(
      'DingTalk media upload failed: network request failed',
      false,
    );
  }

  let payload: Record<string, unknown>;
  try {
    const parsed = (await response.json()) as unknown;
    payload =
      parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
  } catch {
    throw new DingTalkMediaUploadError(
      `DingTalk media upload failed: HTTP ${response.status} invalid JSON response`,
      response.status === 401,
    );
  }

  const errcode =
    typeof payload['errcode'] === 'number' ? payload['errcode'] : undefined;
  if (!response.ok || (errcode !== undefined && errcode !== 0)) {
    const detail = sanitizeApiMessage(payload['errmsg'], accessToken);
    throw new DingTalkMediaUploadError(
      `DingTalk media upload failed: HTTP ${response.status}${
        errcode === undefined ? '' : ` errcode=${errcode}`
      }${detail ? ` ${detail}` : ''}`,
      response.status === 401 ||
        (errcode !== undefined && AUTH_ERROR_CODES.has(errcode)),
    );
  }

  const mediaId =
    typeof payload['media_id'] === 'string'
      ? payload['media_id']
      : typeof payload['mediaId'] === 'string'
        ? payload['mediaId']
        : undefined;
  if (!mediaId) {
    throw new DingTalkMediaUploadError(
      'DingTalk media upload failed: response did not include a MediaID',
      false,
    );
  }
  return mediaId;
}
