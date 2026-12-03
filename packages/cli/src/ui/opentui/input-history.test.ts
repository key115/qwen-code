/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Verifies the OpenTUI composer history navigation mirrors the original
 * useInputHistory hook semantics (newest-first traversal, draft stash and
 * restore, reset after submit).
 *
 * 日本語
 * OpenTUI 版の入力欄（composer）の履歴移動が、元の useInputHistory フックと同じ動作をするかを検証する
 * （新しいものから順にたどる、入力途中の下書きの退避と復元、送信後のリセット）。
 */

// 【補足】このファイルの役割: input-history.ts の InputHistory クラス（↑/↓キーで過去に送信したプロンプトを呼び出す機能）を検証する。
// コンストラクターには「送信済みメッセージの配列を返す関数」を渡すので、配列が後から増えても最新の内容を参照できる。
// navigateUp(現在の入力) は 1 つ古い履歴を返し、最初の呼び出し時に現在の入力を下書きとして退避する。
// navigateDown() は 1 つ新しい履歴を返し、最新を過ぎると退避していた下書きを返す。移動できなければ null。
import { describe, it, expect } from 'vitest';
import { InputHistory } from './input-history.js';

function makeHistory(messages: string[]): InputHistory {
  return new InputHistory(() => messages);
}

describe('opentui InputHistory (useInputHistory parity)', () => {
  it('returns null when there is no history', () => {
    const history = makeHistory([]);
    expect(history.navigateUp('draft')).toBeNull();
    expect(history.navigateDown()).toBeNull();
  });

  it('navigateUp walks from newest to oldest', () => {
    const history = makeHistory(['first', 'second', 'third']);
    expect(history.navigateUp('draft')).toBe('third');
    expect(history.navigateUp('third')).toBe('second');
    expect(history.navigateUp('second')).toBe('first');
    // already at the oldest entry — no further navigation
    // 日本語: 既に最も古い項目にいる。これ以上は移動しない。
    expect(history.navigateUp('first')).toBeNull();
    expect(history.navigateUp('first')).toBeNull();
  });

  it('navigateDown walks back to newest and restores the draft', () => {
    const history = makeHistory(['first', 'second']);
    expect(history.navigateUp('my draft')).toBe('second');
    expect(history.navigateUp('second')).toBe('first');
    expect(history.navigateDown()).toBe('second');
    // past the newest entry → the original in-progress query comes back
    // 日本語: 最新の項目を過ぎると、入力途中だった元の内容が戻ってくる。
    expect(history.navigateDown()).toBe('my draft');
    // no longer navigating
    // 日本語: もう履歴移動中ではない。
    expect(history.navigateDown()).toBeNull();
  });

  it('navigateDown is a no-op when not navigating', () => {
    const history = makeHistory(['a', 'b']);
    expect(history.navigateDown()).toBeNull();
  });

  it('reset restarts navigation at the newest entry', () => {
    const history = makeHistory(['a', 'b']);
    expect(history.navigateUp('')).toBe('b');
    expect(history.navigateUp('b')).toBe('a');
    history.reset();
    expect(history.isNavigating).toBe(false);
    expect(history.navigateUp('')).toBe('b');
  });

  // 【補足】送信によってメッセージ配列が更新されても、次の履歴移動ではその最新の内容を使うこと。
  it('tracks live message updates (e.g. after a submit)', () => {
    const messages: string[] = ['a'];
    const history = new InputHistory(() => messages);
    expect(history.navigateUp('')).toBe('a');
    history.reset();
    messages.push('b');
    expect(history.navigateUp('')).toBe('b');
  });
});
