/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: query-runtime-state.ts を検証するテスト。
// QueryRuntimeState は、エージェントループ 1 回分（1 つの query()）の実行時状態
// （会話履歴、ターン数、各種リトライ回数、圧縮の失敗カウントなど）を表す。
// 状態は直接書き換えず、createContinuationState() で新しいオブジェクトを作って遷移理由（transition）を記録する。
import { describe, expect, it } from 'vitest';
import { createUserMessage } from '../protocol/transcript/conversions.js';
import type { AttachmentMessage } from '../protocol/transcript/message.js';
import {
  createContinuationState,
  createInitialQueryRuntimeState,
  getPendingUserMessage,
  getPendingTurnMessages,
  getRequestBaseHistory,
} from './query-runtime-state.js';

describe('query-runtime-state', () => {
  // 【補足】初期状態: 履歴の後ろに今回のユーザーメッセージが入り、それが「保留中（未送信）のユーザーメッセージ」になる。
  // getRequestBaseHistory は保留中ターンより前の履歴を返す。各種リトライ回数・圧縮失敗カウントが 0 で始まることも確認する。
  it('creates initial state with pending user message and projected prefix metadata', () => {
    const history = [createUserMessage('Earlier prompt')];
    const userMessage = createUserMessage('Current prompt');

    const state = createInitialQueryRuntimeState({
      history,
      userMessage,
      maxOutputTokensOverride: 256,
      preProjectedMessages: [
        {
          role: 'user',
          content: [{ type: 'text', text: 'Projected earlier prompt' }],
        },
      ],
      preProjectedMessageCount: history.length,
    });

    expect(state.messages).toEqual([...history, userMessage]);
    expect(getPendingUserMessage(state)?.uuid).toBe(userMessage.uuid);
    expect(getRequestBaseHistory(state)).toEqual(history);
    expect(state.maxOutputTokensOverride).toBe(256);
    expect(state.preProjectedMessageCount).toBe(1);
    expect(state.autoCompactTracking).toEqual({ consecutiveFailures: 0 });
    expect(state.malformedToolUseRetryCount).toBe(0);
    expect(state.compressionState?.promptTooLongRetryCount).toBe(0);
  });

  // 【補足】継続状態: 新しいメッセージ列と遷移理由を持つ状態が作られ、保留中メッセージが差し替わること、
  // autoCompactTracking（自動圧縮の失敗追跡）は同じオブジェクトが引き継がれる（toBe で参照一致）ことを確認する。
  it('creates continuation state with explicit transition metadata', () => {
    const userMessage = createUserMessage('Current prompt');
    const state = createInitialQueryRuntimeState({
      history: [],
      userMessage,
    });
    const continuationMessage = createUserMessage('Continue from here');

    const nextState = createContinuationState(
      state,
      {
        messages: [...state.messages, continuationMessage],
        pendingUserMessageUuid: continuationMessage.uuid,
      },
      { reason: 'after_hook_continuation' },
    );

    expect(nextState.transition).toEqual({
      reason: 'after_hook_continuation',
    });
    expect(getPendingUserMessage(nextState)?.uuid).toBe(
      continuationMessage.uuid,
    );
    expect(getRequestBaseHistory(nextState)).toEqual(state.messages);
    expect(nextState.autoCompactTracking).toBe(state.autoCompactTracking);
  });

  // 【補足】ユーザーメッセージの直後に付いた入力添付（task_reminder など）は、ユーザーメッセージと合わせて
  // 1 つの「保留中ターン」として扱われることを確認する。
  it('keeps the pending user and following input attachments as one turn', () => {
    const history = [createUserMessage('Earlier prompt')];
    const userMessage = createUserMessage('Current prompt');
    const reminder: AttachmentMessage = {
      type: 'attachment',
      uuid: 'task-reminder',
      timestamp: '2026-08-03T00:00:00.000Z',
      attachment: {
        type: 'task_reminder',
        content: [],
        itemCount: 0,
      },
    };
    const state = createInitialQueryRuntimeState({
      history,
      userMessage,
      messagesAfterUser: [reminder],
    });

    expect(getPendingUserMessage(state)).toBe(userMessage);
    expect(getPendingTurnMessages(state)).toEqual([userMessage, reminder]);
    expect(getRequestBaseHistory(state)).toEqual(history);
  });

  // 【補足】ユーザーの新しい問い合わせごとに、プロンプト長超過（PTL: prompt too long）のリトライ回数と
  // 自動圧縮の失敗カウントは新しいオブジェクトで 0 から始まる（前回の問い合わせの失敗を引きずらない）ことを確認する。
  it('creates fresh PTL and auto-compact budgets for each user query', () => {
    const firstState = createInitialQueryRuntimeState({
      history: [],
      userMessage: createUserMessage('First prompt'),
    });
    firstState.autoCompactTracking.consecutiveFailures = 3;
    firstState.compressionState = { promptTooLongRetryCount: 3 };

    const nextState = createInitialQueryRuntimeState({
      history: firstState.messages,
      userMessage: createUserMessage('Next prompt'),
    });

    expect(nextState.autoCompactTracking).toEqual({ consecutiveFailures: 0 });
    expect(nextState.autoCompactTracking).not.toBe(
      firstState.autoCompactTracking,
    );
    expect(nextState.compressionState?.promptTooLongRetryCount).toBe(0);
    expect(nextState.compressionState).not.toBe(firstState.compressionState);
  });
});
