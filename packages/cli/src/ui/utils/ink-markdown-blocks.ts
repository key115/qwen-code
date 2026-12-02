/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ColumnAlign } from './TableRenderer.js';
import {
  CODE_FENCE_RE,
  isClosingCodeFence,
  splitMarkdownTableRow,
  TABLE_ROW_RE,
  TABLE_SEPARATOR_RE,
} from './pending-rendered-height.js';

// 【補足】このファイルの役割: Ink（React で端末 UI を描く仕組み）向けの Markdown 表示のため、
// テキストを行単位で走査して「ブロック」（コード/数式フェンス、表、引用、見出し、リスト、水平線、通常テキスト）
// に区切る簡易パーサー。完全な Markdown パーサーではなく、ストリーミング中（応答の途中）でも
// 行ごとに安定して描画できることを優先している。
// 呼び出し元: packages/cli/src/ui/utils/MarkdownDisplay.tsx（ブロックごとの描画）、
// packages/cli/src/services/display-translation-mod.ts など。

// 【補足】各ブロック種別の行判定用の正規表現:
// MATH_FENCE_RE: `$$` 単独行（数式ブロックの開始/終了）、HEADING_RE: `#`〜`####` の見出し、
// UNORDERED_ITEM_RE / ORDERED_ITEM_RE: 箇条書き（- * +）と番号付きリスト（1.）、
// TASK_RE: リスト本文先頭の `[ ]`/`[x]` チェックボックス、RULE_RE: 水平線（--- など）、QUOTE_RE: 引用（>）。
const MATH_FENCE_RE = /^ *\$\$ *$/;
const HEADING_RE = /^ *(#{1,4}) +(.*)/;
const UNORDERED_ITEM_RE = /^([ \t]*)([-*+]) +(.*)/;
const ORDERED_ITEM_RE = /^([ \t]*)(\d+)\. +(.*)/;
const TASK_RE = /^\[([ xX])\]\s+(.*)$/;
const RULE_RE = /^ *([-*_] *){3,} *$/;
const QUOTE_RE = /^ *> ?(.*)$/;

type Fence =
  | { kind: 'code'; content: string[]; info: string }
  | { kind: 'math'; content: string[] };

interface Table {
  kind: 'table';
  headers: string[];
  rows: string[][];
  aligns: ColumnAlign[];
}

// 【補足】パーサーが返すブロックの型。`{ index } & (A | B | ...)` は交差型とユニオン型の組み合わせで、
// 「どの種類のブロックも index を持ち、kind によって残りのプロパティが変わる」ことを表す。
// index はそのブロックが確定した（または始まった）行番号。table の frontier はストリーミング中の
// 未完の表（まだ行が増えうる）であることを示す。
type InkMarkdownBlock = { index: number } & (
  | Fence
  | (Table & { frontier: boolean })
  | { kind: 'text'; text: string; tableFallback?: boolean }
  | { kind: 'quote'; text: string }
  | { kind: 'heading'; text: string; level: number }
  | {
      kind: 'list';
      text: string;
      marker: string;
      ordered: boolean;
      indentation: number;
      checked?: boolean;
    }
  | { kind: 'rule' }
);

// 【補足】下の parseInkMarkdownBlocks() について。`function*` はジェネレーター関数で、`yield` するたびにブロックを 1 つ返す（Java の Iterator を
// 簡潔に書ける構文に近い）。呼び出し側は for...of で順に受け取る。
// - lines: 描画対象テキストを行に分けたもの
// - renderVisualBlocks: false のときは表・数式・引用・チェックボックスを特別扱いせず素朴に扱う
// - isPending: ストリーミング中（まだ続きが来る）かどうか。最終行の未完成な表の行を保留するのに使う
// 処理: フェンス内ならその終端まで蓄積 → フェンス開始判定 → 表の開始/継続/終了判定 →
// それ以外の行を水平線・引用・見出し・リスト・テキストに分類して yield する。

/** The block boundaries used to feed Ink's inline renderer. （Ink のインラインレンダラーに渡すためのブロック境界を求める） */
export function* parseInkMarkdownBlocks(
  lines: readonly string[],
  renderVisualBlocks: boolean,
  isPending = false,
): Generator<InkMarkdownBlock> {
  let fence: Fence | undefined;
  let codeDelimiter = '';
  let table: Table | undefined;

  for (const [index, line] of lines.entries()) {
    const codeMatch = CODE_FENCE_RE.exec(line);
    const mathMatch = MATH_FENCE_RE.test(line);
    if (fence) {
      const closed =
        fence.kind === 'code'
          ? isClosingCodeFence(codeMatch, codeDelimiter)
          : mathMatch;
      if (closed) {
        yield { ...fence, index };
        fence = undefined;
      } else {
        fence.content.push(line);
      }
      continue;
    }
    // A fenced block can interrupt a visual table without closing it.
    // フェンスブロックは、視覚的な表（表として描画中の表）を閉じずに割り込むことができる。
    if (codeMatch) {
      codeDelimiter = codeMatch[1];
      fence = { kind: 'code', info: codeMatch[2], content: [] };
      continue;
    }
    if (renderVisualBlocks && mathMatch) {
      fence = { kind: 'math', content: [] };
      continue;
    }

    if (renderVisualBlocks) {
      const row = TABLE_ROW_RE.exec(line);
      // 【補足】表の処理: ヘッダー行の次の行が区切り行（|---|:---:|）で列数が一致したら表を開始し、
      // 区切り行からは各列の寄せ（: の位置で left/center/right）を読み取る。以降の行はデータ行として
      // 列数をヘッダーに合わせて（不足は空文字で埋め、超過は切り捨てて）追加し、表でない行が来たら表を確定する。
      if (table) {
        if (TABLE_SEPARATOR_RE.test(line)) {
          table.aligns = splitMarkdownTableRow(line)
            .filter((cell) => cell.length > 0)
            .map((cell) =>
              cell.startsWith(':') && cell.endsWith(':')
                ? 'center'
                : cell.endsWith(':')
                  ? 'right'
                  : 'left',
            );
          continue;
        }
        const cells = row ? splitMarkdownTableRow(row[1]) : undefined;
        if (
          isPending &&
          index === lines.length - 1 &&
          /^\s*\|/.test(line) &&
          (!cells || cells.length < table.headers.length)
        ) {
          // Hold an incomplete frontier row until it has all its columns.
          // 最前線（ストリーミング中の最終行）にある未完成の行は、全列がそろうまで保留する。
          continue;
        }
        if (cells) {
          const columns = table.headers.length;
          while (cells.length < columns) cells.push('');
          table.rows.push(cells.slice(0, columns));
          continue;
        }
        if (table.rows.length) yield { ...table, index, frontier: false };
        table = undefined;
        if (line.trim())
          yield { kind: 'text', text: line, index, tableFallback: true };
        continue;
      }
      if (row) {
        const headers = splitMarkdownTableRow(row[1]);
        const separator = lines[index + 1] ?? '';
        if (
          TABLE_SEPARATOR_RE.test(separator) &&
          splitMarkdownTableRow(separator).filter((cell) => cell.length > 0)
            .length === headers.length
        ) {
          table = { kind: 'table', headers, rows: [], aligns: [] };
        } else {
          yield { kind: 'text', text: line, index, tableFallback: true };
        }
        continue;
      }
    }

    const quote = renderVisualBlocks ? QUOTE_RE.exec(line) : null;
    const heading = HEADING_RE.exec(line);
    const unordered = UNORDERED_ITEM_RE.exec(line);
    const item = unordered ?? ORDERED_ITEM_RE.exec(line);
    if (RULE_RE.test(line)) {
      yield { kind: 'rule', index };
    } else if (quote) {
      yield { kind: 'quote', index, text: quote[1] };
    } else if (heading) {
      yield {
        kind: 'heading',
        index,
        level: heading[1].length,
        text: heading[2],
      };
    } else if (item) {
      const task = renderVisualBlocks ? TASK_RE.exec(item[3]) : null;
      yield {
        kind: 'list',
        index,
        text: task ? task[2] : item[3],
        marker: item[2],
        indentation: item[1].length,
        ordered: !unordered,
        checked: task ? task[1].toLowerCase() === 'x' : undefined,
      };
    } else {
      yield { kind: 'text', index, text: line };
    }
  }

  if (fence) yield { ...fence, index: lines.length };
  // Wait for a complete row so the live table can choose its layout on first render.
  // 完全な行がそろうまで待つことで、表示中の表が最初の描画でレイアウト（列幅等）を決められるようにする。
  // 【補足】末尾まで閉じられなかったフェンスや表も、最後に yield して途中状態のまま描画できるようにしている。
  if (table?.rows.length)
    yield { ...table, index: lines.length, frontier: true };
}
