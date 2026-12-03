/**
 * E2E tests based on multi-turn.ts example
 * Tests multi-turn conversation functionality with real CLI
 *
 * 日本語
 * multi-turn.ts のサンプルを元にした E2E テスト。
 * 実際の CLI を使って、複数ターンの会話機能を検証する。
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  query,
  isSDKUserMessage,
  isSDKAssistantMessage,
  isSDKSystemMessage,
  isSDKResultMessage,
  isSDKPartialAssistantMessage,
  isControlRequest,
  isControlResponse,
  isControlCancel,
  type SDKUserMessage,
  type SDKAssistantMessage,
  type TextBlock,
  type ContentBlock,
  type SDKMessage,
  type ControlMessage,
  type ToolUseBlock,
} from '@qwen-code/sdk';
import {
  SDKTestHelper,
  createSharedTestOptions,
  createResultWaiter,
} from './test-helper.js';

// 【補足】このファイルの役割: query() の prompt に文字列ではなく AsyncIterable（非同期ジェネレーター）を渡し、
// 1 つの CLI プロセス・1 つのセッションで複数回ユーザー発話を送る「マルチターン会話」を検証する。
// 典型パターン:
// 1. ジェネレーターが 1 通目を yield する（SDK がそれを CLI の stdin に書き込む）。
// 2. resultWaiter.waitForResult(n) で、n 番目のターンの result メッセージが届くまで待つ。
// 3. 読み取り側のループが result を受け取ったら notifyResult() を呼び、ジェネレーターを次へ進める。
// こうしないと、前のターンが終わる前に次の発話が送られ、検証が不安定になる。
// 実際のモデルを使うため、応答内容の検証は緩め（数字や単語が含まれるか程度）にしている。
const SHARED_TEST_OPTIONS = createSharedTestOptions();

/**
 * Determine the message type using protocol type guards
 *
 * 日本語
 * プロトコルの型ガード関数を使ってメッセージの種類を判定する。
 * 【補足】デバッグ表示用のラベル文字列を返す。is〜 関数は型ガードなので、各分岐の中では message が
 * その型に絞り込まれ、message.subtype などに安全にアクセスできる。
 */
function getMessageType(message: SDKMessage | ControlMessage): string {
  if (isSDKUserMessage(message)) {
    return '🧑 USER';
  } else if (isSDKAssistantMessage(message)) {
    return '🤖 ASSISTANT';
  } else if (isSDKSystemMessage(message)) {
    return `🖥️ SYSTEM(${message.subtype})`;
  } else if (isSDKResultMessage(message)) {
    return `✅ RESULT(${message.subtype})`;
  } else if (isSDKPartialAssistantMessage(message)) {
    return '⏳ STREAM_EVENT';
  } else if (isControlRequest(message)) {
    return `🎮 CONTROL_REQUEST(${message.request.subtype})`;
  } else if (isControlResponse(message)) {
    return `📭 CONTROL_RESPONSE(${message.response.subtype})`;
  } else if (isControlCancel(message)) {
    return '🛑 CONTROL_CANCEL';
  } else {
    return '❓ UNKNOWN';
  }
}

/**
 * Helper to extract text from ContentBlock array
 *
 * 日本語
 * ContentBlock 配列からテキストを取り出すヘルパー。
 * 【補足】思考（thinking）やツール呼び出しなどテキスト以外のブロックは無視して連結する。
 */
function extractText(content: ContentBlock[]): string {
  return content
    .filter((block): block is TextBlock => block.type === 'text')
    .map((block) => block.text)
    .join('');
}

describe('Multi-Turn Conversations (E2E)', () => {
  let helper: SDKTestHelper;
  let testDir: string;

  beforeEach(async () => {
    helper = new SDKTestHelper();
    testDir = await helper.setup('multi-turn');
  });

  afterEach(async () => {
    await helper.cleanup();
  });

  // 【補足】AsyncIterable を prompt に渡すマルチターン会話の基本動作と、ターン間で文脈が保持されるかを検証するグループ。
  describe('AsyncIterable Prompt Support', () => {
    it('should handle multi-turn conversation using AsyncIterable prompt', async () => {
      const resultWaiter = createResultWaiter(3);

      // Create multi-turn conversation generator
      // マルチターン会話のジェネレーターを作る。
      async function* createMultiTurnConversation(): AsyncIterable<SDKUserMessage> {
        // 【補足】全ターンで同じ session_id を使う。`as SDKUserMessage` は型アサーション（Java のキャストに近いが実行時チェックは無い）。
        const sessionId = crypto.randomUUID();

        yield {
          type: 'user',
          session_id: sessionId,
          message: {
            role: 'user',
            content: 'What is 1 + 1?',
          },
          parent_tool_use_id: null,
        } as SDKUserMessage;

        await resultWaiter.waitForResult(0);

        yield {
          type: 'user',
          session_id: sessionId,
          message: {
            role: 'user',
            content: 'What is 2 + 2?',
          },
          parent_tool_use_id: null,
        } as SDKUserMessage;

        await resultWaiter.waitForResult(1);

        yield {
          type: 'user',
          session_id: sessionId,
          message: {
            role: 'user',
            content: 'What is 3 + 3?',
          },
          parent_tool_use_id: null,
        } as SDKUserMessage;

        await resultWaiter.waitForResult(2);
      }

      // Create multi-turn query using AsyncIterable prompt
      // AsyncIterable のプロンプトでマルチターンのクエリを作る。
      const q = query({
        prompt: createMultiTurnConversation(),
        options: {
          ...SHARED_TEST_OPTIONS,
          cwd: testDir,
          debug: false,
        },
      });

      const messages: SDKMessage[] = [];
      const assistantMessages: SDKAssistantMessage[] = [];
      const assistantTexts: string[] = [];

      try {
        for await (const message of q) {
          messages.push(message);

          if (isSDKResultMessage(message)) {
            resultWaiter.notifyResult();
          }
          if (isSDKAssistantMessage(message)) {
            assistantMessages.push(message);
            const text = extractText(message.message.content);
            assistantTexts.push(text);
          }
        }

        expect(messages.length).toBeGreaterThan(0);
        expect(assistantMessages.length).toBeGreaterThanOrEqual(3);

        // Validate that we received text responses (may include thinking blocks)
        // テキスト応答を受け取ったことを確認する（思考ブロックを含む場合もある）。
        // 少なくとも一部のアシスタントメッセージは空でないテキストを持つはず。
        // At least some assistant messages should have non-empty text
        const nonEmptyTexts = assistantTexts.filter((t) => t.length > 0);
        expect(nonEmptyTexts.length).toBeGreaterThan(0);
      } finally {
        await q.close();
      }
    });

    // 【補足】1 ターン目の内容（ウサギ 3 匹とニンジン 4 本）を 2 ターン目で参照できるか＝会話の文脈がターンをまたいで保持されるかを確認する。
    it('should maintain session context across turns', async () => {
      const resultWaiter = createResultWaiter(2);

      async function* createContextualConversation(): AsyncIterable<SDKUserMessage> {
        const sessionId = crypto.randomUUID();

        yield {
          type: 'user',
          session_id: sessionId,
          message: {
            role: 'user',
            content:
              'Suppose we have 3 rabbits and 4 carrots. Identify: How many **animals** are there?',
          },
          parent_tool_use_id: null,
        } as SDKUserMessage;

        await resultWaiter.waitForResult(0);

        yield {
          type: 'user',
          session_id: sessionId,
          message: {
            role: 'user',
            content: 'How many animals are there? Only output the number',
          },
          parent_tool_use_id: null,
        } as SDKUserMessage;

        await resultWaiter.waitForResult(1);
      }

      const q = query({
        prompt: createContextualConversation(),
        options: {
          ...SHARED_TEST_OPTIONS,
          cwd: testDir,
          debug: false,
        },
      });

      const assistantMessages: SDKAssistantMessage[] = [];

      try {
        for await (const message of q) {
          if (isSDKResultMessage(message)) {
            resultWaiter.notifyResult();
          }
          if (isSDKAssistantMessage(message)) {
            assistantMessages.push(message);
          }
        }

        expect(assistantMessages.length).toBeGreaterThanOrEqual(2);

        // The second response should reference the color blue
        // 2 つ目の応答は青色（blue）に言及しているはず。
        // 【注意: 実装との差異】コメントは「青色」と言っているが、実際の検証は動物の数 '3' が含まれるかどうか。
        // 以前のプロンプト（色を尋ねるもの）から変更した際にコメントが更新されずに残ったものと思われる【推測】。
        const secondResponse = extractText(
          assistantMessages[1].message.content,
        );
        expect(secondResponse.toLowerCase()).toContain('3');
      } finally {
        await q.close();
      }
    });
  });

  // 【補足】ターンをまたいだツール利用（1 ターン目でファイル作成 → 2 ターン目でそのファイルを読む）を検証するグループ。
  // permissionMode: 'yolo' で、ツール実行の許可確認を省略している。
  describe('Tool Usage in Multi-Turn', () => {
    it('should handle tool usage across multiple turns', async () => {
      const resultWaiter = createResultWaiter(2);

      async function* createToolConversation(): AsyncIterable<SDKUserMessage> {
        const sessionId = crypto.randomUUID();

        yield {
          type: 'user',
          session_id: sessionId,
          message: {
            role: 'user',
            content: 'Create a file named test.txt with content "hello"',
          },
          parent_tool_use_id: null,
        } as SDKUserMessage;

        await resultWaiter.waitForResult(0);

        yield {
          type: 'user',
          session_id: sessionId,
          message: {
            role: 'user',
            content: 'Now read the test.txt file',
          },
          parent_tool_use_id: null,
        } as SDKUserMessage;

        await resultWaiter.waitForResult(1);
      }

      const q = query({
        prompt: createToolConversation(),
        options: {
          ...SHARED_TEST_OPTIONS,
          permissionMode: 'yolo',
          cwd: testDir,
          debug: false,
        },
      });

      const messages: SDKMessage[] = [];
      let toolUseCount = 0;
      const assistantMessages: SDKAssistantMessage[] = [];

      try {
        for await (const message of q) {
          messages.push(message);

          if (isSDKResultMessage(message)) {
            resultWaiter.notifyResult();
          }
          if (isSDKAssistantMessage(message)) {
            assistantMessages.push(message);
            const hasToolUseBlock = message.message.content.some(
              (block: ContentBlock): block is ToolUseBlock =>
                block.type === 'tool_use',
            );
            if (hasToolUseBlock) {
              toolUseCount++;
            }
          }
        }

        expect(messages.length).toBeGreaterThan(0);
        expect(toolUseCount).toBeGreaterThan(0);
        expect(assistantMessages.length).toBeGreaterThanOrEqual(2);

        // Validate second response mentions the file content
        // 2 つ目の応答がファイルの内容に触れていることを確認する。
        const secondResponse = extractText(
          assistantMessages[assistantMessages.length - 1].message.content,
        );
        expect(secondResponse.toLowerCase()).toMatch(/hello|test\.txt/);
      } finally {
        await q.close();
      }
    });
  });

  // 【補足】メッセージの流れ（順序）と、会話が正常に終わることを検証するグループ。
  describe('Message Flow and Sequencing', () => {
    it('should process messages in correct sequence', async () => {
      const resultWaiter = createResultWaiter(2);

      async function* createSequentialConversation(): AsyncIterable<SDKUserMessage> {
        const sessionId = crypto.randomUUID();

        yield {
          type: 'user',
          session_id: sessionId,
          message: {
            role: 'user',
            content: 'First question: What is 1 + 1?',
          },
          parent_tool_use_id: null,
        } as SDKUserMessage;

        await resultWaiter.waitForResult(0);

        yield {
          type: 'user',
          session_id: sessionId,
          message: {
            role: 'user',
            content: 'Second question: What is 2 + 2?',
          },
          parent_tool_use_id: null,
        } as SDKUserMessage;

        await resultWaiter.waitForResult(1);
      }

      const q = query({
        prompt: createSequentialConversation(),
        options: {
          ...SHARED_TEST_OPTIONS,
          cwd: testDir,
          debug: false,
        },
      });

      const messageSequence: string[] = [];
      const assistantResponses: string[] = [];

      try {
        for await (const message of q) {
          const messageType = getMessageType(message);
          messageSequence.push(messageType);

          if (isSDKResultMessage(message)) {
            resultWaiter.notifyResult();
          }
          if (isSDKAssistantMessage(message)) {
            const text = extractText(message.message.content);
            assistantResponses.push(text);
          }
        }

        expect(messageSequence.length).toBeGreaterThan(0);
        expect(assistantResponses.length).toBeGreaterThanOrEqual(2);

        // Should end with result
        // 最後は result で終わるはず。
        expect(messageSequence[messageSequence.length - 1]).toContain('RESULT');

        // Should have assistant responses
        // アシスタントの応答を含むはず。
        expect(messageSequence.some((type) => type.includes('ASSISTANT'))).toBe(
          true,
        );
      } finally {
        await q.close();
      }
    });

    it('should handle conversation completion correctly', async () => {
      const resultWaiter = createResultWaiter(2);

      async function* createSimpleConversation(): AsyncIterable<SDKUserMessage> {
        const sessionId = crypto.randomUUID();

        yield {
          type: 'user',
          session_id: sessionId,
          message: {
            role: 'user',
            content: 'Hello',
          },
          parent_tool_use_id: null,
        } as SDKUserMessage;

        await resultWaiter.waitForResult(0);

        yield {
          type: 'user',
          session_id: sessionId,
          message: {
            role: 'user',
            content: 'Goodbye',
          },
          parent_tool_use_id: null,
        } as SDKUserMessage;

        await resultWaiter.waitForResult(1);
      }

      const q = query({
        prompt: createSimpleConversation(),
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
            resultWaiter.notifyResult();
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

  // 【補足】空の会話や、ターン間に待ち時間がある会話など、境界的なケースを検証するグループ。
  describe('Error Handling in Multi-Turn', () => {
    // 【補足】1 通も yield しないジェネレーターを渡しても、SDK/CLI がクラッシュせず終了できることを確認する。
    it('should handle empty conversation gracefully', async () => {
      async function* createEmptyConversation(): AsyncIterable<SDKUserMessage> {
        // Generator that yields nothing
        // 何も yield しないジェネレーター。
        // 【補足】`if (false)` 内の yield は実行されないが、これがあることで関数が「ジェネレーター」として型付けされる。
        /* eslint-disable no-constant-condition */
        if (false) {
          yield {} as SDKUserMessage; // Unreachable, but satisfies TypeScript （到達しないが TypeScript の型検査を満たすため）
        }
      }

      const q = query({
        prompt: createEmptyConversation(),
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

        // Should handle empty conversation without crashing
        // 空の会話でもクラッシュせずに処理できるはず。
        expect(true).toBe(true);
      } finally {
        await q.close();
      }
    });

    it('should handle conversation with delays', async () => {
      const resultWaiter = createResultWaiter(2);

      async function* createDelayedConversation(): AsyncIterable<SDKUserMessage> {
        const sessionId = crypto.randomUUID();

        yield {
          type: 'user',
          session_id: sessionId,
          message: {
            role: 'user',
            content: 'First message',
          },
          parent_tool_use_id: null,
        } as SDKUserMessage;

        // Longer delay to test patience
        // 待ち時間を長めにして、待たされても正しく動くか確認する。
        // 【補足】実際には固定の遅延ではなく、1 ターン目の result を待つ（＝モデル応答の分だけ間が空く）。
        await resultWaiter.waitForResult(0);

        yield {
          type: 'user',
          session_id: sessionId,
          message: {
            role: 'user',
            content: 'Second message after delay',
          },
          parent_tool_use_id: null,
        } as SDKUserMessage;

        await resultWaiter.waitForResult(1);
      }

      const q = query({
        prompt: createDelayedConversation(),
        options: {
          ...SHARED_TEST_OPTIONS,
          cwd: testDir,
          debug: false,
        },
      });

      const assistantMessages: SDKAssistantMessage[] = [];

      try {
        for await (const message of q) {
          if (isSDKResultMessage(message)) {
            resultWaiter.notifyResult();
          }
          if (isSDKAssistantMessage(message)) {
            assistantMessages.push(message);
          }
        }

        expect(assistantMessages.length).toBeGreaterThanOrEqual(2);
      } finally {
        await q.close();
      }
    });
  });

  // 【補足】マルチターンでも includePartialMessages: true で部分メッセージ（ストリーミングイベント）が届くことを確認するグループ。
  describe('Partial Messages in Multi-Turn', () => {
    it('should receive partial messages when includePartialMessages is enabled', async () => {
      const resultWaiter = createResultWaiter(2);

      async function* createMultiTurnConversation(): AsyncIterable<SDKUserMessage> {
        const sessionId = crypto.randomUUID();

        yield {
          type: 'user',
          session_id: sessionId,
          message: {
            role: 'user',
            content: 'What is 1 + 1?',
          },
          parent_tool_use_id: null,
        } as SDKUserMessage;

        await resultWaiter.waitForResult(0);

        yield {
          type: 'user',
          session_id: sessionId,
          message: {
            role: 'user',
            content: 'What is 2 + 2?',
          },
          parent_tool_use_id: null,
        } as SDKUserMessage;

        await resultWaiter.waitForResult(1);
      }

      const q = query({
        prompt: createMultiTurnConversation(),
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

          if (isSDKResultMessage(message)) {
            resultWaiter.notifyResult();
          }
          if (isSDKPartialAssistantMessage(message)) {
            partialMessageCount++;
          }

          if (isSDKAssistantMessage(message)) {
            assistantMessageCount++;
          }
        }

        expect(messages.length).toBeGreaterThan(0);
        expect(partialMessageCount).toBeGreaterThan(0);
        expect(assistantMessageCount).toBeGreaterThanOrEqual(2);
      } finally {
        await q.close();
      }
    });
  });
});
