/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: packages/cli/src/commands/batch.ts の resolveEndpoint() のうち、
// settings.batch（Batch API 専用のモデル選択）を使う経路を検証するテスト。
// resolveEndpoint() は `qwen batch` コマンドや対話セッション中の自動回収
// （startup/startup-prefetch.ts → batch-auto-collect.ts）から呼ばれ、Batch API に送る
// API キー・ベース URL・モデル・生成設定を決める。ここでは「通常チャット用の設定や
// 環境変数（OPENAI_API_KEY 等）が Batch 用の経路に混入しないこと」を中心に確認する。
import { describe, expect, it } from 'vitest';
import { AuthType } from '@qwen-code/qwen-code-core/core/contentGenerator.js';
import type { Settings } from '../config/settings.js';
import { resolveEndpoint } from './batch.js';

// 【補足】テスト用の共通フィクスチャ。provider は modelProviders に登録する Batch 用モデル、
// settings は通常チャット用（chat-model / Anthropic 認証）と Batch 用（batch.model）を併せ持つ設定、
// env は Batch 用キー（BATCH_KEY）と、混入してはいけない通常の OpenAI 系環境変数を含む。
const provider = {
  id: 'batch-model',
  baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  envKey: 'BATCH_KEY',
  generationConfig: { samplingParams: { temperature: 0.2, max_tokens: 1024 } },
};
const settings: Settings = {
  model: {
    name: 'chat-model',
    baseUrl: 'https://chat.example/v1',
    reasoningEffort: 'high',
  },
  security: {
    auth: {
      selectedType: AuthType.USE_ANTHROPIC,
      apiKey: 'chat-secret',
      baseUrl: 'https://chat.example/v1',
    },
  },
  modelProviders: { openai: [provider] },
  batch: { model: provider.id },
};
const env = {
  BATCH_KEY: 'batch-secret',
  OPENAI_API_KEY: 'other-secret',
  OPENAI_BASE_URL: 'https://other.example/v1',
  OPENAI_MODEL: 'other-model',
};

describe('independent Batch model', () => {
  // 【補足】batch.model で選んだプロバイダーの値（BATCH_KEY の API キー・baseUrl・ID・generationConfig）
  // だけで解決されること。通常チャット設定の reasoningEffort が reasoning として混入しないこと、
  // 渡した settings を書き換えない（structuredClone で取ったコピーと等しい）こと、
  // 通常チャットのモデル名を変えても結果が変わらないことも確認する。
  it('resolves the registered route without chat or environment defaults leaking in', () => {
    const before = structuredClone(settings);
    const endpoint = resolveEndpoint(env, { settings });
    expect(endpoint).toMatchObject({
      apiKey: 'batch-secret',
      baseUrl: provider.baseUrl,
      model: provider.id,
      generationConfig: provider.generationConfig,
    });
    expect(endpoint.generationConfig).not.toHaveProperty('reasoning');
    expect(settings).toEqual(before);
    expect(
      resolveEndpoint(env, {
        settings: { ...settings, model: { name: 'another-chat-model' } },
      }),
    ).toEqual(endpoint);
  });

  // 【補足】modelProviders のキーが 'openai' 以外（独自名 bailian）でも、providerProtocol で
  // OpenAI 互換プロトコルと宣言していれば Batch 用の候補として見つかること。
  it('supports custom provider IDs through providerProtocol', () => {
    expect(
      resolveEndpoint(env, {
        settings: {
          ...settings,
          modelProviders: { bailian: [provider] },
          providerProtocol: { bailian: AuthType.USE_OPENAI },
        },
      }).apiKey,
    ).toBe('batch-secret');
  });

  // 【補足】batch.model に一致するエントリが 0 件・2 件以上なら「exactly one」エラーになること。
  // 同じ ID が複数ある場合は batch.baseUrl を併記すれば 1 件に絞れ、そのエントリの envKey
  // （SECOND_KEY）の値が API キーとして使われることを確認する。
  it('rejects missing or ambiguous routes and permits an exact baseUrl selection', () => {
    expect(() =>
      resolveEndpoint(env, {
        settings: {
          ...settings,
          batch: { model: 'missing' },
        },
      }),
    ).toThrow(/exactly one/);
    const duplicates = {
      ...settings,
      modelProviders: {
        openai: [
          provider,
          {
            ...provider,
            baseUrl: 'https://second.example/v1',
            envKey: 'SECOND_KEY',
          },
        ],
      },
    };
    expect(() => resolveEndpoint(env, { settings: duplicates })).toThrow(
      /exactly one/,
    );
    expect(
      resolveEndpoint(
        { ...env, SECOND_KEY: 'second-secret' },
        {
          settings: {
            ...duplicates,
            batch: { model: provider.id, baseUrl: 'https://second.example/v1' },
          },
        },
      ),
    ).toMatchObject({
      baseUrl: 'https://second.example/v1',
      apiKey: 'second-secret',
    });
  });

  // 【補足】選んだプロバイダーの envKey が未設定なら、OPENAI_API_KEY 等の通常の認証情報に
  // フォールバックせずエラーにすること（明示選択した経路に別の認証情報が紛れ込むのを防ぐ）。
  it('does not fall back to ordinary credentials when the selected key is missing', () => {
    expect(() =>
      resolveEndpoint({ ...env, BATCH_KEY: undefined }, { settings }),
    ).toThrow(/envKey/);
  });

  // 【補足】次の 3 ケースを拒否すること:
  //   1. batch.authType が 'openai' 以外（Batch API は OpenAI 互換のみ）
  //   2. batch.authType だけ指定して batch.model が無い
  //   3. 選んだモデルが wireApi: 'responses'（Responses API には Batch が無いため chat-completions が必要）
  it('rejects unsupported protocols and incomplete explicit selections', () => {
    expect(() =>
      resolveEndpoint(env, {
        settings: {
          ...settings,
          batch: { authType: 'anthropic', model: provider.id },
        },
      }),
    ).toThrow(/authType/);
    expect(() =>
      resolveEndpoint(env, {
        settings: {
          ...settings,
          batch: { authType: 'openai' },
        },
      }),
    ).toThrow(/batch.model/);
    expect(() =>
      resolveEndpoint(env, {
        settings: {
          ...settings,
          modelProviders: { openai: [{ ...provider, wireApi: 'responses' }] },
        },
      }),
    ).toThrow(/chat-completions/);
  });
});
