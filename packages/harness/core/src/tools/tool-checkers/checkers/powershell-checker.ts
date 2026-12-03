/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: PowerShell ツールの権限チェッカーを作る。checker-registry.ts で登録される。
// Bash 用の bash-checker.ts の PowerShell 版で、コマンドの分析は
// shell-permissions/powerShellPermissions.ts の checkPowerShellPermission() に委ねる。
// 処理の流れ: 1. internalPaths を補う 2. command が空なら deny（安全側）
// 3. 実行ディレクトリ（executionCwd、セッションで移動した先）と権限境界（permissionCwd、
//    プロジェクトルート）を分けて渡す 4. Auto モードで ask の解決役があれば自動レビュー用フラグを立てる
import type { HostToolChecker } from '../rule-precedence.js';
import { PermissionModes } from '../../../permissions/manager/decision/index.js';
import { checkPowerShellPermission } from '../../shell-permissions/powerShellPermissions.js';
import { POWERSHELL_TOOL_NAME } from '../../tool-names.js';
import type { ShellReadOnlyContext } from '../../shell-permissions/gitReadOnlySafety.js';
import {
  qwenInternalPathDeps,
  type InternalPathDeps,
} from '../../filesystem-permissions/internal-path-deps.js';

export function createPowerShellToolChecker(
  getExecutionContext?: () => ShellReadOnlyContext,
  internalPaths: InternalPathDeps = qwenInternalPathDeps,
): HostToolChecker {
  return {
    async check(input, context) {
      const ctx = {
        ...context,
        internalPaths:
          context.internalPaths ?? internalPaths.resolve({ cwd: context.cwd }),
      };
      const { command } = input;
      if (typeof command !== 'string' || !command.trim()) {
        return {
          kind: 'deny',
          extra: {
            denialReason: {
              message: 'No PowerShell command was provided.',
              attribution: { type: 'other', reason: 'Missing command' },
            },
          },
        };
      }
      return checkPowerShellPermission(
        {
          command,
          executionCwd: getExecutionContext?.().cwd ?? ctx.cwd,
          permissionCwd: ctx.cwd,
        },
        ctx,
        POWERSHELL_TOOL_NAME,
        ctx.mode === PermissionModes.Auto && !!ctx.resolveAsk,
      );
    },
  };
}
// 【補足】既定設定で作った共有インスタンス。
export const powerShellToolChecker = createPowerShellToolChecker();
