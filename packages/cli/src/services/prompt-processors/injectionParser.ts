/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: カスタムコマンドのプロンプト本文から `!{...}`（シェル注入）や
// `@{...}`（ファイル注入）の位置と中身を取り出す小さなパーサー。正規表現ではなく波括弧の数を
// 数える方式なので、`!{echo {a,b}}` のような入れ子の波括弧も正しく扱える。
// 呼び出し元: ./atFileProcessor.ts と ./shellProcessor.ts の process()。

/**
 * Represents a single detected injection site in a prompt string.
 *
 * 日本語
 * プロンプト文字列中で検出された 1 箇所の注入位置を表す。
 */
export interface Injection {
  /** The content extracted from within the braces (e.g., the command or path), trimmed. （波括弧の中から取り出した内容（コマンドやパスなど）。前後の空白は除去済み。） */
  content: string;
  /** The starting index of the injection (inclusive, points to the start of the trigger). （注入の開始位置。この位置を含み、開始記号の先頭を指す。） */
  startIndex: number;
  /** The ending index of the injection (exclusive, points after the closing '}'). （注入の終了位置。この位置は含まず、閉じ '}' の直後を指す。） */
  endIndex: number;
}

/**
 * Iteratively parses a prompt string to extract injections (e.g., !{...} or @{...}),
 * correctly handling nested braces within the content.
 *
 * This parser relies on simple brace counting and does not support escaping.
 *
 * 日本語
 * プロンプト文字列を反復的に解析して注入箇所（!{...} や @{...} など）を取り出す。
 * 内容中の入れ子になった波括弧も正しく扱う。
 * このパーサーは単純な波括弧の数え上げに依存しており、エスケープには対応しない。
 * 【補足】例: prompt = "a !{ls {x}} b"、trigger = '!{' なら
 * [{ content: 'ls {x}', startIndex: 2, endIndex: 11 }] を返す。
 * startIndex/endIndex は呼び出し側が substring() で前後のテキストを切り出すために使う。
 *
 * @param prompt The prompt string to parse. （解析するプロンプト文字列）
 * @param trigger The opening trigger sequence (e.g., '!{', '@{'). （開始記号の文字列）
 * @param contextName Optional context name (e.g., command name) for error messages. （エラーメッセージ用の任意の文脈名。コマンド名など）
 * @returns An array of extracted Injection objects. （取り出した Injection の配列）
 * @throws Error if an unclosed injection is found. （閉じられていない注入があれば Error を投げる）
 */
export function extractInjections(
  prompt: string,
  trigger: string,
  contextName?: string,
): Injection[] {
  const injections: Injection[] = [];
  let index = 0;

  while (index < prompt.length) {
    const startIndex = prompt.indexOf(trigger, index);

    if (startIndex === -1) {
      break;
    }

    let currentIndex = startIndex + trigger.length;
    // 【補足】開始記号の '{' を 1 つ数えた状態から始め、'{' で +1、'}' で -1 し、0 になった位置が対応する閉じ括弧。
    let braceCount = 1;
    let foundEnd = false;

    while (currentIndex < prompt.length) {
      const char = prompt[currentIndex];

      if (char === '{') {
        braceCount++;
      } else if (char === '}') {
        braceCount--;
        if (braceCount === 0) {
          const injectionContent = prompt.substring(
            startIndex + trigger.length,
            currentIndex,
          );
          const endIndex = currentIndex + 1;

          injections.push({
            content: injectionContent.trim(),
            startIndex,
            endIndex,
          });

          index = endIndex;
          foundEnd = true;
          break;
        }
      }
      currentIndex++;
    }

    // Check if the inner loop finished without finding the closing brace.
    // 内側のループが閉じ括弧を見つけずに終わったかを確認する。
    if (!foundEnd) {
      const contextInfo = contextName ? ` in command '${contextName}'` : '';
      // Enforce strict parsing (Comment 1) and clarify limitations (Comment 2).
      // 厳密な解析を強制し（Comment 1）、制限事項を明示する（Comment 2）。
      // 【補足】"Comment 1/2" は元のレビューコメントへの参照と思われる【推測】。閉じ忘れを黙って無視すると
      // 意図しない文字列がそのままモデルやシェルに渡るため、例外にしてコマンド実行を止める。
      throw new Error(
        `Invalid syntax${contextInfo}: Unclosed injection starting at index ${startIndex} ('${trigger}'). Ensure braces are balanced. Paths or commands with unbalanced braces are not supported directly.`,
      );
    }
  }

  return injections;
}
