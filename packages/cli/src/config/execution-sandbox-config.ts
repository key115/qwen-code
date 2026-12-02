/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: settings.json の tools.executionSandbox 設定から、シェルコマンドを
// サンドボックス（bwrap または Landlock による Linux のプロセス隔離）内で実行するためのポリシーを作る。
// - 呼び出し元: packages/cli/src/config/config.ts（Config 生成時）と packages/cli/src/commands/sandbox.ts。
// - 返したポリシー（ShellExecutionSandboxPolicy）は core 側の Config に渡され、シェル実行時に使われる。
import path from 'node:path';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { sandboxAsset } from '@qwen-code/qwen-code-core/sandbox/sandbox-execution.js';
import type { ShellExecutionSandboxPolicy } from '@qwen-code/qwen-code-core/config/config.js';
import type { ExecutionSandboxSettings } from './execution-sandbox-settings.js';

// 【補足】Linux 以外では対応する隔離機構が無いので、設定ミスとして例外を投げる。
// ポリシーの各項目:
// - requestedBackend: 使う隔離機構（未指定なら 'auto' で自動選択）
// - filesystem / network: 設定どおりのファイル・ネットワークのアクセス制限
// - workspace: 作業ディレクトリの絶対パス
// - installation: 同梱の補助バイナリー（bwrap-relay）があるディレクトリ
// - state: サンドボックスの状態を置く実行時ディレクトリ
export function createExecutionSandboxPolicy(
  settings: ExecutionSandboxSettings,
  workspace: string,
): ShellExecutionSandboxPolicy {
  if (process.platform !== 'linux') {
    throw new Error(
      'tools.executionSandbox requires Linux with a compatible bwrap or Landlock backend.',
    );
  }
  return {
    requestedBackend: settings.backend ?? 'auto',
    filesystem: settings.filesystem,
    network: settings.network,
    workspace: path.resolve(workspace),
    installation: path.dirname(sandboxAsset('bwrap-relay')),
    state: path.join(Storage.getRuntimeBaseDir(), 'sandbox'),
  };
}
