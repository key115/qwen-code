/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Per-session permission side-channel state.
 *
 * The point of these tests is the isolation, not the bookkeeping: the ask facts
 * used to be one process-wide map, so the interesting failure is a second
 * session reading what the first one recorded.
 *
 * 日本語
 * セッション単位の権限確認用の副経路（side-channel）状態のテスト。
 *
 * これらのテストの主眼は記録処理そのものではなく「セッション間の分離」にある。
 * ask の事実（ask facts）は以前プロセス全体で 1 つの Map だったため、
 * 問題になる失敗は「2 つ目のセッションが 1 つ目のセッションの記録を読んでしまう」ことである。
 *
 * 【補足】このファイルの役割: permission-ask-channel.ts の PermissionAskChannel と、
 * ask-handler/ask-facts.ts の createAskFactsStore() を検証する。
 * askFacts は「ツール呼び出し ID → その ask（ユーザーへの許可確認）が誰（prompt/hook/recheck など）
 * によって決着したか」を保持するストアで、プロンプト表示側が record し、実行前ゲートが peek する。
 */

import { describe, it, expect } from 'vitest';
import { PermissionAskChannel } from './permission-ask-channel.js';
import { createAskFactsStore } from './ask-handler/ask-facts.js';

// 【補足】PermissionAskChannel が持つ askFacts ストアの基本動作（上書きマージ・空 ID 無視・
// セッション分離・clear）を確認する。
describe('PermissionAskChannel — ask facts', () => {
  // 【補足】同じ呼び出し ID に 2 回 record すると、後の値で上書き（マージ）されることを確認。
  // ask が prompt → hook の順に決着情報を更新するケースを想定している。
  it('merges a later record into the facts already held for that call', () => {
    const { askFacts } = new PermissionAskChannel();

    askFacts.record('call-1', { winnerParty: 'prompt' });
    askFacts.record('call-1', { winnerParty: 'hook' });

    expect(askFacts.peek('call-1')).toEqual({ winnerParty: 'hook' });
  });

  // 【補足】キーにできない空文字 ID は記録しない（全呼び出しが '' で衝突するのを防ぐ）。
  it('ignores a record with no tool call id to key it by', () => {
    const { askFacts } = new PermissionAskChannel();

    askFacts.record('', { winnerParty: 'prompt' });

    expect(askFacts.peek('')).toBeUndefined();
  });

  // 【補足】このファイルの核心。インスタンス（＝セッション）ごとに独立したストアを持つことを確認する。
  it('keeps one session from reading another session ask facts', () => {
    const first = new PermissionAskChannel();
    const second = new PermissionAskChannel();
    first.askFacts.record('call-1', { winnerParty: 'hook' });

    // The collision a process-wide map allowed: the same tool call id in two
    // sessions, where one session could read what the other recorded.
    // プロセス全体で 1 つの Map だった頃に起きていた衝突: 2 つのセッションで同じツール呼び出し ID が
    // 使われると、一方が他方の記録を読めてしまっていた。
    expect(second.askFacts.peek('call-1')).toBeUndefined();
    expect(first.askFacts.peek('call-1')).toEqual({ winnerParty: 'hook' });
  });

  // 【補足】clear() でそのセッションの記録がすべて消えることを確認（セッションリセット時の掃除を想定）。
  it('clear drops everything the session recorded', () => {
    const { askFacts } = new PermissionAskChannel();
    askFacts.record('call-1', { winnerParty: 'prompt' });
    askFacts.record('call-2', { winnerParty: 'recheck' });

    askFacts.clear();

    expect(askFacts.peek('call-1')).toBeUndefined();
    expect(askFacts.peek('call-2')).toBeUndefined();
  });
});

// 【補足】ストア単体のメモリ上限の検証。ask-facts.ts の MAX_TRACKED（2000 件）を超えたら
// 最古のエントリを追い出す（LRU 的な挙動）ことで、長時間セッションでメモリが際限なく増えるのを防ぐ。
// ここでは 0〜2000 の 2001 件を記録し、call-0 が消え call-2000 が残ることを見ている。
describe('createAskFactsStore', () => {
  it('evicts the oldest entry past the cap rather than growing without limit', () => {
    const store = createAskFactsStore();
    for (let i = 0; i <= 2000; i++) {
      store.record(`call-${i}`, { winnerParty: 'prompt' });
    }

    expect(store.peek('call-0')).toBeUndefined();
    expect(store.peek('call-2000')).toEqual({ winnerParty: 'prompt' });
  });
});
