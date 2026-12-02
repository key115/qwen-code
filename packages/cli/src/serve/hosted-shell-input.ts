/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Hosted（サーバー側でホストされる）セッションで、シェル実行ツール
// run_shell_command の入力（command / description）に「対になっていない UTF-16 サロゲート
// （unpaired surrogate）」が含まれていないかを検査する小さなユーティリティ。
// 不正な文字列は永続化（JSON 化）やハッシュ計算で壊れたり、プロセス引数として正しく渡せないため、
// 実行前に拒否する。
// 主な呼び出し元:
// - packages/cli/src/serve/hosted-workspace-tool-turn.ts（ツール呼び出しバッチの拒否判定）
// - packages/cli/src/serve/hosted-hook-session.ts の malformedShellInput() / shellRefusalOutput()
//   （Hook による入力書き換え後の検査）
import type { HookOutput } from '@qwen-code/qwen-code-core/hooks/types.js';

// 【補足】拒否理由のメッセージを生成する。hostedShellHookInputError() がこの文字列と
// 完全一致比較するため、文言を変えると Hook 経由の拒否検出が壊れる点に注意。
function unicodeError(field: string): string {
  return (
    'Hosted Shell ' +
    field +
    ' contains an unpaired UTF-16 surrogate. Provide valid Unicode and retry.'
  );
}

// 【補足】Hook の出力（HookOutput）の stopReason が、本ファイルが生成した Unicode エラー文言と
// 一致するかを調べ、一致すればその理由文字列を返す（一致しなければ undefined）。
// hosted-hook-session.ts の shellRefusalOutput() は、Hook 出力のサイズ超過時に stopReason へ
// hostedShellInputError() の結果を入れる。保存済み Hook 結果を再評価する際に
// 「Unicode 不正で止まった」ことをこの関数で復元する【推測】。
// toolName が unknown 型なのは、永続化データ由来の未検証値も受け取るため。
export function hostedShellHookInputError(
  toolName: unknown,
  output: HookOutput | undefined,
): string | undefined {
  if (toolName !== 'run_shell_command') return undefined;
  return ['command', 'description'].some(
    (field) => output?.stopReason === unicodeError(field),
  )
    ? output?.stopReason
    : undefined;
}

// 【補足】run_shell_command の入力オブジェクトを検査し、command / description のいずれかに
// サロゲート範囲（U+D800〜U+DFFF）の文字が含まれていればエラー文言を返す。
// 正規表現に u フラグを付けると、正しく対になったサロゲートペアは 1 つのコードポイントとして
// 扱われるため、[\uD800-\uDFFF] にマッチするのは「対になっていない」サロゲートだけになる。
// （Java の String も UTF-16 だが、Java の正規表現では同様の扱いに注意が必要。）
// 対象ツール以外や入力がオブジェクトでない場合は undefined（＝問題なし）を返す。
export function hostedShellInputError(
  toolName: unknown,
  input: unknown,
): string | undefined {
  if (toolName !== 'run_shell_command' || !input || typeof input !== 'object')
    return undefined;
  const args = input as Record<string, unknown>;
  for (const field of ['command', 'description']) {
    const value = args[field];
    if (typeof value === 'string' && /[\uD800-\uDFFF]/u.test(value))
      return unicodeError(field);
  }
  return undefined;
}
