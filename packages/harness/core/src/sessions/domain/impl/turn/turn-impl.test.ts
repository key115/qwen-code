/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: TurnImpl（turn/turn-impl.ts。ユーザーの 1 回の入力とそれに続く
// 応答メッセージ群をまとめた「ターン」）と、メッセージ列をターンに分割する
// groupMessagesIntoTurns()（factory/turn-factory.ts）のテスト。ターンは promptId 単位でまとまり、
// 巻き戻し（rewind）の目標メッセージや、会話圧縮（compaction）の境界判定にも使われる。
import { describe, expect, it } from 'vitest';
import { buildTurn, groupMessagesIntoTurns } from '../../../factory/turn-factory.js';
import { buildMessage } from '../../../factory/message-factory.js';
import { buildSession } from '../../../factory/session-factory.js';

describe('TurnImpl', () => {
  // 【補足】スタンプからターンを組み立て、各ゲッターが値を返すことを確認する。
  // agentId があるターンはサブエージェントの脇道（sidechain）とみなされ isSidechain() が true になる。
  // getRewindTargetUuid() はターン内のユーザーメッセージの UUID（巻き戻し時にここまで戻す目印）。
  it('builds a turn from a stamp', () => {
    const turn = buildTurn({
      promptId: 'p1',
      sessionId: 's1',
      requestSetId: 'rs1',
      promptText: 'hello',
      inputMode: 'bash',
      agentId: 'agent-a',
      messages: [
        { uuid: 'm1', role: 'user', promptId: 'p1', payload: { content: 'hello' } },
        { uuid: 'm2', role: 'assistant', promptId: 'p1', payload: { content: 'hi' } },
      ],
    });

    expect(turn.getPromptId()).toBe('p1');
    expect(turn.getSessionId()).toBe('s1');
    expect(turn.getRequestSetId()).toBe('rs1');
    expect(turn.getPromptText()).toBe('hello');
    expect(turn.getInputMode()).toBe('bash');
    expect(turn.getAgentId()).toBe('agent-a');
    expect(turn.isSidechain()).toBe(true);
    expect(turn.getRewindTargetUuid()).toBe('m1');
    expect(turn.getMessages()).toHaveLength(2);
  });

  // 【補足】promptText / inputMode を明示しない場合、ユーザーメッセージの payload.humanInput
  // （人間が入力したテキストと入力モード。'bash' はシェルコマンドモード【推測】）から導出される。
  it('derives prompt text and input mode from the user message payload', () => {
    const turn = buildTurn({
      promptId: 'p1',
      messages: [
        {
          uuid: 'm1',
          role: 'user',
          promptId: 'p1',
          payload: {
            humanInput: { text: 'run tests', mode: 'bash' },
          },
        },
      ],
    });

    expect(turn.getPromptText()).toBe('run tests');
    expect(turn.getInputMode()).toBe('bash');
  });

  // 【補足】subtype が compact_boundary の system メッセージを含むターンは「圧縮境界」として検出される。
  // 圧縮境界はコンテキスト圧縮（古い履歴を要約に置き換える処理）の区切りを示す。
  it('detects compact boundary turns', () => {
    const turn = buildTurn({
      promptId: 'p1',
      messages: [
        { uuid: 'm1', role: 'user', promptId: 'p1' },
        {
          uuid: 'm2',
          role: 'system',
          promptId: 'p1',
          payload: { subtype: 'compact_boundary', content: 'boundary' },
        },
      ],
    });

    expect(turn.isCompactBoundary()).toBe(true);
  });
});

describe('groupMessagesIntoTurns', () => {
  // 【補足】メッセージを並び順のまま promptId ごとにまとめ、p1 → p2 の 2 ターンになること。
  it('groups messages by promptId in chain order', () => {
    const messages = [
      buildMessage({ uuid: 'u1', role: 'user', promptId: 'p1', payload: { content: 'a' } }),
      buildMessage({ uuid: 'a1', role: 'assistant', promptId: 'p1', payload: { content: 'b' } }),
      buildMessage({ uuid: 'u2', role: 'user', promptId: 'p2', payload: { content: 'c' } }),
      buildMessage({ uuid: 'a2', role: 'assistant', promptId: 'p2', payload: { content: 'd' } }),
    ];

    const turns = groupMessagesIntoTurns(messages, 's1');

    expect(turns).toHaveLength(2);
    expect(turns[0].getPromptId()).toBe('p1');
    expect(turns[0].getMessages().map((m) => m.getUuid())).toEqual(['u1', 'a1']);
    expect(turns[1].getPromptId()).toBe('p2');
    expect(turns[1].getMessages().map((m) => m.getUuid())).toEqual(['u2', 'a2']);
  });

  // 【補足】ターンの requestSetId と agentId はユーザーメッセージの値を引き継ぐ。
  it('carries requestSetId and agentId from the user message', () => {
    const messages = [
      buildMessage({
        uuid: 'u1',
        role: 'user',
        promptId: 'p1',
        requestSetId: 'rs1',
        agentId: 'agent-x',
        payload: { content: 'a' },
      }),
      buildMessage({ uuid: 'a1', role: 'assistant', promptId: 'p1', payload: { content: 'b' } }),
    ];

    const turns = groupMessagesIntoTurns(messages, 's1');

    expect(turns[0].getRequestSetId()).toBe('rs1');
    expect(turns[0].getAgentId()).toBe('agent-x');
  });
});

// 【補足】Session.addMessage() で 1 件ずつ追加した場合も、一括の groupMessagesIntoTurns() と同じく
// promptId ごとにターンが組み上がる（逐次的なグルーピング）ことを確認する。
describe('Session turns', () => {
  it('incrementally groups added messages into turns', () => {
    const session = buildSession({ sessionId: 's1' });

    session.addMessage(buildMessage({
      uuid: 'u1',
      role: 'user',
      promptId: 'p1',
      payload: { content: 'first' },
    }));
    session.addMessage(buildMessage({
      uuid: 'a1',
      role: 'assistant',
      promptId: 'p1',
      payload: { content: 'ok' },
    }));
    session.addMessage(buildMessage({
      uuid: 'u2',
      role: 'user',
      promptId: 'p2',
      payload: { content: 'second' },
    }));

    expect(session.getTurns()).toHaveLength(2);
    expect(session.getTurns()[0].getMessages()).toHaveLength(2);
    expect(session.getTurns()[1].getMessages()).toHaveLength(1);
    expect(session.getMessages()).toHaveLength(3);
  });
});
