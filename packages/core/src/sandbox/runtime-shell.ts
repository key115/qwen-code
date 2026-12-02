/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '../config/config.js';
import { ShellExecutionService } from '../services/shellExecutionService.js';
import type {
  ShellExecutionHandle,
  ShellExecutionConfig,
  ShellExecuteOptions,
  ShellOutputEvent,
} from '../services/shellExecutionService.js';
import { getShellContextEnvVars } from '../services/shellContextEnv.js';
import { sanitizeChildEnv } from '../utils/sanitize-child-env.js';
import { getShellPagerEnv } from '../utils/shell-pager-env.js';
import { sessionIdContext } from '../utils/sessionIdContext.js';
import { executeSandbox } from './execute-sandbox.js';
import { assertShellSandboxCwd } from './runtime-shell-policy.js';

// 【補足】このファイルの役割: シェルコマンド実行の入口。サンドボックス設定（Config.getShellExecutionSandbox()）の有無で
// 通常実行（ShellExecutionService.execute）とサンドボックス実行（execute-sandbox.ts の executeSandbox）を切り替える。
// 呼び出し元: packages/core/src/tools/shell.ts（Shell ツール）、packages/core/src/tools/monitor.ts、
// packages/core/src/services/cron-gate.ts、CLI 側の packages/cli/src/ui/hooks/shellCommandProcessor.ts（`!` シェルモード）など。

// 【補足】サンドボックス有効時の処理:
// 1. プロジェクトディレクトリと cwd がワークスペース内にあるか検証（assertShellSandboxCwd）。
// 2. 子プロセス用の環境変数を構築: Qwen 内部の秘密情報（API キー等）を除去した process.env（sanitizeChildEnv）+ QWEN_CODE 識別子 +
//    ページャー設定 + セッション ID 等。値が string でないもの（undefined）は filter で除外する。
//    filter の `(entry): entry is [string, string]` は型ガードで、結果の型を [string, string][] に絞り込む。
// 3. /bin/bash -c <command> をサンドボックス内で実行する。
// 同期的に投げられた例外も Promise.reject に変換し、呼び出し元が常に Promise のエラーとして扱えるようにしている。
export function executeRuntimeShell(
  runtime: Config,
  command: string,
  cwd: string,
  onOutput: (event: ShellOutputEvent) => void,
  signal: AbortSignal,
  usePty: boolean,
  config: ShellExecutionConfig = {},
  options: ShellExecuteOptions = {},
): Promise<ShellExecutionHandle> {
  const policy = runtime.getShellExecutionSandbox?.();
  if (!policy) {
    return ShellExecutionService.execute(
      command,
      cwd,
      onOutput,
      signal,
      usePty,
      config,
      options,
    );
  }
  try {
    assertShellSandboxCwd(policy, runtime.getTargetDir());
    assertShellSandboxCwd(policy, cwd);
    const env = Object.fromEntries(
      Object.entries({
        ...sanitizeChildEnv(process.env),
        QWEN_CODE: '1',
        TERM: 'xterm-256color',
        ...getShellPagerEnv(config.pager, {
          includeGitPager: usePty,
          platform: 'linux',
        }),
        ...sessionIdContext.run(runtime.getSessionId(), getShellContextEnvVars),
        QWEN_CODE_SESSION_ID: runtime.getSessionId(),
        QWEN_CODE_PROJECT_DIR: runtime.storage.getProjectDir(),
      }).filter(
        (entry): entry is [string, string] => typeof entry[1] === 'string',
      ),
    );
    return executeSandbox(
      policy,
      { executable: '/bin/bash', args: ['-c', command], cwd, env },
      onOutput,
      signal,
      usePty,
      config,
      options,
    );
  } catch (error) {
    return Promise.reject(error);
  }
}
