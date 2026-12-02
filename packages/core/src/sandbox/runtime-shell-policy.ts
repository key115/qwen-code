/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { realpathSync, statSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import type {
  ConfigParameters,
  ShellExecutionSandboxPolicy,
} from '../config/config.js';
import { isSubpath, realpathNearestExisting } from '../utils/paths.js';
import type { ResolvedExecutionSandboxPolicy } from './sandbox-execution.js';

// 【補足】このファイルの役割: ツール実行サンドボックス（tools.executionSandbox 設定）のポリシーを
// 「受け入れ（admit）」→「プローブ（probe）」の 2 段階で確定させる。
// - admitShellSandbox(): Config 構築時（packages/core/src/config/config.ts のコンストラクタ）に同期的に呼ばれ、
//   非対応機能との組み合わせを拒否し、パスを正規化して凍結（Object.freeze）したポリシーを返す。
// - probeShellSandbox(): Config 初期化時（config.ts の非同期初期化処理）に呼ばれ、実際に bwrap / Landlock で
//   テストコマンドを動かして使えるバックエンドを決定する（effectiveBackend / enforcement を付与）。
// - assertShellSandboxCwd(): 実行時に cwd がワークスペース内かを検査する（runtime-shell.ts、runtime-file.ts から）。
// packages/cli/src/commands/sandbox.ts（`qwen sandbox` サブコマンド）からも admit/probe が使われる。

// 【補足】cwd が「絶対パス」「実在するディレクトリ」「シンボリックリンク解決後もワークスペース配下」の
// 3 条件をすべて満たすか確認し、満たさなければ例外。シンボリックリンクでワークスペース外へ抜ける経路を塞ぐ。
// `statSync(..., { throwIfNoEntry: false })?.isDirectory() !== true` は「存在しない（undefined）」も
// 「ディレクトリでない（false）」もまとめて弾く書き方。
export function assertShellSandboxCwd(
  policy: Readonly<ShellExecutionSandboxPolicy>,
  cwd: string,
): void {
  if (
    !path.isAbsolute(cwd) ||
    statSync(cwd, { throwIfNoEntry: false })?.isDirectory() !== true ||
    !isSubpath(policy.workspace, realpathSync(cwd))
  ) {
    throw new Error(
      'Shell sandbox cwd must remain inside the admitted workspace.',
    );
  }
}

// 【補足】設定パラメーターからサンドボックスポリシーを受け入れ判定する。未設定なら undefined（サンドボックス無効）。
// 検査内容:
// 1. 旧方式の「CLI 全体を bwrap で包む」設定や、旧サンドボックス用環境変数（SANDBOX, QWEN_SANDBOX 等）との併用を拒否。
// 2. SDK/ACP セッション・拡張機能・MCP・ツール探索・LSP・エージェント実行環境などとの併用を拒否
//    （これらはサンドボックス外で任意のプロセスを起動し得るため、隔離の保証が崩れる【推測】）。
// 3. filesystem/network/requestedBackend の値、bwrapPath/landlockPath が絶対パスかを検証。
// 4. 各パスを realpath で正規化し、ワークスペースが保護ルート（インストール先・状態保存先・ランタイム・グローバル設定）と
//    重ならないこと、マスク対象がワークスペース内にあることを確認。
// 5. 凍結したポリシーを作り、targetDir と現在の cwd がワークスペース内にあることを確認して返す。
export function admitShellSandbox(
  params: ConfigParameters,
  runtimeRoot: string,
  globalConfigRoot: string,
): Readonly<ShellExecutionSandboxPolicy> | undefined {
  if (params.sandbox?.command === 'bwrap') {
    throw new Error(
      'Whole-CLI bwrap is no longer supported. Use tools.executionSandbox instead.',
    );
  }
  const policy = params.shellExecutionSandbox;
  if (!policy) return undefined;
  const legacySelection = process.env['QWEN_SANDBOX']?.trim().toLowerCase();
  if (
    process.env['SANDBOX']?.trim() ||
    (legacySelection && !['false', '0'].includes(legacySelection)) ||
    process.env['QWEN_SANDBOX_NET']?.trim() ||
    process.env['QWEN_SANDBOX_PROXY_COMMAND']?.trim()
  ) {
    throw new Error(
      'Tool execution sandbox cannot be combined with legacy sandbox environment settings. Remove SANDBOX, QWEN_SANDBOX, QWEN_SANDBOX_NET and QWEN_SANDBOX_PROXY_COMMAND and restart.',
    );
  }
  if (
    params.provisionalWorkspace ||
    params.sdkMode ||
    params.experimentalZedIntegration ||
    params.sandbox ||
    params.overrideExtensions?.some(
      (name) => name.trim() !== '' && name.trim().toLowerCase() !== 'none',
    ) ||
    Object.keys(params.mcpServers ?? {}).length ||
    Object.keys(params.topTierMcpServers ?? {}).length ||
    params.mcpServerCommand ||
    params.toolDiscoveryCommand ||
    params.toolCallCommand ||
    params.lsp?.enabled ||
    params.lspClient ||
    params.agentExecutionBackend !== undefined ||
    params.executionEnvironment !== undefined ||
    params.executionEnvironmentFactory !== undefined
  ) {
    throw new Error(
      'Tool execution sandbox does not support SDK/ACP sessions, provisional workspaces, extensions, MCP, discovery, LSP, agent execution environments, or a whole-CLI sandbox.',
    );
  }
  if (
    !['read-only', 'workspace-write'].includes(policy.filesystem) ||
    !['open', 'closed'].includes(policy.network) ||
    (policy.requestedBackend !== undefined &&
      !['auto', 'bwrap', 'landlock'].includes(policy.requestedBackend))
  ) {
    throw new Error('Unsupported shell sandbox policy.');
  }
  if (
    [policy.bwrapPath, policy.landlockPath].some(
      (value) =>
        value !== undefined &&
        (typeof value !== 'string' || !path.isAbsolute(value)),
    )
  ) {
    throw new Error('Invalid tool execution sandbox paths.');
  }
  const canonical = (value: string) => {
    if (typeof value !== 'string' || !path.isAbsolute(value))
      throw new Error('Shell sandbox paths must be absolute.');
    return realpathNearestExisting(value);
  };
  const workspace = canonical(policy.workspace);
  const installation = canonical(policy.installation);
  const state = canonical(policy.state);
  const maskedPaths = Object.freeze((policy.maskedPaths ?? []).map(canonical));
  const protectedRoots = Object.freeze(
    [installation, state, runtimeRoot, globalConfigRoot].map(canonical),
  );
  if (
    protectedRoots.some(
      (root) => isSubpath(root, workspace) || isSubpath(workspace, root),
    )
  ) {
    throw new Error(
      'Shell sandbox workspace overlaps protected state or installation.',
    );
  }
  if (
    maskedPaths.some(
      (maskedPath) =>
        maskedPath === workspace || !isSubpath(workspace, maskedPath),
    )
  ) {
    throw new Error('Shell sandbox masks must remain inside the workspace.');
  }
  const admitted: Readonly<ShellExecutionSandboxPolicy> = Object.freeze({
    workspace,
    installation,
    state,
    ...(maskedPaths.length > 0 ? { maskedPaths } : {}),
    filesystem: policy.filesystem,
    network: policy.network,
    ...(policy.requestedBackend
      ? { requestedBackend: policy.requestedBackend }
      : {}),
    ...(policy.bwrapPath ? { bwrapPath: policy.bwrapPath } : {}),
    ...(policy.landlockPath ? { landlockPath: policy.landlockPath } : {}),
  });
  assertShellSandboxCwd(admitted, params.targetDir);
  assertShellSandboxCwd(admitted, params.cwd ?? process.cwd());
  return admitted;
}

// 【補足】受け入れ済みポリシーに対して、実際に使えるバックエンドを決める。
// 1. Linux 以外は不可。状態ディレクトリが admit 後に（シンボリックリンク差し替え等で）変わっていないか前後で確認。
// 2. requestedBackend が auto/bwrap なら、bwrap で `bash -c true` を実行（10 秒タイムアウト）。
//    成功すれば effectiveBackend='bwrap', enforcement='full'（全制約を強制可能）で確定。bwrap 指定で失敗なら即エラー。
// 3. auto/landlock なら Landlock を試す。network: 'closed' は Landlock では守れないので候補から外す。
//    成功すれば effectiveBackend='landlock', enforcement='partial'。
// 4. すべて失敗したら理由を連結してエラー。
// 動的 import（await import(...)）にしているのは、必要になるまでバックエンド実装を読み込まないため【推測】。
// AbortSignal.any([...]) は複数のシグナルのどれかが中断されたら中断される合成シグナルを作る。
export async function probeShellSandbox(
  policy: Readonly<ShellExecutionSandboxPolicy>,
  signal: AbortSignal = new AbortController().signal,
): Promise<Readonly<ResolvedExecutionSandboxPolicy>> {
  signal.throwIfAborted();
  if (process.platform !== 'linux')
    throw new Error('Tool execution sandbox requires Linux.');
  if (realpathNearestExisting(policy.state) !== policy.state)
    throw new Error('Sandbox state directory changed after admission.');
  await mkdir(policy.state, { recursive: true, mode: 0o700 });
  if (realpathSync(policy.state) !== policy.state)
    throw new Error('Sandbox state directory changed after admission.');
  const requested = policy.requestedBackend ?? 'auto';
  const failures: string[] = [];
  if (requested === 'auto' || requested === 'bwrap') {
    try {
      const { executeBwrap } = await import('./bwrap-execution.js');
      const handle = await executeBwrap(
        policy,
        {
          executable: '/bin/bash',
          args: ['-c', 'true'],
          cwd: policy.workspace,
          env: { PATH: '/usr/bin:/bin' },
        },
        () => {},
        AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
      );
      const result = await handle.result;
      if (
        result.sandboxStatus.state !== 'confirmed' ||
        result.sandboxStatus.exitCode !== 0 ||
        result.error ||
        result.aborted
      ) {
        throw new Error(
          result.error?.message || result.output || result.sandboxStatus.state,
        );
      }
      return Object.freeze({
        ...policy,
        effectiveBackend: 'bwrap',
        enforcement: 'full',
      });
    } catch (error) {
      signal.throwIfAborted();
      failures.push(
        `bwrap: ${error instanceof Error ? error.message : String(error)}`,
      );
      if (requested === 'bwrap') {
        throw new Error(`Sandbox capability probe failed: ${failures[0]}`);
      }
    }
  }

  if (requested === 'auto' || requested === 'landlock') {
    if (policy.network === 'closed') {
      failures.push('landlock: cannot enforce network: closed');
    } else {
      try {
        const { probeLandlock } = await import('./landlock-execution.js');
        const result = await probeLandlock(
          policy,
          AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
        );
        return Object.freeze({
          ...policy,
          effectiveBackend: 'landlock',
          enforcement: result.enforcement,
          landlockAbi: result.abi,
        });
      } catch (error) {
        signal.throwIfAborted();
        failures.push(
          `landlock: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }
  throw new Error(`Sandbox capability probe failed: ${failures.join('; ')}`);
}
