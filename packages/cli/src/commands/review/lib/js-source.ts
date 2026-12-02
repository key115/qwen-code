/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * JavaScript source with its comments blanked. String and template literals
 * match first and are returned verbatim, so a `/*` or a `// …` line inside a
 * literal — a glob like `'packages/*'`, a URL, an agent prompt — never
 * triggers the comment arms and blanks real code up to the next `*\/`.
 * A regex literal is not modeled.
 */
// JavaScript のソース内のコメントを空白に置き換える。
// 先に文字列リテラルとテンプレートリテラルを照合してそのまま返すため、glob、URL、エージェントのプロンプトなど、リテラル内に現れるコメントの開始記号を実際のコメントと取り違えて、後続のコードまで空白にしない。
// 正規表現リテラルは扱わない。
export function stripComments(src: string): string {
  return src.replace(
    /'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|`(?:[^`\\]|\\.)*`|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g,
    (m) => (m.startsWith('/') ? ' ' : m),
  );
}
