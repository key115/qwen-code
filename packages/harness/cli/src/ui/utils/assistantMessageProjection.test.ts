/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ui/utils/assistantMessageProjection.ts の appendAssistantMessageToHistory() のテスト。
// モデルの回答 1 件（思考テキストの配列 thinkingTexts + 本文 text）を、UI の履歴項目
// （type: 'thinking' の思考表示と、MessageType.GEMINI の回答本文）に変換して addHistoryItem で追加する関数。
// ui/session/cliSessionBridge.ts から、確定した assistant メッセージを履歴に書くときに使われる。
// ストリーミング表示側（assistantStreamProjection.ts）と同じ ThinkingTextState を共有し、同じ思考が二重に履歴に載らないようにする。
import { describe, expect, it } from 'vitest';
import { MessageType, type HistoryItemWithoutId } from '../types.js';
import { createThinkingTextState } from '../state/thinkingTextState.js';
import { applyAssistantStreamDelta } from './assistantStreamProjection.js';
import { appendAssistantMessageToHistory } from './assistantMessageProjection.js';

// 【補足】履歴の書き込み先（addHistoryItem）と思考の重複判定状態を持つターゲットを作り、追加された履歴を配列で観察できるようにする。
function createHistoryTarget() {
  const history: HistoryItemWithoutId[] = [];
  const target = {
    thinkingTextState: createThinkingTextState(),
    addHistoryItem: (item: HistoryItemWithoutId) => {
      history.push(item);
    },
  };
  return { target, history };
}

describe('appendAssistantMessageToHistory', () => {
  // 【補足】思考テキストは「**件名**\n説明」の形式で、parseThought により { subject, description } に分解されて表示される。
  const thinking = '**Checking cwd**\nInspecting';
  const thought = { subject: 'Checking cwd', description: 'Inspecting' };

  // 【補足】思考ブロックはすべて順番どおり本文より前に追加され、本文の前後の空白や改行は加工しないこと。
  it('adds all thinking blocks in order before the unmodified assistant text', () => {
    const { target, history } = createHistoryTarget();
    appendAssistantMessageToHistory(
      {
        thinkingTexts: [thinking, '**Next**\nMore details'],
        text: '  Hello\nworld  ',
      },
      target,
    );
    expect(history).toEqual([
      { type: 'thinking', thought },
      {
        type: 'thinking',
        thought: { subject: 'Next', description: 'More details' },
      },
      { type: MessageType.GEMINI, text: '  Hello\nworld  ' },
    ]);
  });

  // 【補足】前後の空白だけが違う同じ思考は 1 回だけ追加し、残りの思考の順序は保つこと。
  it('deduplicates repeated thinking while retaining the remaining block order', () => {
    const { target, history } = createHistoryTarget();
    appendAssistantMessageToHistory(
      {
        thinkingTexts: [thinking, ` \n${thinking} \n`, '**Next**', thinking],
        text: 'Hello',
      },
      target,
    );
    expect(history).toEqual([
      { type: 'thinking', thought },
      { type: 'thinking', thought: { subject: 'Next', description: '' } },
      { type: MessageType.GEMINI, text: 'Hello' },
    ]);
  });

  // 【補足】ストリーミング中に applyAssistantStreamDelta が text_delta の時点で思考を履歴に書いた後、
  // 確定メッセージで同じ思考が来ても二重に追加しないこと（両者が thinkingTextState を共有しているため）。
  // 履歴の thinking 1 件はストリーム側が書いたもので、ここでは本文だけが追加される。
  it('shares thinking deduplication with the stream display helper', () => {
    const { target, history } = createHistoryTarget();
    const streamedText: string[] = [];
    const streamTarget = {
      ...target,
      appendAssistantText: (text: string) => {
        streamedText.push(text);
      },
      setThought: () => {},
    };
    applyAssistantStreamDelta(
      { type: 'thinking_delta', text: thinking },
      streamTarget,
    );
    applyAssistantStreamDelta(
      { type: 'text_delta', text: 'Hello' },
      streamTarget,
    );
    appendAssistantMessageToHistory(
      { thinkingTexts: [thinking], text: 'Hello' },
      target,
    );
    expect(history).toEqual([
      { type: 'thinking', thought },
      { type: MessageType.GEMINI, text: 'Hello' },
    ]);
    expect(streamedText).toEqual(['Hello']);
  });

  // 【補足】本文が空・空白だけなら回答の履歴項目は作らず、思考だけを残す（ツール呼び出しだけのターンなど）。
  it.each(['', ' \n\t'])(
    'keeps thinking history without adding blank assistant text %j',
    (text) => {
      const { target, history } = createHistoryTarget();
      appendAssistantMessageToHistory(
        { thinkingTexts: [thinking], text },
        target,
      );
      expect(history).toEqual([{ type: 'thinking', thought }]);
    },
  );

  it('ignores blank thinking blocks and retains nonblank assistant text', () => {
    const { target, history } = createHistoryTarget();
    appendAssistantMessageToHistory(
      { thinkingTexts: ['', ' \n\t'], text: 'Hello' },
      target,
    );
    expect(history).toEqual([{ type: MessageType.GEMINI, text: 'Hello' }]);
  });

  // 【補足】本文の重複判定はしない。別メッセージで同じ文言を返すのは正当なので、両方とも履歴に残す。
  it('retains assistant text in separate messages even when the text matches', () => {
    const { target, history } = createHistoryTarget();
    const message = { thinkingTexts: [], text: 'Hello' };
    appendAssistantMessageToHistory(message, target);
    appendAssistantMessageToHistory(message, target);
    expect(history).toEqual([
      { type: MessageType.GEMINI, text: 'Hello' },
      { type: MessageType.GEMINI, text: 'Hello' },
    ]);
  });

  // 【補足】入力（Object.freeze で凍結）を書き換えず、呼び出し側が持つ未確定の思考（pending）も消さないこと。
  // 一方で、追加した思考は「記録済み」として重複判定キーに登録される（markPersisted が false）。
  it('does not change input data or clear pending thinking owned by the caller', () => {
    const { target, history } = createHistoryTarget();
    const message = Object.freeze({
      thinkingTexts: Object.freeze([thinking]),
      text: 'Hello',
    });
    target.thinkingTextState.append('pending segment');
    appendAssistantMessageToHistory(message, target);
    expect(message).toEqual({ thinkingTexts: [thinking], text: 'Hello' });
    expect(target.thinkingTextState.takePending()).toBe('pending segment');
    expect(target.thinkingTextState.markPersisted(thinking)).toBe(false);
    expect(history).toEqual([
      { type: 'thinking', thought },
      { type: MessageType.GEMINI, text: 'Hello' },
    ]);
  });
});
