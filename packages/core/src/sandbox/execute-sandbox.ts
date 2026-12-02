/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  ProcessLaunch,
  ShellExecutionConfig,
  ShellExecuteOptions,
  ShellOutputEvent,
} from '../services/shellExecutionService.js';
import { executeBwrap } from './bwrap-execution.js';
import { executeLandlock } from './landlock-execution.js';
import type {
  ExecutionSandboxPolicy,
  SandboxExecutionHandle,
} from './sandbox-execution.js';

// 【補足】このファイルの役割: サンドボックス実行の入口（ディスパッチャ）。解決済みの policy.effectiveBackend に応じて
// bwrap（bwrap-execution.ts）か Landlock（landlock-execution.ts）の実装に振り分ける。
// どちらのバックエンドを使うかの決定（自動検出・フォールバック）はここではなく、上位で policy に書き込まれてから渡される。
// 呼び出し元: packages/core/src/sandbox/runtime-shell.ts（シェルツールのサンドボックス実行）、
// packages/core/src/sandbox/file-worker-client.ts（ファイル操作ワーカーの起動）、packages/cli/src/commands/sandbox.ts。
// 【補足】Readonly<T> は全プロパティを読み取り専用にするユーティリティ型（コンパイル時のみの制約）。
// バックエンド未解決なら同期的に throw せず、Promise.reject で非同期エラーとして返す（async 関数と同じ振る舞いに揃える）。
export function executeSandbox(
  policy: Readonly<ExecutionSandboxPolicy>,
  payload: ProcessLaunch,
  onOutput: (event: ShellOutputEvent) => void,
  signal: AbortSignal,
  usePty = false,
  config: ShellExecutionConfig = {},
  options: ShellExecuteOptions = {},
): Promise<SandboxExecutionHandle> {
  if (policy.effectiveBackend === 'bwrap') {
    return executeBwrap(
      policy,
      payload,
      onOutput,
      signal,
      usePty,
      config,
      options,
    );
  }
  if (policy.effectiveBackend === 'landlock') {
    return executeLandlock(
      policy,
      payload,
      onOutput,
      signal,
      usePty,
      config,
      options,
    );
  }
  return Promise.reject(new Error('Sandbox backend was not resolved.'));
}
