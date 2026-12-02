/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdir, writeFile } from 'node:fs/promises';
import * as path from 'node:path';

// 【補足】このファイルの役割: Web から取得したレスポンス本文などが「バイナリかテキストか」「本当は何の
// ファイル形式か」を判定し、バイナリならディスクに保存するためのユーティリティ群。
// - isBinaryContentType: Content-Type ヘッダーからバイナリかを判定
// - sniffFileKind: マジックバイト（ファイル先頭の識別用バイト列）・ファイル名・Content-Type から実際の形式を推定
// - looksLikeText: 本文の先頭を見て実質テキストかを簡易判定
// - persistBinaryContent: バイナリを所有者のみ読み書き可能なファイルとして保存
// 主な呼び出し元: packages/core/src/tools/web-fetch.ts（取得結果の扱いを決める）、
// packages/core/src/utils/fileUtils.ts、packages/core/src/utils/image-view.ts、
// packages/cli/src/commands/review/lib/assets.ts。
// 【補足】UTF-8 として意味のある文字列に復号できない application/* の MIME タイプ一覧。
const BINARY_APPLICATION_TYPES = new Set([
  'application/pdf',
  'application/zip',
  'application/gzip',
  'application/x-gzip',
  'application/octet-stream',
  'application/msword',
  'application/vnd.ms-excel',
  'application/vnd.ms-powerpoint',
  'application/x-tar',
  'application/x-7z-compressed',
  'application/x-rar-compressed',
  'application/vnd.rar',
  'application/wasm',
  'application/java-archive',
]);

/**
 * True when a content type carries bytes that cannot be meaningfully decoded
 * as UTF-8 text. Unknown application/* types default to TEXT: structured
 * text formats (yaml, ndjson, toml, sql, ...) are routinely served under
 * application/, and mislabeled binaries are still caught by magic-byte
 * sniffing downstream.
 *
 * 日本語
 * コンテンツタイプが、UTF-8 テキストとして意味のある形で復号できないバイト列を運ぶ場合に true。
 * 未知の application/* タイプは既定でテキスト扱いとする: 構造化テキスト形式（yaml、ndjson、toml、sql など）は
 * 日常的に application/ 配下で配信されており、誤ってラベル付けされたバイナリは後段のマジックバイト判定で
 * 依然として検出されるため。
 * 【補足】`contentType.split(';')[0]` で "text/html; charset=utf-8" の charset などのパラメータを除く。
 * "+json" / "+xml" は application/ld+json のような構造化構文サフィックス（テキスト）。
 */
export function isBinaryContentType(contentType: string): boolean {
  if (!contentType) return false;
  const mt = (contentType.split(';')[0] ?? '').trim().toLowerCase();
  if (mt.startsWith('text/')) return false;
  if (mt.endsWith('+json') || mt.endsWith('+xml')) return false;
  if (
    mt.startsWith('image/') ||
    mt.startsWith('audio/') ||
    mt.startsWith('video/') ||
    mt.startsWith('font/')
  ) {
    return true;
  }
  if (BINARY_APPLICATION_TYPES.has(mt)) return true;
  if (mt.startsWith('application/vnd.openxmlformats')) return true;
  if (mt.startsWith('application/vnd.oasis.opendocument')) return true;
  return false;
}

// 【補足】MIME タイプ → 拡張子（ドットなし）の対応表。ReadonlyMap 型にして書き換えを型レベルで禁止している。
const MIME_EXTENSIONS: ReadonlyMap<string, string> = new Map([
  ['application/pdf', 'pdf'],
  ['application/zip', 'zip'],
  [
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'docx',
  ],
  ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'xlsx'],
  [
    'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    'pptx',
  ],
  ['application/msword', 'doc'],
  ['application/vnd.ms-excel', 'xls'],
  ['application/vnd.ms-powerpoint', 'ppt'],
  ['application/gzip', 'gz'],
  ['application/x-gzip', 'gz'],
  ['application/x-tar', 'tar'],
  ['application/x-7z-compressed', '7z'],
  ['application/x-rar-compressed', 'rar'],
  ['application/vnd.rar', 'rar'],
  ['application/wasm', 'wasm'],
  ['application/java-archive', 'jar'],
  ['audio/mpeg', 'mp3'],
  ['audio/wav', 'wav'],
  ['audio/ogg', 'ogg'],
  ['video/mp4', 'mp4'],
  ['video/webm', 'webm'],
  ['image/png', 'png'],
  ['image/jpeg', 'jpg'],
  ['image/gif', 'gif'],
  ['image/webp', 'webp'],
  ['image/svg+xml', 'svg'],
]);

// 【補足】MIME タイプから拡張子を返す。未登録・未指定なら 'bin'。
export function extensionForMimeType(mimeType: string | undefined): string {
  if (!mimeType) return 'bin';
  const mt = (mimeType.split(';')[0] ?? '').trim().toLowerCase();
  return MIME_EXTENSIONS.get(mt) ?? 'bin';
}

// The recognizable-extension whitelist is the mime table's value set plus
// aliases/fallbacks — derived so a new mime entry is automatically honored
// in Content-Disposition/URL-extension sniffing.
//
// 日本語
// 認識できる拡張子のホワイトリストは、MIME 対応表の値の集合に別名・フォールバック（jpeg, bin）を加えたもの。
// 表から導出しているので、MIME のエントリを新たに追加すれば Content-Disposition / URL の拡張子判定でも
// 自動的に認識される。
const KNOWN_EXTENSIONS = new Set([...MIME_EXTENSIONS.values(), 'jpeg', 'bin']);

// 【補足】sniffFileKind の判定結果。
export interface SniffedFileKind {
  /** Effective file extension (no dot). （実際に使う拡張子（ドットなし）。） */
  extension: string;
  /** Effective mime type for display; falls back to the served Content-Type. （表示用の実効 MIME タイプ。判定できなければ配信された Content-Type を使う。） */
  mimeType: string;
  /** True when magic bytes identified an unambiguous binary format. （マジックバイトで曖昧さのないバイナリ形式と特定できた場合に true。） */
  magicMatched: boolean;
  /**
   * How the extension was determined: 'magic' bytes, a recognized 'name'
   * (Content-Disposition or URL filename), the Content-Type 'mime' map, or
   * the 'fallback' default. Callers deciding binary-vs-text on a headerless
   * response need this — a *recognized* .bin filename is binary, while the
   * fallback 'bin' just means "unknown".
   *
   * 日本語
   * 拡張子をどう決めたか: 'magic'（マジックバイト）、'name'（Content-Disposition または URL の認識可能な
   * ファイル名）、'mime'（Content-Type の対応表）、'fallback'（既定値）。ヘッダーのないレスポンスで
   * バイナリかテキストかを決める呼び出し側にはこの情報が必要。*認識された* .bin ファイル名はバイナリだが、
   * フォールバックの 'bin' は単に「不明」を意味するにすぎない。
   */
  extensionSource: 'magic' | 'name' | 'mime' | 'fallback';
}

// 【補足】ファイル名の最後の '.' 以降を拡張子とし、既知の拡張子なら返す。
// `ext !== name` は「ドットを含まない名前」（split の結果が名前そのもの）を除外するための条件。
function extensionFromFilename(name: string | undefined): string | undefined {
  if (!name) return undefined;
  const ext = name.split('.').pop()?.trim().toLowerCase();
  return ext && ext !== name && KNOWN_EXTENSIONS.has(ext) ? ext : undefined;
}

// 【補足】Content-Disposition ヘッダー（例: attachment; filename="report.pdf"）からファイル名を取り出す。
function filenameFromContentDisposition(
  contentDisposition: string,
): string | undefined {
  // filename*=UTF-8'lang'name.pdf (the language tag is usually empty, but
  // RFC 5987 allows one) takes precedence over filename="name.pdf"
  //
  // 日本語
  // filename*=UTF-8'lang'name.pdf（言語タグは通常空だが RFC 5987 では指定可能）は filename="name.pdf" より優先される。
  // 【補足】filename* はパーセントエンコードされた非 ASCII ファイル名用。decodeURIComponent に失敗したら生の値を使う。
  const star = /filename\*\s*=\s*[^']*'[^']*'([^;]+)/i.exec(contentDisposition);
  if (star?.[1]) {
    try {
      return decodeURIComponent(star[1].trim());
    } catch {
      return star[1].trim();
    }
  }
  const plain = /filename\s*=\s*"?([^";]+)"?/i.exec(contentDisposition);
  return plain?.[1]?.trim();
}

/**
 * Determine the real file kind of fetched bytes. Servers frequently deliver
 * PDFs and Office files as application/octet-stream, so Content-Type alone
 * would persist them as .bin and strand every downstream consumer. Priority:
 * magic bytes → Content-Disposition filename → URL path extension →
 * Content-Type → bin.
 *
 * 日本語
 * 取得したバイト列の実際のファイル種別を判定する。サーバーは PDF や Office ファイルを
 * application/octet-stream として配信することが多く、Content-Type だけで判断すると .bin として保存され、
 * 後段のすべての利用側が扱えなくなる。優先順位:
 * マジックバイト → Content-Disposition のファイル名 → URL パスの拡張子 → Content-Type → bin。
 *
 * 【補足】判定するマジックバイト: PDF（"%PDF-"）、ZIP（PK\x03\x04、docx/xlsx/pptx/jar を含む）、
 * gzip（1F 8B）、RAR（"Rar!" 1A 07）、PNG（89 "PNG"）、JPEG（FF D8 FF）、GIF（"GIF8"）、
 * WebP（"RIFF" + 4 バイト + "WEBP"）。
 */
export function sniffFileKind(
  bytes: Buffer,
  contentType: string,
  contentDisposition: string,
  url: string,
): SniffedFileKind {
  const dispositionExt = extensionFromFilename(
    filenameFromContentDisposition(contentDisposition),
  );
  let urlExt: string | undefined;
  // 【補足】URL が不正なら new URL() が例外を投げるので、その場合は拡張子なしとして扱う。
  try {
    urlExt = extensionFromFilename(new URL(url).pathname.split('/').pop());
  } catch {
    urlExt = undefined;
  }

  // Magic bytes: unambiguous formats first.
  // マジックバイト: まず曖昧さのない形式から判定する。
  if (
    bytes.length >= 5 &&
    bytes.subarray(0, 5).toString('latin1') === '%PDF-'
  ) {
    return {
      extension: 'pdf',
      mimeType: 'application/pdf',
      magicMatched: true,
      extensionSource: 'magic',
    };
  }
  if (
    bytes.length >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    bytes[2] === 0x03 &&
    bytes[3] === 0x04
  ) {
    // ZIP container — OpenXML office files and JARs are zips; refine via
    // the filename or the declared Content-Type (a proper xlsx mime with a
    // generic download URL must not degrade to .zip).
    //
    // 日本語
    // ZIP コンテナ。OpenXML 形式の Office ファイルや JAR も実体は zip なので、ファイル名または宣言された
    // Content-Type で絞り込む（正しい xlsx の MIME が付いていれば、汎用のダウンロード URL でも .zip に格下げしない）。
    const zipHint =
      dispositionExt ?? urlExt ?? extensionForMimeType(contentType);
    const refined =
      zipHint && ['docx', 'xlsx', 'pptx', 'jar'].includes(zipHint)
        ? zipHint
        : 'zip';
    return {
      extension: refined,
      mimeType: contentType || 'application/zip',
      magicMatched: true,
      extensionSource: 'magic',
    };
  }
  if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
    return {
      extension: 'gz',
      mimeType: 'application/gzip',
      magicMatched: true,
      extensionSource: 'magic',
    };
  }
  // RAR4 is Rar!\x1A\x07\x00, RAR5 is Rar!\x1A\x07\x01\x00 — the shared
  // 6-byte prefix covers both.
  // 日本語: RAR4 は Rar!\x1A\x07\x00、RAR5 は Rar!\x1A\x07\x01\x00。共通の先頭 6 バイトで両方をカバーする。
  if (
    bytes.length >= 7 &&
    bytes.subarray(0, 4).toString('latin1') === 'Rar!' &&
    bytes[4] === 0x1a &&
    bytes[5] === 0x07
  ) {
    return {
      extension: 'rar',
      mimeType: 'application/vnd.rar',
      magicMatched: true,
      extensionSource: 'magic',
    };
  }
  // The review evidence gate keeps a stricter copy of these four image
  // signatures (sniffImageFormat in packages/cli/src/commands/review/lib/
  // assets.ts); admitting or correcting a format means editing both sites.
  //
  // 日本語
  // レビューのエビデンス検査（packages/cli/src/commands/review/lib/assets.ts の sniffImageFormat）は、
  // これら 4 つの画像シグネチャのより厳格なコピーを持っている。形式を追加・修正する場合は両方を編集すること。
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes.subarray(1, 4).toString('latin1') === 'PNG'
  ) {
    return {
      extension: 'png',
      mimeType: 'image/png',
      magicMatched: true,
      extensionSource: 'magic',
    };
  }
  if (
    bytes.length >= 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff
  ) {
    return {
      extension: 'jpg',
      mimeType: 'image/jpeg',
      magicMatched: true,
      extensionSource: 'magic',
    };
  }
  if (bytes.length >= 4 && bytes.subarray(0, 4).toString('latin1') === 'GIF8') {
    return {
      extension: 'gif',
      mimeType: 'image/gif',
      magicMatched: true,
      extensionSource: 'magic',
    };
  }
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString('latin1') === 'RIFF' &&
    bytes.subarray(8, 12).toString('latin1') === 'WEBP'
  ) {
    return {
      extension: 'webp',
      mimeType: 'image/webp',
      magicMatched: true,
      extensionSource: 'magic',
    };
  }

  // 【補足】マジックバイトで決まらなければ、ファイル名（Content-Disposition 優先、次に URL）→ MIME 対応表の順。
  const nameExt = dispositionExt ?? urlExt;
  if (nameExt) {
    return {
      extension: nameExt,
      mimeType: contentType,
      magicMatched: false,
      extensionSource: 'name',
    };
  }
  const mimeExt = extensionForMimeType(contentType);
  return {
    extension: mimeExt,
    mimeType: contentType,
    magicMatched: false,
    extensionSource: mimeExt !== 'bin' ? 'mime' : 'fallback',
  };
}

/**
 * Cheap "is this actually text?" heuristic for mislabeled bodies: NUL bytes
 * (present in virtually every real binary format, and in UTF-16) or invalid
 * UTF-8 in the leading window mean binary. A small replacement-char
 * allowance covers a multi-byte sequence cut at the window edge.
 *
 * 日本語
 * ラベルが誤っている本文向けの、安価な「これは本当にテキストか？」ヒューリスティック。
 * 先頭の範囲（ウィンドウ）に NUL バイト（実在するほぼすべてのバイナリ形式や UTF-16 に含まれる）または
 * 不正な UTF-8 があればバイナリとみなす。ウィンドウの端で切れたマルチバイト文字に備えて、
 * 置換文字（U+FFFD）を少数だけ許容する。
 * 【補足】先頭 8192 バイトのみ検査し、置換文字が 3 個以上でバイナリと判定する。
 */
export function looksLikeText(bytes: Buffer): boolean {
  const window = bytes.subarray(0, 8192);
  if (window.includes(0)) return false;
  const decoded = new TextDecoder('utf-8').decode(window);
  let bad = 0;
  for (let i = 0; i < decoded.length; i++) {
    if (decoded[i] === '�' && ++bad > 2) return false;
  }
  return true;
}

// 【補足】保存結果。成功時はパス・サイズ・拡張子、失敗時は error を持つ判別可能なユニオン型。
// 呼び出し側は `'error' in result` で分岐する（例外を投げずに結果で返す設計）。
export type PersistBinaryResult =
  | { filepath: string; size: number; ext: string }
  | { error: string };

/**
 * Write raw fetched bytes to `dir` with the given extension so the file can
 * be consumed by native tools afterwards (read_file for PDFs/images, shell
 * tools for archives). Callers derive `ext` via sniffFileKind.
 *
 * 日本語
 * 取得した生のバイト列を、指定した拡張子で `dir` に書き込む。こうすると後でネイティブのツール
 * （PDF・画像なら read_file、アーカイブならシェルツール）でそのファイルを扱える。
 * 呼び出し側は `ext` を sniffFileKind で求める。
 */
export async function persistBinaryContent(
  bytes: Buffer,
  ext: string,
  dir: string,
  persistId: string,
): Promise<PersistBinaryResult> {
  const filepath = path.join(dir, `${persistId}.${ext}`);
  try {
    // Owner-only: fetched content can be sensitive (private/localhost URLs),
    // matching the 0600/0700 convention used for other persisted state.
    //
    // 日本語
    // 所有者のみアクセス可能にする: 取得したコンテンツは機密である可能性がある（プライベート／localhost の URL など）
    // ため、他の永続化状態で使っている 0600（ファイル）/ 0700（ディレクトリ）の慣例に合わせる。
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await writeFile(filepath, bytes, { mode: 0o600 });
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
  return { filepath, size: bytes.length, ext };
}

// 【補足】バイト数を人間が読みやすい表記（bytes / KB / MB / GB、小数 1 桁、末尾の ".0" は省略）に整形する。
export function formatByteSize(sizeInBytes: number): string {
  const kb = sizeInBytes / 1024;
  if (kb < 1) return `${sizeInBytes} bytes`;
  const fmt = (n: number) => n.toFixed(1).replace(/\.0$/, '');
  if (kb < 1024) return `${fmt(kb)}KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${fmt(mb)}MB`;
  return `${fmt(mb / 1024)}GB`;
}
