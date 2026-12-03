/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * E2E tests for SDK configuration options:
 * - logLevel: Controls SDK internal logging verbosity
 * - env: Environment variables passed to CLI process
 * - authType: Authentication type for AI service
 *
 * 日本語
 * SDK の設定オプションに関する E2E テスト:
 * - logLevel: SDK 内部ログの詳細度を制御する
 * - env: CLI プロセスに渡す環境変数
 * - authType: AI サービスへの認証方式
 *
 * 【補足】このファイルの役割: query() に渡す logLevel / env / authType が CLI 子プロセスの起動や
 * SDK のログ出力に正しく反映されるかを確かめる。フェイクサーバーは使わず、テスト環境に設定された
 * 実際のモデル（OPENAI_* 環境変数など）に問い合わせる点が abort-and-lifecycle.test.ts と異なる。
 * ログは stderr コールバックで受け取り、`[DEBUG]` `[INFO]` `[WARN]` などのレベル表記と
 * `[ProcessTransport]` `[createQuery]` `[Query]` といった SDK 内部のロガー名で絞り込んで検証している。
 * 共通処理（テストディレクトリ作成・完了判定 assertSuccessfulCompletion）は ./test-helper.ts を参照。
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  query,
  isSDKAssistantMessage,
  isSDKSystemMessage,
  type SDKMessage,
} from '@qwen-code/sdk';
import {
  SDKTestHelper,
  extractText,
  createSharedTestOptions,
  assertSuccessfulCompletion,
} from './test-helper.js';

const SHARED_TEST_OPTIONS = createSharedTestOptions();

describe('Configuration Options (E2E)', () => {
  let helper: SDKTestHelper;
  let testDir: string;

  beforeEach(async () => {
    helper = new SDKTestHelper();
    testDir = await helper.setup('configuration-options');
  });

  afterEach(async () => {
    await helper.cleanup();
  });

  // 【補足】logLevel による SDK ログの絞り込みを検証するグループ。debug: true で stderr を有効にしたうえで、
  // logLevel より低いレベルの SDK ログが出ないことを確認する。
  describe('logLevel Option', () => {
    it('should respect logLevel: debug and capture detailed logs', async () => {
      const stderrMessages: string[] = [];

      const q = query({
        prompt: 'What is 1 + 1? Just answer the number.',
        options: {
          ...SHARED_TEST_OPTIONS,
          cwd: testDir,
          logLevel: 'debug',
          debug: true,
          stderr: (msg: string) => {
            stderrMessages.push(msg);
          },
        },
      });

      const messages: SDKMessage[] = [];

      try {
        for await (const message of q) {
          messages.push(message);
        }

        // Debug level should produce verbose logging
        // debug レベルでは詳細なログが出力されるはず。
        expect(stderrMessages.length).toBeGreaterThan(0);

        // Debug logs should contain detailed information like [DEBUG]
        // debug ログには [DEBUG] のような詳細情報が含まれるはず。
        const hasDebugLogs = stderrMessages.some(
          (msg) => msg.includes('[DEBUG]') || msg.includes('debug'),
        );
        expect(hasDebugLogs).toBe(true);

        assertSuccessfulCompletion(messages);
      } finally {
        await q.close();
      }
    });

    it('should respect logLevel: info and filter out debug messages', async () => {
      const stderrMessages: string[] = [];

      const q = query({
        prompt: 'What is 2 + 2? Just answer the number.',
        options: {
          ...SHARED_TEST_OPTIONS,
          cwd: testDir,
          logLevel: 'info',
          debug: true,
          stderr: (msg: string) => {
            stderrMessages.push(msg);
          },
        },
      });

      const messages: SDKMessage[] = [];

      try {
        for await (const message of q) {
          messages.push(message);
        }

        // Info level should filter out debug messages
        // Check that we don't have [DEBUG] level messages from the SDK logger
        // info レベルでは debug メッセージが除外されるはず。
        // SDK ロガー由来の [DEBUG] レベルのメッセージが無いことを確認する。
        // 【補足】CLI 本体のログも stderr に混ざるため、SDK 側のロガー名 [ProcessTransport] で SDK のログだけに絞る。
        const sdkDebugLogs = stderrMessages.filter(
          (msg) =>
            msg.includes('[DEBUG]') && msg.includes('[ProcessTransport]'),
        );
        expect(sdkDebugLogs.length).toBe(0);

        assertSuccessfulCompletion(messages);
      } finally {
        await q.close();
      }
    });

    it('should respect logLevel: warn and only show warnings and errors', async () => {
      const stderrMessages: string[] = [];

      const q = query({
        prompt: 'Say hello',
        options: {
          ...SHARED_TEST_OPTIONS,
          cwd: testDir,
          logLevel: 'warn',
          debug: true,
          stderr: (msg: string) => {
            stderrMessages.push(msg);
          },
        },
      });

      const messages: SDKMessage[] = [];

      try {
        for await (const message of q) {
          messages.push(message);
        }

        // Warn level should filter out info and debug messages from SDK
        // warn レベルでは SDK の info / debug メッセージが除外されるはず。
        const sdkInfoOrDebugLogs = stderrMessages.filter(
          (msg) =>
            (msg.includes('[DEBUG]') || msg.includes('[INFO]')) &&
            (msg.includes('[ProcessTransport]') ||
              msg.includes('[createQuery]') ||
              msg.includes('[Query]')),
        );
        expect(sdkInfoOrDebugLogs.length).toBe(0);

        assertSuccessfulCompletion(messages);
      } finally {
        await q.close();
      }
    });

    it('should respect logLevel: error and only show error messages', async () => {
      const stderrMessages: string[] = [];

      const q = query({
        prompt: 'Hello world',
        options: {
          ...SHARED_TEST_OPTIONS,
          cwd: testDir,
          logLevel: 'error',
          debug: true,
          stderr: (msg: string) => {
            stderrMessages.push(msg);
          },
        },
      });

      const messages: SDKMessage[] = [];

      try {
        for await (const message of q) {
          messages.push(message);
        }

        // Error level should filter out all non-error messages from SDK
        // error レベルでは SDK のエラー以外のメッセージがすべて除外されるはず。
        const sdkNonErrorLogs = stderrMessages.filter(
          (msg) =>
            (msg.includes('[DEBUG]') ||
              msg.includes('[INFO]') ||
              msg.includes('[WARN]')) &&
            (msg.includes('[ProcessTransport]') ||
              msg.includes('[createQuery]') ||
              msg.includes('[Query]')),
        );
        expect(sdkNonErrorLogs.length).toBe(0);

        assertSuccessfulCompletion(messages);
      } finally {
        await q.close();
      }
    });

    // 【補足】debug: true と logLevel の両方を指定したとき、logLevel が優先されることを確認する。
    it('should use logLevel over debug flag when both are provided', async () => {
      const stderrMessages: string[] = [];

      const q = query({
        prompt: 'What is 3 + 3?',
        options: {
          ...SHARED_TEST_OPTIONS,
          cwd: testDir,
          debug: true, // Would normally enable debug logging （通常なら debug ログを有効にする）
          logLevel: 'error', // But logLevel should take precedence （だが logLevel が優先されるべき）
          stderr: (msg: string) => {
            stderrMessages.push(msg);
          },
        },
      });

      try {
        for await (const _message of q) {
          // Consume all messages
          // 全メッセージを読み捨てる。
        }

        // logLevel: error should suppress debug/info/warn even with debug: true
        // logLevel: error なら debug: true でも debug/info/warn は抑止されるはず。
        const sdkNonErrorLogs = stderrMessages.filter(
          (msg) =>
            (msg.includes('[DEBUG]') ||
              msg.includes('[INFO]') ||
              msg.includes('[WARN]')) &&
            (msg.includes('[ProcessTransport]') ||
              msg.includes('[createQuery]') ||
              msg.includes('[Query]')),
        );
        expect(sdkNonErrorLogs.length).toBe(0);
      } finally {
        await q.close();
      }
    });
  });

  // 【補足】env オプション（CLI 子プロセスに渡す環境変数）を検証するグループ。
  // 子プロセスにだけ渡され、テストを実行している親プロセスの process.env を汚さないことが重要。
  describe('env Option', () => {
    it('should pass custom environment variables to CLI process', async () => {
      const q = query({
        prompt: 'What is 1 + 1? Just the number please.',
        options: {
          ...SHARED_TEST_OPTIONS,
          cwd: testDir,
          env: {
            CUSTOM_TEST_VAR: 'test_value_12345',
            ANOTHER_VAR: 'another_value',
          },
          debug: false,
        },
      });

      const messages: SDKMessage[] = [];

      try {
        for await (const message of q) {
          messages.push(message);
        }

        // The query should complete successfully with custom env vars
        // 独自の環境変数を渡してもクエリは正常に完了するはず。
        assertSuccessfulCompletion(messages);
      } finally {
        await q.close();
      }
    });

    it('should allow overriding existing environment variables', async () => {
      // Store original value for comparison
      // 比較用に元の値を保存しておく。
      const originalPath = process.env['PATH'];

      const q = query({
        prompt: 'Say hello',
        options: {
          ...SHARED_TEST_OPTIONS,
          cwd: testDir,
          env: {
            // Override an existing env var (not PATH as it might break things)
            // 既存の環境変数を上書きする（PATH は壊れる恐れがあるので使わない）。
            MY_TEST_OVERRIDE: 'overridden_value',
          },
          debug: false,
        },
      });

      const messages: SDKMessage[] = [];

      try {
        for await (const message of q) {
          messages.push(message);
        }

        // Query should complete successfully
        // クエリは正常に完了するはず。
        assertSuccessfulCompletion(messages);

        // Verify original process env is not modified
        // 親プロセスの環境変数が変更されていないことを確認する。
        expect(process.env['PATH']).toBe(originalPath);
      } finally {
        await q.close();
      }
    });

    it('should work with empty env object', async () => {
      const q = query({
        prompt: 'What is 2 + 2?',
        options: {
          ...SHARED_TEST_OPTIONS,
          cwd: testDir,
          env: {},
          debug: false,
        },
      });

      const messages: SDKMessage[] = [];

      try {
        for await (const message of q) {
          messages.push(message);
        }

        assertSuccessfulCompletion(messages);
      } finally {
        await q.close();
      }
    });

    it('should support setting model-related environment variables', async () => {
      const stderrMessages: string[] = [];

      const q = query({
        prompt: 'Hello',
        options: {
          ...SHARED_TEST_OPTIONS,
          cwd: testDir,
          env: {
            // Common model-related env vars that CLI might respect
            // CLI が参照しうる、よく使われるモデル関連の環境変数。
            OPENAI_API_KEY: process.env['OPENAI_API_KEY'] || 'test-key',
          },
          debug: true,
          stderr: (msg: string) => {
            stderrMessages.push(msg);
          },
        },
      });

      const messages: SDKMessage[] = [];

      try {
        for await (const message of q) {
          messages.push(message);
        }

        // Should complete (may succeed or fail based on API key validity)
        // 完了はするはず（API キーが有効かどうかで成功にも失敗にもなりうる）。
        expect(messages.length).toBeGreaterThan(0);
      } finally {
        await q.close();
      }
    });

    // 【補足】クエリごとに渡した環境変数が、他のクエリや親プロセスへ漏れないことを確認する。
    it('should not leak env vars between query instances', async () => {
      // First query with specific env var
      // 1 つ目のクエリは特定の環境変数付きで実行する。
      const q1 = query({
        prompt: 'Say one',
        options: {
          ...SHARED_TEST_OPTIONS,
          cwd: testDir,
          env: {
            ISOLATED_VAR_1: 'value_1',
          },
          debug: false,
        },
      });

      try {
        for await (const _message of q1) {
          // Consume messages
          // メッセージを読み捨てる。
        }
      } finally {
        await q1.close();
      }

      // Second query with different env var
      // 2 つ目のクエリは別の環境変数で実行する。
      const q2 = query({
        prompt: 'Say two',
        options: {
          ...SHARED_TEST_OPTIONS,
          cwd: testDir,
          env: {
            ISOLATED_VAR_2: 'value_2',
          },
          debug: false,
        },
      });

      const messages: SDKMessage[] = [];

      try {
        for await (const message of q2) {
          messages.push(message);
        }

        // Second query should complete successfully
        // 2 つ目のクエリは正常に完了するはず。
        assertSuccessfulCompletion(messages);

        // Verify process.env is not polluted by either query
        // どちらのクエリによっても process.env が汚されていないことを確認する。
        expect(process.env['ISOLATED_VAR_1']).toBeUndefined();
        expect(process.env['ISOLATED_VAR_2']).toBeUndefined();
      } finally {
        await q2.close();
      }
    });
  });

  // 【補足】authType オプション（CLI の --auth-type 引数に変換される）を検証するグループ。
  describe('authType Option', () => {
    it('should accept authType: openai', async () => {
      const q = query({
        prompt: 'What is 1 + 1? Just the number.',
        options: {
          ...SHARED_TEST_OPTIONS,
          cwd: testDir,
          authType: 'openai',
          debug: false,
        },
      });

      const messages: SDKMessage[] = [];

      try {
        for await (const message of q) {
          messages.push(message);
        }

        // Query should complete with openai auth type
        // openai 認証方式でクエリが完了するはず。
        assertSuccessfulCompletion(messages);

        // Verify we got an assistant response
        // アシスタントの応答を受け取ったことを確認する。
        const assistantMessages = messages.filter(isSDKAssistantMessage);
        expect(assistantMessages.length).toBeGreaterThan(0);
      } finally {
        await q.close();
      }
    });

    // Skip - qwen-oauth requires user interaction which is not possible in CI environments
    // スキップ: qwen-oauth はユーザー操作が必要で、CI 環境では実行できないため。
    it.skip('should accept authType: qwen-oauth', async () => {
      // Note: qwen-oauth requires credentials in ~/.qwen and user interaction
      // Without credentials, the auth process will timeout waiting for user
      // This test verifies the option is accepted and passed correctly to CLI
      // 注意: qwen-oauth には ~/.qwen 内の認証情報とユーザー操作が必要。
      // 認証情報が無いと、認証処理はユーザーを待ってタイムアウトする。
      // このテストは、オプションが受け付けられ、正しく CLI に渡されることを確認する。

      const stderrMessages: string[] = [];

      const q = query({
        prompt: 'Hello',
        options: {
          ...SHARED_TEST_OPTIONS,
          cwd: testDir,
          authType: 'qwen-oauth',
          debug: true,
          logLevel: 'debug',
          stderr: (msg: string) => {
            stderrMessages.push(msg);
          },
        },
      });

      const messages: SDKMessage[] = [];

      try {
        // Use a timeout to avoid hanging when credentials are not configured
        // 認証情報が未設定のときにハングしないよう、タイムアウトを設ける。
        // 【補足】Promise.race で「全メッセージ受信」と「20 秒経過」のうち先に決着したほうを採用する。
        const timeoutPromise = new Promise<'timeout'>((resolve) =>
          setTimeout(() => resolve('timeout'), 20000),
        );

        const collectMessages = async () => {
          for await (const message of q) {
            messages.push(message);
          }
          return 'completed';
        };

        const result = await Promise.race([collectMessages(), timeoutPromise]);

        if (result === 'timeout') {
          // Timeout is expected when OAuth credentials are not configured
          // Verify that CLI was spawned with correct --auth-type argument
          // OAuth の認証情報が未設定ならタイムアウトするのは想定どおり。
          // CLI が正しい --auth-type 引数付きで起動されたことを確認する。
          const hasAuthTypeArg = stderrMessages.some((msg) =>
            msg.includes('--auth-type'),
          );
          expect(hasAuthTypeArg).toBe(true);
        } else {
          // If credentials exist and auth completed, verify we got messages
          // 認証情報があって認証が完了した場合は、メッセージを受け取ったことを確認する。
          expect(messages.length).toBeGreaterThan(0);
        }
      } finally {
        await q.close();
      }
    });

    it('should use default auth when authType is not specified', async () => {
      const q = query({
        prompt: 'What is 2 + 2? Just the number.',
        options: {
          ...SHARED_TEST_OPTIONS,
          cwd: testDir,
          // authType not specified - should use default
          // 【補足】（上の行末コメントの訳）authType を指定しない場合は既定の認証方式を使うはず。
          debug: false,
        },
      });

      const messages: SDKMessage[] = [];

      try {
        for await (const message of q) {
          messages.push(message);
        }

        // Query should complete with default auth
        // 既定の認証方式でクエリが完了するはず。
        assertSuccessfulCompletion(messages);
      } finally {
        await q.close();
      }
    });

    // 【補足】debug ログに出る CLI 起動コマンド（spawn）の引数に --auth-type が含まれることで、
    // authType が CLI まで渡っていることを確認する。
    it('should properly pass authType to CLI process', async () => {
      const stderrMessages: string[] = [];

      const q = query({
        prompt: 'Say hi',
        options: {
          ...SHARED_TEST_OPTIONS,
          cwd: testDir,
          authType: 'openai',
          debug: true,
          stderr: (msg: string) => {
            stderrMessages.push(msg);
          },
        },
      });

      const messages: SDKMessage[] = [];

      try {
        for await (const message of q) {
          messages.push(message);
        }

        // There should be spawn log containing auth-type
        // auth-type を含む起動（spawn）ログがあるはず。
        const hasAuthTypeArg = stderrMessages.some((msg) =>
          msg.includes('--auth-type'),
        );
        expect(hasAuthTypeArg).toBe(true);

        assertSuccessfulCompletion(messages);
      } finally {
        await q.close();
      }
    });
  });

  // 【補足】複数オプションを同時に指定しても互いに干渉しないことを検証するグループ。
  describe('Combined Options', () => {
    it('should work with logLevel, env, and authType together', async () => {
      const stderrMessages: string[] = [];

      const q = query({
        prompt: 'What is 3 + 3? Just the number.',
        options: {
          ...SHARED_TEST_OPTIONS,
          cwd: testDir,
          logLevel: 'debug',
          env: {
            COMBINED_TEST_VAR: 'combined_value',
          },
          authType: 'openai',
          debug: true,
          stderr: (msg: string) => {
            stderrMessages.push(msg);
          },
        },
      });

      const messages: SDKMessage[] = [];
      let assistantText = '';

      try {
        for await (const message of q) {
          messages.push(message);

          if (isSDKAssistantMessage(message)) {
            assistantText += extractText(message.message.content);
          }
        }

        // All three options should work together
        // 3 つのオプションすべてが同時に機能するはず。
        expect(stderrMessages.length).toBeGreaterThan(0); // logLevel: debug produces logs （logLevel: debug でログが出る）
        expect(assistantText).toMatch(/6/); // Query should work （クエリ自体も機能する）
        assertSuccessfulCompletion(messages);
      } finally {
        await q.close();
      }
    });

    it('should maintain system message consistency with all options', async () => {
      const q = query({
        prompt: 'Hello',
        options: {
          ...SHARED_TEST_OPTIONS,
          cwd: testDir,
          logLevel: 'info',
          env: {
            SYSTEM_MSG_TEST: 'test',
          },
          authType: 'openai',
          debug: false,
        },
      });

      const messages: SDKMessage[] = [];

      try {
        for await (const message of q) {
          messages.push(message);
        }

        // Should have system init message
        // system の init メッセージがあるはず。
        // 【補足】init はセッション開始時に CLI が送る最初のメッセージで、セッション ID・利用可能なツール・
        // 権限モードなどを含む。`initMessage!` の `!` は「undefined ではない」と TypeScript に伝える非 null アサーション。
        const systemMessages = messages.filter(isSDKSystemMessage);
        const initMessage = systemMessages.find((m) => m.subtype === 'init');

        expect(initMessage).toBeDefined();
        expect(initMessage!.session_id).toBeDefined();
        expect(initMessage!.tools).toBeDefined();
        expect(initMessage!.permission_mode).toBeDefined();

        assertSuccessfulCompletion(messages);
      } finally {
        await q.close();
      }
    });
  });
});
