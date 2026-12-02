/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readEnvironmentVariable } from './storage-paths-lite.js';
import type { Settings } from './settingsSchema.js';

/**
 * Whether LSP was opted into, independent of which surface asked.
 *
 * `--experimental-lsp` cannot reach hosts that build their own argv — the
 * Desktop client pins the daemon's arguments in Rust — so the setting and the
 * env pair exist as parallel entrances to one subsystem. The kill switch wins
 * over all of them, matching `QWEN_CODE_DISABLE_WORKFLOWS`.
 *
 * `settings` is the merged layer the caller already holds, so a workspace
 * value cannot leak in: `tools.lspEnabled` is registered in
 * `WORKSPACE_RESTRICTED_SETTINGS` and stripped before the merge. Both env keys
 * sit in `PROJECT_ENV_HARDCODED_EXCLUSIONS`, so no repository content can
 * spend the user's permissions by starting language servers on its own behalf.
 *
 * 日本語
 * どこから指定したかにかかわらず、LSP の明示的な有効化を判定する。
 * 自身で argv を組み立てるホストには `--experimental-lsp` が届かない。デスクトップクライアントは
 * デーモンの引数を Rust で固定する。そのため、同じサブシステムに対して、設定と環境変数の組からも
 * 有効化できる。`QWEN_CODE_DISABLE_WORKFLOWS` と同様に、無効化スイッチがすべてに優先する。
 * `settings` は呼び出し元が保持するマージ済みの設定。`tools.lspEnabled` は
 * `WORKSPACE_RESTRICTED_SETTINGS` に登録されてマージ前に除かれるため、ワークスペースの値は入らない。
 * 2 つの環境変数も `PROJECT_ENV_HARDCODED_EXCLUSIONS` にあり、リポジトリ内の設定から
 * ユーザーの権限で言語サーバーを勝手に起動できない。
 */
export function isLspOptedIn(
  argvExperimentalLsp: boolean | undefined,
  settings: Settings | undefined,
  env: Readonly<NodeJS.ProcessEnv> = process.env,
): boolean {
  // `readEnvironmentVariable` folds case on Windows, where a spawned process
  // sees `QWEN_CODE_ENABLE_LSP` however it was spelled. Without it a
  // lower-cased home `.env` key would be invisible here while the session host
  // honoured it, and the engine check would certify a session that starts
  // language servers.
  //
  // 日本語
  // Windows では起動したプロセスが表記にかかわらず `QWEN_CODE_ENABLE_LSP` を参照できるため、
  // `readEnvironmentVariable` も大文字と小文字を区別しない。
  // この処理がなければホームの `.env` にある小文字のキーをここで見落とす一方、
  // セッションホストでは有効になる。エンジンの検証は、言語サーバーを
  // 起動するセッションを誤って適合と判断する。
  if (readEnvironmentVariable(env, 'QWEN_CODE_DISABLE_LSP') === '1') {
    return false;
  }
  return (
    argvExperimentalLsp === true ||
    readEnvironmentVariable(env, 'QWEN_CODE_ENABLE_LSP') === '1' ||
    settings?.tools?.lspEnabled === true
  );
}
