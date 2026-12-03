/**
 * E2E tests for message_start and message_stop event pairing
 * Ensures that message_start and message_stop events are always paired correctly
 *
 * 日本語
 * message_start と message_stop イベントの対応（ペアリング）に関する E2E テスト。
 * message_start と message_stop が常に正しく対になって出力されることを保証する。
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  query,
  isSDKPartialAssistantMessage,
  isSDKAssistantMessage,
  type SDKPartialAssistantMessage,
  type TextBlock,
} from '@qwen-code/sdk';
import { SDKTestHelper, createSharedTestOptions } from './test-helper.js';

// 【補足】このファイルの役割: includePartialMessages: true のとき SDK が流す「部分メッセージ」
// （SDKPartialAssistantMessage、Anthropic Messages API のストリーミングイベントと同じ形式）の
// 開始・終了イベントが必ず対になっているかを、実際のモデルを相手に検証する。
// イベントの入れ子関係は次のとおり:
//   message_start
//     content_block_start (index=0) → content_block_delta ... → content_block_stop
//     content_block_start (index=1) → ... → content_block_stop
//   message_stop
// UI やクライアントはこの対応を前提に「表示中のメッセージ／ブロック」を開いたり閉じたりするため、
// 対が崩れると表示が壊れたり、終わらないメッセージが残ったりする。
const SHARED_TEST_OPTIONS = createSharedTestOptions();

describe('Message Start/Stop Event Pairing (E2E)', () => {
  let helper: SDKTestHelper;
  let testDir: string;

  beforeEach(async () => {
    helper = new SDKTestHelper();
    testDir = await helper.setup('message-event-pairing');
  });

  afterEach(async () => {
    await helper.cleanup();
  });

  // 【補足】1 ターンだけの単純なケースで、開始・終了イベントの数・順序・session_id を確認するグループ。
  describe('Basic Message Event Pairing', () => {
    it('should emit paired message_start and message_stop for single turn', async () => {
      const messageStartEvents: SDKPartialAssistantMessage[] = [];
      const messageStopEvents: SDKPartialAssistantMessage[] = [];

      const q = query({
        prompt: 'Say hello',
        options: {
          ...SHARED_TEST_OPTIONS,
          includePartialMessages: true,
          cwd: testDir,
          debug: false,
        },
      });

      try {
        for await (const message of q) {
          if (isSDKPartialAssistantMessage(message)) {
            if (message.event.type === 'message_start') {
              messageStartEvents.push(message);
            } else if (message.event.type === 'message_stop') {
              messageStopEvents.push(message);
            }
          }
        }
      } finally {
        await q.close();
      }

      // Verify message_start and message_stop are paired
      // message_start と message_stop が対になっていることを確認する（件数が一致）。
      expect(messageStartEvents.length).toBeGreaterThan(0);
      expect(messageStopEvents.length).toBe(messageStartEvents.length);
    });

    it('should emit message_start before message_stop', async () => {
      const events: Array<{ type: string; timestamp: number }> = [];

      const q = query({
        prompt: 'Say hello world',
        options: {
          ...SHARED_TEST_OPTIONS,
          includePartialMessages: true,
          cwd: testDir,
          debug: false,
        },
      });

      try {
        for await (const message of q) {
          if (isSDKPartialAssistantMessage(message)) {
            if (
              message.event.type === 'message_start' ||
              message.event.type === 'message_stop'
            ) {
              events.push({
                type: message.event.type,
                timestamp: Date.now(),
              });
            }
          }
        }
      } finally {
        await q.close();
      }

      // Verify message_start comes before message_stop
      // message_start が message_stop より前に来ることを確認する。
      expect(events.length).toBeGreaterThanOrEqual(2);
      expect(events[0].type).toBe('message_start');
      expect(events[events.length - 1].type).toBe('message_stop');
    });

    it('should have matching session_id for paired events', async () => {
      const messageStartEvents: SDKPartialAssistantMessage[] = [];
      const messageStopEvents: SDKPartialAssistantMessage[] = [];

      const q = query({
        prompt: 'Say hello',
        options: {
          ...SHARED_TEST_OPTIONS,
          includePartialMessages: true,
          cwd: testDir,
          debug: false,
        },
      });

      try {
        for await (const message of q) {
          if (isSDKPartialAssistantMessage(message)) {
            if (message.event.type === 'message_start') {
              messageStartEvents.push(message);
            } else if (message.event.type === 'message_stop') {
              messageStopEvents.push(message);
            }
          }
        }
      } finally {
        await q.close();
      }

      // Verify session_id matches between paired events
      // 対になるイベント同士で session_id が一致することを確認する。
      expect(messageStartEvents.length).toBeGreaterThan(0);
      expect(messageStopEvents.length).toBe(messageStartEvents.length);
      expect(messageStartEvents[0].session_id).toBe(
        messageStopEvents[0].session_id,
      );
    });
  });

  // 【補足】複数ターンの会話で、ターンごとにイベントが対になることを確認するグループ。
  // prompt に即時実行の非同期ジェネレーター `(async function* () { ... })()` を渡して 2 回発話する。
  describe('Multi-turn Message Event Pairing', () => {
    it('should emit paired events for each turn in multi-turn conversation', async () => {
      const messageStartEvents: SDKPartialAssistantMessage[] = [];
      const messageStopEvents: SDKPartialAssistantMessage[] = [];
      const assistantMessages: string[] = [];

      const sessionId = crypto.randomUUID();

      const q = query({
        prompt: (async function* () {
          // First turn
          // 1 ターン目
          yield {
            type: 'user',
            session_id: sessionId,
            message: {
              role: 'user',
              content: 'Say "first"',
            },
            parent_tool_use_id: null,
          };

          // Wait a bit for processing
          // 処理のために少し待つ。
          await new Promise((resolve) => setTimeout(resolve, 500));

          // Second turn
          // 2 ターン目
          yield {
            type: 'user',
            session_id: sessionId,
            message: {
              role: 'user',
              content: 'Say "second"',
            },
            parent_tool_use_id: null,
          };
        })(),
        options: {
          ...SHARED_TEST_OPTIONS,
          includePartialMessages: true,
          cwd: testDir,
          debug: false,
        },
      });

      try {
        for await (const message of q) {
          if (isSDKPartialAssistantMessage(message)) {
            if (message.event.type === 'message_start') {
              messageStartEvents.push(message);
            } else if (message.event.type === 'message_stop') {
              messageStopEvents.push(message);
            }
          } else if (isSDKAssistantMessage(message)) {
            const text = message.message.content
              .filter((block): block is TextBlock => block.type === 'text')
              .map((block) => block.text)
              .join('');
            assistantMessages.push(text);
          }
        }
      } finally {
        await q.close();
      }

      // Verify we have paired events for each assistant message
      // アシスタントの各メッセージについてイベントが対になっていることを確認する。
      expect(messageStartEvents.length).toBeGreaterThanOrEqual(1);
      expect(messageStopEvents.length).toBe(messageStartEvents.length);
    });
  });

  // 【補足】ツール呼び出しを挟む場合のグループ。ツールを使うとモデル応答が複数回（ツール呼び出し → 結果を受けて回答）
  // 発生するので、そのたびに message_start / message_stop が対で出るかを確認する。
  describe('Message Event Pairing with Tool Calls', () => {
    it('should emit paired events when tool is used', async () => {
      await helper.createFile('test.txt', 'Hello World');

      const messageStartEvents: SDKPartialAssistantMessage[] = [];
      const messageStopEvents: SDKPartialAssistantMessage[] = [];

      const q = query({
        prompt: 'Read the content of test.txt',
        options: {
          ...SHARED_TEST_OPTIONS,
          includePartialMessages: true,
          cwd: testDir,
          coreTools: ['read_file'],
          permissionMode: 'default',
          debug: false,
        },
      });

      try {
        for await (const message of q) {
          if (isSDKPartialAssistantMessage(message)) {
            if (message.event.type === 'message_start') {
              messageStartEvents.push(message);
            } else if (message.event.type === 'message_stop') {
              messageStopEvents.push(message);
            }
          }
        }
      } finally {
        await q.close();
      }

      // Verify message_start and message_stop are paired even with tool usage
      // ツールを使った場合でも message_start と message_stop が対になっていることを確認する。
      expect(messageStartEvents.length).toBeGreaterThan(0);
      expect(messageStopEvents.length).toBe(messageStartEvents.length);
    });

    it('should maintain event pairing through multiple tool calls', async () => {
      await helper.createFile('file1.txt', 'Content 1');
      await helper.createFile('file2.txt', 'Content 2');

      const messageStartEvents: SDKPartialAssistantMessage[] = [];
      const messageStopEvents: SDKPartialAssistantMessage[] = [];

      const q = query({
        prompt: 'Read file1.txt and file2.txt and summarize their contents',
        options: {
          ...SHARED_TEST_OPTIONS,
          includePartialMessages: true,
          cwd: testDir,
          coreTools: ['read_file'],
          permissionMode: 'default',
          debug: false,
        },
      });

      try {
        for await (const message of q) {
          if (isSDKPartialAssistantMessage(message)) {
            if (message.event.type === 'message_start') {
              messageStartEvents.push(message);
            } else if (message.event.type === 'message_stop') {
              messageStopEvents.push(message);
            }
          }
        }
      } finally {
        await q.close();
      }

      // Verify events are paired
      // イベントが対になっていることを確認する。
      expect(messageStartEvents.length).toBeGreaterThan(0);
      expect(messageStopEvents.length).toBe(messageStartEvents.length);
    });
  });

  // 【補足】各イベントの中身（プロパティ構造）が仕様どおりかを検証するグループ。
  describe('Message Event Structure Validation', () => {
    it('should have correct message_start event structure', async () => {
      const messageStartEvents: SDKPartialAssistantMessage[] = [];

      const q = query({
        prompt: 'Say hello',
        options: {
          ...SHARED_TEST_OPTIONS,
          includePartialMessages: true,
          cwd: testDir,
          debug: false,
        },
      });

      try {
        for await (const message of q) {
          if (
            isSDKPartialAssistantMessage(message) &&
            message.event.type === 'message_start'
          ) {
            messageStartEvents.push(message);
          }
        }
      } finally {
        await q.close();
      }

      expect(messageStartEvents.length).toBeGreaterThan(0);
      const startEvent = messageStartEvents[0].event;
      expect(startEvent.type).toBe('message_start');
      // 【補足】if で type を判定すると、TypeScript がその中では event を message_start 型に絞り込む（narrowing）ため、
      // message プロパティに安全にアクセスできる。
      if (startEvent.type === 'message_start') {
        expect(startEvent.message).toBeDefined();
        expect(startEvent.message.id).toBeDefined();
        expect(startEvent.message.role).toBe('assistant');
        expect(startEvent.message.model).toBeDefined();
      }
    });

    it('should have correct message_stop event structure', async () => {
      const messageStopEvents: SDKPartialAssistantMessage[] = [];

      const q = query({
        prompt: 'Say hello',
        options: {
          ...SHARED_TEST_OPTIONS,
          includePartialMessages: true,
          cwd: testDir,
          debug: false,
        },
      });

      try {
        for await (const message of q) {
          if (
            isSDKPartialAssistantMessage(message) &&
            message.event.type === 'message_stop'
          ) {
            messageStopEvents.push(message);
          }
        }
      } finally {
        await q.close();
      }

      expect(messageStopEvents.length).toBeGreaterThan(0);
      const event = messageStopEvents[0].event;
      expect(event.type).toBe('message_stop');
    });

    it('should have message_start and message_stop paired by count', async () => {
      const startEvents: SDKPartialAssistantMessage[] = [];
      const stopEvents: SDKPartialAssistantMessage[] = [];

      const q = query({
        prompt: 'Say hello world',
        options: {
          ...SHARED_TEST_OPTIONS,
          includePartialMessages: true,
          cwd: testDir,
          debug: false,
        },
      });

      try {
        for await (const message of q) {
          if (isSDKPartialAssistantMessage(message)) {
            if (message.event.type === 'message_start') {
              startEvents.push(message);
            } else if (message.event.type === 'message_stop') {
              stopEvents.push(message);
            }
          }
        }
      } finally {
        await q.close();
      }

      // Verify message_start and message_stop appear in pairs (same count)
      // message_start と message_stop が対で現れること（同じ件数）を確認する。
      expect(startEvents.length).toBeGreaterThan(0);
      expect(stopEvents.length).toBe(startEvents.length);

      // Verify message_start carries the message id via its nested message.id field
      // message_start がネストした message.id フィールドでメッセージ ID を持つことを確認する。
      for (const e of startEvents) {
        const event = e.event as {
          type: 'message_start';
          message: { id: string };
        };
        expect(typeof event.message.id).toBe('string');
        expect(event.message.id.length).toBeGreaterThan(0);
      }
    });
  });

  // 【補足】エラーが起きうる状況でも、開始したメッセージは必ず終了イベントで閉じられることを確認するグループ。
  describe('Error Scenarios', () => {
    it('should still emit message_stop even when query errors', async () => {
      const messageStartEvents: SDKPartialAssistantMessage[] = [];
      const messageStopEvents: SDKPartialAssistantMessage[] = [];

      // Use an invalid tool to trigger an error scenario
      // 存在しないツールを使わせてエラーになる状況を作る。
      const q = query({
        prompt: 'Use a non-existent tool',
        options: {
          ...SHARED_TEST_OPTIONS,
          includePartialMessages: true,
          cwd: testDir,
          coreTools: [], // No tools available （使えるツールなし）
          debug: false,
        },
      });

      try {
        for await (const message of q) {
          if (isSDKPartialAssistantMessage(message)) {
            if (message.event.type === 'message_start') {
              messageStartEvents.push(message);
            } else if (message.event.type === 'message_stop') {
              messageStopEvents.push(message);
            }
          }
        }
      } catch {
        // Expected to potentially have errors
        // エラーになる可能性は想定している。
      } finally {
        await q.close();
      }

      // Even in error scenarios, if message_start was emitted, message_stop should also be emitted
      // エラー時でも、message_start が出たなら message_stop も出ているはず。
      if (messageStartEvents.length > 0) {
        expect(messageStopEvents.length).toBe(messageStartEvents.length);
      }
    });
  });

  // 【補足】メッセージ内の各コンテンツブロック（テキスト・思考・ツール呼び出しなど）の開始・終了イベントを検証するグループ。
  // content_block_* イベントは index でどのブロックかを示す。
  describe('Content Block Event Pairing', () => {
    it('should emit paired content_block_start and content_block_stop for each content block', async () => {
      const contentBlockStartEvents: SDKPartialAssistantMessage[] = [];
      const contentBlockStopEvents: SDKPartialAssistantMessage[] = [];

      const q = query({
        prompt: 'Say hello',
        options: {
          ...SHARED_TEST_OPTIONS,
          includePartialMessages: true,
          cwd: testDir,
          debug: false,
        },
      });

      try {
        for await (const message of q) {
          if (isSDKPartialAssistantMessage(message)) {
            if (message.event.type === 'content_block_start') {
              contentBlockStartEvents.push(message);
            } else if (message.event.type === 'content_block_stop') {
              contentBlockStopEvents.push(message);
            }
          }
        }
      } finally {
        await q.close();
      }

      // Verify content_block_start and content_block_stop are paired
      // content_block_start と content_block_stop が対になっていることを確認する。
      expect(contentBlockStartEvents.length).toBeGreaterThan(0);
      expect(contentBlockStopEvents.length).toBe(
        contentBlockStartEvents.length,
      );
    });

    it('should emit content_block_start before content_block_stop', async () => {
      const events: Array<{ type: string; index: number; timestamp: number }> =
        [];

      const q = query({
        prompt: 'Say hello world',
        options: {
          ...SHARED_TEST_OPTIONS,
          includePartialMessages: true,
          cwd: testDir,
          debug: false,
        },
      });

      try {
        for await (const message of q) {
          if (isSDKPartialAssistantMessage(message)) {
            if (
              message.event.type === 'content_block_start' ||
              message.event.type === 'content_block_stop'
            ) {
              events.push({
                type: message.event.type,
                index: message.event.index,
                timestamp: Date.now(),
              });
            }
          }
        }
      } finally {
        await q.close();
      }

      // Verify events exist
      // イベントが存在することを確認する。
      expect(events.length).toBeGreaterThanOrEqual(2);

      // Group events by index
      // index ごとにイベントをまとめる。
      const eventsByIndex = new Map<number, typeof events>();
      for (const event of events) {
        if (!eventsByIndex.has(event.index)) {
          eventsByIndex.set(event.index, []);
        }
        eventsByIndex.get(event.index)!.push(event);
      }

      // For each index, verify content_block_start comes before content_block_stop
      // 各 index について、content_block_start が content_block_stop より前に来ることを確認する。
      eventsByIndex.forEach((indexEvents) => {
        const startIndex = indexEvents.findIndex(
          (e) => e.type === 'content_block_start',
        );
        const stopIndex = indexEvents.findIndex(
          (e) => e.type === 'content_block_stop',
        );
        expect(startIndex).toBeGreaterThanOrEqual(0);
        expect(stopIndex).toBeGreaterThanOrEqual(0);
        expect(startIndex).toBeLessThan(stopIndex);
      });
    });

    it('should have correct content_block_start event structure', async () => {
      const contentBlockStartEvents: SDKPartialAssistantMessage[] = [];

      const q = query({
        prompt: 'Say hello',
        options: {
          ...SHARED_TEST_OPTIONS,
          includePartialMessages: true,
          cwd: testDir,
          debug: false,
        },
      });

      try {
        for await (const message of q) {
          if (
            isSDKPartialAssistantMessage(message) &&
            message.event.type === 'content_block_start'
          ) {
            contentBlockStartEvents.push(message);
          }
        }
      } finally {
        await q.close();
      }

      expect(contentBlockStartEvents.length).toBeGreaterThan(0);

      // Verify each content_block_start has correct structure
      // 各 content_block_start の構造が正しいことを確認する。
      for (const message of contentBlockStartEvents) {
        const event = message.event as {
          type: 'content_block_start';
          index: number;
          content_block: unknown;
        };
        expect(event.type).toBe('content_block_start');
        expect(event).toHaveProperty('index');
        expect(typeof event.index).toBe('number');
        expect(event.index).toBeGreaterThanOrEqual(0);
        expect(event).toHaveProperty('content_block');
        expect(event.content_block).toBeDefined();
      }
    });

    it('should have correct content_block_stop event structure', async () => {
      const contentBlockStopEvents: SDKPartialAssistantMessage[] = [];

      const q = query({
        prompt: 'Say hello',
        options: {
          ...SHARED_TEST_OPTIONS,
          includePartialMessages: true,
          cwd: testDir,
          debug: false,
        },
      });

      try {
        for await (const message of q) {
          if (
            isSDKPartialAssistantMessage(message) &&
            message.event.type === 'content_block_stop'
          ) {
            contentBlockStopEvents.push(message);
          }
        }
      } finally {
        await q.close();
      }

      expect(contentBlockStopEvents.length).toBeGreaterThan(0);

      // Verify each content_block_stop has correct structure
      // 各 content_block_stop の構造が正しいことを確認する。
      for (const message of contentBlockStopEvents) {
        const event = message.event as {
          type: 'content_block_stop';
          index: number;
        };
        expect(event.type).toBe('content_block_stop');
        expect(event).toHaveProperty('index');
        expect(typeof event.index).toBe('number');
        expect(event.index).toBeGreaterThanOrEqual(0);
      }
    });

    it('should have matching index for paired content_block_start and content_block_stop', async () => {
      const startEvents: SDKPartialAssistantMessage[] = [];
      const stopEvents: SDKPartialAssistantMessage[] = [];

      const q = query({
        prompt: 'Say hello world',
        options: {
          ...SHARED_TEST_OPTIONS,
          includePartialMessages: true,
          cwd: testDir,
          debug: false,
        },
      });

      try {
        for await (const message of q) {
          if (isSDKPartialAssistantMessage(message)) {
            if (message.event.type === 'content_block_start') {
              startEvents.push(message);
            } else if (message.event.type === 'content_block_stop') {
              stopEvents.push(message);
            }
          }
        }
      } finally {
        await q.close();
      }

      // Verify events exist and are paired
      // イベントが存在し、対になっていることを確認する。
      expect(startEvents.length).toBeGreaterThan(0);
      expect(stopEvents.length).toBe(startEvents.length);

      // Extract indices from start and stop events
      // 開始・終了イベントから index を取り出す。
      const startIndices = startEvents.map(
        (e) => (e.event as { index: number }).index,
      );
      const stopIndices = stopEvents.map(
        (e) => (e.event as { index: number }).index,
      );

      // Verify each start index has a matching stop index
      // 開始イベントの各 index に対応する終了イベントの index があることを確認する。
      expect(new Set(stopIndices)).toEqual(new Set(startIndices));

      // Verify each index appears the same number of times in both start and stop events
      // 各 index が開始・終了の両方で同じ回数ずつ現れることを確認する。
      // 【補足】同じ index が複数回使われうる（下のテストの注記参照）ため、集合の一致だけでなく回数も比べる。
      const startIndexCounts = new Map<number, number>();
      const stopIndexCounts = new Map<number, number>();

      for (const idx of startIndices) {
        startIndexCounts.set(idx, (startIndexCounts.get(idx) || 0) + 1);
      }
      for (const idx of stopIndices) {
        stopIndexCounts.set(idx, (stopIndexCounts.get(idx) || 0) + 1);
      }

      startIndexCounts.forEach((count, idx) => {
        expect(stopIndexCounts.get(idx)).toBe(count);
      });
    });

    // 【補足】ブロックの差分（content_block_delta）が、必ず対応する start と stop の間に収まっていることを確認する。
    it('should follow correct event flow: content_block_start -> content_block_delta -> content_block_stop', async () => {
      const events: Array<{
        type: string;
        index: number;
        position: number;
      }> = [];

      const q = query({
        prompt: 'Write a short story about a cat',
        options: {
          ...SHARED_TEST_OPTIONS,
          includePartialMessages: true,
          cwd: testDir,
          debug: false,
        },
      });

      let pos = 0;
      try {
        for await (const message of q) {
          if (isSDKPartialAssistantMessage(message)) {
            const eventType = message.event.type;
            if (
              eventType === 'content_block_start' ||
              eventType === 'content_block_delta' ||
              eventType === 'content_block_stop'
            ) {
              events.push({
                type: eventType,
                index: (message.event as { index: number }).index,
                position: pos++,
              });
            }
          }
        }
      } finally {
        await q.close();
      }

      expect(events.length).toBeGreaterThanOrEqual(2);

      // Pair content_block_start/stop sequentially (not by index, since
      // block-type transitions reset the blocks array and reuse index 0).
      // Each start is matched with the next stop that follows it.
      // content_block_start / stop は index ではなく出現順に対応づける（ブロック種別が切り替わると
      // blocks 配列がリセットされ index 0 が再利用されるため）。
      // 各 start は、その後に来る次の stop と対にする。
      const starts = events.filter((e) => e.type === 'content_block_start');
      const stops = events.filter((e) => e.type === 'content_block_stop');
      expect(starts.length).toBe(stops.length);

      for (let i = 0; i < starts.length; i++) {
        const start = starts[i];
        const stop = stops[i];

        // start must come before the paired stop
        // start は対になる stop より前に来なければならない。
        expect(start.position).toBeLessThan(stop.position);

        // All deltas between this pair must sit between start and stop
        // この対の間にある delta はすべて start と stop の間に位置しなければならない。
        const deltas = events.filter(
          (e) =>
            e.type === 'content_block_delta' &&
            e.position > start.position &&
            e.position < stop.position,
        );
        for (const delta of deltas) {
          expect(delta.position).toBeGreaterThan(start.position);
          expect(delta.position).toBeLessThan(stop.position);
        }
      }
    });

    // 【補足】ブロックの開始が、メッセージの開始より後・メッセージの終了より前に来ること（入れ子関係）を確認する。
    it('should have content_block_start after message_start and before message_stop', async () => {
      const events: Array<{
        type: string;
        timestamp: number;
      }> = [];

      const q = query({
        prompt: 'Say hello',
        options: {
          ...SHARED_TEST_OPTIONS,
          includePartialMessages: true,
          cwd: testDir,
          debug: false,
        },
      });

      try {
        for await (const message of q) {
          if (isSDKPartialAssistantMessage(message)) {
            const eventType = message.event.type;
            if (
              eventType === 'message_start' ||
              eventType === 'message_stop' ||
              eventType === 'content_block_start'
            ) {
              events.push({
                type: eventType,
                timestamp: Date.now(),
              });
            }
          }
        }
      } finally {
        await q.close();
      }

      // Verify message_start exists
      // message_start が存在することを確認する。
      const messageStartIndex = events.findIndex(
        (e) => e.type === 'message_start',
      );
      expect(messageStartIndex).toBeGreaterThanOrEqual(0);

      // Verify message_stop exists
      // message_stop が存在することを確認する。
      const messageStopIndex = events.findIndex(
        (e) => e.type === 'message_stop',
      );
      expect(messageStopIndex).toBeGreaterThanOrEqual(0);

      // Verify content_block_start exists
      // content_block_start が存在することを確認する。
      const firstContentBlockStartIndex = events.findIndex(
        (e) => e.type === 'content_block_start',
      );
      expect(firstContentBlockStartIndex).toBeGreaterThanOrEqual(0);

      // content_block_start should be after message_start
      // content_block_start は message_start より後であるべき。
      expect(firstContentBlockStartIndex).toBeGreaterThan(messageStartIndex);

      // content_block_start should be before message_stop
      // content_block_start は message_stop より前であるべき。
      expect(firstContentBlockStartIndex).toBeLessThan(messageStopIndex);
    });

    // 【補足】メッセージごとに「message_start → (1 つ以上の) content_block_stop → message_stop」の順を守っているかを、
    // 簡単な状態機械（messageOpen / sawContentBlockStop）で 1 件ずつ検査する。
    // parent_tool_use_id === null で、サブエージェントなどツール内部から来たイベントを除外し、トップレベルの会話だけを見る。
    // expect の第 2 引数は失敗時のメッセージで、イベント列全体（eventTrace）を表示してデバッグしやすくしている。
    it('should have content_block_stop after message_start and before message_stop', async () => {
      const events: Array<
        'message_start' | 'message_stop' | 'content_block_stop'
      > = [];

      const q = query({
        prompt: 'Say hello',
        options: {
          ...SHARED_TEST_OPTIONS,
          includePartialMessages: true,
          cwd: testDir,
          debug: false,
        },
      });

      try {
        for await (const message of q) {
          if (
            isSDKPartialAssistantMessage(message) &&
            message.parent_tool_use_id === null
          ) {
            const eventType = message.event.type;
            if (
              eventType === 'message_start' ||
              eventType === 'message_stop' ||
              eventType === 'content_block_stop'
            ) {
              events.push(eventType);
            }
          }
        }
      } finally {
        await q.close();
      }

      let messageOpen = false;
      let sawContentBlockStop = false;
      let messageCount = 0;
      const eventTrace = events.join(' -> ');

      for (const [index, event] of events.entries()) {
        if (event === 'message_start') {
          expect(
            messageOpen,
            `unexpected message_start at ${index}: ${eventTrace}`,
          ).toBe(false);
          messageOpen = true;
          sawContentBlockStop = false;
        } else if (event === 'content_block_stop') {
          expect(
            messageOpen,
            `content_block_stop without message_start at ${index}: ${eventTrace}`,
          ).toBe(true);
          sawContentBlockStop = true;
        } else {
          expect(
            messageOpen,
            `message_stop without message_start at ${index}: ${eventTrace}`,
          ).toBe(true);
          expect(
            sawContentBlockStop,
            `message_stop without content_block_stop at ${index}: ${eventTrace}`,
          ).toBe(true);
          messageOpen = false;
          messageCount += 1;
        }
      }

      expect(messageOpen, `unterminated message: ${eventTrace}`).toBe(false);
      expect(
        messageCount,
        `no complete message: ${eventTrace}`,
      ).toBeGreaterThan(0);
    });
  });
});
