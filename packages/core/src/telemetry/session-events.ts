/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { logs } from '@opentelemetry/api-logs';
import type { LogAttributes } from '@opentelemetry/api-logs';
import {
  EVENT_SESSION_END,
  EVENT_SESSION_START,
  SERVICE_NAME,
} from './constants.js';

// The SDK settle-time catch-up in initializeTelemetry and logStartSession can
// both observe the same session in every init mode. Keep session.start
// idempotent so those two legitimate paths cannot duplicate the record.
//
// 日本語
// initializeTelemetry の SDK 安定後の追い付き処理（catch-up）と logStartSession は、どの初期化モードでも
// 同じセッションを両方とも観測しうる。session.start を冪等（idempotent）に保ち、この 2 つの正当な経路が
// 記録を重複させないようにする。
//
// 【補足】このファイルの役割: OTel のログ API（logs.getLogger）でセッション開始・終了イベントを発行する。
// - 呼び出し元: packages/core/src/telemetry/loggers.ts の logStartSession / セッション終了処理、
//   および sdk.ts の initializeTelemetry()（SDK 起動後に、既に始まっていたセッションの開始を補完）、
//   sdk.ts の shutdownTelemetry()（終了時に session.end を出す）。
// - startedSessionId は「既に start を出したセッション ID」の記憶。同じ ID なら 2 回目は無視する。
let startedSessionId: string | undefined;

// 【補足】previousSessionId はセッションが切り替わったとき（loggers.ts の logStartSession に渡された場合）、
// 直前のセッション ID を session.previous_id 属性として残すためのもの。バックエンドでセッションの
// 連続性を追えるようにする意図【推測】。sdk.ts の catch-up 経路では渡されない。
export function emitSessionStart(
  sessionId: string,
  previousSessionId?: string,
): void {
  if (startedSessionId === sessionId) return;
  startedSessionId = sessionId;

  const attributes: LogAttributes = {
    'event.name': EVENT_SESSION_START,
    'event.timestamp': new Date().toISOString(),
    'session.id': sessionId,
    ...(previousSessionId ? { 'session.previous_id': previousSessionId } : {}),
  };

  logs.getLogger(SERVICE_NAME).emit({
    body: 'Session started.',
    attributes,
  });
}

// 【補足】終了イベントを発行する。開始済みとして記憶している ID と一致すれば記憶をクリアし、
// 同じ ID のセッションが再開されたときに再び start を出せるようにする。
export function emitSessionEnd(sessionId: string): void {
  if (startedSessionId === sessionId) {
    startedSessionId = undefined;
  }

  logs.getLogger(SERVICE_NAME).emit({
    body: 'Session ended.',
    attributes: {
      'event.name': EVENT_SESSION_END,
      'event.timestamp': new Date().toISOString(),
      'session.id': sessionId,
    },
  });
}
