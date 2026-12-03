/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { ChannelDeliveryAuthorizationStore } from './channel-delivery-authorization.js';

// 【補足】このファイルの役割: ./channel-delivery-authorization.ts の ChannelDeliveryAuthorizationStore のテスト。
// このストアは「エージェントがチャネル（DingTalk 等）へメッセージを送ってよいか」を、デーモンが事前に
// 発行した許可と照合する仕組み。許可の発行元は 2 種類:
//  - prompt: チャネルから届いたプロンプトへの返信（authorizePrompt で登録、1 回限り）
//  - scheduled: スケジュールタスクの発火による配信（registerScheduledTask で登録）
// consume() が true を返したときだけ配信が許される（本番では ./run-qwen-serve.ts の配信ハンドラが呼ぶ）。
// 許可漏れや再利用（リプレイ）があると、任意の宛先への送信や二重送信につながるため、境界条件を細かく検証する。

// 【補足】全テスト共通のワークスペースと配信先。`as const` は 'user' をただの string ではなく
// リテラル型 'user' として扱わせる指定（型 'user' | 'chat' に適合させるため）。
const workspace = '/workspace/project';
const target = {
  channelName: 'dingtalk',
  type: 'user' as const,
  id: 'user-1',
};

describe('ChannelDeliveryAuthorizationStore', () => {
  // 【補足】prompt の許可はワンショット: 1 回目の consume は true、同じ配信をもう一度送ると false
  // （同じ返信の二重送信を防ぐ）。
  it('accepts an authorized prompt target exactly once', () => {
    const store = new ChannelDeliveryAuthorizationStore();
    store.authorizePrompt(workspace, {
      sessionId: 'session-1',
      deliveryId: 'prompt-1',
      target,
    });

    const delivery = {
      sessionId: 'session-1',
      deliveryId: 'prompt-1',
      source: 'prompt' as const,
      promptId: 'prompt-1',
      target,
    };
    expect(store.consume(workspace, delivery)).toBe(true);
    expect(store.consume(workspace, delivery)).toBe(false);
  });

  // 【補足】手順:
  //  1. 許可登録前の consume は false（未登録の配信は拒否）
  //  2. 登録後、宛先 ID が違う（user-2）配信は false
  //  3. その失敗で許可が消費されず、正しい宛先なら true になる
  // 3 が重要: 不正な要求 1 回で正規の返信が送れなくなる（許可を潰される）ことを防ぐ。
  // `{ ...base, target }` はスプレッド構文で base のプロパティをコピーして target を追加したオブジェクト。
  it('rejects an unregistered prompt and preserves authorization after a target mismatch', () => {
    const store = new ChannelDeliveryAuthorizationStore();
    const base = {
      sessionId: 'session-1',
      deliveryId: 'prompt-1',
      source: 'prompt' as const,
      promptId: 'prompt-1',
    };
    expect(store.consume(workspace, { ...base, target })).toBe(false);

    store.authorizePrompt(workspace, {
      sessionId: 'session-1',
      deliveryId: 'prompt-1',
      target,
    });
    expect(
      store.consume(workspace, {
        ...base,
        target: { ...target, id: 'user-2' },
      }),
    ).toBe(false);
    expect(store.consume(workspace, { ...base, target })).toBe(true);
  });

  // 【補足】定期実行（recurring: true）タスクの検証。deliveryId は `${taskId}:${firedAt}` の形式。
  //  1. lastFiredAt=1000 より新しい firedAt=2000 の発火は許可される
  //  2. 同じタスクを再登録（lastFiredAt=1000 のまま）しても、既に消費した 2000 の再送（リプレイ）は拒否
  //     → 再登録で「最後に消費した時刻」が巻き戻らないことの確認
  //  3. firedAt=3000 でも宛先が変われば拒否
  //  4. 正しい宛先の firedAt=3000 は許可（定期タスクは何度でも、時刻が単調増加する限り使える）
  it('accepts monotonic recurring fires and rejects replay or target changes', () => {
    const store = new ChannelDeliveryAuthorizationStore();
    store.registerScheduledTask(workspace, {
      sessionId: 'session-1',
      taskId: 'task-1',
      target,
      recurring: true,
      lastFiredAt: 1_000,
    });

    const fire = {
      sessionId: 'session-1',
      deliveryId: 'task-1:2000',
      source: 'scheduled' as const,
      taskId: 'task-1',
      firedAt: 2_000,
      target,
    };
    expect(store.consume(workspace, fire)).toBe(true);
    store.registerScheduledTask(workspace, {
      sessionId: 'session-1',
      taskId: 'task-1',
      target,
      recurring: true,
      lastFiredAt: 1_000,
    });
    expect(store.consume(workspace, fire)).toBe(false);
    expect(
      store.consume(workspace, {
        ...fire,
        deliveryId: 'task-1:3000',
        firedAt: 3_000,
        target: { ...target, id: 'user-2' },
      }),
    ).toBe(false);
    expect(
      store.consume(workspace, {
        ...fire,
        deliveryId: 'task-1:3000',
        firedAt: 3_000,
      }),
    ).toBe(true);
  });

  // 【補足】一回限り（recurring: false）のスケジュールタスクは、1 回消費したら後の発火（より新しい時刻でも）は拒否。
  it('consumes a one-shot scheduled authorization once', () => {
    const store = new ChannelDeliveryAuthorizationStore();
    store.registerScheduledTask(workspace, {
      sessionId: 'session-1',
      taskId: 'task-1',
      target,
      recurring: false,
      lastFiredAt: 1_000,
    });

    const fire = {
      sessionId: 'session-1',
      deliveryId: 'task-1:2000',
      source: 'scheduled' as const,
      taskId: 'task-1',
      firedAt: 2_000,
      target,
    };
    expect(store.consume(workspace, fire)).toBe(true);
    expect(
      store.consume(workspace, {
        ...fire,
        deliveryId: 'task-1:3000',
        firedAt: 3_000,
      }),
    ).toBe(false);
  });
});
