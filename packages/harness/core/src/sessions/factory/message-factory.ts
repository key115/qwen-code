/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Message } from '../domain/interface/message/message.js';
import type { MessageStamp } from '../domain/interface/stamp/message-stamp.js';
import { MessageImpl } from '../domain/impl/message/message-impl.js';

/**
 * Builds a fully populated {@link Message} from a stamp.
 *
 * Default-value logic lives here, keeping {@link MessageImpl} empty after
 * construction.
 *
 * 日本語
 * スタンプから、全フィールドを埋めた Message を組み立てる。
 *
 * 既定値のロジックはここに置き、MessageImpl は生成直後は空のままにしておく。
 *
 * 【補足】このファイルの役割: Message 生成の唯一の窓口。session-factory.ts / turn-factory.ts、
 * およびトランスクリプト読み込み側（infra/reader 配下）から呼ばれる。
 * 既定値: uuid/sessionId は ''、parent は null（ルート）、timestamp は現在時刻、role は 'user'、
 * isMeta/isSidechain は false。
 */
export function buildMessage(stamp: MessageStamp): Message {
  const message = new MessageImpl();
  message.uuid = stamp.uuid ?? '';
  message.sessionId = stamp.sessionId ?? '';
  message.turnId = stamp.turnId;
  message.parent = stamp.parent ?? null;
  message.logicalParent = stamp.logicalParent;
  message.sidechainOf = stamp.sidechainOf;
  message.timestamp = stamp.timestamp ?? new Date().toISOString();
  message.role = stamp.role ?? 'user';
  message.payload = stamp.payload;
  message.promptId = stamp.promptId;
  message.requestSetId = stamp.requestSetId;
  message.agentId = stamp.agentId;
  message.forkedFrom = stamp.forkedFrom;
  message.meta = stamp.isMeta ?? false;
  message.sidechain = stamp.isSidechain ?? false;
  message.origin = stamp.origin;
  return message;
}
