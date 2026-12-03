/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: JsonOutputAdapter（`--output-format json` / `text` 用の非ストリーミング出力アダプター）の単体テスト。
// JsonOutputAdapter は実行中のメッセージ（system / user / assistant / tool_result）を配列に溜め、
// emitResult() の時点で 1 つの JSON 配列として stdout に書き出す（text 形式なら最終回答の文字列だけ）。
// 生成元は packages/cli/src/nonInteractiveCli.ts の runNonInteractive。ここが壊れると、
// `qwen -p "..." --output-format json` の出力を解析するスクリプトや CI が誤動作する。
// 主な検証内容:
//   1. LLM ストリームイベント（Content / Thought / ToolCallRequest / Finished）→ コンテンツブロックへの変換
//   2. 種類の違うブロックは別々の assistant メッセージに分割されること
//   3. result メッセージの中身（成功/エラー、usage、stats、summary）と text モード時の stdout / stderr 出力
//   4. 巨大なツール結果が 64 KiB の上限内に切り詰められること
// 【補足】テストは process.stdout.write を spy して実出力を止め、書かれた文字列を JSON.parse して検証する。
import { Buffer } from 'node:buffer';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { Config, ServerLlmStreamEvent } from '@qwen-code/qwen-code-core';
import { LlmEventType, OutputFormat } from '@qwen-code/qwen-code-core';
import type { Part } from '@google/genai';
import { JsonOutputAdapter } from './JsonOutputAdapter.js';
import {
  HEADLESS_TOOL_RESULT_TEXT_JSON_BYTE_BUDGET,
  HEADLESS_TOOL_RESULT_TEXT_TRUNCATION_MARKER,
} from './headless-tool-result-text-projection.js';

// 【補足】アダプターが使う Config のメソッド（セッション ID / モデル名 / 出力形式）だけを持つ最小モック。
// getOutputFormat は既定で 'json'。text モードのテストでは vi.mocked(...).mockReturnValue で上書きする。
function createMockConfig(): Config {
  return {
    getSessionId: vi.fn().mockReturnValue('test-session-id'),
    getModel: vi.fn().mockReturnValue('test-model'),
    getOutputFormat: vi.fn().mockReturnValue('json'),
  } as unknown as Config;
}

describe('JsonOutputAdapter', () => {
  let adapter: JsonOutputAdapter;
  let mockConfig: Config;
  // 【補足】各テストの前に新しいアダプターと stdout の spy を作り、後で spy を元に戻す（テスト間で状態を共有しない）。
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let stdoutWriteSpy: any;

  beforeEach(() => {
    mockConfig = createMockConfig();
    adapter = new JsonOutputAdapter(mockConfig);
    stdoutWriteSpy = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation(() => true);
  });

  afterEach(() => {
    stdoutWriteSpy.mockRestore();
  });

  // 【補足】startAssistantMessage を続けて呼んでも壊れない（前の状態をリセットして新しいメッセージを始める）ことを確認する。
  describe('startAssistantMessage', () => {
    it('should reset state for new message', () => {
      adapter.startAssistantMessage();
      adapter.startAssistantMessage(); // Start second message （2 つ目のメッセージを開始）
      // Should not throw
      // （例外を投げないこと）
      expect(() => adapter.finalizeAssistantMessage()).not.toThrow();
    });
  });

  // 【補足】LLM のストリームイベント（ServerLlmStreamEvent）を受け取り、組み立て中の assistant メッセージに
  // 正しいコンテンツブロックとして反映されることを検証する。各テストの前に startAssistantMessage で開始しておく。
  describe('processEvent', () => {
    beforeEach(() => {
      adapter.startAssistantMessage();
    });

    // 【補足】連続する Content イベント（テキストの断片）は 1 つの text ブロックに連結される（"Hello" + " World"）。
    it('should append text content from Content events', () => {
      const event: ServerLlmStreamEvent = {
        type: LlmEventType.Content,
        value: 'Hello',
      };
      adapter.processEvent(event);

      const event2: ServerLlmStreamEvent = {
        type: LlmEventType.Content,
        value: ' World',
      };
      adapter.processEvent(event2);

      const message = adapter.finalizeAssistantMessage();
      expect(message.message.content).toHaveLength(1);
      expect(message.message.content[0]).toMatchObject({
        type: 'text',
        text: 'Hello World',
      });
    });

    // 【補足】Citation（引用元情報）イベントの文字列もテキストとして本文に追記される。
    it('should append citation content from Citation events', () => {
      const event: ServerLlmStreamEvent = {
        type: LlmEventType.Citation,
        value: 'Citation text',
      };
      adapter.processEvent(event);

      const message = adapter.finalizeAssistantMessage();
      expect(message.message.content[0]).toMatchObject({
        type: 'text',
        text: expect.stringContaining('Citation text'),
      });
    });

    // 【補足】Citation の値が文字列でない不正なイベントは無視され、ブロックが作られないことを確認する（防御的処理）。
    it('should ignore non-string citation values', () => {
      const event: ServerLlmStreamEvent = {
        type: LlmEventType.Citation,
        value: 123,
      } as unknown as ServerLlmStreamEvent;
      adapter.processEvent(event);

      const message = adapter.finalizeAssistantMessage();
      expect(message.message.content).toHaveLength(0);
    });

    // 【補足】Thought（モデルの思考過程）イベントは thinking ブロックになり、本文は「subject: description」、
    // signature には subject が入る。
    it('should append thinking from Thought events', () => {
      const event: ServerLlmStreamEvent = {
        type: LlmEventType.Thought,
        value: {
          subject: 'Planning',
          description: 'Thinking about the task',
        },
      };
      adapter.processEvent(event);

      const message = adapter.finalizeAssistantMessage();
      expect(message.message.content).toHaveLength(1);
      expect(message.message.content[0]).toMatchObject({
        type: 'thinking',
        thinking: 'Planning: Thinking about the task',
        signature: 'Planning',
      });
    });

    // 【補足】description が空でも thinking ブロックが作られ、signature に subject が入ることを確認する。
    it('should handle thinking with only subject', () => {
      const event: ServerLlmStreamEvent = {
        type: LlmEventType.Thought,
        value: {
          subject: 'Planning',
          description: '',
        },
      };
      adapter.processEvent(event);

      const message = adapter.finalizeAssistantMessage();
      expect(message.message.content[0]).toMatchObject({
        type: 'thinking',
        signature: 'Planning',
      });
    });

    // 【補足】ToolCallRequest（モデルからのツール呼び出し要求）は tool_use ブロックになり、
    // callId → id、name → name、args → input に対応付けられる。
    it('should append tool use from ToolCallRequest events', () => {
      const event: ServerLlmStreamEvent = {
        type: LlmEventType.ToolCallRequest,
        value: {
          callId: 'tool-call-1',
          name: 'test_tool',
          args: { param1: 'value1' },
          isClientInitiated: false,
          prompt_id: 'prompt-1',
        },
      };
      adapter.processEvent(event);

      const message = adapter.finalizeAssistantMessage();
      expect(message.message.content).toHaveLength(1);
      expect(message.message.content[0]).toMatchObject({
        type: 'tool_use',
        id: 'tool-call-1',
        name: 'test_tool',
        input: { param1: 'value1' },
      });
    });

    // 【補足】以下 4 テストは stop_reason の決まり方を検証する。tool_use ブロックだけのメッセージは
    // 「ツール呼び出しのために止まった」ことを示す 'tool_use' に、text / thinking を含む場合は null になる。
    // SDK 側は stop_reason を見て「ツール実行待ちか」を判断するため、この値の取り違えは致命的。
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

    // 【補足】Finished イベントの usageMetadata（Gemini 形式: promptTokenCount 等）が、
    // SDK 形式の usage（input_tokens / output_tokens / cache_read_input_tokens / total_tokens）に変換されることを確認する。
    it('should update usage from Finished event', () => {
      const usageMetadata = {
        promptTokenCount: 100,
        candidatesTokenCount: 50,
        cachedContentTokenCount: 10,
        totalTokenCount: 160,
      };
      const event: ServerLlmStreamEvent = {
        type: LlmEventType.Finished,
        value: {
          reason: undefined,
          usageMetadata,
        },
      };
      adapter.processEvent(event);

      const message = adapter.finalizeAssistantMessage();
      expect(message.message.usage).toMatchObject({
        input_tokens: 100,
        output_tokens: 50,
        cache_read_input_tokens: 10,
        total_tokens: 160,
      });
    });

    it('should finalize pending blocks on Finished event', () => {
      // Add some text first
      // （まずテキストを追加しておく）
      adapter.processEvent({
        type: LlmEventType.Content,
        value: 'Some text',
      });

      const event: ServerLlmStreamEvent = {
        type: LlmEventType.Finished,
        value: { reason: undefined, usageMetadata: undefined },
      };
      adapter.processEvent(event);

      // Should not throw when finalizing
      // （確定時に例外を投げないこと。Finished で未完了ブロックが閉じられていても finalize できる）
      expect(() => adapter.finalizeAssistantMessage()).not.toThrow();
    });

    // 【補足】確定（finalize）後に届いたイベントは無視され、確定済みメッセージの内容が変わらないことを確認する（二重出力・改変の防止）。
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

  // 【補足】組み立て中の assistant メッセージを確定して CLIAssistantMessage を返す処理を検証する。
  describe('finalizeAssistantMessage', () => {
    beforeEach(() => {
      adapter.startAssistantMessage();
    });

    // 【補足】確定したメッセージに type / uuid / session_id / parent_tool_use_id（メインエージェントなので null）/
    // role / model / content が正しく入ることを確認する。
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

    // 【補足】finalize を 2 回呼んでも同じ内容が返る（冪等である）ことを確認する。
    it('should return same message on subsequent calls', () => {
      adapter.processEvent({
        type: LlmEventType.Content,
        value: 'Test',
      });

      const message1 = adapter.finalizeAssistantMessage();
      const message2 = adapter.finalizeAssistantMessage();

      expect(message1).toEqual(message2);
    });

    // 【補足】重要な制約の検証: 1 つの assistant メッセージには 1 種類のブロックしか入れない。
    // text の後に thinking が来たら、text のメッセージを先に確定して別メッセージにする。
    // private な messages 配列を `as unknown as {...}` で覗き、assistant メッセージが 2 件あり、
    // それぞれのブロック種別が 1 種類以下であることを確かめている。
    // filter 内の `(msg): msg is {...} => ...` は型ガード（戻り値が true なら msg をその型として扱える TypeScript の構文）。
    it('should split different block types into separate assistant messages', () => {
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

      const storedMessages = (adapter as unknown as { messages: unknown[] })
        .messages;
      const assistantMessages = storedMessages.filter(
        (
          msg,
        ): msg is {
          type: string;
          message: { content: Array<{ type: string }> };
        } => {
          if (
            typeof msg !== 'object' ||
            msg === null ||
            !('type' in msg) ||
            (msg as { type?: string }).type !== 'assistant' ||
            !('message' in msg)
          ) {
            return false;
          }
          const message = (msg as { message?: unknown }).message;
          return (
            typeof message === 'object' &&
            message !== null &&
            'content' in message &&
            Array.isArray((message as { content?: unknown }).content)
          );
        },
      );

      expect(assistantMessages).toHaveLength(2);
      for (const assistant of assistantMessages) {
        const uniqueTypes = new Set(
          assistant.message.content.map((block) => block.type),
        );
        expect(uniqueTypes.size).toBeLessThanOrEqual(1);
      }
    });

    // 【補足】startAssistantMessage を呼ばずに finalize すると 'Message not started' で例外になる（呼び出し順の誤りを早期に検出）。
    it('should throw if message not started', () => {
      adapter = new JsonOutputAdapter(mockConfig);
      expect(() => adapter.finalizeAssistantMessage()).toThrow(
        'Message not started',
      );
    });
  });

  // 【補足】実行の最後に呼ばれ、result メッセージを作って出力する emitResult を検証する。
  // 各テストの前に 'Response text' という assistant メッセージを 1 つ確定させておき、
  // result 文字列がそこから取り出されることを前提にしている。
  describe('emitResult', () => {
    beforeEach(() => {
      adapter.startAssistantMessage();
      adapter.processEvent({
        type: LlmEventType.Content,
        value: 'Response text',
      });
      adapter.finalizeAssistantMessage();
    });

    // 【補足】json モードでは stdout への 1 回の書き込みが JSON 配列であり、その中の result メッセージに
    // is_error=false、subtype='success'、result（直近の assistant テキスト）、duration_ms、num_turns が入る。
    it('should emit success result as JSON array', () => {
      adapter.emitResult({
        isError: false,
        durationMs: 1000,
        apiDurationMs: 800,
        numTurns: 1,
      });

      expect(stdoutWriteSpy).toHaveBeenCalled();
      const output = stdoutWriteSpy.mock.calls[0][0] as string;
      const parsed = JSON.parse(output);

      expect(Array.isArray(parsed)).toBe(true);
      const resultMessage = parsed.find(
        (msg: unknown) =>
          typeof msg === 'object' &&
          msg !== null &&
          'type' in msg &&
          msg.type === 'result',
      );

      expect(resultMessage).toBeDefined();
      expect(resultMessage.is_error).toBe(false);
      expect(resultMessage.subtype).toBe('success');
      expect(resultMessage.result).toBe('Response text');
      expect(resultMessage.duration_ms).toBe(1000);
      expect(resultMessage.num_turns).toBe(1);
    });

    // 【補足】text モード（--output-format text）では JSON ではなく最終回答の文字列 + 改行だけを stdout に出す。
    it('should emit success result as text to stdout in text mode', () => {
      vi.mocked(mockConfig.getOutputFormat).mockReturnValue(OutputFormat.TEXT);

      adapter.emitResult({
        isError: false,
        durationMs: 1000,
        apiDurationMs: 800,
        numTurns: 1,
      });

      expect(stdoutWriteSpy).toHaveBeenCalled();
      const output = stdoutWriteSpy.mock.calls[0][0] as string;
      expect(output).toBe('Response text\n');
    });

    // 【補足】text モードでエラーの場合は stdout ではなく stderr にエラーメッセージを書く（シェルで出力を分けられるように）。
    // stderr の spy はこのテスト内で作成・復元している。
    it('should emit error result to stderr in text mode', () => {
      const stderrWriteSpy = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation(() => true);
      vi.mocked(mockConfig.getOutputFormat).mockReturnValue(OutputFormat.TEXT);

      adapter.emitResult({
        isError: true,
        errorMessage: 'Test error message',
        durationMs: 500,
        apiDurationMs: 300,
        numTurns: 1,
      });

      expect(stderrWriteSpy).toHaveBeenCalled();
      const output = stderrWriteSpy.mock.calls[0][0] as string;
      expect(output).toBe('Test error message\n');

      stderrWriteSpy.mockRestore();
    });

    // 【補足】summary を渡すと、assistant のテキストではなく summary が最終結果として出力される。
    it('should use custom summary in text mode', () => {
      vi.mocked(mockConfig.getOutputFormat).mockReturnValue(OutputFormat.TEXT);

      adapter.emitResult({
        isError: false,
        summary: 'Custom summary text',
        durationMs: 1000,
        apiDurationMs: 800,
        numTurns: 1,
      });

      expect(stdoutWriteSpy).toHaveBeenCalled();
      const output = stdoutWriteSpy.mock.calls[0][0] as string;
      expect(output).toBe('Custom summary text\n');
    });

    // 【補足】errorMessage を渡さないエラーでも、空行ではなく既定の 'Unknown error' が出ることを確認する。
    it('should handle empty error message in text mode', () => {
      const stderrWriteSpy = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation(() => true);
      vi.mocked(mockConfig.getOutputFormat).mockReturnValue(OutputFormat.TEXT);

      adapter.emitResult({
        isError: true,
        durationMs: 500,
        apiDurationMs: 300,
        numTurns: 1,
      });

      expect(stderrWriteSpy).toHaveBeenCalled();
      const output = stderrWriteSpy.mock.calls[0][0] as string;
      // When no errorMessage is provided, the default 'Unknown error' is used
      // （errorMessage が与えられない場合は既定値 'Unknown error' が使われる）
      expect(output).toBe('Unknown error\n');

      stderrWriteSpy.mockRestore();
    });

    // 【補足】json モードのエラー時は is_error=true、subtype='error_during_execution'、error.message にメッセージが入る。
    it('should emit error result', () => {
      adapter.emitResult({
        isError: true,
        errorMessage: 'Test error',
        durationMs: 500,
        apiDurationMs: 300,
        numTurns: 1,
      });

      const output = stdoutWriteSpy.mock.calls[0][0] as string;
      const parsed = JSON.parse(output);
      const resultMessage = parsed.find(
        (msg: unknown) =>
          typeof msg === 'object' &&
          msg !== null &&
          'type' in msg &&
          msg.type === 'result',
      );

      expect(resultMessage.is_error).toBe(true);
      expect(resultMessage.subtype).toBe('error_during_execution');
      expect(resultMessage.error?.message).toBe('Test error');
    });

    // 【補足】json モードでも summary が assistant テキストより優先されて result に入る。
    it('should use provided summary over extracted text', () => {
      adapter.emitResult({
        isError: false,
        summary: 'Custom summary',
        durationMs: 1000,
        apiDurationMs: 800,
        numTurns: 1,
      });

      const output = stdoutWriteSpy.mock.calls[0][0] as string;
      const parsed = JSON.parse(output);
      const resultMessage = parsed.find(
        (msg: unknown) =>
          typeof msg === 'object' &&
          msg !== null &&
          'type' in msg &&
          msg.type === 'result',
      );

      expect(resultMessage.result).toBe('Custom summary');
    });

    // 【補足】渡した usage（トークン使用量の合計）がそのまま result メッセージに載ることを確認する。
    it('should include usage information', () => {
      const usage = {
        input_tokens: 100,
        output_tokens: 50,
        total_tokens: 150,
      };

      adapter.emitResult({
        isError: false,
        usage,
        durationMs: 1000,
        apiDurationMs: 800,
        numTurns: 1,
      });

      const output = stdoutWriteSpy.mock.calls[0][0] as string;
      const parsed = JSON.parse(output);
      const resultMessage = parsed.find(
        (msg: unknown) =>
          typeof msg === 'object' &&
          msg !== null &&
          'type' in msg &&
          msg.type === 'result',
      );

      expect(resultMessage.usage).toEqual(usage);
    });

    // 【補足】セッション統計（SessionMetrics: ツール呼び出し回数、承認/拒否の内訳、変更行数など）がそのまま result に載ることを確認する。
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

      adapter.emitResult({
        isError: false,
        stats,
        durationMs: 1000,
        apiDurationMs: 800,
        numTurns: 1,
      });

      const output = stdoutWriteSpy.mock.calls[0][0] as string;
      const parsed = JSON.parse(output);
      const resultMessage = parsed.find(
        (msg: unknown) =>
          typeof msg === 'object' &&
          msg !== null &&
          'type' in msg &&
          msg.type === 'result',
      );

      expect(resultMessage.stats).toEqual(stats);
    });
  });

  // 【補足】ユーザー入力（Gemini 形式の Part 配列）が SDK 形式の user メッセージに変換されて溜められることを検証する。
  describe('emitUserMessage', () => {
    // 【補足】{ text } の Part が { type: 'text', text } のコンテンツブロックに変換されることを確認する。
    it('should add user message to collection', () => {
      const parts: Part[] = [{ text: 'Hello user' }];
      adapter.emitUserMessage(parts);

      adapter.emitResult({
        isError: false,
        durationMs: 1000,
        apiDurationMs: 800,
        numTurns: 1,
      });

      const output = stdoutWriteSpy.mock.calls[0][0] as string;
      const parsed = JSON.parse(output);
      const userMessage = parsed.find(
        (msg: unknown) =>
          typeof msg === 'object' &&
          msg !== null &&
          'type' in msg &&
          msg.type === 'user',
      );

      expect(userMessage).toBeDefined();
      expect(Array.isArray(userMessage.message.content)).toBe(true);
      if (Array.isArray(userMessage.message.content)) {
        expect(userMessage.message.content).toHaveLength(1);
        expect(userMessage.message.content[0]).toEqual({
          type: 'text',
          text: 'Hello user',
        });
      }
    });

    // 【補足】parent_tool_use_id を省略した場合に null になることを確認する（メインエージェント宛てのメッセージ）。
    it('should handle parent_tool_use_id', () => {
      const parts: Part[] = [{ text: 'Tool response' }];
      adapter.emitUserMessage(parts);

      adapter.emitResult({
        isError: false,
        durationMs: 1000,
        apiDurationMs: 800,
        numTurns: 1,
      });

      const output = stdoutWriteSpy.mock.calls[0][0] as string;
      const parsed = JSON.parse(output);
      const userMessage = parsed.find(
        (msg: unknown) =>
          typeof msg === 'object' &&
          msg !== null &&
          'type' in msg &&
          msg.type === 'user',
      );

      // emitUserMessage currently sets parent_tool_use_id to null
      // （emitUserMessage は現状 parent_tool_use_id を null に設定する）
      expect(userMessage.parent_tool_use_id).toBeNull();
    });
  });

  // 【補足】ツールの実行結果が user メッセージ内の tool_result ブロックとして出力されることを検証する
  // （Anthropic 形式の API と同様、ツール結果は「ユーザー側の発話」として扱われる）。
  describe('emitToolResult', () => {
    // 【補足】resultDisplay の文字列が content に入り、tool_use_id にリクエストの callId、is_error=false が設定される。
    // find のコールバックは長い型ガードで「content[0] が tool_result の user メッセージ」を探している。
    it('should emit tool result message', () => {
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

      adapter.emitResult({
        isError: false,
        durationMs: 1000,
        apiDurationMs: 800,
        numTurns: 1,
      });

      const output = stdoutWriteSpy.mock.calls[0][0] as string;
      const parsed = JSON.parse(output);
      const toolResult = parsed.find(
        (
          msg: unknown,
        ): msg is { type: 'user'; message: { content: unknown[] } } =>
          typeof msg === 'object' &&
          msg !== null &&
          'type' in msg &&
          msg.type === 'user' &&
          'message' in msg &&
          typeof msg.message === 'object' &&
          msg.message !== null &&
          'content' in msg.message &&
          Array.isArray(msg.message.content) &&
          msg.message.content[0] &&
          typeof msg.message.content[0] === 'object' &&
          'type' in msg.message.content[0] &&
          msg.message.content[0].type === 'tool_result',
      );

      expect(toolResult).toBeDefined();
      const block = toolResult.message.content[0] as {
        type: 'tool_result';
        tool_use_id: string;
        content?: string;
        is_error?: boolean;
      };
      expect(block).toMatchObject({
        type: 'tool_result',
        tool_use_id: 'tool-1',
        content: 'Tool executed successfully',
        is_error: false,
      });
    });

    // 【補足】response.error が設定されていれば is_error=true になることを確認する（モデル/SDK がツール失敗を判別するため）。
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

      adapter.emitResult({
        isError: false,
        durationMs: 1000,
        apiDurationMs: 800,
        numTurns: 1,
      });

      const output = stdoutWriteSpy.mock.calls[0][0] as string;
      const parsed = JSON.parse(output);
      const toolResult = parsed.find(
        (
          msg: unknown,
        ): msg is { type: 'user'; message: { content: unknown[] } } =>
          typeof msg === 'object' &&
          msg !== null &&
          'type' in msg &&
          msg.type === 'user' &&
          'message' in msg &&
          typeof msg.message === 'object' &&
          msg.message !== null &&
          'content' in msg.message &&
          Array.isArray(msg.message.content),
      );

      const block = toolResult.message.content[0] as {
        is_error?: boolean;
      };
      expect(block.is_error).toBe(true);
    });

    // 【補足】約 100KB のツール出力でも、JSON エンコード後のバイト数が上限（HEADLESS_TOOL_RESULT_TEXT_JSON_BYTE_BUDGET = 64 KiB）
    // 以下に切り詰められ、切り詰めマーカーが含まれることを確認する。
    // 巨大な出力をそのまま出すと SDK 側のパーサーやパイプを圧迫するため（headless-tool-result-text-projection.ts 参照）。
    it('serializes a bounded tool result in JSON output', () => {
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
      adapter.emitResult({
        isError: false,
        durationMs: 1000,
        apiDurationMs: 800,
        numTurns: 1,
      });

      const parsed = JSON.parse(stdoutWriteSpy.mock.calls[0][0] as string);
      const user = parsed.find(
        (message: { type?: string }) => message.type === 'user',
      );
      const content = user.message.content[0].content as string;

      expect(
        Buffer.byteLength(JSON.stringify(content), 'utf8'),
      ).toBeLessThanOrEqual(HEADLESS_TOOL_RESULT_TEXT_JSON_BYTE_BUDGET);
      expect(content).toContain(HEADLESS_TOOL_RESULT_TEXT_TRUNCATION_MARKER);
      expect(content).not.toBe(display);
    });

    // 【補足】text モードでも、内部に溜めておく tool_result は切り詰め済みのプレビューだけになる（メモリ節約）ことと、
    // 最終的に stdout に出るのは assistant の回答 'done' だけで、ツール結果の扱いに影響されないことを確認する。
    it('retains only the bounded preview while text output stays unchanged', () => {
      mockConfig = {
        ...createMockConfig(),
        getOutputFormat: vi.fn().mockReturnValue(OutputFormat.TEXT),
      } as unknown as Config;
      adapter = new JsonOutputAdapter(mockConfig);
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
      adapter.startAssistantMessage();
      adapter.processEvent({ type: LlmEventType.Content, value: 'done' });
      adapter.finalizeAssistantMessage();

      const storedMessages = (
        adapter as unknown as {
          messages: Array<{
            type: string;
            message?: { content?: Array<{ content?: string }> };
          }>;
        }
      ).messages;
      const user = storedMessages.find((message) => message.type === 'user');
      const content = user?.message?.content?.[0]?.content;

      expect(typeof content).toBe('string');
      expect(
        Buffer.byteLength(JSON.stringify(content), 'utf8'),
      ).toBeLessThanOrEqual(HEADLESS_TOOL_RESULT_TEXT_JSON_BYTE_BUDGET);
      expect(content).not.toBe(display);

      adapter.emitResult({
        isError: false,
        durationMs: 1000,
        apiDurationMs: 800,
        numTurns: 1,
      });
      expect(stdoutWriteSpy).toHaveBeenCalledWith('done\n');
    });
  });

  // 【補足】system メッセージ（subtype と任意の data を持つ。例: init、model_fallback）が溜められ出力されることを検証する。
  describe('emitSystemMessage', () => {
    it('should add system message to collection', () => {
      adapter.emitSystemMessage('test_subtype', { data: 'value' });

      adapter.emitResult({
        isError: false,
        durationMs: 1000,
        apiDurationMs: 800,
        numTurns: 1,
      });

      const output = stdoutWriteSpy.mock.calls[0][0] as string;
      const parsed = JSON.parse(output);
      const systemMessage = parsed.find(
        (msg: unknown) =>
          typeof msg === 'object' &&
          msg !== null &&
          'type' in msg &&
          msg.type === 'system',
      );

      expect(systemMessage).toBeDefined();
      expect(systemMessage.subtype).toBe('test_subtype');
      expect(systemMessage.data).toEqual({ data: 'value' });
    });
  });

  // 【補足】セッション ID とモデル名が Config から取得されることを確認する（各メッセージの session_id / model の出どころ）。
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

  // 【補足】system → user → assistant → result の順に呼んだとき、出力配列がその順序を保ち、全種類が含まれることを確認する。
  // JSON 出力の利用者は配列の順序を会話の時系列として読むため。
  describe('multiple messages in collection', () => {
    it('should collect all messages and emit as array', () => {
      adapter.emitSystemMessage('init', {});
      adapter.emitUserMessage([{ text: 'User input' }]);
      adapter.startAssistantMessage();
      adapter.processEvent({
        type: LlmEventType.Content,
        value: 'Assistant response',
      });
      adapter.finalizeAssistantMessage();
      adapter.emitResult({
        isError: false,
        durationMs: 1000,
        apiDurationMs: 800,
        numTurns: 1,
      });

      const output = stdoutWriteSpy.mock.calls[0][0] as string;
      const parsed = JSON.parse(output);

      expect(Array.isArray(parsed)).toBe(true);
      expect(parsed.length).toBeGreaterThanOrEqual(3);
      const systemMsg = parsed[0] as { type?: string };
      const userMsg = parsed[1] as { type?: string };
      expect(systemMsg.type).toBe('system');
      expect(userMsg.type).toBe('user');
      expect(
        parsed.find(
          (msg: unknown) =>
            typeof msg === 'object' &&
            msg !== null &&
            'type' in msg &&
            (msg as { type?: string }).type === 'assistant',
        ),
      ).toBeDefined();
      expect(
        parsed.find(
          (msg: unknown) =>
            typeof msg === 'object' &&
            msg !== null &&
            'type' in msg &&
            (msg as { type?: string }).type === 'result',
        ),
      ).toBeDefined();
    });
  });
});
