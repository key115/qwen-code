/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: query-result-collector.ts の collectQueryResults() を検証するテスト。
// collectQueryResults() は query() の非同期ジェネレーター（AsyncGenerator）を最後まで回し、
// 永続メッセージ（assistant / user）・最終テキスト・トークン使用量・終了情報（Terminal）を集める共有ヘルパー。
// runForkedAgent()（core/forkedAgent.ts）や runSubagent()（agents/run-subagent.ts）から使われる。
import { describe, expect, it, vi } from 'vitest';
import { cloneUsage } from '../protocol/provider/empty-usage.js';
import {
  createAssistantMessage,
  createUserMessage,
} from '../protocol/transcript/conversions.js';
import type { QueryEvent, Terminal } from './query-event.js';
import { collectQueryResults } from './query-result-collector.js';

// 【補足】assistant: 指定テキストのアシスタントメッセージを作るヘルパー（usage は形式を詰め替えた空の使用量）。
function assistant(text: string) {
  return createAssistantMessage({
    messageId: `assistant-${text}`,

    blocks: [{ type: 'text', text }],

    model: 'test-model',
    stopReason: 'end_turn',

    usage: ((value) => ({
      inputTokens: value.input_tokens,
      outputTokens: value.output_tokens,
      cacheReadInputTokens: value.cache_read_input_tokens,
      cacheCreationInputTokens: value.cache_creation_input_tokens,
    }))(cloneUsage()),
  });
}

// 【補足】fakeQuery: 壊れたツール呼び出しからの再試行を模した偽のクエリ。
// `async function*` は非同期ジェネレーター関数で、yield ごとにイベントを 1 件流し、return の値が最終結果になる。
// 1 回目の応答 'malformed' の後に result_text_reset（集めたテキストを捨てる合図）を流し、再試行で 'recovered' を返す。
async function* fakeQuery(): AsyncGenerator<QueryEvent, Terminal> {
  yield { type: 'request_start' };
  yield assistant('malformed');
  yield {
    type: 'result_text_reset',
    reason: 'malformed_tool_use_retry',
  };
  yield { type: 'request_start' };
  yield assistant('recovered');
  return {
    reason: 'end_turn',
    numTurns: 2,
    usage: cloneUsage(),
    durationMs: 1,
  };
}

describe('collectQueryResults', () => {
  // 【補足】isVisibleInTranscriptOnly（画面の会話履歴表示専用）なイベントの扱いを確認する:
  // - アシスタントの再生（replay）イベントは onEvent には転送するが、結果のメッセージ・テキストには含めない（二重計上を防ぐ）
  // - 同じフラグを持つユーザーメッセージは結果に残す
  // - 元のメッセージオブジェクトにはフラグが付かない（スプレッド構文 `{...original}` でコピーしているため）
  // 終了情報（terminal）と使用量がそのまま結果に入ることも確認する。
  it('forwards replay Assistant events without collecting them and preserves transcript-only User messages', async () => {
    const original = assistant('Previous answer.');
    const replay = { ...original, isVisibleInTranscriptOnly: true as const };
    const user = createUserMessage('Next task', {
      isVisibleInTranscriptOnly: true,
    });
    const fresh = assistant('New answer.');
    const terminal: Terminal = {
      reason: 'end_turn',
      numTurns: 1,
      usage: cloneUsage(),
      durationMs: 1,
    };
    async function* stream(): AsyncGenerator<QueryEvent, Terminal> {
      yield original;
      yield replay;
      yield user;
      yield fresh;
      return terminal;
    }
    const onEvent = vi.fn();
    const onMessage = vi.fn();
    const result = await collectQueryResults(stream(), onEvent, onMessage);

    expect(onEvent).toHaveBeenCalledWith(replay);
    expect(result.messages).toEqual([original, user, fresh]);
    expect(result.textContent).toBe('Previous answer.New answer.');
    expect(onMessage.mock.calls.map(([message]) => message)).toEqual([
      original,
      user,
      fresh,
    ]);
    expect(result.terminal).toBe(terminal);
    expect(result.totalUsage).toBe(terminal.usage);
    expect(original).not.toHaveProperty('isVisibleInTranscriptOnly');
  });

  // 【補足】onEvent / onMessage コールバックが例外を投げたら、ジェネレーターを閉じて（finally を実行させて）から
  // 元の例外を呼び出し側へ返すことを確認する。finally 内の後片付けがさらに失敗しても、元の例外が優先される。
  // 閉じないとジェネレーター側のリソース（実行中のリクエストなど）が解放されない。
  it.each(['event', 'message'] as const)(
    'closes the generator on %s callback failure',
    async (kind) => {
      let closed = false;
      const failure = new Error('callback failed');
      async function* stream(): AsyncGenerator<QueryEvent, Terminal> {
        try {
          yield assistant('partial');
          return {
            reason: 'end_turn',
            numTurns: 1,
            usage: cloneUsage(),
            durationMs: 1,
          };
        } finally {
          closed = true;
          await Promise.reject(new Error('cleanup failed'));
        }
      }
      await expect(
        collectQueryResults(
          stream(),
          kind === 'event'
            ? () => {
                throw failure;
              }
            : undefined,
          kind === 'message'
            ? async () => {
                throw failure;
              }
            : undefined,
        ),
      ).rejects.toBe(failure);
      expect(closed).toBe(true);
    },
  );

  // 【補足】result_text_reset を受けたら集計テキストはリセットするが、すでに集めた永続メッセージは消さないことを確認する。
  it('resets aggregate text without removing durable messages', async () => {
    const result = await collectQueryResults(fakeQuery());

    expect(result.messages).toHaveLength(2);
    expect(result.textContent).toBe('recovered');
  });

  // 【補足】リセットで消えるのは「壊れた応答を出したリクエスト」の分のテキストだけで、それより前のリクエストで
  // 集めたテキスト（'earlier'）は残ることを確認する。request_start がリクエストの区切りになる。
  it('preserves text collected before the malformed request', async () => {
    async function* multiRequestQuery(): AsyncGenerator<QueryEvent, Terminal> {
      yield { type: 'request_start' };
      yield assistant('earlier');
      yield { type: 'request_start' };
      yield assistant('malformed');
      yield {
        type: 'result_text_reset',
        reason: 'malformed_tool_use_retry',
      };
      yield { type: 'request_start' };
      yield assistant('recovered');
      return {
        reason: 'end_turn',
        numTurns: 3,
        usage: cloneUsage(),
        durationMs: 1,
      };
    }

    const result = await collectQueryResults(multiRequestQuery());

    expect(result.messages).toHaveLength(3);
    expect(result.textContent).toBe('earlierrecovered');
  });
});
