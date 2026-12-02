/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { existsSync, mkdirSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { getJsInterpreterCommand } from '../utils/runtime-info.js';
import type {
  ProcessLaunch,
  ShellExecutionConfig,
  ShellExecuteOptions,
  ShellOutputEvent,
} from '../services/shellExecutionService.js';
import {
  executeSandboxRelay,
  sandboxAsset,
  type ExecutionSandboxPolicy,
  type SandboxExecutionHandle,
  type SandboxExecutionResult,
} from './sandbox-execution.js';

import { resolveStdinBridge } from './landlock-runner-path.js';

// 【補足】このファイルの役割: bubblewrap（bwrap、Linux のユーザー名前空間を使う軽量サンドボックスツール）を
// バックエンドにしてシェルコマンド等を隔離実行する。共通の前処理（パス検証・一時ディレクトリ作成・環境変数の受け渡し・
// 終了状態の確認と後片付け）は sandbox-execution.ts の executeSandboxRelay() が担当し、
// このファイルは「bwrap にどんな引数を渡すか」と「リレー（bwrap-relay.ts）の起動コマンド」だけを組み立てる。
// 呼び出し元: packages/core/src/sandbox/execute-sandbox.ts の executeSandbox()（backend が 'bwrap' のとき）、
// packages/core/src/sandbox/runtime-shell-policy.ts（動的 import）。
// 起動の入れ子構造: Node(qwen) → node bwrap-relay.js → [qwen-landlock-run --relay-stdin →] bwrap → 実行対象コマンド。

// 【補足】以下は後方互換用の型エイリアス／再エクスポート。実体は sandbox-execution.ts の共通型。
export { sandboxAsset } from './sandbox-execution.js';
export type BwrapPolicy = ExecutionSandboxPolicy;
export type BwrapExecutionHandle = SandboxExecutionHandle;
export type BwrapExecutionResult = SandboxExecutionResult;

// 【補足】bwrap でコマンド（payload）を隔離実行し、実行ハンドル（pid・結果 Promise・確定状態 Promise）を返す。
// policy: ワークスペースや書き込み可否・ネットワーク可否などのサンドボックス方針。
// payload: 実際に実行したいプロセス（絶対パスの実行ファイル・引数・cwd・環境変数・stdin）。
// usePty: 疑似端末（PTY）で実行するか。config/options は ShellExecutionService にそのまま渡される。
export async function executeBwrap(
  policy: ExecutionSandboxPolicy,
  payload: ProcessLaunch,
  onOutput: (event: ShellOutputEvent) => void,
  signal: AbortSignal,
  usePty = false,
  config: ShellExecutionConfig = {},
  options: ShellExecuteOptions = {},
): Promise<SandboxExecutionHandle> {
  // 【補足】リレースクリプト（ビルド済み bwrap-relay.js またはバンドル版）のパスを解決する。
  // inputBridge: 親の stdin をそのまま共有できない場合に使うネイティブ補助バイナリ（qwen-landlock-run）。
  // interpreter: リレーを動かす Node 実行ファイルの実パス。bwrap のパスは絶対パスのみ許可する（PATH 探索による差し替え防止）。
  const relay = sandboxAsset('bwrap-relay');
  const inputBridge = payload.inheritStdin ? resolveStdinBridge() : undefined;
  const interpreter = realpathSync(
    getJsInterpreterCommand(import.meta.url).command,
  );
  const requestedBwrap = policy.bwrapPath ?? '/usr/bin/bwrap';
  if (!path.isAbsolute(requestedBwrap))
    throw new Error('bwrap path must be absolute.');
  const bwrap = existsSync(requestedBwrap)
    ? realpathSync(requestedBwrap)
    : requestedBwrap;

  // 【補足】第 3 引数は「書き込み可能にしてはいけない保護ルート」に追加するディレクトリ群
  // （リレー・Node・bwrap・入力ヘルパーの置き場所）。サンドボックス内からこれらを改ざんされないようにする。
  return executeSandboxRelay(
    policy,
    payload,
    [
      path.dirname(relay),
      path.dirname(interpreter),
      path.dirname(bwrap),
      ...(inputBridge ? [path.dirname(inputBridge)] : []),
    ],
    ({
      workspace,
      cwd,
      executable,
      args,
      filesystem,
      network,
      scratch,
      statusPath,
      payloadEnvPath,
      maskedPaths,
      env,
      stdin,
      inheritStdin,
    }) => {
      // 【補足】bwrap の引数構成:
      // - ルートファイルシステム全体を読み取り専用でバインド（--ro-bind / /）。
      // - PID 名前空間を分離し、新しい /proc と /dev を用意。--die-with-parent で親（リレー）が死ねば一緒に終了。
      // - scratch（一時ディレクトリ）は常に書き込み可、workspace は 'workspace-write' のときだけ書き込み可。
      // - maskedPaths は空の tmpfs で覆い隠す（ワークスペース内の秘密ディレクトリ等を見せない）。
      // - network === 'closed' ならネットワーク名前空間を分離して通信を遮断。
      // - 最後に cwd を設定し、`--` 以降に実行対象コマンドを渡す。
      const bwrapArgs = [
        '--ro-bind',
        '/',
        '/',
        '--unshare-pid',
        '--proc',
        '/proc',
        '--dev',
        '/dev',
        '--die-with-parent',
      ];
      bwrapArgs.push('--bind', scratch, scratch);
      if (filesystem === 'workspace-write')
        bwrapArgs.push('--bind', workspace, workspace);
      for (const maskedPath of maskedPaths) {
        if (!existsSync(maskedPath)) {
          // 【補足】read-only では存在しないパスを作れない（作ること自体が書き込み）ので、隠す対象も無いとして飛ばす。
          if (filesystem === 'read-only') continue;
          mkdirSync(maskedPath, { recursive: true });
        }
        if (!statSync(maskedPath).isDirectory())
          throw new Error('Sandbox mask paths must be directories.');
        bwrapArgs.push('--tmpfs', maskedPath);
      }
      if (network === 'closed') bwrapArgs.push('--unshare-net');
      bwrapArgs.push('--chdir', cwd, '--', executable, ...args);
      // 【補足】実際に spawn するのはリレー（node bwrap-relay.js）。引数の並びは bwrap-relay.ts 冒頭の
      // 分割代入（parentPid, statusPath, payloadEnvPath, inputBridge, bwrap, ...args）と一致させる必要がある。
      // リレー自身の環境変数は最小限にし、実行対象用の環境変数は payloadEnvPath のファイル経由で渡す
      // （【推測】コマンドライン引数は ps 等で見えてしまうため、秘密値を含み得る環境変数を引数に載せない設計）。
      return {
        executable: interpreter,
        args: [
          relay,
          String(process.pid),
          statusPath,
          payloadEnvPath,
          inputBridge ?? '',
          bwrap,
          ...bwrapArgs,
        ],
        cwd,
        env: {
          PATH: '/usr/bin:/bin',
          LANG: 'C.UTF-8',
          TERM: env['TERM'] || 'xterm-256color',
          PWD: cwd,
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
