/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

// 【補足】このファイルの役割: managed-email.ts（隠しサブコマンド `qwen channel managed-email`）のハンドラーが
// --cwd をどう扱うかを検証するテスト。チャネル設定の読み込み、制御プレーンのクライアント、
// Email アダプター本体はモックにし、アダプターに渡る cwd（＝アダプターの状態ディレクトリの基準）だけを観察する。
// managed-dingtalk.test.ts などと同じ構成で、ハンドラーは SIGINT を受けるまで待つため各テストで送って終了させる。

// 【補足】チャネル設定の読み込みを差し替え、要求された名前で Email 設定を 1 件返す（cwd は defaultCwd）。
vi.mock('./runtime.js', () => ({
  loadChannelsConfig: vi.fn(() => ({})),
  parseConfiguredChannels: vi.fn(
    async (
      _config: Record<string, unknown>,
      names: string[],
      opts: { defaultCwd?: string },
    ) => [
      {
        name: names[0],
        config: { type: 'email', cwd: opts.defaultCwd },
      },
    ],
  ),
}));
vi.mock('./managed-channel-client.js', () => ({
  HttpManagedChannelControlPlane: vi.fn(),
}));

// 【補足】生成された ManagedEmailAdapter に渡された cwd を記録する。
const adapterInstances: Array<{ cwd: string }> = [];
vi.mock('@qwen-code/channel-email', () => ({
  ManagedEmailAdapter: vi
    .fn()
    .mockImplementation((options: { cwd: string }) => {
      adapterInstances.push({ cwd: options.cwd });
      return {
        connect: async () => {},
        disconnect: async () => {},
        generation: 1,
      };
    }),
  createManagedEmailDeps: vi.fn(() => ({})),
}));

import { loadChannelsConfig, parseConfiguredChannels } from './runtime.js';
import { managedEmailCommand } from './managed-email.js';

const handler = managedEmailCommand.handler as unknown as (
  argv: Record<string, unknown>,
) => Promise<void>;

function argv(cwd: string): Record<string, unknown> {
  return {
    _: ['managed-email'],
    name: 'mail',
    'control-plane': 'http://127.0.0.1:4181',
    tenant: 'tenant-1',
    actor: 'owner',
    workspace: 'ws-1',
    'cwd-relative': '.',
    cwd,
  };
}

beforeEach(() => {
  adapterInstances.length = 0;
  vi.clearAllMocks();
});

describe('managed-email command workspace resolution', () => {
  // 【補足】--cwd が設定読み込みとチャネル解析の既定 cwd に使われ、アダプターには解決済みの cwd が渡ることを検証する。
  it('threads --cwd through channel config resolution, matching the Legacy daemon', async () => {
    // Keep the resolved config cwd distinct from the raw --cwd so a swap of the
    // two in the adapter factory is observable (R1-5).
    // 解決済み設定の cwd と --cwd の生の値を分け、アダプター生成時に両者を取り違えるとテストで分かるようにする（R1-5）。
    vi.mocked(parseConfiguredChannels).mockResolvedValueOnce([
      {
        name: 'mail',
        config: { type: 'email', cwd: '/configured/workspace' },
      },
    ] as never);
    const running = handler(argv('/daemon/workspace'));
    await new Promise((resolve) => setImmediate(resolve));
    process.emit('SIGINT');
    await running;
    expect(loadChannelsConfig).toHaveBeenCalledWith('/daemon/workspace');
    expect(parseConfiguredChannels).toHaveBeenCalledWith({}, ['mail'], {
      defaultCwd: '/daemon/workspace',
    });
    expect(adapterInstances).toEqual([{ cwd: '/configured/workspace' }]);
  });

  // 【補足】同じチャネル名でも --cwd が違えば別の cwd（＝別の状態ディレクトリ）でアダプターが作られることを検証する。
  // ワークスペースごとに状態（既読位置など）が分かれることを固定する。
  it('resolves a different state directory per --cwd, pinning the diverge', async () => {
    for (const cwd of ['/workspace-a', '/workspace-b']) {
      const running = handler(argv(cwd));
      await new Promise((resolve) => setImmediate(resolve));
      process.emit('SIGINT');
      await running;
    }
    expect(adapterInstances).toEqual([
      { cwd: '/workspace-a' },
      { cwd: '/workspace-b' },
    ]);
  });
});
