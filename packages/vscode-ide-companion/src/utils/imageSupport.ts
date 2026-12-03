/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// - チャットに貼り付け・添付された画像の扱いに関するユーティリティ群。
//   ① 添付画像（base64）の形式・サイズ検証 ② 画像ファイルパスのシェル風エスケープ
//   ③ メッセージ本文中の `@path/to/image.png` 形式の画像参照の抽出 ④ 拡張子 ↔ MIME タイプ変換。
// - 画像はプロンプト本文には `@<エスケープ済みパス>` として埋め込まれ、CLI 側がその参照を読んで
//   画像をモデルに渡す（CLI の @ 参照と同じ書式）。
// - 呼び出し元: packages/vscode-ide-companion/src/webview/utils/imageHandler.ts（添付画像の保存とプロンプトへの埋め込み）、
//   webview/handlers/SessionMessageHandler.ts（表示用テキストから画像参照を取り除く）。

// ---------- Types ----------
// ---------- 型定義 ----------

// 【補足】Webview から送られる添付画像。data は base64（data URL 形式の場合もある）、type は MIME タイプ。
export interface ImageAttachment {
  id: string;
  name: string;
  type: string;
  size: number;
  data: string;
  timestamp: number;
}

// 【補足】ディスクに保存した後の画像（保存先パス・元のファイル名・MIME タイプ）。
export interface SavedImageAttachment {
  path: string;
  name: string;
  mimeType: string;
}

// ---------- Constants ----------
// ---------- 定数の定義 ----------

// 【補足】画像 1 枚あたりの上限 10MB、1 メッセージの合計上限 20MB。
export const MAX_IMAGE_SIZE = 10 * 1024 * 1024;
export const MAX_TOTAL_IMAGE_SIZE = 20 * 1024 * 1024;

// ---------- Path escaping ----------
// ---------- パスのエスケープ ----------

// 【補足】パス中でバックスラッシュによるエスケープが必要な文字（空白や括弧、引用符など）。
// `@` 参照の終わりを空白などで判定するため、パスに含まれる空白は `\ ` のようにエスケープしておく必要がある。
export const SHELL_SPECIAL_CHARS = /[ \t()[\]{};|*?$`'"#&<>!~,]/;

// 【補足】特殊文字の前に `\` を付ける。直前のバックスラッシュが奇数個なら既にエスケープ済みとみなし、
// 二重にエスケープしない。例: "my file.png" → "my\ file.png"。
export function escapePath(filePath: string): string {
  let result = '';
  for (let i = 0; i < filePath.length; i += 1) {
    const char = filePath[i];

    let backslashCount = 0;
    for (let j = i - 1; j >= 0 && filePath[j] === '\\'; j -= 1) {
      backslashCount += 1;
    }

    const isAlreadyEscaped = backslashCount % 2 === 1;

    if (!isAlreadyEscaped && SHELL_SPECIAL_CHARS.test(char)) {
      result += `\\${char}`;
    } else {
      result += char;
    }
  }

  return result;
}

// 【補足】escapePath() の逆変換。SHELL_SPECIAL_CHARS の文字クラス部分（先頭の `[` と末尾の `]` を除いた
// ソース文字列）を流用して `\\(特殊文字)` にマッチする正規表現を組み立て、バックスラッシュを外す。
export function unescapePath(filePath: string): string {
  return filePath.replace(
    new RegExp(`\\\\([${SHELL_SPECIAL_CHARS.source.slice(1, -1)}])`, 'g'),
    '$1',
  );
}

// ---------- Image format detection ----------
// ---------- 画像形式の判定 ----------

// 【補足】貼り付け画像として受け付ける MIME タイプと、保存時の拡張子の対応表。
const PASTED_IMAGE_MIME_TO_EXTENSION: Record<string, string> = {
  'image/bmp': '.bmp',
  'image/gif': '.gif',
  'image/heic': '.heic',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/png': '.png',
  'image/tiff': '.tiff',
  'image/webp': '.webp',
};

// Keep this list aligned with packages/core/src/utils/request-tokenizer/supportedImageFormats.ts.
// この一覧は packages/core/src/utils/request-tokenizer/supportedImageFormats.ts と揃えておくこと。
// 【補足】【推測】Node.js 専用の core に依存しないよう、ここに複製している（ずれると CLI 側で拒否される画像を受け付けてしまう）。
export const SUPPORTED_PASTED_IMAGE_MIME_TYPES = new Set(
  Object.keys(PASTED_IMAGE_MIME_TO_EXTENSION),
);

// 【補足】パスの拡張子から「画像として表示できるか」を判定するための拡張子 → MIME タイプ表。
// 貼り付け用の表より少し広い（.jpeg や .heif も含む）。
const DISPLAYABLE_IMAGE_EXTENSION_TO_MIME: Record<string, string> = {
  '.bmp': 'image/bmp',
  '.gif': 'image/gif',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.png': 'image/png',
  '.tiff': 'image/tiff',
  '.webp': 'image/webp',
};

export function isSupportedPastedImageMimeType(mimeType: string): boolean {
  return SUPPORTED_PASTED_IMAGE_MIME_TYPES.has(mimeType);
}

// 【補足】未知の MIME タイプなら '.png' を既定にする。
export function getImageExtensionForMimeType(mimeType: string): string {
  return PASTED_IMAGE_MIME_TO_EXTENSION[mimeType] ?? '.png';
}

export function getDisplayableImageMimeType(
  filePath: string,
): string | undefined {
  const lowerPath = filePath.toLowerCase();
  const extensionIndex = lowerPath.lastIndexOf('.');
  if (extensionIndex === -1) {
    return undefined;
  }

  return DISPLAYABLE_IMAGE_EXTENSION_TO_MIME[lowerPath.slice(extensionIndex)];
}

export function isDisplayableImagePath(filePath: string): boolean {
  return getDisplayableImageMimeType(filePath) !== undefined;
}

interface ParsedImageReference {
  imagePath: string;
  start: number;
  end: number;
}

// 【補足】画像参照を取り除いた後に残る余分な空白を整える: 連続する空白/タブを 1 つに、改行前後の空白を削除、
// 3 行以上の空行を 2 つの改行に縮め、前後をトリム。
function normalizeWhitespace(value: string): string {
  return value
    .replace(/[ \t]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// 【補足】メッセージ本文を「画像参照を除いたテキスト」と「画像パスの一覧」に分ける。
// 例: "これを見て @img/a.png お願い" → { text: "これを見て お願い", imagePaths: ["img/a.png"] }
// SessionMessageHandler.ts で、チャットに表示するテキストから画像参照を消すために使う。
export function splitMessageContentForImages(content: string): {
  text: string;
  imagePaths: string[];
} {
  if (!content) {
    return { text: '', imagePaths: [] };
  }

  const imageReferences = parseImageReferences(content);
  if (imageReferences.length === 0) {
    return { text: content, imagePaths: [] };
  }

  let cleanedContent = '';
  let lastIndex = 0;
  for (const reference of imageReferences) {
    cleanedContent += content.slice(lastIndex, reference.start);
    lastIndex = reference.end;
  }
  cleanedContent += content.slice(lastIndex);

  return {
    text: normalizeWhitespace(cleanedContent),
    imagePaths: imageReferences.map((reference) => reference.imagePath),
  };
}

// 【補足】本文から `@パス` 形式の参照を走査し、画像拡張子のものだけを位置付きで返す。手順:
// 1. エスケープされていない `@` を探す（`\@` は対象外）
// 2. `@` の後ろからパスの終わりを探す。バックスラッシュの次の文字は無条件にパスの一部、
//    区切り文字（, 空白 ; ! ? 括弧類）で終了、`.` は直後が空白か文字列末尾なら文末のピリオドとみなして終了
// 3. 切り出した参照をアンエスケープし、先頭の `@` を除いたパスが表示可能な画像なら結果に追加
// 4. パスの終わりから走査を続ける
function parseImageReferences(content: string): ParsedImageReference[] {
  const references: ParsedImageReference[] = [];
  let currentIndex = 0;

  while (currentIndex < content.length) {
    let atIndex = -1;
    let nextSearchIndex = currentIndex;
    while (nextSearchIndex < content.length) {
      if (
        content[nextSearchIndex] === '@' &&
        (nextSearchIndex === 0 || content[nextSearchIndex - 1] !== '\\')
      ) {
        atIndex = nextSearchIndex;
        break;
      }
      nextSearchIndex += 1;
    }

    if (atIndex === -1) {
      break;
    }

    let pathEndIndex = atIndex + 1;
    let inEscape = false;
    while (pathEndIndex < content.length) {
      const char = content[pathEndIndex];
      if (inEscape) {
        inEscape = false;
      } else if (char === '\\') {
        inEscape = true;
      } else if (/[,\s;!?()[\]{}]/.test(char)) {
        break;
      } else if (char === '.') {
        const nextChar =
          pathEndIndex + 1 < content.length ? content[pathEndIndex + 1] : '';
        if (nextChar === '' || /\s/.test(nextChar)) {
          break;
        }
      }
      pathEndIndex += 1;
    }

    const rawReference = content.slice(atIndex, pathEndIndex);
    const unescapedReference = unescapePath(rawReference);
    const imagePath = unescapedReference.startsWith('@')
      ? unescapedReference.slice(1)
      : unescapedReference;
    if (isDisplayableImagePath(imagePath)) {
      references.push({ imagePath, start: atIndex, end: pathEndIndex });
    }
    currentIndex = pathEndIndex;
  }

  return references;
}

// ---------- Attachment validation ----------
// ---------- 添付画像の検証 ----------

// 【補足】"data:image/png;base64,XXXX" 形式なら XXXX 部分を、そうでなければ文字列全体を base64 本体とみなす。
// base64 に使えない文字が含まれていれば不正として null。
function extractBase64Payload(data: string): string | null {
  const dataUrlMatch = data.match(/^data:[^;]+;base64,(.+)$/);
  const payload = dataUrlMatch ? dataUrlMatch[1] : data;
  const normalized = payload.trim();

  if (!normalized || /[^A-Za-z0-9+/=]/.test(normalized)) {
    return null;
  }

  return normalized;
}

// 【補足】base64 をデコードせずに元のバイト数を計算する（4 文字 = 3 バイト、末尾の '=' パディング分を引く）。
// 大きな画像を実際にデコードするコストを避けるため。
function getDecodedByteSize(base64Payload: string): number {
  const padding = base64Payload.endsWith('==')
    ? 2
    : base64Payload.endsWith('=')
      ? 1
      : 0;
  return Math.floor((base64Payload.length * 3) / 4) - padding;
}

// 【補足】添付画像を検証・正規化する。MIME タイプが非対応、base64 が不正、サイズが 0 以下または上限超過なら null。
// 合格すれば data を純粋な base64 に、size を実際のバイト数に置き換えたコピーを返す
// （Webview から申告された size は信用しない）。imageHandler.ts から呼ばれる。
export function normalizeImageAttachment(
  attachment: ImageAttachment,
  options?: {
    maxBytes?: number;
  },
): ImageAttachment | null {
  if (!isSupportedPastedImageMimeType(attachment.type)) {
    return null;
  }

  const payload = extractBase64Payload(attachment.data);
  if (!payload) {
    return null;
  }

  const byteSize = getDecodedByteSize(payload);
  const maxBytes = options?.maxBytes ?? MAX_IMAGE_SIZE;
  if (byteSize <= 0 || byteSize > maxBytes) {
    return null;
  }

  return {
    ...attachment,
    size: byteSize,
    data: payload,
  };
}
