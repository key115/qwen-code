/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { realpathSync } from 'node:fs';
import path from 'node:path';
import { getJsInterpreterCommand } from '../utils/runtime-info.js';
import type {
  ProcessLaunch,
  ShellExecutionConfig,
  ShellExecuteOptions,
  ShellOutputEvent,
} from '../services/shellExecutionService.js';
import { ShellExecutionService } from '../services/shellExecutionService.js';
import {
  resolveLandlockRunner,
  resolveStdinBridge,
} from './landlock-runner-path.js';
export { landlockRunnerPath } from './landlock-runner-path.js';
import {
  executeSandboxRelay,
  sandboxAsset,
  type ExecutionSandboxPolicy,
  type SandboxExecutionHandle,
} from './sandbox-execution.js';

// 【補足】このファイルの役割: Landlock（Linux 5.13+ のカーネル機能。非特権プロセスが自身のファイルアクセス権を
// 絞り込める LSM）をバックエンドにしたサンドボックス実行。bwrap が使えない環境（ユーザー名前空間が無効な
// コンテナ等）向けの代替手段で、ネイティブ補助バイナリ qwen-landlock-run が実際の制限を適用する。
// この実装の Landlock バックエンドはファイルシステムの書き込み制限のみを担い、ネットワーク遮断やパスの隠蔽（mask）はできないため、
// enforcement は常に 'partial'（部分的な強制）になる。
// 呼び出し元: packages/core/src/sandbox/execute-sandbox.ts（実行）、
// packages/core/src/sandbox/runtime-shell-policy.ts（probeLandlock による利用可否の事前確認）。

// 【補足】Landlock が使えるかを 2 段階で確認する（バックエンドの自動選択時に呼ばれる）。
// 1. 機能プローブ: `qwen-landlock-run --probe` を直接実行し、ABI バージョン（3 以上が必要）と enforcement を JSON で受け取る。
// 2. ポリシープローブ: 実際の policy で /usr/bin/true をサンドボックス実行し、confirmed かつ終了コード 0 になるか確かめる。
// network: 'closed' や maskedPaths の指定は Landlock では守れないので、最初から失敗させる（安全側）。
export async function probeLandlock(
  policy: ExecutionSandboxPolicy,
  signal: AbortSignal,
): Promise<{ abi: number; enforcement: 'partial' }> {
  if (policy.network !== 'open') {
    throw new Error('Landlock cannot enforce network: closed.');
  }
  if (policy.maskedPaths?.length)
    throw new Error('Landlock cannot enforce masked paths.');
  const runner = resolveLandlockRunner(policy.landlockPath);
  const handle = await ShellExecutionService.executeLaunch(
    {
      executable: runner,
      args: ['--probe'],
      cwd: policy.workspace,
      env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' },
    },
    () => {},
    signal,
    false,
    {},
  );
  const result = await handle.result;
  if (result.error || result.aborted || result.exitCode !== 0) {
    throw new Error(
      `Landlock capability probe failed: ${result.error?.message ?? (result.output || `exit ${result.exitCode}`)}`,
    );
  }
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(result.output.trim()) as Record<string, unknown>;
  } catch {
    throw new Error('Landlock capability probe returned an invalid report.');
  }
  if (
    typeof parsed['abi'] !== 'number' ||
    !Number.isInteger(parsed['abi']) ||
    parsed['abi'] < 3 ||
    parsed['enforcement'] !== 'partial'
  ) {
    throw new Error('Landlock capability probe returned an invalid report.');
  }
  const policyProbe = await executeLandlock(
    policy,
    {
      executable: '/usr/bin/true',
      args: [],
      cwd: policy.workspace,
      env: { PATH: '/usr/bin:/bin' },
    },
    () => {},
    signal,
  );
  const policyResult = await policyProbe.result;
  if (
    policyResult.sandboxStatus.state !== 'confirmed' ||
    policyResult.sandboxStatus.exitCode !== 0 ||
    policyResult.error ||
    policyResult.aborted
  ) {
    throw new Error(
      `Landlock policy probe failed: ${policyResult.error?.message || policyResult.output || policyResult.sandboxStatus.state}`,
    );
  }
  return { abi: parsed['abi'], enforcement: 'partial' };
}

// 【補足】Landlock でコマンドを隔離実行する。構造は bwrap-execution.ts の executeBwrap() と同じで、
// 共通処理は executeSandboxRelay() に任せ、ここではランナー引数とリレー起動コマンドを組み立てる。
export async function executeLandlock(
  policy: ExecutionSandboxPolicy,
  payload: ProcessLaunch,
  onOutput: (event: ShellOutputEvent) => void,
  signal: AbortSignal,
  usePty = false,
  config: ShellExecutionConfig = {},
  options: ShellExecuteOptions = {},
): Promise<SandboxExecutionHandle> {
  if (policy.network !== 'open')
    throw new Error('Landlock cannot enforce network: closed.');
  if (policy.maskedPaths?.length)
    throw new Error('Landlock cannot enforce masked paths.');
  const runner = resolveLandlockRunner(policy.landlockPath);
  const relay = sandboxAsset('landlock-relay');
  const inputBridge = payload.inheritStdin
    ? resolveStdinBridge(policy.landlockPath)
    : undefined;
  const interpreter = realpathSync(
    getJsInterpreterCommand(import.meta.url).command,
  );
  return executeSandboxRelay(
    policy,
    payload,
    [
      path.dirname(runner),
      path.dirname(relay),
      path.dirname(interpreter),
      ...(inputBridge ? [path.dirname(inputBridge)] : []),
    ],
    ({
      workspace,
      cwd,
      executable,
      args,
      filesystem,
      scratch,
      statusPath,
      payloadEnvPath,
      env,
      stdin,
      inheritStdin,
    }) => {
      // 【補足】qwen-landlock-run の引数: 状態を fd 3 に JSON 出力し、ルート全体を読み取り専用（--ro /）、
      // /dev/null と scratch（一時ディレクトリ）を書き込み可、'workspace-write' ならワークスペースも書き込み可にする。
      // bwrap と違い名前空間を作らないので、/proc の分離やネットワーク遮断は行われない。
      const runnerArgs = [
        '--status-fd',
        '3',
        '--ro',
        '/',
        '--rw',
        '/dev/null',
        '--rw',
        scratch,
      ];
      if (filesystem === 'workspace-write') runnerArgs.push('--rw', workspace);
      runnerArgs.push('--', executable, ...args);
      // 【補足】実際に spawn するのはリレー（node landlock-relay.js）。引数順は landlock-relay.ts 冒頭の分割代入と対応する。
      return {
        executable: interpreter,
        args: [
          relay,
          String(process.pid),
          statusPath,
          payloadEnvPath,
          inputBridge ?? '',
          runner,
          ...runnerArgs,
        ],
        cwd,
        env: {
          PATH: '/usr/bin:/bin',
          LANG: 'C.UTF-8',
          PWD: cwd,
          TERM: env['TERM'] || 'xterm-256color',
        },
        stdin,
        inheritStdin,
      };
    },
    onOutput,
    signal,
    usePty,
    config,
    options,
  );
}
