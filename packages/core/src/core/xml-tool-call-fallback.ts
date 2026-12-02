/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Part } from '@google/genai';
import { Lexer, type Token } from 'marked';

// 【補足】このファイルの役割: 一部のモデル（例: 非常に長いコンテキストでの qwen3.8-max-preview）が、
// 構造化された tool_calls ではなく本文テキストに XML 風のツール呼び出しを書いてしまう場合に、
// それを検出して functionCall パートへ復元する「フォールバック」処理（#8003）。
// 対応する 2 つの方言（dialect）:
//   <invoke name="tool"><parameter name="p">値</parameter></invoke>
//   <function=tool><parameter=p>値</parameter></function>
// 呼び出し元: packages/core/src/core/llm-chat.ts（ストリーム終了時、ツール呼び出しが無く finish_reason があり、
// 本文に XML 呼び出しが含まれる場合に containsXmlToolCalls → tryRecoverXmlToolCalls の順で呼ぶ）。
// 最大の難所は「誤検出を防ぐこと」: モデルがツール呼び出しの書式を説明しているだけの箇所
// （コードフェンス ```、<example> タグ、HTML コメント、インデントされたコードブロック、別ツールの引数値の中に
// 引用された呼び出し）を実行してしまうと危険なため、テキストの構造（anatomy）を一度だけ解析して
// これらの「文書化領域」を区間（Span = [開始, 終了) のオフセット組）として求め、その中の呼び出しを除外する。
// 計算量にも注意しており、モデル出力の長さは上限が無いので、二乗オーダーの再走査を避ける設計になっている。

// 【補足】呼び出しブロック全体に一致する（緩い）正規表現。グループ: [1] invoke の name、[2] invoke の本体、
// [3] function= の名前、[4] function の本体。`*?` は最短一致（lazy）。
const TOOL_CALL_PATTERN =
  /<invoke\s+name=["']([^"']+)["']>([\s\S]*?)<\/invoke>|<function=([^\s<>]+)>([\s\S]*?)<\/function>/g;
// 【補足】パラメーター要素に一致する正規表現。グループ: [1] name="…" 形式の名前、[2] parameter=… 形式の名前、[3] 値。
const PARAMETER_PATTERN =
  /<parameter(?:\s+name=["']([^"']+)["']|=([^\s<>]+))>([\s\S]*?)<\/parameter>/g;

// marked's inline lexer is quadratic on unterminated emphasis runs and
// nothing upstream bounds a model turn's length: measured on this build, a
// `'*a '.repeat(n)` run after one example marker costs 238ms at 2k units,
// 794ms at 4k, 3.0s at 8k and 11.7s at 16k (~64KB) — a synchronous stall
// inside a streaming turn. Past this size the lexer pass is skipped and
// example detection degrades to the regex-only tag scan.
// marked（Markdown パーサー）のインライン字句解析器は、閉じられていない強調記号の連続に対して二乗オーダーになり、
// しかも上流にはモデルのターンの長さを制限するものが無い: このビルドでの実測では、example マーカー 1 つの後に
// `'*a '.repeat(n)` が続くと、2k 単位で 238ms、4k で 794ms、8k で 3.0 秒、16k（約 64KB）で 11.7 秒かかる —
// ストリーミング中のターン内で同期的に固まってしまう。このサイズを超えたら字句解析を省略し、
// example の検出は正規表現だけのタグ走査に格下げする。
const MAX_LEXER_SCAN_LENGTH = 64 * 1024;

// 【補足】復元したツール呼び出し（ツール名と引数）。外部に返す形。
export interface ExtractedToolCall {
  name: string;
  args: Record<string, unknown>;
}

// 【補足】内部用。テキスト上の位置（start / end）と、消費したパラメーター要素の区間も持つ。
// `interface A extends B` はインターフェースの継承（Java と同様）。
interface ToolCallBlock extends ExtractedToolCall {
  start: number;
  end: number;
  parameterSpans: Array<[number, number]>;
}

// 【補足】テキスト上の半開区間 [start, end)。タプル型で表している。
type Span = [number, number];

/**
 * Detects whether text contains XML-style tool call patterns.
 *
 * 日本語
 * テキストに XML 風のツール呼び出しパターンが含まれているかを判定する（安価な事前チェック）。
 */
export function containsXmlToolCalls(text: string): boolean {
  TOOL_CALL_PATTERN.lastIndex = 0;
  return TOOL_CALL_PATTERN.test(text);
}

/**
 * Decodes the five predefined XML entities in a parameter value so
 * recovered args match the literal text the model intended. Models
 * emitting this dialect commonly escape `<`/`&` inside code payloads;
 * without decoding, an `edit` old_string never matches the file and a
 * `write_file` content writes literal `&lt;` into the user's source.
 * `&amp;` is decoded last so `&amp;lt;` correctly becomes `&lt;`.
 *
 * 日本語
 * パラメーター値に含まれる 5 つの定義済み XML 実体参照をデコードし、復元した引数がモデルの意図した
 * 文字どおりのテキストと一致するようにする。この方言を出力するモデルは、コードのペイロード中の
 * `<` / `&` をエスケープすることが多い。デコードしないと、`edit` の old_string がファイルに一致せず、
 * `write_file` の内容がユーザーのソースに `&lt;` をそのまま書き込んでしまう。
 * `&amp;` は最後にデコードするので、`&amp;lt;` は正しく `&lt;` になる。
 */
function decodeXmlEntities(value: string): string {
  if (!value.includes('&')) return value;
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/**
 * Parses a raw parameter value. Only values that look like structured JSON
 * (objects or arrays) are parsed; scalar strings are preserved as-is to
 * avoid coercing e.g. a file named "null" or a string port "8080".
 *
 * 日本語
 * パラメーターの生の値を解析する。構造化された JSON（オブジェクトか配列）に見える値だけを解析し、
 * スカラーの文字列はそのまま残す。例えば "null" という名前のファイルや、文字列のポート "8080" を
 * 別の型に変換してしまわないようにするため。
 */
function parseParameterValue(value: string): unknown {
  const trimmed = value.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return value;
    }
  }
  return value;
}

/**
 * Strips a single newline immediately after the open tag and immediately
 * before the close tag — the convention this XML dialect follows — while
 * preserving the remaining whitespace that tools treat as significant (e.g.
 * the indentation that makes an `edit` old_string unique). A blanket trim
 * corrupted such arguments. See #8003.
 *
 * 日本語
 * 開始タグの直後と終了タグの直前にある改行を 1 つずつだけ取り除く — この XML 方言の慣習 —
 * 一方で、ツールが意味を持つものとして扱う残りの空白（例: `edit` の old_string を一意にしている
 * インデント）は保持する。一律に trim すると、そうした引数が壊れていた。#8003 を参照。
 */
function stripDelimitingNewlines(value: string): string {
  let result = value;
  if (result.startsWith('\n')) {
    result = result.slice(1);
  }
  if (result.endsWith('\n')) {
    result = result.slice(0, -1);
  }
  return result;
}

/**
 * Sorts and merges spans into an ordered, disjoint sequence. Every consumer
 * of the span model relies on that property, so it is restored once, here,
 * rather than being re-established by each derivation.
 *
 * 日本語
 * 区間を並べ替えて統合し、順序付きで互いに重ならない列にする。区間モデルを使うすべての処理が
 * この性質に依存しているので、各導出処理でそれぞれ作り直すのではなく、ここで一度だけ整える。
 * 【補足】例: [[5,8],[1,3],[2,4]] → [[1,4],[5,8]]。
 */
function mergeSpans(spans: Span[]): Span[] {
  const sorted = [...spans].sort(([startA], [startB]) => startA - startB);
  const merged: Span[] = [];
  for (const span of sorted) {
    const last = merged[merged.length - 1];
    if (last && span[0] <= last[1]) {
      last[1] = Math.max(last[1], span[1]);
    } else {
      merged.push([span[0], span[1]]);
    }
  }
  return merged;
}

/**
 * Returns true when `index` falls inside one of `spans`. The spans are
 * ordered and disjoint, so this is a binary search rather than the linear
 * scan every guard used to run for itself.
 *
 * 日本語
 * `index` が `spans` のいずれかの内側にあれば true を返す。区間は順序付きで重ならないので、
 * 以前は各ガードがそれぞれ行っていた線形走査ではなく、二分探索で判定する。
 * 【補足】`(low + high) >> 1` はビットシフトによる 2 での切り捨て除算（整数の中央値）。
 */
function spanContains(
  spans: ReadonlyArray<readonly [number, number]>,
  index: number,
): boolean {
  let low = 0;
  let high = spans.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    const [start, end] = spans[middle];
    if (index < start) {
      high = middle - 1;
    } else if (index >= end) {
      low = middle + 1;
    } else {
      return true;
    }
  }
  return false;
}

/**
 * Returns `text` between `from` and `to` with `ranges` removed. The ranges
 * must be sorted by start; an overlap is trimmed, not double-counted.
 *
 * 日本語
 * `text` の `from` から `to` までのうち、`ranges` を取り除いた部分を返す。範囲は開始位置で
 * 並べ替えられている必要がある。重なりは切り詰められ、二重に数えられることはない。
 */
function textOutside(
  text: string,
  ranges: ReadonlyArray<readonly [number, number]>,
  from = 0,
  to = text.length,
): string {
  let result = '';
  let cursor = from;
  for (const [start, end] of ranges) {
    if (end <= cursor) continue;
    if (start > cursor) result += text.slice(cursor, start);
    cursor = Math.max(cursor, end);
  }
  return result + text.slice(cursor, to);
}

// 【補足】Markdown のコードフェンス行（先頭 0〜3 個の空白の後に ``` か ~~~ が 3 つ以上）に一致する。
// グループ [1] 区切り文字の連続全体、[2] バッククォートの場合のみ値を持つ。
const FENCE_LINE_PATTERN = /^ {0,3}((`{3,})|~{3,})/;

// 【補足】開いているフェンスの区切り文字の種類と長さ（閉じるには同じ種類・同じ長さ以上が必要）。
interface FenceMark {
  delim: '`' | '~';
  len: number;
}

// 【補足】フェンス判定の結果をまとめた表。buildFenceTable() が作る。
interface FenceTable {
  /**
   * True when `index` falls inside an unclosed fenced code block, with the
   * same line-granular answers the per-query rescan gave: a position on a
   * fence line is inside the block that line opens or keeps open, except for
   * the offsets before the delimiter run.
   *
   * 日本語
   * `index` が閉じられていないフェンス付きコードブロックの内側にあれば true。問い合わせごとに
   * 再走査していた頃と同じ行単位の答えを返す: フェンス行上の位置は、その行が開く（または開いたまま保つ）
   * ブロックの内側とみなす。ただし区切り文字の連続より前のオフセットは除く。
   */
  insideFence(index: number): boolean;
}

/**
 * Builds the fence view of the turn once, left to right. Fence state is a
 * property of the whole text and of which lines are parameter data, so
 * deriving it per query (once per tag, once per block, once per comment
 * opener) made recovery quadratic in turn length. Keeping the per-line state
 * in a table makes every query a lookup, and keeps the rule that matters — a
 * fence is closed only by a run of the same delimiter at least as long as its
 * opener with nothing but whitespace after it — in one place.
 *
 * 日本語
 * ターンのフェンスの状態を、左から右へ一度だけ構築する。フェンスの状態はテキスト全体と、
 * どの行がパラメーターのデータかに依存する性質なので、問い合わせのたびに導出する
 * （タグごと、ブロックごと、コメント開始ごと）と、復元処理がターンの長さに対して二乗オーダーになっていた。
 * 行ごとの状態を表に持てば、すべての問い合わせは表の参照になり、肝心の規則 — フェンスを閉じられるのは、
 * 開始と同じ区切り文字で、開始以上の長さを持ち、後ろに空白しか無い連続だけ — も一箇所にまとまる。
 *
 * 【補足】openBefore[i] は「i 行目の直前の時点で開いているフェンス」（無ければ null）。
 * insideFence() は、行の開始オフセット starts を二分探索して該当行を見つけ、その行の途中の位置なら
 * 行頭からその位置までの部分文字列でフェンス行かどうかを調べ直す。
 * パラメーターのデータ行（isData）はファイルの中身なので、フェンスの開閉に数えない。
 */
function buildFenceTable({ lines, starts, isData }: LineIndex): FenceTable {
  const openBefore: Array<FenceMark | null> = new Array(lines.length);
  let open: FenceMark | null = null;
  for (let index = 0; index < lines.length; index++) {
    openBefore[index] = open;
    if (isData[index]) continue;
    const match = FENCE_LINE_PATTERN.exec(lines[index]);
    if (!match) continue;
    const delim = match[2] ? '`' : '~';
    const len = match[1].length;
    if (open === null) {
      open = { delim, len };
    } else if (
      open.delim === delim &&
      len >= open.len &&
      lines[index].slice(match[0].length).trim() === ''
    ) {
      open = null;
    }
  }
  return {
    insideFence(index: number): boolean {
      if (index <= 0) return false;
      let low = 0;
      let high = starts.length - 1;
      while (low < high) {
        const middle = (low + high + 1) >> 1;
        if (starts[middle] <= index) low = middle;
        else high = middle - 1;
      }
      const before = openBefore[low] !== null;
      if (isData[low]) return before;
      const column = index - starts[low];
      if (column === 0) return before;
      const partial = lines[low].slice(0, column);
      const match = FENCE_LINE_PATTERN.exec(partial);
      if (!match) return before;
      const mark = openBefore[low];
      const delim = match[2] ? '`' : '~';
      const len = match[1].length;
      if (
        mark !== null &&
        mark.delim === delim &&
        len >= mark.len &&
        partial.slice(match[0].length).trim() === ''
      ) {
        return false;
      }
      return true;
    },
  };
}

/**
 * Splits the turn into lines once. Every line-based derivation (fences,
 * comments, indented code) reads these arrays instead of re-slicing the
 * text, so the number of full-text passes no longer depends on how many
 * markers the turn mentions.
 *
 * 日本語
 * ターンを一度だけ行に分割する。行単位の導出処理（フェンス、コメント、インデントされたコード）はすべて、
 * テキストを切り出し直すのではなくこれらの配列を読むので、テキスト全体を走査する回数が、ターンが
 * 言及するマーカーの数に依存しなくなる。
 *
 * 【補足】lines: 各行の文字列、starts: 各行の先頭のオフセット、isData: その行の先頭がパラメーター値の中か。
 */
interface LineIndex {
  lines: string[];
  starts: number[];
  isData: boolean[];
}

// 【補足】LineIndex を作る。dataSpans（パラメーター値の区間、整列済み）を行の走査と並行して進めることで、
// 各行の先頭が値の中かどうかを線形時間で求める。
function buildLineIndex(text: string, dataSpans: Span[]): LineIndex {
  const lines = text.split('\n');
  const starts: number[] = new Array(lines.length);
  const isData: boolean[] = new Array(lines.length);
  let offset = 0;
  let spanIndex = 0;
  for (let index = 0; index < lines.length; index++) {
    starts[index] = offset;
    while (spanIndex < dataSpans.length && dataSpans[spanIndex][1] <= offset) {
      spanIndex++;
    }
    isData[index] =
      spanIndex < dataSpans.length && dataSpans[spanIndex][0] <= offset;
    offset += lines[index].length + 1;
  }
  return { lines, starts, isData };
}

/**
 * Documentation regions the fence and `<example>` guards cannot see: HTML
 * comments and CommonMark indented code blocks. A call there is shown to the
 * model, not emitted by it, so it must not dispatch. See #13492.
 *
 * Comments only open at the start of a line outside a fence and outside
 * parameter data, so a prose mention of the sequence stays prose and an
 * opener a value owns is data — whether or not the stream ever closed that
 * value. Indented code cannot interrupt a paragraph or a list item, so it
 * starts only after a blank line and, inside a list item, only past that
 * item's content column; like a fence, it cannot start inside parameter
 * data, which is a file's literal content rather than prose CommonMark
 * rules describe.
 *
 * 日本語
 * フェンスと `<example>` のガードでは捉えられない文書化領域: HTML コメントと CommonMark の
 * インデントされたコードブロック。そこにある呼び出しはモデルが「出力した」ものではなく「見せている」もの
 * なので、実行してはならない。#13492 を参照。
 *
 * コメントは、フェンスの外かつパラメーターのデータの外にある行頭でのみ開始する。そのため、文章中で
 * その文字列に言及しただけなら文章のままであり、値が持っている開始記号はデータである — ストリームが
 * その値を閉じたかどうかに関係なく。インデントされたコードは段落やリスト項目を中断できないので、
 * 空行の後でのみ始まり、リスト項目の中ではその項目の内容の桁位置より先でのみ始まる。フェンスと同様に、
 * パラメーターのデータの中では始まらない。それは CommonMark の規則が記述する文章ではなく、
 * ファイルの文字どおりの内容だからである。
 *
 * 【補足】引数: dataSpans = 閉じたパラメーター値の区間、openValueSpans = ストリームが閉じなかった値の区間。
 * 行ごとに 1) リスト項目の内容の桁位置を更新、2) 行頭の `<!--` ならコメント区間を登録（閉じが無ければ末尾まで）、
 * 3) 4 スペース／タブで始まり直前が空行（またはコード継続中）ならインデントコードとして登録、という処理をする。
 */
function computeDocumentationSpans(
  text: string,
  lines: LineIndex,
  dataSpans: Span[],
  openValueSpans: Span[],
  fences: FenceTable,
): Span[] {
  const spans: Span[] = [];
  // A terminator inside a value is data, not the end of the comment — whether
  // or not the stream closed that value. Filtering the terminator list once
  // keeps the per-opener search O(1) instead of rescanning the remainder of the
  // turn from every comment opener.
  // 値の中にある終端記号（-->）はデータであり、コメントの終わりではない — ストリームがその値を閉じたかに
  // 関係なく。終端記号の一覧を一度だけ絞り込んでおくことで、開始記号ごとの検索が O(1) になり、
  // コメントの開始記号のたびにターンの残りを再走査せずに済む。
  const terminators: number[] = [];
  for (let index = text.indexOf('-->'); index !== -1; ) {
    if (
      !spanContains(dataSpans, index) &&
      !spanContains(openValueSpans, index)
    ) {
      terminators.push(index);
    }
    index = text.indexOf('-->', index + 3);
  }
  let terminatorIndex = 0;
  let commentStart = -1;
  let inComment = false;
  let previousBlank = true;
  let inIndentedCode = false;
  let listContentIndent = -1;
  for (let lineIndex = 0; lineIndex < lines.lines.length; lineIndex++) {
    const line = lines.lines[lineIndex];
    const lineStart = lines.starts[lineIndex];
    const blank = line.trim() === '';
    const indent = line.length - line.trimStart().length;
    if (!inComment) {
      // 【補足】リスト項目（- * + や "1." "1)"）なら、その内容が始まる桁位置を記録する
      // （マーカー後の空白が 5 個以上なら CommonMark の規則で 1 個とみなす）。
      // リスト外の非空行で、その桁より浅いインデントが来たらリストを抜けたとみなす。
      const listItem = /^( {0,3})(?:[-*+]|\d{1,9}[.)])(\s+)/.exec(line);
      if (listItem) {
        const markerEnd = listItem[0].length - listItem[2].length;
        listContentIndent =
          markerEnd + (listItem[2].length >= 5 ? 1 : listItem[2].length);
      } else if (!blank && indent < listContentIndent) {
        listContentIndent = -1;
      }
      const open = /^ {0,3}<!--/.exec(line);
      const openerStart = open ? lineStart + open[0].length - 4 : -1;
      if (
        open &&
        !spanContains(dataSpans, openerStart) &&
        !fences.insideFence(openerStart)
      ) {
        // The scan starts at the opener itself so the abrupt-close forms
        // `<!-->` and `<!--->` — complete empty comments, whose terminator
        // overlaps the opener — close here instead of masking the whole
        // remainder of the turn.
        // 開始記号そのものの位置から走査を始めるので、終端記号が開始記号と重なる完結した空コメント
        // `<!-->` と `<!--->` は、ターンの残り全体を覆い隠すのではなく、ここで閉じる。
        while (
          terminatorIndex < terminators.length &&
          terminators[terminatorIndex] < openerStart
        ) {
          terminatorIndex++;
        }
        const close =
          terminatorIndex < terminators.length
            ? terminators[terminatorIndex]
            : -1;
        if (close !== -1) {
          spans.push([openerStart, close + 3]);
        } else if (
          // Unterminated, the region runs to end of turn. When the opener sits
          // in a value the stream never closed, that value is data, and
          // masking the remainder would veto genuine siblings in exactly the
          // truncated streams this fallback exists for. A terminated comment
          // stays masked whichever value owns it.
          // 閉じられていないなら、その領域はターンの終わりまで続く。開始記号がストリームが閉じなかった値の中に
          // ある場合、その値はデータであり、残りを覆い隠すと、まさにこのフォールバックが対象とする途中で
          // 切れたストリームにおいて、本物の兄弟の呼び出しを拒否してしまう。閉じられたコメントは、
          // どの値がそれを持っていても覆い隠されたままになる。
          !spanContains(openValueSpans, openerStart)
        ) {
          inComment = true;
          commentStart = openerStart;
        }
      } else if (
        /^(?: {4,}|\t)\S/.test(line) &&
        (inIndentedCode || previousBlank) &&
        !lines.isData[lineIndex] &&
        // A list item's lazy continuation is indented below its content column
        // + 4, which makes it a paragraph rather than an indented code block.
        // リスト項目の遅延継続行（lazy continuation）は内容の桁位置 + 4 より浅いインデントなので、
        // インデントされたコードブロックではなく段落になる。
        (listContentIndent < 0 ||
          /^\t/.test(line) ||
          indent >= listContentIndent + 4)
      ) {
        spans.push([lineStart, lineStart + line.length]);
        inIndentedCode = true;
      } else if (!blank) {
        inIndentedCode = false;
      }
    }
    previousBlank = blank;
  }
  if (inComment) spans.push([commentStart, text.length]);
  return spans;
}

/**
 * Returns the offset just past the end of the open tag at the start of a
 * matched block, or -1 when the block holds no unquoted `>`.
 *
 * Quote pairs determine the actual boundary. Compare it with the flat
 * matcher's boundary before trusting a matched call's attributes.
 *
 * 日本語
 * 一致したブロックの先頭にある開始タグの終わりの直後のオフセットを返す。引用符で囲まれていない `>` が
 * ブロックに無ければ -1。
 *
 * 実際の境界は引用符の対応で決まる。一致した呼び出しの属性を信用する前に、平坦な（正規表現の）
 * マッチャーが判断した境界と比較すること。
 */
function openTagEnd(block: string): number {
  let quote: string | null = null;
  for (let index = 0; index < block.length; index++) {
    const char = block[index];
    if (quote !== null) {
      if (char === quote) quote = null;
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === '>') {
      return index + 1;
    }
  }
  return -1;
}

// A parameter open tag the strict grammar can validate, matched at a fixed
// offset. PARAMETER_PATTERN is looser and also admits mixed quote characters.
// 厳密な文法で検証できるパラメーターの開始タグで、固定オフセットで照合する。PARAMETER_PATTERN の方が緩く、
// 開き・閉じで異なる引用符が混在するものも受け入れてしまう。
// 【補足】`y`（sticky）フラグは lastIndex の位置ちょうどからのみ照合する指定。`\1` で開き引用符と同じ文字で閉じることを要求する。
const PARAMETER_OPEN_TAG_PATTERN =
  /<parameter(?:\s+name=(["'])[^"']+\1|=[^\s<>"']+)>/y;

/**
 * Returns the value of a complete parameter element the strict grammar
 * validates, or null when the element is malformed or truncated. The flat
 * grammar admits mixed quote characters in a name, where the value boundary
 * cannot be trusted.
 *
 * 日本語
 * 厳密な文法で検証できる完全なパラメーター要素の値を返す。要素が不正、または途中で切れていれば null。
 * 平坦な文法は名前に異なる引用符の混在を許してしまい、その場合は値の境界を信用できない。
 */
function parameterValue(element: string): string | null {
  PARAMETER_OPEN_TAG_PATTERN.lastIndex = 0;
  if (
    !PARAMETER_OPEN_TAG_PATTERN.test(element) ||
    !element.endsWith('</parameter>')
  ) {
    return null;
  }
  return element.slice(openTagEnd(element), -'</parameter>'.length);
}

// A call open or close tag. The closer's dialect is captured so a closer can
// only pair with an opener of its own dialect.
// 呼び出しの開始タグまたは終了タグ。終了タグの方言をキャプチャしておき、終了タグが同じ方言の開始タグとしか
// 対にならないようにする。
const CALL_TAG_PATTERN =
  /<invoke\s+name=["'][^"']+["']>|<function=[^\s<>]+>|<\/(invoke|function)>/g;

// A parameter open or close tag. Quoted runs are admitted whole so a `>`
// inside an attribute value does not end the tag early.
// パラメーターの開始タグまたは終了タグ。引用符で囲まれた部分は丸ごと受け入れるので、属性値の中の `>` で
// タグが早く終わってしまうことはない。
const PARAMETER_TAG_PATTERN =
  /<\/?parameter(?=[\s=>])(?:[^>"']|"[^"]*"|'[^']*')*>/g;

// 【補足】<example> タグ関連の正規表現: 開始・終了の両方／開始のみ（自己終了 `<example/>` を除く。
// `(?<!\/)` は否定後読み）／終了のみ。
const EXAMPLE_TAG_PATTERN =
  /<\/?example(?=[\s/>])(?:[^>"']|"[^"]*"|'[^']*')*>/g;
const EXAMPLE_OPEN_TAG_PATTERN =
  /<example(?=[\s>])(?:[^>"']|"[^"]*"|'[^']*')*(?<!\/)>/g;
const EXAMPLE_CLOSE_TAG_PATTERN = /<\/example(?=[\s/>])/g;

// 【補足】パラメーター値の中に、開始・終了タグの対応が取れた完全な呼び出しが 1 つ以上含まれるか
// （スタックで方言ごとに対応を確認）。true なら、その値は「呼び出しを引用している」とみなす。
function hasBalancedQuotedCalls(value: string): boolean {
  const stack: string[] = [];
  let hasCall = false;
  let tag: RegExpExecArray | null;
  CALL_TAG_PATTERN.lastIndex = 0;
  while ((tag = CALL_TAG_PATTERN.exec(value)) !== null) {
    if (tag[1]) {
      if (stack.pop() !== tag[1]) return false;
      hasCall = true;
    } else {
      stack.push(tag[0].startsWith('<invoke') ? 'invoke' : 'function');
    }
  }
  return hasCall && stack.length === 0;
}

// 【補足】テキスト中のタグ 1 個分の情報（種類・開始位置・終了位置・方言）。kind で判別するユニオン型。
type ElementTag =
  | { kind: 'call-open'; index: number; end: number; dialect: string }
  | { kind: 'call-close'; index: number; end: number; dialect: string }
  | { kind: 'param-open'; index: number; end: number }
  | { kind: 'param-close'; index: number; end: number };

// 【補足】呼び出しタグとパラメータータグをそれぞれ正規表現で集め、出現位置順に 1 本の列へマージする
// （2 つの整列済み配列のマージ。マージソートの統合手順と同じ）。
function collectElementTags(text: string): ElementTag[] {
  const calls: ElementTag[] = [];
  const parameters: ElementTag[] = [];
  let match: RegExpExecArray | null;
  CALL_TAG_PATTERN.lastIndex = 0;
  while ((match = CALL_TAG_PATTERN.exec(text)) !== null) {
    const end = match.index + match[0].length;
    if (match[1]) {
      calls.push({
        kind: 'call-close',
        index: match.index,
        end,
        dialect: match[1],
      });
    } else {
      calls.push({
        kind: 'call-open',
        index: match.index,
        end,
        dialect: match[0].startsWith('<invoke') ? 'invoke' : 'function',
      });
    }
  }
  PARAMETER_TAG_PATTERN.lastIndex = 0;
  while ((match = PARAMETER_TAG_PATTERN.exec(text)) !== null) {
    parameters.push({
      kind: match[0].startsWith('</') ? 'param-close' : 'param-open',
      index: match.index,
      end: match.index + match[0].length,
    });
  }
  const merged: ElementTag[] = [];
  let callIndex = 0;
  let parameterIndex = 0;
  while (callIndex < calls.length || parameterIndex < parameters.length) {
    if (
      parameterIndex >= parameters.length ||
      (callIndex < calls.length &&
        calls[callIndex].index < parameters[parameterIndex].index)
    ) {
      merged.push(calls[callIndex++]);
    } else {
      merged.push(parameters[parameterIndex++]);
    }
  }
  return merged;
}

// 【補足】pairElements() の走査中に、開いている呼び出し 1 つ分を表すスタックの要素。
interface CallFrame {
  dialect: string;
  /** No prose has appeared at this call's own body level since its open tag. （開始タグ以降、この呼び出し本体の階層に文章が現れていない） */
  clean: boolean;
  /** Parameter elements open at this depth belong directly to this call. （この深さで開いたパラメーター要素は、この呼び出しの直接の子である） */
  paramDepth: number;
  /** Offset just past the closer that ends this call, when the stream wrote one. （ストリームが終了タグを書いた場合、この呼び出しを閉じる終了タグの直後のオフセット） */
  close: number | null;
}

// 【補足】pairElements() の結果。
interface ParameterPairing {
  /** Parameter elements the stream closed, in text order, nesting included. （ストリームが閉じたパラメーター要素。テキスト順、入れ子も含む） */
  closed: Span[];
  /** Parameter elements the stream never closed, with the call body that owns them. （ストリームが閉じなかったパラメーター要素と、それを持つ呼び出し本体） */
  unclosed: Array<{ start: number; owner: CallFrame | null; owned: boolean }>;
  /** Offsets of the call closers, in text order. （呼び出しの終了タグのオフセット。テキスト順） */
  callClosers: number[];
}

/**
 * Pairs call and parameter elements by depth in one ordered walk.
 *
 * The flat `PARAMETER_PATTERN` cannot answer either question the guards need:
 * it is lazy, so an element nested inside a value consumes that value's own
 * terminator, and a prose mention of the tag shape pairs with the next closer
 * anywhere in the turn — turning prose into parameter data and blinding every
 * documentation guard behind it. Depth pairing gives each element the extent
 * it actually owns, leaves the prose mention unclosed and therefore inert,
 * and gives a call opener the closer of its own dialect.
 *
 * A parameter a call body never closed is still value data, but only when it
 * is the call's direct child: prose between the call's open tag and the
 * element means the "value" is a mention, not a truncated stream.
 *
 * 日本語
 * 呼び出し要素とパラメーター要素を、順序どおりの 1 回の走査で深さに基づいて対応付ける。
 *
 * 平坦な `PARAMETER_PATTERN` では、ガードが必要とするどちらの問いにも答えられない: それは最短一致なので、
 * 値の中に入れ子になった要素がその値自身の終了タグを消費してしまう。また、文章中でタグの形に言及しただけの
 * ものが、ターン内のどこかにある次の終了タグと対になってしまう — 文章がパラメーターのデータに化け、
 * その後ろのあらゆる文書化ガードが機能しなくなる。深さによる対応付けなら、各要素に実際に持っている範囲を与え、
 * 文章中の言及は閉じられないまま（したがって無害）に残し、呼び出しの開始タグには同じ方言の終了タグを与える。
 *
 * 呼び出し本体が閉じなかったパラメーターも値のデータではあるが、それは呼び出しの直接の子である場合に限る:
 * 呼び出しの開始タグとその要素の間に文章があるなら、その「値」は言及であって、途中で切れたストリームではない。
 *
 * 【補足】スタック（calls / parameters）を使った括弧の対応付けと同じ考え方。Java の Deque を使った
 * 括弧の整合チェックを思い浮かべると分かりやすい。
 */
function pairElements(text: string): ParameterPairing {
  const tags = collectElementTags(text);
  const closed: Span[] = [];
  const callClosers: number[] = [];
  const calls: CallFrame[] = [];
  const parameters: Array<{
    start: number;
    owner: CallFrame | null;
    ownerClean: boolean;
  }> = [];
  let lastTagEnd = 0;
  for (const tag of tags) {
    const top = calls[calls.length - 1];
    // 【補足】直前のタグとこのタグの間に、呼び出し本体の階層（パラメーターの外）で空白以外の文字があれば
    // 「文章が混じった」として clean を false にする。
    if (top && parameters.length === top.paramDepth) {
      if (text.slice(lastTagEnd, tag.index).trim() !== '') top.clean = false;
    }
    lastTagEnd = tag.end;
    if (tag.kind === 'call-open') {
      calls.push({
        dialect: tag.dialect,
        clean: true,
        paramDepth: parameters.length,
        close: null,
      });
    } else if (tag.kind === 'call-close') {
      callClosers.push(tag.index);
      const frame = calls[calls.length - 1];
      if (frame && frame.dialect === tag.dialect) {
        frame.close = tag.end;
        calls.pop();
      }
    } else if (tag.kind === 'param-open') {
      const owner = calls[calls.length - 1] ?? null;
      parameters.push({
        start: tag.index,
        owner,
        ownerClean: owner?.clean ?? false,
      });
    } else {
      const open = parameters.pop();
      if (open) closed.push([open.start, tag.end]);
    }
  }
  return {
    closed,
    unclosed: parameters.map(({ start, owner, ownerClean }) => ({
      start,
      owner,
      owned: owner !== null && ownerClean,
    })),
    callClosers,
  };
}

/**
 * Returns tag positions of `<example>` wrappers that the markdown lexer reads
 * as HTML rather than as inline text, or null when the lexer cannot be
 * consulted safely.
 *
 * 日本語
 * Markdown の字句解析器がインラインのテキストとしてではなく HTML として読む `<example>` ラッパーの
 * タグ位置を返す。字句解析器を安全に使えない場合は null。
 *
 * 【補足】目的: 文章中で `<example>` という語に言及しただけのもの（例: インラインコード内）を
 * 本物の example 領域と区別すること。null は「全タグを額面どおり採用」を意味する。
 */
function exampleTagPositions(
  text: string,
  dataSpans: Span[],
): Set<number> | null {
  // marked's inline lexer is super-linear on unterminated link/emphasis runs
  // and nothing bounds the model's output length, so it is only worth running
  // when the text can actually produce an example range. The caller's tag scan
  // re-checks every candidate against `tagPositions`, so skipping the lexer
  // here can only yield "no ranges" — which is what an example-free text has.
  // marked のインライン字句解析器は、閉じられていないリンク／強調の連続に対して線形より悪い計算量になり、
  // しかもモデルの出力長を制限するものは無いので、テキストが実際に example 範囲を生み得る場合にだけ
  // 実行する価値がある。呼び出し側のタグ走査はすべての候補を `tagPositions` と照合し直すので、ここで
  // 字句解析を省略しても「範囲なし」になるだけ — それは example を含まないテキストの正しい結果である。
  if (!text.includes('<example') && !text.includes('</example'))
    return new Set();

  // Over the cap the lexer is skipped and every regex-matched tag is taken at
  // face value, which is the regex-only behaviour this replaced.
  // 上限を超えたら字句解析を省略し、正規表現に一致したタグをすべて額面どおりに受け取る。これは、
  // この処理が置き換える前の、正規表現だけの挙動と同じである。
  if (text.length > MAX_LEXER_SCAN_LENGTH) return null;
  const tagPositions = new Set<number>();
  // 【補足】トークン木を再帰的にたどり、type が 'html' で <example> / </example> で始まるトークンの
  // 絶対オフセットを集める。token.raw を元テキスト内で検索して位置を求めている。
  function collectTags(tokens: Token[], raw: string, baseOffset: number) {
    let cursor = 0;
    for (const token of tokens) {
      const offset = raw.indexOf(token.raw, cursor);
      cursor = offset + token.raw.length;
      if (token.type === 'html' && /^<\/?example(?=[\s/>])/.test(token.raw)) {
        tagPositions.add(baseOffset + offset);
      }
      if ('tokens' in token && token.tokens) {
        collectTags(token.tokens, token.raw, baseOffset + offset);
      }
    }
  }
  // Parameter data is replaced by spaces, keeping offsets and line breaks so
  // the tag positions map back onto the unmasked text.
  // パラメーターのデータは空白に置き換える。オフセットと改行は保つので、タグの位置を
  // 覆い隠す前のテキストにそのまま対応付けられる。
  const proseParts: string[] = [];
  let cursor = 0;
  for (const [start, end] of dataSpans) {
    proseParts.push(
      text.slice(cursor, start),
      text.slice(start, end).replace(/[^\r\n]/g, ' '),
    );
    cursor = end;
  }
  proseParts.push(text.slice(cursor));
  const prose = proseParts.join('');
  try {
    collectTags(Lexer.lexInline(prose), prose, 0);
  } catch {
    // Preserve example filtering with the same fallback as oversized text.
    // 大きすぎるテキストと同じフォールバックで、example の除外処理を維持する。
    return null;
  }
  return tagPositions;
}

/**
 * Derives the `<example>` documentation regions once.
 *
 * A value inside a documentation region may itself carry example tags. When
 * the value quotes a complete call its tags are data, but whether the region's
 * own closer is one of them cannot be decided from the tag alone. Each opener
 * such a value leaves unclosed therefore keeps the region open through one
 * more closer, and no further, so a stray closer later in the turn cannot
 * swallow the calls that follow the documentation. The count is accumulated
 * during the single tag walk rather than by rescanning the region once per
 * ambiguity.
 *
 * 日本語
 * `<example>` による文書化領域を一度だけ導出する。
 *
 * 文書化領域の中の値自体が example タグを含むことがある。値が完全な呼び出しを引用している場合、
 * そのタグはデータだが、領域自身の終了タグがその中の 1 つかどうかは、タグだけからは判断できない。
 * そこで、そうした値が閉じずに残した開始タグ 1 つにつき、領域をあと 1 つの終了タグまで開いたままにし、
 * それ以上は延ばさない。こうすることで、ターンの後方にある迷子の終了タグが、文書化の後に続く呼び出しを
 * 飲み込むことはない。この数は、曖昧さのたびに領域を再走査するのではなく、1 回のタグ走査の中で累積する。
 *
 * 【補足】open.count は「この example 領域を閉じるのに必要な残りの終了タグ数」。入れ子の開始タグで +1、
 * 終了タグで -1 し、0 以下になったら領域を確定する。最後まで閉じなければ、最後の終了タグ（無ければ末尾）までを領域とする。
 * データ内・フェンス内・コメント等の文書化領域内・字句解析器が HTML と認めないタグ・自己終了タグは数えない。
 */
function computeExampleSpans(
  text: string,
  tagPositions: Set<number> | null,
  dataSpans: Span[],
  documentationSpans: Span[],
  quotedValueSpans: Span[],
  fences: FenceTable,
): Span[] {
  const spans: Span[] = [];
  let open: { start: number; count: number; lastCloserEnd: number } | null =
    null;
  let valueIndex = 0;
  let match: RegExpExecArray | null;
  EXAMPLE_TAG_PATTERN.lastIndex = 0;
  while ((match = EXAMPLE_TAG_PATTERN.exec(text)) !== null) {
    const position = match.index;
    while (
      valueIndex < quotedValueSpans.length &&
      quotedValueSpans[valueIndex][0] < position
    ) {
      const [start, end] = quotedValueSpans[valueIndex++];
      if (open === null || start < open.start) continue;
      const value = text.slice(start, end);
      const unclosed =
        (value.match(EXAMPLE_OPEN_TAG_PATTERN)?.length ?? 0) -
        (value.match(EXAMPLE_CLOSE_TAG_PATTERN)?.length ?? 0);
      open.count += Math.max(0, unclosed);
    }
    if (
      spanContains(dataSpans, position) ||
      (tagPositions !== null && !tagPositions.has(position)) ||
      fences.insideFence(position) ||
      spanContains(documentationSpans, position) ||
      /\/\s*>$/.test(match[0])
    ) {
      continue;
    }
    if (match[0].startsWith('</')) {
      if (open === null) continue;
      open.lastCloserEnd = position + match[0].length;
      open.count -= 1;
      if (open.count <= 0) {
        spans.push([open.start, open.lastCloserEnd]);
        open = null;
      }
    } else if (open === null) {
      open = { start: position, count: 1, lastCloserEnd: -1 };
    } else {
      open.count += 1;
    }
  }
  if (open !== null) {
    spans.push([
      open.start,
      open.lastCloserEnd === -1 ? text.length : open.lastCloserEnd,
    ]);
  }
  return spans;
}

// 【補足】ターン（モデルの 1 回の出力テキスト）の構造解析の結果。deriveTurnAnatomy() が作り、
// recoverableToolCallBlocks() の各ガードが参照する。
interface TurnAnatomy {
  /** Values the strict grammar delimits, so a block reads its arguments from the span. （厳密な文法で区切られる値。ブロックは引数をこの区間から読む） */
  ownedValueSpans: Span[];
  /** Values quoting a complete call: a flat match ending inside one extends past it. （完全な呼び出しを引用している値。平坦な一致がその中で終わった場合は、その外まで延長する） */
  quotedValueSpans: Span[];
  /** Spans a block may not start inside: markup a value quotes, not a call. （ブロックがその中で始まってはならない区間: 値が引用しているマークアップであって呼び出しではない） */
  blockSkipSpans: Span[];
  // 【補足】HTML コメントとインデントされたコードブロックの区間（computeDocumentationSpans）。
  documentationSpans: Span[];
  // 【補足】<example>…</example> の区間（computeExampleSpans）。
  exampleSpans: Span[];
  fences: FenceTable;
}

/**
 * Derives every structural fact about the turn once, in dependency order:
 * element pairing, then the spans parameter data owns, then fence state, then
 * the documentation regions that depend on both, then the lexer's view of the
 * remaining prose, then the example regions. Every guard downstream reads this
 * object; none of them re-derives a mask or rescans the text for itself.
 *
 * 日本語
 * ターンに関するすべての構造的な事実を、依存関係の順に一度だけ導出する: 要素の対応付け、
 * 次にパラメーターのデータが持つ区間、次にフェンスの状態、次にその両方に依存する文書化領域、
 * 次に残りの文章に対する字句解析器の見方、最後に example 領域。後段のすべてのガードはこのオブジェクトを読み、
 * どのガードも自分で覆い隠し（マスク）を導出し直したりテキストを再走査したりしない。
 */
function deriveTurnAnatomy(text: string): TurnAnatomy {
  const pairing = pairElements(text);
  // 【補足】閉じたパラメーター要素のうち、他の要素の内側に入れ子になっていない最も外側のものだけを
  // 値の区間（valueSpans）として採用する（開始位置順に並べ、前の区間の内側で始まるものは捨てる）。
  const valueSpans: Span[] = [];
  let valueEnd = 0;
  for (const span of [...pairing.closed].sort(
    ([startA], [startB]) => startA - startB,
  )) {
    if (span[0] < valueEnd) continue;
    valueEnd = span[1];
    valueSpans.push(span);
  }

  const ownedValueSpans: Span[] = [];
  const quotedValueSpans: Span[] = [];
  for (const [start, end] of valueSpans) {
    const value = parameterValue(text.slice(start, end));
    if (value === null) continue;
    ownedValueSpans.push([start, end]);
    if (hasBalancedQuotedCalls(value)) quotedValueSpans.push([start, end]);
  }

  // A value the stream closed is data everywhere. A value it never closed is
  // data for the comment scan — its interior still marks value data, so a
  // terminator there cannot end the comment, and an unterminated comment that
  // opens inside it must not veto the rest of the turn — but it must not hide
  // the documentation markers themselves: a marker after a truncated stream
  // would then silently stop protecting everything behind it, which is the
  // fail-open this module exists to prevent. A block is only quoted markup
  // when the value it starts inside ends before the turn does (see #13492's
  // truncated-stream cases).
  // ストリームが閉じた値は、どこから見てもデータである。閉じなかった値は、コメントの走査にとってはデータ —
  // その内部は依然として値のデータとして扱われるので、そこにある終端記号でコメントは終わらず、その中で始まる
  // 閉じていないコメントがターンの残りを拒否してはならない — だが、文書化のマーカー自体を隠してはならない:
  // 隠すと、途中で切れたストリームの後にあるマーカーが、その後ろのすべてを守るのを黙ってやめてしまう。
  // それこそがこのモジュールが防ぐために存在する「安全側に倒れない失敗（fail-open）」である。ブロックが
  // 引用されたマークアップとみなされるのは、それが始まる値がターンの終わりより前に終わる場合だけである
  // （#13492 の途中で切れたストリームのケースを参照）。
  //
  // 【補足】ここでは、呼び出しの直接の子なのに閉じられていないパラメーター（owned）について、
  // 「開始位置 〜 所属する呼び出しの終了タグ（または次の呼び出し終了タグ、無ければ末尾）」を openValueSpans とし、
  // 所属する呼び出しが閉じていればその範囲を blockSkipSpans にも加える。
  const openValueSpans: Span[] = [];
  const blockSkipSpans: Span[] = [...valueSpans];
  let closerIndex = 0;
  for (const { start, owner, owned } of pairing.unclosed) {
    if (!owned || owner === null) continue;
    while (
      closerIndex < pairing.callClosers.length &&
      pairing.callClosers[closerIndex] < start
    ) {
      closerIndex++;
    }
    const nextCloser =
      closerIndex < pairing.callClosers.length
        ? pairing.callClosers[closerIndex]
        : text.length;
    openValueSpans.push([
      start,
      Math.min(owner.close ?? text.length, nextCloser),
    ]);
    if (owner.close !== null) blockSkipSpans.push([start, owner.close]);
  }
  // 【補足】ここから依存順に導出: データ区間 → 行インデックス → フェンス表 → 文書化領域 → example 領域。
  const dataSpans = mergeSpans(valueSpans);
  const lines = buildLineIndex(text, dataSpans);
  const fences = buildFenceTable(lines);
  const documentationSpans = mergeSpans(
    computeDocumentationSpans(text, lines, dataSpans, openValueSpans, fences),
  );
  return {
    ownedValueSpans,
    quotedValueSpans,
    blockSkipSpans: mergeSpans(blockSkipSpans),
    documentationSpans,
    exampleSpans: computeExampleSpans(
      text,
      exampleTagPositions(text, dataSpans),
      dataSpans,
      documentationSpans,
      quotedValueSpans,
      fences,
    ),
    fences,
  };
}

/**
 * Extracts XML-style tool calls from plain text content.
 * Tool-call blocks inside fences, explicit example wrappers, HTML comments or
 * indented code blocks are skipped: they document the format rather than
 * emitting a tool call. See #8003.
 * Returns an array of extracted tool calls, or an empty array if none found.
 *
 * 日本語
 * プレーンテキストの内容から XML 風のツール呼び出しを抽出する。
 * フェンスの中、明示的な example ラッパーの中、HTML コメントの中、インデントされたコードブロックの中にある
 * 呼び出しブロックは飛ばす: それらはツール呼び出しを発行しているのではなく、書式を説明しているからである。#8003 を参照。
 * 抽出したツール呼び出しの配列を返す。見つからなければ空配列。
 *
 * 【補足】処理の流れ（各ブロック候補について）:
 *   1. TOOL_CALL_PATTERN で候補を見つけ、引用されたマークアップの内側で始まるものは飛ばす
 *   2. 開始タグの境界を引用符の対応で検証（正規表現の境界と食い違えばそのブロックだけ捨てる）
 *   3. 呼び出しを引用している値の中に落ちた終了タグは、その値の後ろの終了タグまで延長する
 *   4. パラメーターを抽出（同名の重複があればブロックを捨てる）し、値をデコード・解析する
 *   5. 延長で飲み込んだ範囲に自分のパラメーター以外が含まれる、閉じていない呼び出し開始タグが残る、
 *      パラメーター外にタグやフェンスがある、のいずれかならブロックを捨てる
 *   6. 最後に、文書化領域・フェンス・example 領域にかかるブロックを除外する
 * 捨てたときは TOOL_CALL_PATTERN.lastIndex を調整して、次の候補の探索位置を決めている。
 */
function recoverableToolCallBlocks(text: string): ToolCallBlock[] {
  const {
    ownedValueSpans,
    quotedValueSpans,
    blockSkipSpans,
    documentationSpans,
    exampleSpans,
    fences,
  } = deriveTurnAnatomy(text);
  const blocks: ToolCallBlock[] = [];
  TOOL_CALL_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = TOOL_CALL_PATTERN.exec(text)) !== null) {
    const matchStart = match.index;
    if (spanContains(blockSkipSpans, matchStart)) {
      continue;
    }
    const toolName = match[1] ?? match[3];
    const closeTag = match[1] !== undefined ? '</invoke>' : '</function>';
    // `match[0]` is exactly openTag + body + closeTag, so the body length is
    // what separates this block's open tag from its parameters. Deriving the
    // split location by scanning instead returns an offset inside the body
    // whenever the name attribute opens with one quote character and closes
    // with the other — the name group's delimiters are independent classes —
    // which silently drops every parameter before that offset.
    // `match[0]` はちょうど「開始タグ + 本体 + 終了タグ」なので、本体の長さが、このブロックの開始タグと
    // パラメーターとの区切りを決める。区切り位置を走査で求めると、name 属性が一方の引用符で始まり
    // もう一方の引用符で終わる場合 — name グループの区切り文字は独立した文字クラスなので起こり得る —
    // に本体の内側のオフセットを返してしまい、そのオフセットより前のパラメーターがすべて黙って失われる。
    let closeStart = match.index + match[0].length - closeTag.length;
    const lazyCloseStart = closeStart;
    const paramsStart = lazyCloseStart - (match[2] ?? match[4]).length;
    const openTagEndOffset = openTagEnd(match[0]);
    if (openTagEndOffset !== paramsStart - matchStart) {
      // Only this block's boundary is untrustworthy: a quote run in the name
      // leaves no unquoted `>`, or quote pairs put the flat boundary inside an
      // attribute. Reject the block without costing the turn, and resume at
      // the flat match end: any offset inside the block comes from the same
      // quote-pairing walk just distrusted and can re-enter its body.
      // 信用できないのはこのブロックの境界だけ: name に引用符の連続があると引用符で囲まれていない `>` が
      // 無くなるか、引用符の対応によって平坦な境界が属性の内側に入ってしまう。ターン全体を犠牲にせず
      // このブロックだけを拒否し、平坦な一致の終わりから再開する: ブロック内側のどのオフセットも、
      // いま信用しなかった引用符の対応付けの走査から得たものであり、本体に再び入り込み得るため。
      TOOL_CALL_PATTERN.lastIndex = match.index + match[0].length;
      continue;
    }
    // A value the block quotes a call in owns the flat close that landed
    // inside it; the block's own closer is the first one past that value. The
    // spans are sorted and disjoint and `closeStart` only moves forward.
    // ブロックが呼び出しを引用している値は、その内側に落ちた平坦な終了タグを所有する。ブロック自身の
    // 終了タグは、その値を過ぎた最初のものである。区間は整列済みで重ならず、`closeStart` は前にしか進まない。
    for (const [start, end] of quotedValueSpans) {
      if (end <= closeStart) continue;
      if (start > closeStart) break;
      closeStart = text.indexOf(closeTag, end);
      if (closeStart === -1) break;
    }
    if (closeStart === -1) {
      TOOL_CALL_PATTERN.lastIndex = paramsStart;
      continue;
    }
    const paramsBlock = text.slice(paramsStart, closeStart);
    const blockEnd = closeStart + closeTag.length;
    TOOL_CALL_PATTERN.lastIndex = blockEnd;

    // 【補足】Object.create(null) はプロトタイプを持たない空オブジェクト。パラメーター名が "__proto__" や
    // "toString" でも、組み込みプロパティと衝突しない（`paramName in args` の判定も正しく働く）。
    const args: Record<string, unknown> = Object.create(null) as Record<
      string,
      unknown
    >;
    let outsideParameters = '';
    let cursor = 0;
    // Text-coordinate spans of the parameter elements this block consumed.
    // このブロックが消費したパラメーター要素の、テキスト座標での区間。
    const parameterSpans: Array<[number, number]> = [];
    // Only the values this block's own scan consumed may be excised from
    // `unquotedParameters`: excising a value that merely lies inside the block
    // hides a call opener the flat scan dispatched verbatim inside an argument.
    // `unquotedParameters` から取り除いてよいのは、このブロック自身の走査が消費した値だけ: 単にブロックの
    // 内側にあるだけの値を取り除くと、平坦な走査が引数の中にそのまま流し込んだ呼び出しの開始タグが隠れてしまう。
    const consumedValueSpans: Array<[number, number]> = [];
    let duplicateParameter = false;
    PARAMETER_PATTERN.lastIndex = 0;
    let paramMatch: RegExpExecArray | null;
    while ((paramMatch = PARAMETER_PATTERN.exec(paramsBlock)) !== null) {
      const parameterStart = paramsStart + paramMatch.index;
      // 【補足】深さ対応付けで確定した値の区間がこの要素と同じ位置から始まるなら、正規表現の最短一致ではなく
      // その区間を値の範囲として採用する（値の中に </parameter> が入れ子になっていても正しく切り出せる）。
      const owned = ownedValueSpans.find(
        ([start, end]) => start === parameterStart && end <= closeStart,
      );
      let value = paramMatch[3];
      let parameterEnd = paramMatch.index + paramMatch[0].length;
      if (owned) {
        consumedValueSpans.push(owned);
        parameterEnd = owned[1] - paramsStart;
        value = paramsBlock.slice(
          paramMatch.index + openTagEnd(paramMatch[0]),
          parameterEnd - '</parameter>'.length,
        );
        PARAMETER_PATTERN.lastIndex = parameterEnd;
      }
      outsideParameters += paramsBlock.slice(cursor, paramMatch.index);
      cursor = parameterEnd;
      parameterSpans.push([parameterStart, paramsStart + parameterEnd]);
      const paramName = paramMatch[1] ?? paramMatch[2];
      // A second element with the same name would silently overwrite the
      // first, and the advance can pull a stray element behind a quoted value
      // into the block. Duplicate names are ambiguous, so reject the block.
      // 同じ名前の 2 つ目の要素は 1 つ目を黙って上書きしてしまい、また延長処理によって引用された値の後ろにある
      // 迷子の要素がブロックに引き込まれることもある。名前の重複は曖昧なので、ブロックを拒否する。
      if (paramName in args) {
        duplicateParameter = true;
      } else {
        args[paramName] = parseParameterValue(
          decodeXmlEntities(stripDelimitingNewlines(value)),
        );
      }
    }
    outsideParameters += paramsBlock.slice(cursor);
    if (duplicateParameter) {
      TOOL_CALL_PATTERN.lastIndex = paramsStart;
      continue;
    }
    const unquotedParameters = textOutside(
      text,
      consumedValueSpans,
      paramsStart,
      closeStart,
    );
    // An advance may only step over regions this block owns: the search for a
    // later closer is unbounded, so without this it also binds the block to a
    // closer merely mentioned in the prose that follows, which silently drops
    // every parameter behind it and reinserts the block's own markup into the
    // visible turn. What the advance swallowed must therefore be nothing but
    // the block's own parameter elements and the values inside them.
    // 延長処理が飛び越えてよいのは、このブロックが所有する領域だけ: 後方の終了タグの探索には制限が無いので、
    // これが無いと、後に続く文章で言及されただけの終了タグにまでブロックが結び付き、その後ろのパラメーターが
    // すべて黙って失われ、ブロック自身のマークアップが表示されるターンに再び挿入されてしまう。したがって、
    // 延長処理が飲み込んだものは、ブロック自身のパラメーター要素とその中の値だけでなければならない。
    if (
      closeStart > lazyCloseStart &&
      textOutside(text, parameterSpans, lazyCloseStart, closeStart).trim() !==
        ''
    ) {
      TOOL_CALL_PATTERN.lastIndex = paramsStart;
      continue;
    }
    // A missing close must not borrow a later block's parameters or recover
    // only the arguments preceding a prematurely matched function close, so
    // reject a call opener the parameters did not consume. A closer is only
    // borrowed when the swallowed region contains a nested call: an open tag
    // inside an accepted value is that value's own text — a value may document
    // this syntax literally — and counting it as unclosed rejected the intact
    // call, which then never ran and left its raw markup visible.
    // 終了タグの欠落によって、後のブロックのパラメーターを借りたり、早すぎる位置で一致した function の
    // 終了タグより前の引数だけを復元したりしてはならないので、パラメーターが消費しなかった呼び出しの開始タグは
    // 拒否する。終了タグを借りたとみなすのは、飲み込んだ領域に入れ子の呼び出しが含まれる場合だけ:
    // 受け入れた値の中の開始タグはその値自身のテキストであり — 値はこの構文を文字どおり説明していることがある —
    // それを閉じていないものとして数えると、無傷の呼び出しが拒否され、実行されずに生のマークアップが
    // 表示されたままになっていた。
    // 【補足】3 つの条件: (1) 値の外に呼び出し開始タグが残っている、(2) パラメーター要素の外に呼び出し・
    // パラメーターのタグがある、(3) パラメーター要素の外にコードフェンス行がある。
    if (
      /<(?:function|invoke)(?:[\s=>]|$)/.test(unquotedParameters) ||
      /<\/?(?:function|invoke|parameter)(?:[\s=>]|$)/.test(outsideParameters) ||
      /^ {0,3}(?:`{3,}|~{3,})/m.test(outsideParameters)
    ) {
      TOOL_CALL_PATTERN.lastIndex = paramsStart;
      continue;
    }

    // 【補足】パラメーターが 1 つも無いブロックは復元しない（tryRecoverXmlToolCalls の説明にあるとおり、文章として残す）。
    if (toolName && Object.keys(args).length > 0) {
      blocks.push({
        name: toolName,
        args,
        start: match.index,
        end: blockEnd,
        parameterSpans,
      });
    }
  }

  return blocks.filter(
    ({ start, end, parameterSpans }) =>
      // Both ends, like the fence and example guards below: a comment opener
      // inside the block's own body masks its tail, so probing only `start`
      // dispatches a call the module just classified as documentation.
      // 下のフェンスと example のガードと同じく両端を調べる: ブロック自身の本体の中にあるコメント開始記号が
      // その後半を覆い隠すので、`start` だけを調べると、このモジュールが文書化と分類したばかりの呼び出しを
      // 実行してしまう。
      // 【補足】example については、ブロックの末尾が example 領域内でも、その領域の開始位置がブロック自身の
      // パラメーター値の中にある場合（値が <example> を含んでいるだけ）は除外しない。
      !spanContains(documentationSpans, start) &&
      !spanContains(documentationSpans, end - 1) &&
      !fences.insideFence(start) &&
      !fences.insideFence(end - 1) &&
      !exampleSpans.some(
        ([exampleStart, exampleEnd]) =>
          (start >= exampleStart && start < exampleEnd) ||
          (end - 1 >= exampleStart &&
            end - 1 < exampleEnd &&
            !parameterSpans.some(
              ([from, to]) => exampleStart >= from && exampleStart < to,
            )),
      ),
  );
}

// 【補足】復元可能なツール呼び出しを { name, args } の配列として返す公開関数（位置情報は落とす）。
// 【推測】主にテストや外部からの検証用で、本番の復元経路は tryRecoverXmlToolCalls() を使う。
export function extractXmlToolCalls(text: string): ExtractedToolCall[] {
  return recoverableToolCallBlocks(text).map(({ name, args }) => ({
    name,
    args,
  }));
}

/**
 * Attempts to recover tool calls from XML-formatted text content.
 * If XML tool calls are found and dominate the content, returns
 * functionCall parts and the remaining text (with recovered XML
 * blocks removed). Parameterless tool-call blocks are preserved as
 * plain text since extractXmlToolCalls intentionally skips them.
 *
 * 日本語
 * XML 形式のテキスト内容からツール呼び出しの復元を試みる。XML のツール呼び出しが見つかり、それが内容の
 * 大部分を占めていれば、functionCall パートと、残りのテキスト（復元した XML ブロックを取り除いたもの）を返す。
 * パラメーターの無い呼び出しブロックは、extractXmlToolCalls が意図的に飛ばすので、プレーンテキストのまま残る。
 *
 * 【補足】「大部分を占める」の判定: どのブロックにも属さない文章（proseOnly）がテキスト全体の 80% を超えるなら、
 * 書式の説明が主の文章とみなして復元しない。復元した呼び出しには `xml-recovered-<連番>-<時刻>` という ID を付ける。
 * 呼び出し元: packages/core/src/core/llm-chat.ts（ストリーム終了後、構造化されたツール呼び出しが無かった場合）。
 */
export function tryRecoverXmlToolCalls(text: string): {
  recovered: boolean;
  functionCallParts: Part[];
  remainingText: string;
} {
  const extracted = recoverableToolCallBlocks(text);

  if (extracted.length === 0) {
    return { recovered: false, functionCallParts: [], remainingText: text };
  }

  const removedRanges: Array<[number, number]> = extracted.map(
    ({ start, end }) => [start, end],
  );
  const withoutRecoveredCalls = textOutside(text, removedRanges);
  // The measure counts something as prose only when no block claimed it, on the
  // complete boundaries argument extraction uses: a rejected block leaves an
  // opener behind that the lazy pattern can only delete as a pair, so charging
  // that markup to prose refused a turn whose only call was recovered. Text
  // that merely looks like a tag stays prose, as it does on the base. See
  // #13492.
  // この計測は、どのブロックも主張しなかった部分だけを文章として数え、その境界は引数の抽出と同じ完全なもの
  // を使う: 拒否されたブロックは、最短一致のパターンが対としてしか削除できない開始タグを残すので、
  // そのマークアップを文章に計上すると、唯一の呼び出しが復元されたターンを拒否してしまっていた。
  // タグに見えるだけのテキストは、元の挙動と同じく文章のままとする。#13492 を参照。
  const proseRanges: Array<[number, number]> = [...removedRanges];
  TOOL_CALL_PATTERN.lastIndex = 0;
  let claimed: RegExpExecArray | null;
  while ((claimed = TOOL_CALL_PATTERN.exec(text)) !== null) {
    proseRanges.push([claimed.index, claimed.index + claimed[0].length]);
  }
  proseRanges.sort(([startA], [startB]) => startA - startB);
  const proseOnly = textOutside(text, proseRanges)
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (text.length > 0 && proseOnly.length / text.length > 0.8) {
    return { recovered: false, functionCallParts: [], remainingText: text };
  }
  // 【補足】呼び出しを取り除いた結果、中身が空になった <tool_call></tool_call> / <function_calls></function_calls>
  // ラッパーも取り除く。ただし元のテキストで最初から空だったもの（例として書かれたもの）は残す。
  // 3 行以上の連続改行は 2 行にまとめる。
  const remainingText = withoutRecoveredCalls
    .replace(
      /<tool_call>\s*<\/tool_call>|<function_calls>\s*<\/function_calls>/g,
      (wrapper, offset: number) => {
        // Map back before stripping calls so originally empty examples survive.
        // 呼び出しを取り除く前の位置に対応付け直し、元から空だった例が残るようにする。
        let originalOffset = offset;
        for (const [start, end] of removedRanges) {
          if (start > originalOffset) break;
          originalOffset += end - start;
        }
        return text.slice(originalOffset, originalOffset + wrapper.length) ===
          wrapper
          ? wrapper
          : '';
      },
    )
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  const functionCallParts: Part[] = extracted.map((toolCall, index) => ({
    functionCall: {
      id: `xml-recovered-${index}-${Date.now()}`,
      name: toolCall.name,
      args: toolCall.args,
    },
  }));

  return { recovered: true, functionCallParts, remainingText };
}
