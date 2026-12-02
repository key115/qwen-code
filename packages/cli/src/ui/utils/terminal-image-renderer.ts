/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import {
  MAX_TERMINAL_IMAGE_BYTES,
  type TerminalImageRenderSupport,
  type TerminalImageDisplay,
} from '@qwen-code/qwen-code-core';
import {
  buildKittyPlaceholder,
  createRendererChildEnv,
  encodeKittyVirtualImage,
  findExecutable,
  readPngSize,
  shouldRunThroughShell,
  type KittyImagePlaceholder,
} from './mermaidImageRenderer.js';
import { MAX_INLINE_IMAGE_ENCODED_LENGTH } from './inline-image-parts.js';

// 【補足】このファイルの役割: PNG 画像をターミナル内に表示するための描画処理。
// 2 つの方式を持つ:
// - Kitty グラフィックスプロトコル（Kitty / Ghostty）: 画像データをエスケープシーケンスで送り、
//   Unicode プレースホルダー文字のセルに表示させる（高画質）。
// - chafa（外部コマンド）: 画像を ANSI カラーのブロック文字に変換して表示する（どのターミナルでも可）。
// 入力は 2 種類: display_image ツールが指定したファイル（renderTerminalImage）と、
// モデル応答/ツール結果に含まれる base64 のインライン画像（prepareInlineTerminalImage）。
// Ink の描画は同期的である必要があるため、結果を LRU キャッシュして再描画を安くしている。
// 主な利用元: packages/cli/src/ui/components/TerminalImage.tsx、
// packages/cli/src/config/config.ts（getTerminalImageRenderSupport を core の Config に提供し、
// packages/core/src/tools/display-image.ts が表示可否を判定する）。
// 共通部品は mermaidImageRenderer.ts（Kitty エンコード・実行ファイル探索・PNG サイズ読取）。

// 【補足】各種上限値: chafa の実行タイムアウト・出力上限、プレビューの最大幅（セル）/行数、
// 1 セルあたりの推定ピクセル数（幅 8px・高さ 16px）、エラー理由の最大文字数、
// インライン画像の 1 辺/総ピクセル数の上限（巨大画像によるメモリ枯渇の防止）。
const CHAFA_TIMEOUT_MS = 8000;
const CHAFA_MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const MAX_PREVIEW_WIDTH_CELLS = 72;
const MAX_PREVIEW_ROWS = 24;
const ESTIMATED_CELL_WIDTH_PX = 8;
const ESTIMATED_CELL_HEIGHT_PX = 16;
const MAX_REASON_CHARS = 200;
const MAX_INLINE_IMAGE_DIMENSION = 1_000_000;
export const MAX_INLINE_IMAGE_PIXELS = 64_000_000;
// cmd.exe treats these as command separators / metacharacters. With shell:true
// Node forwards arguments unquoted, so a model-chosen path containing any of
// them is a command-injection vector through a .cmd/.bat chafa shim.
//
// 日本語
// cmd.exe はこれらの文字をコマンド区切り/メタ文字として扱う。shell:true の場合 Node は引数を
// クォートせずに渡すので、これらを含むパス（モデルが選んだもの）は .cmd/.bat の chafa シム経由の
// コマンドインジェクション（command injection）の侵入口になる。
const CMD_SHELL_METACHARACTERS = /[&|<>^%"!()\n\r]/;

// Completed tool rows enter Ink's append-only Static region immediately, so
// rendering must stay synchronous. A terminal resize or a restored session
// re-renders every visible image, which would otherwise re-read the file and
// re-spawn chafa for each one. This cache makes those repeats cheap; it mirrors
// the bounded LRU the Mermaid renderer keeps for the same reason.
//
// 日本語
// 完了したツール行は即座に Ink の追記専用 Static 領域に入るので、描画は同期的でなければならない。
// ターミナルのリサイズやセッションの復元では表示中の全画像が再描画され、そのままでは画像ごとに
// ファイルを読み直し chafa を起動し直すことになる。このキャッシュでその繰り返しを安くする。
// Mermaid レンダラーが同じ理由で持つ上限付き LRU（Least Recently Used）キャッシュと同じ方式。
// 【補足】JS の Map は挿入順を保持するので、「取得時に delete→set し直す」ことで末尾を最新、
// 先頭を最古として LRU を実現している。件数（40）とバイト数（32MiB）の両方で上限を設ける。
// inlineDecodeCache は base64 → PNG デコード結果の小さなキャッシュ、invalidInlineImageCache は
// 「不正だった入力」を覚えておく否定キャッシュ（negative cache。値はキーのバイト数）。
const RENDER_CACHE_LIMIT = 40;
const RENDER_CACHE_BYTE_LIMIT = 32 * 1024 * 1024;
const renderCache = new Map<string, TerminalImageRenderResult>();
let renderCacheBytes = 0;
const INLINE_DECODE_CACHE_LIMIT = 4;
const inlineDecodeCache = new Map<
  string,
  { png: Buffer; size: { width: number; height: number } }
>();
export const INLINE_DECODE_NEGATIVE_CACHE_LIMIT = 64;
// Preserve the eight-entry cache's worst-case raw-key budget for large payloads.
// 大きなペイロードに対しては、以前の 8 件キャッシュの最悪ケースと同じ生キーのバイト予算を維持する。
export const INLINE_DECODE_NEGATIVE_CACHE_BYTE_LIMIT =
  8 * MAX_INLINE_IMAGE_ENCODED_LENGTH;
const invalidInlineImageCache = new Map<string, number>();
let invalidInlineImageCacheBytes = 0;

// A Kitty terminal keeps a transmitted image and redraws it from the placeholder
// cells alone. The live-row -> Static-row move and every resize remount
// TerminalImage, which would re-transmit the same base64 payload (megabytes at
// the size cap) even though the terminal already holds that image id. This
// session-scoped set remembers which render keys were written so a remount only
// re-emits the cheap placeholders. It is bounded so a long session cannot grow
// it without limit; evicting an old key costs at most a re-transmit, never a
// blank image, because the payload is rebuilt from the still-cached render.
//
// 日本語
// Kitty ターミナルは一度送られた画像を保持し、プレースホルダーのセルだけから再描画できる。
// ライブ行から Static 行への移動や、リサイズのたびに TerminalImage が再マウントされ、
// ターミナルがその画像 ID を既に持っていても同じ base64 ペイロード（上限サイズなら数 MB）を
// 再送してしまう。このセッション単位の集合は、どの描画キーを書き出したかを覚え、再マウント時には
// 安価なプレースホルダーだけを出力できるようにする。長いセッションで無制限に増えないよう上限を
// 設けている。古いキーを追い出しても、最悪でも再送が起きるだけで画像が空白になることはない
// （ペイロードはまだキャッシュに残る描画結果から作り直されるため）。
export const TRANSMITTED_KEY_LIMIT = 256;
const transmittedKeys = new Set<string>();

// 【補足】TerminalImage.tsx が、Kitty 画像データを既に送信済みか確認する／送信済みとして記録する。
// Set も挿入順を保持するので、上限超過時は values() の先頭（最古）を削除する。
export function wasKittyImageWritten(key: string): boolean {
  return transmittedKeys.has(key);
}

export function markKittyImageWritten(key: string): void {
  transmittedKeys.add(key);
  if (transmittedKeys.size > TRANSMITTED_KEY_LIMIT) {
    const oldest = transmittedKeys.values().next().value;
    if (oldest !== undefined) {
      transmittedKeys.delete(oldest);
    }
  }
}

// 【補足】描画結果の判別共用体（discriminated union）。kind フィールドの値で型が決まる
// （Java の sealed interface + record に近い）。
// - kitty: 画像送信用シーケンスと、表示に使うプレースホルダー行。key は送信済み判定用
// - ansi: chafa が出力した ANSI カラー文字列の行
// - unavailable: 表示できない理由
export type TerminalImageRenderResult =
  | {
      kind: 'kitty';
      key: string;
      sequence: string;
      placeholder: KittyImagePlaceholder;
    }
  | { kind: 'ansi'; lines: string[] }
  | { kind: 'unavailable'; reason: string };

// 【補足】描画オプション。contentWidth は使える幅（セル数）、availableTerminalHeight は使える行数。
// env / stdoutIsTTY はテストで差し替えるための注入点。インライン版は base64 の data と MIME タイプを
// 受け取り、disabled なら描画せず代替テキストだけを返す。
export interface TerminalImageRenderOptions {
  display: TerminalImageDisplay;
  contentWidth: number;
  availableTerminalHeight?: number;
  env?: NodeJS.ProcessEnv;
  stdoutIsTTY?: boolean;
}

export interface InlineTerminalImageRenderOptions {
  data: string;
  mimeType: string;
  contentWidth: number;
  availableTerminalHeight?: number;
  env?: NodeJS.ProcessEnv;
  stdoutIsTTY?: boolean;
  disabled?: boolean;
}

export interface PreparedInlineTerminalImage {
  fallbackText: string;
  result: TerminalImageRenderResult | null;
}

// 【補足】Kitty グラフィックスプロトコルが使えるか判定する。TTY でない・tmux 内・SSH 経由では
// 使わない（【推測】途中経路がシーケンスを通さない恐れ）。Warp は TERM に kitty を含んでいても非対応扱い。
// Kitty（KITTY_WINDOW_ID または TERM に kitty）と Ghostty を対応とみなす。
export function supportsKittyImageProtocol(
  env: NodeJS.ProcessEnv = process.env,
  stdoutIsTTY = process.stdout.isTTY,
): boolean {
  if (!stdoutIsTTY || env['TMUX'] || env['SSH_TTY'] || env['SSH_CLIENT']) {
    return false;
  }

  const term = env['TERM']?.toLowerCase() ?? '';
  const termProgram = env['TERM_PROGRAM']?.toLowerCase() ?? '';
  if (termProgram === 'warpterminal') {
    return false;
  }

  return Boolean(
    env['KITTY_WINDOW_ID'] ||
      term.includes('kitty') ||
      termProgram.includes('ghostty'),
  );
}

// 【補足】画像表示が可能か（Kitty プロトコル対応、または chafa がインストール済み）を返す。
// packages/cli/src/config/config.ts 経由で core に渡され、display_image ツールの実行時に使われる。
export function getTerminalImageRenderSupport(
  env: NodeJS.ProcessEnv = process.env,
  stdoutIsTTY = process.stdout.isTTY,
): TerminalImageRenderSupport {
  if (supportsKittyImageProtocol(env, stdoutIsTTY)) {
    return { available: true };
  }

  // Detect chafa with a PATH lookup instead of rendering the user's image:
  // this runs during display_image execution and must never spawn a
  // synchronous subprocess. A render failure still surfaces later, as a
  // fallback notice, when renderTerminalImage actually runs chafa.
  //
  // 日本語
  // ユーザーの画像を実際に描画するのではなく、PATH を検索して chafa の有無を判定する。
  // これは display_image の実行中に動くので、同期的なサブプロセスを決して起動してはならない。
  // 描画の失敗は、後で renderTerminalImage が実際に chafa を実行したときに代替通知として表に出る。
  return findExecutable('chafa', env)
    ? { available: true }
    : {
        available: false,
        reason:
          'No compatible native image protocol was detected, and chafa is not installed.',
      };
}

// 【補足】パスに cmd.exe のメタ文字が含まれるか（含まれる場合はシェル経由で chafa を起動しない）。
export function containsCmdShellMetacharacters(filePath: string): boolean {
  return CMD_SHELL_METACHARACTERS.test(filePath);
}

// 【補足】base64 のインライン画像を描画用に準備する。
// 1. MIME タイプから形式を取り出し、PNG 以外は代替テキスト（例: "[image: jpeg]"）だけ返す
// 2. base64 をデコードし PNG ヘッダーを検証（キャッシュあり）。不正なら代替テキストのみ
// 3. disabled なら "[image: WxH png]" の代替テキストのみ
// 4. 表示サイズを決め、キャッシュがあればそれを返す。無ければ Kitty か chafa で描画し、
//    unavailable 以外ならキャッシュする
// 引数は分割代入（destructuring）で受け取り、`env = process.env` のように既定値を指定している。
export function prepareInlineTerminalImage({
  data,
  mimeType,
  contentWidth,
  availableTerminalHeight,
  env = process.env,
  stdoutIsTTY = process.stdout.isTTY,
  disabled = false,
}: InlineTerminalImageRenderOptions): PreparedInlineTerminalImage {
  const format = getImageFormat(mimeType);
  const emptyFallback = format ? `[image: ${format}]` : '[image]';
  if (format !== 'png') {
    return { fallbackText: emptyFallback, result: null };
  }

  const decoded = getDecodedInlinePng(data);
  if (!decoded) {
    return { fallbackText: emptyFallback, result: null };
  }
  const { png, size } = decoded;

  const fallbackText = `[image: ${size.width}x${size.height} png]`;
  if (disabled) {
    return { fallbackText, result: null };
  }

  const shape = fitImageToTerminal(size, contentWidth, availableTerminalHeight);
  const useKitty = supportsKittyImageProtocol(env, stdoutIsTTY);
  const chafaPath = useKitty ? null : findExecutable('chafa', env);
  const cacheKey = createInlineRenderCacheKey(png, shape, useKitty, chafaPath);
  const cached = getCachedRenderResult(cacheKey);
  if (cached) {
    return { fallbackText, result: cached };
  }

  const result: TerminalImageRenderResult = useKitty
    ? { ...renderKitty(png, shape), key: cacheKey }
    : renderWithChafa({ data: png }, shape, env, chafaPath);
  if (result.kind !== 'unavailable') {
    rememberRenderResult(cacheKey, result);
  }
  return { fallbackText, result };
}

// 【補足】display_image ツールが指定した画像ファイルを描画する（TerminalImage.tsx から呼ばれる）。
// ファイルの存在・通常ファイルか・サイズ上限を確認 → PNG ヘッダーだけ読んで表示サイズを決定 →
// （パス・更新時刻・サイズ・表示形状・描画方式）をキーにキャッシュを確認 → 無ければ全体を読み、
// Kitty または chafa で描画する。失敗はすべて例外ではなく { kind: 'unavailable' } で返す。
export function renderTerminalImage({
  display,
  contentWidth,
  availableTerminalHeight,
  env = process.env,
  stdoutIsTTY = process.stdout.isTTY,
}: TerminalImageRenderOptions): TerminalImageRenderResult {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(display.filePath);
  } catch (error) {
    return {
      kind: 'unavailable',
      reason: `Image file is unavailable: ${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  }
  if (!stat.isFile()) {
    return {
      kind: 'unavailable',
      reason: 'Image path is not a regular file.',
    };
  }
  if (stat.size > MAX_TERMINAL_IMAGE_BYTES) {
    return {
      kind: 'unavailable',
      reason: `Image exceeds the ${MAX_TERMINAL_IMAGE_BYTES} byte display limit.`,
    };
  }

  // Read only the 24-byte PNG header to size the preview and build the cache
  // key, so a cache hit never re-reads the full file or re-spawns chafa.
  // プレビューのサイズ決定とキャッシュキー作成のため、先頭 24 バイトの PNG ヘッダーだけを読む。
  // これによりキャッシュヒット時はファイル全体の再読込も chafa の再起動も起きない。
  const headerSize = readPngHeaderSize(display.filePath);
  if (!headerSize) {
    return { kind: 'unavailable', reason: 'Image is not a valid PNG.' };
  }

  const shape = fitImageToTerminal(
    headerSize,
    contentWidth,
    availableTerminalHeight,
  );
  const useKitty = supportsKittyImageProtocol(env, stdoutIsTTY);
  const chafaPath = useKitty ? null : findExecutable('chafa', env);
  const cacheKey = createRenderCacheKey(
    display.filePath,
    stat,
    shape,
    useKitty,
    chafaPath,
  );
  const cached = getCachedRenderResult(cacheKey);
  if (cached) return cached;

  let png: Buffer;
  try {
    png = fs.readFileSync(display.filePath);
  } catch (error) {
    return {
      kind: 'unavailable',
      reason: `Unable to read image: ${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  }
  // 【補足】stat の後にファイルが差し替えられた場合に備え、実際に読んだサイズも再確認する。
  if (png.length > MAX_TERMINAL_IMAGE_BYTES) {
    return {
      kind: 'unavailable',
      reason: `Image exceeds the ${MAX_TERMINAL_IMAGE_BYTES} byte display limit.`,
    };
  }

  const result: TerminalImageRenderResult = useKitty
    ? { ...renderKitty(png, shape), key: cacheKey }
    : renderWithChafa({ filePath: display.filePath }, shape, env, chafaPath);
  if (result.kind !== 'unavailable') {
    rememberRenderResult(cacheKey, result);
  }
  return result;
}

// 【補足】ファイル先頭 24 バイトを同期的に読み、PNG の幅・高さを返す（読めなければ null）。
// finally で必ずファイルディスクリプタを閉じる（Java の try-finally と同じ）。
function readPngHeaderSize(
  filePath: string,
): { width: number; height: number } | null {
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, 'r');
    const header = Buffer.alloc(24);
    const bytesRead = fs.readSync(fd, header, 0, header.length, 0);
    return bytesRead === header.length ? readPngSize(header) : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Closing a read-only handle should not fail the render.
        // 読み取り専用ハンドルのクローズ失敗で描画を失敗させるべきではない。
      }
    }
  }
}

// 【補足】ファイル画像のキャッシュキー。パス・更新時刻・サイズで内容の変化を検出し、表示形状と
// 描画方式（kitty / chafa のパス / none）も含める。区切りに NUL 文字（\0）を使い、
// 各要素に含まれ得る文字との衝突を避ける。インライン版は内容の SHA-256 ハッシュをキーにする。
function createRenderCacheKey(
  filePath: string,
  stat: fs.Stats,
  shape: { widthCells: number; rows: number },
  useKitty: boolean,
  chafaPath: string | null,
): string {
  return [
    filePath,
    stat.mtimeMs,
    stat.size,
    shape.widthCells,
    shape.rows,
    useKitty ? 'kitty' : (chafaPath ?? 'none'),
  ].join('\0');
}

function createInlineRenderCacheKey(
  png: Buffer,
  shape: { widthCells: number; rows: number },
  useKitty: boolean,
  chafaPath: string | null,
): string {
  return [
    'inline',
    crypto.createHash('sha256').update(png).digest('hex'),
    shape.widthCells,
    shape.rows,
    useKitty ? 'kitty' : (chafaPath ?? 'none'),
  ].join('\0');
}

// 【補足】"image/png" のような MIME タイプからサブタイプ（"png"）を取り出す。形式外なら null。
function getImageFormat(mimeType: string): string | null {
  const match = /^image\/([a-z0-9][a-z0-9.+-]*)$/.exec(
    mimeType.trim().toLowerCase(),
  );
  return match?.[1] ?? null;
}

// 【補足】base64 文字列を厳密にデコードする。Buffer.from(…, 'base64') は不正文字を黙って
// 無視するため、(1) 空白除去後の文字種と長さを事前検証し、(2) デコード結果を再エンコードして
// 元の文字列（末尾の '=' パディングを除く）と一致するかを確認する。サイズ上限超過も null。
function decodeInlineImage(data: string): Buffer | null {
  const normalized = data.replace(/\s/g, '');
  if (
    normalized.length === 0 ||
    normalized.length % 4 === 1 ||
    !/^[A-Za-z0-9+/]*={0,2}$/.test(normalized)
  ) {
    return null;
  }

  const decoded = Buffer.from(normalized, 'base64');
  if (
    decoded.length === 0 ||
    decoded.length > MAX_TERMINAL_IMAGE_BYTES ||
    decoded.toString('base64').replace(/=+$/, '') !==
      normalized.replace(/=+$/, '')
  ) {
    return null;
  }
  return decoded;
}

// 【補足】base64 データをデコードし、検証済みの PNG とサイズを返す（キャッシュ付き）。
// 1. 空または長すぎるデータは即 null
// 2. 正のキャッシュにあれば LRU 順を更新して返す
// 3. 否定キャッシュ（過去に不正と判定）にあれば LRU 順を更新して null
// 4. デコード・検証し、失敗なら否定キャッシュへ（件数・バイト数の上限を超えたら古い順に削除）
// 5. 成功なら正のキャッシュへ（上限 4 件）
function getDecodedInlinePng(
  data: string,
): { png: Buffer; size: { width: number; height: number } } | null {
  if (data.length === 0 || data.length > MAX_INLINE_IMAGE_ENCODED_LENGTH) {
    return null;
  }

  const cached = inlineDecodeCache.get(data);
  if (cached) {
    inlineDecodeCache.delete(data);
    inlineDecodeCache.set(data, cached);
    return cached;
  }

  const invalidBytes = invalidInlineImageCache.get(data);
  if (invalidBytes !== undefined) {
    invalidInlineImageCache.delete(data);
    invalidInlineImageCache.set(data, invalidBytes);
    return null;
  }

  const png = decodeInlineImage(data);
  const size = png ? readValidatedInlinePngSize(png) : null;
  if (!png || !size) {
    const dataBytes = Buffer.byteLength(data);
    invalidInlineImageCache.set(data, dataBytes);
    invalidInlineImageCacheBytes += dataBytes;
    while (
      invalidInlineImageCache.size > INLINE_DECODE_NEGATIVE_CACHE_LIMIT ||
      invalidInlineImageCacheBytes > INLINE_DECODE_NEGATIVE_CACHE_BYTE_LIMIT
    ) {
      const oldest = invalidInlineImageCache.entries().next().value;
      if (oldest === undefined) break;
      invalidInlineImageCache.delete(oldest[0]);
      invalidInlineImageCacheBytes -= oldest[1];
    }
    return null;
  }

  const decoded = { png, size };
  inlineDecodeCache.set(data, decoded);
  while (inlineDecodeCache.size > INLINE_DECODE_CACHE_LIMIT) {
    const oldest = inlineDecodeCache.keys().next().value;
    if (oldest === undefined) break;
    inlineDecodeCache.delete(oldest);
  }
  return decoded;
}

// 【補足】PNG の最初のチャンクが IHDR（長さ 13 バイト）であることを確認したうえで幅・高さを読み、
// 正の整数で、1 辺と総ピクセル数が上限内のときだけ返す。巨大サイズを詐称する画像を拒否するため。
function readValidatedInlinePngSize(
  png: Buffer,
): { width: number; height: number } | null {
  if (
    png.length < 24 ||
    png.readUInt32BE(8) !== 13 ||
    png.subarray(12, 16).toString('ascii') !== 'IHDR'
  ) {
    return null;
  }
  const size = readPngSize(png);
  if (
    !size ||
    !Number.isInteger(size.width) ||
    !Number.isInteger(size.height) ||
    size.width <= 0 ||
    size.height <= 0 ||
    size.width > MAX_INLINE_IMAGE_DIMENSION ||
    size.height > MAX_INLINE_IMAGE_DIMENSION ||
    size.width * size.height > MAX_INLINE_IMAGE_PIXELS
  ) {
    return null;
  }
  return size;
}

// 【補足】描画キャッシュから取得し、ヒットしたら delete→set で最新扱いにする（LRU）。
function getCachedRenderResult(
  key: string,
): TerminalImageRenderResult | undefined {
  const cached = renderCache.get(key);
  if (cached) {
    renderCache.delete(key);
    renderCache.set(key, cached);
  }
  return cached;
}

// 【補足】描画結果をキャッシュに保存する。単体でバイト上限を超える結果は保存しない。
// 同じキーの既存値があればそのバイト数を差し引き、保存後に件数・バイト数の上限を超えていれば
// 最古のエントリから追い出す。
function rememberRenderResult(
  key: string,
  result: TerminalImageRenderResult,
): void {
  const bytes = estimateRenderResultBytes(result);
  if (bytes > RENDER_CACHE_BYTE_LIMIT) {
    renderCache.delete(key);
    return;
  }

  const existing = renderCache.get(key);
  if (existing) {
    renderCacheBytes -= estimateRenderResultBytes(existing);
  }
  renderCache.set(key, result);
  renderCacheBytes += bytes;
  while (
    renderCache.size > RENDER_CACHE_LIMIT ||
    renderCacheBytes > RENDER_CACHE_BYTE_LIMIT
  ) {
    const oldest = renderCache.keys().next().value;
    if (!oldest) break;
    const oldestResult = renderCache.get(oldest);
    if (oldestResult) {
      renderCacheBytes -= estimateRenderResultBytes(oldestResult);
    }
    renderCache.delete(oldest);
  }
}

// 【補足】描画結果のおおよそのメモリ量（UTF-8 バイト数）を見積もる。default 節の never 代入は
// 網羅性チェック（新しい kind を追加して case を書き忘れるとコンパイルエラーになる）。
function estimateRenderResultBytes(result: TerminalImageRenderResult): number {
  switch (result.kind) {
    case 'kitty':
      return (
        Buffer.byteLength(result.sequence, 'utf8') +
        result.placeholder.lines.reduce(
          (total, line) => total + Buffer.byteLength(line, 'utf8'),
          0,
        )
      );
    case 'ansi':
      return result.lines.reduce(
        (total, line) => total + Buffer.byteLength(line, 'utf8'),
        0,
      );
    case 'unavailable':
      return Buffer.byteLength(result.reason, 'utf8');
    default: {
      const exhaustive: never = result;
      return exhaustive;
    }
  }
}

// 【補足】画像のピクセルサイズを、ターミナルのセル数（幅・行数）に換算して縮小する。
// 自然な大きさ（1 セル = 8×16px と仮定）を求め、幅（最大 72 セルまたは内容幅）と高さ（最大 24 行
// または利用可能な行数）に収まる縮尺を縦横比を保って計算する。拡大はしない（scale ≤ 1）。最小 1×1。
function fitImageToTerminal(
  size: { width: number; height: number },
  contentWidth: number,
  availableTerminalHeight?: number,
): { widthCells: number; rows: number } {
  const maxWidthCells = Math.max(
    1,
    Math.min(Math.floor(contentWidth), MAX_PREVIEW_WIDTH_CELLS),
  );
  const maxRows = Math.max(
    1,
    Math.min(
      Math.floor(availableTerminalHeight ?? MAX_PREVIEW_ROWS),
      MAX_PREVIEW_ROWS,
    ),
  );
  const naturalWidthCells = Math.max(1, size.width / ESTIMATED_CELL_WIDTH_PX);
  const naturalRows = Math.max(1, size.height / ESTIMATED_CELL_HEIGHT_PX);
  const scale = Math.min(
    1,
    maxWidthCells / naturalWidthCells,
    maxRows / naturalRows,
  );

  return {
    widthCells: Math.max(
      1,
      Math.min(maxWidthCells, Math.floor(naturalWidthCells * scale)),
    ),
    rows: Math.max(1, Math.min(maxRows, Math.floor(naturalRows * scale))),
  };
}

// 【補足】Kitty プロトコル用の画像 ID を作る。画像内容と表示形状の SHA-256 ハッシュの先頭 3 バイト
// （24 bit）を使う。プレースホルダーの前景色で ID を表すため 24 bit に収める【推測】。0 は無効値なので 1 にする。
function createImageId(
  png: Buffer,
  shape: { widthCells: number; rows: number },
): number {
  const hash = crypto
    .createHash('sha256')
    .update(png)
    .update('\0')
    .update(String(shape.widthCells))
    .update('\0')
    .update(String(shape.rows))
    .digest();
  const id = hash.readUIntBE(0, 3);
  return id === 0 ? 1 : id;
}

// 【補足】Kitty 方式の描画結果（送信シーケンス＋プレースホルダー）を作る。戻り値型の
// Omit<Extract<Union, { kind: 'kitty' }>, 'key'> は「ユニオンから kitty の型を取り出し、key を除いた型」。
// key は呼び出し側でキャッシュキーを付与する。
function renderKitty(
  png: Buffer,
  shape: { widthCells: number; rows: number },
): Omit<Extract<TerminalImageRenderResult, { kind: 'kitty' }>, 'key'> {
  const imageId = createImageId(png, shape);
  return {
    kind: 'kitty',
    sequence: encodeKittyVirtualImage(
      png,
      imageId,
      shape.widthCells,
      shape.rows,
    ),
    placeholder: buildKittyPlaceholder(imageId, shape.widthCells, shape.rows),
  };
}

// 【補足】chafa への入力元。ファイルパスか、標準入力に流す PNG データのどちらか。
// `'filePath' in source` という in 演算子のチェックで型が絞り込まれる（型ガード）。
type ChafaImageSource = { filePath: string } | { data: Buffer };

// 【補足】chafa を同期実行（execFileSync）して画像を ANSI ブロック文字に変換する。
// オプション: アニメーション無効、256 色、ブロック記号、サイズ指定。データ入力時はパスに '-' を
// 指定し標準入力から読ませる。子プロセスの環境変数は createRendererChildEnv で絞り、タイムアウトと
// 出力上限を設ける。失敗時は stderr の 1 行目（最大 200 文字）を理由として返す。
function renderWithChafa(
  source: ChafaImageSource,
  shape: { widthCells: number; rows: number },
  env: NodeJS.ProcessEnv,
  chafaPath: string | null,
): Extract<TerminalImageRenderResult, { kind: 'ansi' | 'unavailable' }> {
  // Resolve chafa through the hardened lookup so a project-local
  // node_modules/.bin/chafa is never executed unless the user opted in, then
  // spawn the resolved path rather than a bare name resolved off PATH.
  //
  // 日本語
  // chafa は堅牢化した探索処理で解決する。これにより、ユーザーが明示的に許可しない限り
  // プロジェクト内の node_modules/.bin/chafa は決して実行されない。そのうえで、PATH から解決される
  // 素の名前ではなく、解決済みのパスを起動する。
  // 【補足】Windows の .cmd/.bat シムはシェル経由でしか起動できないため、その場合は
  // パスにメタ文字があれば実行を拒否する（コマンドインジェクション対策）。
  if (!chafaPath) {
    return {
      kind: 'unavailable',
      reason:
        'No compatible native image protocol was detected, and chafa is not installed.',
    };
  }
  const useShell = shouldRunThroughShell(chafaPath);
  if (
    useShell &&
    'filePath' in source &&
    containsCmdShellMetacharacters(source.filePath)
  ) {
    return {
      kind: 'unavailable',
      reason:
        'Image path contains characters that cannot be safely passed to the renderer on this platform.',
    };
  }
  try {
    const stdout = execFileSync(
      chafaPath,
      [
        '--animate=off',
        '--colors=256',
        '--format=symbols',
        '--symbols=block',
        `--size=${shape.widthCells}x${shape.rows}`,
        'filePath' in source ? source.filePath : '-',
      ],
      {
        encoding: 'utf8',
        env: createRendererChildEnv(env),
        shell: useShell,
        maxBuffer: CHAFA_MAX_OUTPUT_BYTES,
        timeout: CHAFA_TIMEOUT_MS,
        ...('data' in source ? { input: source.data } : {}),
      },
    );
    const lines = stdout.split(/\r?\n/).filter((line) => line.length > 0);
    return lines.length > 0
      ? { kind: 'ansi', lines }
      : { kind: 'unavailable', reason: 'chafa produced no output.' };
  } catch (error) {
    const execError = error as Error & {
      stderr?: Buffer | string;
    };
    const stderr = firstLineBounded(String(execError.stderr ?? '').trim());
    return {
      kind: 'unavailable',
      reason:
        stderr || execError.message || 'chafa could not render the image.',
    };
  }
}

// 【補足】テキストの 1 行目を取り出し、200 文字を超えれば省略記号（…）付きで切り詰める。
function firstLineBounded(text: string): string {
  const firstLine = text.split(/\r?\n/, 1)[0]?.trim() ?? '';
  return firstLine.length > MAX_REASON_CHARS
    ? `${firstLine.slice(0, MAX_REASON_CHARS)}…`
    : firstLine;
}
