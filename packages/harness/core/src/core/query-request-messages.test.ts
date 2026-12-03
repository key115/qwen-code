/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: query-request-messages.ts の createQueryRequestMessages() を検証するテスト。
// この関数は、ターンごとに付ける添付（attachment。例: 「残りターン数」の通知）を、
// 要求準備のリトライや会話圧縮（compaction）をまたいでも重複・消失させずに保つための仕組み。
// prepare() で今回の要求に載せるメッセージを作り、commit() で確定した添付を履歴に追加する。
// 本番では event-bus/llm/request-preparation.ts から呼ばれる。
import { describe, expect, it, vi } from 'vitest';
import { RemainingTurnsAttachment } from '../attachments/models/turn-attachments.js';
import { createUserMessage } from '../protocol/transcript/conversions.js';
import { createQueryRequestMessages } from './query-request-messages.js';
import {
  createInitialQueryRuntimeState,
  getPendingUserMessage,
  getRequestBaseHistory,
} from './query-runtime-state.js';

describe('query request messages', () => {
  // 【補足】1 つのシナリオで次を順に確認する:
  // 1. 初回 prepare() で添付が作られ、commit() で履歴（earlier, user の後ろ）に追加される
  // 2. フックが pendingTurnMessages に一時的に足したメッセージは履歴に残らない
  // 3. 同じターンで再度 prepare()（リトライ）しても添付は新規作成されず、要求末尾に 1 回だけ含まれる
  // 4. 圧縮で履歴が [要約, user] に置き換わっても、添付が要求末尾に復元され、commit() で履歴に戻る
  // 5. 添付の生成元（source）は全体で 1 回しか呼ばれない（UUID の違う重複添付を作らない）
  it('protects and restores the current attachments through compaction and retries', () => {
    const earlier = createUserMessage('Earlier task');
    const user = createUserMessage('Current task');
    const state = createInitialQueryRuntimeState({
      history: [earlier],
      userMessage: user,
    });
    const source = vi.fn((turns: number) => [
      new RemainingTurnsAttachment({
        type: 'remaining_turns',
        remainingTurns: 24 - turns,
      }),
    ]);
    const context = createQueryRequestMessages(source);
    const first = context.prepare(state);
    const hook = createUserMessage('Required verification', { isMeta: true });
    first.pendingTurnMessages.push(hook);
    const committed = context.commit(state);
    expect(committed.messages).toEqual([earlier, user, ...first.newMessages]);
    expect(getPendingUserMessage(committed)).toBe(user);
    const retry = context.prepare(committed);
    expect(retry.newMessages).toEqual([]);
    expect(retry.pendingTurnMessages).toEqual([user, ...first.newMessages]);
    expect(getRequestBaseHistory(committed, retry.pendingTurnMessages)).toEqual(
      [earlier],
    );
    expect(context.commit(committed).messages).toEqual(committed.messages);

    const summary = createUserMessage('Compacted history');
    const compacted = { ...committed, messages: [summary, user] };
    const restored = context.prepare(compacted);
    expect(restored.newMessages).toEqual([]);
    expect(restored.pendingTurnMessages).toEqual([user, ...first.newMessages]);
    expect(context.commit(compacted).messages).toEqual([
      summary,
      user,
      ...first.newMessages,
    ]);
    expect(source).toHaveBeenCalledTimes(1);
  });

  // 【補足】次のターン（turnCount が進み、保留中のユーザーメッセージも無い状態）では、
  // 前ターンの添付は履歴に残したまま要求末尾には再送せず、新しいターン用の添付だけを新規に作ることを確認する。
  it('keeps prior request context in history without replaying it as a new tail', () => {
    const state = createInitialQueryRuntimeState({
      history: [],
      userMessage: createUserMessage('Task'),
    });
    const context = createQueryRequestMessages((turns) => [
      new RemainingTurnsAttachment({
        type: 'remaining_turns',
        remainingTurns: 24 - turns,
      }),
    ]);
    const first = context.prepare(state);
    const committed = context.commit(state);
    const next = {
      ...committed,
      turnCount: 1,
      pendingUserMessageUuid: undefined,
    };
    const second = context.prepare(next);
    expect(second.newMessages).toHaveLength(1);
    expect(second.pendingTurnMessages).toEqual(second.newMessages);
    expect(second.newMessages[0].uuid).not.toBe(first.newMessages[0].uuid);
    expect(getRequestBaseHistory(next, second.pendingTurnMessages)).toEqual(
      committed.messages,
    );
  });

  // 【補足】添付の生成元が設定されていない場合: commit() は state をそのまま返し、
  // フックが一時的に足した出力は「その要求限り」で、リトライや次ターンには持ち越されないことを確認する。
  it('keeps hook output request-only when no attachment source is configured', () => {
    const state = {
      ...createInitialQueryRuntimeState({
        history: [],
        userMessage: createUserMessage('Task'),
      }),
      pendingUserMessageUuid: undefined,
      turnCount: 2,
    };
    const context = createQueryRequestMessages();
    const first = context.prepare(state);
    const hook = createUserMessage('Async hook evidence', { isMeta: true });
    first.pendingTurnMessages.push(hook);
    const committed = context.commit(state);
    expect(committed).toBe(state);
    const retry = context.prepare(committed);
    expect(retry.pendingTurnMessages).toEqual([]);
    expect(retry.newMessages).toEqual([]);
    expect(
      context.prepare({ ...committed, turnCount: 3 }).pendingTurnMessages,
    ).toEqual([]);
  });
});
