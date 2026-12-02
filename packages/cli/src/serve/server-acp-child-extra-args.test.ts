/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BridgeOptions } from './acp-session-bridge.js';
import type { SpawnChannelFactoryOptions } from '@qwen-code/acp-bridge/spawnChannel';
import { ProcessRegistry } from '@qwen-code/acp-bridge/processRegistry';
import { createChildHeapPolicy } from '@qwen-code/acp-bridge/childHeapPolicy';
import { resolveDaemonMemoryBudget } from '@qwen-code/acp-bridge/daemonMemoryBudget';
import { hashDaemonWorkspace } from '@qwen-code/qwen-code-core/telemetry/daemon-tracing.js';

// 【補足】このファイルの役割: createServeApp()（packages/cli/src/serve/server.ts）が既定の ACP ブリッジ
// （エージェント子プロセスと ACP: Agent Client Protocol で通信する層）を作る際、
// 子プロセス起動用ファクトリ createSpawnChannelFactory に渡すオプションを検証する。
// - restore 系オプションが無ければファクトリを差し込まない
// - 管理対象の子プロセス（managedChildProcesses）があれば、アイドル子プロセス回収コールバックを結線する
// - --restore-ask-user-question を子プロセスの追加引数（extraArgs）として転送する

// 【補足】vi.mock() のファクトリから参照する共有状態。vi.hoisted() で巻き上げ前に初期化しておく。
// spawnFactoryCalls はファクトリに渡されたオプションの記録、createAcpSessionBridge はブリッジ生成の記録、
// reclaimIdleAcp はアイドル ACP 子プロセス回収関数のスパイ。

const harness = vi.hoisted(() => ({
  spawnFactoryCalls: [] as SpawnChannelFactoryOptions[],
  createAcpSessionBridge: vi.fn(),
  reclaimIdleAcp: vi.fn(),
}));

vi.mock('./idle-acp-reclamation.js', () => ({
  createIdleAcpReclaimer: () => harness.reclaimIdleAcp,
}));

vi.mock('./acp-session-bridge.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('./acp-session-bridge.js')>();
  return {
    ...actual,
    createSpawnChannelFactory: (options: SpawnChannelFactoryOptions) => {
      harness.spawnFactoryCalls.push(options);
      return actual.createSpawnChannelFactory(options);
    },
    // 【補足】本物のブリッジは子プロセスを起動してしまうため、任意のプロパティアクセスに vi.fn() を返す
    // Proxy で代用する。'then' だけ undefined にしているのは、await されたときに thenable（Promise もどき）と
    // 誤認されて解決待ちが止まらないようにするため。
    createAcpSessionBridge: (options: BridgeOptions) => {
      harness.createAcpSessionBridge(options);
      return new Proxy(
        {},
        {
          get: (_target, prop) => {
            if (prop === 'then') return undefined;
            return vi.fn();
          },
        },
      );
    },
  };
});

// 【補足】vi.mock() は巻き上げられるので、この import 位置でもモック適用後の server.js が読み込まれる。
import { createServeApp } from './server.js';

describe('createServeApp default ACP child extraArgs', () => {
  afterEach(() => {
    harness.spawnFactoryCalls.length = 0;
    harness.createAcpSessionBridge.mockReset();
    harness.reclaimIdleAcp.mockReset();
  });

  // 【補足】restore 系オプションが無いときは独自ファクトリを作らず、ブリッジのオプションにも
  // channelFactory を含めない（＝ブリッジ既定の子プロセス起動に任せる）ことを確認する。
  it('does not spawn extraArgs when restore is off', () => {
    createServeApp({
      hostname: '127.0.0.1',
      port: 4170,
      mode: 'http-bridge',
    });

    expect(harness.spawnFactoryCalls).toEqual([]);
    expect(
      harness.createAcpSessionBridge.mock.calls[0]?.[0],
    ).not.toHaveProperty('channelFactory');
  });

  // 【補足】managedChildProcesses（プロセス登録簿とヒープ割り当てポリシー）を渡したときは、
  // 子プロセス枠（メモリ予算に基づく上限）到達時に呼ばれる reclaimIdleChild コールバックが、共有の回収器（createIdleAcpReclaimer の戻り値）を
  // ワークスペースのハッシュと中断シグナル（AbortSignal）付きで呼ぶよう結線されることを確認する。
  it('binds a managed default factory to the shared reclaimer', async () => {
    const boundWorkspace = process.cwd();
    createServeApp(
      { hostname: '127.0.0.1', port: 4170, mode: 'http-bridge' },
      undefined,
      {
        boundWorkspace,
        managedChildProcesses: {
          registry: new ProcessRegistry(),
          policy: createChildHeapPolicy({
            budget: resolveDaemonMemoryBudget({ availableMemoryMb: 2048 }),
            mode: 'admit',
          }),
        },
      },
    );
    const signal = new AbortController().signal;
    const callback = harness.spawnFactoryCalls[0]?.reclaimIdleChild;
    expect(callback).toEqual(expect.any(Function));
    await callback!(signal);
    expect(harness.reclaimIdleAcp).toHaveBeenCalledWith(
      hashDaemonWorkspace(boundWorkspace),
      signal,
    );
  });

  // 【補足】restoreAskUserQuestion: true のとき、子プロセスに '--restore-ask-user-question' を追加引数で渡し、
  // ブリッジのオプションにも同フラグが伝わることを確認する。
  it('forwards --restore-ask-user-question to the default child factory', () => {
    createServeApp({
      hostname: '127.0.0.1',
      port: 4170,
      mode: 'http-bridge',
      restoreAskUserQuestion: true,
    });

    expect(harness.spawnFactoryCalls).toEqual([
      { extraArgs: ['--restore-ask-user-question'] },
    ]);
    expect(harness.createAcpSessionBridge.mock.calls[0]?.[0]).toMatchObject({
      restoreAskUserQuestion: true,
    });
  });
});
