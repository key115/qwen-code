/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  MAX_CHANNEL_DELIVERY_TEXT_LENGTH,
  normalizeChannelDelivery,
  normalizeChannelDeliveryText,
  parseChannelDelivery,
} from './channel-delivery.js';

// 【補足】このファイルの役割: channel-delivery.ts（HTTP API で受け取る公開用の配信指定 delivery の検証と、
// 内部の配信要求への正規化）の単体テスト。呼び出し元は serve/routes/session.ts や routes/scheduled-tasks.ts。
// 外部から来る JSON を厳密に検証できているか、本文が IPC 上限に収まるよう安全に切り詰められるかを確かめる。

// 【補足】正しい形の公開用 delivery 指定（kind: 'channel' と宛先 target）。
const delivery = {
  kind: 'channel' as const,
  target: {
    channelName: 'dingtalk',
    type: 'user' as const,
    id: 'user-1',
  },
};

describe('channel delivery contract', () => {
  // 【補足】正しい形はそのまま（同じ内容で）返されること。
  it('parses the exact public target shape', () => {
    expect(parseChannelDelivery(delivery)).toEqual(delivery);
  });

  // 【補足】不正な形はすべて 'Invalid channel delivery.' で例外になること。順に:
  // null / 空 / kind が 'channel' 以外 / channelName を target の外に置いた旧形式 / 未知の余分なキー /
  // 空白だけの channelName / 未知の宛先種別 'topic' / 空の id / サポート外の threadId。
  // 余分なキーも拒否するのは、クライアントの指定ミスを黙って無視しないための厳格な検証。
  it.each([
    null,
    {},
    { ...delivery, kind: 'webhook' },
    { kind: 'channel', channelName: 'dingtalk', target: delivery.target },
    { ...delivery, extra: true },
    { ...delivery, target: { ...delivery.target, channelName: ' ' } },
    { ...delivery, target: { ...delivery.target, type: 'topic' } },
    { ...delivery, target: { ...delivery.target, id: '' } },
    { ...delivery, target: { ...delivery.target, threadId: 'thread-1' } },
  ])('rejects malformed public delivery %#', (value) => {
    expect(() => parseChannelDelivery(value)).toThrow(
      'Invalid channel delivery.',
    );
  });

  // 【補足】本文が上限を超えたときの切り詰めを検証する。
  // 1. まず上限 + 1 文字の本文を切り詰めて、切り詰め注記の直前までに残る文字数（prefixLimit）を求める。
  // 2. ちょうど切れ目に絵文字 😀（UTF-16 ではサロゲートペア = 2 コード単位）がまたがる本文を作る。
  // 3. 切り詰め後の長さが上限以下で、注記が付き、注記直前に上位サロゲート 0xD83D が単独で残っていないことを確認する。
  // 【補足】JavaScript の文字列長は UTF-16 コード単位数なので、素朴に slice するとサロゲートペアが割れて文字化けする。
  it('normalizes and safely bounds delivery text for worker IPC', () => {
    const baseline = normalizeChannelDeliveryText(
      'x'.repeat(MAX_CHANNEL_DELIVERY_TEXT_LENGTH + 1),
    );
    const prefixLimit = baseline.indexOf('\n\n[Channel delivery truncated');
    const oversized = `${'x'.repeat(prefixLimit - 1)}😀${'x'.repeat(MAX_CHANNEL_DELIVERY_TEXT_LENGTH)}`;
    const request = normalizeChannelDelivery('prompt-1', delivery, oversized);

    expect(request).toMatchObject({
      deliveryId: 'prompt-1',
      channelName: 'dingtalk',
      target: { type: 'user', id: 'user-1' },
    });
    expect(request.text.length).toBeLessThanOrEqual(
      MAX_CHANNEL_DELIVERY_TEXT_LENGTH,
    );
    expect(request.text).toContain('[Channel delivery truncated');
    const suffixStart = request.text.indexOf('\n\n[Channel delivery truncated');
    expect(request.text.charCodeAt(suffixStart - 1)).not.toBe(0xd83d);
  });

  // 【補足】空白だけの本文はワーカーへ送る前に例外で拒否されること（無意味な配信を防ぐ）。
  it('rejects empty text before worker IPC', () => {
    expect(() => normalizeChannelDelivery('prompt-1', delivery, '  ')).toThrow(
      'Channel delivery text is empty.',
    );
  });
});
