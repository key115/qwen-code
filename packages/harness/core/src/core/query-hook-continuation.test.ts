/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: query-hook-continuation.ts の resolveHookAfterResult() を検証するテスト。
// この関数は、モデル応答の完了後に走るフック（Stop フック）の結果を見て、
// 「クエリを止める」「何もしない」「フックが注入したテキストを新しいユーザーメッセージとして会話を続ける」
// のどれにするかを決め、続ける場合は次のループ状態（QueryRuntimeState）を作って返す。
import { describe, expect, it } from 'vitest';
import { cloneUsage } from '../protocol/provider/empty-usage.js';
import {
  createAssistantMessage,
  createUserMessage,
} from '../protocol/transcript/conversions.js';
import { getRewindCandidates } from '../services/transcript/conversation-rewind.js';
import { resolveHookAfterResult } from './query-hook-continuation.js';
import type { QueryRuntimeState } from './query-runtime-state.js';

// 【補足】makeState: 過去のユーザー発言＋アシスタント応答の 2 件を持つ実行時状態を作るヘルパー。
// usage は即時実行関数（IIFE: `((value) => ...)(cloneUsage())`）で snake_case のトークン使用量を
// camelCase の形式に詰め替えている。preProjectedMessages は「事前に変換済みのリクエスト用履歴」のキャッシュ。
function makeState(): QueryRuntimeState {
  const historyMessage = createUserMessage('Earlier prompt');
  const assistantMessage = createAssistantMessage({
    messageId: 'assistant-1',

    blocks: [{ type: 'text', text: 'Earlier response' }],

    model: 'test-model',
    stopReason: 'end_turn',

    usage: ((value) => ({
      inputTokens: value.input_tokens,
      outputTokens: value.output_tokens,
      cacheReadInputTokens: value.cache_read_input_tokens,
      cacheCreationInputTokens: value.cache_creation_input_tokens,
    }))(cloneUsage()),
  });

  return {
    messages: [historyMessage, assistantMessage],
    turnCount: 1,
    stopHookActive: false,
    maxOutputTokensRecoveryCount: 0,
    malformedToolUseRetryCount: 0,
    hasAttemptedReactiveCompact: false,
    autoCompactTracking: { consecutiveFailures: 0 },
    preProjectedMessages: [
      {
        role: 'user',
        content: [{ type: 'text', text: 'Projected earlier prompt' }],
      },
    ],
    preProjectedMessageCount: 1,
  };
}

describe('query-hook-continuation', () => {
  // 【補足】フックがブロック（blocked）してテキストを注入し、clearContext=true を指定したケース。
  // 1. 注入テキストがメタメッセージ（isMeta: ユーザー本人の発言ではない）として作られる
  // 2. 遷移理由が 'stop_hook_blocking' になり、stopHookActive が立つ（Stop フックの無限ループ防止に使う）
  // 3. コンテキスト消去で履歴が 1 件（継続メッセージのみ）になり、事前変換キャッシュも破棄される
  // ことを確認する。キャッシュを残すと消したはずの履歴がリクエストに混ざってしまう。
  it('builds a stop-hook continuation and clears request context when requested', () => {
    const resolution = resolveHookAfterResult({
      afterResult: {
        blocked: true,
        inject: 'Please explain',
        clearContext: true,
        retryAsStopHook: true,
      },
      state: makeState(),
      promptId: 'prompt-1',
      permissionMode: 'default',
    });

    expect(resolution.terminalReason).toBeUndefined();
    expect(resolution.continuationMessage?.message.content).toBe(
      'Please explain',
    );
    expect(resolution.continuationMessage?.isMeta).toBe(true);
    expect(resolution.nextState?.transition).toEqual({
      reason: 'stop_hook_blocking',
    });
    expect(resolution.nextState?.stopHookActive).toBe(true);
    expect(resolution.nextState?.messages).toHaveLength(1);
    expect(resolution.nextState?.preProjectedMessages).toBeUndefined();
    expect(resolution.nextState?.preProjectedMessageCount).toBeUndefined();
  });

  // 【補足】フックが注入した継続メッセージは、会話の巻き戻し（rewind）候補に含まれないことを確認する。
  // ユーザーが自分で入力したメッセージだけを巻き戻し先として選べるようにするため。
  it('keeps hook continuation messages out of rewind candidates', () => {
    const state = makeState();
    const resolution = resolveHookAfterResult({
      afterResult: {
        blocked: true,
        inject: 'Continue working toward the active thread goal.',
        retryAsStopHook: true,
      },
      state,
      promptId: 'prompt-1',
    });

    const continuationMessage = resolution.continuationMessage;
    expect(continuationMessage).toBeDefined();
    const candidates = getRewindCandidates([
      ...state.messages,
      continuationMessage!,
    ]);
    expect(candidates.map((candidate) => candidate.message.uuid)).toEqual(
      state.messages
        .filter((message) => message.type === 'user')
        .map((message) => message.uuid),
    );
  });

  // 【補足】フックが stopped を返したら、継続状態を作らず terminalReason='stopped' だけを返す（クエリ終了）。
  it('returns a stopped terminal resolution without continuation state', () => {
    const resolution = resolveHookAfterResult({
      afterResult: {
        stopped: true,
      },
      state: makeState(),
      promptId: 'prompt-2',
    });

    expect(resolution).toEqual({
      terminalReason: 'stopped',
    });
  });
});
