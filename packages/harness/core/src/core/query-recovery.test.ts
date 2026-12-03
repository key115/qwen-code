/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: query-recovery.ts のリカバリー用関数を検証するテスト。
// モデル応答が「失敗に近い形」で終わったとき（壊れたツール呼び出し、出力トークン上限到達、
// プロンプト長超過 = PTL: prompt too long）に、ループを止めずに立て直すための「次のループ状態」が
// 正しく組み立てられるかを確認する。どの関数も元の状態を書き換えず、新しい状態オブジェクトを返す。
import { describe, expect, it } from 'vitest';
import { cloneUsage } from '../protocol/provider/empty-usage.js';
import {
  createAssistantMessage,
  createUserMessage,
} from '../protocol/transcript/conversions.js';
import {
  buildMalformedToolUseRecoveryState,
  buildMaxOutputTokensRecoveryState,
  buildPromptTooLongRecoveryState,
  buildReactiveCompactRecoveryState,
  getEscalatedMaxOutputTokens,
} from './query-recovery.js';
import type { QueryRuntimeState } from './query-runtime-state.js';
import { MAX_PTL_RETRIES } from '../compression-v2/ptl-retry.js';

// 【補足】makeAssistant: 指定テキストを持つアシスタントメッセージを作るヘルパー。
// usage は即時実行関数で snake_case のトークン使用量を camelCase 形式に詰め替えている。
function makeAssistant(text: string) {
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

describe('query-recovery', () => {
  // 【補足】壊れたツール呼び出し（malformed tool use）の回復:
  // 壊れたアシスタント応答は履歴に残したまま、その後ろに「ツール呼び出しが解析できなかったので再試行して」
  // という是正メッセージ（isMeta = システムが自動で足したメッセージ）を追加する。
  // 再試行回数が 1 増え、是正メッセージが次の「保留中ユーザーメッセージ」になることも確認する。
  // 壊れた応答を残すのは、モデルが自分の誤りを見て直せるようにするため【推測】。
  it('preserves the malformed assistant and appends a corrective meta message', () => {
    const originalUser = createUserMessage('Run the tool');
    const malformedAssistant = makeAssistant('<invoke>');
    const state: QueryRuntimeState = {
      messages: [originalUser],
      turnCount: 0,
      stopHookActive: false,
      maxOutputTokensRecoveryCount: 0,
      malformedToolUseRetryCount: 0,
      hasAttemptedReactiveCompact: false,
      autoCompactTracking: { consecutiveFailures: 0 },
    };

    const recovery = buildMalformedToolUseRecoveryState({
      state,
      assistantMessages: [malformedAssistant],
      promptId: 'prompt-1',
      permissionMode: 'default',
      nextTurnCount: 1,
    });

    expect(recovery.state.messages).toEqual([
      originalUser,
      malformedAssistant,
      recovery.correctiveMessage,
    ]);
    expect(recovery.state.transition).toEqual({
      reason: 'malformed_tool_use_retry',
    });
    expect(recovery.state.malformedToolUseRetryCount).toBe(1);
    expect(recovery.state.turnCount).toBe(1);
    expect(recovery.correctiveMessage).toMatchObject({
      isMeta: true,
      promptId: 'prompt-1',
      permissionMode: 'default',
      origin: { kind: 'malformed-tool-use-retry' },
    });
    expect(recovery.state.pendingUserMessageUuid).toBe(
      recovery.correctiveMessage.uuid,
    );
  });

  // 【補足】呼び出し側が明示的に出力上限（requestedMaxOutputTokens）を指定している場合は、
  // 勝手に上限を引き上げない（null = 引き上げなし）ことを確認する。
  it('does not escalate an explicit output token limit from the caller', () => {
    expect(
      getEscalatedMaxOutputTokens({
        currentOverride: 256,
        requestedMaxOutputTokens: 256,
        modelMaxOutputTokens: 1024,
      }),
    ).toBeNull();
  });

  // 【補足】内部で設けた上限（256）で打ち切られた場合は、モデルが許す最大値（1024）まで引き上げて再試行する。
  // すでに最大値に達していれば null（これ以上引き上げられない）を返す。
  it('escalates an internal output token cap when the model allows a larger limit', () => {
    expect(
      getEscalatedMaxOutputTokens({
        currentOverride: 256,
        requestedMaxOutputTokens: undefined,
        modelMaxOutputTokens: 1024,
      }),
    ).toBe(1024);

    expect(
      getEscalatedMaxOutputTokens({
        currentOverride: 1024,
        requestedMaxOutputTokens: 1024,
        modelMaxOutputTokens: 1024,
      }),
    ).toBeNull();
  });

  // 【補足】出力上限に達した後の回復: 「謝罪や要約なしで直前の続きから再開し、残りを小分けにして」という
  // メタメッセージを末尾に追加し、遷移理由と回復回数（attempt）が記録されることを確認する。
  // 期待値のテンプレートリテラル内の文字列は、実際にモデルへ送られるプロンプトそのもの。
  it('appends a recovery user message after hitting the output token limit', () => {
    const state: QueryRuntimeState = {
      messages: [createUserMessage('Earlier prompt'), makeAssistant('Partial')],
      turnCount: 1,
      stopHookActive: false,
      maxOutputTokensRecoveryCount: 0,
      malformedToolUseRetryCount: 0,
      hasAttemptedReactiveCompact: false,
      autoCompactTracking: { consecutiveFailures: 0 },
    };

    const nextState = buildMaxOutputTokensRecoveryState({
      state,
      promptId: 'prompt-1',
      permissionMode: 'default',
    });

    expect(nextState).not.toBeNull();
    expect(nextState?.transition).toEqual({
      reason: 'max_output_tokens_recovery',
      attempt: 1,
    });
    expect(nextState?.maxOutputTokensRecoveryCount).toBe(1);
    expect(nextState?.messages.at(-1)).toMatchObject({
      type: 'user',
      message: {
        content: `Output token limit hit. Resume directly — no apology or recap.
Continue from the last verifiable point in the visible conversation and tool results.
Break the remaining work into smaller pieces.`,
      },
      isMeta: true,
      promptId: 'prompt-1',
      permissionMode: 'default',
      origin: { kind: 'human' },
    });
  });

  // 【補足】出力上限で途中で切れて実行されなかったツール呼び出しがあれば、その一覧（id と名前）を
  // 回復プロンプトに含めることを確認する。id が空なら名前だけ、名前も空のものは表示しない。
  it('includes abandoned tool call details in the max output tokens recovery prompt', () => {
    const state: QueryRuntimeState = {
      messages: [createUserMessage('Earlier prompt')],
      turnCount: 1,
      stopHookActive: false,
      maxOutputTokensRecoveryCount: 0,
      malformedToolUseRetryCount: 0,
      hasAttemptedReactiveCompact: false,
      autoCompactTracking: { consecutiveFailures: 0 },
    };

    const nextState = buildMaxOutputTokensRecoveryState({
      state,
      promptId: 'prompt-1',
      abandonedToolCalls: [
        { index: 0, id: 'tool-1', name: 'Write' },
        { index: 1, id: '', name: 'Edit' },
        { index: 2, id: '', name: '' },
      ],
    });

    expect(nextState?.messages.at(-1)).toMatchObject({
      type: 'user',
      isMeta: true,
      message: {
        content: `Output token limit hit. Resume directly — no apology or recap.
Continue from the last verifiable point in the visible conversation and tool results.
Break the remaining work into smaller pieces.

The following tool calls were cut off by the output limit and were not executed:
- tool-1 (Write)
- Edit
Reissue them in smaller pieces if still needed.`,
      },
    });
  });

  // 【補足】プロンプト長超過（PTL）からの回復で実行時の履歴が切り詰められたら、
  // 事前変換済みの履歴キャッシュ（preProjectedMessages）を破棄することを確認する。
  // 残すと、切り詰め前の古い履歴がそのまま要求に使われてしまう。保留中のユーザーメッセージは末尾に残る。
  it('drops the projected prefix after prompt-too-long recovery truncates runtime history', () => {
    const firstUser = createUserMessage('Earlier prompt');
    const assistant = makeAssistant('Earlier response');
    const pendingUser = createUserMessage('Current prompt');
    const state: QueryRuntimeState = {
      messages: [firstUser, assistant, pendingUser],
      turnCount: 0,
      stopHookActive: false,
      maxOutputTokensRecoveryCount: 0,
      malformedToolUseRetryCount: 0,
      hasAttemptedReactiveCompact: false,
      autoCompactTracking: { consecutiveFailures: 0 },
      pendingUserMessageUuid: pendingUser.uuid,
      preProjectedMessages: [
        {
          role: 'user',
          content: [{ type: 'text', text: 'Projected earlier prompt' }],
        },
      ],
      preProjectedMessageCount: 1,
      compressionState: {
        promptTooLongRetryCount: 0,
      },
    };

    const nextState = buildPromptTooLongRecoveryState({
      state,
      error: new Error(
        'Prompt is too long: 120000 tokens exceeds the limit 100000',
      ),
    });

    expect(nextState).not.toBeNull();
    expect(nextState?.transition).toEqual({
      reason: 'prompt_too_long_recovery',
      attempt: 1,
    });
    expect(nextState?.preProjectedMessages).toBeUndefined();
    expect(nextState?.preProjectedMessageCount).toBeUndefined();
    expect(nextState?.messages.at(-1)?.uuid).toBe(pendingUser.uuid);
  });

  // 【補足】PTL のリトライ回数が上限（MAX_PTL_RETRIES）に達していれば、それ以上は切り詰めず null（回復不可）を返す。
  // リアクティブ圧縮（エラー後の緊急圧縮）を行った後もリトライ回数はリセットされず引き継がれ、
  // やはり null になることを確認する（圧縮と切り詰めを無限に繰り返さないため）。
  it('rejects another truncation after three retries without a successful main response, including after compaction', () => {
    const firstUser = createUserMessage('Earlier prompt');
    const assistant = makeAssistant('Earlier response');
    const pendingUser = createUserMessage('Current prompt');
    const state: QueryRuntimeState = {
      messages: [firstUser, assistant, pendingUser],
      turnCount: 0,
      stopHookActive: false,
      maxOutputTokensRecoveryCount: 0,
      malformedToolUseRetryCount: 0,
      hasAttemptedReactiveCompact: false,
      autoCompactTracking: { consecutiveFailures: 0 },
      pendingUserMessageUuid: pendingUser.uuid,
      compressionState: {
        promptTooLongRetryCount: MAX_PTL_RETRIES,
      },
    };

    const nextState = buildPromptTooLongRecoveryState({
      state,
      error: new Error(
        'Prompt is too long: 120000 tokens exceeds the limit 100000',
      ),
    });

    expect(nextState).toBeNull();

    const compactedState = buildReactiveCompactRecoveryState({
      state,
      newHistory: [firstUser, assistant, pendingUser],
    });
    expect(compactedState.compressionState?.promptTooLongRetryCount).toBe(
      MAX_PTL_RETRIES,
    );
    expect(
      buildPromptTooLongRecoveryState({
        state: compactedState,
        error: new Error('Prompt is too long'),
      }),
    ).toBeNull();
  });
});
