/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

// 【補足】このファイルの役割: Text 要素の textWrap スタイルに従い、文字列を指定幅（端末のセル数）に収める。
// 'wrap' / 'wrap-trim' は wrapAnsi.ts で折り返し、'truncate*' は末尾・中央・先頭のいずれかを '…' に置き換えて切り詰める。
// 主な呼び出し元:
// - packages/harness/cli/src/ink/dom.ts（テキストノードの寸法計測時）
// - packages/harness/cli/src/ink/render-node-to-output.ts（描画時に幅を超えるテキストを折り返す）
// - packages/harness/cli/src/ink/render-border.ts（枠線内テキストの切り詰めに truncate() を直接使う）
// - packages/harness/cli/src/ui/components/WorkflowPanel.tsx
// 【補足】ANSI の色指定が入った文字列でも装飾を保ったまま切れるよう、切り出しには stubs/sliceAnsi.ts を使う。
import sliceAnsi from './stubs/sliceAnsi.js';
import stripAnsi from 'strip-ansi';
import { stringWidth } from './stringWidth.js';
import { getGraphemeSegmenter } from './stubs/intl.js';
import type { Styles } from './styles.js';
import { wrapAnsi } from './wrapAnsi.js';

const ELLIPSIS = '…';

// 【補足】すべて ASCII（0x7F 以下）なら「文字数 = 表示幅」とみなせるため、高速パスの判定に使う。
function isAscii(text: string): boolean {
  for (let index = 0; index < text.length; index++) {
    if (text.charCodeAt(index) > 0x7f) return false;
  }
  return true;
}

// 【補足】ANSI を除いたテキストについて、書記素（grapheme）の境界となる文字インデックスの一覧を返す（先頭 0 を含む）。
// 例: 'aあ' → [0, 1, 2]。絵文字の途中など書記素の内部で切らないための候補位置として使う。
function visibleGraphemeBoundaries(plainText: string): number[] {
  const boundaries = [0];

  for (const { index, segment } of getGraphemeSegmenter().segment(plainText)) {
    boundaries.push(index + segment.length);
  }

  return boundaries;
}

// 【補足】書記素境界の中から、表示幅が targetColumn に合う位置を二分探索（binary search）で求める。
// - edge='start': 幅が targetColumn 以上になる最初の境界（切り出しの開始位置。全角文字を半分に割らないよう後ろ側に寄せる）
// - edge='end'  : 幅が targetColumn 以下になる最後の境界（切り出しの終了位置。はみ出さないよう前側に寄せる）
// 先頭から各境界までの幅を毎回 stringWidth(sliceAnsi(...)) で測るので、探索回数は O(log n) に抑えている。
function visibleIndexAtColumn(
  text: string,
  boundaries: number[],
  targetColumn: number,
  edge: 'start' | 'end',
): number {
  let low = 0;
  let high = boundaries.length - 1;
  let result = edge === 'start' ? (boundaries.at(-1) ?? 0) : 0;

  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const visibleIndex = boundaries[mid];
    const width = stringWidth(sliceAnsi(text, 0, visibleIndex));

    if (edge === 'start') {
      if (width >= targetColumn) {
        result = visibleIndex;
        high = mid - 1;
      } else {
        low = mid + 1;
      }
    } else if (width <= targetColumn) {
      result = visibleIndex;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }

  return result;
}

// 【補足】表示列 [start, end) の範囲を、全角文字や絵文字を途中で割らずに切り出す。
function sliceFit(text: string, start: number, end: number): string {
  // ANSI escape bytes are ASCII, so a fully-ASCII raw string is also plain
  // ASCII. Test the raw text first to skip stripAnsi on the common path.
  // ANSI のエスケープも ASCII のバイトなので、生の文字列がすべて ASCII なら装飾を除いたテキストも ASCII になる。
  // よく通る経路で stripAnsi を省くため先に生テキストを調べる。
  if (isAscii(text)) {
    return sliceAnsi(text, start, end);
  }

  const boundaries = visibleGraphemeBoundaries(stripAnsi(text));
  const visibleStart = visibleIndexAtColumn(text, boundaries, start, 'start');
  const visibleEnd = visibleIndexAtColumn(text, boundaries, end, 'end');

  if (visibleStart >= visibleEnd) return '';
  return sliceAnsi(text, visibleStart, visibleEnd);
}

// 【補足】text を columns 列に収まるよう切り詰める。省略記号 '…' 自体が 1 列を使うので、残り columns - 1 列に本文を収める。
// - 'end'   : 'abcdefgh', 6 → 'abcde…'
// - 'start' : 'abcdefgh', 6 → '…defgh'
// - 'middle': 'abcdefgh', 6 → 'abc…gh'（前半 floor(columns/2) 列 + '…' + 後半）
export function truncate(
  text: string,
  columns: number,
  position: 'start' | 'middle' | 'end',
): string {
  if (columns < 1) return '';
  if (columns === 1) return ELLIPSIS;

  const length = stringWidth(text);
  if (length <= columns) return text;

  if (position === 'start') {
    return ELLIPSIS + sliceFit(text, length - columns + 1, length);
  }
  if (position === 'middle') {
    const half = Math.floor(columns / 2);
    return (
      sliceFit(text, 0, half) +
      ELLIPSIS +
      sliceFit(text, length - (columns - half) + 1, length)
    );
  }
  return sliceFit(text, 0, columns - 1) + ELLIPSIS;
}

export default function wrapText(
  text: string,
  maxWidth: number,
  wrapType: Styles['textWrap'],
): string {
  // Guard against non-positive or non-finite maxWidth — Yoga can produce
  // computed widths smaller than padding+border (negative), or pass NaN when
  // widthMode is Undefined. Bun.wrapAnsi (native) does not handle these and
  // would call String.prototype.repeat() with an invalid argument, causing a
  // RangeError.
  // maxWidth が 0 以下または有限でない値の場合に備える。
  // Yoga の計算幅から内余白と枠線を引くと負になることがあり、widthMode が Undefined の場合は NaN が渡ることもある。
  // ネイティブの Bun.wrapAnsi はこれらに対応せず、不正な引数で String.prototype.repeat() を呼んで RangeError を起こす。
  if (!(maxWidth > 0) || !Number.isFinite(maxWidth)) {
    return '';
  }

  // 【補足】hard: true は「幅を超える長い単語も強制的に分割する」指定、trim は行頭/行末の空白を削るかどうか。
  if (wrapType === 'wrap') {
    return wrapAnsi(text, maxWidth, {
      trim: false,
      hard: true,
    });
  }

  if (wrapType === 'wrap-trim') {
    return wrapAnsi(text, maxWidth, {
      trim: true,
      hard: true,
    });
  }

  // 【補足】`wrapType!` の `!` は非 null アサーション。型上は undefined もありうるが、呼び出し側が値を渡す前提。
  // 'truncate' と 'truncate-end' は末尾を切る。それ以外（'end' / 'middle' 等）はここでは何もせずそのまま返す。
  if (wrapType!.startsWith('truncate')) {
    let position: 'end' | 'middle' | 'start' = 'end';

    if (wrapType === 'truncate-middle') {
      position = 'middle';
    }

    if (wrapType === 'truncate-start') {
      position = 'start';
    }

    return truncate(text, maxWidth, position);
  }

  return text;
}
