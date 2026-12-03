/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: StreamJsonOutputAdapter（`--output-format stream-json` 用の逐次出力アダプター）の単体テスト。
// JsonOutputAdapter が最後にまとめて 1 つの JSON 配列を出すのに対し、こちらはメッセージ 1 件ごとに
// 「JSON 1 行 + 改行」（JSON Lines）を即座に stdout へ書く。SDK や IDE 連携はこの行を逐次読んで UI を更新する。
// コンストラクタ第 2 引数 includePartialMessages=true（`--include-partial-messages`）のときは、
// 完成した assistant メッセージに加えて、途中経過の stream_event（message_start / content_block_start /
// content_block_delta / message_stop など。Anthropic Messages API のストリーミング形式に準拠）も出す。
// 生成元: packages/cli/src/nonInteractiveCli.ts、packages/cli/src/nonInteractive/session.ts、
// packages/cli/src/dualOutput/DualOutputBridge.ts。
// 【補足】テストは process.stdout.write を spy し、mock.calls に記録された各行を JSON.parse して検証する。
// 多くのテストで「calls.find(...) の中で JSON.parse を try/catch し、目的の type の行を探す」パターンを使っている。
import { Buffer } from 'node:buffer';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type {
  Config,
  GoalSnapshotV2,
  ServerLlmStreamEvent,
} from '@qwen-code/qwen-code-core';
import { LlmEventType } from '@qwen-code/qwen-code-core';
import type { Part } from '@google/genai';
import { StreamJsonOutputAdapter } from './StreamJsonOutputAdapter.js';
import {
  HEADLESS_TOOL_RESULT_TEXT_JSON_BYTE_BUDGET,
  HEADLESS_TOOL_RESULT_TEXT_TRUNCATION_MARKER,
} from './headless-tool-result-text-projection.js';

// 【補足】アダプターが使う Config のメソッド（セッション ID とモデル名）だけを持つ最小モック。
function createMockConfig(): Config {
  return {
    getSessionId: vi.fn().mockReturnValue('test-session-id'),
    getModel: vi.fn().mockReturnValue('test-model'),
  } as unknown as Config;
}

// 【補足】ゴール（/goal 機能などで設定する長期目標）の状態スナップショット v2 のテスト用データ。
// GoalState イベントとして流し、goal_state という stream_event に変換されることを検証するのに使う。
const goalSnapshot: GoalSnapshotV2 = {
  v: 2,
  activity: 'running',
  goal: {
    goalId: 'goal-1',
    revision: 2,
    objective: 'finish the refactor',
    status: 'active',
    evidenceCursor: { recordId: 'record-1' },
    turnCount: 3,
    activeTimeMs: 12_000,
    tokensUsed: 0,
    createdAt: 1,
    updatedAt: 2,
    lastReason: 'keep going',
  },
};

describe('StreamJsonOutputAdapter', () => {
  let adapter: StreamJsonOutputAdapter;
  let mockConfig: Config;
  // 【補足】stdout の spy は各テストの前に作り、後で mockRestore() で元に戻す（他テストへの影響を防ぐ）。
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let stdoutWriteSpy: any;

  beforeEach(() => {
    mockConfig = createMockConfig();
    stdoutWriteSpy = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation(() => true);
  });

  afterEach(() => {
    stdoutWriteSpy.mockRestore();
  });

  // 【補足】includePartialMessages=true（部分メッセージあり）のときの出力を検証するグループ。
  describe('with partial messages enabled', () => {
    beforeEach(() => {
      adapter = new StreamJsonOutputAdapter(mockConfig, true);
    });

    describe('startAssistantMessage', () => {
      // 【補足】1 つ目のメッセージを確定した後に新しいメッセージを始めると、前の内容（'First'）が残らないことを確認する。
      it('should reset state for new message', () => {
        adapter.startAssistantMessage();
        adapter.processEvent({
          type: LlmEventType.Content,
          value: 'First',
        });
        adapter.finalizeAssistantMessage();

        adapter.startAssistantMessage();
        adapter.processEvent({
          type: LlmEventType.Content,
          value: 'Second',
        });

        const message = adapter.finalizeAssistantMessage();
        expect(message.message.content[0]).toMatchObject({
          type: 'text',
          text: 'Second',
        });
      });
    });

    // 【補足】LLM イベントを処理したとき、どの stream_event が出力されるかを検証する。
    describe('processEvent with stream events', () => {
      beforeEach(() => {
        adapter.startAssistantMessage();
      });

      // 【補足】テキスト断片（Content）が届くたびに content_block_delta（delta.type = text_delta）が出ることを確認する。
      // これにより SDK 側は回答を文字単位でリアルタイム表示できる。
      it('should emit stream events for text deltas', () => {
        adapter.processEvent({
          type: LlmEventType.Content,
          value: 'Hello',
        });

        const calls = stdoutWriteSpy.mock.calls;
        expect(calls.length).toBeGreaterThan(0);

        const deltaEventCall = calls.find((call: unknown[]) => {
          try {
            const parsed = JSON.parse(call[0] as string);
            return (
              parsed.type === 'stream_event' &&
              parsed.event.type === 'content_block_delta'
            );
          } catch {
            return false;
          }
        });

        expect(deltaEventCall).toBeDefined();
        const parsed = JSON.parse(deltaEventCall![0] as string);
        expect(parsed.event.type).toBe('content_block_delta');
        expect(parsed.event.delta).toMatchObject({
          type: 'text_delta',
          text: 'Hello',
        });
      });

      // 【補足】GoalState イベントは goal_state という stream_event 1 件だけに変換され、
      // session_id・parent_tool_use_id（null）とスナップショット本体がそのまま載ることを確認する。
      it('emits v2 goal_state as the only Goal stream event', () => {
        adapter.processEvent({
          type: LlmEventType.GoalState,
          value: goalSnapshot,
          cause: 'edit',
        });

        const goalEvents = stdoutWriteSpy.mock.calls
          .map((call: unknown[]) => JSON.parse(call[0] as string))
          .filter(
            (message: { type?: string; event?: { type?: string } }) =>
              message.type === 'stream_event' &&
              message.event?.type !== 'content_block_delta',
          );

        expect(
          goalEvents.map(
            (message: { event: { type: string } }) => message.event.type,
          ),
        ).toEqual(['goal_state']);
        expect(goalEvents[0]).toMatchObject({
          session_id: 'test-session-id',
          parent_tool_use_id: null,
          event: {
            type: 'goal_state',
            goal_state: goalSnapshot,
          },
        });
      });

      // 【補足】内容が同じスナップショットが複数経路から届いても（structuredClone で別オブジェクトにしても）、
      // 出力は 1 回だけであることを確認する。アダプターは直前に出した内容の JSON 文字列を覚えて重複を捨てている。
      it('does not emit duplicate v2 goal snapshots from overlapping sources', () => {
        adapter.processEvent({
          type: LlmEventType.GoalState,
          value: goalSnapshot,
        });
        adapter.processEvent({
          type: LlmEventType.GoalState,
          value: structuredClone(goalSnapshot),
        });

        const goalEvents = stdoutWriteSpy.mock.calls
          .map((call: unknown[]) => JSON.parse(call[0] as string))
          .filter(
            (message: { event?: { type?: string } }) =>
              message.event?.type === 'goal_state',
          );
        expect(goalEvents).toHaveLength(1);
      });

      // 【補足】最初のコンテンツが届いた時点で message_start が出る（何も届かなければメッセージを開始しない）。
      it('should emit message_start event on first content', () => {
        adapter.processEvent({
          type: LlmEventType.Content,
          value: 'First',
        });

        const calls = stdoutWriteSpy.mock.calls;
        const messageStartCall = calls.find((call: unknown[]) => {
          try {
            const parsed = JSON.parse(call[0] as string);
            return (
              parsed.type === 'stream_event' &&
              parsed.event.type === 'message_start'
            );
          } catch {
            return false;
          }
        });

        expect(messageStartCall).toBeDefined();
      });

      // 【補足】新しいブロックを開くときに content_block_start が出ることを確認する。
      it('should emit content_block_start for new blocks', () => {
        adapter.processEvent({
          type: LlmEventType.Content,
          value: 'Text',
        });

        const calls = stdoutWriteSpy.mock.calls;
        const blockStartCall = calls.find((call: unknown[]) => {
          try {
            const parsed = JSON.parse(call[0] as string);
            return (
              parsed.type === 'stream_event' &&
              parsed.event.type === 'content_block_start'
            );
          } catch {
            return false;
          }
        });

        expect(blockStartCall).toBeDefined();
      });

      // 【補足】Thought イベントは thinking_delta として出ることを確認する（text_delta と区別される）。
      it('should emit thinking delta events', () => {
        adapter.processEvent({
          type: LlmEventType.Thought,
          value: {
            subject: 'Planning',
            description: 'Thinking',
          },
        });

        const calls = stdoutWriteSpy.mock.calls;
        const deltaCall = calls.find((call: unknown[]) => {
          try {
            const parsed = JSON.parse(call[0] as string);
            return (
              parsed.type === 'stream_event' &&
              parsed.event.type === 'content_block_delta' &&
              parsed.event.delta.type === 'thinking_delta'
            );
          } catch {
            return false;
          }
        });

        expect(deltaCall).toBeDefined();
      });

      // 【補足】finalize 時に message_stop が出て、SDK 側がメッセージ終了を判別できることを確認する。
      it('should emit message_stop on finalization', () => {
        adapter.processEvent({
          type: LlmEventType.Content,
          value: 'Text',
        });
        adapter.finalizeAssistantMessage();

        const calls = stdoutWriteSpy.mock.calls;
        const messageStopCall = calls.find((call: unknown[]) => {
          try {
            const parsed = JSON.parse(call[0] as string);
            return (
              parsed.type === 'stream_event' &&
              parsed.event.type === 'message_stop'
            );
          } catch {
            return false;
          }
        });

        expect(messageStopCall).toBeDefined();
      });
    });
  });

  // 【補足】includePartialMessages=false（既定）のときのグループ。途中経過は出さず、完成メッセージだけを出す。
  describe('with partial messages disabled', () => {
    beforeEach(() => {
      adapter = new StreamJsonOutputAdapter(mockConfig, false);
    });

    // 【補足】テキストを処理しても stream_event が 1 行も出ないことを確認する。
    it('should not emit stream events', () => {
      adapter.startAssistantMessage();
      adapter.processEvent({
        type: LlmEventType.Content,
        value: 'Text',
      });

      const calls = stdoutWriteSpy.mock.calls;
      const streamEventCall = calls.find((call: unknown[]) => {
        try {
          const parsed = JSON.parse(call[0] as string);
          return parsed.type === 'stream_event';
        } catch {
          return false;
        }
      });

      expect(streamEventCall).toBeUndefined();
    });

    // 【補足】ただし goal_state だけは例外で、部分メッセージ設定に関係なく出力される（ゴール状態は UI に必須の情報のため）。
    it('still emits v2 goal_state without the partial-message gate', () => {
      adapter.processEvent({
        type: LlmEventType.GoalState,
        value: goalSnapshot,
        cause: 'edit',
      });

      const events = stdoutWriteSpy.mock.calls
        .map((call: unknown[]) => JSON.parse(call[0] as string))
        .filter(
          (message: { type?: string }) => message.type === 'stream_event',
        );
      expect(events).toHaveLength(1);
      expect(events[0].event).toEqual({
        type: 'goal_state',
        goal_state: goalSnapshot,
      });
    });

    // 【補足】部分メッセージなしでも、確定した assistant メッセージは必ず出力されることを確認する。
    it('should still emit final assistant message', () => {
      adapter.startAssistantMessage();
      adapter.processEvent({
        type: LlmEventType.Content,
        value: 'Text',
      });
      adapter.finalizeAssistantMessage();

      const calls = stdoutWriteSpy.mock.calls;
      const assistantCall = calls.find((call: unknown[]) => {
        try {
          const parsed = JSON.parse(call[0] as string);
          return parsed.type === 'assistant';
        } catch {
          return false;
        }
      });

      expect(assistantCall).toBeDefined();
    });
  });

  // 【補足】LLM イベント → コンテンツブロック変換そのものを検証するグループ（JsonOutputAdapter.test.ts と同等の内容）。
  // 出力行ではなく finalizeAssistantMessage() の戻り値を見ている。
  describe('processEvent', () => {
    beforeEach(() => {
      adapter = new StreamJsonOutputAdapter(mockConfig, false);
      adapter.startAssistantMessage();
    });

    // 【補足】連続するテキスト断片が 1 つの text ブロックに連結されることを確認する。
    it('should append text content from Content events', () => {
      adapter.processEvent({
        type: LlmEventType.Content,
        value: 'Hello',
      });
      adapter.processEvent({
        type: LlmEventType.Content,
        value: ' World',
      });

      const message = adapter.finalizeAssistantMessage();
      expect(message.message.content).toHaveLength(1);
      expect(message.message.content[0]).toMatchObject({
        type: 'text',
        text: 'Hello World',
      });
    });

    // 【補足】Citation（引用元情報）の文字列もテキストとして追記される。
    it('should append citation content from Citation events', () => {
      adapter.processEvent({
        type: LlmEventType.Citation,
        value: 'Citation text',
      });

      const message = adapter.finalizeAssistantMessage();
      expect(message.message.content[0]).toMatchObject({
        type: 'text',
        text: expect.stringContaining('Citation text'),
      });
    });

    // 【補足】文字列でない Citation 値は無視される（不正イベントへの防御）。
    it('should ignore non-string citation values', () => {
      adapter.processEvent({
        type: LlmEventType.Citation,
        value: 123,
      } as unknown as ServerLlmStreamEvent);

      const message = adapter.finalizeAssistantMessage();
      expect(message.message.content).toHaveLength(0);
    });

    // 【補足】Thought は thinking ブロックになり、本文は「subject: description」、signature は subject。
    it('should append thinking from Thought events', () => {
      adapter.processEvent({
        type: LlmEventType.Thought,
        value: {
          subject: 'Planning',
          description: 'Thinking about the task',
        },
      });

      const message = adapter.finalizeAssistantMessage();
      expect(message.message.content).toHaveLength(1);
      expect(message.message.content[0]).toMatchObject({
        type: 'thinking',
        thinking: 'Planning: Thinking about the task',
        signature: 'Planning',
      });
    });

    // 【補足】description が空でも subject があれば thinking ブロックが作られる。
    it('should handle thinking with only subject', () => {
      adapter.processEvent({
        type: LlmEventType.Thought,
        value: {
          subject: 'Planning',
          description: '',
        },
      });

      const message = adapter.finalizeAssistantMessage();
      expect(message.message.content[0]).toMatchObject({
        type: 'thinking',
        signature: 'Planning',
      });
    });

    // 【補足】issue #1356 の回帰テスト: 思考テキスト内の空白が消えない（"user just" が "userjust" にならない）ことを確認する。
    // 以前、断片をトリムして連結していたため単語がくっつく不具合があった【推測】。
    it('should preserve whitespace in thinking content (issue #1356)', () => {
      adapter.processEvent({
        type: LlmEventType.Thought,
        value: {
          subject: '',
          description: 'The user just said "Hello"',
        },
      });

      const message = adapter.finalizeAssistantMessage();
      expect(message.message.content).toHaveLength(1);
      const block = message.message.content[0] as {
        type: string;
        thinking: string;
      };
      expect(block.type).toBe('thinking');
      expect(block.thinking).toBe('The user just said "Hello"');
      // Verify spaces are preserved
      // （空白が保持されていることを確認する）
      expect(block.thinking).toContain('user just');
      expect(block.thinking).not.toContain('userjust');
    });

    // 【補足】同じ issue の複数断片版: 断片の先頭/末尾の空白（' said' など）がそのまま残って連結されることを確認する。
    it('should preserve whitespace when streaming multiple thinking fragments (issue #1356)', () => {
      // Simulate streaming thinking content in multiple events
      // （思考内容が複数のイベントに分かれてストリーミングされる状況を再現する）
      adapter.processEvent({
        type: LlmEventType.Thought,
        value: {
          subject: '',
          description: 'The user just',
        },
      });
      adapter.processEvent({
        type: LlmEventType.Thought,
        value: {
          subject: '',
          description: ' said "Hello"',
        },
      });
      adapter.processEvent({
        type: LlmEventType.Thought,
        value: {
          subject: '',
          description: '. This is a simple greeting',
        },
      });

      const message = adapter.finalizeAssistantMessage();
      expect(message.message.content).toHaveLength(1);
      const block = message.message.content[0] as {
        type: string;
        thinking: string;
      };
      expect(block.thinking).toBe(
        'The user just said "Hello". This is a simple greeting',
      );
      // Verify specific spaces are preserved
      // （特定の空白が保持されていることを確認する）
      expect(block.thinking).toContain('user just ');
      expect(block.thinking).toContain(' said');
      expect(block.thinking).not.toContain('userjust');
      expect(block.thinking).not.toContain('justsaid');
    });

    // 【補足】ToolCallRequest は tool_use ブロック（id / name / input）に変換される。
    it('should append tool use from ToolCallRequest events', () => {
      adapter.processEvent({
        type: LlmEventType.ToolCallRequest,
        value: {
          callId: 'tool-call-1',
          name: 'test_tool',
          args: { param1: 'value1' },
          isClientInitiated: false,
          prompt_id: 'prompt-1',
        },
      });

      const message = adapter.finalizeAssistantMessage();
      expect(message.message.content).toHaveLength(1);
      expect(message.message.content[0]).toMatchObject({
        type: 'tool_use',
        id: 'tool-call-1',
        name: 'test_tool',
        input: { param1: 'value1' },
      });
    });

    // 【補足】以下 4 テストは stop_reason の決まり方: tool_use だけなら 'tool_use'、text / thinking を含むなら null。
    // SDK はこれを見て「ツール実行待ちで止まった」かどうかを判断する。
    it('should set stop_reason to tool_use when message contains only tool_use blocks', () => {
      adapter.processEvent({
        type: LlmEventType.ToolCallRequest,
        value: {
          callId: 'tool-call-1',
          name: 'test_tool',
          args: { param1: 'value1' },
          isClientInitiated: false,
          prompt_id: 'prompt-1',
        },
      });

      const message = adapter.finalizeAssistantMessage();
      expect(message.message.stop_reason).toBe('tool_use');
    });

    it('should set stop_reason to null when message contains text blocks', () => {
      adapter.processEvent({
        type: LlmEventType.Content,
        value: 'Some text',
      });

      const message = adapter.finalizeAssistantMessage();
      expect(message.message.stop_reason).toBeNull();
    });

    it('should set stop_reason to null when message contains thinking blocks', () => {
      adapter.processEvent({
        type: LlmEventType.Thought,
        value: {
          subject: 'Planning',
          description: 'Thinking about the task',
        },
      });

      const message = adapter.finalizeAssistantMessage();
      expect(message.message.stop_reason).toBeNull();
    });

    it('should set stop_reason to tool_use when message contains multiple tool_use blocks', () => {
      adapter.processEvent({
        type: LlmEventType.ToolCallRequest,
        value: {
          callId: 'tool-call-1',
          name: 'test_tool_1',
          args: { param1: 'value1' },
          isClientInitiated: false,
          prompt_id: 'prompt-1',
        },
      });
      adapter.processEvent({
        type: LlmEventType.ToolCallRequest,
        value: {
          callId: 'tool-call-2',
          name: 'test_tool_2',
          args: { param2: 'value2' },
          isClientInitiated: false,
          prompt_id: 'prompt-1',
        },
      });

      const message = adapter.finalizeAssistantMessage();
      expect(message.message.content).toHaveLength(2);
      expect(
        message.message.content.every((block) => block.type === 'tool_use'),
      ).toBe(true);
      expect(message.message.stop_reason).toBe('tool_use');
    });

    // 【補足】Finished の usageMetadata（Gemini 形式）が SDK 形式の usage（input_tokens など）に変換される。
    it('should update usage from Finished event', () => {
      const usageMetadata = {
        promptTokenCount: 100,
        candidatesTokenCount: 50,
        cachedContentTokenCount: 10,
        totalTokenCount: 160,
      };
      adapter.processEvent({
        type: LlmEventType.Finished,
        value: {
          reason: undefined,
          usageMetadata,
        },
      });

      const message = adapter.finalizeAssistantMessage();
      expect(message.message.usage).toMatchObject({
        input_tokens: 100,
        output_tokens: 50,
        cache_read_input_tokens: 10,
        total_tokens: 160,
      });
    });

    // 【補足】確定後に届いたイベントは無視され、確定済みの内容が変わらないことを確認する。
    it('should ignore events after finalization', () => {
      adapter.finalizeAssistantMessage();
      const originalContent =
        adapter.finalizeAssistantMessage().message.content;

      adapter.processEvent({
        type: LlmEventType.Content,
        value: 'Should be ignored',
      });

      const message = adapter.finalizeAssistantMessage();
      expect(message.message.content).toEqual(originalContent);
    });
  });

  // 【補足】assistant メッセージの確定と、その stdout への即時出力を検証するグループ。
  describe('finalizeAssistantMessage', () => {
    beforeEach(() => {
      adapter = new StreamJsonOutputAdapter(mockConfig, false);
      adapter.startAssistantMessage();
    });

    // 【補足】確定メッセージの各フィールド（type / uuid / session_id / role / model / content）を確認する。
    it('should build and emit a complete assistant message', () => {
      adapter.processEvent({
        type: LlmEventType.Content,
        value: 'Test response',
      });

      const message = adapter.finalizeAssistantMessage();

      expect(message.type).toBe('assistant');
      expect(message.uuid).toBeTruthy();
      expect(message.session_id).toBe('test-session-id');
      expect(message.parent_tool_use_id).toBeNull();
      expect(message.message.role).toBe('assistant');
      expect(message.message.model).toBe('test-model');
      expect(message.message.content).toHaveLength(1);
    });

    // 【補足】ストリームモードでは finalize した瞬間に assistant メッセージが 1 行出力されることを確認する
    // （JsonOutputAdapter のように最後まで溜めない）。
    it('should emit message to stdout immediately', () => {
      adapter.processEvent({
        type: LlmEventType.Content,
        value: 'Test',
      });

      stdoutWriteSpy.mockClear();
      adapter.finalizeAssistantMessage();

      expect(stdoutWriteSpy).toHaveBeenCalled();
      const output = stdoutWriteSpy.mock.calls[0][0] as string;
      const parsed = JSON.parse(output);
      expect(parsed.type).toBe('assistant');
    });

    // 【補足】確定したメッセージが lastAssistantMessage に保存されることを確認する。result メッセージの result 文字列はここから取り出される。
    it('should store message in lastAssistantMessage', () => {
      adapter.processEvent({
        type: LlmEventType.Content,
        value: 'Test',
      });

      const message = adapter.finalizeAssistantMessage();
      // Access protected property for testing
      // （テストのために protected プロパティへアクセスしている）
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      expect((adapter as any).lastAssistantMessage).toEqual(message);
    });

    // 【補足】finalize を 2 回呼んでも同じ内容が返る（冪等）。
    it('should return same message on subsequent calls', () => {
      adapter.processEvent({
        type: LlmEventType.Content,
        value: 'Test',
      });

      const message1 = adapter.finalizeAssistantMessage();
      const message2 = adapter.finalizeAssistantMessage();

      expect(message1).toEqual(message2);
    });

    // 【補足】text → thinking の順に届いた場合、text の assistant メッセージが先に出力され、
    // 続いて thinking のメッセージが出る（計 2 行、各行のブロック種別は 1 種類）ことを確認する。
    // filter の `(payload): payload is {...} => ...` は型ガード（true を返した要素をその型として扱える）。
    it('should split different block types into separate assistant messages', () => {
      stdoutWriteSpy.mockClear();
      adapter.processEvent({
        type: LlmEventType.Content,
        value: 'Text',
      });
      adapter.processEvent({
        type: LlmEventType.Thought,
        value: { subject: 'Thinking', description: 'Thought' },
      });

      const message = adapter.finalizeAssistantMessage();
      expect(message.message.content).toHaveLength(1);
      expect(message.message.content[0].type).toBe('thinking');

      const assistantMessages = stdoutWriteSpy.mock.calls
        .map((call: unknown[]) => JSON.parse(call[0] as string))
        .filter(
          (
            payload: unknown,
          ): payload is {
            type: string;
            message: { content: Array<{ type: string }> };
          } => {
            if (
              typeof payload !== 'object' ||
              payload === null ||
              !('type' in payload) ||
              (payload as { type?: string }).type !== 'assistant' ||
              !('message' in payload)
            ) {
              return false;
            }
            const message = (payload as { message?: unknown }).message;
            if (
              typeof message !== 'object' ||
              message === null ||
              !('content' in message)
            ) {
              return false;
            }
            const content = (message as { content?: unknown }).content;
            return (
              Array.isArray(content) &&
              content.length > 0 &&
              content.every(
                (block: unknown) =>
                  typeof block === 'object' &&
                  block !== null &&
                  'type' in block,
              )
            );
          },
        );

      expect(assistantMessages).toHaveLength(2);
      const observedTypes = assistantMessages.map(
        (payload: {
          type: string;
          message: { content: Array<{ type: string }> };
        }) => payload.message.content[0]?.type ?? '',
      );
      expect(observedTypes).toEqual(['text', 'thinking']);
      for (const payload of assistantMessages) {
        const uniqueTypes = new Set(
          payload.message.content.map((block: { type: string }) => block.type),
        );
        expect(uniqueTypes.size).toBeLessThanOrEqual(1);
      }
    });

    // 【補足】開始していないメッセージを確定しようとすると 'Message not started' で例外になる。
    it('should throw if message not started', () => {
      adapter = new StreamJsonOutputAdapter(mockConfig, false);
      expect(() => adapter.finalizeAssistantMessage()).toThrow(
        'Message not started',
      );
    });

    // 【補足】開始しただけで何も届かなかった場合、空の assistant メッセージを出力しないことを確認する（受け手のノイズ防止）。
    it('should not emit empty assistant message when started but no content processed', () => {
      stdoutWriteSpy.mockClear();
      adapter.finalizeAssistantMessage();

      const assistantCalls = stdoutWriteSpy.mock.calls.filter(
        (call: unknown[]) => {
          try {
            const parsed = JSON.parse(call[0] as string);
            return parsed.type === 'assistant';
          } catch {
            return false;
          }
        },
      );

      expect(assistantCalls).toHaveLength(0);
    });
  });

  // 【補足】実行の最後に出す result メッセージを検証するグループ。各テストの前に 'Response text' の assistant メッセージを確定しておく。
  describe('emitResult', () => {
    beforeEach(() => {
      adapter = new StreamJsonOutputAdapter(mockConfig, false);
      adapter.startAssistantMessage();
      adapter.processEvent({
        type: LlmEventType.Content,
        value: 'Response text',
      });
      adapter.finalizeAssistantMessage();
    });

    // 【補足】result メッセージが 1 行で即時出力され、is_error / subtype / result / duration_ms / num_turns が正しいことを確認する。
    it('should emit success result immediately', () => {
      stdoutWriteSpy.mockClear();
      adapter.emitResult({
        isError: false,
        durationMs: 1000,
        apiDurationMs: 800,
        numTurns: 1,
      });

      expect(stdoutWriteSpy).toHaveBeenCalled();
      const output = stdoutWriteSpy.mock.calls[0][0] as string;
      const parsed = JSON.parse(output);

      expect(parsed.type).toBe('result');
      expect(parsed.is_error).toBe(false);
      expect(parsed.subtype).toBe('success');
      expect(parsed.result).toBe('Response text');
      expect(parsed.duration_ms).toBe(1000);
      expect(parsed.num_turns).toBe(1);
    });

    // 【補足】エラー時は subtype='error_during_execution'、error.message にメッセージが入る。
    it('should emit error result', () => {
      stdoutWriteSpy.mockClear();
      adapter.emitResult({
        isError: true,
        errorMessage: 'Test error',
        durationMs: 500,
        apiDurationMs: 300,
        numTurns: 1,
      });

      const output = stdoutWriteSpy.mock.calls[0][0] as string;
      const parsed = JSON.parse(output);

      expect(parsed.is_error).toBe(true);
      expect(parsed.subtype).toBe('error_during_execution');
      expect(parsed.error?.message).toBe('Test error');
    });

    // 【補足】summary を渡すと assistant のテキストより優先される。
    it('should use provided summary over extracted text', () => {
      stdoutWriteSpy.mockClear();
      adapter.emitResult({
        isError: false,
        summary: 'Custom summary',
        durationMs: 1000,
        apiDurationMs: 800,
        numTurns: 1,
      });

      const output = stdoutWriteSpy.mock.calls[0][0] as string;
      const parsed = JSON.parse(output);

      expect(parsed.result).toBe('Custom summary');
    });

    // 【補足】渡した usage がそのまま result に載る。
    it('should include usage information', () => {
      const usage = {
        input_tokens: 100,
        output_tokens: 50,
        total_tokens: 150,
      };

      stdoutWriteSpy.mockClear();
      adapter.emitResult({
        isError: false,
        usage,
        durationMs: 1000,
        apiDurationMs: 800,
        numTurns: 1,
      });

      const output = stdoutWriteSpy.mock.calls[0][0] as string;
      const parsed = JSON.parse(output);

      expect(parsed.usage).toEqual(usage);
    });

    // 【補足】assistant メッセージが 1 つも無い（新しいアダプター）場合でも落ちず、result は空文字になることを確認する。
    it('should handle result without assistant message', () => {
      adapter = new StreamJsonOutputAdapter(mockConfig, false);
      stdoutWriteSpy.mockClear();
      adapter.emitResult({
        isError: false,
        durationMs: 1000,
        apiDurationMs: 800,
        numTurns: 1,
      });

      const output = stdoutWriteSpy.mock.calls[0][0] as string;
      const parsed = JSON.parse(output);

      expect(parsed.result).toBe('');
    });
  });

  // 【補足】ユーザー入力（Part 配列）を user メッセージとして即時出力することを検証する。
  describe('emitUserMessage', () => {
    beforeEach(() => {
      adapter = new StreamJsonOutputAdapter(mockConfig, false);
    });

    // 【補足】{ text } の Part が { type: 'text', text } のブロックに変換されて 1 行出力される。
    it('should emit user message immediately', () => {
      stdoutWriteSpy.mockClear();
      const parts: Part[] = [{ text: 'Hello user' }];
      adapter.emitUserMessage(parts);

      expect(stdoutWriteSpy).toHaveBeenCalled();
      const output = stdoutWriteSpy.mock.calls[0][0] as string;
      const parsed = JSON.parse(output);

      expect(parsed.type).toBe('user');
      expect(Array.isArray(parsed.message.content)).toBe(true);
      if (Array.isArray(parsed.message.content)) {
        expect(parsed.message.content).toHaveLength(1);
        expect(parsed.message.content[0]).toEqual({
          type: 'text',
          text: 'Hello user',
        });
      }
    });

    // 【補足】parent_tool_use_id を省略すると null になる（メインエージェント宛て）。
    it('should handle parent_tool_use_id', () => {
      const parts: Part[] = [{ text: 'Tool response' }];
      adapter.emitUserMessage(parts);

      const output = stdoutWriteSpy.mock.calls[0][0] as string;
      const parsed = JSON.parse(output);

      // emitUserMessage currently sets parent_tool_use_id to null
      // （emitUserMessage は現状 parent_tool_use_id を null に設定する）
      expect(parsed.parent_tool_use_id).toBeNull();
    });
  });

  // 【補足】ツール実行結果を user メッセージ内の tool_result ブロックとして即時出力することを検証する。
  describe('emitToolResult', () => {
    beforeEach(() => {
      adapter = new StreamJsonOutputAdapter(mockConfig, false);
    });

    // 【補足】tool_use_id に callId、content に resultDisplay、is_error=false が入ることを確認する。
    it('should emit tool result message immediately', () => {
      stdoutWriteSpy.mockClear();
      const request = {
        callId: 'tool-1',
        name: 'test_tool',
        args: {},
        isClientInitiated: false,
        prompt_id: 'prompt-1',
      };
      const response = {
        callId: 'tool-1',
        responseParts: [],
        resultDisplay: 'Tool executed successfully',
        error: undefined,
        errorType: undefined,
      };

      adapter.emitToolResult(request, response);

      expect(stdoutWriteSpy).toHaveBeenCalled();
      const output = stdoutWriteSpy.mock.calls[0][0] as string;
      const parsed = JSON.parse(output);

      expect(parsed.type).toBe('user');
      expect(parsed.parent_tool_use_id).toBeNull();
      const block = parsed.message.content[0];
      expect(block).toMatchObject({
        type: 'tool_result',
        tool_use_id: 'tool-1',
        content: 'Tool executed successfully',
        is_error: false,
      });
    });

    // 【補足】response.error があれば is_error=true になる。
    it('should mark error tool results', () => {
      const request = {
        callId: 'tool-1',
        name: 'test_tool',
        args: {},
        isClientInitiated: false,
        prompt_id: 'prompt-1',
      };
      const response = {
        callId: 'tool-1',
        responseParts: [],
        resultDisplay: undefined,
        error: new Error('Tool failed'),
        errorType: undefined,
      };

      adapter.emitToolResult(request, response);

      const output = stdoutWriteSpy.mock.calls[0][0] as string;
      const parsed = JSON.parse(output);

      const block = parsed.message.content[0];
      expect(block.is_error).toBe(true);
    });

    // 【補足】約 100KB の巨大なツール出力でも、出力行は改行で終わる正しい JSON（JSON.parse 可能）であり、
    // content は 64 KiB 上限内に切り詰められ、切り詰めマーカーを含むことを確認する。
    // 1 行が巨大になると SDK 側の行単位パーサーが詰まるため（headless-tool-result-text-projection.ts 参照）。
    it('emits a parseable line with bounded tool result content', () => {
      stdoutWriteSpy.mockClear();
      const display = 'HEAD-' + 'x'.repeat(100_000) + '-TAIL';
      adapter.emitToolResult(
        {
          callId: 'tool-large',
          name: 'test_tool',
          args: {},
          isClientInitiated: false,
          prompt_id: 'prompt-1',
        },
        {
          callId: 'tool-large',
          responseParts: [],
          resultDisplay: display,
          error: undefined,
          errorType: undefined,
        },
      );

      const output = stdoutWriteSpy.mock.calls[0][0] as string;
      const parsed = JSON.parse(output);
      const content = parsed.message.content[0].content as string;

      expect(output.endsWith('\n')).toBe(true);
      expect(
        Buffer.byteLength(JSON.stringify(content), 'utf8'),
      ).toBeLessThanOrEqual(HEADLESS_TOOL_RESULT_TEXT_JSON_BYTE_BUDGET);
      expect(content).toContain(HEADLESS_TOOL_RESULT_TEXT_TRUNCATION_MARKER);
      expect(content).not.toBe(display);
    });
  });

  // 【補足】system メッセージ（subtype + 任意の data）を即時出力することを検証する。
  describe('emitSystemMessage', () => {
    beforeEach(() => {
      adapter = new StreamJsonOutputAdapter(mockConfig, false);
    });

    it('should emit system message immediately', () => {
      stdoutWriteSpy.mockClear();
      adapter.emitSystemMessage('test_subtype', { data: 'value' });

      expect(stdoutWriteSpy).toHaveBeenCalled();
      const output = stdoutWriteSpy.mock.calls[0][0] as string;
      const parsed = JSON.parse(output);

      expect(parsed.type).toBe('system');
      expect(parsed.subtype).toBe('test_subtype');
      expect(parsed.data).toEqual({ data: 'value' });
    });
  });

  // 【補足】実行中ツールの進捗（MCP ツールの progress 通知や、シェルコマンドの生存確認ハートビート）を
  // tool_progress という stream_event として出力する機能を検証する。長時間ツールの実行中に UI が固まって見えないようにするためのもの。
  // mockRequest は MCP ツール（`mcp__<サーバー名>__<ツール名>` 形式の名前）を呼んだ想定のリクエスト。
  describe('emitToolProgress', () => {
    const mockRequest = {
      callId: 'tool-call-1',
      name: 'mcp__echo-test__echo',
      args: {},
      isClientInitiated: false,
      prompt_id: '',
    };

    // 【補足】部分メッセージ有効時、進捗データが加工されずに event.content に入り、tool_use_id で
    // どのツール呼び出しの進捗かを識別できることを確認する。
    it('should emit tool_progress stream event when includePartialMessages is true', () => {
      adapter = new StreamJsonOutputAdapter(mockConfig, true);
      stdoutWriteSpy.mockClear();

      adapter.emitToolProgress(mockRequest, {
        type: 'mcp_tool_progress',
        progress: 1,
        total: 10,
        message: 'Echo: 1',
      });

      expect(stdoutWriteSpy).toHaveBeenCalledTimes(1);
      const output = stdoutWriteSpy.mock.calls[0][0] as string;
      const parsed = JSON.parse(output);

      expect(parsed.type).toBe('stream_event');
      expect(parsed.parent_tool_use_id).toBeNull();
      expect(parsed.session_id).toBe('test-session-id');
      expect(parsed.uuid).toBeDefined();
      expect(parsed.event).toEqual({
        type: 'tool_progress',
        tool_use_id: 'tool-call-1',
        content: {
          type: 'mcp_tool_progress',
          progress: 1,
          total: 10,
          message: 'Echo: 1',
        },
      });
    });

    // 【補足】部分メッセージ無効時は進捗を一切出さない（完成メッセージだけを期待する受け手を混乱させないため）。
    it('should not emit tool_progress when includePartialMessages is false', () => {
      adapter = new StreamJsonOutputAdapter(mockConfig, false);
      stdoutWriteSpy.mockClear();

      adapter.emitToolProgress(mockRequest, {
        type: 'mcp_tool_progress',
        progress: 1,
        total: 10,
        message: 'Echo: 1',
      });

      expect(stdoutWriteSpy).not.toHaveBeenCalled();
    });

    // 【補足】シェルコマンドの進捗（経過時間、最後の出力からの時間、出力行数/バイト数、タイムアウト）も同じ tool_progress 形式で出ることを確認する。
    it('should emit shell heartbeats as tool_progress stream events', () => {
      adapter = new StreamJsonOutputAdapter(mockConfig, true);
      stdoutWriteSpy.mockClear();

      adapter.emitToolProgress(
        { ...mockRequest, name: 'run_shell_command' },
        {
          type: 'shell_progress',
          elapsedMs: 10_000,
          lastOutputAgeMs: 4_000,
          totalLines: 12,
          totalBytes: 512,
          timeoutMs: 120_000,
        },
      );

      expect(stdoutWriteSpy).toHaveBeenCalledTimes(1);
      const output = stdoutWriteSpy.mock.calls[0][0] as string;
      const parsed = JSON.parse(output);

      expect(parsed.type).toBe('stream_event');
      expect(parsed.event).toEqual({
        type: 'tool_progress',
        tool_use_id: 'tool-call-1',
        content: {
          type: 'shell_progress',
          elapsedMs: 10_000,
          lastOutputAgeMs: 4_000,
          totalLines: 12,
          totalBytes: 512,
          timeoutMs: 120_000,
        },
      });
    });

    // 【補足】進捗が 3 回届けば 3 行出力され、順序と内容が保たれることを確認する（間引き・まとめはしない）。
    it('should emit multiple tool_progress events for sequential progress updates', () => {
      adapter = new StreamJsonOutputAdapter(mockConfig, true);
      stdoutWriteSpy.mockClear();

      adapter.emitToolProgress(mockRequest, {
        type: 'mcp_tool_progress',
        progress: 1,
        total: 3,
        message: 'Echo: 1',
      });
      adapter.emitToolProgress(mockRequest, {
        type: 'mcp_tool_progress',
        progress: 2,
        total: 3,
        message: 'Echo: 1, 2',
      });
      adapter.emitToolProgress(mockRequest, {
        type: 'mcp_tool_progress',
        progress: 3,
        total: 3,
        message: 'Echo: 1, 2, 3',
      });

      expect(stdoutWriteSpy).toHaveBeenCalledTimes(3);

      const events = stdoutWriteSpy.mock.calls.map(
        (call: unknown[]) => JSON.parse(call[0] as string).event,
      );
      expect(events[0].content).toEqual({
        type: 'mcp_tool_progress',
        progress: 1,
        total: 3,
        message: 'Echo: 1',
      });
      expect(events[1].content).toEqual({
        type: 'mcp_tool_progress',
        progress: 2,
        total: 3,
        message: 'Echo: 1, 2',
      });
      expect(events[2].content).toEqual({
        type: 'mcp_tool_progress',
        progress: 3,
        total: 3,
        message: 'Echo: 1, 2, 3',
      });

      // All events should share the same tool_use_id
      // （すべてのイベントが同じ tool_use_id を持つはず）
      for (const event of events) {
        expect(event.type).toBe('tool_progress');
        expect(event.tool_use_id).toBe('tool-call-1');
      }
    });
  });

  // 【補足】セッション ID とモデル名が Config から取得されることを確認する。
  describe('getSessionId and getModel', () => {
    beforeEach(() => {
      adapter = new StreamJsonOutputAdapter(mockConfig, false);
    });

    it('should return session ID from config', () => {
      expect(adapter.getSessionId()).toBe('test-session-id');
      expect(mockConfig.getSessionId).toHaveBeenCalled();
    });

    it('should return model from config', () => {
      expect(adapter.getModel()).toBe('test-model');
      expect(mockConfig.getModel).toHaveBeenCalled();
    });
  });

  // 【補足】content_block_* イベントがどのブロックのものかをどう識別するかを検証する（部分メッセージ有効）。
  describe('content_block event identification', () => {
    beforeEach(() => {
      adapter = new StreamJsonOutputAdapter(mockConfig, true);
      adapter.startAssistantMessage();
    });

    // 【補足】content_block_start / delta / stop には message_id を含めない（Anthropic のストリーミング形式に合わせる）ことを確認する。
    it('should not include message_id in content_block events', () => {
      adapter.processEvent({
        type: LlmEventType.Content,
        value: 'Text',
      });
      adapter.processEvent({
        type: LlmEventType.Content,
        value: 'More',
      });

      const calls = stdoutWriteSpy.mock.calls;
      const contentBlockCalls = calls.filter((call: unknown[]) => {
        try {
          const parsed = JSON.parse(call[0] as string);
          return (
            parsed.type === 'stream_event' &&
            (parsed.event.type === 'content_block_start' ||
              parsed.event.type === 'content_block_delta' ||
              parsed.event.type === 'content_block_stop')
          );
        } catch {
          return false;
        }
      });

      expect(contentBlockCalls.length).toBeGreaterThan(0);
      for (const call of contentBlockCalls) {
        const parsed = JSON.parse((call as unknown[])[0] as string);
        expect(parsed.event.message_id).toBeUndefined();
      }
    });

    // 【補足】ブロックは session_id とブロック番号 index（数値）で識別されることを確認する。
    it('should identify content_block events by session_id and index', () => {
      adapter.processEvent({
        type: LlmEventType.Content,
        value: 'Text',
      });

      const calls = stdoutWriteSpy.mock.calls;
      const blockStartCall = calls.find((call: unknown[]) => {
        try {
          const parsed = JSON.parse(call[0] as string);
          return (
            parsed.type === 'stream_event' &&
            parsed.event.type === 'content_block_start'
          );
        } catch {
          return false;
        }
      });

      expect(blockStartCall).toBeDefined();
      const parsed = JSON.parse((blockStartCall as unknown[])[0] as string);
      expect(parsed.session_id).toBe('test-session-id');
      expect(typeof parsed.event.index).toBe('number');
    });
  });

  // 【補足】ブロック種別の切り替わりと連結の規則を検証するグループ。
  describe('multiple text blocks', () => {
    beforeEach(() => {
      adapter = new StreamJsonOutputAdapter(mockConfig, false);
      adapter.startAssistantMessage();
    });

    // 【補足】text → thinking → text と種類が切り替わるたびに assistant メッセージが分割され、
    // 計 3 行（種別の並びは text, thinking, text）が出力されることを確認する。最後の finalize の戻り値は 3 つ目（'More text'）。
    it('should split assistant messages when block types change repeatedly', () => {
      stdoutWriteSpy.mockClear();
      adapter.processEvent({
        type: LlmEventType.Content,
        value: 'Text content',
      });
      adapter.processEvent({
        type: LlmEventType.Thought,
        value: { subject: 'Thinking', description: 'Thought' },
      });
      adapter.processEvent({
        type: LlmEventType.Content,
        value: 'More text',
      });

      const message = adapter.finalizeAssistantMessage();
      expect(message.message.content).toHaveLength(1);
      expect(message.message.content[0]).toMatchObject({
        type: 'text',
        text: 'More text',
      });

      const assistantMessages = stdoutWriteSpy.mock.calls
        .map((call: unknown[]) => JSON.parse(call[0] as string))
        .filter(
          (
            payload: unknown,
          ): payload is {
            type: string;
            message: { content: Array<{ type: string; text?: string }> };
          } => {
            if (
              typeof payload !== 'object' ||
              payload === null ||
              !('type' in payload) ||
              (payload as { type?: string }).type !== 'assistant' ||
              !('message' in payload)
            ) {
              return false;
            }
            const message = (payload as { message?: unknown }).message;
            if (
              typeof message !== 'object' ||
              message === null ||
              !('content' in message)
            ) {
              return false;
            }
            const content = (message as { content?: unknown }).content;
            return (
              Array.isArray(content) &&
              content.length > 0 &&
              content.every(
                (block: unknown) =>
                  typeof block === 'object' &&
                  block !== null &&
                  'type' in block,
              )
            );
          },
        );

      expect(assistantMessages).toHaveLength(3);
      const observedTypes = assistantMessages.map(
        (msg: {
          type: string;
          message: { content: Array<{ type: string; text?: string }> };
        }) => msg.message.content[0]?.type ?? '',
      );
      expect(observedTypes).toEqual(['text', 'thinking', 'text']);
      for (const msg of assistantMessages) {
        const uniqueTypes = new Set(
          msg.message.content.map((block: { type: string }) => block.type),
        );
        expect(uniqueTypes.size).toBeLessThanOrEqual(1);
      }
    });

    // 【補足】同じ種類（text）の断片が続く場合は、空白だけの断片（' '）も含めて 1 つのブロックに連結される。
    it('should merge consecutive text fragments', () => {
      adapter.processEvent({
        type: LlmEventType.Content,
        value: 'Hello',
      });
      adapter.processEvent({
        type: LlmEventType.Content,
        value: ' ',
      });
      adapter.processEvent({
        type: LlmEventType.Content,
        value: 'World',
      });

      const message = adapter.finalizeAssistantMessage();
      expect(message.message.content).toHaveLength(1);
      expect(message.message.content[0]).toMatchObject({
        type: 'text',
        text: 'Hello World',
      });
    });
  });
});
