/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: チャネル配信（channel delivery: 実行結果を Slack/Telegram 等の
// 外部チャットチャネルのユーザー/チャットへ送る機能）の、プロセス間通信（IPC）メッセージ定義と検証。
// 送信側: packages/cli/src/serve/channel-worker-supervisor.ts（デーモン）が
//   createChannelDeliveryMessage() でメッセージを作り、チャネルワーカー子プロセスへ送る。
// 受信側: packages/cli/src/commands/channel/daemon-worker.ts（ワーカー）が isChannelDeliveryMessage() で
//   検証し、配信結果を ChannelDeliveryResultMessage で返す。supervisor は isChannelDeliveryResultMessage() で検証する。
// IPC で届く値は信頼できないので、型ガード関数で実行時に形を厳密に検査する（TypeScript の型は実行時に残らないため）。

import { randomUUID } from 'node:crypto';

import {
  CHANNEL_DELIVERY_ERROR_CODES,
  type ChannelDeliveryErrorCode,
} from '@qwen-code/acp-bridge/bridgeOptions';

export { CHANNEL_DELIVERY_ERROR_CODES, type ChannelDeliveryErrorCode };

// 【補足】配信失敗を表すエラー。code（例: 'channel_delivery_invalid'）で原因種別を機械的に判別できる。
// コンストラクタ引数の `readonly code` は TypeScript の「パラメータプロパティ」で、
// 引数宣言だけでフィールド定義と代入を兼ねる（Java の this.code = code が不要）。
export class ChannelDeliveryError extends Error {
  constructor(
    readonly code: ChannelDeliveryErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'ChannelDeliveryError';
  }
}

export function isChannelDeliveryErrorCode(
  value: unknown,
): value is ChannelDeliveryErrorCode {
  return typeof value === 'string' && CHANNEL_DELIVERY_ERROR_CODES.has(value);
}

// 【補足】instanceof だけでなく「code と message を持つオブジェクト」も ChannelDeliveryError とみなす。
// IPC 経由で JSON シリアライズされたエラーはクラス情報を失うため、構造で判定する必要がある。
export function isChannelDeliveryError(
  value: unknown,
): value is ChannelDeliveryError {
  return (
    value instanceof ChannelDeliveryError ||
    (typeof value === 'object' &&
      value !== null &&
      isChannelDeliveryErrorCode((value as { code?: unknown }).code) &&
      typeof (value as { message?: unknown }).message === 'string')
  );
}

// 【補足】配信要求本体。target はユニオン型で「ユーザー宛て（DM）」か「チャット（グループ）宛て」のどちらか。
export interface ChannelDeliveryRequest {
  deliveryId: string;
  channelName: string;
  target: { type: 'user'; id: string } | { type: 'chat'; id: string };
  text: string;
}

export interface ChannelDeliveryRequestMessage {
  type: 'channel_delivery';
  id: string;
  expiresAt: number;
  request: ChannelDeliveryRequest;
}

// 【補足】結果メッセージは ok で分岐する判別可能ユニオン（discriminated union）。
// ok: false のときだけ code と error を持つ。id は要求メッセージの id と対応付けるために使う。
export type ChannelDeliveryResultMessage =
  | { type: 'channel_delivery_result'; id: string; ok: true }
  | {
      type: 'channel_delivery_result';
      id: string;
      ok: false;
      code: ChannelDeliveryErrorCode;
      error: string;
    };

export interface ChannelDeliveryAccepted {
  delivered: true;
}

// 【補足】IPC 応答のタイムアウト（30 秒）、同時配信数の上限、本文の最大長（文字数）。
// expiresAt = 作成時刻 + タイムアウトをメッセージに埋め込み、受信側が期限切れを判断できるようにする。
export const CHANNEL_DELIVERY_IPC_TIMEOUT_MS = 30_000;
export const MAX_CHANNEL_DELIVERIES_IN_FLIGHT = 16;
export const MAX_CHANNEL_DELIVERY_TEXT_LENGTH = 100_000;

export function createChannelDeliveryMessage(
  request: ChannelDeliveryRequest,
): ChannelDeliveryRequestMessage {
  return {
    type: 'channel_delivery',
    id: randomUUID(),
    expiresAt: Date.now() + CHANNEL_DELIVERY_IPC_TIMEOUT_MS,
    request,
  };
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

// 【補足】target は type と id 以外のキーを持っていてはならない（余計なフィールドを拒否する厳格な検証）。
function isChannelDeliveryTarget(
  value: unknown,
): value is ChannelDeliveryRequest['target'] {
  if (typeof value !== 'object' || value === null) return false;
  const target = value as Record<string, unknown>;
  return (
    (target['type'] === 'user' || target['type'] === 'chat') &&
    isNonEmptyString(target['id']) &&
    Object.keys(target).every((key) => key === 'type' || key === 'id')
  );
}

function isChannelDeliveryRequest(
  value: unknown,
): value is ChannelDeliveryRequest {
  if (typeof value !== 'object' || value === null) return false;
  const request = value as Record<string, unknown>;
  return (
    isNonEmptyString(request['deliveryId']) &&
    isNonEmptyString(request['channelName']) &&
    isChannelDeliveryTarget(request['target']) &&
    isNonEmptyString(request['text']) &&
    request['text'].length <= MAX_CHANNEL_DELIVERY_TEXT_LENGTH
  );
}

export function isChannelDeliveryMessage(
  value: unknown,
): value is ChannelDeliveryRequestMessage {
  if (typeof value !== 'object' || value === null) return false;
  const message = value as Record<string, unknown>;
  return (
    message['type'] === 'channel_delivery' &&
    isNonEmptyString(message['id']) &&
    typeof message['expiresAt'] === 'number' &&
    Number.isFinite(message['expiresAt']) &&
    isChannelDeliveryRequest(message['request'])
  );
}

export function isChannelDeliveryResultMessage(
  value: unknown,
): value is ChannelDeliveryResultMessage {
  if (typeof value !== 'object' || value === null) return false;
  const message = value as Record<string, unknown>;
  if (
    message['type'] !== 'channel_delivery_result' ||
    !isNonEmptyString(message['id']) ||
    typeof message['ok'] !== 'boolean'
  ) {
    return false;
  }
  // 【補足】成功結果は追加フィールド不要。失敗結果は既知のエラーコードと文字列のエラーメッセージが必須。
  if (message['ok']) return true;
  return (
    isChannelDeliveryErrorCode(message['code']) &&
    typeof message['error'] === 'string'
  );
}
