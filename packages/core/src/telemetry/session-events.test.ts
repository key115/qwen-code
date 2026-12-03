/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { logs } from '@opentelemetry/api-logs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { emitSessionEnd, emitSessionStart } from './session-events.js';

// 【補足】このファイルの役割: session-events.ts の emitSessionStart / emitSessionEnd の単体テスト。
// これらは OTel のログ API でセッション開始・終了イベント（session.start / session.end）を発行し、
// loggers.ts の logStartSession や sdk.ts の initializeTelemetry()/shutdownTelemetry() から呼ばれる。
// 検証の要点:
// 1. 出力するイベントの body と属性（event.name / session.id / session.previous_id など）が仕様どおりか
// 2. 同じセッションで start が 2 回出ない（冪等性）こと。sdk.ts の追い付き処理と logStartSession の
//    両方が同じセッションを観測しうるため、重複防止が必要。
// 3. end の後は同じ ID でも再び start を出せること

describe('session lifecycle events', () => {
  const emit = vi.fn();

  // 【補足】logs.getLogger をスパイしてダミーの logger（emit だけを持つ）を返させ、
  // 実際の OTel SDK を起動せずに「何が emit されたか」だけを観察する。
  // `as never` は型チェックを黙らせるためのキャスト（Logger の全メソッドを実装しないため）。
  // 【補足】session-events.ts の startedSessionId はモジュールレベル状態でテスト間に残るため、
  // 各テストは互いに異なるセッション ID を使って干渉を避けている。
  beforeEach(() => {
    emit.mockReset();
    vi.spyOn(logs, 'getLogger').mockReturnValue({ emit } as never);
  });

  it('emits the required attributes for session.start', () => {
    emitSessionStart('session-2', 'session-1');

    expect(emit).toHaveBeenCalledWith({
      body: 'Session started.',
      attributes: {
        'event.name': 'session.start',
        'event.timestamp': expect.any(String),
        'session.id': 'session-2',
        'session.previous_id': 'session-1',
      },
    });
  });

  // 【補足】previousSessionId を渡さない場合、session.previous_id 属性自体を出さない
  // （前のセッションからの継続であるかのような誤った記録を残さない）ことを確認する。
  it('does not claim continuation for a replacement session', () => {
    emitSessionStart('replacement-session');

    expect(emit).toHaveBeenCalledWith({
      body: 'Session started.',
      attributes: {
        'event.name': 'session.start',
        'event.timestamp': expect.any(String),
        'session.id': 'replacement-session',
      },
    });
  });

  it('does not emit session.start twice for the same session', () => {
    emitSessionStart('duplicate-session');
    emitSessionStart('duplicate-session');

    expect(emit).toHaveBeenCalledTimes(1);
  });

  // 【補足】start → end → start で emit が 3 回。end によって「開始済み」の記憶がクリアされることを確認する。
  it('emits session.start again for an id that was ended', () => {
    emitSessionStart('session-a');
    emitSessionEnd('session-a');
    emitSessionStart('session-a', 'session-b');

    expect(emit).toHaveBeenCalledTimes(3);
  });

  it('emits the required attributes for session.end', () => {
    emitSessionEnd('session-1');

    expect(emit).toHaveBeenCalledWith({
      body: 'Session ended.',
      attributes: {
        'event.name': 'session.end',
        'event.timestamp': expect.any(String),
        'session.id': 'session-1',
      },
    });
  });
});
