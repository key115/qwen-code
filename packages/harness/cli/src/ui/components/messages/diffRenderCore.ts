/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Diff rendering core: caching layer for ColorDiff/ColorFile results.
 *
 * Separates parse/render/cache from React components, enabling both
 * block-level (bulk RawAnsi) and line-level (ScrollableList) renderers
 * to share the same cached ANSI output without re-running highlight.js
 * or word-diff on every render cycle.
 */
// ColorDiff と ColorFile の描画結果を保存する差分描画の共通処理。
// 解析、描画、キャッシュを React から分け、ハンク単位の RawAnsi と1行単位の ScrollableList が同じ ANSI の出力を使えるようにする。
// 描画のたびに構文強調や単語単位の差分を計算し直す必要がなくなる。

// 【補足】このファイルの役割: ファイル編集の差分（diff）や新規ファイルを色付き表示するときの「重い計算」を
// キャッシュして使い回す層。React コンポーネントからは独立した普通の関数群。
// 呼び出し元: components/messages/DiffRenderer.tsx。
// 背景: Ink は状態が変わるたびに再描画するため、毎回 highlight.js（構文強調）や単語差分を走らせると
// 長い差分で UI がもたつく。描画条件（テーマ・幅・色の有無など）をキーにして結果の ANSI 文字列を保存する。
// 【補足】ANSI 文字列 = 色などを表すエスケープシーケンス（\x1b[31m など）を含む端末向け文字列。
// 【補足】LRU キャッシュ = 上限件数を超えたら最も長く使われていない項目から捨てるキャッシュ。
import { LRUCache } from 'mnemonist';
import { parsePatch } from 'diff';
import {
  ColorDiff,
  ColorFile,
  maxLineNumber,
  type Hunk,
} from '../../utils/color-diff.js';
import sliceAnsi from '../../../ink/stubs/sliceAnsi.js';

// ---------------------------------------------------------------------------
// Cache types
// ---------------------------------------------------------------------------
// キャッシュの型

export interface DiffRenderCacheEntry {
  /** Fully rendered ANSI lines (null when gutterWidth > 0 to save memory) */
  // ANSI を含む描画済みの各行。
  // gutterWidth が正の場合はメモリを節約するため null にする。
  lines: string[] | null;
  /** Gutter width (0 when split is not requested) */
  // 行番号などを置く左欄の幅。
  // 欄を分割しない場合は0。
  gutterWidth: number;
  /** Sliced gutter columns (null when gutterWidth === 0) */
  // 分割後の左欄の各行。
  // gutterWidth が0なら null。
  gutters: string[] | null;
  /** Sliced content columns (null when gutterWidth === 0) */
  // 分割後の本文欄の各行。
  // gutterWidth が0なら null。
  contents: string[] | null;
}

// ---------------------------------------------------------------------------
// Cache key helpers
// ---------------------------------------------------------------------------
// キャッシュキーを作る補助関数

/**
 * Build a collision-safe key by JSON-encoding all render parameters.
 */
// 描画条件をすべて JSON にして、条件の違いがキーの衝突を招かないようにする。
function buildCacheKey(
  hunkId: string,
  theme: string,
  width: number,
  disableColor: boolean,
  splitGutter: boolean,
  filePath: string,
  firstLine: string | null,
): string {
  return JSON.stringify([
    hunkId,
    theme,
    width,
    disableColor,
    splitGutter,
    filePath,
    firstLine,
  ]);
}

function buildFileCacheKey(
  fileId: string,
  theme: string,
  width: number,
  disableColor: boolean,
): string {
  return JSON.stringify([fileId, theme, width, disableColor]);
}

// ---------------------------------------------------------------------------
// Hunk identity — WeakMap to avoid re-joining on every lookup
// ---------------------------------------------------------------------------
// ハンクを識別する値。
// 検索のたびに行を連結し直さずに済むよう WeakMap に保持する。

// 【補足】WeakMap はキー（ここでは Hunk オブジェクト）が他から参照されなくなると、エントリーごと GC で回収される Map。
// Java の WeakHashMap に相当し、ハンクを捨てたときに識別文字列がメモリに残り続けない。
const hunkIdentityCache = new WeakMap<Hunk, string>();

/**
 * Includes hunk coordinates (oldStart/newStart/oldLines/newLines) because
 * ColorDiff.render() uses them for line numbering and gutter width.
 * Two hunks with identical lines but different positions must not share cache.
 */
// 変更前後の開始行と行数（oldStart、newStart、oldLines、newLines）は ColorDiff.render() が行番号とその表示欄の幅に使うため、キャッシュキーに含める。
// 行の内容が同じでも位置が異なるハンクには別のキャッシュを使う。
function getHunkIdentity(hunk: Hunk): string {
  let id = hunkIdentityCache.get(hunk);
  if (!id) {
    id = JSON.stringify([
      hunk.oldStart,
      hunk.oldLines,
      hunk.newStart,
      hunk.newLines,
      hunk.lines,
    ]);
    hunkIdentityCache.set(hunk, id);
  }
  return id;
}

// ---------------------------------------------------------------------------
// Cache storage — using LRUCache from mnemonist (consistent with codebase)
// ---------------------------------------------------------------------------
// このコードベースの慣例に合わせ、mnemonist の LRUCache に保持する。

// 1024 = up to 256 unique hunks × 4 width/theme variants
// 上限1,024件は、異なるハンク256個に、幅とテーマの組み合わせ4通りを見込んだ値。
const HUNK_CACHE = new LRUCache<string, DiffRenderCacheEntry>(1024);

// 256 = up to 64 unique files × 4 variants
// 上限256件は、異なるファイル64個に4通りの表示条件を見込んだ値。
const FILE_CACHE = new LRUCache<string, string[]>(256);

// Parse cache for parsePatch results (avoids re-parsing on repeated renders)
// 繰り返し描画するたびに同じ差分を解析しないよう、parsePatch の結果を保存する。
const PARSE_CACHE = new LRUCache<string, Hunk[]>(32);

// ---------------------------------------------------------------------------
// File identity
// ---------------------------------------------------------------------------
// ファイルを識別する値

function buildFileIdentity(code: string, filePath: string): string {
  return JSON.stringify([code, filePath]);
}

// ---------------------------------------------------------------------------
// Public API: cached hunk rendering
// ---------------------------------------------------------------------------
// 公開 API。
// キャッシュを使ったハンクの描画。

/**
 * Compute gutter width for a hunk: marker (1) + space + right-aligned
 * line number (max_digits) + space.
 */
// ハンク左欄の幅は、記号1桁、空白、最大桁数で右寄せした行番号、空白の合計。
export function computeGutterWidth(hunk: Hunk): number {
  return maxLineNumber(hunk).toString().length + 3;
}

/**
 * Render a single hunk through the cache. Returns null if ColorDiff
 * returns null (e.g. hljs not loaded yet).
 */
// キャッシュを使って1つのハンクを描画する。
// 構文強調の準備中などで ColorDiff が null を返したら、ここも null を返す。
// 【補足】処理の流れ:
// 1. ハンクの識別文字列と描画条件からキャッシュキーを作り、ヒットすればそのまま返す。
// 2. なければ ColorDiff で各行を ANSI 文字列に描画する。
// 3. splitGutter が true なら、各行を「行番号などの左欄（gutter）」と「本文」に sliceAnsi で切り分けて保存する。
//    左欄を分けると、横スクロールや折り返しで本文だけを扱える。左欄の幅が表示幅以上なら分割しない。
// 4. 結果をキャッシュに入れて返す。
export function renderHunkCached(
  hunk: Hunk,
  firstLine: string | null,
  filePath: string,
  theme: string,
  width: number,
  disableColor: boolean,
  splitGutter: boolean,
): DiffRenderCacheEntry | null {
  const hunkId = getHunkIdentity(hunk);
  const key = buildCacheKey(
    hunkId,
    theme,
    width,
    disableColor,
    splitGutter,
    filePath,
    firstLine,
  );

  const cached = HUNK_CACHE.get(key);
  if (cached) return cached;

  const lines = new ColorDiff(hunk, firstLine, filePath).render(
    theme,
    width,
    disableColor,
  );
  if (!lines) return null;

  const rawGutterWidth = splitGutter ? computeGutterWidth(hunk) : 0;
  const gutterWidth =
    rawGutterWidth > 0 && rawGutterWidth < width ? rawGutterWidth : 0;

  let entry: DiffRenderCacheEntry;

  if (gutterWidth > 0) {
    // Store only gutters/contents — callers never use `lines` when split
    // 分割した場合に呼び出し元は lines を使わないので、左欄と本文だけを保存する。
    const gutters = lines.map((line) => sliceAnsi(line, 0, gutterWidth));
    const contents = lines.map((line) => sliceAnsi(line, gutterWidth));
    entry = { lines: null, gutterWidth, gutters, contents };
  } else {
    entry = { lines, gutterWidth: 0, gutters: null, contents: null };
  }

  HUNK_CACHE.set(key, entry);
  return entry;
}

// ---------------------------------------------------------------------------
// Public API: cached new-file rendering
// ---------------------------------------------------------------------------
// 公開 API。
// キャッシュを使った新規ファイルの描画。

/**
 * Render a new file (ColorFile) through the cache.
 * Returns null if ColorFile returns null.
 */
// 新規ファイルを ColorFile とキャッシュで描画する。
// ColorFile が null を返したら、ここも null を返す。
export function renderNewFileCached(
  code: string,
  filePath: string,
  theme: string,
  width: number,
  disableColor: boolean,
): string[] | null {
  const fileId = buildFileIdentity(code, filePath);
  const key = buildFileCacheKey(fileId, theme, width, disableColor);

  const cached = FILE_CACHE.get(key);
  if (cached) return cached;

  const rendered = new ColorFile(code, filePath).render(
    theme,
    width,
    disableColor,
  );
  if (!rendered) return null;

  FILE_CACHE.set(key, rendered);
  return rendered;
}

// ---------------------------------------------------------------------------
// Public API: parsePatch with cache
// ---------------------------------------------------------------------------
// 公開 API。
// キャッシュ付きの parsePatch。

/**
 * Parse a unified diff string into hunks, with LRU caching.
 */
// 統一差分を文字列からハンクに分解し、LRU キャッシュに結果を保持する。
// 【補足】統一差分（unified diff）= `@@ -10,3 +10,4 @@` の見出しと +/- 行で変更を表す一般的な形式。
// diff ライブラリの parsePatch で解析し、ハンクを持つ最初のパッチだけを使う（1 ファイル分の表示前提）。
// キャッシュキーは差分文字列そのもの。失敗結果（空配列）もキャッシュするので同じ壊れた差分を何度も解析しない。
export function getHunksFromDiffString(diffContent: string): Hunk[] {
  const cached = PARSE_CACHE.get(diffContent);
  if (cached) return cached;

  let hunks: Hunk[] = [];
  try {
    const patches = parsePatch(diffContent);
    // SVN-style diffs may produce multiple patches (first with no hunks).
    // SVN 形式の差分では複数のパッチに分かれ、最初のパッチにハンクがないことがある。
    for (const patch of patches) {
      if (patch.hunks && patch.hunks.length > 0) {
        hunks = patch.hunks as Hunk[];
        break;
      }
    }
  } catch {
    // Malformed or truncated diff strings (e.g. from a corrupted transcript
    // restored via /resume) can cause parsePatch() to throw.  Return an empty
    // array so callers fall back gracefully instead of crashing the UI.
    // /resume で読み込んだ破損履歴など、不正な差分や途中で欠けた差分を parsePatch() が処理すると例外になる場合がある。
    // 空配列を返し、呼び出し元が画面を落とさず代替表示へ移れるようにする。
    hunks = [];
  }

  PARSE_CACHE.set(diffContent, hunks);
  return hunks;
}

// ---------------------------------------------------------------------------
// Utility: clear caches (for testing)
// ---------------------------------------------------------------------------
// テスト用にキャッシュを消去する補助処理

export function clearDiffRenderCache(): void {
  HUNK_CACHE.clear();
  FILE_CACHE.clear();
  PARSE_CACHE.clear();
}
