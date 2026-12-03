/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ui/utils/assistantStreamProjection.ts の applyAssistantStreamDelta() のテスト。
// モデルの回答ストリームの差分（delta）を UI 表示に反映する関数で、ui/session/cliSessionBridge.ts から呼ばれる。
// - thinking_delta: 思考テキストを ThinkingTextState に溜め、parseThought した結果を setThought で「考え中」表示に出す（履歴にはまだ書かない）。
// - text_delta: 溜まっていた思考を履歴に確定（重複は除外）してから本文を追記し、思考表示を消す（setThought(null)）。
import { describe, expect, it } from 'vitest';
import type { ThoughtSummary } from '@qwen-code/core';
import type { HistoryItemWithoutId } from '../types.js';
import { createThinkingTextState } from '../state/thinkingTextState.js';
import { applyAssistantStreamDelta } from './assistantStreamProjection.js';

// 【補足】ターゲットへの呼び出しを種類付きで順番に記録するための型。ユニオン型（|）でタプル 3 種類のどれかを表す。
type DisplayCall =
  | ['history', HistoryItemWithoutId]
  | ['text', string]
  | ['thought', ThoughtSummary | null];

// 【補足】Parameters<typeof f>[1] は「関数 f の第 2 引数の型」を取り出すユーティリティ型。すべての呼び出しを calls に記録するフェイクを作る。
function createDisplayTarget() {
  const calls: DisplayCall[] = [];
  const target: Parameters<typeof applyAssistantStreamDelta>[1] = {
    thinkingTextState: createThinkingTextState(),
    addHistoryItem: (item) => {
      calls.push(['history', item]);
    },
    appendAssistantText: (text) => {
      calls.push(['text', text]);
    },
    setThought: (thought) => {
      calls.push(['thought', thought]);
    },
  };
  return { target, calls };
}

describe('applyAssistantStreamDelta', () => {
  const thinking = '**Checking cwd**\nInspecting';
  const thought = { subject: 'Checking cwd', description: 'Inspecting' };

  // 【補足】分割された思考を連結して表示を更新し続けるが、この段階では履歴に書かない（未確定）こと。
  // 途中の '**Checking' は件名が閉じていないので description として表示される。
  it('accumulates split thinking and updates its display without adding history', () => {
    const { target, calls } = createDisplayTarget();
    applyAssistantStreamDelta(
      { type: 'thinking_delta', text: '**Checking' },
      target,
    );
    applyAssistantStreamDelta(
      { type: 'thinking_delta', text: ' cwd**\nInspecting' },
      target,
    );
    expect(calls).toEqual([
      ['thought', { subject: '', description: '**Checking' }],
      ['thought', thought],
    ]);
    expect(target.thinkingTextState.takePending()).toBe(thinking);
    expect(target.thinkingTextState.markPersisted(thinking)).toBe(true);
  });

  // 【補足】空の思考差分でも、従来どおり空の思考表示の更新を行う（挙動の互換性維持）。
  it('preserves the existing empty thinking display update', () => {
    const { target, calls } = createDisplayTarget();
    applyAssistantStreamDelta({ type: 'thinking_delta', text: '' }, target);
    expect(calls).toEqual([['thought', { subject: '', description: '' }]]);
  });

  // 【補足】本文が届いたら、呼び出し順が「思考を履歴へ → 本文追記 → 思考表示を消す」であることを検証する。
  // 順序が逆だと、履歴で本文が思考より先に表示されてしまう。
  it('adds pending thinking before appending text and clearing the current thought', () => {
    const { target, calls } = createDisplayTarget();
    applyAssistantStreamDelta(
      { type: 'thinking_delta', text: thinking },
      target,
    );
    calls.length = 0;
    applyAssistantStreamDelta({ type: 'text_delta', text: 'Hello' }, target);
    expect(calls).toEqual([
      ['history', { type: 'thinking', thought }],
      ['text', 'Hello'],
      ['thought', null],
    ]);
    expect(target.thinkingTextState.takePending()).toBe('');
    expect(target.thinkingTextState.markPersisted(thinking)).toBe(false);
  });

  it.each(['Hello', '', ' \n'])(
    'preserves text content %j and clears the thought without pending thinking',
    (text) => {
      const { target, calls } = createDisplayTarget();
      applyAssistantStreamDelta({ type: 'text_delta', text }, target);
      expect(calls).toEqual([
        ['text', text],
        ['thought', null],
      ]);
    },
  );

  // 【補足】空白だけの未確定思考は履歴に書かずに捨てる。
  it.each(['', ' \n\t'])(
    'clears blank pending thinking %j without adding it to history',
    (text) => {
      const { target, calls } = createDisplayTarget();
      target.thinkingTextState.append(text);
      applyAssistantStreamDelta({ type: 'text_delta', text: 'Hello' }, target);
      expect(calls).toEqual([
        ['text', 'Hello'],
        ['thought', null],
      ]);
      expect(target.thinkingTextState.takePending()).toBe('');
    },
  );

  // 【補足】既に履歴に記録済みの思考と同じ内容（前後の空白違い）は、もう一度は書かない。
  it('clears duplicate pending thinking without adding it to history again', () => {
    const { target, calls } = createDisplayTarget();
    target.thinkingTextState.markPersisted(thinking);
    target.thinkingTextState.append(` \n${thinking} \n`);
    applyAssistantStreamDelta({ type: 'text_delta', text: 'Hello' }, target);
    expect(calls).toEqual([
      ['text', 'Hello'],
      ['thought', null],
    ]);
    expect(target.thinkingTextState.takePending()).toBe('');
    expect(target.thinkingTextState.markPersisted(thinking)).toBe(false);
  });

  // 【補足】本文の後に新しい思考が始まった場合は別の区切りとして扱い、次の本文の前に履歴へ書く。以前の重複判定キーは保持される。
  it('starts a new thinking segment after text while retaining prior history keys', () => {
    const { target, calls } = createDisplayTarget();
    target.thinkingTextState.append(thinking);
    applyAssistantStreamDelta({ type: 'text_delta', text: 'First' }, target);
    calls.length = 0;
    applyAssistantStreamDelta(
      { type: 'thinking_delta', text: '**Next**\nMore details' },
      target,
    );
    applyAssistantStreamDelta({ type: 'text_delta', text: 'Second' }, target);
    const nextThought = { subject: 'Next', description: 'More details' };
    expect(calls).toEqual([
      ['thought', nextThought],
      ['history', { type: 'thinking', thought: nextThought }],
      ['text', 'Second'],
      ['thought', null],
    ]);
    expect(target.thinkingTextState.markPersisted(thinking)).toBe(false);
  });
});
