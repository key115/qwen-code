/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

import { SettingsService } from '@qwen-code/resource';
import type { CustomClient } from '../../client/customClient.js';
import { parseCustomProviderSettings } from '../custom/parser.js';
import type { ModelProvider } from '../modelProvider.js';
import type { ModelStreamRequest } from '../modelStreamRequest.js';
import type { ModelTransport } from '../transport/modelTransport.js';
import { ModelTransportManager } from '../transport/modelTransportManager.js';
import { CustomModelProvider } from './customModelProvider.js';
import { registerCustomProviderComposer } from './customProviderComposers.js';
import {
  createCustomModelProviders,
  customProviderConfigFromRuntime,
} from './customModelProviderFactory.js';

// 【補足】このファイルの役割:
// customModelProviderFactory.ts（settings.json の providers 設定からカスタムプロバイダーを生成する工場関数群）
// のテスト。主に次の 3 点を検証する:
//   1. 予約済みプロバイダー ID 用の「composer」（専用の組み立て関数）が汎用パーサーより先に使われること
//   2. customProviderConfigFromRuntime() がプロンプトキャッシュ（prompt cache）設定を正しく導出すること
//   3. CustomModelProvider が推論時にキャッシュ方針どおりプロンプトを書き換えて transport に渡すこと
// 一部のテスト名は中国語（元の開発チームの言語）なので、各テストの上に日本語の意味を書いている。

// 【補足】生成処理を通すだけの最小限のダミー。`as unknown as X` は型チェックを強制的に通す
// TypeScript のキャスト（Java の無検査キャストに近い）で、テストでは不要な実装を省くために使う。
const transportManager = {
  resolve: () => ({}),
} as unknown as ModelTransportManager;
const settingsService = {} as SettingsService;

// 【補足】composer の登録はモジュール全体で共有される状態なので、毎テスト後に解除して他テストに漏らさない。
afterEach(() => {
  registerCustomProviderComposer('reserved', undefined);
});

describe('createCustomModelProviders', () => {
  // 【補足】'reserved' という ID には登録済みの composer が使われ（設定内容 { anything: true } は
  // 汎用パーサーでは不正でも問題にならない）、通常の 'normal' は汎用パーサーで生成される。
  // 生成順は設定の記述順が保たれる。
  it('composes a reserved id before the generic parser', () => {
    const composed = { providerId: 'reserved' } as unknown as ModelProvider;
    const compose = vi.fn(() => composed);
    registerCustomProviderComposer('reserved', compose);

    const providers = createCustomModelProviders(
      {
        reserved: { anything: true },
        normal: {
          baseUrl: 'https://gateway.example/v1',
          apiKey: 'secret',
          model: 'model-1',
        },
      },
      transportManager,
      settingsService,
      'user',
    );

    expect(compose).toHaveBeenCalledTimes(1);
    expect(providers.map((provider) => provider.providerId)).toEqual([
      'reserved',
      'normal',
    ]);
  });

  // 【補足】composer が undefined を返して生成を辞退した場合、その ID は汎用パーサーにも回されず捨てられる。
  it('drops the reserved id when the composer declines', () => {
    registerCustomProviderComposer('reserved', () => undefined);

    const providers = createCustomModelProviders(
      { reserved: { anything: true } },
      transportManager,
      settingsService,
      'user',
    );

    expect(providers).toEqual([]);
  });
});

// 【補足】configOf(): 1 個のプロバイダー設定を ID 'p' としてパースし（エラーが無いことも確認）、
// 実行時用の CustomProviderConfig に変換するヘルパー。promptCache は「p/<モデル名>」をキーとする Map。
function configOf(settings: Record<string, unknown>) {
  const { providers, issues } = parseCustomProviderSettings({ p: settings });
  expect(issues).toEqual([]);
  return customProviderConfigFromRuntime(providers[0]);
}

const base = { baseUrl: 'https://gateway.example/v1', apiKey: '' };
const anthropic = { ...base, protocol: 'anthropic', model: 'a' };

describe('customProviderConfigFromRuntime promptCache', () => {
  // 【補足】テスト名の意味: anthropic プロトコルは既定（auto / 5 分）で全モデルのキャッシュを有効にし、
  // ttl は付けない。ttl='1h' なら ttl を付け、mode='off' ならキャッシュを無効にする。
  // （Anthropic API の cache_control: { type: 'ephemeral' } に対応する設定）
  it('anthropic 默认 auto/5m 对全部模型开启且不落 ttl，1h 落 ttl，off 关闭', () => {
    expect(configOf(anthropic).promptCache).toEqual(
      new Map([['p/a', { type: 'ephemeral' }]]),
    );
    expect(
      configOf({ ...anthropic, anthropic: { cache: { ttl: '1h' } } })
        .promptCache.get('p/a'),
    ).toEqual({ type: 'ephemeral', ttl: '1h' });
    expect(
      configOf({ ...anthropic, anthropic: { cache: { mode: 'off' } } })
        .promptCache.size,
    ).toBe(0);
  });

  // 【補足】テスト名の意味: OpenAI 系プロトコルでは、モデルごとの capabilities.cacheControl が true の
  // モデルだけキャッシュを有効にする。
  it('OpenAI 系按模型 cacheControl 能力开启', () => {
    const config = configOf({
      ...base,
      model: 'on',
      models: [
        { model: 'on', capabilities: { cacheControl: true } },
        { model: 'off' },
      ],
    });
    expect([...config.promptCache.keys()]).toEqual(['p/on']);
  });
});

describe('CustomModelProvider prompt cache policy', () => {
  // 【補足】テスト名の意味: 選択されたモデルのキャッシュ方針に従ってプロンプトを書き換えてから transport に渡す。
  // ここでは system メッセージのテキストに cacheControl が付与され、cacheKey（セッション単位のキャッシュキー）も
  // そのまま渡されることを確認する。応答は空ジェネレーターなので cancel して後片付けする。
  it('按所选模型的策略改写 prompt 后交给 transport', async () => {
    const config = configOf(anthropic);
    const seen: ModelStreamRequest[] = [];
    const transport: ModelTransport = {
      protocol: config.protocol,
      stream: vi.fn((_client, request: ModelStreamRequest) => {
        seen.push(request);
        return (async function* () {})();
      }),
    };
    const provider = new CustomModelProvider({
      transportManager: new ModelTransportManager([transport]),
      config,
      client: {} as CustomClient,
      settingsService: new SettingsService(),
      scope: 'user',
    });
    const response = await provider.inference({
      resolution: { model: config.models[0], config: {} },
      prompt: {
        messages: [
          { role: 'system', content: [{ type: 'text', text: 'sys' }] },
          { role: 'user', content: 'q' },
        ],
      },
      cacheKey: 'session-1',
    });
    response.cancel?.();
    await response.completed.catch(() => undefined);
    expect(seen[0]?.cacheKey).toBe('session-1');
    expect(seen[0]?.prompt.messages[0]).toEqual({
      role: 'system',
      content: [{ type: 'text', text: 'sys', cacheControl: { type: 'ephemeral' } }],
    });
  });
});
