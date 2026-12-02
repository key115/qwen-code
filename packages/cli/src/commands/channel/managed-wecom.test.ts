/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

// 【補足】このファイルの役割: managed-wecom.ts（隠しサブコマンド `qwen channel managed-wecom`、WeCom = 企業微信）の
// ハンドラーのテスト。チャネル設定の読み込み、制御プレーンのクライアント、WeCom アダプター本体をモックにして、
// --cwd の受け渡しと WeCom 以外のチャネルの拒否を検証する。
// ハンドラーは SIGINT を受けるまで待つため、各テストで process.emit('SIGINT') を送って終了させる。

// 【補足】チャネル設定の読み込みを差し替え、要求された名前で WeCom 設定を 1 件返す（cwd は defaultCwd）。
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
        config: { type: 'wecom', cwd: opts.defaultCwd },
      },
    ],
  ),
}));
vi.mock('./managed-channel-client.js', () => ({
  HttpManagedChannelControlPlane: vi.fn(),
}));

// 【補足】生成された ManagedWecomAdapter に渡された cwd を記録する。
const adapterInstances: Array<{ cwd: string }> = [];
vi.mock('@qwen-code/channel-wecom', () => ({
  ManagedWecomAdapter: vi
    .fn()
    .mockImplementation((options: { cwd: string }) => {
      adapterInstances.push({ cwd: options.cwd });
      return {
        connect: async () => {},
        disconnect: async () => {},
        generation: 1,
      };
    }),
  createManagedWecomDeps: vi.fn(() => ({})),
}));

import { loadChannelsConfig, parseConfiguredChannels } from './runtime.js';
import { managedWecomCommand } from './managed-wecom.js';

const handler = managedWecomCommand.handler as unknown as (
  argv: Record<string, unknown>,
) => Promise<void>;

function argv(cwd: string): Record<string, unknown> {
  return {
    _: ['managed-wecom'],
    name: 'bot',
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

describe('managed-wecom command workspace resolution', () => {
  // 【補足】--cwd が設定読み込みとチャネル解析の既定 cwd に使われ、アダプターには解決済みの cwd が渡ることを検証する。
  it('threads --cwd through channel config resolution, matching the Legacy daemon', async () => {
    // Keep the resolved config cwd distinct from the raw --cwd: the adapter's
    // state directory follows the resolved one, so a swap of the two is
    // observable.
    // 解決済み設定の cwd と --cwd の生の値を分ける。
    // アダプターの状態ディレクトリは解決後の値を使うため、両者が入れ替われば検出できる。
    vi.mocked(parseConfiguredChannels).mockResolvedValueOnce([
      {
        name: 'bot',
        config: { type: 'wecom', cwd: '/configured/workspace' },
      },
    ] as never);
    const running = handler(argv('/daemon/workspace'));
    await new Promise((resolve) => setImmediate(resolve));
    process.emit('SIGINT');
    await running;
    expect(loadChannelsConfig).toHaveBeenCalledWith('/daemon/workspace');
    expect(parseConfiguredChannels).toHaveBeenCalledWith({}, ['bot'], {
      defaultCwd: '/daemon/workspace',
    });
    expect(adapterInstances).toEqual([{ cwd: '/configured/workspace' }]);
  });

  // 【補足】指定したチャネルが WeCom 以外（ここでは dingtalk）なら、アダプターを作らずに例外で終了することを検証する。
  it('refuses a channel that is not WeCom', async () => {
    vi.mocked(parseConfiguredChannels).mockResolvedValueOnce([
      { name: 'bot', config: { type: 'dingtalk', cwd: '/workspace' } },
    ] as never);
    await expect(handler(argv('/workspace'))).rejects.toThrow(
      /not a WeCom channel/,
    );
    expect(adapterInstances).toEqual([]);
  });
});
