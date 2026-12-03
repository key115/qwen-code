/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * 会话 id 派生只服务 daemon 的 fork / plain resume 区分；fork id 由 fork 流程自行生成。
 *
 * 日本語
 * セッション id の導出は、daemon が fork と通常の resume を区別するためだけに使う。
 * fork 先の id は fork 処理自身が生成する。
 */

// 【補足】このファイルの役割: ワーカー起動引数（argv 配列）からセッション id や fork 指定を
// 読み取る小さなユーティリティ群。packages/harness/cli/daemon-host.ts から再エクスポートされ、
// daemon 側（ホストプロセス）がリクエストを fork / resume / 新規のどれとして扱うかを
// 判定するのに使う。引数の書式は SDK が生成するもの（`--session-id <id>` など）を前提とする。

/**
 * 仅解析 SDK 当前生成的拆分式 --session-id / --resume 参数；不支持 --resume=<id>。
 * （SDK が現在生成する分割形式の --session-id / --resume 引数だけを解析する。--resume=<id> 形式には対応しない。）
 * 【補足】`--session-id=<id>` の `=` 形式は 2 つ目のループで拾うが、`--resume=<id>` は拾わない。
 * 値が無い（末尾に flag だけがある）場合は undefined を返す。
 */
export function findSessionIdArg(args: readonly string[]): string | undefined {
  const index = args.findIndex(
    (arg) => arg === '--session-id' || arg === '--resume',
  );
  if (index >= 0 && index + 1 < args.length) {
    return args[index + 1];
  }
  for (const arg of args) {
    if (arg.startsWith('--session-id=')) {
      return arg.slice('--session-id='.length);
    }
  }
  return undefined;
}

/**
 * 只认 `--session-id`（拆分式与 `=` 式），不把 `--resume` 当成本会话 id 声明。fork 语义
 * 下 `--resume <id>` 携带的是源会话 id，把它当本会话 id 会让 fork 退化成 resume；daemon
 * 的 fork 派生走本函数，plain resume 仍走 `findSessionIdArg`。
 *
 * 日本語
 * `--session-id`（分割形式と `=` 形式）だけを認め、`--resume` を自セッション id の宣言と
 * みなさない。fork の意味では `--resume <id>` が運ぶのは fork 元セッションの id であり、
 * これを自セッション id と扱うと fork が resume に退化してしまう。daemon の fork 時の
 * id 導出は本関数を使い、通常の resume は引き続き `findSessionIdArg` を使う。
 */
export function findSessionIdOnlyArg(
  args: readonly string[],
): string | undefined {
  const index = args.findIndex((arg) => arg === '--session-id');
  if (index >= 0 && index + 1 < args.length) {
    return args[index + 1];
  }
  for (const arg of args) {
    if (arg.startsWith('--session-id=')) {
      return arg.slice('--session-id='.length);
    }
  }
  return undefined;
}

/**
 * argv 是否声明了 fork（`--fork-session` 是布尔 flag，SDK 只推裸 flag，不产值）。
 * （argv が fork を宣言しているか。`--fork-session` は真偽値フラグで、SDK は値なしのフラグだけを渡す。）
 */
export function hasForkSessionArg(args: readonly string[]): boolean {
  return args.some((arg) => arg === '--fork-session');
}
