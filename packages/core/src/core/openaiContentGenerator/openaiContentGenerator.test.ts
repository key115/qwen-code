/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { OpenAIContentGenerator } from './openaiContentGenerator.js';
import type { Config } from '../../config/config.js';
import { AuthType } from '../contentGenerator.js';
import type { GenerateContentParameters } from '@google/genai';
import type { OpenAICompatibleProvider } from './provider/index.js';
import type OpenAI from 'openai';
import { userText } from '../../test-utils/model-fixtures.js';

// 【補足】このファイルの役割: OpenAIContentGenerator（./openaiContentGenerator.ts）の単体テスト。
// このクラスは ContentGenerator インターフェース（../contentGenerator.ts）の OpenAI 互換実装で、
// 実処理の大半を ContentGenerationPipeline（./pipeline.ts）に委譲する薄いラッパーである。
// ここでは主に (1) 公開メソッドの存在、(2) 埋め込み（embedContent）エラー時のプロキシ認証情報の伏せ字化、
// (3) ユーザーによる中断（AbortError + 中断済み AbortSignal）のときだけエラーログを抑制する
// shouldSuppressErrorLogging の判定、を検証する。パイプラインの詳細は pipeline*.test.ts 側で扱う。

// 【補足】毎回新しいオブジェクトを返すファクトリ関数にしているのは、テスト間で同じオブジェクトを
// 共有して一方の変更が他方に漏れるのを防ぐため。
const samplingParams = () => ({
  temperature: 0.7,
  max_tokens: 1000,
  top_p: 0.9,
});

const createContentGeneratorConfig = () => ({
  model: 'gpt-4',
  apiKey: 'test-key',
  authType: AuthType.USE_OPENAI,
  enableOpenAILogging: false,
  timeout: 120000,
  maxRetries: 3,
  samplingParams: samplingParams(),
});

/** A minimal mock provider. （最小限のモックプロバイダー。） */
// 【補足】OpenAICompatibleProvider（./provider/index.ts）の 4 メソッドをすべて vi.fn() で用意する。
// buildClient は本物の OpenAI SDK クライアントの代わりに、chat.completions.create と
// embeddings.create だけを持つ偽物を返す。buildRequest は受け取ったリクエストをそのまま返す（無加工）。
const createMockProvider = (): OpenAICompatibleProvider => ({
  buildHeaders: vi.fn().mockReturnValue({}),
  buildClient: vi.fn().mockReturnValue({
    chat: { completions: { create: vi.fn() } },
    embeddings: { create: vi.fn() },
  } as unknown as OpenAI),
  buildRequest: vi.fn().mockImplementation((req) => req),
  getDefaultGenerationConfig: vi.fn().mockReturnValue({}),
});

describe('OpenAIContentGenerator (Refactored)', () => {
  let generator: OpenAIContentGenerator;
  let mockConfig: Config;

  // 【補足】コンストラクター引数 3 つをタプルで返す。`as const` で読み取り専用タプル型になり、
  // `new OpenAIContentGenerator(...generatorArgs())` のようにスプレッド構文で渡せる。
  const generatorArgs = () =>
    [createContentGeneratorConfig(), mockConfig, createMockProvider()] as const;

  beforeEach(() => {
    vi.clearAllMocks();

    mockConfig = {
      getContentGeneratorConfig: vi.fn().mockReturnValue({
        authType: 'openai',
        enableOpenAILogging: false,
        timeout: 120000,
        maxRetries: 3,
        samplingParams: samplingParams(),
      }),
      getCliVersion: vi.fn().mockReturnValue('1.0.0'),
    } as unknown as Config;

    generator = new OpenAIContentGenerator(...generatorArgs());
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('constructor', () => {
    it('should initialize with basic configuration', () => {
      expect(generator).toBeDefined();
    });
  });

  describe('generateContent', () => {
    it('should delegate to pipeline.execute', async () => {
      // This test verifies the method exists and can be called
      // このテストはメソッドが存在し、呼び出せることを検証する
      // 【注意: 実装との差異】テスト名は「pipeline.execute に委譲する」、コメントは「呼び出せる」と
      // 述べているが、実際には typeof で関数であることを確認しているだけで、呼び出しも委譲先も検証していない。
      expect(typeof generator.generateContent).toBe('function');
    });
  });

  describe('generateContentStream', () => {
    it('should delegate to pipeline.executeStream', async () => {
      // This test verifies the method exists and can be called
      // このテストはメソッドが存在し、呼び出せることを検証する
      // 【注意: 実装との差異】上と同様、関数であることの確認のみで委譲は検証していない。
      expect(typeof generator.generateContentStream).toBe('function');
    });
  });

  describe('embedContent', () => {
    it('should delegate to pipeline.client.embeddings.create', async () => {
      // This test verifies the method exists and can be called
      // このテストはメソッドが存在し、呼び出せることを検証する
      // 【注意: 実装との差異】上と同様、関数であることの確認のみで委譲は検証していない。
      expect(typeof generator.embedContent).toBe('function');
    });

    // 【補足】埋め込み API が「token@proxy.local」のようにプロキシ URL の認証情報を含むエラーを投げたとき、
    // embedContent が投げ直すエラーメッセージでは認証情報が <redacted> に置き換わることを検証する
    // （実装は ../../utils/runtimeFetchOptions.ts の redactProxyError）。ログや画面に秘密が漏れるのを防ぐため。
    // protected な pipeline フィールドへは `as unknown as {...}` で型を付け替えてアクセスし、
    // モック済みの embeddings.create を失敗させている。
    it('should redact proxy credentials from embedding request errors', async () => {
      const generatorWithClient = generator as unknown as {
        pipeline: {
          client: { embeddings: { create: ReturnType<typeof vi.fn> } };
        };
      };
      generatorWithClient.pipeline.client.embeddings.create.mockRejectedValue(
        new Error('connect ECONNREFUSED token@proxy.local:8080'),
      );

      await expect(
        generator.embedContent({
          model: 'text-embedding-ada-002',
          contents: 'hello',
        }),
      ).rejects.toThrow(
        'OpenAI API error: connect ECONNREFUSED <redacted>@proxy.local:8080',
      );
    });
  });

  // 【補足】shouldSuppressErrorLogging は EnhancedErrorHandler（./errorHandler.ts）に渡され、
  // エラーログを出すかどうかの判定に使われる。実装は「isAbortError(error) かつ
  // request.config.abortSignal が中断済み」のときだけ true（＝ユーザーによるキャンセルなのでログ不要）。
  describe('shouldSuppressErrorLogging', () => {
    // A test subclass to access the protected method
    // protected メソッドにアクセスするためのテスト用サブクラス
    class TestGenerator extends OpenAIContentGenerator {
      testShouldSuppressErrorLogging(
        error: unknown,
        request: GenerateContentParameters,
      ): boolean {
        return this.shouldSuppressErrorLogging(error, request);
      }
    }

    let testGenerator: TestGenerator;

    beforeEach(() => {
      testGenerator = new TestGenerator(...generatorArgs());
    });

    // 【補足】name が 'AbortError' の Error を作る。fetch や AbortController による中断時に投げられる
    // エラーと同じ形で、isAbortError（../../utils/errors.ts）が中断エラーとして認識する。
    const abortError = () =>
      Object.assign(new Error('The operation was aborted'), {
        name: 'AbortError',
      });

    /** Asks `target` about `error` on a 'Hello' request, optionally carrying an aborted or live signal. （'Hello' リクエストについて `error` を抑制するか `target` に問い合わせる。必要に応じて中断済み、または有効な（未中断の）シグナルを付ける。） */
    // 【補足】signal 引数はユニオン型 'aborted' | 'live'（文字列リテラル型の組み合わせ。Java の enum に近い用途）。
    // 省略時（undefined）はリクエストに abortSignal を付けない。
    const suppresses = (
      error: unknown,
      signal?: 'aborted' | 'live',
      target: TestGenerator = testGenerator,
    ) => {
      const request: GenerateContentParameters = {
        contents: [userText('Hello')],
        model: 'gpt-4',
      };
      if (signal) {
        const abortController = new AbortController();
        if (signal === 'aborted') abortController.abort();
        request.config = { abortSignal: abortController.signal };
      }
      return target.testShouldSuppressErrorLogging(error, request);
    };

    it('should return false for regular errors', () => {
      expect(suppresses(new Error('Test error'))).toBe(false);
    });

    it('should return true for AbortError when signal is also aborted (user cancellation)', () => {
      expect(suppresses(abortError(), 'aborted')).toBe(true);
    });

    it('should return false for AbortError when signal is NOT aborted (network abort)', () => {
      // AbortError but signal not aborted - could be network issue
      // AbortError だがシグナルは中断されていない — ネットワークの問題の可能性がある
      expect(suppresses(abortError(), 'live')).toBe(false);
    });

    it('should return false for AbortError without any signal', () => {
      // AbortError but no signal at all - unknown source
      // AbortError だがシグナル自体が無い — 発生源が不明
      expect(suppresses(abortError())).toBe(false);
    });

    it('should return false for non-AbortError even when signal is aborted', () => {
      // Regular error even though signal is aborted - should still be logged
      // シグナルは中断済みだが通常のエラー — それでもログに記録すべき
      expect(suppresses(new Error('Network error'), 'aborted')).toBe(false);
    });

    it('should return false for errors with non-aborted signal', () => {
      expect(suppresses(new Error('Network error'), 'live')).toBe(false);
    });

    // 【補足】shouldSuppressErrorLogging が protected で上書き可能な拡張点であることを確認する。
    // コンストラクター内で errorHandler に渡すコールバックが `this.shouldSuppressErrorLogging(...)` を
    // 呼ぶため、サブクラスの override が実際に使われる（Java の仮想メソッド呼び出しと同じ）。
    // 実際に packages/core/src/qwen/qwenContentGenerator.ts の QwenContentGenerator がこれを override している。
    it('should allow subclasses to override error suppression behavior', async () => {
      class CustomTestGenerator extends TestGenerator {
        protected override shouldSuppressErrorLogging(
          _error: unknown,
          _request: GenerateContentParameters,
        ): boolean {
          return true; // Always suppress for this test （このテストでは常に抑制する）
        }
      }

      const customGenerator = new CustomTestGenerator(...generatorArgs());
      expect(
        suppresses(new Error('Test error'), undefined, customGenerator),
      ).toBe(true);
    });
  });
});
