/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

// 【補足】このファイルの役割: ANSI エスケープを含みうる文字列を指定列数で折り返す wrapAnsi() を提供する。
// 実装は次の優先順で選ばれる（モジュール読み込み時に一度だけ決定）:
// 1. Bun 実行時は Bun 組み込みの Bun.wrapAnsi（ネイティブ実装）
// 2. npm の wrap-ansi パッケージが require でき、試し呼び出しが成功すればそれ
// 3. どちらも使えなければこのファイル内の fallbackWrapAnsi()
// 主な呼び出し元: packages/harness/cli/src/ink/wrap-text.ts の wrapText()（textWrap='wrap' / 'wrap-trim'）、
// packages/harness/cli/src/ui/components/messages/ShellToolMessage.tsx、ThinkingMessage.tsx。
// テストは同じディレクトリの wrapAnsi.test.ts。
import { createRequire } from 'node:module';
import stripAnsi from 'strip-ansi';
import { getGraphemeSegmenter } from './stubs/intl.js';
import sliceAnsi from './stubs/sliceAnsi.js';
import { stringWidth } from './stringWidth.js';

// 【補足】npm wrap-ansi と同じオプション。hard=幅を超える単語を強制分割、wordWrap=空白位置で折り返す、trim=行頭/行末の空白を削除。
// fallbackWrapAnsi() は hard を参照せず、常に長い単語を分割する（hard: true 相当）。
type WrapAnsiOptions = {
  hard?: boolean;
  wordWrap?: boolean;
  trim?: boolean;
};

type WrapAnsiFunction = (
  input: string,
  columns: number,
  options?: WrapAnsiOptions,
) => string;

// Use globalThis to avoid TS2868 (Cannot find name 'Bun')
// Bun という名前を解決できない TS2868 を避けるため globalThis を使う。
const globalWithOptionalBun = globalThis as typeof globalThis & {
  Bun?: { wrapAnsi?: WrapAnsiFunction };
};

// 【補足】Bun ランタイムで動いていれば Bun.wrapAnsi を使い、Node.js では null。`?.` はオプショナルチェーンで、Bun が未定義でも例外にならない。
const wrapAnsiBun =
  typeof globalThis !== 'undefined' &&
  typeof globalWithOptionalBun.Bun?.wrapAnsi === 'function'
    ? globalWithOptionalBun.Bun.wrapAnsi
    : null;

// 【補足】先頭と末尾のスペース/タブを除く。下の trimWrappedLine() と処理は同じだが、用途（空白だけかの判定／出力行の整形）で名前を分けている。
function stripVisibleWhitespace(value: string): string {
  return value.replace(/^[ \t]+|[ \t]+$/g, '');
}

function trimWrappedLine(value: string): string {
  return value.replace(/^[ \t]+|[ \t]+$/g, '');
}

// 【補足】ANSI を含む文字列の「見た目上の」先頭空白を除く。ANSI を除いたテキストで空白の数を数え、
// sliceAnsi() でその位置以降を切り出すので、先頭にあった色指定などのスタイルは保たれる。
function trimLeadingVisibleWhitespace(value: string): string {
  const visibleValue = stripAnsi(value);
  let leadingWhitespaceWidth = 0;

  while (
    leadingWhitespaceWidth < visibleValue.length &&
    (visibleValue[leadingWhitespaceWidth] === ' ' ||
      visibleValue[leadingWhitespaceWidth] === '\t')
  ) {
    leadingWhitespaceWidth++;
  }

  return leadingWhitespaceWidth === 0
    ? value
    : sliceAnsi(value, leadingWhitespaceWidth);
}

/**
 * Linear wrap for plain (non-ANSI) lines.
 *
 * Mirrors the legacy algorithm's chunk selection, word-boundary handling and
 * whitespace trimming, but walks the line once with cumulative grapheme widths
 * instead of re-slicing and re-measuring the remaining text per output line.
 * Pure ASCII keeps a minimal code-unit loop; Unicode uses Intl.Segmenter so one
 * emoji or combining sequence cannot force the whole line back to the quadratic
 * legacy path or be split across output lines.
 */
// ANSI を含まない行を線形時間で折り返す。
// 従来の区間の選び方、単語境界、空白の取り除き方を維持し、行ごとに残りを切り出して測り直す代わりに、書記素幅を足しながら一度だけ走査する。
// ASCII だけなら簡単なコード単位のループを使い、Unicode では Intl.Segmenter を使う。
// 絵文字や結合列が一つあっても行全体を二次時間の処理に戻さず、表示行の境界で文字を分割しない。
function fastWrapPlainLine(
  line: string,
  columns: number,
  trim: boolean,
  wordWrap: boolean,
  wrappedLines: string[],
): void {
  const length = line.length;
  if (length === 0) {
    wrappedLines.push('');
    return;
  }

  // Grapheme layout: raw start and cumulative display width. Keep pure ASCII
  // on a tight loop because giant JSON payloads are overwhelmingly ASCII.
  // 各書記素の元の開始位置と累積表示幅。
  // 巨大な JSON は大半が ASCII なので、ASCII だけの場合は簡単なループを使う。
  const starts: number[] = [];
  const cumulative: number[] = [0];
  let totalWidth = 0;
  let isAscii = true;
  for (let i = 0; i < length; i++) {
    if (line.charCodeAt(i) >= 0x7f) {
      isAscii = false;
      break;
    }
  }

  if (isAscii) {
    for (let i = 0; i < length; i++) {
      starts.push(i);
      totalWidth += line.charCodeAt(i) >= 0x20 ? 1 : 0;
      cumulative.push(totalWidth);
    }
  } else {
    for (const { index, segment } of getGraphemeSegmenter().segment(line)) {
      starts.push(index);
      totalWidth += stringWidth(segment);
      cumulative.push(totalWidth);
    }
  }
  const graphemeCount = starts.length;

  const isSpaceOrTab = (index: number): boolean => {
    if (index < 0 || index >= graphemeCount) return false;
    const c = line.charCodeAt(starts[index]!);
    return c === 0x20 || c === 0x09;
  };
  const isSpace = (index: number): boolean =>
    index >= 0 &&
    index < graphemeCount &&
    line.charCodeAt(starts[index]!) === 0x20;
  const skipLeadingWhitespace = (from: number): number => {
    let index = from;
    while (isSpaceOrTab(index)) index++;
    return index;
  };
  const rawSlice = (from: number, to: number): string => {
    const start = starts[from]!;
    const end = to >= graphemeCount ? length : starts[to]!;
    return line.slice(start, end);
  };

  // 【補足】ここからが折り返しの本体。pos は現在の行の開始位置（書記素インデックス）。
  // cumulative[i] は先頭から i 個目の書記素までの累積表示幅なので、区間 [a, b) の幅は cumulative[b] - cumulative[a] で O(1) に求まる。
  // 1 行ごとに: (1) 残り全体が収まれば終了、(2) 収まる最長の先頭部分を求め、(3) wordWrap なら最後の空白で区切り、
  // (4) 出力して次の行の開始位置へ進む、を繰り返す。
  let pos = trim ? skipLeadingWhitespace(0) : 0;
  if (pos >= graphemeCount) {
    wrappedLines.push('');
    return;
  }

  while (pos < graphemeCount) {
    // Whole remainder fits: emit it as the final line.
    // 残りがすべて収まれば、最後の 1 行として出力する。
    if (totalWidth - cumulative[pos]! <= columns) {
      const chunk = rawSlice(pos, graphemeCount);
      wrappedLines.push(trim ? trimWrappedLine(chunk) : chunk);
      return;
    }

    // Longest prefix (capped at `columns` graphemes) with width <= columns.
    // 書記素数は最大 columns、表示幅も columns 以下となる最長の先頭部分。
    let count = 0;
    while (
      count < columns &&
      pos + count < graphemeCount &&
      cumulative[pos + count + 1]! - cumulative[pos]! <= columns
    ) {
      count++;
    }

    if (count === 0) {
      // First grapheme alone exceeds the width: emit it unsplit.
      // 最初の書記素だけで幅を超える場合も分割せずに出力する。
      wrappedLines.push(rawSlice(pos, pos + 1));
      pos = pos + 1;
      if (trim || wordWrap) {
        pos = skipLeadingWhitespace(pos);
      }
      continue;
    }

    let lastSpace = -1;
    if (wordWrap) {
      for (let u = count - 1; u >= 0; u--) {
        if (isSpace(pos + u)) {
          lastSpace = u;
          break;
        }
      }
    }

    let chunk: string;
    let next: number;
    let keptWhitespace = false;
    if (lastSpace <= 0) {
      chunk = rawSlice(pos, pos + count);
      next = pos + count;
    } else {
      const wordBoundary = rawSlice(pos, pos + lastSpace);
      if (stripVisibleWhitespace(wordBoundary).length === 0) {
        chunk = rawSlice(pos, pos + count);
        next = pos + count;
      } else if (!trim) {
        // Keep the break-point space at the end of this line when trimming is
        // disabled (Ink's `wrap`), matching npm wrap-ansi's `trim: false`
        // output — see the legacy path's comment on continuation-column
        // alignment for the rationale.
        // 空白の切り詰めが無効な Ink の wrap では、npm の wrap-ansi の trim: false と同じく折り返し位置の空白をその行の末尾に残す。
        // 理由は従来経路の後続行の列合わせに関するコメントを参照。
        chunk = rawSlice(pos, pos + lastSpace + 1);
        next = pos + lastSpace + 1;
        keptWhitespace = true;
      } else {
        chunk = wordBoundary;
        next = pos + lastSpace + 1;
        while (isSpace(next)) next++;
      }
    }

    wrappedLines.push(trim ? trimWrappedLine(chunk) : chunk);
    pos = next;
    if (trim || (wordWrap && !keptWhitespace)) {
      pos = skipLeadingWhitespace(pos);
    }
  }
}

// 【補足】ANSI を含む行用に、先頭から columns 列に収まる最長の部分（best）を探し、単語境界で区切った 1 行分を返す。
// 戻り値: chunk=出力する行、nextStart=残りの開始位置（sliceAnsi の表示文字インデックス）、keptWhitespace=区切りの空白を行末に残したか。
// 候補を 1 文字ずつ伸ばして毎回幅を測るため、1 行あたり O(columns) 回の sliceAnsi/stringWidth が走る（fastWrapPlainLine より遅い）。
// 【注意: 実装との差異】【推測】sliceAnsi のインデックスは UTF-16 のコード単位、nextStart に使う stringWidth は表示幅（全角は 2）なので、
// 全角文字を含む行では両者がずれる。例: fallbackWrapAnsi('\x1b[31mあいうえおかきくけこ\x1b[39m', 6) は 'あいう' の次の行が 'きくけ' になり、
// 'えおか' が欠落する（tsx で実行して確認）。ANSI を含まない行は fastWrapPlainLine() を通るためこの問題は起きない。
function selectVisibleChunk(
  text: string,
  columns: number,
  wordWrap: boolean,
  keepWhitespace: boolean,
): { chunk: string; nextStart: number; keptWhitespace: boolean } {
  let best = '';

  for (let width = 1; width <= columns; width++) {
    const candidate = sliceAnsi(text, 0, width);
    if (stringWidth(candidate) > columns) {
      break;
    }
    best = candidate;
  }

  if (!best) {
    return {
      chunk: sliceAnsi(text, 0, 1),
      nextStart: 1,
      keptWhitespace: false,
    };
  }

  if (!wordWrap) {
    return {
      chunk: best,
      nextStart: stringWidth(best),
      keptWhitespace: false,
    };
  }

  const visibleText = stripAnsi(best);
  const lastSpace = visibleText.lastIndexOf(' ');

  if (lastSpace <= 0 || stringWidth(text) <= columns) {
    return {
      chunk: best,
      nextStart: stringWidth(best),
      keptWhitespace: false,
    };
  }

  const wordBoundary = sliceAnsi(best, 0, lastSpace);
  if (stripVisibleWhitespace(wordBoundary).length === 0) {
    return {
      chunk: best,
      nextStart: stringWidth(best),
      keptWhitespace: false,
    };
  }

  let nextStart = lastSpace + 1;

  // Keep the break-point whitespace at the end of this line when trimming is
  // disabled (Ink's `wrap`), matching npm wrap-ansi's `trim: false` output.
  // Swallowing it makes the wrapped text one character shorter than the input,
  // and the styling pass maps wrapped characters back to the original string
  // position by position (see applyStylesToWrappedText), so the whole
  // continuation line shifts one column: a soft-wrapped inline link rendered
  // its first character outside the OSC 8 range, showing `ttps://…` as the
  // clickable text. The whitespace is part of `best`, so the extended chunk
  // still fits within `columns`.
  // 空白の切り詰めをしない Ink の wrap では、npm の wrap-ansi の trim: false と同様、折り返し位置の空白をその行の末尾に残す。
  // 捨てると結果が入力より 1 文字短くなり、applyStylesToWrappedText の位置対応が続く行で 1 列ずれる。
  // そのため折り返したリンクの先頭文字が OSC 8 の範囲から外れ、ttps://… だけがクリック可能になっていた。
  // 空白は best に含まれているため、残しても columns には収まる。
  if (keepWhitespace) {
    return {
      chunk: sliceAnsi(best, 0, nextStart),
      nextStart,
      keptWhitespace: true,
    };
  }

  const visibleFullText = stripAnsi(text);
  while (visibleFullText[nextStart] === ' ') {
    nextStart++;
  }

  return { chunk: wordBoundary, nextStart, keptWhitespace: false };
}

// 【補足】ANSI を含む 1 行の折り返し（従来アルゴリズム）。残りの文字列を sliceAnsi で切り出しては測り直すため二次時間（O(n^2)）になりうる。
// 切り出しのたびに sliceAnsi が開始位置で有効なスタイルを先頭に補うので、折り返した各行も元の色を保つ。
function legacyWrapAnsiLine(
  line: string,
  columns: number,
  trim: boolean,
  wordWrap: boolean,
  wrappedLines: string[],
): void {
  if (stringWidth(line) <= columns) {
    wrappedLines.push(trim ? trimWrappedLine(line) : line);
    return;
  }

  let remaining = trim ? trimLeadingVisibleWhitespace(line) : line;

  while (remaining.length > 0) {
    if (stringWidth(remaining) <= columns) {
      wrappedLines.push(trim ? trimWrappedLine(remaining) : remaining);
      break;
    }

    const { chunk, nextStart, keptWhitespace } = selectVisibleChunk(
      remaining,
      columns,
      wordWrap,
      !trim,
    );
    wrappedLines.push(trim ? trimWrappedLine(chunk) : chunk);
    remaining = sliceAnsi(remaining, nextStart);
    if (trim || (wordWrap && !keptWhitespace)) {
      remaining = trimLeadingVisibleWhitespace(remaining);
    }
  }
}

// 【補足】npm/Bun の実装が使えない場合の自前実装。入力を改行で分割し、各行について
// ESC（\x1b）を含めば legacyWrapAnsiLine()、含まなければ高速な fastWrapPlainLine() を使い分ける。
// trim と wordWrap の既定値は npm wrap-ansi と同じく true。
function fallbackWrapAnsi(
  input: string,
  columns: number,
  options: WrapAnsiOptions = {},
): string {
  if (columns <= 0 || input.length === 0) {
    return '';
  }

  const trim = options.trim ?? true;
  const wordWrap = options.wordWrap ?? true;
  const lines = input.split('\n');
  const wrappedLines: string[] = [];
  for (const line of lines) {
    if (line.includes('\x1b')) {
      legacyWrapAnsiLine(line, columns, trim, wordWrap, wrappedLines);
    } else {
      fastWrapPlainLine(line, columns, trim, wordWrap, wrappedLines);
    }
  }

  return wrappedLines.join('\n');
}

// 【補足】ESM のファイルから CommonJS の require を使うため createRequire(import.meta.url) で require 関数を作る。
// パッケージが関数を直接 export する形（CommonJS）と default export の形（ESM 互換）の両方に対応する。
// 読み込み失敗や試し呼び出しの例外はすべて握りつぶして null を返し、フォールバックに切り替える。
function loadWrapAnsiFromNpm(): WrapAnsiFunction | null {
  try {
    const require = createRequire(import.meta.url);
    const loaded = require('wrap-ansi');
    const candidate =
      typeof loaded === 'function'
        ? (loaded as WrapAnsiFunction)
        : typeof loaded?.default === 'function'
          ? (loaded.default as WrapAnsiFunction)
          : null;

    if (!candidate) {
      return null;
    }

    // Some installs resolve wrap-ansi@7 to string-width@7+, which makes the
    // CommonJS implementation throw at runtime. Probe once and fall back to the
    // local implementation when the dependency graph is incompatible.
    // インストール環境によっては wrap-ansi@7 が string-width@7 以降を解決し、CommonJS 実装が実行時に例外を送出する。
    // 一度だけ動作を調べ、依存関係に互換性がなければローカル実装を使う。
    const probe = candidate('wrap ansi probe', 8, {
      hard: true,
      trim: false,
    });

    return typeof probe === 'string' ? candidate : null;
  } catch {
    return null;
  }
}

const wrapAnsiNpm = loadWrapAnsiFromNpm();

// 【補足】`??` は左辺が null/undefined のときだけ右辺を使う。Bun → npm → 自前実装の順に最初に使えるものを採用する。
const wrapAnsi: WrapAnsiFunction =
  wrapAnsiBun ?? wrapAnsiNpm ?? fallbackWrapAnsi;

export { fallbackWrapAnsi, wrapAnsi };
