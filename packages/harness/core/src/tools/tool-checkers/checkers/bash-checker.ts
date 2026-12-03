/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Permission check for the shell tools: Bash, and Monitor, which runs commands
 * too.
 *
 * Shell is the widest tool in the set: one string can name many commands, read
 * paths, write paths and nested executions. `shellPermissions.ts` owns that
 * analysis; this file is the entry point that applies tool-level rules first and
 * carries the tool's own name into the command-level matching, because a rule is
 * written against the tool it was granted for (`Bash(git:*)`). Monitor's rules
 * are written under its own name.
 *
 * 日本語
 * シェル系ツール（Bash と、同じくコマンドを実行する Monitor）の権限チェック。
 *
 * シェルはツールの中で最も影響範囲が広い: 1 つの文字列に複数のコマンド、読み取りパス、書き込みパス、
 * 入れ子の実行を含められる。その分析は `shellPermissions.ts` が担い、このファイルはその入口として
 * まずツールレベルのルールを適用し、ツール自身の名前をコマンド単位の照合に引き渡す。ルールは
 * 許可対象のツール名で書かれる（`Bash(git:*)`）ためである。Monitor のルールは Monitor の名前で書かれる。
 */

import type { ToolCheckContext } from '../../../permissions/manager/decision/index.js';
import { PermissionModes } from '../../../permissions/manager/decision/index.js';
import { checkShellPermission } from '../../shell-permissions/shellPermissions.js';
import type { ToolPermissionReason } from '../checker-reasons.js';
import {
  type HostToolChecker,
  type ToolPermissionResult,
} from '../rule-precedence.js';
import { SHELL_TOOL_NAME } from '../../tool-names.js';
import type { ShellReadOnlyContext } from '../../shell-permissions/gitReadOnlySafety.js';
import { initializeShellParsers } from '../../../utils/shell-utils.js';
import {
  qwenInternalPathDeps,
  type InternalPathDeps,
} from '../../filesystem-permissions/internal-path-deps.js';

// 【補足】このファイルの役割: createShellToolChecker() は checker-registry.ts で Bash と Monitor の
// 2 つに登録される。中身の分析（コマンド分解、読み取り専用判定、パスのワークスペース判定、
// 危険コマンド検出など）は shell-permissions/shellPermissions.ts の checkShellPermission() に委ねる。

/**
 * Build the check for one shell-family tool. `monitor` runs commands too, and its
 * rules are written under its own name.
 *
 * 日本語
 * シェル系ツール 1 つ分のチェックを作る。`monitor` もコマンドを実行し、そのルールは自分の名前で書かれる。
 *
 * 【補足】処理の流れ:
 * 1. internalPaths（ハーネス内部パス情報）がコンテキストになければ補う
 * 2. command が空・非文字列なら deny（安全側）
 * 3. シェル構文パーサー（tree-sitter 等）を初期化（initializeShellParsers、非同期）
 * 4. 実行ディレクトリ executionCwd（セッションで cd した先）と、権限境界の permissionCwd
 *    （プロジェクトルート）を分けて checkShellPermission() に渡す
 * 5. Auto モードで ask の解決役（resolveAsk）がある場合は自動レビュー用に extra.shellExecutionCwd を付ける
 */
export function createShellToolChecker(
  toolName: string,
  getReadOnlyContext?: () => ShellReadOnlyContext,
  internalPaths: InternalPathDeps = qwenInternalPathDeps,
): HostToolChecker {
  return {
    async check(
      input: Record<string, unknown>,
      context: ToolCheckContext<ToolPermissionReason>,
    ): Promise<ToolPermissionResult> {
      const ctx = {
        ...context,
        internalPaths:
          context.internalPaths ?? internalPaths.resolve({ cwd: context.cwd }),
      };
      const { command } = input;
      if (typeof command !== 'string' || command.length === 0) {
        // Fail closed: without a command string there is nothing to analyse, and
        // a shell call is arbitrary code.
        // 安全側に倒す（fail closed）: コマンド文字列がなければ分析できず、シェル呼び出しは
        // 任意のコードを実行し得るため。
        return {
          kind: 'deny',
          extra: {
            decisionPoint: 'shell.no_command.deny',
            denialReason: {
              message: 'No command was provided, so it cannot be checked.',
              attribution: {
                type: 'other',
                reason: 'shell call without a command',
              },
              denialKind: 'permission-rule',
              decisionPoint: 'shell.no_command.deny',
            },
          },
        };
      }

      // The project root remains the permission boundary when the session
      // working directory changes.
      // セッションの作業ディレクトリが変わっても、権限の境界はプロジェクトルートのまま。
      const permissionCwd = ctx.cwd;
      await initializeShellParsers();
      const readOnlyContext = getReadOnlyContext?.();
      const executionCwd = readOnlyContext?.cwd ?? permissionCwd;

      const autoReview = ctx.mode === PermissionModes.Auto && !!ctx.resolveAsk;
      const result = checkShellPermission(
        { ...input, command, executionCwd, permissionCwd },
        ctx,
        toolName,
        readOnlyContext && { ...readOnlyContext, cwd: executionCwd },
        autoReview,
      );
      return autoReview
        ? {
            ...result,
            extra: { ...result.extra, shellExecutionCwd: executionCwd },
          }
        : result;
    },
  };
}

// 【補足】既定設定の Bash 用チェッカーのインスタンス（getReadOnlyContext なし）。
export const shellToolChecker = createShellToolChecker(SHELL_TOOL_NAME);
