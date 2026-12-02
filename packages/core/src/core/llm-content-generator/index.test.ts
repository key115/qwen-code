/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createLlmContentGenerator, normalizeGeminiBaseUrl } from './index.js';
import { LlmContentGenerator } from './llm-content-generator.js';
import type { Config } from '../../config/config.js';
import { AuthType } from '../contentGenerator.js';

// 【補足】このファイルの役割: index.ts のファクトリー関数 createLlmContentGenerator()（Gemini API / Vertex AI 用
// ContentGenerator の生成。core/contentGenerator.ts の createContentGenerator() から呼ばれる）が、
// LlmContentGenerator のコンストラクタへ正しい SDK 設定（vertexai フラグ、httpOptions の User-Agent と baseUrl）を
// 渡すかを検証する。あわせて normalizeGeminiBaseUrl()（baseUrl 末尾の API バージョン除去）も確認する。

// 【補足】LlmContentGenerator クラスだけを空オブジェクトを返すモックに差し替え、コンストラクタに渡された
// 引数を検査できるようにする。importOriginal で本物のモジュールを読み込み、他のエクスポート
// （normalizeGeminiBaseUrl など）は本物のまま残している（部分モック）。
vi.mock('./llm-content-generator.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('./llm-content-generator.js')>();
  return {
    ...actual,
    LlmContentGenerator: vi.fn().mockImplementation(() => ({})),
  };
});

describe('createLlmContentGenerator', () => {
  let mockConfig: Config;

  // 【補足】各テストの前にモックの呼び出し履歴をクリアし、ファクトリーが参照する Config メソッドだけを持つ偽 Config を作る。
  beforeEach(() => {
    vi.clearAllMocks();
    mockConfig = {
      getUsageStatisticsEnabled: vi.fn().mockReturnValue(false),
      getContentGeneratorConfig: vi.fn().mockReturnValue({}),
      getCliVersion: vi.fn().mockReturnValue('1.0.0'),
      getTelemetryEnabled: vi.fn().mockReturnValue(false),
      getSessionId: vi.fn().mockReturnValue('test-session'),
    } as unknown as Config;
  });

  it('should create a LlmContentGenerator', () => {
    const config = {
      model: 'gemini-1.5-flash',
      apiKey: 'test-key',
      authType: AuthType.USE_GEMINI,
    };

    const generator = createLlmContentGenerator(config, mockConfig);

    expect(LlmContentGenerator).toHaveBeenCalled();
    expect(generator).toBeDefined();
  });

  // 【補足】分離ルート（isolatedRoute: true。メインとは別プロバイダー設定のモデル経路）では、config.vertexai の値に
  // 関係なく authType だけで Vertex を使うか決まることを確認する（環境由来の設定がプロトコルを選ばないように）。
  it.each([
    [AuthType.USE_GEMINI, undefined, false],
    [AuthType.USE_GEMINI, true, false],
    [AuthType.USE_VERTEX_AI, false, true],
  ])(
    'uses %s for an isolated route regardless of vertexai=%s',
    (authType, vertexai, expected) => {
      const config = {
        model: 'test-model',
        authType,
        vertexai,
        isolatedRoute: true,
      };
      createLlmContentGenerator(config, mockConfig);
      expect(LlmContentGenerator).toHaveBeenCalledWith(
        expect.objectContaining({ vertexai: expected }),
        config,
        mockConfig,
      );
    },
  );

  // 【補足】baseUrl 指定時は User-Agent ヘッダーとともに httpOptions.baseUrl として SDK に渡されること。
  it('should pass baseUrl through httpOptions when provided', () => {
    const config = {
      model: 'gemini-1.5-flash',
      apiKey: 'test-key',
      authType: AuthType.USE_GEMINI,
      baseUrl: 'https://proxy.example.com/gemini',
    };

    createLlmContentGenerator(config, mockConfig);

    expect(LlmContentGenerator).toHaveBeenCalledWith(
      expect.objectContaining({
        httpOptions: expect.objectContaining({
          headers: expect.objectContaining({
            'User-Agent': expect.any(String),
          }),
          baseUrl: 'https://proxy.example.com/gemini',
        }),
      }),
      config,
      mockConfig,
    );
  });

  // 【補足】normalizeGeminiBaseUrl の挙動確認:
  //   - Gemini では末尾の /v1beta（大文字小文字無視・重複・末尾スラッシュ・前後空白も）を取り除く
  //     （SDK が自分で API バージョンを付けるため、二重付与を防ぐ）。/v1beta1 は残す。
  //   - Vertex（第 2 引数 true）では逆に /v1beta1 を取り除き、/v1beta は残す。
  // さらにファクトリー経由でも正規化済み baseUrl が渡り、設定の timeout は SDK の httpOptions に
  // 渡されない（タイムアウトは llm-content-generator.ts 側でリクエストごとに扱う）ことを確認する。
  it('strips trailing /v1beta (Gemini) or /v1beta1 (Vertex) from baseUrl and omits SDK httpOptions.timeout', () => {
    expect(
      normalizeGeminiBaseUrl('  https://proxy.example.com/gateway/V1BETA///  '),
    ).toBe('https://proxy.example.com/gateway');
    expect(
      normalizeGeminiBaseUrl(
        'https://proxy.example.com/gateway/v1beta/V1BETA///',
      ),
    ).toBe('https://proxy.example.com/gateway');
    expect(
      normalizeGeminiBaseUrl('https://proxy.example.com/gateway/v1beta1/'),
    ).toBe('https://proxy.example.com/gateway/v1beta1');
    expect(
      normalizeGeminiBaseUrl(
        'https://proxy.example.com/vertex/v1beta1/V1BETA1///',
        true,
      ),
    ).toBe('https://proxy.example.com/vertex');
    expect(
      normalizeGeminiBaseUrl('https://proxy.example.com/vertex/v1beta/', true),
    ).toBe('https://proxy.example.com/vertex/v1beta');

    const config = {
      model: 'gemini-2.5-flash',
      apiKey: 'test-key',
      authType: AuthType.USE_GEMINI,
      baseUrl: 'https://proxy.example.com/gateway/v1beta',
      timeout: 600_000,
    };
    createLlmContentGenerator(config, mockConfig);

    const passedHttpOptions =
      vi.mocked(LlmContentGenerator).mock.calls[0]?.[0]?.httpOptions;
    expect(passedHttpOptions?.baseUrl).toBe(
      'https://proxy.example.com/gateway',
    );
    expect(passedHttpOptions).not.toHaveProperty('timeout');

    createLlmContentGenerator(
      {
        model: 'gemini-2.5-flash',
        apiKey: 'test-key',
        authType: AuthType.USE_VERTEX_AI,
        baseUrl: 'https://proxy.example.com/vertex/v1beta1/',
      },
      mockConfig,
    );
    const vertexHttpOptions =
      vi.mocked(LlmContentGenerator).mock.calls[1]?.[0]?.httpOptions;
    expect(vertexHttpOptions?.baseUrl).toBe('https://proxy.example.com/vertex');
  });

  // 【補足】baseUrl 未指定なら httpOptions に baseUrl キーを含めない（SDK 既定のエンドポイントを使う）こと。
  it('should keep httpOptions unchanged when baseUrl is missing', () => {
    const config = {
      model: 'gemini-1.5-flash',
      apiKey: 'test-key',
      authType: AuthType.USE_GEMINI,
    };

    createLlmContentGenerator(config, mockConfig);

    expect(LlmContentGenerator).toHaveBeenCalledWith(
      expect.objectContaining({
        httpOptions: expect.objectContaining({
          headers: expect.objectContaining({
            'User-Agent': expect.any(String),
          }),
        }),
      }),
      config,
      mockConfig,
    );
    expect(vi.mocked(LlmContentGenerator).mock.calls[0]?.[0]).not.toEqual(
      expect.objectContaining({
        httpOptions: expect.objectContaining({
          baseUrl: expect.any(String),
        }),
      }),
    );
  });
});
