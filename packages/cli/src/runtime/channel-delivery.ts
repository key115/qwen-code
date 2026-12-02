/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: HTTP API で受け取る「公開用」チャネル配信指定（delivery）の検証と、
// 内部の配信要求（ChannelDeliveryRequest）への正規化。
// 呼び出し元: packages/cli/src/serve/routes/session.ts・routes/scheduled-tasks.ts（リクエストボディの
// delivery を parseChannelDelivery で検証）、serve/hosted-channel-session.ts。
// IPC メッセージ側の定義は同ディレクトリの channel-delivery-ipc.ts にある。

import {
  MAX_CHANNEL_DELIVERY_NAME_LENGTH,
  MAX_CHANNEL_DELIVERY_TARGET_ID_LENGTH,
} from '@qwen-code/qwen-code-core';
import {
  ChannelDeliveryError,
  MAX_CHANNEL_DELIVERY_TEXT_LENGTH,
  type ChannelDeliveryRequest,
} from './channel-delivery-ipc.js';

export {
  MAX_CHANNEL_DELIVERY_NAME_LENGTH,
  MAX_CHANNEL_DELIVERY_TARGET_ID_LENGTH,
  MAX_CHANNEL_DELIVERY_TEXT_LENGTH,
};

const TRUNCATED_TEXT_SUFFIX =
  '\n\n[Channel delivery truncated because the result exceeded the delivery size limit.]';

// 【補足】API クライアントが指定する配信先。{ kind: 'channel', target: { channelName, type, id } } の形。
export interface PublicChannelDelivery {
  kind: 'channel';
  target: {
    channelName: string;
    type: 'user' | 'chat';
    id: string;
  };
}

function isBoundedString(value: unknown, maxLength: number): value is string {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    value.length <= maxLength
  );
}

// 【補足】unknown 値を検証して PublicChannelDelivery を返す。形が不正（余計なキー、長さ超過、
// 空白のみの文字列など）なら 'channel_delivery_invalid' の ChannelDeliveryError を投げる。
// 戻り値は検証済みフィールドだけで組み立て直し、入力オブジェクトの参照を外に漏らさない。
export function parseChannelDelivery(value: unknown): PublicChannelDelivery {
  if (typeof value !== 'object' || value === null) {
    throw new ChannelDeliveryError(
      'channel_delivery_invalid',
      'Invalid channel delivery.',
    );
  }
  const delivery = value as Record<string, unknown>;
  const rawTarget = delivery['target'];
  if (
    delivery['kind'] !== 'channel' ||
    typeof rawTarget !== 'object' ||
    rawTarget === null ||
    !Object.keys(delivery).every((key) => key === 'kind' || key === 'target')
  ) {
    throw new ChannelDeliveryError(
      'channel_delivery_invalid',
      'Invalid channel delivery.',
    );
  }
  const target = rawTarget as Record<string, unknown>;
  if (
    !isBoundedString(target['channelName'], MAX_CHANNEL_DELIVERY_NAME_LENGTH) ||
    (target['type'] !== 'user' && target['type'] !== 'chat') ||
    !isBoundedString(target['id'], MAX_CHANNEL_DELIVERY_TARGET_ID_LENGTH) ||
    !Object.keys(target).every(
      (key) => key === 'channelName' || key === 'type' || key === 'id',
    )
  ) {
    throw new ChannelDeliveryError(
      'channel_delivery_invalid',
      'Invalid channel delivery.',
    );
  }
  return {
    kind: 'channel',
    target: {
      channelName: target['channelName'],
      type: target['type'],
      id: target['id'],
    },
  };
}

// 【補足】本文が上限を超える場合、末尾に「切り詰めた」旨の注記を付けて上限内に収める。
// JavaScript の文字列は UTF-16 なので、切れ目が上位サロゲート（0xD800〜0xDBFF）で終わると
// 絵文字などが壊れた片割れになる。その場合は 1 コード単位余分に削ってペアを壊さないようにする。
export function normalizeChannelDeliveryText(text: string): string {
  if (text.length <= MAX_CHANNEL_DELIVERY_TEXT_LENGTH) return text;
  const prefixLimit =
    MAX_CHANNEL_DELIVERY_TEXT_LENGTH - TRUNCATED_TEXT_SUFFIX.length;
  let prefix = text.slice(0, prefixLimit);
  const lastCodeUnit = prefix.charCodeAt(prefix.length - 1);
  if (lastCodeUnit >= 0xd800 && lastCodeUnit <= 0xdbff) {
    prefix = prefix.slice(0, -1);
  }
  return `${prefix}${TRUNCATED_TEXT_SUFFIX}`;
}

// 【補足】公開用の配信指定と本文から、ワーカーへ送る内部の配信要求を組み立てる。空本文はエラー。
export function normalizeChannelDelivery(
  deliveryId: string,
  delivery: PublicChannelDelivery,
  text: string,
): ChannelDeliveryRequest {
  if (typeof text !== 'string' || text.trim().length === 0) {
    throw new ChannelDeliveryError(
      'channel_delivery_invalid',
      'Channel delivery text is empty.',
    );
  }
  return {
    deliveryId,
    channelName: delivery.target.channelName,
    target: { type: delivery.target.type, id: delivery.target.id },
    text: normalizeChannelDeliveryText(text),
  };
}
