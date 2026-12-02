/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import stripAnsi from 'strip-ansi';
import ansiRegex from 'ansi-regex';
import { stripVTControlCharacters } from 'node:util';
import stringWidth from 'string-width';

// 【補足】このファイルの役割: TUI 全体で使うテキスト処理の共通ユーティリティ。
// - Unicode 対応の文字操作（コードポイント分割 toCodePoints / cpLen / cpSlice）
// - ターミナル上の表示幅（全角=2 セル等）の計算とキャッシュ（getCachedStringWidth）、
//   幅に合わせた切り詰め（clipToWidth / truncateToWidth）、表示行数での切り出し（sliceTextByVisualHeight）
// - 信頼できない文字列の無害化（ANSI エスケープ・制御文字・双方向制御文字の除去/エスケープ）
// - API キー等の機密情報の伏せ字化（sanitizeSensitiveText）
// 約 100 のファイルから import される基盤モジュール（例: packages/cli/src/ui/components/shared/
// text-buffer.ts、ToolMessage.tsx、HistoryItemDisplay.tsx）。

/**
 * Calculates the maximum *visual* width (terminal cells) of a multi-line
 * ASCII art string. Uses `string-width` semantics via `getCachedStringWidth`
 * so CJK fullwidth characters count as 2 cells and emoji are sized
 * correctly — `.length` would undercount these and let oversized art slip
 * past the width budget that `pickAsciiArtTier` applies.
 *
 * 日本語
 * 複数行の ASCII アートの最大「表示」幅（ターミナルのセル数）を計算する。
 * `getCachedStringWidth` 経由で `string-width` の規則を使うので、CJK の全角文字は 2 セル、
 * 絵文字も正しい幅で数えられる。`.length` ではこれらを少なく数えてしまい、
 * `pickAsciiArtTier` が適用する幅の予算を大きすぎるアートがすり抜けてしまう。
 * @param asciiArt The ASCII art string. （ASCII アートの文字列）
 * @returns The widest line's terminal-cell width. （最も幅の広い行のセル数）
 */
export const getAsciiArtWidth = (asciiArt: string): number => {
  if (!asciiArt) {
    return 0;
  }
  const lines = asciiArt.split('\n');
  return Math.max(...lines.map((line) => getCachedStringWidth(line)));
};

/*
 * -------------------------------------------------------------------------
 *  Unicode‑aware helpers (work at the code‑point level rather than UTF‑16
 *  code units so that surrogate‑pair emoji count as one "column".)
 *
 * 日本語
 * Unicode に対応する補助処理。UTF-16 コード単位ではなくコードポイント単位で扱い、サロゲートペアで表す絵文字を 1 列と数える。
 * ---------------------------------------------------------------------- */

// Cache for code points to reduce GC pressure
// GC（ガベージコレクション）の負荷を減らすための、コードポイント分割結果のキャッシュ。
// 【補足】1000 文字を超える文字列はキャッシュしない（メモリを食い過ぎないため）。
const codePointsCache = new Map<string, string[]>();
const MAX_STRING_LENGTH_TO_CACHE = 1000;

/** Max entries in each text cache before eviction （各テキストキャッシュで追い出しが始まる最大件数） */
export const TEXT_CACHE_MAX_ENTRIES = 500;

/**
 * Evict oldest entry if a cache reaches the soft cap.
 * Map iteration order is insertion order, so the first key is the oldest.
 *
 * 日本語
 * キャッシュが緩い上限に達したら最も古いエントリを追い出す。
 * Map の反復順は挿入順なので、先頭のキーが最も古い。
 * 【補足】<K, V> はジェネリクス（Java の <K, V> と同様）。取得時に順序を更新しないので
 * LRU ではなく FIFO（先入れ先出し）的な追い出しになる。
 */
function evictOldestTextCacheEntry<K, V>(cache: Map<K, V>): void {
  if (cache.size >= TEXT_CACHE_MAX_ENTRIES) {
    const firstKey = cache.keys().next().value;
    if (firstKey !== undefined) {
      cache.delete(firstKey);
    }
  }
}

// 【補足】文字列をコードポイント（Unicode の文字番号）単位の配列に分割する。JS の文字列は UTF-16 で、
// 絵文字などは 2 コード単位（サロゲートペア）になるため、str.split('') だと壊れる。
// Array.from(str) はコードポイント単位で分割する。テキスト入力バッファのカーソル移動等で多用される。
export function toCodePoints(str: string): string[] {
  // ASCII fast path - check if all chars are ASCII (0-127)
  // ASCII の高速経路: 全文字が ASCII（0〜127）かを確認する（ASCII ならキャッシュ不要で split で十分）。
  let isAscii = true;
  for (let i = 0; i < str.length; i++) {
    if (str.charCodeAt(i) > 127) {
      isAscii = false;
      break;
    }
  }
  if (isAscii) {
    return str.split('');
  }

  // Cache short strings
  // 短い文字列はキャッシュする。
  if (str.length <= MAX_STRING_LENGTH_TO_CACHE) {
    const cached = codePointsCache.get(str);
    if (cached) {
      return cached;
    }
  }

  const result = Array.from(str);

  // Cache result (bounded; oldest entry evicted at the cap)
  // 結果をキャッシュする（上限付き。上限に達したら最も古いエントリを追い出す）。
  // 【補足】キャッシュした配列は呼び出し側と共有されるので、呼び出し側で変更してはならない。
  if (str.length <= MAX_STRING_LENGTH_TO_CACHE) {
    evictOldestTextCacheEntry(codePointsCache);
    codePointsCache.set(str, result);
  }

  return result;
}

// 【補足】コードポイント単位の長さ（絵文字 1 つ = 1）。str.length は UTF-16 単位なので異なる。
export function cpLen(str: string): number {
  return toCodePoints(str).length;
}

export function cpSlice(str: string, start: number, end?: number): string {
  // Slice by code‑point indices and re‑join.
  //
  // 日本語
  // コードポイントの位置で切り出して再結合する。
  const arr = toCodePoints(str).slice(start, end);
  return arr.join('');
}

/**
 * Strip characters that can break terminal rendering.
 *
 * Uses Node.js built-in stripVTControlCharacters to handle VT sequences,
 * then filters remaining control characters that can disrupt display.
 *
 * Characters stripped:
 * - ANSI escape sequences (via strip-ansi)
 * - VT control sequences (via Node.js util.stripVTControlCharacters)
 * - C0 control chars (0x00-0x1F) except TAB/CR/LF which are handled elsewhere
 * - C1 control chars (0x80-0x9F) that can cause display issues
 *
 * Characters preserved:
 * - All printable Unicode including emojis
 * - DEL (0x7F) - handled functionally by applyOperations, not a display issue
 * - TAB (0x09) - needed for pasted tab-separated data (e.g. from spreadsheets)
 * - CR/LF (0x0D/0x0A) - needed for line breaks
 *
 * 日本語
 * ターミナルの描画を壊し得る文字を取り除く。
 *
 * Node.js 組み込みの stripVTControlCharacters で VT シーケンスを処理し、その後、表示を乱し得る
 * 残りの制御文字を除去する。
 *
 * 除去する文字:
 * - ANSI エスケープシーケンス（strip-ansi による）
 * - VT 制御シーケンス（Node.js の util.stripVTControlCharacters による）
 * - C0 制御文字（0x00〜0x1F）。ただし別の場所で扱う TAB/CR/LF は除く
 * - 表示の問題を起こし得る C1 制御文字（0x80〜0x9F）
 *
 * 保持する文字:
 * - 絵文字を含む、表示可能なすべての Unicode
 * - DEL（0x7F）: applyOperations が機能的に処理し、表示上の問題にはならない
 * - TAB（0x09）: 貼り付けたタブ区切りデータ（例: 表計算ソフトから）に必要
 * - CR/LF（0x0D/0x0A）: 改行に必要
 * 【補足】ユーザー入力（貼り付け含む）をテキストバッファに入れる前の無害化（shared/text-buffer.ts）や、
 * 拡張機能の情報など外部由来の文字列を表示する前の無害化に使われる。
 */
export function stripUnsafeCharacters(str: string): string {
  const strippedAnsi = stripAnsi(str);
  const strippedVT = stripVTControlCharacters(strippedAnsi);

  return toCodePoints(strippedVT)
    .filter((char) => {
      const code = char.codePointAt(0);
      if (code === undefined) return false;

      // Preserve TAB/CR/LF for line handling and pasted tabular data
      // 行の処理と貼り付けた表形式データのため、TAB/CR/LF は保持する。
      if (code === 0x09 || code === 0x0a || code === 0x0d) return true;

      // Remove C0 control chars (except CR/LF) that can break display
      // Examples: BELL(0x07) makes noise, BS(0x08) moves cursor, VT(0x0B), FF(0x0C)
      // 表示を壊し得る C0 制御文字（CR/LF を除く）を除去する。
      // 例: BELL(0x07) は音が鳴る、BS(0x08) はカーソルを動かす、VT(0x0B)、FF(0x0C)。
      if (code >= 0x00 && code <= 0x1f) return false;

      // Remove C1 control chars (0x80-0x9f) - legacy 8-bit control codes
      // C1 制御文字（0x80〜0x9f。旧来の 8 ビット制御コード）を除去する。
      if (code >= 0x80 && code <= 0x9f) return false;

      // Preserve DEL (0x7f) - it's handled functionally by applyOperations as backspace
      // and doesn't cause rendering issues when displayed
      // DEL（0x7f）は保持する。applyOperations がバックスペースとして機能的に処理し、
      // 表示されても描画の問題は起こさない。

      // Preserve all other characters including Unicode/emojis
      // Unicode や絵文字を含む、その他の文字はすべて保持する。
      return true;
    })
    .join('');
}

// String width caching for performance optimization
// 性能最適化のための文字列幅のキャッシュ。
const stringWidthCache = new Map<string, number>();

/**
 * Cached version of stringWidth function for better performance.
 * Bounded with oldest-entry eviction so long sessions cannot grow it
 * without limit.
 *
 * 日本語
 * 性能向上のため、stringWidth 関数をキャッシュ付きにしたもの。
 * 最も古いエントリを追い出す上限付きなので、長いセッションでも無制限に増えない。
 * 【補足】stringWidth は「ターミナル上で何セル占めるか」を返す（全角=2、結合文字=0 等）。
 * 描画のたびに大量に呼ばれるため、キャッシュの効果が大きい。
 */
export const getCachedStringWidth = (str: string): number => {
  // ASCII printable chars have width 1
  // ASCII の表示可能文字は幅 1（文字数がそのまま幅になる）。
  if (/^[\x20-\x7E]*$/.test(str)) {
    return str.length;
  }

  if (str.length > MAX_STRING_LENGTH_TO_CACHE) {
    return stringWidth(str);
  }

  if (stringWidthCache.has(str)) {
    return stringWidthCache.get(str)!;
  }

  const width = stringWidth(str);
  evictOldestTextCacheEntry(stringWidthCache);
  stringWidthCache.set(str, width);

  return width;
};

const graphemeSegmenter = new Intl.Segmenter(undefined, {
  granularity: 'grapheme',
});

/**
 * The first `maxWidth` display columns of `text`, with no ellipsis.
 * Grapheme- and width-aware (via `getCachedStringWidth`) so CJK text — two
 * cells per character — is bounded correctly, and a double-width cell that
 * would straddle the budget is dropped whole. For the case where the clipped
 * text is followed by something that owns the next column.
 *
 * 日本語
 * `text` の先頭から `maxWidth` 表示列分を返す（省略記号は付けない）。
 * 書記素（grapheme）単位かつ幅を考慮（`getCachedStringWidth` 経由）するので、1 文字 2 セルの
 * CJK テキストも正しく制限でき、予算の境界をまたぐ全角セルは丸ごと落とす。
 * 切り詰めたテキストの直後に、次の列を占める何かが続く場合に使う。
 */
export function clipToWidth(text: string, maxWidth: number): string {
  if (maxWidth <= 0) {
    return '';
  }
  if (getCachedStringWidth(text) <= maxWidth) {
    return text;
  }
  let width = 0;
  let result = '';
  for (const { segment } of graphemeSegmenter.segment(text)) {
    const segmentWidth = getCachedStringWidth(segment);
    if (width + segmentWidth > maxWidth) {
      break;
    }
    result += segment;
    width += segmentWidth;
  }
  return result;
}

/**
 * Truncate text to a display width (terminal cells), appending an ellipsis
 * when clipped. The clip is `clipToWidth` against the budget the ellipsis
 * leaves, so the boundary rule lives in exactly one place. Returns an empty
 * string when even the ellipsis would overflow the budget.
 *
 * 日本語
 * テキストを表示幅（ターミナルのセル数）に切り詰め、切った場合は省略記号（…）を付ける。
 * 切り詰めは、省略記号の分を差し引いた予算に対する `clipToWidth` で行うので、境界の規則は
 * 1 か所だけにある。省略記号すら予算からはみ出す場合は空文字を返す。
 * 【補足】'…' は幅 1 なので、空文字になるのは maxWidth <= 0 のときだけ。
 */
export function truncateToWidth(text: string, maxWidth: number): string {
  if (maxWidth <= 0) {
    return '';
  }
  if (getCachedStringWidth(text) <= maxWidth) {
    return text;
  }
  const ellipsis = '…';
  const budget = Math.max(0, maxWidth - getCachedStringWidth(ellipsis));
  return `${clipToWidth(text, budget)}${ellipsis}`;
}

// 【補足】sliceTextByVisualHeight の戻り値: 表示するテキストと、隠した表示行数。
export interface VisualHeightSlice {
  text: string;
  hiddenLinesCount: number;
}

// 【補足】minHeight: 最低行数、reservedRows: ヘッダー/フッター用に予約する行数、
// overflowDirection: はみ出した時にどちら側を捨てるか（'top' は先頭を捨てて末尾を残す）。
interface SliceTextByVisualHeightOptions {
  minHeight?: number;
  reservedRows?: number;
  overflowDirection?: 'top' | 'bottom';
}

/**
 * Bounds text by terminal visual rows before it reaches Ink/Yoga layout.
 *
 * Explicit newlines and soft wraps caused by narrow terminals both count as
 * visual rows. `overflowDirection: "top"` keeps the newest tail, which is
 * useful for streaming logs; `"bottom"` keeps the beginning, which is useful
 * for task prompts.
 *
 * 日本語
 * Ink/Yoga のレイアウトに渡す前に、ターミナル上の表示行数でテキストを制限する。
 *
 * 明示的な改行と、狭いターミナルで起きるソフト折り返しの両方を表示行として数える。
 * `overflowDirection: "top"` は最新の末尾を残す（ストリーミングのログに便利）。
 * `"bottom"` は先頭を残す（タスクのプロンプトに便利）。
 * 【補足】処理: コードポイントごとに幅を足し、幅を超えたら（または '\n' で）行を確定する。
 * 'top' では最新 N 行だけを保持するスライド窓、'bottom' では最初の N 行だけを保持する。
 * 収まる場合は元の text をそのまま返す。maxHeight が undefined なら制限しない。
 */
export function sliceTextByVisualHeight(
  text: string,
  maxHeight: number | undefined,
  maxWidth: number,
  options: SliceTextByVisualHeightOptions = {},
): VisualHeightSlice {
  if (maxHeight === undefined) {
    return { text, hiddenLinesCount: 0 };
  }

  const targetMaxHeight = Math.max(
    Math.round(maxHeight),
    options.minHeight ?? 1,
  );
  const visibleContentHeight = Math.max(
    1,
    targetMaxHeight - (options.reservedRows ?? 0),
  );
  const visualWidth = Math.max(1, Math.floor(maxWidth));
  const overflowDirection = options.overflowDirection ?? 'top';
  const visibleLines: string[] = [];
  let visualLineCount = 0;
  let currentLine = '';
  let currentLineWidth = 0;

  const appendVisibleLine = (line: string) => {
    visualLineCount += 1;

    if (overflowDirection === 'bottom') {
      if (visibleLines.length < visibleContentHeight) {
        visibleLines.push(line);
      }
      return;
    }

    visibleLines.push(line);
    if (visibleLines.length > visibleContentHeight) {
      visibleLines.shift();
    }
  };

  const flushCurrentLine = () => {
    appendVisibleLine(currentLine);
    currentLine = '';
    currentLineWidth = 0;
  };

  for (const char of toCodePoints(text)) {
    if (char === '\n') {
      flushCurrentLine();
      continue;
    }

    const charWidth = Math.max(getCachedStringWidth(char), 1);
    if (currentLineWidth > 0 && currentLineWidth + charWidth > visualWidth) {
      flushCurrentLine();
    }

    currentLine += char;
    currentLineWidth += charWidth;
  }

  flushCurrentLine();

  // Compare against `visibleContentHeight`, not `targetMaxHeight`: when a
  // caller asks us to reserve rows for a separate footer/header (e.g. the
  // "...N task lines hidden..." line), the budget for the actual content is
  // `visibleContentHeight` and exceeding it must still trigger truncation.
  //
  // 日本語
  // `targetMaxHeight` ではなく `visibleContentHeight` と比較する。呼び出し側が別のフッター/ヘッダー
  // （例: "...N task lines hidden..." の行）のために行を予約するよう求めた場合、実際の内容に使える
  // 予算は `visibleContentHeight` であり、それを超えたら切り詰めが発生しなければならない。
  if (visualLineCount <= visibleContentHeight) {
    return { text, hiddenLinesCount: 0 };
  }

  return {
    text: visibleLines.join('\n'),
    hiddenLinesCount: visualLineCount - visibleContentHeight,
  };
}

/**
 * Clear the string width cache
 *
 * 日本語
 * 文字列幅のキャッシュを消去する。
 */
export const clearStringWidthCache = (): void => {
  stringWidthCache.clear();
};

/**
 * Report current sizes of the module-level text caches.
 * @internal — only used in tests to verify cache bounds.
 * （モジュールレベルのテキストキャッシュの現在の件数を報告する。キャッシュの上限を検証する
 * テストでのみ使う内部用関数。）
 */
export const __getTextUtilsCacheSizes = (): {
  codePoints: number;
  stringWidth: number;
} => ({
  codePoints: codePointsCache.size,
  stringWidth: stringWidthCache.size,
});

// 【補足】ANSI エスケープシーケンスに一致するグローバル（g フラグ付き）正規表現。
// g 付き正規表現は lastIndex という状態を持つので、使い回す際は注意が必要（下の escapeAnsiCtrlCodes 参照）。
const regex = ansiRegex();

// Bare C0 control bytes (plus DEL / C1) that `escapeAnsiCtrlCodes` (ansi-regex)
// leaves untouched because they carry no ESC prefix — BEL \x07, BS \x08,
// VT \x0b, FF \x0c, CR \x0d, SO \x0e, SI \x0f, etc. TAB (\x09) and LF (\x0a)
// are intentionally preserved: they legitimately structure multi-line output.
//
// 日本語
// ESC プレフィックスを持たないため `escapeAnsiCtrlCodes`（ansi-regex）が手を付けない、単独の
// C0 制御バイト（および DEL / C1）— BEL \x07、BS \x08、VT \x0b、FF \x0c、CR \x0d、SO \x0e、
// SI \x0f など。TAB（\x09）と LF（\x0a）は意図的に残す。複数行の出力を正当に構成するため。
// eslint-disable-next-line no-control-regex
const BARE_C0_CONTROL_CHARS_REGEX = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;

// Unicode bidirectional override / isolate characters (the "Trojan Source"
// attack class, CVE-2021-42572) that can visually reorder rendered text.
// 描画されたテキストの見た目の並び順を入れ替え得る、Unicode の双方向（bidi）オーバーライド/
// アイソレート文字（「Trojan Source」攻撃の類、CVE-2021-42572）。
const BIDI_OVERRIDE_CHARS_REGEX = /[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/**
 * Full sanitization for raw, untrusted text about to be rendered into a
 * terminal `<Text>` (e.g. tool output in the Ctrl+O transcript, or a caught
 * error message). Three passes: (1) neutralize ESC-prefixed ANSI sequences
 * (alt-screen exit, OSC 52 clipboard, …); (2) strip bare C0/C1 control bytes
 * ansi-regex misses, keeping only TAB/LF; (3) strip bidi override/isolate chars
 * (Trojan Source). Single source of truth so every render site stays aligned.
 *
 * 日本語
 * ターミナルの `<Text>` に描画しようとしている、生の信頼できないテキスト（例: Ctrl+O の
 * トランスクリプト内のツール出力や、捕捉したエラーメッセージ）を完全に無害化する。3 段階:
 * (1) ESC で始まる ANSI シーケンス（代替スクリーンの終了、OSC 52 のクリップボード操作など）を
 * 無力化（エスケープ表記に変換）、(2) ansi-regex が見逃す単独の C0/C1 制御バイトを除去
 * （TAB/LF だけ残す）、(3) 双方向オーバーライド/アイソレート文字を除去（Trojan Source 対策）。
 * すべての描画箇所の挙動を揃えるため、唯一の正しい実装としてここに置く。
 */
export function sanitizeTerminalText(value: string): string {
  return escapeAnsiCtrlCodes(value)
    .replace(BARE_C0_CONTROL_CHARS_REGEX, '')
    .replace(BIDI_OVERRIDE_CHARS_REGEX, '');
}

/**
 * `stripUnsafeCharacters` for a run that must paint as one physical row (a
 * completion hint or badge): the same ANSI/VT/C0/C1 strip, then the bidi
 * override/isolate range (Trojan Source) goes too, and the TAB/CR/LF that
 * sanitizer keeps for pasted data flatten to single spaces — a surviving
 * newline paints a second row the caller's width budget never charged.
 *
 * 日本語
 * 1 つの物理行として描画しなければならない文字列（補完のヒントやバッジ）向けの
 * `stripUnsafeCharacters`。同じ ANSI/VT/C0/C1 の除去に加え、双方向オーバーライド/アイソレートの
 * 範囲（Trojan Source）も除去し、あちらの無害化処理が貼り付けデータのために残す TAB/CR/LF は
 * 1 つの空白にまとめる。改行が残ると、呼び出し側の幅予算が想定していない 2 行目が描画されてしまう。
 */
export function sanitizeTerminalLine(value: string): string {
  return stripUnsafeCharacters(value)
    .replace(BIDI_OVERRIDE_CHARS_REGEX, '')
    .replace(/[\t\r\n]+/g, ' ');
}

/* Recursively traverses a JSON-like structure (objects, arrays, primitives)
 * and escapes all ANSI control characters found in any string values.
 *
 * This function is designed to be robust, handling deeply nested objects and
 * arrays. It applies a regex-based replacement to all string values to
 * safely escape control characters.
 *
 * To optimize performance, this function uses a "copy-on-write" strategy.
 * It avoids allocating new objects or arrays if no nested string values
 * required escaping, returning the original object reference in such cases.
 *
 * 日本語
 * JSON 風の構造（オブジェクト・配列・プリミティブ）を再帰的にたどり、文字列値に含まれる
 * すべての ANSI 制御文字をエスケープする。
 *
 * この関数は堅牢になるよう作られており、深くネストしたオブジェクトや配列も扱える。
 * すべての文字列値に正規表現ベースの置換を適用し、制御文字を安全にエスケープする
 * （例: ESC 文字を "\u001b" という目に見える 6 文字の表記に変える）。
 *
 * 性能を最適化するため、「コピーオンライト（copy-on-write）」戦略を使う。ネストした文字列値に
 * エスケープが必要なかった場合は新しいオブジェクトや配列を確保せず、元のオブジェクト参照を返す。
 * 【補足】data と mimeType（image/...）を持つオブジェクト（インライン画像）は、base64 データを
 * 走査するコストを避けるためそのまま返す。
 *
 * @param obj The JSON-like value (object, array, string, etc.) to traverse. （たどる JSON 風の値）
 * @returns A new value with all nested string fields escaped, or the
 * original `obj` reference if no changes were necessary.
 * （ネストした文字列フィールドをすべてエスケープした新しい値。変更が不要なら元の `obj` の参照）
 */
export function escapeAnsiCtrlCodes<T>(obj: T): T {
  if (typeof obj === 'string') {
    if (obj.search(regex) === -1) {
      return obj; // No changes return original string（変更がなければ元の文字列を返す。）
    }

    regex.lastIndex = 0; // needed for global regex （g フラグ付き正規表現では検索位置のリセットが必要）
    return obj.replace(regex, (match) =>
      JSON.stringify(match).slice(1, -1),
    ) as T;
  }

  if (obj === null || typeof obj !== 'object') {
    return obj;
  }

  const record = obj as Record<string, unknown>;
  if (
    !Array.isArray(obj) &&
    typeof record['data'] === 'string' &&
    typeof record['mimeType'] === 'string' &&
    record['mimeType'].toLowerCase().startsWith('image/')
  ) {
    return obj;
  }

  if (Array.isArray(obj)) {
    let newArr: unknown[] | null = null;

    for (let i = 0; i < obj.length; i++) {
      const value = obj[i];
      const escapedValue = escapeAnsiCtrlCodes(value);
      if (escapedValue !== value) {
        if (newArr === null) {
          newArr = [...obj];
        }
        newArr[i] = escapedValue;
      }
    }
    return (newArr !== null ? newArr : obj) as T;
  }

  let newObj: T | null = null;
  const keys = Object.keys(obj);

  for (const key of keys) {
    const value = (obj as Record<string, unknown>)[key];
    const escapedValue = escapeAnsiCtrlCodes(value);

    if (escapedValue !== value) {
      if (newObj === null) {
        newObj = { ...obj };
      }
      (newObj as Record<string, unknown>)[key] = escapedValue;
    }
  }

  return newObj !== null ? newObj : obj;
}

/**
 * Patterns that may indicate sensitive information like API keys, tokens, passwords.
 *
 * 日本語
 * API キー、トークン、パスワードなどの機密情報を示す可能性のあるパターン。
 * 【補足】replacement の `$1` は正規表現の 1 番目のキャプチャグループ（"api_key=" などの前置部分）
 * を残し、値の部分だけを伏せ字にするための置換記法。
 */
const SENSITIVE_PATTERNS: Array<{ pattern: RegExp; replacement: string }> = [
  // API keys with common prefixes
  // よくある接頭辞を持つ API キー
  {
    pattern: /(sk-[a-zA-Z0-9]{20,})/g,
    replacement: 'sk-***REDACTED***',
  },
  {
    pattern: /(api[_-]?key[_-]?[=:]\s*)[a-zA-Z0-9_-]{20,}/gi,
    replacement: '$1***REDACTED***',
  },
  // Bearer tokens
  // Bearer トークン
  {
    pattern: /(Bearer\s+)[a-zA-Z0-9._-]+/gi,
    replacement: '$1***REDACTED***',
  },
  // Generic tokens
  // 一般的なトークン
  {
    pattern: /(token[_-]?[=:]\s*)[a-zA-Z0-9._-]{10,}/gi,
    replacement: '$1***REDACTED***',
  },
  // Passwords in connection strings or assignments
  // 接続文字列や代入式中のパスワード
  {
    pattern: /(password[_-]?[=:]\s*)[^\s]+/gi,
    replacement: '$1***REDACTED***',
  },
  {
    pattern: /(pwd[_-]?[=:]\s*)[^\s]+/gi,
    replacement: '$1***REDACTED***',
  },
  // AWS keys
  // AWS のアクセスキー
  {
    pattern: /(AKIA[A-Z0-9]{16})/g,
    replacement: '***REDACTED***',
  },
  // Generic secret patterns
  // 一般的なシークレットのパターン
  {
    pattern: /(secret[_-]?[=:]\s*)[a-zA-Z0-9._-]{10,}/gi,
    replacement: '$1***REDACTED***',
  },
];

/**
 * Sanitizes text by redacting potentially sensitive information like API keys,
 * tokens, and passwords. Also truncates long text to a maximum length.
 *
 * 日本語
 * API キー、トークン、パスワードなどの機密情報になり得る部分を伏せ字にしてテキストを無害化する。
 * また、長いテキストは最大長に切り詰める。
 * 【補足】フックでブロックされたプロンプトの表示（components/HistoryItemDisplay.tsx、
 * opentui/event-adapter.ts）で使われる。切り詰めは UTF-16 単位で行う。
 *
 * @param text The text to sanitize （無害化するテキスト）
 * @param maxLength Maximum length of the output text (default: 200) （出力テキストの最大長。既定 200）
 * @returns Sanitized and truncated text （無害化・切り詰め済みのテキスト）
 */
export function sanitizeSensitiveText(
  text: string,
  maxLength: number = 200,
): string {
  let result = text;

  // Apply each sensitive pattern replacement
  // 各機密パターンの置換を順に適用する。
  for (const { pattern, replacement } of SENSITIVE_PATTERNS) {
    result = result.replace(pattern, replacement);
  }

  // Truncate if too long
  // 長すぎれば切り詰める（3 文字以下の上限では "..." を付ける余地が無いので単純に切る）。
  if (result.length > maxLength) {
    if (maxLength <= 3) {
      return result.slice(0, maxLength);
    }
    return result.slice(0, maxLength - 3) + '...';
  }

  return result;
}

// Match standalone C0 controls (incl. TAB/CR/LF/BEL/BS), DEL, and C1 controls.
// `escapeAnsiCtrlCodes` only neutralizes multi-byte ANSI sequences; raw single
// bytes like `\n`, `\r`, BEL, BS slip past it and can still break layouts or
// inject terminal effects when rendered as part of a git-supplied filename.
// The Unicode bidi embedding/isolate controls (U+202A–202E, U+2066–2069) are
// also stripped so a crafted filename can't visually spoof its extension.
//
// 日本語
// 単独の C0 制御文字（TAB/CR/LF/BEL/BS を含む）、DEL、C1 制御文字に一致する。
// `escapeAnsiCtrlCodes` は複数バイトの ANSI シーケンスしか無力化しないので、`\n`、`\r`、BEL、BS の
// ような生の単独バイトはすり抜け、git が返したファイル名の一部として描画されるとレイアウトを壊したり
// ターミナルに効果を注入したりし得る。Unicode の双方向埋め込み/アイソレート制御
// （U+202A–202E、U+2066–2069）も除去し、細工したファイル名が拡張子を見た目で偽装できないようにする。
// 【補足】実際には除去ではなく、escapeControlChar で "\n" などの目に見える表記に置き換える。
/* eslint-disable no-control-regex */
const FILENAME_CONTROL_CHARS_REGEX =
  /[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g;
/* eslint-enable no-control-regex */

// Same as FILENAME_CONTROL_CHARS_REGEX minus `\n` (row separator) and `\t`
// (benign indentation), which multi-line display treats as layout.
// FILENAME_CONTROL_CHARS_REGEX から `\n`（行区切り）と `\t`（無害なインデント）を除いたもの。
// 複数行表示ではこれらをレイアウトとして扱うため。
/* eslint-disable no-control-regex */
const MULTILINE_CONTROL_CHARS_REGEX =
  /[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g;
/* eslint-enable no-control-regex */

// 【補足】制御文字 1 文字を、目に見えるエスケープ表記（"\\n" や "\\u0007" など）に変換する。
// String.replace の置換関数として渡される。
function escapeControlChar(ch: string): string {
  switch (ch) {
    case '\b':
      return '\\b';
    case '\t':
      return '\\t';
    case '\n':
      return '\\n';
    case '\f':
      return '\\f';
    case '\r':
      return '\\r';
    default: {
      // DEL (0x7F) and C1 controls (0x80-0x9F) are returned as raw bytes by
      // JSON.stringify, which is exactly what we are trying to keep out of
      // rendered output. Hand-roll the \uXXXX escape so every matched code
      // point becomes printable.
      // DEL（0x7F）と C1 制御文字（0x80〜0x9F）は JSON.stringify では生のバイトのまま返るが、
      // それこそ描画出力から締め出したいもの。一致したすべてのコードポイントが表示可能になるよう、
      // \uXXXX 形式のエスケープを自前で組み立てる。
      const code = ch.charCodeAt(0);
      return `\\u${code.toString(16).padStart(4, '0')}`;
    }
  }
}

/**
 * Make a git-supplied filename safe to drop into a TUI text node or a
 * stdout / log line. Strips both multi-byte ANSI sequences (via
 * `escapeAnsiCtrlCodes`) and bare control bytes that git happily round-trips
 * through `-z` paths but which would otherwise inject color resets, cursor
 * moves, BEL, or layout-breaking newlines into the rendered output.
 *
 * Use this anywhere a path from `fetchGitDiff`, `fetchGitDiffHunks`, or a
 * file-history backup is rendered to the user.
 *
 * 日本語
 * git が返したファイル名を、TUI のテキストノードや stdout / ログの行に安全に入れられるようにする。
 * 複数バイトの ANSI シーケンス（`escapeAnsiCtrlCodes` による）と、単独の制御バイトの両方を
 * 処理する。後者は git が `-z` のパスで素直にそのまま返すが、放置すると描画出力に色のリセット、
 * カーソル移動、BEL、レイアウトを壊す改行を注入してしまう。
 *
 * `fetchGitDiff`、`fetchGitDiffHunks`、またはファイル履歴のバックアップから得たパスを
 * ユーザーに表示する箇所ではどこでもこれを使うこと。
 */
export function sanitizeFilenameForDisplay(name: string): string {
  return escapeAnsiCtrlCodes(name).replace(
    FILENAME_CONTROL_CHARS_REGEX,
    escapeControlChar,
  );
}

/**
 * Make untrusted multi-line text (e.g. model-generated file contents) safe to
 * render in the TUI while preserving its line structure: neutralizes
 * multi-byte ANSI/VT sequences (via `escapeAnsiCtrlCodes`), then escapes the
 * remaining bare control bytes — BEL, BS, CR, DEL, C1, the 8-bit CSI — as
 * inert, visible text. `\n` and `\t` pass through untouched.
 *
 * 日本語
 * 信頼できない複数行テキスト（例: モデルが生成したファイル内容）を、行構造を保ったまま TUI で
 * 安全に描画できるようにする。複数バイトの ANSI/VT シーケンスを（`escapeAnsiCtrlCodes` で）
 * 無力化し、残った単独の制御バイト — BEL、BS、CR、DEL、C1、8 ビットの CSI — を無害で目に見える
 * テキストにエスケープする。`\n` と `\t` はそのまま通す。
 */
export function sanitizeMultilineForDisplay(text: string): string {
  return escapeAnsiCtrlCodes(text).replace(
    MULTILINE_CONTROL_CHARS_REGEX,
    escapeControlChar,
  );
}
