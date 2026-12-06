/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Permission checks for entering and leaving a git worktree.
 *
 * The baseline has no permission self-check for either tool, so this aligns
 * with it: absent a rule the call runs silently. Rules still apply, so a user
 * can deny or ask for one.
 *
 * 日本語
 * git worktree（同じリポジトリの別作業ツリー）への移動・離脱の権限チェック。
 *
 * 基準となる実装（baseline）はどちらのツールにも権限の自己チェックを持たないので、それに合わせる:
 * ルールがなければ確認なしで実行する。ルールは適用されるので、ユーザーは deny や ask を指定できる。
 *
 * 【補足】このファイルの役割: EnterWorktree / ExitWorktree 用のチェッカーを alwaysAllowChecker() で作り、
 * 決定ポイントだけツールごとに分ける。checker-registry.ts で登録される。
 */

import { alwaysAllowChecker, type HostToolChecker } from '../rule-precedence.js';

export function createEnterWorktreeToolChecker(
  toolName: string,
): HostToolChecker {
  return alwaysAllowChecker(toolName, 'enter_worktree_default.allow');
}

export function createExitWorktreeToolChecker(
  toolName: string,
): HostToolChecker {
  return alwaysAllowChecker(toolName, 'exit_worktree_default.allow');
}
