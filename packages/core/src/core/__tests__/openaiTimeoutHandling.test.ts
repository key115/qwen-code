/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { OpenAIContentGenerator } from '../openaiContentGenerator/openaiContentGenerator.js';
import type { Config } from '../../config/config.js';
import { AuthType } from '../contentGenerator.js';
import type { OpenAICompatibleProvider } from '../openaiContentGenerator/provider/index.js';
import OpenAI from 'openai';

// 【補足】このファイルの役割: OpenAIContentGenerator（OpenAI 互換 Chat Completions API 用の
// ContentGenerator。openaiContentGenerator/openaiContentGenerator.ts）で、API 呼び出しが失敗したときの
// エラー変換を検証する。特に、タイムアウト系のエラーが
// openaiContentGenerator/errorHandler.ts の EnhancedErrorHandler によって
//   "Request timeout after Ns. Try reducing input length or increasing timeout in config."
//   + "Troubleshooting tips:" で始まる対処のヒント
// という分かりやすいメッセージに包み直されること、タイムアウト以外のエラーは元のメッセージのまま
// 投げ直されることを確認する。OpenAI SDK はモックし、chat.completions.create() を reject させて
// 失敗を再現する。プロバイダー（OpenAICompatibleProvider）もモックで、buildClient() がモッククライアントを返す。

// Mock OpenAI
// OpenAI SDK をモックする
vi.mock('openai');

// Mock logger modules
// ロガー系モジュールをモックする（テレメトリ送信やファイル出力を発生させないため）
vi.mock('../../telemetry/loggers.js', () => ({
  logApiResponse: vi.fn(),
  logApiError: vi.fn(),
}));

vi.mock('../../utils/openaiLogger.js', () => ({
  OpenAILogger: vi.fn().mockImplementation(() => ({
    logInteraction: vi.fn(),
  })),
  openaiLogger: {
    logInteraction: vi.fn(),
  },
}));

describe('OpenAIContentGenerator Timeout Handling', () => {
  let generator: OpenAIContentGenerator;
  let mockConfig: Config;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let mockOpenAIClient: any;
  let mockProvider: OpenAICompatibleProvider;

  // 【補足】各テストの前に、モック Config・モック OpenAI クライアント・モックプロバイダーを作り直し、
  // それらを使って OpenAIContentGenerator を生成する。
  beforeEach(() => {
    // Reset mocks
    // モックの呼び出し記録をリセットする
    vi.clearAllMocks();

    // Mock environment variables
    // 環境変数をモックする（外部の OPENAI_BASE_URL 設定がテストに影響しないよう空にする）
    vi.stubEnv('OPENAI_BASE_URL', '');

    // Mock config
    // Config をモックする（テストで必要なメソッドだけを持つオブジェクトを Config 型として扱う）
    mockConfig = {
      getContentGeneratorConfig: vi.fn().mockReturnValue({
        authType: 'openai',
        enableOpenAILogging: false,
      }),
      getCliVersion: vi.fn().mockReturnValue('1.0.0'),
    } as unknown as Config;

    // Mock OpenAI client
    // OpenAI クライアントをモックする（chat.completions.create と embeddings.create だけを持つ）
    mockOpenAIClient = {
      chat: {
        completions: {
          create: vi.fn(),
        },
      },
      embeddings: {
        create: vi.fn(),
      },
    };

    vi.mocked(OpenAI).mockImplementation(() => mockOpenAIClient);

    // Create mock provider
    // モックのプロバイダーを作る
    // 【補足】OpenAICompatibleProvider は DashScope/DeepSeek/OpenRouter などベンダーごとの差分
    // （ヘッダー・クライアント生成・リクエスト加工）を吸収するインターフェース。ここでは
    // buildClient() がモッククライアントを返し、buildRequest() はリクエストを素通しにする。
    mockProvider = {
      buildHeaders: vi.fn().mockReturnValue({
        'User-Agent': 'QwenCode/1.0.0 (test; test)',
      }),
      buildClient: vi.fn().mockReturnValue(mockOpenAIClient),
      buildRequest: vi.fn().mockImplementation((req) => req),
      getDefaultGenerationConfig: vi.fn().mockReturnValue({}),
    };

    // Create generator instance
    // ジェネレーターのインスタンスを作る
    const contentGeneratorConfig = {
      model: 'gpt-4',
      apiKey: 'test-key',
      authType: AuthType.USE_OPENAI,
      enableOpenAILogging: false,
    };
    generator = new OpenAIContentGenerator(
      contentGeneratorConfig,
      mockConfig,
      mockProvider,
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // 【補足】実際に generateContent() を呼び、タイムアウトか否かの判定（EnhancedErrorHandler の
  // isTimeoutError()）が様々なエラー形式で正しく働くかを検証する。
  describe('timeout error identification through actual requests', () => {
    // 【補足】メッセージ文言（timeout / timed out / ETIMEDOUT / deadline exceeded）や、
    // code（ETIMEDOUT / ESOCKETTIMEDOUT）・type（'timeout'）プロパティのいずれでタイムアウトを
    // 表していても、タイムアウト用メッセージに変換されることを確認する。
    // プロバイダーや SDK ごとにタイムアウトの表現がまちまちなため、幅広い形式を網羅している。
    // 【補足】try/catch 内で検証しているため、もし例外が投げられなければ expect は実行されずに
    // テストが通ってしまう点に注意（失敗が必ず起きることを前提にした書き方）。
    it('should handle various timeout error formats correctly', async () => {
      const timeoutErrors = [
        new Error('Request timeout'),
        new Error('Connection timed out'),
        new Error('ETIMEDOUT'),
        Object.assign(new Error('Network error'), { code: 'ETIMEDOUT' }),
        Object.assign(new Error('Socket error'), { code: 'ESOCKETTIMEDOUT' }),
        Object.assign(new Error('API error'), { type: 'timeout' }),
        new Error('request timed out'),
        new Error('deadline exceeded'),
      ];

      const request = {
        contents: [{ role: 'user' as const, parts: [{ text: 'Hello' }] }],
        model: 'gpt-4',
      };

      for (const error of timeoutErrors) {
        mockOpenAIClient.chat.completions.create.mockRejectedValueOnce(error);

        try {
          await generator.generateContent(request, 'test-prompt-id');
        } catch (thrownError: unknown) {
          // Should contain timeout-specific messaging and troubleshooting tips
          // タイムアウト専用のメッセージとトラブルシューティングのヒントを含むはず
          const errorMessage =
            thrownError instanceof Error
              ? thrownError.message
              : String(thrownError);
          expect(errorMessage).toMatch(
            /timeout after \d+s|Troubleshooting tips:/,
          );
        }
      }
    });

    // 【補足】API キー不正・レート制限・モデル未検出・認証エラーなどタイムアウト以外のエラーでは、
    // タイムアウト用メッセージやヒントを付けず、元のエラーメッセージを保持することを確認する。
    // 誤ってタイムアウト扱いすると、ユーザーに的外れな対処（タイムアウト延長など）を案内してしまう。
    it('should handle non-timeout errors without timeout messaging', async () => {
      const nonTimeoutErrors = [
        new Error('Invalid API key'),
        new Error('Rate limit exceeded'),
        new Error('Model not found'),
        Object.assign(new Error('Auth error'), { code: 'INVALID_REQUEST' }),
        Object.assign(new Error('API error'), { type: 'authentication_error' }),
      ];

      const request = {
        contents: [{ role: 'user' as const, parts: [{ text: 'Hello' }] }],
        model: 'gpt-4',
      };

      for (const error of nonTimeoutErrors) {
        mockOpenAIClient.chat.completions.create.mockRejectedValueOnce(error);

        try {
          await generator.generateContent(request, 'test-prompt-id');
        } catch (thrownError: unknown) {
          // Should NOT contain timeout-specific messaging
          // タイムアウト専用のメッセージを含まないはず
          const errorMessage =
            thrownError instanceof Error
              ? thrownError.message
              : String(thrownError);
          expect(errorMessage).not.toMatch(/timeout after \d+s/);
          expect(errorMessage).not.toMatch(/Troubleshooting tips:/);
          // Should preserve the original error message
          // 元のエラーメッセージを保持しているはず
          expect(errorMessage).toMatch(new RegExp(error.message));
        }
      }
    });
  });

  // 【補足】非ストリーミング API（generateContent）でのタイムアウト処理の検証。
  describe('generateContent timeout handling', () => {
    // 【補足】タイムアウト時に「経過秒数 + 入力短縮かタイムアウト延長を勧める」定型文で reject されることを
    // 正規表現で確認する（経過秒数は実行環境で変わるので \d+ でマッチ）。
    it('should handle timeout errors with helpful message', async () => {
      // Mock timeout error
      // タイムアウトエラーをモックする
      const timeoutError = new Error('Request timeout');
      mockOpenAIClient.chat.completions.create.mockRejectedValue(timeoutError);

      const request = {
        contents: [{ role: 'user' as const, parts: [{ text: 'Hello' }] }],
        model: 'gpt-4',
      };

      await expect(
        generator.generateContent(request, 'test-prompt-id'),
      ).rejects.toThrow(
        /Request timeout after \d+s\. Try reducing input length or increasing timeout in config\./,
      );
    });

    // 【補足】タイムアウト以外のエラーは元のメッセージのまま reject されることを確認する。
    it('should handle non-timeout errors normally', async () => {
      // Mock non-timeout error
      // タイムアウト以外のエラーをモックする
      const apiError = new Error('Invalid API key');
      mockOpenAIClient.chat.completions.create.mockRejectedValue(apiError);

      const request = {
        contents: [{ role: 'user' as const, parts: [{ text: 'Hello' }] }],
        model: 'gpt-4',
      };

      await expect(
        generator.generateContent(request, 'test-prompt-id'),
      ).rejects.toThrow('Invalid API key');
    });

    // 【補足】タイムアウト時のメッセージに 3 つの対処ヒント（入力の削減・設定でのタイムアウト延長・
    // ネットワーク確認）が含まれることを確認する（errorHandler.ts の getTimeoutTroubleshootingTips()）。
    it('should include troubleshooting tips for timeout errors', async () => {
      const timeoutError = new Error('Connection timed out');
      mockOpenAIClient.chat.completions.create.mockRejectedValue(timeoutError);

      const request = {
        contents: [{ role: 'user' as const, parts: [{ text: 'Hello' }] }],
        model: 'gpt-4',
      };

      try {
        await generator.generateContent(request, 'test-prompt-id');
      } catch (error: unknown) {
        const errorMessage =
          error instanceof Error ? error.message : String(error);
        expect(errorMessage).toContain('Troubleshooting tips:');
        expect(errorMessage).toContain('Reduce input length or complexity');
        expect(errorMessage).toContain('Increase timeout in config');
        expect(errorMessage).toContain('Check network connectivity');
      }
    });
  });

  // 【補足】ストリーミング API（generateContentStream）でも、ストリーム開始前の create() 失敗が
  // 非ストリーミングと同じ共通のタイムアウトメッセージに変換されることを検証する。
  describe('generateContentStream timeout handling', () => {
    // 【補足】generateContentStream() が返す Promise 自体が、共通のタイムアウトメッセージで reject されることを確認する。
    it('should handle streaming timeout errors with the shared timeout message', async () => {
      const timeoutError = new Error('Streaming timeout');
      mockOpenAIClient.chat.completions.create.mockRejectedValue(timeoutError);

      const request = {
        contents: [{ role: 'user' as const, parts: [{ text: 'Hello' }] }],
        model: 'gpt-4',
      };

      await expect(
        generator.generateContentStream(request, 'test-prompt-id'),
      ).rejects.toThrow(
        /Request timeout after \d+s\. Try reducing input length or increasing timeout in config\./,
      );
    });

    // 【補足】ストリーミング時も同じ 3 つの対処ヒントが付くことを確認する。
    it('should include the shared troubleshooting tips for streaming timeouts', async () => {
      const timeoutError = new Error('request timed out');
      mockOpenAIClient.chat.completions.create.mockRejectedValue(timeoutError);

      const request = {
        contents: [{ role: 'user' as const, parts: [{ text: 'Hello' }] }],
        model: 'gpt-4',
      };

      try {
        await generator.generateContentStream(request, 'test-prompt-id');
      } catch (error: unknown) {
        const errorMessage =
          error instanceof Error ? error.message : String(error);
        expect(errorMessage).toContain('Troubleshooting tips:');
        expect(errorMessage).toContain('Reduce input length or complexity');
        expect(errorMessage).toContain('Increase timeout in config');
        expect(errorMessage).toContain('Check network connectivity');
      }
    });
  });

  // 【補足】タイムアウト設定の有無・値に関わらずジェネレーターが構築できることの検証。
  // 【補足】いずれのテストも provider.buildClient() が呼ばれたことしか確認しておらず、timeout 値が
  // 実際にクライアントへ渡るかは検証していない（タイムアウト値の適用はプロバイダー側の buildClient() の責務）。
  describe('timeout configuration', () => {
    // 【補足】timeout 未指定（既定値を使う）の設定でも、構築時にクライアント生成が行われることを確認する。
    it('should use default timeout configuration', () => {
      const contentGeneratorConfig = {
        model: 'gpt-4',
        apiKey: 'test-key',
        authType: AuthType.USE_OPENAI,
        baseUrl: 'http://localhost:8080',
      };
      new OpenAIContentGenerator(
        contentGeneratorConfig,
        mockConfig,
        mockProvider,
      );

      // Verify provider buildClient was called
      // プロバイダーの buildClient が呼ばれたことを確認する
      expect(mockProvider.buildClient).toHaveBeenCalled();
    });

    // 【補足】timeout: 300000（5 分）・maxRetries: 5 を明示した設定でも構築できることを確認する。
    it('should use custom timeout from config', () => {
      const customConfig = {
        getContentGeneratorConfig: vi.fn().mockReturnValue({
          enableOpenAILogging: false,
        }),
        getCliVersion: vi.fn().mockReturnValue('1.0.0'),
      } as unknown as Config;

      const contentGeneratorConfig = {
        model: 'gpt-4',
        apiKey: 'test-key',
        baseUrl: 'http://localhost:8080',
        authType: AuthType.USE_OPENAI,
        timeout: 300000,
        maxRetries: 5,
      };

      // Create a custom mock provider for this test
      // このテスト専用のモックプロバイダーを作る
      const customMockProvider: OpenAICompatibleProvider = {
        buildHeaders: vi.fn().mockReturnValue({
          'User-Agent': 'QwenCode/1.0.0 (test; test)',
        }),
        buildClient: vi.fn().mockReturnValue(mockOpenAIClient),
        buildRequest: vi.fn().mockImplementation((req) => req),
        getDefaultGenerationConfig: vi.fn().mockReturnValue({}),
      };

      new OpenAIContentGenerator(
        contentGeneratorConfig,
        customConfig,
        customMockProvider,
      );

      // Verify provider buildClient was called
      // プロバイダーの buildClient が呼ばれたことを確認する
      expect(customMockProvider.buildClient).toHaveBeenCalled();
    });

    // 【補足】Config 側にタイムアウト設定が無くても例外にならず構築できることを確認する。
    it('should handle missing timeout config gracefully', () => {
      const noTimeoutConfig = {
        getContentGeneratorConfig: vi.fn().mockReturnValue({
          enableOpenAILogging: false,
        }),
        getCliVersion: vi.fn().mockReturnValue('1.0.0'),
      } as unknown as Config;

      const contentGeneratorConfig = {
        model: 'gpt-4',
        apiKey: 'test-key',
        authType: AuthType.USE_OPENAI,
        baseUrl: 'http://localhost:8080',
      };

      // Create a custom mock provider for this test
      // このテスト専用のモックプロバイダーを作る
      const noTimeoutMockProvider: OpenAICompatibleProvider = {
        buildHeaders: vi.fn().mockReturnValue({
          'User-Agent': 'QwenCode/1.0.0 (test; test)',
        }),
        buildClient: vi.fn().mockReturnValue(mockOpenAIClient),
        buildRequest: vi.fn().mockImplementation((req) => req),
        getDefaultGenerationConfig: vi.fn().mockReturnValue({}),
      };

      new OpenAIContentGenerator(
        contentGeneratorConfig,
        noTimeoutConfig,
        noTimeoutMockProvider,
      );

      // Verify provider buildClient was called
      // プロバイダーの buildClient が呼ばれたことを確認する
      expect(noTimeoutMockProvider.buildClient).toHaveBeenCalled();
    });
  });

  // 【補足】describe 名は「タイムアウト時のトークン推定」だが、現在の中身はタイムアウトエラーが
  // 明確なメッセージで表面化することの確認のみ。【推測】以前はタイムアウト時にトークン数を推定して
  // ログに残す処理があり、その名残りで名前だけが残っている。
  describe('token estimation on timeout', () => {
    // 【補足】タイムアウト時に "Request timeout after Ns" を含むエラーで reject されることを確認する。
    it('should surface a clear timeout error when request times out', async () => {
      const timeoutError = new Error('Request timeout');
      mockOpenAIClient.chat.completions.create.mockRejectedValue(timeoutError);

      const request = {
        contents: [{ role: 'user' as const, parts: [{ text: 'Hello world' }] }],
        model: 'gpt-4',
      };

      await expect(
        generator.generateContent(request, 'test-prompt-id'),
      ).rejects.toThrow(/Request timeout after \d+s/);
    });
  });
});
