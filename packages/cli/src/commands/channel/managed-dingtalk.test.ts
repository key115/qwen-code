/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

// 【補足】このファイルの役割: managed-dingtalk.ts（隠しサブコマンド `qwen channel managed-dingtalk`）の
// ハンドラーのテスト。チャネル設定の読み込み（runtime.js）、制御プレーンの HTTP クライアント、
// 設定ファイル、プロキシ解決、DingTalk アダプター本体をすべてモックにして、
//   - --cwd がチャネル設定の解決に渡り、アダプターには解決済みの cwd が渡ること
//   - DingTalk 以外の種別のチャネルを拒否すること
//   - 送信用プロキシと解析済みの認証情報が依存オブジェクト生成（createManagedDingtalkDeps）に渡ること
// を検証する。ハンドラーは SIGINT を受けるまで待ち続けるので、各テストで process.emit('SIGINT') を送って終了させる。

// 【補足】チャネル設定の読み込みを差し替え、要求された名前で DingTalk 設定を 1 件返す（cwd は defaultCwd）。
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
        config: { type: 'dingtalk', cwd: opts.defaultCwd },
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

// 【補足】生成されたアダプターに渡された cwd を記録する配列。
// vi.mock は巻き上げられるが、工場関数内の参照はモジュール読み込み時（＝この行の評価後）に解決されるので参照できる。
const adapterInstances: Array<{ cwd: string }> = [];
vi.mock('@qwen-code/channel-dingtalk', () => ({
  ManagedDingtalkAdapter: vi
    .fn()
    .mockImplementation((options: { cwd: string }) => {
      adapterInstances.push({ cwd: options.cwd });
      return {
        connect: async () => {},
        disconnect: async () => {},
        generation: 1,
      };
    }),
  createManagedDingtalkDeps: vi.fn(() => ({})),
  dingtalkSettings: vi.fn(() => ({
    clientId: 'robot-app',
    clientSecret: 'secret',
    pollInterval: 2000,
  })),
}));

import {
  createManagedDingtalkDeps,
  dingtalkSettings,
} from '@qwen-code/channel-dingtalk';
import { loadSettings } from '../../config/settings.js';
import { resolveProxyUrl } from './proxy.js';
import { loadChannelsConfig, parseConfiguredChannels } from './runtime.js';
import { managedDingtalkCommand } from './managed-dingtalk.js';

// 【補足】yargs のパースを通さず、テスト用の argv を直接渡してハンドラーを呼ぶための型変換。
const handler = managedDingtalkCommand.handler as unknown as (
  argv: Record<string, unknown>,
) => Promise<void>;

// 【補足】必須オプションを揃えたパース済み argv 相当のオブジェクトを作る。
function argv(cwd: string): Record<string, unknown> {
  return {
    _: ['managed-dingtalk'],
    name: 'ding',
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

describe('managed-dingtalk command workspace resolution', () => {
  // 【補足】--cwd（デーモンのワークスペース）が設定読み込み・チャネル解析の既定 cwd・設定ファイル読み込みに使われ、
  // アダプターにはチャネル設定側で解決された cwd が渡ることを検証する（従来のデーモン経路と同じ挙動）。
  // setImmediate を 1 回待つのは、ハンドラーが SIGINT の待機を登録するところまで進めるため。
  it('threads --cwd through channel config resolution, matching the Legacy daemon', async () => {
    // Keep the resolved config cwd distinct from the raw --cwd: the adapter's
    // state directory follows the resolved one, while the proxy reads the raw
    // argument, so a swap of the two is observable (R1-5).
    // 解決済み設定の cwd と --cwd の生の値を分ける。
    // アダプターの状態ディレクトリは解決後の値を、プロキシは生の引数を使うので、入れ替えた場合にテストで分かる（R1-5）。
    vi.mocked(parseConfiguredChannels).mockResolvedValueOnce([
      {
        name: 'ding',
        config: { type: 'dingtalk', cwd: '/configured/workspace' },
      },
    ] as never);
    const running = handler(argv('/daemon/workspace'));
    await new Promise((resolve) => setImmediate(resolve));
    process.emit('SIGINT');
    await running;
    expect(loadChannelsConfig).toHaveBeenCalledWith('/daemon/workspace');
    expect(parseConfiguredChannels).toHaveBeenCalledWith({}, ['ding'], {
      defaultCwd: '/daemon/workspace',
    });
    expect(adapterInstances).toEqual([{ cwd: '/configured/workspace' }]);
    expect(loadSettings).toHaveBeenCalledWith('/daemon/workspace');
  });

  // 【補足】指定した名前のチャネルが DingTalk 以外（ここでは email）なら、アダプターを作らずに例外で終了することを検証する。
  it('refuses a channel that is not DingTalk', async () => {
    vi.mocked(parseConfiguredChannels).mockResolvedValueOnce([
      { name: 'ding', config: { type: 'email', cwd: '/workspace' } },
    ] as never);
    await expect(handler(argv('/workspace'))).rejects.toThrow(
      /not a DingTalk channel/,
    );
    expect(adapterInstances).toEqual([]);
  });

  // 【補足】settings.json の proxy 設定から外向き通信用のプロキシ URL を解決し、DingTalk API 呼び出し用の
  // 依存オブジェクト生成に渡すことを検証する（社内ネットワークでプロキシ必須の環境向け）。
  it('resolves the egress proxy and hands it to the deps (R6-1)', async () => {
    const running = handler(argv('/daemon/workspace'));
    await new Promise((resolve) => setImmediate(resolve));
    process.emit('SIGINT');
    await running;
    expect(loadSettings).toHaveBeenCalledWith('/daemon/workspace');
    expect(resolveProxyUrl).toHaveBeenCalledWith(
      undefined,
      'http://proxy.internal:8080',
    );
    expect(createManagedDingtalkDeps).toHaveBeenCalledWith(
      'http://proxy.internal:8080',
      { clientId: 'robot-app', clientSecret: 'secret' },
    );
  });

  // 【補足】ロボットの認証情報（clientId / clientSecret）は dingtalkSettings() で解析・整形した値を
  // 依存オブジェクトに渡すことを検証する。これがないとインタラクティブカードの送信機能が使えない（H5e）。
  it('hands the parsed robot credential to the deps so the card send exists (H5e)', async () => {
    // The raw config is whitespace-padded; the parsed settings are trimmed.
    // The deps must receive the PARSED credential, not the raw config, so a
    // command that forwarded the raw values would red this (deferred round-2).
    // 生の設定値の前後には空白があり、解析後には取り除かれる。
    // 依存先には解析済みの認証情報を渡す必要があるため、生の値を渡すとこのテストは失敗する（第2回で保留した項目）。
    vi.mocked(parseConfiguredChannels).mockResolvedValueOnce([
      {
        name: 'ding',
        config: {
          type: 'dingtalk',
          cwd: '/workspace',
          clientId: '  app-key  ',
          clientSecret: '  app-secret  ',
          cardTemplateId: 'tpl.schema',
        },
      },
    ] as never);
    vi.mocked(dingtalkSettings).mockReturnValueOnce({
      clientId: 'app-key',
      clientSecret: 'app-secret',
      pollInterval: 2000,
    });
    const running = handler(argv('/daemon/workspace'));
    await new Promise((resolve) => setImmediate(resolve));
    process.emit('SIGINT');
    await running;
    expect(dingtalkSettings).toHaveBeenCalledWith(
      expect.objectContaining({
        clientId: '  app-key  ',
        cardTemplateId: 'tpl.schema',
      }),
    );
    expect(createManagedDingtalkDeps).toHaveBeenCalledWith(
      'http://proxy.internal:8080',
      { clientId: 'app-key', clientSecret: 'app-secret' },
    );
  });
});
