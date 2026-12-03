/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: MessageImpl（message/message-impl.ts。会話中の 1 メッセージを表す
// ドメインオブジェクト）の単体テスト。生成は factory/message-factory.ts の buildMessage() 経由で、
// 渡したスタンプ（MessageStamp: メッセージの属性をまとめたプレーンオブジェクト）が
// ゲッターで正しく取り出せるか、検索・表示用テキストの抽出、既定値、
// 「ローカル発のメッセージか（isLocallySourced）」の判定を検証する。
// これらは transcript（会話記録 JSONL）からセッションを復元する際や、一覧・検索表示で使われる。
import { describe, expect, it } from 'vitest';
import { buildMessage } from '../../../factory/message-factory.js';

describe('MessageImpl', () => {
  // 【補足】スタンプに渡した構造的なフィールド（ID・親子関係・ターン ID・役割など）が
  // すべてそのまま対応するゲッターで返ることを確認する。parent は直前のメッセージ、
  // logicalParent は論理的な親、sidechainOf はサブエージェント等の脇道の会話の所属先【推測】。
  it('exposes structural fields', () => {
    const message = buildMessage({
      uuid: 'm1',
      sessionId: 's1',
      turnId: 't1',
      parent: 'p1',
      logicalParent: 'lp1',
      sidechainOf: 'agent-a',
      timestamp: '2026-01-01T00:00:00.000Z',
      role: 'assistant',
      promptId: 'prompt-1',
      requestSetId: 'rs1',
      agentId: 'agent-a',
      payload: { content: 'hello' },
    });

    expect(message.getUuid()).toBe('m1');
    expect(message.getSessionId()).toBe('s1');
    expect(message.getTurnId()).toBe('t1');
    expect(message.getParent()).toBe('p1');
    expect(message.getLogicalParent()).toBe('lp1');
    expect(message.getSidechainOf()).toBe('agent-a');
    expect(message.getTimestamp()).toBe('2026-01-01T00:00:00.000Z');
    expect(message.getRole()).toBe('assistant');
    expect(message.getPromptId()).toBe('prompt-1');
    expect(message.getRequestSetId()).toBe('rs1');
    expect(message.getAgentId()).toBe('agent-a');
    expect(message.getPayload()).toEqual({ content: 'hello' });
  });

  // 【補足】payload.content が文字列のユーザーメッセージでは、検索用テキスト・実際のユーザー入力・
  // 表示用テキストのいずれもその文字列になる。
  it('extracts plain text from string payload', () => {
    const message = buildMessage({
      role: 'user',
      payload: { content: 'run tests' },
    });

    expect(message.getSearchText()).toBe('run tests');
    expect(message.getRealUserPromptText()).toBe('run tests');
    expect(message.getDisplayableUserText()).toBe('run tests');
  });

  // 【補足】content が { text } ブロックの配列（LLM API の content blocks 形式）の場合は、
  // 各ブロックの text を連結して検索用テキストにする。
  it('extracts text from content blocks', () => {
    const message = buildMessage({
      role: 'assistant',
      payload: {
        content: [{ text: 'hello' }, { text: ' world' }],
      },
    });

    expect(message.getSearchText()).toBe('hello world');
  });

  // 【補足】アシスタントのメッセージは「ユーザーの入力」ではないので、表示用ユーザーテキストは undefined、
  // 実際のユーザー入力テキストは null になる（戻り値の型が undefined と null で異なる点に注意）。
  it('returns undefined for displayable user text on assistant messages', () => {
    const message = buildMessage({ role: 'assistant' });
    expect(message.getDisplayableUserText()).toBeUndefined();
    expect(message.getRealUserPromptText()).toBeNull();
  });

  // 【補足】role を省略した場合の既定値は 'user'。
  it('defaults role to user', () => {
    const message = buildMessage({});
    expect(message.getRole()).toBe('user');
  });

  // 【補足】isMeta（システムが差し込んだ補助メッセージかどうか【推測】）はスタンプから取り、省略時は false。
  it('exposes isMeta from stamp', () => {
    expect(buildMessage({ isMeta: true }).isMeta()).toBe(true);
    expect(buildMessage({ isMeta: false }).isMeta()).toBe(false);
    expect(buildMessage({}).isMeta()).toBe(false);
  });

  // 【補足】isSidechain（本流ではない脇道の会話か）も同様にスタンプから取り、省略時は false。
  it('exposes isSidechain from stamp', () => {
    expect(buildMessage({ isSidechain: true }).isSidechain()).toBe(true);
    expect(buildMessage({ isSidechain: false }).isSidechain()).toBe(false);
    expect(buildMessage({}).isSidechain()).toBe(false);
  });

  // 【補足】isLocallySourced は「このプロセス内（ローカル）で生まれたメッセージか」の判定。
  // user 以外（assistant / system）は常にローカル発とみなす。
  it('isLocallySourced returns true for non-user messages', () => {
    expect(buildMessage({ role: 'assistant' }).isLocallySourced()).toBe(true);
    expect(buildMessage({ role: 'system' }).isLocallySourced()).toBe(true);
  });

  // 【補足】user でも origin が未指定・human（人間の入力）・auto-continuation（自動継続）ならローカル発。
  it('isLocallySourced returns true for user messages with human/auto-continuation origin', () => {
    expect(buildMessage({ role: 'user' }).isLocallySourced()).toBe(true);
    expect(
      buildMessage({ role: 'user', origin: { kind: 'human' } }).isLocallySourced(),
    ).toBe(true);
    expect(
      buildMessage({ role: 'user', origin: { kind: 'auto-continuation' } }).isLocallySourced(),
    ).toBe(true);
  });

  // 【補足】origin が api や webhook など外部から来たユーザーメッセージはローカル発ではない（false）。
  it('isLocallySourced returns false for externally-sourced user messages', () => {
    expect(
      buildMessage({ role: 'user', origin: { kind: 'api' } }).isLocallySourced(),
    ).toBe(false);
    expect(
      buildMessage({ role: 'user', origin: { kind: 'webhook' } }).isLocallySourced(),
    ).toBe(false);
  });
});
