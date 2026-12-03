/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  CHANNEL_DELIVERY_IPC_TIMEOUT_MS,
  MAX_CHANNEL_DELIVERY_TEXT_LENGTH,
  ChannelDeliveryError,
  createChannelDeliveryMessage,
  isChannelDeliveryError,
  isChannelDeliveryMessage,
  isChannelDeliveryResultMessage,
} from './channel-delivery-ipc.js';

// 【補足】このファイルの役割: channel-delivery-ipc.ts（デーモン ↔ チャネルワーカー子プロセス間で
// 「外部チャットへ配信して」と依頼する IPC メッセージ）の生成関数と型ガード関数の単体テスト。
// IPC で届く値は信頼できないため、型ガードが不正な形を確実に弾くことが重要になる。
// 送信側は serve/channel-worker-supervisor.ts、受信側は commands/channel/daemon-worker.ts。

// 【補足】テスト全体で使う正しい形の配信要求（ChannelDeliveryRequest）。
// `'chat' as const` は文字列をリテラル型 'chat' として扱わせる指定（string に広がらないようにする）。
const request = {
  deliveryId: 'delivery-1',
  channelName: 'dingtalk-main',
  target: { type: 'chat' as const, id: 'group-1' },
  text: 'inspection result',
};

describe('channel delivery IPC', () => {
  // 【補足】createChannelDeliveryMessage() が UUID 形式の id と、
  // 「現在時刻 + タイムアウト」の有効期限 expiresAt を付けたメッセージを作ることを確認する。
  // 期限は呼び出し前後の Date.now() で挟んで検証している（実行時間の揺れに強くするため）。
  it('creates a bounded request message', () => {
    const before = Date.now();
    const message = createChannelDeliveryMessage(request);

    expect(message).toMatchObject({ type: 'channel_delivery', request });
    expect(message.id).toMatch(/^[0-9a-f-]{36}$/u);
    expect(message.expiresAt).toBeGreaterThanOrEqual(
      before + CHANNEL_DELIVERY_IPC_TIMEOUT_MS,
    );
    expect(message.expiresAt).toBeLessThanOrEqual(
      Date.now() + CHANNEL_DELIVERY_IPC_TIMEOUT_MS,
    );
    expect(isChannelDeliveryMessage(message)).toBe(true);
  });

  // 【補足】it.each で不正なメッセージを列挙し、すべて isChannelDeliveryMessage() が false になることを確認する。
  // 順に: null / 空オブジェクト / 空の id / 無限大の expiresAt / 空白だけの本文 /
  // サポート外の threadId 付き宛先 / 文字数上限超過の本文。`%#` はテスト名にケース番号を埋め込む指定。
  it.each([
    null,
    {},
    { type: 'channel_delivery', id: '', expiresAt: 1, request },
    {
      type: 'channel_delivery',
      id: 'ipc-1',
      expiresAt: Number.POSITIVE_INFINITY,
      request,
    },
    {
      type: 'channel_delivery',
      id: 'ipc-1',
      expiresAt: 1,
      request: { ...request, text: '   ' },
    },
    {
      type: 'channel_delivery',
      id: 'ipc-1',
      expiresAt: 1,
      request: {
        ...request,
        target: { ...request.target, threadId: 'thread-1' },
      },
    },
    {
      type: 'channel_delivery',
      id: 'ipc-1',
      expiresAt: 1,
      request: {
        ...request,
        text: 'x'.repeat(MAX_CHANNEL_DELIVERY_TEXT_LENGTH + 1),
      },
    },
  ])('rejects malformed request messages %#', (message) => {
    expect(isChannelDeliveryMessage(message)).toBe(false);
  });

  // 【補足】ワーカーから返る結果メッセージの検証。成功（ok: true）と既知のエラーコード付き失敗は受け入れ、
  // 未知のエラーコード（'unknown'）は弾くことを確認する。
  it('accepts success and typed failure results', () => {
    expect(
      isChannelDeliveryResultMessage({
        type: 'channel_delivery_result',
        id: 'ipc-1',
        ok: true,
      }),
    ).toBe(true);
    expect(
      isChannelDeliveryResultMessage({
        type: 'channel_delivery_result',
        id: 'ipc-1',
        ok: false,
        code: 'channel_delivery_rejected',
        error: 'Recipient rejected.',
      }),
    ).toBe(true);
    expect(
      isChannelDeliveryResultMessage({
        type: 'channel_delivery_result',
        id: 'ipc-1',
        ok: false,
        code: 'unknown',
        error: 'nope',
      }),
    ).toBe(false);
  });

  // 【補足】isChannelDeliveryError() はクラスのインスタンス（instanceof）だけでなく、
  // 「既知の code と message を持つ素のオブジェクト」も配信エラーとみなすことを確認する。
  // 別モジュールインスタンスや JSON 経由で渡ったエラーはクラス情報を失うため、構造で判定する必要がある。
  it('recognizes public delivery errors across module instances', () => {
    expect(
      isChannelDeliveryError(
        new ChannelDeliveryError(
          'channel_delivery_failed',
          'Platform send failed.',
        ),
      ),
    ).toBe(true);
    expect(
      isChannelDeliveryError({
        code: 'channel_worker_unavailable',
        message: 'Worker stopped.',
      }),
    ).toBe(true);
    expect(isChannelDeliveryError({ code: 'unknown', message: 'nope' })).toBe(
      false,
    );
  });
});
