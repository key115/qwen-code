/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: displayHistoryProjection.ts のテスト。エージェント本体側から届く
// 「表示用の履歴の変化」（snapshot / append / pending の 3 種類）を UI の履歴状態に反映する処理と、
// 通常のメッセージ由来の履歴追加を抑止するかを決める prepareMessageHistory() を検証する。
// 本番では ui/session/cliSessionBridge.ts から呼ばれ、画面に表示される会話履歴の重複や欠落に直結する。
import { describe, expect, it } from 'vitest';
import type { HistoryItemWithoutId } from '../types.js';
import {
  applyDisplayHistoryChange,
  prepareMessageHistory,
  type DisplayHistoryTarget,
} from './displayHistoryProjection.js';

// 【補足】反映先（DisplayHistoryTarget）の偽実装を作るヘルパー。
// state に履歴の状態を持ち、calls に「どの操作がどの順で呼ばれたか」を記録する。
// 呼び出し順まで検証することで、「履歴を追加してから利用可能にする」などの順序の約束を確認できる。
// `[] as HistoryItemWithoutId[]` の as は型アサーション（キャスト相当）。空配列の要素型を明示するため。
function createTarget() {
  const state = {
    available: false,
    history: [] as HistoryItemWithoutId[],
    pending: null as HistoryItemWithoutId[] | null,
  };
  const calls: string[] = [];
  const target: DisplayHistoryTarget = {
    isHistoryAvailable: () => state.available,
    markHistoryAvailable: () => {
      calls.push('available');
      state.available = true;
    },
    addHistoryItem: (item) => {
      calls.push('history');
      state.history.push(item);
    },
    setPendingHistory: (items) => {
      calls.push('pending');
      state.pending = items;
    },
  };
  return { target, state, calls };
}

describe('display history projection', () => {
  // 【補足】snapshot（履歴全体）は、まだ履歴がないときだけ全件を追加し、その後に「利用可能」の印を付ける。
  // 2 回目以降の snapshot は無視され、履歴が二重に積まれないことを確認する。
  // toBe は参照の同一性を比べるので、項目をコピーせずそのまま渡していることも確認している。
  it('adds only the first snapshot and marks availability after adding history', () => {
    const { target, state, calls } = createTarget();
    const item: HistoryItemWithoutId = { type: 'gemini', text: 'first' };
    applyDisplayHistoryChange({ type: 'snapshot', items: [item] }, target);
    expect(calls).toEqual(['history', 'available']);
    expect(state.history[0]).toBe(item);
    applyDisplayHistoryChange(
      { type: 'snapshot', items: [{ type: 'gemini', text: 'later' }] },
      target,
    );
    expect(state.history).toEqual([item]);
  });

  // 【補足】append（1 件追加）は先に「利用可能」の印を付けてから追加する。snapshot とは順序が逆である点に注意。
  it('marks append availability before adding the original item', () => {
    const { target, state, calls } = createTarget();
    const item: HistoryItemWithoutId = { type: 'gemini', text: 'next' };
    applyDisplayHistoryChange({ type: 'append', item }, target);
    expect(calls).toEqual(['available', 'history']);
    expect(state.history[0]).toBe(item);
  });

  // 【補足】snapshot の追加中に例外が出た場合は「利用可能」にしない。
  // 中途半端な状態で利用可能扱いにすると、次の snapshot が無視されて履歴が欠けたままになるため。
  it('does not mark a snapshot available if adding its history throws', () => {
    const { target, state } = createTarget();
    target.addHistoryItem = () => {
      throw new Error('display failed');
    };
    expect(() =>
      applyDisplayHistoryChange(
        { type: 'snapshot', items: [{ type: 'gemini', text: 'x' }] },
        target,
      ),
    ).toThrow('display failed');
    expect(state.available).toBe(false);
  });

  // 【補足】pending（ストリーミング中の未確定項目）は深いコピーを渡す。元のオブジェクトを後から書き換えても
  // 表示中の内容が変わらないこと（'before' のまま）を確認する。確定済みの履歴には触れず、
  // 空配列を渡せば保留表示が空になることも確認する。
  it('deep-copies pending items while retaining the existing history', () => {
    const { target, state, calls } = createTarget();
    const item: HistoryItemWithoutId = {
      type: 'thinking',
      thought: { subject: 'subject', description: 'before' },
    };
    applyDisplayHistoryChange({ type: 'pending', items: [item] }, target);
    expect(calls).toEqual(['available', 'pending']);
    expect(state.pending).toEqual([item]);
    expect(state.pending?.[0]).not.toBe(item);
    item.thought.description = 'after';
    expect(state.pending?.[0]).toMatchObject({
      thought: { description: 'before' },
    });
    expect(state.history).toEqual([]);
    applyDisplayHistoryChange({ type: 'pending', items: [] }, target);
    expect(state.pending).toEqual([]);
  });

  // 【補足】prepareMessageHistory() の判定表（決定表テスト）。各行が入力条件と期待する抑止結果（suppressed）。
  // 抑止する条件は「(履歴が既にある または 表示用イベント優先) かつ 永続化された履歴からの再生（fallback）でない」。
  // fallback が有効なときだけ保留表示を null でクリアし、それ以外では setPendingHistory を呼ばないことも確認する。
  // テスト名の %j は各行のオブジェクトを JSON 文字列として埋め込む指定。
  // `({ suppressed, ...options })` は分割代入と残余（rest）構文で、期待値以外の項目を options にまとめている。
  it.each([
    {
      historyAvailable: false,
      preferDisplayEvents: false,
      allowDurableDisplayFallback: false,
      suppressed: false,
    },
    {
      historyAvailable: true,
      preferDisplayEvents: false,
      allowDurableDisplayFallback: false,
      suppressed: true,
    },
    {
      historyAvailable: false,
      preferDisplayEvents: true,
      allowDurableDisplayFallback: false,
      suppressed: true,
    },
    {
      historyAvailable: true,
      preferDisplayEvents: true,
      allowDurableDisplayFallback: true,
      suppressed: false,
    },
    {
      historyAvailable: false,
      preferDisplayEvents: false,
      allowDurableDisplayFallback: true,
      suppressed: false,
    },
  ])(
    'keeps display priority and replay fallback for %j',
    ({ suppressed, ...options }) => {
      const { target, state, calls } = createTarget();
      const pending: HistoryItemWithoutId[] = [
        { type: 'gemini', text: 'pending' },
      ];
      state.pending = pending;
      expect(prepareMessageHistory(options, target.setPendingHistory)).toBe(
        suppressed,
      );
      expect(state.pending).toBe(
        options.allowDurableDisplayFallback ? null : pending,
      );
      expect(calls).toEqual(
        options.allowDurableDisplayFallback ? ['pending'] : [],
      );
    },
  );
});
