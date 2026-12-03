/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: LLM がファイルを書き換える際に、コードを省略して
// 「(rest of methods ...)」「// unchanged code ...」のようなプレースホルダー（省略記号）だけを
// 書いてしまうミスを検出する。これを見逃すと、既存コードが省略記号に置き換わって消えてしまう。
// 【補足】調査時点では、このパッケージ内でテスト以外から detectOmissionPlaceholders() を
// 呼んでいる箇所は見つからなかった（上流の Edit/WriteFile ツールで使われていた名残の可能性。【推測】）。

// 【補足】省略を表す決まり文句（小文字・空白正規化後に比較）。`...` の直前の文言がこれに一致したら省略とみなす。
const OMITTED_PREFIXES = new Set([
  'rest of',
  'rest of method',
  'rest of methods',
  'rest of code',
  'unchanged code',
  'unchanged method',
  'unchanged methods',
]);

// 【補足】文字列が空でなく、すべて '.' で構成されているか（`....` のように点が続くケースを許すため）。
function isAllDots(str: string): boolean {
  if (str.length === 0) {
    return false;
  }
  for (let i = 0; i < str.length; i++) {
    if (str[i] !== '.') {
      return false;
    }
  }
  return true;
}

// 【補足】連続する空白・タブ・改行を 1 つの半角スペースにまとめ、前後の空白を除く。
// 例: "rest   of\tcode" → "rest of code"。正規表現を使わず 1 文字ずつ処理している。
function normalizeWhitespace(input: string): string {
  const segments: string[] = [];
  let current = '';

  for (const char of input) {
    if (char === ' ' || char === '\t' || char === '\n' || char === '\r') {
      if (current.length > 0) {
        segments.push(current);
        current = '';
      }
      continue;
    }
    current += char;
  }

  if (current.length > 0) {
    segments.push(current);
  }

  return segments.join(' ');
}

// 【補足】1 行が省略プレースホルダーなら正規化した文字列（例: "rest of code ..."）を、そうでなければ null を返す。
// 手順:
// 1. 前後の空白を除く。空行なら null。
// 2. 先頭の `//`（行コメント）と、全体を囲む `( ... )` を外す。
// 3. `...` が無ければ null。あれば、その前（prefix）と後（suffix）に分ける。
// 4. prefix が OMITTED_PREFIXES のどれかと一致しなければ null。
// 5. suffix は空か、点だけ（`....` の残り）でなければ null（説明文が続く行は誤検出しない）。
function normalizePlaceholder(line: string): string | null {
  let text = line.trim();
  if (!text) {
    return null;
  }

  if (text.startsWith('//')) {
    text = text.slice(2).trim();
  }

  if (text.startsWith('(') && text.endsWith(')')) {
    text = text.slice(1, -1).trim();
  }

  const ellipsisStart = text.indexOf('...');
  if (ellipsisStart < 0) {
    return null;
  }

  const prefixRaw = text.slice(0, ellipsisStart).trim().toLowerCase();
  const suffixRaw = text.slice(ellipsisStart + 3).trim();
  const prefix = normalizeWhitespace(prefixRaw);

  if (!OMITTED_PREFIXES.has(prefix)) {
    return null;
  }

  if (suffixRaw.length > 0 && !isAllDots(suffixRaw)) {
    return null;
  }

  return `${prefix} ...`;
}

/**
 * Detects shorthand omission placeholders such as:
 * - (rest of methods ...)
 * - (rest of code ...)
 * - (unchanged code ...)
 * - // rest of methods ...
 *
 * Returns all placeholders found as normalized tokens.
 *
 * 日本語
 * 次のような省略を表す略記プレースホルダーを検出する:
 * - (rest of methods ...)
 * - (rest of code ...)
 * - (unchanged code ...)
 * - // rest of methods ...
 *
 * 見つかったプレースホルダーをすべて正規化したトークンとして返す（無ければ空配列）。
 * 【補足】CRLF（Windows の改行）を LF に揃えてから 1 行ずつ判定する。
 */
export function detectOmissionPlaceholders(text: string): string[] {
  const lines = text.replaceAll('\r\n', '\n').split('\n');
  const matches: string[] = [];

  for (const rawLine of lines) {
    const normalized = normalizePlaceholder(rawLine);
    if (normalized) {
      matches.push(normalized);
    }
  }

  return matches;
}
