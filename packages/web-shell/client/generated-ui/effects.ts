/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 同梱 Generated UI カード（iframe 内の MCP App）がホストに依頼する
// 「副作用（effects）」— クリップボードへのコピーとファイルのダウンロード — の要求を検証し、実行する関数群。
// iframe 内の App は信頼できない入力源なので、要求パラメータは型・サイズ・MIME 種別・ファイル名を
// すべてここで検査してから使う（そのまま信用しない）。
// 呼び出し元: components/messages/McpApp.tsx の McpAppRuntime（AppBridge のハンドラ）。

/** The bundled card asks for a copy; downloads use `ui/download-file`. （同梱カードはコピーをこの機能名で要求する。ダウンロードは標準の `ui/download-file` を使う） */
export const COPY_CAPABILITY = 'qwen-code/generated-ui-copy';
export const COPY_WRITE = 'qwen-code/generated-ui-copy/write';

const MAX_COPY_BYTES = 16 * 1024;
const MAX_DOWNLOAD_BYTES = 64 * 1024;
const MAX_FILENAME_LENGTH = 100;
// The card's name plus the extension the App adds, the longest being '.json'.
// カード名に App が付ける拡張子を足した長さ。最長の拡張子は '.json'（5 文字）。
const MAX_REQUEST_NAME_LENGTH = MAX_FILENAME_LENGTH + 5;
const EXTENSIONS: Readonly<Record<string, string>> = {
  'text/csv': '.csv',
  'text/plain': '.txt',
  'application/json': '.json',
  'text/markdown': '.md',
};

// 【補足】副作用の結果状態（McpApp.tsx がカード下のバーに表示する）。copy-pending は
// ブラウザにクリップボード書き込みを拒否されたため、テキストを保持してバーの「コピー」ボタンで再試行させる状態。
export type EffectStatus = 'copied' | 'copy-pending' | 'downloaded' | 'refused';

export interface DownloadFile {
  filename: string;
  mimeType: string;
  text: string;
}

const utf8Bytes = (text: string) => new TextEncoder().encode(text).byteLength;

/** The text of a valid copy request, checked here rather than trusted. （有効なコピー要求のテキスト。信用せずここで検査する） */
// 【補足】params.text が空でない文字列で、UTF-8 換算 16KB 以下のときだけ返し、それ以外は undefined（拒否）。
export function copyRequestText(params: unknown): string | undefined {
  const text = (params as { text?: unknown } | undefined)?.text;
  return typeof text === 'string' && text && utf8Bytes(text) <= MAX_COPY_BYTES
    ? text
    : undefined;
}

/** A safe name with the extension of its type; never a path. （MIME 種別に応じた拡張子を持つ安全なファイル名。パスには決してならない） */
// 【補足】手順: 1. `/` や `\` で区切った最後の要素だけを取る（ディレクトリ・トラバーサル対策）
// 2. 文字・数字・空白・`._-` 以外を `-` に置換（\p{L}\p{N} は Unicode の文字・数字で、日本語名も残る）
// 3. 先頭の空白/ドット/ハイフンと末尾の空白/ドットを除去（隠しファイル化などを防ぐ）
// 4. 拡張子を MIME 種別に合わせ、本体を 100 文字に切り詰める。空なら 'download'。
export function sanitizeFilename(name: string, mimeType: string): string {
  const extension = EXTENSIONS[mimeType] ?? '.txt';
  const sanitized = (name.split(/[\\/]/).pop() ?? '')
    .replace(/[^\p{L}\p{N} ._-]+/gu, '-')
    .replace(/^[\s.-]+|[\s.]+$/g, '');
  const hasExtension = sanitized.toLowerCase().endsWith(extension);
  const stem = hasExtension ? sanitized.slice(0, -extension.length) : sanitized;
  const suffix = hasExtension ? sanitized.slice(-extension.length) : extension;
  return (stem.slice(0, MAX_FILENAME_LENGTH) || 'download') + suffix;
}

/**
 * The file of a valid `ui/download-file` request: exactly one embedded text
 * resource of an allowed type and size. Links and binary content are refused.
 *
 * 日本語
 * 有効な `ui/download-file` 要求のファイル。許可された種別とサイズの埋め込みテキストリソースが
 * ちょうど 1 つであること。リンクやバイナリ内容は拒否する。
 * 【補足】URI は `file:///<名前>` 形式のみ受け付け、名前部分を URL デコードしてからサニタイズする。
 * blob（バイナリ）がある、MIME 種別が EXTENSIONS に無い、64KB 超などはすべて undefined（拒否）。
 * `Object.hasOwn` を使うのは、プロトタイプ上のプロパティ（例: 'toString'）を種別として通さないため。
 */
export function downloadRequestFile(params: unknown): DownloadFile | undefined {
  const contents = (params as { contents?: unknown } | undefined)?.contents;
  if (!Array.isArray(contents) || contents.length !== 1) return undefined;
  const item = contents[0] as { type?: unknown; resource?: unknown };
  if (item?.type !== 'resource' || !item.resource) return undefined;
  const { uri, mimeType, text, blob } = item.resource as Record<
    string,
    unknown
  >;
  if (
    blob !== undefined ||
    typeof uri !== 'string' ||
    !uri.startsWith('file:///') ||
    typeof mimeType !== 'string' ||
    !Object.hasOwn(EXTENSIONS, mimeType) ||
    typeof text !== 'string' ||
    !text ||
    utf8Bytes(text) > MAX_DOWNLOAD_BYTES
  ) {
    return undefined;
  }
  let name: string;
  try {
    name = decodeURIComponent(uri.slice('file:///'.length));
  } catch {
    return undefined;
  }
  if (!name || name.length > MAX_REQUEST_NAME_LENGTH) return undefined;
  return { filename: sanitizeFilename(name, mimeType), mimeType, text };
}

/** Whether the browser accepted the write; it may refuse a stale gesture. （ブラウザが書き込みを受け付けたかどうか。ユーザー操作から時間が経つと拒否されることがある） */
export async function writeClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

/** Starts the browser download; whether the file is saved is up to it. （ブラウザのダウンロードを開始する。実際に保存されるかはブラウザ次第） */
// 【補足】Blob から一時的なオブジェクト URL を作り、download 属性付きの隠しリンクをクリックして保存させる。
// クリック直後に URL を破棄するとダウンロードが失敗し得るため、revokeObjectURL は 1 秒後に遅らせている。
// doc 引数はテストで別の document を差し込めるようにするためのもの。
export function startDownload(file: DownloadFile, doc = document): void {
  const url = URL.createObjectURL(
    new Blob([file.text], { type: file.mimeType }),
  );
  const link = doc.createElement('a');
  link.href = url;
  link.download = file.filename;
  link.hidden = true;
  doc.body.append(link);
  try {
    link.click();
  } finally {
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1_000);
  }
}
