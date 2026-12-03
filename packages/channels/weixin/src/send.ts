/**
 * Send messages to WeChat users.
 *
 * 日本語
 * WeChat（微信）ユーザーへメッセージを送信する。
 */

// 【補足】このファイルの役割: WeChat iLink Bot API への「送信側」の処理をまとめたモジュール。
// - markdownToPlainText(): WeChat は Markdown を表示できないため、エージェント応答を平文に変換する
// - validateImagePath(): LLM が出力した [IMAGE: パス] マーカーのパスを安全性チェックする（任意ファイル読み出し対策）
// - sendText() / sendImage(): api.ts の sendMessage()・getUploadUrl()・uploadToCdn() を呼んで実際に送る
// 主な呼び出し元は WeixinAdapter.ts の応答送信処理（[IMAGE:] マーカーを分離してテキストと画像を別々に送る）。
// 暗号化・MD5 計算は media.ts、プロトコル型（MessageType など）は types.ts に定義されている。

import { randomBytes, randomUUID } from 'node:crypto';
import {
  readFileSync,
  statSync,
  realpathSync,
  openSync,
  readSync,
  closeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, extname, win32, posix } from 'node:path';
import { sendMessage, getUploadUrl, uploadToCdn } from './api.js';
import { MessageType, MessageState, MessageItemType } from './types.js';
import { encryptAesEcb, computeMd5 } from './media.js';

/** Convert markdown to plain text (WeChat doesn't support markdown) （Markdown を平文に変換する。WeChat は Markdown 非対応のため） */
// 【補足】正規表現の置換を上から順に適用する。順序に意味があり、例えば *** → ** → * の順に処理しないと
// 太字斜体の記号が中途半端に残る。主な変換内容:
//   1. ```lang\n...``` のコードブロック → 中身だけ残す / `code` → code
//   2. 強調（*, **, ***, _, __, ___）と打ち消し線（~~）の記号を除去
//   3. 見出し（# ～ ######）と引用（>）の行頭記号を除去
//   4. 画像 ![alt](url) → [alt]、リンク [text](url) → "text (url)"（URL は失わないよう括弧で残す）
//   5. 水平線は '---' に、箇条書き（-, *, +）は '- ' に、番号付きリストは '1. ' に正規化（行頭インデントも除去）
//   6. 3 行以上の連続改行を 2 行に詰め、前後の空白を trim
// 例: '**重要**: [docs](https://x)' → '重要: docs (https://x)'
export function markdownToPlainText(text: string): string {
  return text
    .replace(/```[\s\S]*?\n([\s\S]*?)```/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*\*(.+?)\*\*\*/g, '$1')
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/\*(.+?)\*/g, '$1')
    .replace(/___(.+?)___/g, '$1')
    .replace(/__(.+?)__/g, '$1')
    .replace(/_(.+?)_/g, '$1')
    .replace(/~~(.+?)~~/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, '[$1]')
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1 ($2)')
    .replace(/^>\s+/gm, '')
    .replace(/^[-*_]{3,}$/gm, '---')
    .replace(/^[\s]*[-*+]\s+/gm, '- ')
    .replace(/^[\s]*(\d+)\.\s+/gm, '$1. ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// ── Image path validation ─────────────────────────────────────────
// ── 画像パスの検証 ──

// 【補足】送信を許可する画像の拡張子と最大サイズ。detectImageMime() が判定できる形式と一致させている。
const ALLOWED_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp']);
const MAX_IMAGE_SIZE = 20 * 1024 * 1024; // 20 MB （20 MB）

// 【補足】'C:\' や 'C:/' のようなドライブレター付き、または '\\server\share' の UNC パスなら Windows 形式とみなす。
function looksLikeWindowsPath(pathValue: string): boolean {
  return /^[a-zA-Z]:[\\/]/.test(pathValue) || pathValue.startsWith('\\\\');
}

// 【補足】区切り文字 '/' を '\' にそろえ、path.win32 で正しく比較できるようにする。
function normalizeWindowsPath(pathValue: string): string {
  return pathValue.replace(/\//g, '\\');
}

// 【補足】realPath が allowedDir の内側（同一ディレクトリを含む）にあるかを判定する。
// path.relative() の結果が '..' で始まる、または絶対パス（Windows で別ドライブの場合など）なら外側とみなす。
// 単純な startsWith() による前方一致では '/tmp-evil' が '/tmp' に一致してしまうため、relative で判定している。
// 実行 OS ではなくパスの見た目で win32/posix を切り替えるのは、テストで Windows パスを検証できるようにするため【推測】。
function isInsideAllowedDir(realPath: string, allowedDir: string): boolean {
  const windowsStyle =
    looksLikeWindowsPath(realPath) || looksLikeWindowsPath(allowedDir);
  const pathImpl = windowsStyle ? win32 : posix;
  const from = windowsStyle ? normalizeWindowsPath(allowedDir) : allowedDir;
  const to = windowsStyle ? normalizeWindowsPath(realPath) : realPath;
  const relative = pathImpl.relative(from, to);

  return (
    relative === '' ||
    (!relative.startsWith('..') && !pathImpl.isAbsolute(relative))
  );
}

// 【補足】エラーメッセージ表示用に末尾の区切り文字を取り除く（'C:\' のようなドライブルートはそのまま残す）。
function trimDisplayDir(dir: string): string {
  if (/^[a-zA-Z]:[\\/]?$/.test(dir)) return dir;
  const trimmed = dir.replace(/[\\/]+$/, '');
  return trimmed || dir;
}

function formatAllowedImageDirs(dirs: readonly string[]): string {
  return Array.from(new Set(dirs.map(trimDisplayDir))).join(', ');
}

/** Image magic bytes → MIME type mapping. （画像のマジックバイト → MIME タイプの対応付け） */
// 【補足】ファイル先頭の固定バイト列（マジックバイト）で実際の形式を判定する。拡張子は偽装できるため、
// validateImagePath() で拡張子と中身の一致を確認するのに使う。PNG=89 50 4E 47, GIF='GIF', JPEG=FF D8 FF。
// どれにも当てはまらなければ例外を投げる。
export function detectImageMime(data: Buffer): string {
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
  // WebP is a RIFF container, so the "RIFF" prefix alone is not enough — WAV and
  // AVI share it. The bytes at offset 8-11 must spell "WEBP" to confirm the type.
  //
  // 日本語
  // WebP は RIFF コンテナ形式なので、先頭の "RIFF" だけでは判定できない（WAV や AVI も同じ先頭を持つ）。
  // オフセット 8〜11 のバイトが "WEBP" であることを確認して初めて WebP と確定する。
  if (
    data[0] === 0x52 &&
    data[1] === 0x49 &&
    data[2] === 0x46 &&
    data[3] === 0x46 &&
    data[8] === 0x57 &&
    data[9] === 0x45 &&
    data[10] === 0x42 &&
    data[11] === 0x50
  ) {
    return 'image/webp';
  }
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
    return 'image/jpeg';
  }
  throw new Error(
    'Unrecognized image format: magic bytes do not match any supported type',
  );
}

/**
 * Validate and resolve an image path before reading.
 *
 * Security: prevents AI-controlled [IMAGE: ...] markers from reading
 * arbitrary files by enforcing directory allowlist, extension allowlist,
 * size cap, and magic-byte verification.
 *
 * 日本語
 * 画像パスを読み込む前に検証し、解決済みのパスを返す。
 *
 * セキュリティ: AI が出力する [IMAGE: ...] マーカーを悪用して任意のファイルを読まれないよう、
 * ディレクトリの許可リスト、拡張子の許可リスト、サイズ上限、マジックバイト検証を強制する。
 *
 * 【補足】チェックの順序: 1) 拡張子 → 2) realpath で実体解決（存在確認・シンボリックリンク解決）
 * → 3) 通常ファイルかつサイズ上限以下か → 4) 許可ディレクトリ内か → 5) マジックバイトが拡張子と一致するか。
 * realpath 後に許可ディレクトリ判定をするので、許可ディレクトリ内のシンボリックリンクから外部ファイルを
 * 指す攻撃も防げる。どれかに失敗すると Error を投げ、呼び出し元（sendImage 経由で WeixinAdapter.ts）が
 * ユーザーへ失敗を通知する。
 *
 * @param imagePath  Raw path from the AI response. （AI 応答から取り出した生のパス）
 * @param workspaceDirs  Additional directories to allow (typically the cwd). （追加で許可するディレクトリ。通常は作業ディレクトリ）
 * @returns Resolved absolute realpath if valid. （検証に通った場合、解決済みの絶対 realpath）
 */
export function validateImagePath(
  imagePath: string,
  workspaceDirs: string[] = [],
): string {
  const resolved = resolve(imagePath);
  const ext = extname(resolved).toLowerCase();

  if (!ALLOWED_EXTS.has(ext)) {
    throw new Error(`Image extension not allowed: ${ext} (path: ${resolved})`);
  }

  // 【補足】即時実行関数（IIFE）で try/catch を式として使い、const に代入している。
  // realpathSync は存在しないパスで例外を投げるので、分かりやすいメッセージに置き換える。
  const real: string = (() => {
    try {
      return realpathSync(resolved);
    } catch {
      throw new Error(`Image file not found: ${resolved}`);
    }
  })();

  const st = statSync(real);
  if (!st.isFile()) {
    throw new Error(`Not a regular file: ${real}`);
  }
  if (st.size > MAX_IMAGE_SIZE) {
    throw new Error(
      `Image too large: ${st.size} bytes (max ${MAX_IMAGE_SIZE})`,
    );
  }

  // Build the allowlist: /tmp/ (and macOS real /private/tmp/), os.tmpdir(),
  // plus workspace directories passed by the caller. Use realpathSync to
  // resolve symlinks (e.g. /tmp → /private/tmp on macOS).
  //
  // 日本語
  // 許可リストを作る: /tmp/（macOS では実体の /private/tmp/ も）、os.tmpdir()、
  // および呼び出し元から渡されたワークスペースディレクトリ。realpathSync で
  // シンボリックリンクを解決する（例: macOS の /tmp → /private/tmp）。
  // 【補足】末尾に '/' を付けているが、比較は isInsideAllowedDir() の path.relative() で行うので
  // 前方一致の誤判定は起きない。
  const ALLOWED_DIRS = [
    '/tmp/',
    realpathSync('/tmp/') + '/',
    tmpdir() + '/',
    realpathSync(tmpdir()) + '/',
    ...workspaceDirs.map((d) => realpathSync(resolve(d)) + '/'),
  ];

  if (!ALLOWED_DIRS.some((dir) => isInsideAllowedDir(real, dir))) {
    throw new Error(
      `Image path outside allowed directories: ${real}. Allowed directories: ${formatAllowedImageDirs(ALLOWED_DIRS)}`,
    );
  }

  // Verify magic bytes match the extension (read only first 16 bytes to
  // avoid TOCTOU double-read — sendImage reads the full file later).
  //
  // 日本語
  // マジックバイトが拡張子と一致するか確認する（先頭 16 バイトだけ読む。sendImage が後で
  // ファイル全体を読むので、TOCTOU（検査時と使用時の食い違い）につながる二重読みを避ける）。
  // 【補足】ファイルディスクリプタ（fd）は finally で必ず閉じ、例外時のリークを防ぐ。
  let fd: number | undefined;
  try {
    fd = openSync(real, 'r');
    const head = Buffer.alloc(16);
    const bytesRead = readSync(fd, head, 0, 16, 0);
    const mime = detectImageMime(head.slice(0, bytesRead));
    const extToExpectedMime: Record<string, string> = {
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.gif': 'image/gif',
      '.webp': 'image/webp',
    };
    const expected = extToExpectedMime[ext];
    if (mime !== expected) {
      throw new Error(
        `Image type mismatch: ext=${ext} expects ${expected} but got ${mime}`,
      );
    }
  } finally {
    if (fd !== undefined) closeSync(fd);
  }

  return real;
}

/** Send a text message （テキストメッセージを送信する） */
// 【補足】引数 params はオブジェクト 1 つにまとめ、TypeScript の型リテラルで形を指定している（Java の
// 引数用 DTO クラスに近い）。contextToken は受信メッセージに付いてきた context_token（monitor.ts で
// ユーザーごとにキャッシュ）で、これが無いと iLink API 側で返信先の会話を特定できない【推測】。
// client_id は送信ごとの一意 ID（UUID）、message_state=FINISH は「生成完了済みの完結したメッセージ」を表す。
export async function sendText(params: {
  to: string;
  text: string;
  baseUrl: string;
  token: string;
  contextToken: string;
}): Promise<void> {
  const { to, text, baseUrl, token, contextToken } = params;

  await sendMessage(baseUrl, token, {
    to_user_id: to,
    from_user_id: '',
    client_id: randomUUID(),
    message_type: MessageType.BOT,
    message_state: MessageState.FINISH,
    context_token: contextToken,
    item_list: [{ type: MessageItemType.TEXT, text_item: { text } }],
  });
}

/**
 * Send an image message via the four-step CDN upload flow:
 *   1. Validate path + read file, compute rawsize + MD5; generate AES key + filekey
 *   2. Request upload URL via getuploadurl
 *   3. AES-128-ECB encrypt + POST upload to CDN; extract x-encrypted-param
 *   4. Send message with image_item referencing the CDN media
 *
 * 日本語
 * 4 段階の CDN アップロード手順で画像メッセージを送信する:
 *   1. パスを検証してファイルを読み、元サイズ（rawsize）と MD5 を計算。AES 鍵と filekey を生成
 *   2. getuploadurl でアップロード URL を取得
 *   3. AES-128-ECB で暗号化して CDN へ POST。応答から x-encrypted-param を取り出す
 *   4. CDN 上のメディアを参照する image_item 付きでメッセージを送信
 *
 * 【補足】WeChat の画像は「暗号化済みファイルを CDN に置き、その参照情報と復号鍵をメッセージで送る」方式。
 * 受信側（WeChat クライアント）は media.encrypt_query_param で CDN から取得し、aes_key で復号する。
 */
export async function sendImage(params: {
  to: string;
  imagePath: string;
  baseUrl: string;
  token: string;
  contextToken: string;
  /** Workspace directories to allow for image paths. （画像パスとして許可するワークスペースディレクトリ） */
  workspaceDirs?: string[];
}): Promise<void> {
  const { to, imagePath, baseUrl, token, contextToken, workspaceDirs } = params;

  // Step 1 (security): validate and resolve the image path
  // 手順 1（セキュリティ）: 画像パスを検証して解決する
  const resolvedPath = validateImagePath(imagePath, workspaceDirs);

  // Step 1 (continued): read file, compute metadata + generate random identifiers
  // 手順 1（続き）: ファイルを読み、メタデータを計算し、ランダムな識別子を生成する
  const fileBuffer = readFileSync(resolvedPath);
  const rawsize = fileBuffer.length;
  const rawfilemd5 = computeMd5(fileBuffer);

  // Generate random 16-byte AES key as hex string
  // ランダムな 16 バイトの AES 鍵を生成し、16 進文字列にする
  const aesKeyBytes = randomBytes(16);
  const aesKeyHex = aesKeyBytes.toString('hex');

  // Generate random 32-char hex filekey
  // ランダムな 32 文字の 16 進 filekey を生成する
  const filekey = randomBytes(16).toString('hex');

  // AES-128-ECB PKCS#7 padding: encrypted size = ceil((rawsize + 1) / 16) * 16
  // AES-128-ECB の PKCS#7 パディング: 暗号化後サイズ = ceil((rawsize + 1) / 16) * 16
  // 【補足】PKCS#7 は必ず 1〜16 バイトのパディングを付けるので、元サイズが 16 の倍数でも 1 ブロック増える。
  // 例: rawsize=32 → 48、rawsize=30 → 32。getUploadUrl に事前申告する必要があるため暗号化前に計算する。
  const encryptedSize = Math.ceil((rawsize + 1) / 16) * 16;

  // Step 2: get upload URL and CDN credentials
  // 手順 2: アップロード URL と CDN の認証情報を取得する
  const uploadParam = await getUploadUrl(
    baseUrl,
    token,
    to,
    filekey,
    rawsize,
    rawfilemd5,
    encryptedSize,
    aesKeyHex,
  );

  // Step 3: encrypt and upload to CDN
  // 手順 3: 暗号化して CDN にアップロードする
  const encrypted = encryptAesEcb(fileBuffer, aesKeyBytes);
  const cdnEncryptParam = await uploadToCdn(uploadParam, filekey, encrypted);

  // Step 4: send message with image_item using CDN's x-encrypted-param.
  // WeChat image messages expect the AES key as a hex string, with media.aes_key
  // carrying base64(hex string), not base64(raw bytes).
  //
  // 日本語
  // 手順 4: CDN の x-encrypted-param を使い、image_item 付きでメッセージを送信する。
  // WeChat の画像メッセージは AES 鍵を 16 進文字列として期待し、media.aes_key には
  // base64(生バイト) ではなく base64(16 進文字列) を入れる。
  // 【補足】つまり aeskey には '0a1b...'（32 文字）、aes_key にはその 32 文字を ASCII として base64 化した値を入れる。
  // 受信側 media.ts の鍵解析もこの二重表現に対応している。
  const aesKeyBase64 = Buffer.from(aesKeyHex, 'ascii').toString('base64');

  await sendMessage(baseUrl, token, {
    to_user_id: to,
    from_user_id: '',
    client_id: randomUUID(),
    message_type: MessageType.BOT,
    message_state: MessageState.FINISH,
    context_token: contextToken,
    item_list: [
      {
        type: MessageItemType.IMAGE,
        image_item: {
          aeskey: aesKeyHex,
          mid_size: encryptedSize,
          media: {
            encrypt_query_param: cdnEncryptParam,
            aes_key: aesKeyBase64,
            encrypt_type: 1,
          },
        },
      },
    ],
  });
}
