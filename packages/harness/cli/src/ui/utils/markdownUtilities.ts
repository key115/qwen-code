/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Markdown テキストを「書式を壊さずに分割できる位置」で区切るための
// ヘルパー。ストリーミングで届くモデル応答を、確定済み部分（再描画しない静的領域）と
// 末尾の更新中部分に分けるときなどに使う想定。
// 【補足】現時点で harness/cli 内の本番コードから findLastSafeSplitPoint を import している箇所は
// 見当たらず、markdownUtilities.test.ts だけが使っている（Grep で確認）。

/*
**Background & Purpose:**

The `findSafeSplitPoint` function is designed to address the challenge of displaying or processing large, potentially streaming, pieces of Markdown text. When content (e.g., from an LLM like Gemini) arrives in chunks or grows too large for a single display unit (like a message bubble), it needs to be split. A naive split (e.g., just at a character limit) can break Markdown formatting, especially critical for multi-line elements like code blocks, lists, or blockquotes, leading to incorrect rendering.

This function aims to find an *intelligent* or "safe" index within the provided `content` string at which to make such a split, prioritizing the preservation of Markdown integrity.

**Key Expectations & Behavior (Prioritized):**

1.  **No Split if Short Enough:**
    * If `content.length` is less than or equal to `idealMaxLength`, the function should return `content.length` (indicating no split is necessary for length reasons).

2.  **Code Block Integrity (Highest Priority for Safety):**
    * The function must try to avoid splitting *inside* a fenced code block (i.e., between ` ``` ` and ` ``` `).
    * If `idealMaxLength` falls within a code block:
        * The function will attempt to return an index that splits the content *before* the start of that code block.
        * If a code block starts at the very beginning of the `content` and `idealMaxLength` falls within it (meaning the block itself is too long for the first chunk), the function might return `0`. This effectively makes the first chunk empty, pushing the entire oversized code block to the second part of the split.
    * When considering splits near code blocks, the function prefers to keep the entire code block intact in one of the resulting chunks.

3.  **Markdown-Aware Newline Splitting (If Not Governed by Code Block Logic):**
    * If `idealMaxLength` does not fall within a code block (or after code block considerations have been made), the function will look for natural break points by scanning backwards from `idealMaxLength`:
        * **Paragraph Breaks:** It prioritizes splitting after a double newline (`\n\n`), as this typically signifies the end of a paragraph or a block-level element.
        * **Single Line Breaks:** If no double newline is found in a suitable range, it will look for a single newline (`\n`).
    * Any newline chosen as a split point must also not be inside a code block.

4.  **Fall back to `idealMaxLength`:**
    * If no "safer" split point (respecting code blocks or finding suitable newlines) is identified before or at `idealMaxLength`, and `idealMaxLength` itself is not determined to be an unsafe split point (e.g., inside a code block), the function may return a length larger than `idealMaxLength`, again it CANNOT break markdown formatting. This could happen with very long lines of text without Markdown block structures or newlines.

**In essence, `findSafeSplitPoint` tries to be a good Markdown citizen when forced to divide content, preferring structural boundaries over arbitrary character limits, with a strong emphasis on not corrupting code blocks.**
*/
// findSafeSplitPoint は、モデルの応答など、長い、または逐次受信する Markdown を複数の表示単位に分ける際、任意の文字数でコードブロック・一覧・引用などが壊れないように分割位置を探す。
// content.length が idealMaxLength 以下なら分割は不要なので元の長さを返す。
// 最優先でフェンス付きコードブロックの内部を避ける。
// 上限がブロック内なら開始位置より前を選び、ブロックが先頭から続いて長すぎる場合は 0 を返すこともある。
// これで最初の部分を空にしてもブロック全体を後ろに残せる。
// それ以外では上限から手前へ調べ、ブロック外でまず段落末の二重改行、次に単一改行を優先する。
// 上限以前に安全な区切りがない長い行などでは、書式を損なわないよう idealMaxLength より大きい長さを返す場合もある。
// 【注意: 実装との差異】上の説明は findSafeSplitPoint(content, idealMaxLength) という関数を前提に
// しているが、このファイルに実装されているのは引数が content だけの findLastSafeSplitPoint で、
// idealMaxLength による上限は無い。実装は「末尾がコードブロック内ならその開始位置、そうでなければ
// コードブロック外の最後の二重改行の直後、どちらも無ければ content.length」を返す。

/**
 * Checks if a given character index within a string is inside a fenced (```) code block.
 * @param content The full string content.
 * @param indexToTest The character index to test.
 * @returns True if the index is inside a code block's content, false otherwise.
 */
// 全文 content の文字位置 indexToTest がフェンス付きコードブロックの本文内なら true を返す。
const isIndexInsideCodeBlock = (
  content: string,
  indexToTest: number,
): boolean => {
  // 【補足】先頭から indexToTest より前にある ``` の個数を数える。奇数個なら「開いたまま閉じていない」
  // ＝コードブロック内。例: "a ```js x``` b" の x の位置では ``` が 1 個 → 内側。
  // 簡易判定なので ~~~ フェンスや、インラインコード中の ``` までは区別しない。
  let fenceCount = 0;
  let searchPos = 0;
  while (searchPos < content.length) {
    const nextFence = content.indexOf('```', searchPos);
    if (nextFence === -1 || nextFence >= indexToTest) {
      break;
    }
    fenceCount++;
    searchPos = nextFence + 3;
  }
  return fenceCount % 2 === 1;
};

/**
 * Finds the starting index of the code block that encloses the given index.
 * Returns -1 if the index is not inside a code block.
 * @param content The markdown content.
 * @param index The index to check.
 * @returns Start index of the enclosing code block or -1.
 */
// Markdown の content で index を含むコードブロックの開始位置を返す。
// ブロック外なら -1。
const findEnclosingCodeBlockStart = (
  content: string,
  index: number,
): number => {
  if (!isIndexInsideCodeBlock(content, index)) {
    return -1;
  }
  // 【補足】``` の開始と終了をペアで読み進め、index を囲むペア（終了が無い＝未閉鎖も含む）の
  // 開始位置を返す。
  let currentSearchPos = 0;
  while (currentSearchPos < index) {
    const blockStartIndex = content.indexOf('```', currentSearchPos);
    if (blockStartIndex === -1 || blockStartIndex >= index) {
      break;
    }
    const blockEndIndex = content.indexOf('```', blockStartIndex + 3);
    if (blockStartIndex < index) {
      if (blockEndIndex === -1 || index < blockEndIndex + 3) {
        return blockStartIndex;
      }
    }
    if (blockEndIndex === -1) break;
    currentSearchPos = blockEndIndex + 3;
  }
  return -1;
};

export const findLastSafeSplitPoint = (content: string) => {
  const enclosingBlockStart = findEnclosingCodeBlockStart(
    content,
    content.length,
  );
  if (enclosingBlockStart !== -1) {
    // The end of the content is contained in a code block. Split right before.
    // 内容の末尾がコードブロックの中なので、そのブロックの直前で分割する。
    return enclosingBlockStart;
  }

  // Search for the last double newline (\n\n) not in a code block.
  // コードブロック内を除いて最後の二重改行を探す。
  let searchStartIndex = content.length;
  while (searchStartIndex >= 0) {
    const dnlIndex = content.lastIndexOf('\n\n', searchStartIndex);
    if (dnlIndex === -1) {
      // No more double newlines found.
      // これ以上二重改行は見つからない。
      break;
    }

    const potentialSplitPoint = dnlIndex + 2;
    if (!isIndexInsideCodeBlock(content, potentialSplitPoint)) {
      return potentialSplitPoint;
    }

    // If potentialSplitPoint was inside a code block,
    // the next search should start *before* the \n\n we just found to ensure progress.
    // potentialSplitPoint がコードブロック内だった場合は、必ず先へ進めるよう、今見つけた二重改行より手前から次の検索を始める。
    searchStartIndex = dnlIndex - 1;
  }

  // If no safe double newline is found, return content.length
  // to keep the entire content as one piece.
  // 安全な二重改行が見つからなければ content.length を返し、内容全体を一つのまとまりに保つ。
  return content.length;
};
