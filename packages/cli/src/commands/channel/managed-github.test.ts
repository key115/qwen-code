/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

// 【補足】このファイルの役割: managed-github.ts（隠しサブコマンド `qwen channel managed-github`）のハンドラーのテスト。
// チャネル設定の読み込み、制御プレーンのクライアント、設定ファイル、プロキシ解決、GitHub アダプター本体をモックにし、
// --cwd の受け渡し、GitHub 以外のチャネルの拒否、外向きプロキシの受け渡しを検証する。
// ポリシー計算の実動作は managed-github-policy.test.ts（実アダプター使用）側で検証している。
// ハンドラーは SIGINT を受けるまで待つため、各テストで process.emit('SIGINT') を送って終了させる。

// 【補足】チャネル設定の読み込みを差し替え、要求された名前で GitHub 設定を 1 件返す（cwd は defaultCwd）。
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
        config: { type: 'github', cwd: opts.defaultCwd },
      },
    ],
  ),
}));
vi.mock('./managed-channel-client.js', () => ({
  HttpManagedChannelControlPlane: vi.fn(),
}));
vi.mock('../../config/settings.js', () => ({
  loadSettings: vi.fn(() => ({
    merged: { proxy: 'http://proxy.internal:8080' },
  })),
}));
vi.mock('./proxy.js', () => ({
  resolveProxyUrl: vi.fn(() => 'http://proxy.internal:8080'),
}));

// 【補足】生成された ManagedGithubAdapter に渡された cwd を記録する。
const adapterInstances: Array<{ cwd: string }> = [];
vi.mock('@qwen-code/channel-github', () => ({
  ManagedGithubAdapter: vi
    .fn()
    .mockImplementation((options: { cwd: string }) => {
      adapterInstances.push({ cwd: options.cwd });
      return {
        connect: async () => {},
        disconnect: async () => {},
        generation: 1,
      };
    }),
  createManagedGithubDeps: vi.fn(() => ({})),
}));

import { createManagedGithubDeps } from '@qwen-code/channel-github';
import { loadSettings } from '../../config/settings.js';
import { resolveProxyUrl } from './proxy.js';
import { loadChannelsConfig, parseConfiguredChannels } from './runtime.js';
import { managedGithubCommand } from './managed-github.js';

const handler = managedGithubCommand.handler as unknown as (
  argv: Record<string, unknown>,
) => Promise<void>;

function argv(cwd: string): Record<string, unknown> {
  return {
    _: ['managed-github'],
    name: 'gh',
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

describe('managed-github command workspace resolution', () => {
  // 【補足】--cwd が設定読み込み・チャネル解析の既定 cwd・settings 読み込みに使われ、
  // アダプターには解決済みの cwd が渡ることを検証する。
  it('threads --cwd through channel config resolution, matching the Legacy daemon', async () => {
    // Keep the resolved config cwd distinct from the raw --cwd: the adapter's
    // state directory follows the resolved one, while the proxy reads the raw
    // argument, so a swap of the two is observable.
    // 解決済み設定の cwd と --cwd の生の値を分ける。
    // アダプターの状態ディレクトリは解決後の値を、プロキシは生の引数を使うので、取り違えを検出できる。
    vi.mocked(parseConfiguredChannels).mockResolvedValueOnce([
      {
        name: 'gh',
        config: { type: 'github', cwd: '/configured/workspace' },
      },
    ] as never);
    const running = handler(argv('/daemon/workspace'));
    await new Promise((resolve) => setImmediate(resolve));
    process.emit('SIGINT');
    await running;
    expect(loadChannelsConfig).toHaveBeenCalledWith('/daemon/workspace');
    expect(parseConfiguredChannels).toHaveBeenCalledWith({}, ['gh'], {
      defaultCwd: '/daemon/workspace',
    });
    expect(adapterInstances).toEqual([{ cwd: '/configured/workspace' }]);
    expect(loadSettings).toHaveBeenCalledWith('/daemon/workspace');
  });

  // 【補足】指定したチャネルが GitHub 以外なら、アダプターを作らずに例外で終了することを検証する。
  it('refuses a channel that is not GitHub', async () => {
    vi.mocked(parseConfiguredChannels).mockResolvedValueOnce([
      { name: 'gh', config: { type: 'email', cwd: '/workspace' } },
    ] as never);
    await expect(handler(argv('/workspace'))).rejects.toThrow(
      /not a GitHub channel/,
    );
    expect(adapterInstances).toEqual([]);
  });

  // 【補足】settings の proxy 設定から外向きプロキシを解決し、GitHub API 用の依存オブジェクト生成に渡すことを検証する。
  it('resolves the egress proxy and hands it to the deps', async () => {
    const running = handler(argv('/daemon/workspace'));
    await new Promise((resolve) => setImmediate(resolve));
    process.emit('SIGINT');
    await running;
    expect(loadSettings).toHaveBeenCalledWith('/daemon/workspace');
    expect(resolveProxyUrl).toHaveBeenCalledWith(
      undefined,
      'http://proxy.internal:8080',
    );
    expect(createManagedGithubDeps).toHaveBeenCalledWith(
      'http://proxy.internal:8080',
    );
  });
});
