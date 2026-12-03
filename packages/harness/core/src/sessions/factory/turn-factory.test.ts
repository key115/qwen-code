/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: turn-factory.ts の buildTurn()（スタンプから Turn を作る）と
// groupMessagesIntoTurns()（メッセージ列を promptId ごとのターンに分割する）のテスト。
// ターンは「ユーザーの 1 回の入力とそれへの応答」のまとまりで、巻き戻しや一覧表示の単位になる。
import { describe, expect, it } from 'vitest';
import { buildTurn, groupMessagesIntoTurns } from './turn-factory.js';
import { buildMessage } from './message-factory.js';

describe('buildTurn', () => {
  // 【補足】明示した promptText / inputMode やメッセージ群がそのままターンに反映されること。
  it('builds a turn from a stamp', () => {
    const turn = buildTurn({
      promptId: 'p1',
      sessionId: 's1',
      promptText: 'hello',
      inputMode: 'bash',
      messages: [
        { uuid: 'u1', role: 'user', payload: { content: 'hello' } },
        { uuid: 'a1', role: 'assistant', payload: { content: 'hi' } },
      ],
    });

    expect(turn.getPromptId()).toBe('p1');
    expect(turn.getSessionId()).toBe('s1');
    expect(turn.getPromptText()).toBe('hello');
    expect(turn.getInputMode()).toBe('bash');
    expect(turn.getMessages()).toHaveLength(2);
  });

  // 【補足】promptText を省略した場合、ユーザーメッセージの payload.humanInput から本文と入力モードを導く。
  it('derives prompt text from humanInput payload', () => {
    const turn = buildTurn({
      promptId: 'p1',
      messages: [
        {
          uuid: 'u1',
          role: 'user',
          payload: { humanInput: { text: 'run tests', mode: 'bash' } },
        },
      ],
    });

    expect(turn.getPromptText()).toBe('run tests');
    expect(turn.getInputMode()).toBe('bash');
  });
});

describe('groupMessagesIntoTurns', () => {
  // 【補足】同じ promptId が連続するメッセージを 1 ターンにまとめる（p1 が 2 件、p2 が 1 件）。
  it('groups by promptId', () => {
    const turns = groupMessagesIntoTurns([
      buildMessage({ uuid: 'u1', role: 'user', promptId: 'p1' }),
      buildMessage({ uuid: 'a1', role: 'assistant', promptId: 'p1' }),
      buildMessage({ uuid: 'u2', role: 'user', promptId: 'p2' }),
    ]);

    expect(turns).toHaveLength(2);
    expect(turns[0].getMessages()).toHaveLength(2);
    expect(turns[1].getMessages()).toHaveLength(1);
  });
});
