/**
 * E2E tests for single-turn query execution
 * Tests basic query patterns with simple prompts and clear output expectations
 *
 * 日本語
 * 単発（シングルターン）クエリ実行の E2E テスト。
 * 単純なプロンプトと、結果が明確に期待できる出力で、query() の基本的な使い方を検証する。
 */

// 【補足】このファイルの役割: SDK（@qwen-code/sdk）の query() に文字列のプロンプトを 1 つ渡す最も基本的な
// 使い方を、実モデル（偽サーバーではない）で検証する。query() は内部で qwen CLI を子プロセスとして起動し、
// stdout から JSON 行で届くメッセージを AsyncIterable として返す。テストは `for await` でそれを読み切る。
// 検証の観点: 応答内容（"4" や "paris" を含むか）、system/init メッセージの必須フィールド、
// メッセージの並び（最後が result）、オプション（debug/stderr/includePartialMessages）、エラー時と後片付け。
// 実モデルを使うため、内容の検証は正規表現や部分一致で緩めにしている。

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  query,
  isSDKAssistantMessage,
  isSDKSystemMessage,
  isSDKResultMessage,
  isSDKPartialAssistantMessage,
  type SDKMessage,
  type SDKSystemMessage,
  type SDKAssistantMessage,
} from '@qwen-code/sdk';
import {
  SDKTestHelper,
  extractText,
  createSharedTestOptions,
  assertSuccessfulCompletion,
  collectMessagesByType,
} from './test-helper.js';

const SHARED_TEST_OPTIONS = createSharedTestOptions();

describe('Single-Turn Query (E2E)', () => {
  let helper: SDKTestHelper;
  let testDir: string;

  beforeEach(async () => {
    helper = new SDKTestHelper();
    testDir = await helper.setup('single-turn');
  });

  afterEach(async () => {
    await helper.cleanup();
  });
  // 【補足】ツールを使わない単純な質問に、モデルが正しく答えて正常終了するかを確認するグループ。
  describe('Simple Text Queries', () => {
    // 【補足】「2 + 2 は？」に対し、応答テキストに "4" が含まれ、最後が result（success）で終わることを確認する。
    it('should answer basic arithmetic question', async () => {
      const q = query({
        prompt: 'What is 2 + 2? Just give me the number.',
        options: {
          ...SHARED_TEST_OPTIONS,
          cwd: testDir,
          debug: true,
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

        // Validate we got messages
        // メッセージを受け取ったことを確認する
        expect(messages.length).toBeGreaterThan(0);

        // Validate assistant response content
        // assistant の応答内容を確認する
        expect(assistantText.length).toBeGreaterThan(0);
        expect(assistantText).toMatch(/4/);

        // Validate message flow ends with success
        // メッセージの流れが success で終わることを確認する
        assertSuccessfulCompletion(messages);
      } finally {
        await q.close();
      }
    });

    // 【補足】「フランスの首都は？」に 'paris'（大文字小文字は無視）を含む応答を返すことを確認する。
    it('should answer simple factual question', async () => {
      const q = query({
        prompt: 'What is the capital of France? One word answer.',
        options: {
          ...SHARED_TEST_OPTIONS,
          cwd: testDir,
          debug: false,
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

        // Validate content
        // 内容を確認する
        expect(assistantText.length).toBeGreaterThan(0);
        expect(assistantText.toLowerCase()).toContain('paris');

        // Validate completion
        // 正常終了を確認する
        assertSuccessfulCompletion(messages);
      } finally {
        await q.close();
      }
    });

    // 【補足】挨拶と自己紹介を求め、挨拶語または自己紹介らしい語のどれかを含むことを確認する
    // （モデルの言い回しは揺れるので、候補のいずれかに一致すればよい）。
    it('should handle greeting and self-description', async () => {
      const q = query({
        prompt: 'Say hello and tell me your name in one sentence.',
        options: {
          ...SHARED_TEST_OPTIONS,
          cwd: testDir,
          debug: false,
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

        // Validate content contains either the requested greeting or self-description.
        // 内容に、求めた挨拶か自己紹介のどちらかが含まれることを確認する。
        expect(assistantText.length).toBeGreaterThan(0);
        expect(assistantText.toLowerCase()).toMatch(
          /hello|hi|greetings|qwen code|assistant/,
        );

        // Validate message types
        // メッセージの種類を確認する（assistant メッセージが 1 つ以上あること）
        const assistantMessages = collectMessagesByType(
          messages,
          isSDKAssistantMessage,
        );
        expect(assistantMessages.length).toBeGreaterThan(0);
      } finally {
        await q.close();
      }
    });
  });

  // 【補足】CLI 起動直後に届く system/init メッセージを検証するグループ。
  // init には session_id・cwd・利用可能なツール一覧・MCP サーバー一覧・モデル名・権限モードなど、
  // SDK 利用者がセッションの状態を知るための情報が入っている。
  describe('System Initialization', () => {
    // 【補足】init メッセージが届き、必須フィールドがすべて揃っていて、メッセージ列の先頭付近（3 番目以内）に
    // 現れることを確認する。`systemMessage!` の `!` は「null ではない」と TS に伝える非 null 表明。
    it('should receive system message with initialization info', async () => {
      const q = query({
        prompt: 'Hello',
        options: {
          ...SHARED_TEST_OPTIONS,
          cwd: testDir,
          debug: false,
        },
      });

      const messages: SDKMessage[] = [];
      let systemMessage: SDKSystemMessage | null = null;

      try {
        for await (const message of q) {
          messages.push(message);

          if (isSDKSystemMessage(message) && message.subtype === 'init') {
            systemMessage = message;
          }
        }

        // Validate system message exists and has required fields
        // system メッセージが存在し、必須フィールドを持つことを確認する
        expect(systemMessage).not.toBeNull();
        expect(systemMessage!.type).toBe('system');
        expect(systemMessage!.subtype).toBe('init');
        expect(systemMessage!.uuid).toBeDefined();
        expect(systemMessage!.session_id).toBeDefined();
        expect(systemMessage!.cwd).toBeDefined();
        expect(systemMessage!.tools).toBeDefined();
        expect(Array.isArray(systemMessage!.tools)).toBe(true);
        expect(systemMessage!.mcp_servers).toBeDefined();
        expect(Array.isArray(systemMessage!.mcp_servers)).toBe(true);
        expect(systemMessage!.model).toBeDefined();
        expect(systemMessage!.permission_mode).toBeDefined();
        expect(systemMessage!.qwen_code_version).toBeDefined();

        // Validate system message appears early in sequence
        // system メッセージがメッセージ列の早い位置に現れることを確認する
        const systemMessageIndex = messages.findIndex(
          (msg) => isSDKSystemMessage(msg) && msg.subtype === 'init',
        );
        expect(systemMessageIndex).toBeGreaterThanOrEqual(0);
        expect(systemMessageIndex).toBeLessThan(3);
      } finally {
        await q.close();
      }
    });

    // 【補足】q.getSessionId() で SDK 側のセッション ID が取れること、init メッセージの session_id と uuid が
    // 一致することを確認する。セッション ID は会話の再開（resume）や記録の識別に使われる重要な値。
    it('should maintain session ID consistency', async () => {
      const q = query({
        prompt: 'Hello',
        options: {
          ...SHARED_TEST_OPTIONS,
          cwd: testDir,
          debug: false,
        },
      });

      let systemMessage: SDKSystemMessage | null = null;
      const sessionId = q.getSessionId();

      try {
        for await (const message of q) {
          if (isSDKSystemMessage(message) && message.subtype === 'init') {
            systemMessage = message;
          }
        }

        // Validate session IDs are consistent
        // セッション ID に一貫性があることを確認する
        expect(sessionId).toBeDefined();
        expect(systemMessage).not.toBeNull();
        expect(systemMessage!.session_id).toBeDefined();
        expect(systemMessage!.uuid).toBeDefined();
        expect(systemMessage!.session_id).toBe(systemMessage!.uuid);
      } finally {
        await q.close();
      }
    });
  });

  // 【補足】メッセージの流れ（順序と終わり方）を検証するグループ。
  describe('Message Flow', () => {
    // 【補足】assistant メッセージを含み、最後のメッセージが必ず result であることを確認する。
    // SDK 利用者は「result が来たらターン終了」と判断するので、この順序は契約として重要。
    it('should follow expected message sequence', async () => {
      const q = query({
        prompt: 'Say hi',
        options: {
          ...SHARED_TEST_OPTIONS,
          cwd: testDir,
          debug: false,
        },
      });

      const messageTypes: string[] = [];

      try {
        for await (const message of q) {
          messageTypes.push(message.type);
        }

        // Validate message sequence
        // メッセージの並びを確認する
        expect(messageTypes.length).toBeGreaterThan(0);
        expect(messageTypes).toContain('assistant');
        expect(messageTypes[messageTypes.length - 1]).toBe('result');
      } finally {
        await q.close();
      }
    });

    // 【補足】close() を呼ばなくても、文字列プロンプトの場合は result 後に for await ループが自然に終わることを確認する。
    it('should complete iteration naturally', async () => {
      const q = query({
        prompt: 'Say goodbye',
        options: {
          ...SHARED_TEST_OPTIONS,
          cwd: testDir,
          debug: false,
        },
      });

      let completedNaturally = false;
      let messageCount = 0;

      try {
        for await (const message of q) {
          messageCount++;

          if (isSDKResultMessage(message)) {
            completedNaturally = true;
            expect(message.subtype).toBe('success');
          }
        }

        expect(messageCount).toBeGreaterThan(0);
        expect(completedNaturally).toBe(true);
      } finally {
        await q.close();
      }
    });
  });

  // 【補足】query() のオプションが CLI に正しく伝わるかを検証するグループ。
  describe('Configuration Options', () => {
    // 【補足】debug: true のとき、CLI の stderr 出力が options.stderr コールバックに渡されることを確認する。
    it('should respect debug option and capture stderr', async () => {
      const stderrMessages: string[] = [];

      const q = query({
        prompt: 'Hello',
        options: {
          ...SHARED_TEST_OPTIONS,
          cwd: testDir,
          debug: true,
          stderr: (msg: string) => {
            stderrMessages.push(msg);
          },
        },
      });

      try {
        for await (const _message of q) {
          // Consume all messages
          // すべてのメッセージを読み捨てる
        }

        // Debug mode should produce stderr output
        // デバッグモードでは stderr への出力があるはず
        expect(stderrMessages.length).toBeGreaterThan(0);
      } finally {
        await q.close();
      }
    });

    // 【補足】cwd にテストディレクトリを指定しても CLI が起動して応答を返すことを確認する。
    // 【注意: 実装との差異】テスト名は「cwd を尊重する」だが、実際に検証しているのは応答があることだけで、
    // CLI が本当にそのディレクトリで動いたか（init の cwd など）は確認していない。
    it('should respect cwd option', async () => {
      const q = query({
        prompt: 'What is 1 + 1?',
        options: {
          ...SHARED_TEST_OPTIONS,
          cwd: testDir,
          debug: false,
        },
      });

      let hasResponse = false;

      try {
        for await (const message of q) {
          if (isSDKAssistantMessage(message)) {
            hasResponse = true;
          }
        }

        expect(hasResponse).toBe(true);
      } finally {
        await q.close();
      }
    });

    // 【補足】includePartialMessages: true のとき、完成した assistant メッセージに加えて、ストリーミング途中の
    // 部分メッセージ（type 'stream_event'、isSDKPartialAssistantMessage で判定）も届くことを確認する。
    // UI で文字を逐次表示したい SDK 利用者向けの機能。
    it('should receive partial messages when includePartialMessages is enabled', async () => {
      const q = query({
        prompt: 'Count from 1 to 5',
        options: {
          ...SHARED_TEST_OPTIONS,
          cwd: testDir,
          includePartialMessages: true,
          debug: false,
        },
      });

      const messages: SDKMessage[] = [];
      let partialMessageCount = 0;
      let assistantMessageCount = 0;

      try {
        for await (const message of q) {
          messages.push(message);

          if (isSDKPartialAssistantMessage(message)) {
            partialMessageCount++;
          }

          if (isSDKAssistantMessage(message)) {
            assistantMessageCount++;
          }
        }

        expect(messages.length).toBeGreaterThan(0);
        expect(partialMessageCount).toBeGreaterThan(0);
        expect(assistantMessageCount).toBeGreaterThan(0);
      } finally {
        await q.close();
      }
    });
  });

  // 【補足】SDK が提供する型ガード関数（isSDK〜Message）でメッセージを正しく分類できるかを検証するグループ。
  describe('Message Type Recognition', () => {
    // 【補足】assistant / result / system の各種類が 1 つ以上あり、assistant の content が配列、
    // result の subtype が 'success' であることを確認する。
    it('should correctly identify all message types', async () => {
      const q = query({
        prompt: 'What is 5 + 5?',
        options: {
          ...SHARED_TEST_OPTIONS,
          cwd: testDir,
          debug: false,
        },
      });

      const messages: SDKMessage[] = [];

      try {
        for await (const message of q) {
          messages.push(message);
        }

        // Validate type guards work correctly
        // 型ガードが正しく動作することを確認する
        const assistantMessages = collectMessagesByType(
          messages,
          isSDKAssistantMessage,
        );
        const resultMessages = collectMessagesByType(
          messages,
          isSDKResultMessage,
        );
        const systemMessages = collectMessagesByType(
          messages,
          isSDKSystemMessage,
        );

        expect(assistantMessages.length).toBeGreaterThan(0);
        expect(resultMessages.length).toBeGreaterThan(0);
        expect(systemMessages.length).toBeGreaterThan(0);

        // Validate assistant message structure
        // assistant メッセージの構造を確認する
        const firstAssistant = assistantMessages[0];
        expect(firstAssistant.message.content).toBeDefined();
        expect(Array.isArray(firstAssistant.message.content)).toBe(true);

        // Validate result message structure
        // result メッセージの構造を確認する
        const resultMessage = resultMessages[0];
        expect(resultMessage.subtype).toBe('success');
      } finally {
        await q.close();
      }
    });

    // 【補足】最後の assistant メッセージから extractText() でテキストを取り出し、1・2・3 が含まれることを確認する。
    it('should extract text content from assistant messages', async () => {
      const q = query({
        prompt: 'Count from 1 to 3',
        options: {
          ...SHARED_TEST_OPTIONS,
          cwd: testDir,
          debug: false,
        },
      });

      let assistantMessage: SDKAssistantMessage | null = null;

      try {
        for await (const message of q) {
          if (isSDKAssistantMessage(message)) {
            assistantMessage = message;
          }
        }

        expect(assistantMessage).not.toBeNull();
        expect(assistantMessage!.message.content).toBeDefined();

        // Validate content contains expected numbers
        // 内容に期待する数字が含まれることを確認する
        const text = extractText(assistantMessage!.message.content);
        expect(text.length).toBeGreaterThan(0);
        expect(text).toMatch(/1/);
        expect(text).toMatch(/2/);
        expect(text).toMatch(/3/);
      } finally {
        await q.close();
      }
    });
  });

  // 【補足】異常系を検証するグループ。
  describe('Error Handling', () => {
    // 【補足】存在しない CLI パスを指定すると 'Invalid pathToQwenExecutable' を含むエラーになることを確認する。
    // query() 呼び出し時またはループ開始時のどちらで throw されても catch で検証できるよう、全体を try で囲んでいる。
    it('should throw if CLI not found', async () => {
      try {
        const q = query({
          prompt: 'Hello',
          options: {
            pathToQwenExecutable: '/nonexistent/path/to/cli',
            debug: false,
          },
        });

        for await (const _message of q) {
          // Should not reach here
          // ここには到達しないはず
        }

        expect(false).toBe(true); // Should have thrown （ここに来たら例外が出なかったので失敗させる）
      } catch (error) {
        expect(error).toBeDefined();
        expect(error instanceof Error).toBe(true);
        expect((error as Error).message).toContain(
          'Invalid pathToQwenExecutable',
        );
      }
    });
  });

  // 【補足】CLI 子プロセスの後片付け（close()）を検証するグループ。
  // close() が正しく動かないと、テスト終了後も CLI プロセスが残ってリソースリークになる。
  describe('Resource Management', () => {
    // 【補足】最初のメッセージを 1 つだけ受け取った途中の状態で close() しても、例外なく終了できることを確認する。
    it('should cleanup subprocess on close()', async () => {
      const q = query({
        prompt: 'Hello',
        options: {
          ...SHARED_TEST_OPTIONS,
          cwd: testDir,
          debug: false,
        },
      });

      // Start and immediately close
      // 開始してすぐに閉じる
      // 【補足】`q[Symbol.asyncIterator]()` で非同期イテレーターを直接取り出し、next() を 1 回だけ呼ぶ
      // （for await を使わずに「1 件だけ読む」ための書き方）。
      const iterator = q[Symbol.asyncIterator]();
      await iterator.next();

      // Should close without error
      // エラーなく閉じられるはず
      await q.close();
      expect(true).toBe(true); // Cleanup completed （後片付け完了）
    });

    // 【補足】close() を複数回呼んでも例外にならない（冪等である）ことを確認する。
    // finally とエラー処理の両方から close() が呼ばれるようなコードでも安全に使えるようにするため。
    it('should handle close() called multiple times', async () => {
      const q = query({
        prompt: 'Hello',
        options: {
          ...SHARED_TEST_OPTIONS,
          cwd: testDir,
          debug: false,
        },
      });

      // Start the query
      // クエリを開始する
      const iterator = q[Symbol.asyncIterator]();
      await iterator.next();

      // Close multiple times
      // 複数回閉じる
      await q.close();
      await q.close();
      await q.close();

      // Should not throw
      // 例外が出ないはず
      expect(true).toBe(true);
    });
  });
});
