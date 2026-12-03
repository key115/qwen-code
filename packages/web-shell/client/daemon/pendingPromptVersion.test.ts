/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

// 【補足】このファイルの役割: ./pendingPromptVersion.ts（保留プロンプトキューのサイドチャネル）を検証する。
// daemon からの SSE イベント（pending_prompt_added / started / completed）を受け取るたびに
// バージョン番号を増やし、購読者（hooks/useQueuedPrompts.ts 等）にキューの再取得を促す仕組み。
// 観点: キュー変化イベントでだけバージョンが上がる、購読解除が効く、不正なイベントを弾く、
// 処理済みイベントの削除（consume）、イベントバッファの上限（200 件）。

// 【補足】サイドチャネルはモジュールレベルの変数に状態を持つ（シングルトン）ため、テストごとに
// vi.resetModules() で捨ててから読み込み直し、カウンターやバッファを初期状態に戻す。
async function loadModule() {
  vi.resetModules();
  return await import('./pendingPromptVersion.js');
}

// 【補足】daemon が送る SSE フレーム形式（v: 1, type, data）のテスト用イベントを作るヘルパー。
// `...(cond ? {...} : {})` は条件付きでプロパティを追加する TypeScript/JS の定番イディオム。
// added には text と queuedAt、started には text が付く（実際のイベント形状に合わせている）。
function pendingEvent(type: string, promptId = 'p-1', state?: string) {
  return {
    v: 1,
    type,
    data: {
      sessionId: 's-1',
      promptId,
      ...(state ? { state } : {}),
      ...(type === 'pending_prompt_added'
        ? { text: 'hello', queuedAt: 1 }
        : {}),
      ...(type === 'pending_prompt_started' ? { text: 'hello' } : {}),
    },
  };
}

beforeEach(() => {
  vi.resetModules();
});

describe('pending prompt sidechannel', () => {
  // 【補足】キュー変化の 3 種類のイベントでそれぞれ 1 ずつバージョンが上がり、購読者に通知されること。
  it('bumps queue version for pending-prompt queue events', async () => {
    const sidechannel = await loadModule();
    const listener = vi.fn();
    sidechannel.subscribePendingPromptVersion(listener);

    sidechannel.publishPendingPromptEvent(pendingEvent('pending_prompt_added'));
    sidechannel.publishPendingPromptEvent(
      pendingEvent('pending_prompt_started'),
    );
    sidechannel.publishPendingPromptEvent(
      pendingEvent('pending_prompt_completed', 'p-1', 'completed'),
    );

    expect(listener).toHaveBeenCalledTimes(3);
    expect(sidechannel.getPendingPromptVersion()).toBe(3);
  });

  // 【補足】ターン完了/エラーはキュー自体の変化ではないので、イベント購読者には通知するが
  // バージョンは上げない（キューの無駄な再取得を避ける）。
  it.each(['turn_complete', 'turn_error'] as const)(
    'notifies event subscribers without bumping version for %s events',
    async (type) => {
      const sidechannel = await loadModule();
      const versionListener = vi.fn();
      const eventListener = vi.fn();
      sidechannel.subscribePendingPromptVersion(versionListener);
      sidechannel.subscribePendingPromptEvents(eventListener);

      sidechannel.publishPendingPromptEvent({
        v: 1,
        type,
        data: { sessionId: 's-1', promptId: 'p-1' },
      });

      expect(eventListener).toHaveBeenCalledTimes(1);
      expect(versionListener).not.toHaveBeenCalled();
      expect(sidechannel.getPendingPromptVersion()).toBe(0);
    },
  );

  // 【補足】subscribe が返す関数を呼ぶと購読解除される（React の useEffect のクリーンアップで使う形）。
  // 解除後も内部のバージョンは上がる（1）が、リスナーは呼ばれない。
  it('stops notifying unsubscribed listeners', async () => {
    const sidechannel = await loadModule();
    const versionListener = vi.fn();
    const eventListener = vi.fn();
    const unsubscribeVersion =
      sidechannel.subscribePendingPromptVersion(versionListener);
    const unsubscribeEvents =
      sidechannel.subscribePendingPromptEvents(eventListener);

    unsubscribeVersion();
    unsubscribeEvents();

    sidechannel.publishPendingPromptEvent({
      v: 1,
      type: 'pending_prompt_added',
      data: { sessionId: 's-1', promptId: 'p-1' },
    });

    expect(eventListener).not.toHaveBeenCalled();
    expect(versionListener).not.toHaveBeenCalled();
    expect(sidechannel.getPendingPromptVersion()).toBe(1);
  });

  // 【補足】data が無い、promptId が無いイベントは対象外と判定する型ガード（isPendingPromptEvent）の確認。
  it('rejects malformed pending prompt events', async () => {
    const sidechannel = await loadModule();

    expect(
      sidechannel.isPendingPromptEvent({ type: 'pending_prompt_added' }),
    ).toBe(false);
    expect(
      sidechannel.isPendingPromptEvent({
        type: 'pending_prompt_added',
        data: { sessionId: 's-1' },
      }),
    ).toBe(false);
    expect(
      sidechannel.isPendingPromptEvent({
        type: 'pending_prompt_started',
        data: { sessionId: 's-1', promptId: 'p-1' },
      }),
    ).toBe(true);
  });

  // 【補足】consume は渡したイベント（オブジェクトの参照）だけを取り除き、未処理のものは残す。
  // 取得と消費の間に新しいイベントが届いても取りこぼさないための設計。
  it('consume removes only handled event identities', async () => {
    const sidechannel = await loadModule();
    const first = pendingEvent('pending_prompt_added', 'p-1');
    const second = pendingEvent('pending_prompt_started', 'p-2');
    sidechannel.publishPendingPromptEvent(first);
    sidechannel.publishPendingPromptEvent(second);
    const snapshot = sidechannel.getPendingPromptEvents();

    sidechannel.consumePendingPromptEvents([snapshot[0]!]);

    expect(sidechannel.getPendingPromptEvents()).toEqual([second]);
  });

  // 【補足】205 件発行するとバッファは最大 200 件に制限され、古い 5 件（p-0〜p-4）が捨てられる。
  // 購読者が consume しないままでもメモリが際限なく増えないようにするため。
  it('caps the event buffer and evicts oldest events', async () => {
    const sidechannel = await loadModule();
    for (let i = 0; i < 205; i++) {
      sidechannel.publishPendingPromptEvent(
        pendingEvent('pending_prompt_added', `p-${i}`),
      );
    }

    const events = sidechannel.getPendingPromptEvents();
    expect(events).toHaveLength(200);
    expect(events[0]?.data.promptId).toBe('p-5');
    expect(events[199]?.data.promptId).toBe('p-204');
  });
});
