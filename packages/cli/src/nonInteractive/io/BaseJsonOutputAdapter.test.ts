/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: BaseJsonOutputAdapter（JSON / stream-json 出力アダプターの共通抽象基底クラス）の単体テスト。
// 基底クラスは「LLM ストリームイベント → SDK 互換メッセージ（assistant / user / system / result）」の変換、
// メッセージ状態（MessageState）の管理、コンテンツブロック（text / thinking / tool_use）の開閉を担う。
// JsonOutputAdapter / StreamJsonOutputAdapter はこのロジックを共有するので、ここが壊れると両方の出力形式が壊れる。
// 【補足】抽象クラスは直接 new できないため、テスト専用サブクラス TestJsonOutputAdapter を定義し、
//   1. 出力（emitMessageImpl）を stdout ではなく emittedMessages 配列に溜めて検証できるようにし、
//   2. protected メソッドを exposeXxx() という public メソッドで公開して個別にテストできるようにしている。
// また private / protected フィールドは `adapter['mainAgentMessageState']` のようなブラケット記法で読んでいる
// （TypeScript ではブラケットアクセスなら protected でも型チェックを通せる。Java のリフレクションに近い用途）。
import { Buffer } from 'node:buffer';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  LlmEventType,
  type Config,
  type ServerLlmStreamEvent,
  type ToolCallRequestInfo,
  type AgentResultDisplay,
} from '@qwen-code/qwen-code-core';
import type { Part, GenerateContentResponseUsageMetadata } from '@google/genai';
import type {
  CLIMessage,
  CLIAssistantMessage,
  ContentBlock,
} from '../types.js';
import {
  BaseJsonOutputAdapter,
  type MessageState,
  type ResultOptions,
  partsToString,
  partsToContentBlock,
  toolResultContent,
  extractTextFromBlocks,
  createExtendedUsage,
} from './BaseJsonOutputAdapter.js';
import {
  HEADLESS_TOOL_RESULT_TEXT_JSON_BYTE_BUDGET,
  HEADLESS_TOOL_RESULT_TEXT_TRUNCATION_MARKER,
} from './headless-tool-result-text-projection.js';

/**
 * Test implementation of BaseJsonOutputAdapter for unit testing.
 * Captures emitted messages for verification.
 *
 * 日本語
 * 単体テスト用の BaseJsonOutputAdapter 実装。
 * 出力されたメッセージを検証のために捕捉しておく。
 */
class TestJsonOutputAdapter extends BaseJsonOutputAdapter {
  readonly emittedMessages: CLIMessage[] = [];

  protected emitMessageImpl(message: CLIMessage): void {
    this.emittedMessages.push(message);
  }

  // 【補足】stream_event（部分メッセージ）は出さない設定にして、確定メッセージだけを検証対象にする。
  protected shouldEmitStreamEvents(): boolean {
    return false;
  }

  finalizeAssistantMessage(): CLIAssistantMessage {
    return this.finalizeAssistantMessageInternal(
      this.mainAgentMessageState,
      null,
    );
  }

  // 【補足】本番の JsonOutputAdapter と同様に、lastAssistantMessage から result メッセージを組み立てて出力する簡易版。
  emitResult(options: ResultOptions): void {
    const resultMessage = this.buildResultMessage(
      options,
      this.lastAssistantMessage,
    );
    this.emitMessageImpl(resultMessage);
  }

  // Expose protected methods for testing
  // （テストのために protected メソッドを公開する。以下の exposeXxx は対応する protected メソッドを呼ぶだけ）
  exposeGetMessageState(parentToolUseId: string | null): MessageState {
    return this.getMessageState(parentToolUseId);
  }

  exposeCreateMessageState(): MessageState {
    return this.createMessageState();
  }

  exposeCreateUsage(metadata?: GenerateContentResponseUsageMetadata | null) {
    return this.createUsage(metadata);
  }

  exposeBuildMessage(parentToolUseId: string | null): CLIAssistantMessage {
    return this.buildMessage(parentToolUseId);
  }

  exposeFinalizePendingBlocks(
    state: MessageState,
    parentToolUseId?: string | null,
  ): void {
    this.finalizePendingBlocks(state, parentToolUseId);
  }

  exposeOpenBlock(state: MessageState, index: number, block: unknown): void {
    this.openBlock(state, index, block as ContentBlock);
  }

  exposeCloseBlock(state: MessageState, index: number): void {
    this.closeBlock(state, index);
  }

  exposeEnsureBlockTypeConsistency(
    state: MessageState,
    targetType: 'text' | 'thinking' | 'tool_use',
    parentToolUseId: string | null,
  ): void {
    this.ensureBlockTypeConsistency(state, targetType, parentToolUseId);
  }

  exposeStartAssistantMessageInternal(state: MessageState): void {
    this.startAssistantMessageInternal(state);
  }

  exposeFinalizeAssistantMessageInternal(
    state: MessageState,
    parentToolUseId: string | null,
  ): CLIAssistantMessage {
    return this.finalizeAssistantMessageInternal(state, parentToolUseId);
  }

  exposeAppendText(
    state: MessageState,
    fragment: string,
    parentToolUseId: string | null,
  ): void {
    this.appendText(state, fragment, parentToolUseId);
  }

  exposeAppendThinking(
    state: MessageState,
    subject?: string,
    description?: string,
    parentToolUseId?: string | null,
  ): void {
    this.appendThinking(state, subject, description, parentToolUseId);
  }

  exposeAppendToolUse(
    state: MessageState,
    request: { callId: string; name: string; args: unknown },
    parentToolUseId: string | null,
  ): void {
    this.appendToolUse(state, request as ToolCallRequestInfo, parentToolUseId);
  }

  exposeEnsureMessageStarted(
    state: MessageState,
    parentToolUseId: string | null,
  ): void {
    this.ensureMessageStarted(state, parentToolUseId);
  }

  exposeCreateSubagentToolUseBlock(
    state: MessageState,
    toolCall: NonNullable<AgentResultDisplay['toolCalls']>[number],
    parentToolUseId: string,
  ) {
    return this.createSubagentToolUseBlock(state, toolCall, parentToolUseId);
  }

  exposeBuildResultMessage(options: ResultOptions) {
    return this.buildResultMessage(options, this.lastAssistantMessage);
  }

  exposeBuildSubagentErrorResult(errorMessage: string, numTurns: number) {
    return this.buildSubagentErrorResult(errorMessage, numTurns);
  }
}

// 【補足】基底クラスが Config から使うセッション ID とモデル名だけを返す最小モック。
function createMockConfig(): Config {
  return {
    getSessionId: vi.fn().mockReturnValue('test-session-id'),
    getModel: vi.fn().mockReturnValue('test-model'),
  } as unknown as Config;
}

describe('BaseJsonOutputAdapter', () => {
  let adapter: TestJsonOutputAdapter;
  let mockConfig: Config;

  beforeEach(() => {
    mockConfig = createMockConfig();
    adapter = new TestJsonOutputAdapter(mockConfig);
  });

  // 【補足】新しい MessageState の初期値（ID なし、ブロック空、usage 0、未開始・未確定、ブロック種別なし）を確認する。
  describe('createMessageState', () => {
    it('should create a new message state with default values', () => {
      const state = adapter.exposeCreateMessageState();

      expect(state.messageId).toBeNull();
      expect(state.blocks).toEqual([]);
      expect(state.openBlocks).toBeInstanceOf(Set);
      expect(state.openBlocks.size).toBe(0);
      expect(state.usage).toEqual({
        input_tokens: 0,
        output_tokens: 0,
      });
      expect(state.messageStarted).toBe(false);
      expect(state.finalized).toBe(false);
      expect(state.currentBlockType).toBeNull();
    });
  });

  // 【補足】parentToolUseId によるメッセージ状態の振り分けを検証する。
  // null ならメインエージェントの状態、それ以外はサブエージェント（Task ツール等で起動された子エージェント）ごとの状態を返す。
  // 同じ ID なら同じオブジェクト（遅延生成して Map にキャッシュ）、異なる ID なら別オブジェクトであることを確認する。
  // これが混ざると、メインとサブエージェントの出力が 1 つのメッセージに混入してしまう。
  describe('getMessageState', () => {
    it('should return main agent state for null parentToolUseId', () => {
      const state = adapter.exposeGetMessageState(null);
      expect(state).toBe(adapter['mainAgentMessageState']);
    });

    it('should create and return subagent state for non-null parentToolUseId', () => {
      const parentToolUseId = 'parent-tool-1';
      const state1 = adapter.exposeGetMessageState(parentToolUseId);
      const state2 = adapter.exposeGetMessageState(parentToolUseId);

      expect(state1).toBe(state2);
      expect(state1).not.toBe(adapter['mainAgentMessageState']);
      expect(adapter['subagentMessageStates'].has(parentToolUseId)).toBe(true);
    });

    it('should create separate states for different parentToolUseIds', () => {
      const state1 = adapter.exposeGetMessageState('parent-1');
      const state2 = adapter.exposeGetMessageState('parent-2');

      expect(state1).not.toBe(state2);
    });
  });

  // 【補足】Gemini 形式の usageMetadata（promptTokenCount 等）を SDK 形式の Usage に変換する処理を検証する。
  // 対応: promptTokenCount → input_tokens、candidatesTokenCount → output_tokens、
  // cachedContentTokenCount → cache_read_input_tokens、totalTokenCount → total_tokens。
  // メタデータが無い / null / 一部欠けている場合は 0 で埋める（オプション項目は省略）。
  describe('createUsage', () => {
    it('should create usage with default values when metadata is not provided', () => {
      const usage = adapter.exposeCreateUsage();

      expect(usage).toEqual({
        input_tokens: 0,
        output_tokens: 0,
      });
    });

    it('should create usage with null metadata', () => {
      const usage = adapter.exposeCreateUsage(null);

      expect(usage).toEqual({
        input_tokens: 0,
        output_tokens: 0,
      });
    });

    it('should extract usage from metadata', () => {
      const metadata: GenerateContentResponseUsageMetadata = {
        promptTokenCount: 100,
        candidatesTokenCount: 50,
        cachedContentTokenCount: 10,
        totalTokenCount: 160,
      };

      const usage = adapter.exposeCreateUsage(metadata);

      expect(usage).toEqual({
        input_tokens: 100,
        output_tokens: 50,
        cache_read_input_tokens: 10,
        total_tokens: 160,
      });
    });

    it('should handle partial metadata', () => {
      const metadata: GenerateContentResponseUsageMetadata = {
        promptTokenCount: 100,
        // candidatesTokenCount missing
        // （candidatesTokenCount が欠けている）
      };

      const usage = adapter.exposeCreateUsage(metadata);

      expect(usage).toEqual({
        input_tokens: 100,
        output_tokens: 0,
      });
    });
  });

  // 【補足】MessageState から CLIAssistantMessage を組み立てる buildMessage を検証する。
  describe('buildMessage', () => {
    beforeEach(() => {
      adapter.startAssistantMessage();
    });

    // 【補足】messageId が null（未開始）の状態で組み立てようとすると 'Message not started' で例外になる。
    it('should throw error if message not started', () => {
      // Manipulate the actual main agent state used by buildMessage
      // （buildMessage が実際に使うメインエージェントの状態を直接書き換える）
      const state = adapter['mainAgentMessageState'];
      state.messageId = null; // Explicitly set to null to test error case （エラーケースを試すため明示的に null にする）
      state.blocks = [{ type: 'text', text: 'test' }];

      expect(() => adapter.exposeBuildMessage(null)).toThrow(
        'Message not started',
      );
    });

    it('should build message with text blocks', () => {
      adapter.startAssistantMessage();
      adapter.processEvent({
        type: LlmEventType.Content,
        value: 'Hello world',
      });

      const message = adapter.exposeBuildMessage(null);

      expect(message.type).toBe('assistant');
      expect(message.uuid).toBeTruthy();
      expect(message.session_id).toBe('test-session-id');
      expect(message.parent_tool_use_id).toBeNull();
      expect(message.message.role).toBe('assistant');
      expect(message.message.model).toBe('test-model');
      expect(message.message.content).toHaveLength(1);
      expect(message.message.content[0]).toMatchObject({
        type: 'text',
        text: 'Hello world',
      });
      expect(message.message.stop_reason).toBeNull();
    });

    // 【補足】tool_use ブロックだけのメッセージは stop_reason が 'tool_use' になる（SDK はこれでツール実行待ちと判断する）。
    it('should set stop_reason to tool_use when message contains only tool_use blocks', () => {
      adapter.startAssistantMessage();
      adapter.processEvent({
        type: LlmEventType.ToolCallRequest,
        value: {
          callId: 'tool-1',
          name: 'test_tool',
          args: {},
          isClientInitiated: false,
          prompt_id: 'prompt-1',
        },
      });

      const message = adapter.exposeBuildMessage(null);

      expect(message.message.stop_reason).toBe('tool_use');
    });

    // 【補足】重要な不変条件: 1 つの assistant メッセージに異なる種類のブロック（text と thinking）が混ざっていたら例外を投げる。
    // 通常は ensureBlockTypeConsistency で防がれるが、状態を直接壊して最後の砦のチェックが働くことを確認している。
    it('should enforce single block type constraint', () => {
      adapter.startAssistantMessage();
      const state = adapter['mainAgentMessageState'];
      state.messageId = 'test-id';
      state.blocks = [
        { type: 'text', text: 'text' },
        { type: 'thinking', thinking: 'thinking', signature: 'sig' },
      ];

      expect(() => adapter.exposeBuildMessage(null)).toThrow(
        'Assistant message must contain only one type of ContentBlock',
      );
    });
  });

  // 【補足】末尾の未完了ブロック（text / thinking）を閉じる処理を検証する。
  // ブロックが無い場合や、末尾が tool_use の場合は何もせず例外も投げない。
  describe('finalizePendingBlocks', () => {
    it('should finalize text blocks', () => {
      const state = adapter.exposeCreateMessageState();
      state.blocks = [{ type: 'text', text: 'test' }];
      const index = 0;
      adapter.exposeOpenBlock(state, index, state.blocks[0]);

      adapter.exposeFinalizePendingBlocks(state);

      expect(state.openBlocks.has(index)).toBe(false);
    });

    it('should finalize thinking blocks', () => {
      const state = adapter.exposeCreateMessageState();
      state.blocks = [{ type: 'thinking', thinking: 'test', signature: 'sig' }];
      const index = 0;
      adapter.exposeOpenBlock(state, index, state.blocks[0]);

      adapter.exposeFinalizePendingBlocks(state);

      expect(state.openBlocks.has(index)).toBe(false);
    });

    it('should do nothing if no blocks', () => {
      const state = adapter.exposeCreateMessageState();

      expect(() => adapter.exposeFinalizePendingBlocks(state)).not.toThrow();
    });

    it('should do nothing if last block is not text or thinking', () => {
      const state = adapter.exposeCreateMessageState();
      state.blocks = [
        {
          type: 'tool_use',
          id: 'tool-1',
          name: 'test',
          input: {},
        },
      ];

      expect(() => adapter.exposeFinalizePendingBlocks(state)).not.toThrow();
    });
  });

  // 【補足】ブロックの開閉が openBlocks（開いているブロック番号の Set）に反映されることを検証する。
  // 存在しないブロックを閉じても例外にならない（冪等な後始末のため）。
  describe('openBlock and closeBlock', () => {
    it('should add block index to openBlocks', () => {
      const state = adapter.exposeCreateMessageState();
      const block = { type: 'text', text: 'test' };

      adapter.exposeOpenBlock(state, 0, block);

      expect(state.openBlocks.has(0)).toBe(true);
    });

    it('should remove block index from openBlocks', () => {
      const state = adapter.exposeCreateMessageState();
      const block = { type: 'text', text: 'test' };
      adapter.exposeOpenBlock(state, 0, block);

      adapter.exposeCloseBlock(state, 0);

      expect(state.openBlocks.has(0)).toBe(false);
    });

    it('should not throw when closing non-existent block', () => {
      const state = adapter.exposeCreateMessageState();

      expect(() => adapter.exposeCloseBlock(state, 0)).not.toThrow();
    });
  });

  // 【補足】「1 メッセージ 1 種類のブロック」を守るための切り替え処理を検証する。
  //   1. currentBlockType が null なら、追加しようとしている種類を設定するだけ。
  //   2. 同じ種類なら何もしない（ブロックもそのまま）。
  //   3. 違う種類なら、今のメッセージを確定（出力）して新しいメッセージを始め、ブロックを空にしてから種類を切り替える。
  describe('ensureBlockTypeConsistency', () => {
    it('should set currentBlockType if null', () => {
      const state = adapter.exposeCreateMessageState();
      state.currentBlockType = null;

      adapter.exposeEnsureBlockTypeConsistency(state, 'text', null);

      expect(state.currentBlockType).toBe('text');
    });

    it('should do nothing if currentBlockType matches target', () => {
      const state = adapter.exposeCreateMessageState();
      state.currentBlockType = 'text';
      state.messageId = 'test-id';
      state.blocks = [{ type: 'text', text: 'test' }];

      adapter.exposeEnsureBlockTypeConsistency(state, 'text', null);

      expect(state.currentBlockType).toBe('text');
      expect(state.blocks).toHaveLength(1);
    });

    it('should finalize and start new message when block type changes', () => {
      adapter.startAssistantMessage();
      const state = adapter['mainAgentMessageState'];
      adapter.processEvent({
        type: LlmEventType.Content,
        value: 'text',
      });

      adapter.exposeEnsureBlockTypeConsistency(state, 'thinking', null);

      expect(state.currentBlockType).toBe('thinking');
      expect(state.blocks.length).toBe(0);
    });
  });

  // 【補足】既存の状態（ID、ブロック、開いているブロック、usage、各フラグ）がすべて初期化され、新しい messageId が振られることを確認する。
  describe('startAssistantMessageInternal', () => {
    it('should reset message state', () => {
      const state = adapter.exposeCreateMessageState();
      state.messageId = 'old-id';
      state.blocks = [{ type: 'text', text: 'old' }];
      state.openBlocks.add(0);
      state.usage = { input_tokens: 100, output_tokens: 50 };
      state.messageStarted = true;
      state.finalized = true;
      state.currentBlockType = 'text';

      adapter.exposeStartAssistantMessageInternal(state);

      expect(state.messageId).toBeTruthy();
      expect(state.messageId).not.toBe('old-id');
      expect(state.blocks).toEqual([]);
      expect(state.openBlocks.size).toBe(0);
      expect(state.usage).toEqual({ input_tokens: 0, output_tokens: 0 });
      expect(state.messageStarted).toBe(false);
      expect(state.finalized).toBe(false);
      expect(state.currentBlockType).toBeNull();
    });
  });

  // 【補足】メッセージ確定処理を検証する: 2 回目以降は同じメッセージを返す（冪等）、確定時に出力される、開いているブロックはすべて閉じられる。
  describe('finalizeAssistantMessageInternal', () => {
    it('should return same message if already finalized', () => {
      adapter.startAssistantMessage();
      const state = adapter['mainAgentMessageState'];
      adapter.processEvent({
        type: LlmEventType.Content,
        value: 'test',
      });

      const message1 = adapter.exposeFinalizeAssistantMessageInternal(
        state,
        null,
      );
      const message2 = adapter.exposeFinalizeAssistantMessageInternal(
        state,
        null,
      );

      expect(message1).toEqual(message2);
      expect(state.finalized).toBe(true);
    });

    it('should finalize pending blocks and emit message', () => {
      adapter.startAssistantMessage();
      const state = adapter['mainAgentMessageState'];
      adapter.processEvent({
        type: LlmEventType.Content,
        value: 'test',
      });

      const message = adapter.exposeFinalizeAssistantMessageInternal(
        state,
        null,
      );

      expect(message).toBeDefined();
      expect(state.finalized).toBe(true);
      expect(adapter.emittedMessages).toContain(message);
    });

    it('should close all open blocks', () => {
      adapter.startAssistantMessage();
      const state = adapter['mainAgentMessageState'];
      adapter.processEvent({
        type: LlmEventType.Content,
        value: 'test',
      });
      state.openBlocks.add(0);

      adapter.exposeFinalizeAssistantMessageInternal(state, null);

      expect(state.openBlocks.size).toBe(0);
    });
  });

  // 【補足】テキスト断片の追加: ブロックが無ければ新規作成、あれば末尾の text ブロックに連結、空文字は無視、
  // 追加時にメッセージが「開始済み」になることを検証する。
  describe('appendText', () => {
    it('should create new text block if none exists', () => {
      const state = adapter.exposeCreateMessageState();
      adapter.startAssistantMessage();

      adapter.exposeAppendText(state, 'Hello', null);

      expect(state.blocks).toHaveLength(1);
      expect(state.blocks[0]).toMatchObject({
        type: 'text',
        text: 'Hello',
      });
    });

    it('should append to existing text block', () => {
      const state = adapter.exposeCreateMessageState();
      adapter.startAssistantMessage();
      adapter.exposeAppendText(state, 'Hello', null);

      adapter.exposeAppendText(state, ' World', null);

      expect(state.blocks).toHaveLength(1);
      expect(state.blocks[0]).toMatchObject({
        type: 'text',
        text: 'Hello World',
      });
    });

    it('should ignore empty fragments', () => {
      const state = adapter.exposeCreateMessageState();
      adapter.startAssistantMessage();

      adapter.exposeAppendText(state, '', null);

      expect(state.blocks).toHaveLength(0);
    });

    it('should ensure message is started', () => {
      const state = adapter.exposeCreateMessageState();
      adapter.startAssistantMessage();

      adapter.exposeAppendText(state, 'test', null);

      expect(state.messageStarted).toBe(true);
    });
  });

  // 【補足】思考（thinking）断片の追加を検証する。subject / description の組み合わせ、空断片の無視、
  // そして空白が失われないこと（下の whitespace 系テスト。issue #1356 の回帰防止）を確認する。
  describe('appendThinking', () => {
    it('should create new thinking block', () => {
      const state = adapter.exposeCreateMessageState();
      adapter.startAssistantMessage();

      adapter.exposeAppendThinking(
        state,
        'Planning',
        'Thinking about task',
        null,
      );

      expect(state.blocks).toHaveLength(1);
      expect(state.blocks[0]).toMatchObject({
        type: 'thinking',
        thinking: 'Planning: Thinking about task',
        signature: 'Planning',
      });
    });

    it('should append to existing thinking block', () => {
      const state = adapter.exposeCreateMessageState();
      adapter.startAssistantMessage();
      adapter.exposeAppendThinking(state, 'Planning', 'First thought', null);

      adapter.exposeAppendThinking(state, 'Planning', 'Second thought', null);

      expect(state.blocks).toHaveLength(1);
      expect(state.blocks[0].type).toBe('thinking');
      const block = state.blocks[0] as { thinking: string };
      expect(block.thinking).toContain('First thought');
      expect(block.thinking).toContain('Second thought');
    });

    it('should handle only subject', () => {
      const state = adapter.exposeCreateMessageState();
      adapter.startAssistantMessage();

      adapter.exposeAppendThinking(state, 'Planning', '', null);

      expect(state.blocks).toHaveLength(1);
      expect(state.blocks[0]).toMatchObject({
        type: 'thinking',
        signature: 'Planning',
      });
    });

    it('should ignore empty fragments', () => {
      const state = adapter.exposeCreateMessageState();
      adapter.startAssistantMessage();

      adapter.exposeAppendThinking(state, '', '', null);

      expect(state.blocks).toHaveLength(0);
    });

    it('should preserve whitespace in thinking content', () => {
      const state = adapter.exposeCreateMessageState();
      adapter.startAssistantMessage();

      adapter.exposeAppendThinking(
        state,
        '',
        'The user just said "Hello"',
        null,
      );

      expect(state.blocks).toHaveLength(1);
      expect(state.blocks[0]).toMatchObject({
        type: 'thinking',
        thinking: 'The user just said "Hello"',
      });
      // Verify spaces are preserved
      // （空白が保持されていることを確認する）
      const block = state.blocks[0] as { thinking: string };
      expect(block.thinking).toContain('user just');
      expect(block.thinking).not.toContain('userjust');
    });

    it('should preserve whitespace when appending multiple thinking fragments', () => {
      const state = adapter.exposeCreateMessageState();
      adapter.startAssistantMessage();

      // Simulate streaming thinking content in fragments
      // （思考内容が断片に分かれてストリーミングされる状況を再現する）
      adapter.exposeAppendThinking(state, '', 'The user just', null);
      adapter.exposeAppendThinking(state, '', ' said "Hello"', null);
      adapter.exposeAppendThinking(
        state,
        '',
        '. This is a simple greeting',
        null,
      );

      expect(state.blocks).toHaveLength(1);
      const block = state.blocks[0] as { thinking: string };
      // Verify the complete text with all spaces preserved
      // （すべての空白が保持された完全なテキストを確認する）
      expect(block.thinking).toBe(
        'The user just said "Hello". This is a simple greeting',
      );
      // Verify specific space preservation
      // （特定の空白が保持されていることを確認する）
      expect(block.thinking).toContain('user just ');
      expect(block.thinking).toContain(' said');
      expect(block.thinking).toContain('". This');
      expect(block.thinking).not.toContain('userjust');
      expect(block.thinking).not.toContain('justsaid');
    });

    // 【補足】description の先頭・末尾の空白もトリムされずにそのまま残ることを確認する。
    it('should preserve leading and trailing whitespace in description', () => {
      const state = adapter.exposeCreateMessageState();
      adapter.startAssistantMessage();

      adapter.exposeAppendThinking(state, '', '  content with spaces  ', null);

      expect(state.blocks).toHaveLength(1);
      const block = state.blocks[0] as { thinking: string };
      expect(block.thinking).toBe('  content with spaces  ');
    });
  });

  // 【補足】ツール呼び出し（callId / name / args）が tool_use ブロック（id / name / input）として追加されることと、
  // 先に text があった場合はそれを確定してから tool_use を追加することを検証する。
  describe('appendToolUse', () => {
    it('should create tool_use block', () => {
      const state = adapter.exposeCreateMessageState();
      adapter.startAssistantMessage();

      adapter.exposeAppendToolUse(
        state,
        {
          callId: 'tool-1',
          name: 'test_tool',
          args: { param: 'value' },
        },
        null,
      );

      expect(state.blocks).toHaveLength(1);
      expect(state.blocks[0]).toMatchObject({
        type: 'tool_use',
        id: 'tool-1',
        name: 'test_tool',
        input: { param: 'value' },
      });
    });

    it('should finalize pending blocks before appending tool_use', () => {
      const state = adapter.exposeCreateMessageState();
      adapter.startAssistantMessage();
      adapter.exposeAppendText(state, 'text', null);

      adapter.exposeAppendToolUse(
        state,
        {
          callId: 'tool-1',
          name: 'test_tool',
          args: {},
        },
        null,
      );

      expect(state.blocks.length).toBeGreaterThan(0);
      const toolUseBlock = state.blocks.find((b) => b.type === 'tool_use');
      expect(toolUseBlock).toBeDefined();
    });
  });

  // 【補足】messageStarted フラグを立てる処理（実際に内容が入ったメッセージだけを出力するための目印）を検証する。
  describe('ensureMessageStarted', () => {
    it('should set messageStarted to true', () => {
      const state = adapter.exposeCreateMessageState();
      adapter.startAssistantMessage();

      adapter.exposeEnsureMessageStarted(state, null);

      expect(state.messageStarted).toBe(true);
    });

    it('should do nothing if already started', () => {
      const state = adapter.exposeCreateMessageState();
      adapter.startAssistantMessage();
      state.messageStarted = true;

      adapter.exposeEnsureMessageStarted(state, null);

      expect(state.messageStarted).toBe(true);
    });
  });

  // 【補足】公開 API の startAssistantMessage が、メインエージェントの状態をリセットすることを確認する（新しい LLM 応答の開始時に呼ばれる）。
  describe('startAssistantMessage', () => {
    it('should reset main agent message state', () => {
      adapter.startAssistantMessage();
      adapter.processEvent({
        type: LlmEventType.Content,
        value: 'test',
      });

      adapter.startAssistantMessage();

      const state = adapter['mainAgentMessageState'];
      expect(state.blocks).toHaveLength(0);
      expect(state.messageStarted).toBe(false);
    });
  });

  // 【補足】LLM ストリームイベント（Content / Citation / Thought / ToolCallRequest / Finished）の処理を検証する。
  // 本番では packages/cli/src/nonInteractiveCli.ts がストリームの各イベントをこのメソッドに渡す。
  describe('processEvent', () => {
    beforeEach(() => {
      adapter.startAssistantMessage();
    });

    it('should process Content events', () => {
      adapter.processEvent({
        type: LlmEventType.Content,
        value: 'Hello',
      });

      const state = adapter['mainAgentMessageState'];
      expect(state.blocks).toHaveLength(1);
      expect(state.blocks[0]).toMatchObject({
        type: 'text',
        text: 'Hello',
      });
    });

    it('should process Citation events', () => {
      adapter.processEvent({
        type: LlmEventType.Citation,
        value: 'Citation text',
      });

      const state = adapter['mainAgentMessageState'];
      expect(state.blocks[0].type).toBe('text');
      const block = state.blocks[0] as { text: string };
      expect(block.text).toContain('Citation text');
    });

    // 【補足】文字列でない Citation 値は無視する（不正イベントへの防御）。
    it('should ignore non-string Citation values', () => {
      adapter.processEvent({
        type: LlmEventType.Citation,
        value: 123,
      } as unknown as ServerLlmStreamEvent);

      const state = adapter['mainAgentMessageState'];
      expect(state.blocks).toHaveLength(0);
    });

    it('should process Thought events', () => {
      adapter.processEvent({
        type: LlmEventType.Thought,
        value: {
          subject: 'Planning',
          description: 'Thinking',
        },
      });

      const state = adapter['mainAgentMessageState'];
      expect(state.blocks).toHaveLength(1);
      expect(state.blocks[0]).toMatchObject({
        type: 'thinking',
        thinking: 'Planning: Thinking',
        signature: 'Planning',
      });
    });

    it('should process ToolCallRequest events', () => {
      adapter.processEvent({
        type: LlmEventType.ToolCallRequest,
        value: {
          callId: 'tool-1',
          name: 'test_tool',
          args: { param: 'value' },
          isClientInitiated: false,
          prompt_id: 'prompt-1',
        },
      });

      const state = adapter['mainAgentMessageState'];
      expect(state.blocks).toHaveLength(1);
      expect(state.blocks[0]).toMatchObject({
        type: 'tool_use',
        id: 'tool-1',
        name: 'test_tool',
        input: { param: 'value' },
      });
    });

    // 【補足】Finished（応答完了）イベントの usageMetadata が状態の usage に反映されることを確認する。
    it('should process Finished events with usage metadata', () => {
      adapter.processEvent({
        type: LlmEventType.Finished,
        value: {
          reason: undefined,
          usageMetadata: {
            promptTokenCount: 100,
            candidatesTokenCount: 50,
          },
        },
      });

      const state = adapter['mainAgentMessageState'];
      expect(state.usage).toEqual({
        input_tokens: 100,
        output_tokens: 50,
      });
    });

    // 【補足】確定後のイベントは無視され、確定済みの内容（'First'）が変わらないことを確認する。
    it('should ignore events after finalization', () => {
      adapter.processEvent({
        type: LlmEventType.Content,
        value: 'First',
      });
      adapter.finalizeAssistantMessage();

      adapter.processEvent({
        type: LlmEventType.Content,
        value: 'Second',
      });

      const state = adapter['mainAgentMessageState'];
      expect(state.blocks[0]).toMatchObject({
        type: 'text',
        text: 'First',
      });
    });
  });

  // 【補足】テスト用サブクラスの finalizeAssistantMessage 経由で、確定したメッセージが出力（emittedMessages に追加）されることを確認する。
  describe('finalizeAssistantMessage', () => {
    beforeEach(() => {
      adapter.startAssistantMessage();
    });

    it('should build and return assistant message', () => {
      adapter.processEvent({
        type: LlmEventType.Content,
        value: 'Test response',
      });

      const message = adapter.finalizeAssistantMessage();

      expect(message.type).toBe('assistant');
      expect(message.message.content).toHaveLength(1);
      expect(adapter.emittedMessages).toContain(message);
    });
  });

  // 【補足】ユーザー入力（Gemini の Part 配列）を SDK 形式の user メッセージに変換して出力する処理を検証する。
  // 複数の text Part は 1 つの text ブロックに連結され、text 以外の Part（functionCall 等）もテキスト化される。
  describe('emitUserMessage', () => {
    it('should emit user message with ContentBlock array', () => {
      const parts: Part[] = [{ text: 'Hello user' }];

      adapter.emitUserMessage(parts);

      expect(adapter.emittedMessages).toHaveLength(1);
      const message = adapter.emittedMessages[0];
      expect(message.type).toBe('user');
      if (message.type === 'user') {
        expect(Array.isArray(message.message.content)).toBe(true);
        if (Array.isArray(message.message.content)) {
          expect(message.message.content).toHaveLength(1);
          expect(message.message.content[0]).toEqual({
            type: 'text',
            text: 'Hello user',
          });
        }
        expect(message.parent_tool_use_id).toBeNull();
      }
    });

    it('should handle multiple parts and merge into single text block', () => {
      const parts: Part[] = [{ text: 'Hello' }, { text: ' World' }];

      adapter.emitUserMessage(parts);

      const message = adapter.emittedMessages[0];
      if (message.type === 'user' && Array.isArray(message.message.content)) {
        expect(message.message.content).toHaveLength(1);
        expect(message.message.content[0]).toEqual({
          type: 'text',
          text: 'Hello World',
        });
      }
    });

    it('should handle non-text parts by converting to text blocks', () => {
      const parts: Part[] = [
        { text: 'Hello' },
        { functionCall: { name: 'test' } },
      ];

      adapter.emitUserMessage(parts);

      const message = adapter.emittedMessages[0];
      if (message.type === 'user' && Array.isArray(message.message.content)) {
        expect(message.message.content.length).toBeGreaterThan(0);
        const textBlock = message.message.content.find(
          (block) => block.type === 'text',
        );
        expect(textBlock).toBeDefined();
        if (textBlock && textBlock.type === 'text') {
          expect(textBlock.text).toContain('Hello');
        }
      }
    });
  });

  // 【補足】ツール実行結果を user メッセージ内の tool_result ブロックとして出力する処理を検証する。
  // 本番では nonInteractiveCli.ts / session.ts でツール実行が終わるたびに呼ばれる。
  describe('emitToolResult', () => {
    it('should emit tool result message with content', () => {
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

      expect(adapter.emittedMessages).toHaveLength(1);
      const message = adapter.emittedMessages[0];
      expect(message.type).toBe('user');
      if (message.type === 'user') {
        expect(message.message.content).toHaveLength(1);
        const block = message.message.content[0];
        if (typeof block === 'object' && block !== null && 'type' in block) {
          expect(block.type).toBe('tool_result');
          if (block.type === 'tool_result') {
            expect(block.tool_use_id).toBe('tool-1');
            expect(block.content).toBe('Tool executed successfully');
            expect(block.is_error).toBe(false);
          }
        }
      }
    });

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

      const message = adapter.emittedMessages[0];
      if (message.type === 'user') {
        const block = message.message.content[0];
        if (typeof block === 'object' && block !== null && 'type' in block) {
          if (block.type === 'tool_result') {
            expect(block.is_error).toBe(true);
          }
        }
      }
    });

    // 【補足】サブエージェント内のツール結果は parent_tool_use_id に親のツール呼び出し ID が入る（どのサブエージェントの出力か識別するため）。
    it('should handle parentToolUseId', () => {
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
        resultDisplay: 'Result',
        error: undefined,
        errorType: undefined,
      };

      adapter.emitToolResult(request, response, 'parent-tool-1');

      const message = adapter.emittedMessages[0];
      if (message.type === 'user') {
        expect(message.parent_tool_use_id).toBe('parent-tool-1');
      }
    });

    // 【補足】巨大出力をディスクに退避したかどうか（persistedOutputFiles）の 3 パターン: 未処理 / 退避ファイルなし / 退避ファイルあり。
    // どのパターンでも、出力は 64 KiB 上限内に切り詰められ（先頭 'HEAD-' と末尾 '-TAIL' は残る）、
    // 退避ファイルのパス（内部情報）は JSON に漏れず、元の response オブジェクトは変更されない（副作用なし）ことを確認する。
    // it.each に配列のタプルを渡すと、各要素が引数として展開され、テスト名の %s に 1 つ目の値が入る。
    const persistedOutputCases: Array<[string, string[] | undefined]> = [
      ['unhandled', undefined],
      ['handled without artifact', []],
      ['reusable artifact', ['/tmp/private-output.txt']],
    ];
    it.each(persistedOutputCases)(
      'bounds %s tool display without mutating or serializing persistence metadata',
      (_name, persistedOutputFiles) => {
        const display = 'HEAD-' + 'x'.repeat(100_000) + '-TAIL';
        const request = {
          callId: 'tool-large',
          name: 'test_tool',
          args: {},
          isClientInitiated: false,
          prompt_id: 'prompt-1',
        };
        const response = {
          callId: 'tool-large',
          responseParts: [],
          resultDisplay: display,
          error: undefined,
          errorType: undefined,
          persistedOutputFiles,
        };

        adapter.emitToolResult(request, response, 'parent-tool-1');

        const message = adapter.emittedMessages[0];
        expect(message).toMatchObject({
          type: 'user',
          parent_tool_use_id: 'parent-tool-1',
        });
        if (message.type !== 'user') throw new Error('Expected user message');
        const block = message.message.content[0];
        if (
          typeof block !== 'object' ||
          block === null ||
          block.type !== 'tool_result' ||
          typeof block.content !== 'string'
        ) {
          throw new Error('Expected textual tool result');
        }

        expect(
          Buffer.byteLength(JSON.stringify(block.content), 'utf8'),
        ).toBeLessThanOrEqual(HEADLESS_TOOL_RESULT_TEXT_JSON_BYTE_BUDGET);
        expect(block.content).toContain(
          HEADLESS_TOOL_RESULT_TEXT_TRUNCATION_MARKER,
        );
        expect(block.content.startsWith('HEAD-')).toBe(true);
        expect(block.content.endsWith('-TAIL')).toBe(true);
        expect(JSON.stringify(block)).not.toContain('/tmp/private-output.txt');
        expect(response.resultDisplay).toBe(display);
        expect(response.persistedOutputFiles).toBe(persistedOutputFiles);
      },
    );

    // 【補足】結果テキストが何も無い場合、content を空文字で入れるのではなくキー自体を省略することを確認する
    // （Object.hasOwn でキーの有無を確かめている）。
    it('keeps content omitted when semantic selection yields no text', () => {
      const request = {
        callId: 'tool-empty',
        name: 'test_tool',
        args: {},
        isClientInitiated: false,
        prompt_id: 'prompt-1',
      };

      adapter.emitToolResult(request, {
        callId: 'tool-empty',
        responseParts: [],
        resultDisplay: undefined,
        error: undefined,
        errorType: undefined,
      });

      const message = adapter.emittedMessages[0];
      if (message.type !== 'user') throw new Error('Expected user message');
      const block = message.message.content[0];
      if (
        typeof block !== 'object' ||
        block === null ||
        block.type !== 'tool_result'
      ) {
        throw new Error('Expected tool result');
      }
      expect(Object.hasOwn(block, 'content')).toBe(false);
    });

    // 【補足】「どのテキストを結果として採用するか」（意味的な選択: responseParts のフォールバック / トップレベルのエラー /
    // 画像→テキスト変換の注記付き表示）を決めた「後」に切り詰めが行われることを確認する。
    // 切り詰めを先にすると、エラー文などの重要な末尾が失われるため、いずれのケースでも末尾 '-TAIL' が残ることを見ている。
    it.each([
      {
        name: 'responseParts fallback',
        response: {
          responseParts: [
            {
              functionResponse: {
                response: {
                  output: 'HEAD-' + 'p'.repeat(100_000) + '-TAIL',
                },
              },
            },
          ],
          resultDisplay: undefined,
          error: undefined,
        },
      },
      {
        name: 'top-level error',
        response: {
          responseParts: [],
          resultDisplay: 'ignored display',
          error: new Error('HEAD-' + 'e'.repeat(100_000) + '-TAIL'),
        },
      },
      {
        name: 'vision bridge notice',
        response: {
          responseParts: [],
          resultDisplay: 'HEAD-' + 'v'.repeat(100_000) + '-TAIL',
          visionBridgeNotice: 'Vision disclosure',
          error: undefined,
        },
      },
    ])('projects oversized $name after semantic selection', ({ response }) => {
      adapter.emitToolResult(
        {
          callId: 'tool-semantic',
          name: 'test_tool',
          args: {},
          isClientInitiated: false,
          prompt_id: 'prompt-1',
        },
        {
          callId: 'tool-semantic',
          errorType: undefined,
          ...response,
        },
      );

      const message = adapter.emittedMessages[0];
      if (message.type !== 'user') throw new Error('Expected user message');
      const block = message.message.content[0];
      if (
        typeof block !== 'object' ||
        block === null ||
        block.type !== 'tool_result' ||
        typeof block.content !== 'string'
      ) {
        throw new Error('Expected textual tool result');
      }

      expect(
        Buffer.byteLength(JSON.stringify(block.content), 'utf8'),
      ).toBeLessThanOrEqual(HEADLESS_TOOL_RESULT_TEXT_JSON_BYTE_BUDGET);
      expect(block.content).toContain(
        HEADLESS_TOOL_RESULT_TEXT_TRUNCATION_MARKER,
      );
      expect(block.content.endsWith('-TAIL')).toBe(true);
    });
  });

  // 【補足】system メッセージ（subtype と任意の data）の出力を検証する。data は省略可能。
  describe('emitSystemMessage', () => {
    it('should emit system message', () => {
      adapter.emitSystemMessage('test_subtype', { data: 'value' });

      expect(adapter.emittedMessages).toHaveLength(1);
      const message = adapter.emittedMessages[0];
      expect(message.type).toBe('system');
      if (message.type === 'system') {
        expect(message.subtype).toBe('test_subtype');
        expect(message.data).toEqual({ data: 'value' });
      }
    });

    it('should handle system message without data', () => {
      adapter.emitSystemMessage('test_subtype');

      const message = adapter.emittedMessages[0];
      if (message.type === 'system') {
        expect(message.subtype).toBe('test_subtype');
      }
    });
  });

  // 【補足】基底クラスの emitToolProgress は何もしない（進捗の出力は StreamJsonOutputAdapter が部分メッセージ有効時だけ行う）。
  describe('emitToolProgress', () => {
    it('should be a no-op in base class (does not emit any message)', () => {
      const request: ToolCallRequestInfo = {
        callId: 'tool-call-1',
        name: 'mcp__echo-test__echo',
        args: {},
        isClientInitiated: false,
        prompt_id: '',
      };
      adapter.emitToolProgress(request, {
        type: 'mcp_tool_progress',
        progress: 1,
        total: 10,
        message: 'Echo: 1',
      });

      expect(adapter.emittedMessages).toHaveLength(0);
    });
  });

  // 【補足】実行全体の最終結果である result メッセージの組み立てを検証する。
  // 各テストの前に 'Response text' の assistant メッセージを確定し、lastAssistantMessage に手動でセットしておく。
  describe('buildResultMessage', () => {
    beforeEach(() => {
      adapter.startAssistantMessage();
      adapter.processEvent({
        type: LlmEventType.Content,
        value: 'Response text',
      });
      const message = adapter.finalizeAssistantMessage();
      // Update lastAssistantMessage manually since test adapter doesn't do it automatically
      // （テスト用アダプターは自動で更新しないため、lastAssistantMessage を手動で設定する）
      adapter['lastAssistantMessage'] = message;
    });

    it('should build success result message', () => {
      const options: ResultOptions = {
        isError: false,
        durationMs: 1000,
        apiDurationMs: 800,
        numTurns: 1,
      };

      const result = adapter.exposeBuildResultMessage(options);

      expect(result.type).toBe('result');
      expect(result.is_error).toBe(false);
      if (!result.is_error) {
        expect(result.subtype).toBe('success');
        expect(result.result).toBe('Response text');
        expect(result.duration_ms).toBe(1000);
        expect(result.duration_api_ms).toBe(800);
        expect(result.num_turns).toBe(1);
      }
    });

    it('should build error result message', () => {
      const options: ResultOptions = {
        isError: true,
        errorMessage: 'Test error',
        durationMs: 500,
        apiDurationMs: 300,
        numTurns: 1,
      };

      const result = adapter.exposeBuildResultMessage(options);

      expect(result.type).toBe('result');
      expect(result.is_error).toBe(true);
      if (result.is_error) {
        expect(result.subtype).toBe('error_during_execution');
        expect(result.error?.message).toBe('Test error');
      }
    });

    it('should use provided summary over extracted text', () => {
      const options: ResultOptions = {
        isError: false,
        summary: 'Custom summary',
        durationMs: 1000,
        apiDurationMs: 800,
        numTurns: 1,
      };

      const result = adapter.exposeBuildResultMessage(options);

      if (!result.is_error) {
        expect(result.result).toBe('Custom summary');
      }
    });

    it('should include usage information', () => {
      const usage = {
        input_tokens: 100,
        output_tokens: 50,
        total_tokens: 150,
      };
      const options: ResultOptions = {
        isError: false,
        usage,
        durationMs: 1000,
        apiDurationMs: 800,
        numTurns: 1,
      };

      const result = adapter.exposeBuildResultMessage(options);

      expect(result.usage).toEqual(usage);
    });

    it('should include stats when provided', () => {
      const stats = {
        models: {},
        tools: {
          totalCalls: 5,
          totalSuccess: 4,
          totalFail: 1,
          totalDurationMs: 1000,
          totalDecisions: {
            accept: 3,
            reject: 1,
            modify: 0,
            auto_accept: 1,
          },
          byName: {},
        },
        files: {
          totalLinesAdded: 10,
          totalLinesRemoved: 5,
        },
      };
      const options: ResultOptions = {
        isError: false,
        stats,
        durationMs: 1000,
        apiDurationMs: 800,
        numTurns: 1,
      };

      const result = adapter.exposeBuildResultMessage(options);

      if (!result.is_error && 'stats' in result) {
        expect(result['stats']).toEqual(stats);
      }
    });

    // 【補足】assistant メッセージが 1 つも無い場合、result は空文字になる（例外にしない）。
    it('should handle result without assistant message', () => {
      adapter = new TestJsonOutputAdapter(mockConfig);
      const options: ResultOptions = {
        isError: false,
        durationMs: 1000,
        apiDurationMs: 800,
        numTurns: 1,
      };

      const result = adapter.exposeBuildResultMessage(options);

      if (!result.is_error) {
        expect(result.result).toBe('');
      }
    });

    // 【補足】構造化出力（--json-schema 指定時にモデルが合成ツール structured_output で返したデータ）があると、
    // result にはその JSON 文字列が入り、structured_result にオブジェクトそのものが入ることを確認する。
    it('includes structured_result and JSON-stringifies result when structuredResult is provided', () => {
      const payload = { summary: 'hi', score: 42 };
      const options: ResultOptions = {
        isError: false,
        durationMs: 1000,
        apiDurationMs: 800,
        numTurns: 1,
        structuredResult: payload,
      };

      const result = adapter.exposeBuildResultMessage(options);

      if (!result.is_error) {
        expect(result.result).toBe(JSON.stringify(payload));
        expect(
          (result as unknown as { structured_result?: unknown })
            .structured_result,
        ).toEqual(payload);
      }
    });

    // 【補足】structuredResult キー自体が無い場合は structured_result を出さない（従来の出力形式との後方互換）。
    it('omits structured_result when structuredResult is undefined (back-compat)', () => {
      const options: ResultOptions = {
        isError: false,
        durationMs: 1000,
        apiDurationMs: 800,
        numTurns: 1,
      };

      const result = adapter.exposeBuildResultMessage(options);

      expect(
        (result as unknown as { structured_result?: unknown })
          .structured_result,
      ).toBeUndefined();
    });

    it('emits structured_result=null when the field is explicitly present but undefined', () => {
      // runNonInteractive sets `structuredResult: undefined` when the
      // model called structured_output with no args under an empty
      // schema (`{}`). The previous `!== undefined` guard collapsed
      // "absent" with "submitted-as-undefined", silently dropping the
      // field and falling back to the free-text result. Track presence
      // by key existence and normalize undefined to null so both
      // `result` and `structured_result` render as JSON-safe values.
      //
      // 日本語
      // runNonInteractive は、空のスキーマ（`{}`）のもとでモデルが引数なしで structured_output を呼んだとき、
      // `structuredResult: undefined` を設定する。以前の `!== undefined` による判定は「キーが無い」と
      // 「undefined として提出された」を区別できず、フィールドを黙って捨ててフリーテキストの結果にフォールバックしていた。
      // キーの有無で存在を判定し、undefined は null に正規化することで、`result` と `structured_result` の
      // 両方を JSON として安全な値（'null' / null）で出力する。
      const options: ResultOptions = {
        isError: false,
        durationMs: 1000,
        apiDurationMs: 800,
        numTurns: 1,
        structuredResult: undefined,
      };

      const result = adapter.exposeBuildResultMessage(options);

      if (!result.is_error) {
        expect(result.result).toBe('null');
      }
      expect(
        (result as unknown as { structured_result?: unknown })
          .structured_result,
      ).toBeNull();
    });
  });

  // 【補足】ここから下はサブエージェント関連。サブエージェントの出力は parentToolUseId ごとの別状態で組み立てられ、
  // 出力メッセージの parent_tool_use_id によって、どの Task ツール呼び出しから生まれたものか SDK 側で識別できる。
  // startSubagentAssistantMessage は、そのサブエージェント用の新しいメッセージ（新しい messageId、空ブロック）を開始する。
  describe('startSubagentAssistantMessage', () => {
    it('should start subagent message', () => {
      const parentToolUseId = 'parent-tool-1';

      adapter.startSubagentAssistantMessage(parentToolUseId);

      const state = adapter.exposeGetMessageState(parentToolUseId);
      expect(state.messageId).toBeTruthy();
      expect(state.blocks).toEqual([]);
    });
  });

  // 【補足】サブエージェントのメッセージを確定すると、parent_tool_use_id 付きの assistant メッセージになることを確認する。
  describe('finalizeSubagentAssistantMessage', () => {
    it('should finalize and return subagent message', () => {
      const parentToolUseId = 'parent-tool-1';
      adapter.startSubagentAssistantMessage(parentToolUseId);
      const state = adapter.exposeGetMessageState(parentToolUseId);
      adapter.exposeAppendText(state, 'Subagent response', parentToolUseId);

      const message = adapter.finalizeSubagentAssistantMessage(parentToolUseId);

      expect(message.type).toBe('assistant');
      expect(message.parent_tool_use_id).toBe(parentToolUseId);
      expect(message.message.content).toHaveLength(1);
    });
  });

  // 【補足】サブエージェントが失敗したときのエラー result を検証する。エラー内容とターン数が載ること、
  // および組み立て途中の assistant メッセージ（'Partial response'）は捨てずに先に確定・出力してからエラーを出すことを確認する。
  describe('emitSubagentErrorResult', () => {
    it('should emit subagent error result', () => {
      const parentToolUseId = 'parent-tool-1';
      adapter.startSubagentAssistantMessage(parentToolUseId);

      adapter.emitSubagentErrorResult('Error occurred', 5, parentToolUseId);

      expect(adapter.emittedMessages.length).toBeGreaterThan(0);
      const errorResult = adapter.emittedMessages.find(
        (msg) => msg.type === 'result' && msg.is_error === true,
      );
      expect(errorResult).toBeDefined();
      if (
        errorResult &&
        errorResult.type === 'result' &&
        errorResult.is_error
      ) {
        expect(errorResult.error?.message).toBe('Error occurred');
        expect(errorResult.num_turns).toBe(5);
      }
    });

    it('should finalize pending assistant message before emitting error', () => {
      const parentToolUseId = 'parent-tool-1';
      adapter.startSubagentAssistantMessage(parentToolUseId);
      const state = adapter.exposeGetMessageState(parentToolUseId);
      adapter.exposeAppendText(state, 'Partial response', parentToolUseId);

      adapter.emitSubagentErrorResult('Error', 1, parentToolUseId);

      const assistantMessage = adapter.emittedMessages.find(
        (msg) => msg.type === 'assistant',
      );
      expect(assistantMessage).toBeDefined();
    });
  });

  // 【補足】サブエージェントが行ったツール呼び出し（AgentResultDisplay の toolCalls の 1 件）を tool_use ブロックとして出力する処理を検証する。
  // 先にテキストがあれば、種類の違う tool_use を入れる前にテキストのメッセージを確定する。
  describe('processSubagentToolCall', () => {
    it('should process subagent tool call', () => {
      const parentToolUseId = 'parent-tool-1';
      adapter.startSubagentAssistantMessage(parentToolUseId);
      const toolCall: NonNullable<AgentResultDisplay['toolCalls']>[number] = {
        callId: 'tool-1',
        name: 'test_tool',
        args: { param: 'value' },
        status: 'success',
        resultDisplay: 'Result',
      };

      adapter.processSubagentToolCall(toolCall, parentToolUseId);

      // processSubagentToolCall finalizes the message and starts a new one,
      // so we should check the emitted messages instead of the state
      // （processSubagentToolCall はメッセージを確定して新しいメッセージを始めるので、
      //   状態ではなく出力済みメッセージを確認する）
      const assistantMessages = adapter.emittedMessages.filter(
        (msg) =>
          msg.type === 'assistant' &&
          msg.parent_tool_use_id === parentToolUseId,
      );
      expect(assistantMessages.length).toBeGreaterThan(0);
      const toolUseMessage = assistantMessages.find(
        (msg) =>
          msg.type === 'assistant' &&
          msg.message.content.some((block) => block.type === 'tool_use'),
      );
      expect(toolUseMessage).toBeDefined();
    });

    it('should finalize text message before tool_use', () => {
      const parentToolUseId = 'parent-tool-1';
      adapter.startSubagentAssistantMessage(parentToolUseId);
      const state = adapter.exposeGetMessageState(parentToolUseId);
      adapter.exposeAppendText(state, 'Text', parentToolUseId);

      const toolCall: NonNullable<AgentResultDisplay['toolCalls']>[number] = {
        callId: 'tool-1',
        name: 'test_tool',
        args: {},
        status: 'success',
        resultDisplay: 'Result',
      };

      adapter.processSubagentToolCall(toolCall, parentToolUseId);

      const assistantMessages = adapter.emittedMessages.filter(
        (msg) => msg.type === 'assistant',
      );
      expect(assistantMessages.length).toBeGreaterThan(0);
    });
  });

  // 【補足】サブエージェントのツール呼び出しから tool_use ブロックを作り、状態の blocks に追加し、
  // 開いたブロックとして openBlocks に登録すること（戻り値の index で参照できる）を確認する。
  describe('createSubagentToolUseBlock', () => {
    it('should create tool_use block for subagent', () => {
      const state = adapter.exposeCreateMessageState();
      adapter.startAssistantMessage();
      const toolCall: NonNullable<AgentResultDisplay['toolCalls']>[number] = {
        callId: 'tool-1',
        name: 'test_tool',
        args: { param: 'value' },
        status: 'success',
        resultDisplay: 'Result',
      };

      const { block, index } = adapter.exposeCreateSubagentToolUseBlock(
        state,
        toolCall,
        'parent-tool-1',
      );

      expect(block).toMatchObject({
        type: 'tool_use',
        id: 'tool-1',
        name: 'test_tool',
        input: { param: 'value' },
      });
      expect(state.blocks[index]).toBe(block);
      expect(state.openBlocks.has(index)).toBe(true);
    });
  });

  // 【補足】サブエージェント用エラー result の形（subtype='error_during_execution'、usage は 0）を確認する。
  describe('buildSubagentErrorResult', () => {
    it('should build subagent error result', () => {
      const errorResult = adapter.exposeBuildSubagentErrorResult(
        'Error message',
        3,
      );

      expect(errorResult.type).toBe('result');
      expect(errorResult.is_error).toBe(true);
      expect(errorResult.subtype).toBe('error_during_execution');
      expect(errorResult.error?.message).toBe('Error message');
      expect(errorResult.num_turns).toBe(3);
      expect(errorResult.usage).toEqual({
        input_tokens: 0,
        output_tokens: 0,
      });
    });
  });

  // 【補足】セッション ID とモデル名が Config から取得されることを確認する。
  describe('getSessionId and getModel', () => {
    it('should return session ID from config', () => {
      expect(adapter.getSessionId()).toBe('test-session-id');
      expect(mockConfig.getSessionId).toHaveBeenCalled();
    });

    it('should return model from config', () => {
      expect(adapter.getModel()).toBe('test-model');
      expect(mockConfig.getModel).toHaveBeenCalled();
    });
  });

  // 【補足】BaseJsonOutputAdapter.ts から export されている純粋関数（状態を持たない変換関数）のテスト。
  describe('helper functions', () => {
    // 【補足】Gemini の Part 配列を SDK 形式の ContentBlock 配列に変換する関数。
    // 連続する text は区切りなしで 1 ブロックに連結し、functionResponse は output を取り出してテキスト化し、
    // それ以外（functionCall 等）は JSON 文字列にしてテキストに含める。
    describe('partsToContentBlock', () => {
      it('should convert text parts to TextBlock array', () => {
        const parts: Part[] = [{ text: 'Hello' }, { text: ' World' }];

        const result = partsToContentBlock(parts);

        expect(result).toHaveLength(1);
        expect(result[0]).toEqual({
          type: 'text',
          text: 'Hello World',
        });
      });

      it('should handle functionResponse parts by extracting output', () => {
        const parts: Part[] = [
          { text: 'Result: ' },
          {
            functionResponse: {
              name: 'test',
              response: { output: 'function output' },
            },
          },
        ];

        const result = partsToContentBlock(parts);

        expect(result).toHaveLength(1);
        expect(result[0].type).toBe('text');
        if (result[0].type === 'text') {
          expect(result[0].text).toBe('Result: function output');
        }
      });

      it('should handle non-text parts by converting to JSON string', () => {
        const parts: Part[] = [
          { text: 'Hello' },
          { functionCall: { name: 'test' } },
        ];

        const result = partsToContentBlock(parts);

        expect(result.length).toBeGreaterThan(0);
        const textBlock = result.find((block) => block.type === 'text');
        expect(textBlock).toBeDefined();
        if (textBlock && textBlock.type === 'text') {
          expect(textBlock.text).toContain('Hello');
          expect(textBlock.text).toContain('functionCall');
        }
      });

      it('should handle empty array', () => {
        const result = partsToContentBlock([]);

        expect(result).toEqual([]);
      });

      it('should merge consecutive text parts into single block', () => {
        const parts: Part[] = [
          { text: 'Part 1' },
          { text: 'Part 2' },
          { text: 'Part 3' },
        ];

        const result = partsToContentBlock(parts);

        expect(result).toHaveLength(1);
        expect(result[0]).toEqual({
          type: 'text',
          text: 'Part 1Part 2Part 3',
        });
      });
    });

    // 【補足】Part 配列を 1 つの文字列にする関数。text 以外の Part も JSON 文字列として含める。
    describe('partsToString', () => {
      it('should convert text parts to string', () => {
        const parts: Part[] = [{ text: 'Hello' }, { text: ' World' }];

        const result = partsToString(parts);

        expect(result).toBe('Hello World');
      });

      it('should handle non-text parts', () => {
        const parts: Part[] = [
          { text: 'Hello' },
          { functionCall: { name: 'test' } },
        ];

        const result = partsToString(parts);

        expect(result).toContain('Hello');
        expect(result).toContain('functionCall');
      });

      it('should handle empty array', () => {
        const result = partsToString([]);

        expect(result).toBe('');
      });
    });

    // 【補足】ツール実行結果（ToolCallResponseInfo）から tool_result の content に入れる文字列を選ぶ関数。
    // 優先順位の概要（テストから読み取れる範囲）:
    //   1. エラーがあればエラー文（responseParts 内のより詳しいエラーがあればそちらを優先）
    //   2. 空白でない resultDisplay（表示用文字列）
    //   3. responseParts（LLM に返した functionResponse）の内容
    //   4. 何も無ければ undefined（content キーを省略）
    // 特殊な表示（mcp_app、vision_bridge_notice）は専用の文字列に変換する。
    describe('toolResultContent', () => {
      it('should extract content from resultDisplay', () => {
        const response = {
          callId: 'tool-1',
          resultDisplay: 'Tool result',
          responseParts: [],
          error: undefined,
          errorType: undefined,
        };

        const result = toolResultContent(response);

        expect(result).toBe('Tool result');
      });

      // 【補足】MCP Apps（HTML の UI を返す MCP ツール）の表示は HTML ではなく fallbackText（テキストの代替表現）を使う。
      it('maps mcp_app displays to fallbackText', () => {
        const response = {
          callId: 'app-1',
          resultDisplay: {
            type: 'mcp_app' as const,
            serverName: 'demo',
            resourceUri: 'ui://demo/dashboard',
            html: '<main>Revenue</main>',
            toolResult: {
              content: [{ type: 'text', text: 'Dashboard ready' }],
            },
            toolArguments: {},
            fallbackText: 'Dashboard ready',
          },
          responseParts: [
            {
              functionResponse: {
                response: {},
              },
            },
          ],
          error: undefined,
          errorType: undefined,
        };

        expect(toolResultContent(response)).toBe('Dashboard ready');
      });

      // 【補足】ビジョンブリッジ（画像/PDF を別の視覚モデルでテキスト化する仕組み）を使った場合、
      // 「要約 → どのモデル/外部サービスで変換したかの開示文 → ツール出力本体」の順に改行で連結されることを確認する。
      // 外部サービスにデータを送ったことを利用者に必ず伝えるため、開示文は省略されない。
      it('includes the vision bridge disclosure with tool content', () => {
        const response = {
          callId: 'pdf-success',
          resultDisplay: {
            type: 'vision_bridge_notice' as const,
            summary: 'Transcribed PDF pages 20-23; remaining pages 24-25',
            notice:
              'Converted 4 images via qwen3-vl-plus (dashscope.aliyuncs.com).',
          },
          responseParts: [
            {
              functionResponse: {
                response: { output: 'Page 20: transcribed content' },
              },
            },
          ],
          error: undefined,
          errorType: undefined,
        };

        expect(toolResultContent(response)).toBe(
          'Transcribed PDF pages 20-23; remaining pages 24-25\n' +
            'Converted 4 images via qwen3-vl-plus (dashscope.aliyuncs.com).\n' +
            'Page 20: transcribed content',
        );
      });

      // 【補足】結果に visionBridgeNotice が付いている場合は、注記を先頭に付けた上で resultDisplay を残す（置き換えない）。
      it('includes a tool-result vision notice without replacing content', () => {
        const response = {
          callId: 'image-tool',
          resultDisplay: 'captured screen',
          visionBridgeNotice:
            'Converted 1 image via qwen3-vl-plus (dashscope.aliyuncs.com).',
          responseParts: [
            {
              functionResponse: {
                response: { output: 'Screen says READY' },
              },
            },
          ],
          error: undefined,
          errorType: undefined,
        };

        expect(toolResultContent(response)).toBe(
          'Converted 1 image via qwen3-vl-plus (dashscope.aliyuncs.com).\n' +
            'captured screen',
        );
      });

      // 【補足】ビジョンブリッジ使用時にツールがエラーになった場合、部分的な出力ではなく「要約 + 開示文 + エラー文」を返す。
      it('prefers a top-level tool error over content with a vision bridge disclosure', () => {
        const response = {
          callId: 'pdf-failure',
          resultDisplay: {
            type: 'vision_bridge_notice' as const,
            summary: 'Failed to read PDF after rendering pages 20-23',
            notice: 'Vision bridge (qwen3-vl-plus) failed.',
          },
          responseParts: [
            {
              functionResponse: {
                response: { output: 'Partial transcription' },
              },
            },
          ],
          error: new Error('No extractable text layer.'),
          errorType: undefined,
        };

        expect(toolResultContent(response)).toBe(
          'Failed to read PDF after rendering pages 20-23\n' +
            'Vision bridge (qwen3-vl-plus) failed.\n' +
            'No extractable text layer.',
        );
      });

      // 【補足】エラーが response.error ではなく responseParts 内の functionResponse.response.error にある場合も同様にエラー文を優先する。
      it('prefers an embedded tool error over content with a vision bridge disclosure', () => {
        const response = {
          callId: 'pdf-failure',
          resultDisplay: {
            type: 'vision_bridge_notice' as const,
            summary: 'Failed to read PDF after rendering pages 20-23',
            notice: 'Vision bridge (qwen3-vl-plus) failed.',
          },
          responseParts: [
            {
              functionResponse: {
                response: { output: 'Partial transcription' },
              },
            },
            {
              functionResponse: {
                response: { error: 'No extractable text layer.' },
              },
            },
          ],
          error: undefined,
          errorType: undefined,
        };

        expect(toolResultContent(response)).toBe(
          'Failed to read PDF after rendering pages 20-23\n' +
            'Vision bridge (qwen3-vl-plus) failed.\n' +
            'No extractable text layer.',
        );
      });

      // 【補足】resultDisplay が無い場合は responseParts から内容を取り出す。
      it('should extract content from responseParts', () => {
        const response = {
          callId: 'tool-1',
          resultDisplay: undefined,
          responseParts: [{ text: 'Result' }],
          error: undefined,
          errorType: undefined,
        };

        const result = toolResultContent(response);

        expect(result).toBeTruthy();
      });

      // 【補足】エラーのみの場合はエラーメッセージが content になる。
      it('should extract error message', () => {
        const response = {
          callId: 'tool-1',
          resultDisplay: undefined,
          responseParts: [],
          error: new Error('Tool failed'),
          errorType: undefined,
        };

        const result = toolResultContent(response);

        expect(result).toBe('Tool failed');
      });

      // 【補足】例: シェルのタイムアウト。Error オブジェクトは要約（'Command timed out.'）だけだが、
      // responseParts 側には部分出力付きの詳しいエラーがあるので、そちらを採用する。
      it('prefers detailed response error over the operational summary', () => {
        const response = {
          callId: 'tool-1',
          resultDisplay: 'partial output',
          responseParts: [
            {
              functionResponse: {
                id: 'tool-1',
                name: 'shell',
                response: {
                  error: 'Command timed out.\npartial output',
                },
              },
            },
          ],
          error: new Error('Command timed out.'),
          errorType: undefined,
        };

        expect(toolResultContent(response)).toBe(
          'Command timed out.\npartial output',
        );
      });

      // 【補足】何も内容が無ければ undefined を返す（呼び出し側は content キーを省略する）。
      it('should return undefined if no content', () => {
        const response = {
          callId: 'tool-1',
          resultDisplay: undefined,
          responseParts: [],
          error: undefined,
          errorType: undefined,
        };

        const result = toolResultContent(response);

        expect(result).toBeUndefined();
      });

      // 【補足】空白だけの resultDisplay は無視し、responseParts の内容にフォールバックする。
      it('should ignore empty resultDisplay', () => {
        const response = {
          callId: 'tool-1',
          resultDisplay: '   ',
          responseParts: [{ text: 'Result' }],
          error: undefined,
          errorType: undefined,
        };

        const result = toolResultContent(response);

        expect(result).toBeTruthy();
        expect(result).not.toBe('   ');
      });
    });

    // 【補足】ContentBlock 配列から text ブロックの文字列だけを連結して取り出す関数（result メッセージの result 文字列の生成に使う）。
    describe('extractTextFromBlocks', () => {
      it('should extract text from text blocks', () => {
        const blocks: ContentBlock[] = [
          { type: 'text', text: 'Hello' },
          { type: 'text', text: ' World' },
        ];

        const result = extractTextFromBlocks(blocks);

        expect(result).toBe('Hello World');
      });

      it('should ignore non-text blocks', () => {
        const blocks: ContentBlock[] = [
          { type: 'text', text: 'Hello' },
          { type: 'tool_use', id: 'tool-1', name: 'test', input: {} },
        ];

        const result = extractTextFromBlocks(blocks);

        expect(result).toBe('Hello');
      });

      it('should handle empty array', () => {
        const result = extractTextFromBlocks([]);

        expect(result).toBe('');
      });

      it('should handle array with no text blocks', () => {
        const blocks: ContentBlock[] = [
          { type: 'tool_use', id: 'tool-1', name: 'test', input: {} },
        ];

        const result = extractTextFromBlocks(blocks);

        expect(result).toBe('');
      });
    });

    // 【補足】result メッセージ用の拡張 usage の初期値（入出力トークン 0）を作る関数。
    describe('createExtendedUsage', () => {
      it('should create extended usage with default values', () => {
        const usage = createExtendedUsage();

        expect(usage).toEqual({
          input_tokens: 0,
          output_tokens: 0,
        });
      });
    });
  });
});
