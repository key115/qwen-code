/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ui/state/pendingAssistantTextStore.ts のテスト。
// このストアはモデルの回答がストリーミング中で「まだ履歴に確定していないテキスト」を保持し、
// subscribe/getSnapshot で React（useSyncExternalStore）から購読される。ui/session/cliSessionBridge.ts が利用している。
// 差分ごとに追記（append）され、確定時や復元時に replace で置き換えられる。
import { describe, expect, it, vi } from 'vitest';
import { createPendingAssistantTextStore } from './pendingAssistantTextStore.js';

describe('createPendingAssistantTextStore', () => {
  // 【補足】セッション復元時に渡された初期テキストを、前後の空白も含めて加工せずに保持すること。
  it('reads restored text without changing it', () => {
    const state = createPendingAssistantTextStore(' restored ');
    expect(state.getSnapshot()).toBe(' restored ');
  });

  // 【補足】リスナーが呼ばれる時点で getSnapshot() が既に新しい値になっていること（通知と更新の順序）を検証する。
  // 逆順だと React が古い値で描画してしまう。'你' '好' は多バイト文字でも順序どおり連結されるかの確認。
  it('appends in order and notifies after updating the snapshot', () => {
    const state = createPendingAssistantTextStore();
    const snapshots: string[] = [];
    state.subscribe(() => snapshots.push(state.getSnapshot()));
    state.append('你');
    state.append('好');
    expect(snapshots).toEqual(['你', '你好']);
  });

  it('replaces restored text and clears pending text', () => {
    const state = createPendingAssistantTextStore('old');
    const snapshots: string[] = [];
    state.subscribe(() => snapshots.push(state.getSnapshot()));
    state.replace('new');
    state.replace('');
    expect(snapshots).toEqual(['new', '']);
  });

  // 【補足】値が変わらない操作（同じ文字列で replace、空文字の append）では通知しない。不要な再描画を防ぐため。
  it('does not notify when text is unchanged', () => {
    const state = createPendingAssistantTextStore('same');
    const listener = vi.fn();
    state.subscribe(listener);
    state.replace('same');
    state.append('');
    expect(listener).not.toHaveBeenCalled();
  });

  it('unsubscribes one listener while retaining other subscribers', () => {
    const state = createPendingAssistantTextStore();
    const removed = vi.fn();
    const retained = vi.fn();
    const unsubscribe = state.subscribe(removed);
    state.subscribe(retained);
    unsubscribe();
    state.append('text');
    expect(removed).not.toHaveBeenCalled();
    expect(retained).toHaveBeenCalledOnce();
  });

  // 【補足】ストアはセッションごとに別インスタンスで、互いに状態や通知が混ざらないことを確認する。
  it('keeps separate session instances isolated', () => {
    const first = createPendingAssistantTextStore('first');
    const second = createPendingAssistantTextStore('second');
    const listener = vi.fn();
    second.subscribe(listener);
    first.append('!');
    expect(first.getSnapshot()).toBe('first!');
    expect(second.getSnapshot()).toBe('second');
    expect(listener).not.toHaveBeenCalled();
  });

  it('allows a listener to subscribe again after cleanup', () => {
    const state = createPendingAssistantTextStore();
    const listener = vi.fn();
    const unsubscribe = state.subscribe(listener);
    unsubscribe();
    state.subscribe(listener);
    state.append('text');
    expect(listener).toHaveBeenCalledOnce();
  });
});
