/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Splits a run of formatted markdown tokens into per-block chunks so that a
 * streaming response does not re-measure the whole document on every delta.
 *
 * Background: `MarkdownDisplay` used to concatenate every non-code, non-table
 * token into one giant ANSI string and hand it to a single `<Text>`. Because
 * `setTextNodeValue` marks a text node dirty whenever its content changes
 * (`ink/dom.ts`), that one node was re-measured and re-wrapped in full on
 * every delta — the dominant cost in streaming profiles (`isWide`,
 * `stringWidth`, `wrap-ansi`).
 *
 * Two caches live here:
 *   1. `formatToken` results, keyed by token identity. The streaming lexer
 *      reuses the same token objects for its stable prefix, so a `WeakMap`
 *      is exactly the "has this block settled" predicate.
 *   2. Nothing else. Chunk strings are rebuilt every call; that is cheap
 *      memcpy compared to per-grapheme width measurement, and any cache
 *      keyed on run position is unsound while a table or fenced block is
 *      still materializing.
 *
 * Chunk boundaries obey three constraints, all load-bearing:
 *   - a cut must land on `\n`, so per-line wrapping is unchanged;
 *   - a cut must land on a part boundary, so a chalk span that crosses a
 *     newline (`**bold\nmore**`) is never split open;
 *   - a chunk must span at least `MARKDOWN_CHUNK_MIN_LINES` lines, measured
 *     in lines rather than characters so ANSI-dense content does not shatter
 *     into hundreds of tiny nodes.
 */
// 書式付きの Markdown トークンをブロック単位のチャンクに分け、応答の断片が届くたびに文書全体を計測し直さずに済むようにする。
// 従来はコードと表以外を一つの巨大な ANSI 文字列として一つの Text に渡し、内容の変更で setTextNodeValue がノードを変更扱いにするたび、全体の幅計測と折り返しが発生していた。
// 計測では isWide、stringWidth、wrap-ansi が主な負荷だった。
// キャッシュするのは formatToken の結果だけ。
// 字句解析器が確定済みの先頭部分には同じトークンを使うため、WeakMap で識別できる。
// チャンク文字列は毎回組み立てる。
// 書記素ごとの幅計測より単純なコピーの方が軽く、表やコードフェンスの確定前は位置に基づくキャッシュも正しくない。
// 分割点は行ごとの折り返しを保つ改行、かつ複数行にまたがる chalk の装飾を分断しない要素境界に限る。
// また各チャンクを最低 MARKDOWN_CHUNK_MIN_LINES 行とし、ANSI コードが多くても小さなノードが大量にできないよう文字数ではなく行数で測る。

// 【補足】このファイルの役割: ui/utils/MarkdownDisplay.tsx（モデル応答の Markdown を端末に描画する
// コンポーネント）から呼ばれ、コード・表以外の部分を「16 行以上ずつの文字列チャンク」に分ける。
// 各チャンクは別々の Ink の <Text> ノードになるので、ストリーミングで末尾が伸びても、
// 確定済みの前半チャンクは文字列が変わらず再計測（幅計算・折り返し）されない。
// 例: 200 行の応答に 1 行追記されたとき、従来は 200 行分を再計測していたが、今は末尾チャンク分だけで済む。

import chalk from 'chalk';
import type { Token, Tokens } from 'marked';
import { formatToken } from './markdownTokenizer.js';
import { themeManager } from '../themes/theme-manager.js';

/**
 * Minimum lines per settled chunk. Larger means fewer yoga nodes but a bigger
 * streaming tail to re-measure; this constant is the rollback lever if node
 * count ever regresses long-history scenarios.
 */
// 確定済みチャンクの最小行数。
// 大きくすると Yoga ノードは減るが、受信中に再計測する末尾は大きくなる。
// 長い履歴でノード数が問題になったら、この定数で調整を戻せる。
export const MARKDOWN_CHUNK_MIN_LINES = 16;

// 【補足】1 トークン分の整形済み文字列（ANSI カラー付き）と、その中の改行数。
interface FormattedPart {
  text: string;
  lines: number;
}

// 【補足】MarkdownDisplay.tsx のコンポーネントごとに 1 つ保持するキャッシュ。
// themeToken と chalkLevel（色の出力レベル）は、キャッシュ作成時の配色を覚えておき変化を検知するためのもの。
export interface MarkdownChunkCache {
  formatted: WeakMap<Token, FormattedPart>;
  themeToken: unknown;
  chalkLevel: number;
}

export function createMarkdownChunkCache(): MarkdownChunkCache {
  return {
    formatted: new WeakMap(),
    themeToken: undefined,
    chalkLevel: -1,
  };
}

function countLines(text: string): number {
  let lines = 0;
  let index = text.indexOf('\n');
  while (index !== -1) {
    lines++;
    index = text.indexOf('\n', index + 1);
  }
  return lines;
}

/**
 * Drop every cached format result when the colors they were produced with
 * are no longer current. `getSemanticColors()` returns a per-theme cached
 * object, so identity is a sound change signal.
 */
// 書式を決めた配色が現在の配色と異なれば、整形結果のキャッシュをすべて捨てる。
// getSemanticColors() はテーマ別にキャッシュしたオブジェクトを返すため、参照が変われば配色が変わったと判断できる。
function ensureCacheFresh(cache: MarkdownChunkCache): void {
  const themeToken: unknown = themeManager.getSemanticColors();
  const chalkLevel = chalk.level;
  if (cache.themeToken !== themeToken || cache.chalkLevel !== chalkLevel) {
    cache.formatted = new WeakMap();
    cache.themeToken = themeToken;
    cache.chalkLevel = chalkLevel;
  }
}

// 【補足】トークンオブジェクトをキーに整形結果をキャッシュする。WeakMap なので、トークンが
// 不要になれば（応答が置き換わるなど）エントリも自動的に GC される。
function cachedPart(
  token: Token,
  cache: MarkdownChunkCache,
  format: () => string,
): FormattedPart {
  const hit = cache.formatted.get(token);
  if (hit) return hit;
  const text = format();
  const part: FormattedPart = { text, lines: countLines(text) };
  cache.formatted.set(token, part);
  return part;
}

/**
 * Formatted pieces for one top-level token.
 *
 * A `list` is expanded into one piece per item. `marked` represents an entire
 * list as a single top-level token, and long lists are common in assistant
 * replies — without this expansion they would offer no cut point at all. The
 * per-item calls mirror `formatToken`'s own list branch exactly, so the
 * concatenation is byte-identical to formatting the list as a whole.
 *
 * `blockquote` is deliberately not expanded: its bar prefix is applied per
 * rendered line, not per inner token, so splitting it would not be
 * byte-identical.
 */
// 最上位トークン一つに対応する整形済みの部分列。
// marked では一覧全体が一つのトークンで、アシスタントの長い一覧を途中で分割できなくなるため、項目ごとに分ける。
// formatToken の一覧の分岐と同じ呼び方にして、連結結果が一括整形とバイト単位で一致するようにする。
// 一方、引用の縦線は内部トークンではなく表示行ごとに付けるため、blockquote は分けない。
function appendPartsForToken(
  token: Token,
  cache: MarkdownChunkCache,
  out: FormattedPart[],
): void {
  if (token.type === 'list') {
    const list = token as Tokens.List;
    const start = (list.start as number) || 1;
    for (let index = 0; index < list.items.length; index++) {
      const item = list.items[index];
      out.push(
        cachedPart(item, cache, () =>
          formatToken(item, 0, list.ordered ? start + index : null, list),
        ),
      );
    }
    return;
  }
  out.push(cachedPart(token, cache, () => formatToken(token)));
}

/**
 * Build the `<Text>` payloads for one contiguous run of non-code, non-table
 * tokens.
 *
 * Equivalent, row for row, to rendering `parts.join('')` with leading and
 * trailing newlines trimmed inside a single `<Text wrap="wrap">`: every cut
 * removes exactly one newline, and the column layout that stacks the chunks
 * puts that line break back.
 */
// コードでも表でもない連続したトークン用に Text の内容を作る。
// 一つの折り返す Text に、parts.join('') の先頭と末尾の改行を取り除いて描く場合と行ごとに一致する。
// 分割のたびに改行をちょうど一つ取り除き、チャンクを縦に重ねるレイアウトで同じ改行が戻るため。
export function buildMarkdownChunks(
  tokens: Token[],
  cache: MarkdownChunkCache,
): string[] {
  ensureCacheFresh(cache);

  const parts: FormattedPart[] = [];
  for (const token of tokens) {
    appendPartsForToken(token, cache, parts);
  }

  // 【補足】手順:
  // 1. 各パーツを連結して 1 本の文字列にし、各パーツの終端位置と累積行数を bounds に記録する（＝切ってよい候補位置）。
  // 2. 先頭・末尾の改行を除いた範囲 [start, end) を対象にする。
  // 3. 候補位置のうち「直前が改行」かつ「前回の切れ目から 16 行以上」のところで切り、その改行 1 文字は捨てる。
  // 4. 残りを最後のチャンクにする。
  let text = '';
  let lineTotal = 0;
  const bounds: Array<{ offset: number; lines: number }> = [];
  for (const part of parts) {
    text += part.text;
    lineTotal += part.lines;
    bounds.push({ offset: text.length, lines: lineTotal });
  }

  // Same trim as the original single-<Text> path: leading and trailing blank
  // lines never contributed rows.
  // 従来の単一 Text と同じく先頭と末尾の空行を除く。
  // これらは表示行の数に含まれていなかった。
  let start = 0;
  while (start < text.length && text.charCodeAt(start) === 10) start++;
  let end = text.length;
  while (end > start && text.charCodeAt(end - 1) === 10) end--;
  if (start >= end) return [];

  const chunks: string[] = [];
  let chunkStart = start;
  let chunkStartLines = 0;
  for (const bound of bounds) {
    if (bound.offset <= chunkStart || bound.offset >= end) continue;
    // Cut only on a line break, so wrapping stays line-local.
    // 折り返しが行の内側で完結するよう、改行位置でのみ切る。
    if (text.charCodeAt(bound.offset - 1) !== 10) continue;
    if (bound.lines - chunkStartLines < MARKDOWN_CHUNK_MIN_LINES) continue;
    chunks.push(text.slice(chunkStart, bound.offset - 1));
    chunkStart = bound.offset;
    chunkStartLines = bound.lines;
  }
  // Cuts require offset < end, so the tail is always non-empty; the guard is
  // defensive only. An empty <Text> measures as zero rows, which would break
  // the row-for-row equivalence above.
  // 分割位置は終端より前に限定するため、末尾部分は常に空でない。
  // この判定は念のためで、空の Text は高さ 0 行になり、前述の行単位の一致が崩れる。
  if (chunkStart < end) chunks.push(text.slice(chunkStart, end));
  return chunks;
}
