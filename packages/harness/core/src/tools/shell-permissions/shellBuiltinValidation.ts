/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Semantic read-only validation for shell builtins.
 *
 * Callers must perform shell-structure checks before invoking this module.
 * In particular, command substitution, variable expansion, redirection, and
 * background execution must already have been rejected. This validator only
 * reasons about a parsed simple-command token list.
 *
 * 日本語
 * シェル組み込みコマンド（builtin）が「読み取り専用か」を、引数の意味まで踏み込んで判定する。
 *
 * 呼び出し側は、このモジュールを呼ぶ前にシェル構文レベルのチェックを済ませておく必要がある。
 * 特に、コマンド置換（`$(...)`）、変数展開、リダイレクト、バックグラウンド実行（`&`）は
 * すでに拒否されている前提。このバリデータは、パース済みの単純コマンドのトークン列だけを見て判断する。
 */

// 【補足】このファイルの役割:
// シェルツールの権限判定（読み取り専用コマンドなら確認なしで実行を許可する仕組み）のうち、
// `echo` / `printf` といった builtin を個別に判定する小さなモジュール。
// - 呼び出し元: shellCommandValidation.ts の validateReadOnlyBuiltin() 呼び出し部
//   （単純コマンド 1 つ分のトークン配列を渡す）。
// - matched: false を返すと、shellReadOnlyCommandConfigs.ts の設定や正規表現ルールなど
//   既存の判定ロジックに委ねられる。
// - printf は一見無害だが、`-v` による変数代入や、数値変換での算術式評価
//   （配列添字経由でのコマンド実行）が可能なため、ここで厳しく絞っている。

// 【補足】判定結果の型。TypeScript の判別可能ユニオン（discriminated union）で、
// matched が false のときは readOnly プロパティ自体が存在しない。
// Java でいえば「対象外」「対象で readOnly=true/false」の 3 状態を表す sealed クラス階層に近い。
export type BuiltinReadOnlyResult =
  | { matched: false }
  | { matched: true; readOnly: boolean };

// 【補足】printf の数値変換（%d 等）に渡してよい引数の形。符号付き 10 進数、
// 16 進数（0x..）、bash の基数表記（例: 16#ff）、小数・指数表記のみを許可する。
const NUMERIC_PRINTF_ARGUMENT =
  /^[-+]?(?:0[xX][0-9a-fA-F]+|[0-9]+#[0-9a-zA-Z]+|[0-9]*\.?[0-9]+(?:[eE][-+]?[0-9]+)?)$/;

/**
 * Bash evaluates arguments for numeric printf conversions as arithmetic
 * expressions. Keep those arguments to numeric literals so array subscripts
 * and other expression syntax cannot create a second evaluation boundary.
 *
 * 日本語
 * bash は printf の数値変換（%d など）に対応する引数を算術式（arithmetic expression）として評価する。
 * そのため、これらの引数は数値リテラルに限定し、配列添字などの式構文によって
 * 「2 回目の評価」（そこでコマンド置換が実行されうる）が起きないようにする。
 *
 * 【補足】判定手順:
 * 1. `-v` などのオプションは拒否（`--` だけは許可）。
 * 2. 書式文字列に `$` を含むものは拒否。
 * 3. `%%`（リテラルの %）を除去したうえで、`%n`（書き込み系変換）や、
 *    `\0..`/`\x..`/`\u..` のようなエスケープを含む書式は拒否。
 * 4. 数値変換（%d, %x, %f など）や幅指定 `*` があれば、残りの引数がすべて数値リテラルかを確認。
 * 戻り値 true なら読み取り専用（安全）とみなす。
 */
function validatePrintf(tokens: readonly string[]): boolean {
  const firstArgument = tokens[1];
  if (firstArgument?.startsWith('-') && firstArgument !== '--') {
    // In particular, reject bash's `printf -v name ...`, which mutates shell
    // state rather than writing only to stdout.
    // 特に bash の `printf -v name ...` を拒否する。これは標準出力に書くだけでなく、
    // シェル変数を書き換える（シェルの状態を変更する）ため。
    return false;
  }

  const formatIndex = firstArgument === '--' ? 2 : 1;
  const format = tokens[formatIndex] ?? '';

  if (format.includes('$')) {
    return false;
  }

  const withoutEscapedPercent = format.replace(/%%/g, '');
  if (
    /%[-+ 0#']*[0-9.*]*(?:hh|ll|[lLhqjzZt])?n/.test(
      withoutEscapedPercent,
    )
  ) {
    return false;
  }

  if (
    /%[^%a-zA-Z]*(?:hh|ll|[lLhqjzZt])?\\[0-7xX]/.test(
      withoutEscapedPercent,
    ) || /\\[uU]/.test(withoutEscapedPercent)
  ) {
    return false;
  }

  const requiresNumericArguments =
    /%[-+ 0#']*[0-9.*]*(?:hh|ll|[lLhqjzZt])?[diouxXeEfFgGaA]/.test(
      withoutEscapedPercent,
    ) || /%[^%a-zA-Z]*\*/.test(withoutEscapedPercent);

  if (requiresNumericArguments) {
    return tokens
      .slice(formatIndex + 1)
      .every(
        (argument) =>
          !argument.includes('[') &&
          !argument.includes('`') &&
          !argument.includes('$(') &&
          NUMERIC_PRINTF_ARGUMENT.test(argument),
      );
  }

  return true;
}

/**
 * Validate a parsed shell builtin invocation.
 *
 * Only builtins that need argument semantics beyond the existing structured
 * command configs and narrow regex rules are handled here. `matched: false`
 * delegates every other command to those existing validators.
 *
 * 日本語
 * パース済みのシェル builtin 呼び出しを検証する。
 *
 * 既存の構造化コマンド設定（shellReadOnlyCommandConfigs.ts）や限定的な正規表現ルールでは
 * 扱いきれない「引数の意味」まで見る必要がある builtin だけをここで扱う。
 * `matched: false` は、それ以外のコマンドをすべて既存のバリデータに委ねることを意味する。
 *
 * @param tokens 【補足】単純コマンド 1 つ分のトークン配列（tokens[0] がコマンド名）。
 */
export function validateReadOnlyBuiltin(
  tokens: readonly string[],
): BuiltinReadOnlyResult {
  const command = tokens[0];

  switch (command) {
    case 'echo':
      return { matched: true, readOnly: true };
    case 'printf':
      return { matched: true, readOnly: validatePrintf(tokens) };
    default:
      return { matched: false };
  }
}
