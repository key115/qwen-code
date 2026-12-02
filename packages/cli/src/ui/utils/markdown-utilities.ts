/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  CODE_FENCE_RE,
  isClosingCodeFence,
} from './pending-rendered-height.js';

// 【補足】このファイルの役割: ストリーミング中の LLM 応答（Markdown）を、確定済み部分（Ink の <Static> に
// 書き出して以後再描画しない）と未確定部分（毎フレーム再描画する pending 部分）に分割するためのユーティリティ。
// 長い応答を全部 pending のまま再描画し続けると重く、画面からもはみ出すため、安全な位置で切って確定させる。
// コードフェンス（``` / ~~~）の内側で切ると表示が壊れるので、フェンスの開閉を正確に追跡するのが中心的な仕事。
// 呼び出し元: packages/cli/src/ui/hooks/use-llm-stream.ts（findLastSafeSplitPoint / splitFencedMarkdown /
// getEnclosingFenceInfo）、packages/cli/src/ui/utils/MarkdownDisplay.tsx（parseCodeFenceInfo）、
// packages/cli/src/services/display-translation-mod.ts（getFencedCodeBlocks）。

/*
**Background & Purpose:**

The `findLastSafeSplitPoint` function finds an index where a large or
streaming Markdown string can be split. It prefers Markdown-friendly boundaries
so rendered history chunks do not break fenced code blocks unnecessarily.

**Behavior, in priority order:**

1.  **No split if already short enough:**
    * When `idealMaxLength` is provided and `content.length` is less than or
      equal to it, return `content.length`.

2.  **Fenced code block safety:**
    * If the search endpoint is inside a fenced code block, split before that
      block when possible.
    * When a length cap is provided and the block starts at the beginning of
      `content`, return the cap instead. This intentionally hard-splits
      oversized leading code blocks so streaming pending render items stay
      bounded.

3.  **Markdown-aware newline splitting:**
    * Prefer the last double newline (`\n\n`) at or before the search endpoint.
    * When a length cap is provided, fall back to the last single newline (`\n`)
      at or before the cap.
    * Chosen newline split points must not be inside a fenced code block.

4.  **Fallback behavior:**
    * Without `idealMaxLength`, preserve the historical conservative behavior:
      return `content.length` when no safe block boundary exists.
    * With `idealMaxLength`, return the cap when no safer boundary exists. This
      keeps a single very long line from remaining one ever-growing pending
      render item.

日本語

**背景と目的:**

`findLastSafeSplitPoint` 関数は、大きな、またはストリーミング中の Markdown 文字列を分割できる位置を探す。
Markdown に適した境界を優先し、描画済み履歴の塊がコードフェンスのブロックを不必要に壊さないようにする。

**動作（優先順）:**

1.  **十分短ければ分割しない:**
    * `idealMaxLength` が指定され、`content.length` がそれ以下なら `content.length` を返す。

2.  **コードフェンスのブロックの安全性:**
    * 探索の終点がコードフェンスのブロック内にあれば、可能ならそのブロックの前で分割する。
    * 長さの上限が指定され、そのブロックが `content` の先頭から始まっている場合は、代わりに上限値を返す。
      これは、ストリーミング中の pending 描画項目の大きさを抑えるため、先頭の巨大なコードブロックを
      意図的に強制分割するものである。

3.  **Markdown を意識した改行での分割:**
    * 探索の終点以前にある最後の二重改行（`\n\n`）を優先する。
    * 長さの上限が指定されていれば、上限以前の最後の単一改行（`\n`）にフォールバックする。
    * 選んだ改行の分割位置は、コードフェンスのブロック内であってはならない。

4.  **フォールバック動作:**
    * `idealMaxLength` が無い場合は、従来の保守的な動作を保つ: 安全なブロック境界が無ければ
      `content.length` を返す（分割しない）。
    * `idealMaxLength` がある場合は、より安全な境界が無ければ上限値を返す。これにより、1 行だけの
      非常に長い行が、いつまでも成長し続ける 1 つの pending 描画項目として残ることを防ぐ。
*/

/**
 * Finds the next standalone fenced-code delimiter at or after `from`, using
 * MarkdownDisplay's line-matching rules and returning its index and full match.
 * The run length matters: `indexOf('```')` matches
 * only the first 3 chars of a longer run, so callers must advance past the whole
 * run (index + length) or a 6-backtick fence would be miscounted as two.
 *
 * 日本語
 * `from` 以降にある次の単独のコードフェンス区切りを、MarkdownDisplay の行マッチング規則で探し、
 * その位置と完全なマッチ結果を返す。記号の連続の長さが重要である: `indexOf('```')` はより長い連続の
 * 先頭 3 文字にしかマッチしないので、呼び出し側は連続全体（index + 長さ）を越えて進まなければならない。
 * さもないと 6 個のバッククォートのフェンスが 2 つと数え間違えられる。
 * 【補足】行単位で走査し、行頭の空白を飛ばして ``` または ~~~ で始まる行だけを CODE_FENCE_RE で厳密に判定する。
 * 区切りの後ろ（情報文字列。言語名など）に ` を含む行はフェンスとみなさない。CommonMark ではバッククォートの
 * フェンスだけの規則だが、この事前判定では ~~~ のフェンスでも同様に除外している。
 * 行末の \r（CRLF）は判定前に取り除く。
 */
const findNextFence = (
  content: string,
  from: number,
): { index: number; match: RegExpExecArray } | null => {
  let lineStart = from === 0 ? 0 : content.lastIndexOf('\n', from - 1) + 1;
  while (lineStart < content.length) {
    const newlineIndex = content.indexOf('\n', lineStart);
    const lineEnd = newlineIndex === -1 ? content.length : newlineIndex;
    // This pre-filter must remain a superset of CODE_FENCE_RE.
    // この事前フィルターは CODE_FENCE_RE の上位集合（CODE_FENCE_RE が受け付ける行をすべて通す条件）であり続けなければならない。
    let delimiterStart = lineStart;
    while (content[delimiterStart] === ' ') delimiterStart++;
    if (
      delimiterStart >= from &&
      (content.startsWith('```', delimiterStart) ||
        content.startsWith('~~~', delimiterStart))
    ) {
      let delimiterEnd = delimiterStart + 3;
      while (content[delimiterEnd] === content[delimiterStart]) delimiterEnd++;
      if (content.slice(delimiterEnd, lineEnd).includes('`')) {
        lineStart = lineEnd + 1;
        continue;
      }
      const contentEnd =
        newlineIndex !== -1 && content[lineEnd - 1] === '\r'
          ? lineEnd - 1
          : lineEnd;
      const match = CODE_FENCE_RE.exec(content.slice(lineStart, contentEnd));
      if (!match) {
        lineStart = lineEnd + 1;
        continue;
      }
      return {
        index: delimiterStart,
        match,
      };
    }
    lineStart = lineEnd + 1;
  }
  return null;
};

/**
 * Returns the fenced code block (``` or ~~~) that encloses `indexToTest`, or
 * null when the index is not inside one. Reports the fence's start index, its
 * exact opening delimiter run (e.g. "```" or "~~~~") and the info string that
 * followed it on the same line (e.g. "python", "ts"), so a split can re-open an
 * identical fence. Open/close matching mirrors CommonMark / MarkdownDisplay: a
 * fence only closes a block opened with the SAME character AND a run at least as
 * long, followed only by spaces/tabs. A ``` inside a ~~~ block, a shorter run,
 * or a marker followed by content does not toggle the state.
 *
 * 日本語
 * `indexToTest` を囲むコードフェンスのブロック（``` または ~~~）を返す。その位置がブロック内でなければ null。
 * フェンスの開始位置、正確な開始区切りの連続（例: "```" や "~~~~"）、同じ行でその後に続く情報文字列
 * （例: "python"、"ts"）を報告するので、分割時に同一のフェンスを開き直せる。開閉の対応は CommonMark /
 * MarkdownDisplay に合わせている: フェンスがブロックを閉じるのは、「同じ文字」で開かれ、かつ「少なくとも同じ長さ」
 * の連続で、後ろに空白/タブしか無い場合だけ。~~~ ブロック内の ```、より短い連続、後ろに内容がある記号は状態を切り替えない。
 * 【補足】onClosed コールバックは、走査中に閉じたブロックごとに (開始位置, 閉じフェンスの位置) で呼ばれる。
 * findLastSafeSplitPoint() や getFencedCodeBlocks() が「閉じたブロックの一覧」を得るために使う。
 */
const getEnclosingFence = (
  content: string,
  indexToTest: number,
  onClosed?: (startIndex: number, endIndex: number) => void,
): { startIndex: number; delimiter: string; infoString: string } | null => {
  let open: { delimiter: string; index: number } | null = null;
  let searchPos = 0;
  while (searchPos < content.length) {
    const fence = findNextFence(content, searchPos);
    if (!fence || fence.index >= indexToTest) break;
    if (!open) {
      open = { delimiter: fence.match[1]!, index: fence.index };
    } else if (isClosingCodeFence(fence.match, open.delimiter)) {
      onClosed?.(open.index, fence.index);
      open = null;
    }
    searchPos = fence.index + fence.match[1]!.length;
  }
  if (!open) return null;
  const newlineIndex = content.indexOf('\n', open.index);
  const fenceLineEnd = newlineIndex === -1 ? content.length : newlineIndex;
  return {
    startIndex: open.index,
    delimiter: open.delimiter,
    infoString: content.slice(open.index + open.delimiter.length, fenceLineEnd),
  };
};

/**
 * When `index` sits inside an open fenced code block, returns that block's
 * language and gutter start line; otherwise null. Lets the streaming commit
 * loop tell a tall code block (safe to hard-split via splitFencedMarkdown) apart
 * from other tall blocks like tables/lists (which must stay whole), and from
 * whole-source blocks like mermaid (which must not be split mid-diagram).
 *
 * 日本語
 * `index` が開いたままのコードフェンスのブロック内にあれば、そのブロックの言語と行番号（ガター）の開始行を返し、
 * そうでなければ null。これにより、ストリーミングの確定ループは、背の高いコードブロック（splitFencedMarkdown で
 * 強制分割しても安全）を、表やリストのような他の背の高いブロック（分割せず丸ごと保つ必要がある）や、
 * mermaid のようなソース全体が必要なブロック（図の途中で分割してはならない）と区別できる。
 */
export const getEnclosingFenceInfo = (
  content: string,
  index: number,
): { lang: string | null; startLine: number } | null => {
  const fence = getEnclosingFence(content, index);
  return fence ? parseCodeFenceInfo(fence.infoString) : null;
};

/** Code and fence info as Ink reads them, including fences indented past three spaces. （Ink が読むとおりのコードとフェンス情報を返す。3 スペースを超えてインデントされたフェンスも含む） */
export function getFencedCodeBlocks(markdown: string) {
  const content = markdown.replaceAll('\r\n', '\n');
  const blocks: Array<{ info: string; value: string }> = [];
  const collect = (start: number, end: number) => {
    const newline = content.indexOf('\n', start);
    const opening = content.slice(
      start,
      newline === -1 ? content.length : newline,
    );
    blocks.push({
      info: CODE_FENCE_RE.exec(opening)?.[2]?.trim() ?? '',
      value: newline === -1 ? '' : content.slice(newline + 1, end),
    });
  };
  const open = getEnclosingFence(content, content.length, (start, end) =>
    collect(start, content.lastIndexOf('\n', end)),
  );
  if (open) collect(open.startIndex, content.length);
  return blocks;
}

// 【補足】ファイル冒頭の「背景と目的」で説明した分割位置の探索の本体。戻り値は分割位置（文字インデックス）で、
// content.length なら「分割しない」を意味する。呼び出し元: packages/cli/src/ui/hooks/use-llm-stream.ts。
export const findLastSafeSplitPoint = (
  content: string,
  idealMaxLength?: number,
) => {
  const hasLengthCap = idealMaxLength !== undefined;
  const searchEnd = hasLengthCap
    ? Math.min(Math.max(idealMaxLength, 0), content.length)
    : content.length;

  if (hasLengthCap && content.length <= searchEnd) {
    return content.length;
  }

  const closedBlocks: Array<{ start: number; end: number }> = [];
  const enclosingFence = getEnclosingFence(content, searchEnd, (start, end) => {
    closedBlocks.push({ start, end });
  });
  if (enclosingFence) {
    // The end of the content is contained in a code block. Split right before.
    //
    // 日本語
    // 内容の末尾がコードブロックの中なので、そのブロックの直前で分割する。
    return hasLengthCap && enclosingFence.startIndex === 0
      ? searchEnd
      : enclosingFence.startIndex;
  }

  // Candidates move backwards, so each closed block is visited at most once
  // rather than re-scanning all fences for every rejected newline.
  //
  // 日本語
  // 候補は後ろへ向かって移動するので、却下された改行ごとにすべてのフェンスを走査し直すのではなく、
  // 閉じた各ブロックは高々 1 回しか訪れない。
  // 【補足】blockIndex をクロージャで共有して単調に減らすことで、全体を O(候補数 + ブロック数) に抑えている。
  let blockIndex = closedBlocks.length - 1;
  const isInsideClosedBlock = (index: number): boolean => {
    while (blockIndex >= 0 && index <= closedBlocks[blockIndex]!.start) {
      blockIndex--;
    }
    return blockIndex >= 0 && index <= closedBlocks[blockIndex]!.end;
  };

  // Search for the last double newline (\n\n) not in a code block.
  //
  // 日本語
  // コードブロック内を除いて最後の二重改行を探す。
  let searchStartIndex = searchEnd;
  while (searchStartIndex >= 0) {
    const dnlIndex = content.lastIndexOf('\n\n', searchStartIndex);
    if (dnlIndex === -1) {
      // No more double newlines found.
      //
      // 日本語
      // これ以上二重改行は見つからない。
      break;
    }

    const potentialSplitPoint = dnlIndex + 2;
    if (
      potentialSplitPoint <= searchEnd &&
      !isInsideClosedBlock(potentialSplitPoint)
    ) {
      return potentialSplitPoint;
    }

    // If potentialSplitPoint was inside a code block,
    // the next search should start *before* the \n\n we just found to ensure progress.
    //
    // 日本語
    // potentialSplitPoint がコードブロック内だった場合、確実に先へ進むよう、次の探索は今見つけた
    // \n\n の「前」から始める。
    searchStartIndex = dnlIndex - 1;
  }

  // 【補足】長さ上限がある場合だけ、単一改行での分割にフォールバックする（blockIndex は走査をやり直すためリセット）。
  if (hasLengthCap) {
    blockIndex = closedBlocks.length - 1;
    searchStartIndex = searchEnd;
    while (searchStartIndex >= 0) {
      const nlIndex = content.lastIndexOf('\n', searchStartIndex);
      if (nlIndex === -1) {
        break;
      }

      const potentialSplitPoint = nlIndex + 1;
      if (
        potentialSplitPoint <= searchEnd &&
        !isInsideClosedBlock(potentialSplitPoint)
      ) {
        return potentialSplitPoint;
      }

      searchStartIndex = nlIndex - 1;
    }
  }

  // Without a length cap, keep the historical behavior: only split on a safe
  // block boundary. With a cap, fall back to the cap so a single long line
  // cannot remain one ever-growing pending render item forever.
  //
  // 日本語
  // 長さ上限が無い場合は従来の動作を保つ: 安全なブロック境界でのみ分割する。上限がある場合は上限値に
  // フォールバックし、1 行だけの長い行がいつまでも成長し続ける 1 つの pending 描画項目として残らないようにする。
  return hasLengthCap ? searchEnd : content.length;
};

/**
 * Internal fence info-string directive carrying the gutter start line for a
 * code block that streaming split across commits. It rides on the re-opened
 * fence's info line — which is a delimiter line, never rendered as content — so
 * it never shows on screen; it only lets `parseCodeFenceInfo` restore
 * continuous line numbering. Namespaced to avoid colliding with real info
 * strings.
 *
 * 日本語
 * ストリーミングで確定をまたいで分割されたコードブロックについて、行番号（ガター）の開始行を運ぶ
 * 内部用のフェンス情報文字列の指示子。開き直したフェンスの情報行 — 区切り行であって内容としては決して
 * 描画されない — に載せるので画面には現れず、`parseCodeFenceInfo` が連続した行番号を復元するためだけに使われる。
 * 本物の情報文字列と衝突しないよう名前空間（`qwen-code:`）を付けている。
 * 【補足】例: "```ts qwen-code:start-line=42" → 言語 ts、行番号は 42 から。
 */
const START_LINE_DIRECTIVE_RE = /\s*\bqwen-code:start-line=(\d+)\b/;

/**
 * Parses a fenced code block's info string into its language (first token, with
 * the internal start-line directive removed) and the gutter start line (1 when
 * no directive is present). Shared by MarkdownDisplay so the directive never
 * leaks into language detection.
 *
 * 日本語
 * コードフェンスのブロックの情報文字列を、言語（内部用の開始行指示子を除いた最初のトークン）と
 * 行番号の開始行（指示子が無ければ 1）に解析する。MarkdownDisplay と共有しているので、指示子が
 * 言語の判定に漏れ込むことはない。
 */
export const parseCodeFenceInfo = (
  info: string | undefined | null,
): { lang: string | null; startLine: number } => {
  const raw = info ?? '';
  const directive = raw.match(START_LINE_DIRECTIVE_RE);
  const startLine = directive ? Math.max(1, Number(directive[1])) : 1;
  const lang = raw.replace(START_LINE_DIRECTIVE_RE, '').trim().split(/\s+/)[0];
  return { lang: lang || null, startLine };
};

/** Counts code lines shown in the committed head of a fenced block, i.e. the
 * lines after the opening fence line up to `splitPoint`. Used to advance the
 * re-opened tail's start line so its gutter continues instead of resetting.
 * （フェンスのブロックのうち確定済みの先頭部分に表示されるコード行数、つまり開始フェンス行の後から
 * `splitPoint` までの行数を数える。開き直した後半部分の開始行を進め、行番号が 1 に戻らず続くようにするために使う） */
const countHeadContentLines = (
  content: string,
  fenceStartIndex: number,
  splitPoint: number,
): number => {
  const headFromFence = content.slice(fenceStartIndex, splitPoint);
  const newlineCount = (headFromFence.match(/\n/g) || []).length;
  // The opening fence line owns the first newline; every newline after it ends
  // one completed content line.
  //
  // A head that stops mid-line was previously counted as if that line were
  // finished, which advanced the tail's gutter one line too far: the tail's
  // first row is the *remainder* of that same source line, not the next one.
  // Splitting ````js\naaa\nbbb\nccc\n```` at 12
  // put `bb` at the end of the head and `b` at the start of the tail, then
  // labelled the tail start-line 3 -- so every line number after a mid-line
  // split was off by one. A completed line and a partial one both leave the
  // same number of newlines behind, so neither needs a special case.
  //
  // 日本語
  // 開始フェンス行が最初の改行を持ち、それ以降の改行はそれぞれ 1 つの完結した内容行の終わりを表す。
  //
  // 行の途中で終わる先頭部分は、以前はその行が完結したかのように数えられており、後半部分の行番号を 1 行
  // 進めすぎていた: 後半部分の最初の行は、次の行ではなく同じソース行の「残り」だからである。
  // ````js\naaa\nbbb\nccc\n```` を 12 で分割すると、先頭部分の末尾に `bb`、後半部分の先頭に `b` が来るが、
  // 後半部分の開始行を 3 としていた — そのため行の途中での分割以降、すべての行番号が 1 ずれていた。
  // 完結した行も途中の行も、残す改行の数は同じなので、どちらにも特別扱いは要らない。
  return Math.max(newlineCount - 1, 0);
};

/**
 * Splits `content` at `splitPoint` into a head (committed to <Static>) and a
 * tail (kept pending) for streaming render.
 *
 * `findLastSafeSplitPoint` prefers block boundaries, but with a length cap it
 * may deliberately hard-split INSIDE a fenced code block to bound an oversized
 * leading block (so the live pending frame stays within the viewport). A naive
 * substring split there breaks rendering: the head becomes an unterminated
 * fence and the tail, now missing its opening fence, renders as plain prose —
 * losing syntax highlighting and line numbers.
 *
 * This helper makes both halves valid standalone markdown: when the split lands
 * strictly inside a fence, it closes the fence at the end of the head and
 * re-opens an identical fence (same delimiter run and info string) at the start
 * of the tail. When the split is not inside a fence it is a plain substring
 * split, identical to the previous behavior.
 *
 * 日本語
 * ストリーミング描画のため、`content` を `splitPoint` で先頭部分（<Static> に確定）と後半部分（pending のまま）に分割する。
 *
 * `findLastSafeSplitPoint` はブロック境界を優先するが、長さ上限がある場合は、巨大な先頭ブロックを抑えるため
 * （ライブの pending フレームがビューポートに収まるように）コードフェンスのブロックの「内側」で意図的に
 * 強制分割することがある。そこで素朴に部分文字列で分割すると描画が壊れる: 先頭部分は閉じられていない
 * フェンスになり、開始フェンスを失った後半部分は普通の文章として描画される — シンタックスハイライトも
 * 行番号も失われる。
 *
 * このヘルパーは両方を単独で正しい Markdown にする: 分割位置がフェンスの厳密に内側なら、先頭部分の末尾で
 * フェンスを閉じ、後半部分の先頭で同一のフェンス（同じ区切りの連続と情報文字列）を開き直す。フェンスの
 * 内側でなければ、従来と同じ単純な部分文字列の分割になる。
 */
export const splitFencedMarkdown = (
  content: string,
  splitPoint: number,
): { before: string; after: string } => {
  const before = content.slice(0, splitPoint);
  const after = content.slice(splitPoint);
  if (splitPoint <= 0 || splitPoint >= content.length) {
    return { before, after };
  }

  const fence = getEnclosingFence(content, splitPoint);
  if (!fence) {
    return { before, after };
  }

  // A closing fence must carry no info string; the re-opened fence restores the
  // original delimiter run and language so the tail keeps its highlighting, and
  // advances the start-line directive so the tail's gutter continues instead of
  // resetting to 1.
  //
  // 日本語
  // 閉じフェンスは情報文字列を持ってはならない。開き直すフェンスは元の区切りの連続と言語を復元して後半部分の
  // ハイライトを保ち、さらに開始行の指示子を進めて、後半部分の行番号が 1 に戻らず続くようにする。
  const closingFence = fence.delimiter;
  const { startLine: headStart } = parseCodeFenceInfo(fence.infoString);
  const tailStart =
    headStart + countHeadContentLines(content, fence.startIndex, splitPoint);
  const baseInfo = fence.infoString
    .replace(START_LINE_DIRECTIVE_RE, '')
    .replace(/\s+$/, '');
  const directive = `qwen-code:start-line=${tailStart}`;
  // A language-less fence has no base info, so omit the separating space to
  // avoid a stray leading space in the re-opened fence's info string.
  // 言語指定の無いフェンスには元の情報が無いので、区切りの空白を省き、開き直したフェンスの情報文字列の
  // 先頭に余計な空白が入らないようにする。
  const reopeningFence = `${fence.delimiter}${
    baseInfo ? `${baseInfo} ${directive}` : directive
  }`;
  const beforeWithClose = before.endsWith('\n')
    ? `${before}${closingFence}\n`
    : `${before}\n${closingFence}\n`;
  const afterWithReopen = `${reopeningFence}\n${after}`;
  return { before: beforeWithClose, after: afterWithReopen };
};
