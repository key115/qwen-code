/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen serve` デーモンが ACP（Agent Client Protocol）用の
// 子プロセス `qwen --acp` を起動するときに、親の serve オプションから子へ引き継ぐ
// 追加 CLI フラグを組み立てる小さなヘルパー。
// 主な呼び出し元は packages/cli/src/serve/run-qwen-serve.ts（bridge 生成時の
// `extraArgs` や、ワークスペース実行時の `forwardedArgs`）と、packages/cli/src/serve/server.ts の
// createServeApp()（既定 bridge 起動用の `acpChildArgs`）。
// 単体テストは packages/cli/src/serve/acp-child-extra-args.test.ts。

/**
 * Flags forwarded to a spawned `qwen --acp` child. Shared by `runQwenServe`
 * (injected channel factory) and `createServeApp`'s default bridge spawn.
 *
 * 日本語
 * 起動される `qwen --acp` 子プロセスへ転送するフラグ。`runQwenServe`
 * （注入されたチャネルファクトリ）と `createServeApp` の既定の bridge 起動の両方で共有される。
 *
 * 【補足】戻り値はフラグ配列。転送すべきフラグが 1 つも無い場合は空配列ではなく
 * `undefined` を返す。呼び出し側は `...(acpChildExtraArgs(opts) ? { extraArgs: ... } : {})`
 * のように「キー自体を付けない」判定に使うため、空配列と区別している。
 */
export function acpChildExtraArgs(opts: {
  experimentalLsp?: boolean;
  restoreAskUserQuestion?: boolean;
}): string[] | undefined {
  // 【補足】`...(cond ? [...] : [])` はスプレッド構文で、条件が真のときだけ要素を
  // 配列に追加する TypeScript/JavaScript の定番イディオム（Java の List#add を if で囲むのに相当）。
  // `=== true` で比較しているので、undefined（未指定）は false 扱いになる。
  const extraArgs = [
    ...(opts.experimentalLsp === true ? ['--experimental-lsp'] : []),
    ...(opts.restoreAskUserQuestion === true
      ? ['--restore-ask-user-question']
      : []),
  ];
  return extraArgs.length > 0 ? extraArgs : undefined;
}
