/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Pins the idle-flush wiring: a notice deferred while a turn streams must
 * reach the transcript only when `streaming` flips false — flush is the only
 * drain of the handler's pendingNotifications (ink AppContainer parity).
 *
 * 日本語
 * アイドル時 flush の配線を固定する（pin）テスト: ターンのストリーミング中に保留された通知は、
 * `streaming` が false に切り替わった時点で初めてトランスクリプトに届かなければならない。
 * flush はハンドラーの pendingNotifications を吐き出す唯一の手段だからである（Ink の AppContainer と同等）。
 */

// 【補足】このファイルの役割: ./use-update-notice-flush.ts の useUpdateNoticeFlush() の単体テスト。
// 実際の updateEventEmitter（../../utils/updateEventEmitter.ts）に 'update-info' イベントを発行し、
// ../handleAutoUpdate.ts の setUpdateHandler() 経由で addItem が呼ばれるタイミングを確認する。
// addItem はモック（vi.fn）で、渡された履歴項目の text を配列 added に記録するだけにしている。
// これが壊れると、ストリーミング中に来た更新通知が永遠に表示されない不具合が再発する。

// @vitest-environment jsdom

import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { updateEventEmitter } from '../../utils/updateEventEmitter.js';
import type { HistoryItemWithoutId } from '../types.js';
import { useUpdateNoticeFlush } from './use-update-notice-flush.js';

// 【補足】addItem に届いた通知テキストの記録。afterEach で毎回空にする。
const added: string[] = [];
const addItem = vi.fn((item: HistoryItemWithoutId) => {
  const text = (item as { text?: string }).text;
  if (typeof text === 'string') added.push(text);
});
const setUpdateInfo = vi.fn();

afterEach(() => {
  added.length = 0;
  vi.clearAllMocks();
});

// 【補足】フックを renderHook で描画するヘルパー。streaming は再描画（rerender）で切り替えられるよう
// props として渡し、isIdle は ref（{ current }）として固定値で渡す。
function boot(streaming: boolean, isIdle: boolean) {
  // Stable ref identity across renders, like the component's useRef.
  // 実際のコンポーネントの useRef と同様、再描画をまたいで同一の ref オブジェクトを使う。
  const isIdleRef = { current: isIdle };
  return renderHook(
    ({ streaming }) =>
      useUpdateNoticeFlush(addItem, setUpdateInfo, isIdleRef, streaming),
    { initialProps: { streaming } },
  );
}

describe('useUpdateNoticeFlush', () => {
  // 【補足】ストリーミング中に来た通知はすぐには表示されず、streaming=false になった再描画で
  // flush() が呼ばれて初めて addItem に届くこと。
  it('drains the deferred queue when streaming flips false', () => {
    const { rerender } = boot(true, false);
    act(() => {
      updateEventEmitter.emit('update-info', { message: 'Deferred notice' });
    });
    expect(added).toEqual([]);

    rerender({ streaming: false });
    expect(added).toEqual(['Deferred notice']);
  });

  // 【補足】アイドル中（isIdle=true）なら保留せず即座に表示されること。
  it('delivers immediately when not streaming', () => {
    boot(false, true);
    act(() => {
      updateEventEmitter.emit('update-info', { message: 'Right away' });
    });
    expect(added).toEqual(['Right away']);
  });

  // 【補足】streaming=true のままの再描画では flush されず、保留が維持されること
  // （ターン途中で通知が割り込まないことの確認）。
  it('keeps the queue deferred across streaming rerenders', () => {
    const { rerender } = boot(true, false);
    act(() => {
      updateEventEmitter.emit('update-info', { message: 'Mid-turn notice' });
    });
    rerender({ streaming: true });
    expect(added).toEqual([]);

    rerender({ streaming: false });
    expect(added).toEqual(['Mid-turn notice']);
  });
});
