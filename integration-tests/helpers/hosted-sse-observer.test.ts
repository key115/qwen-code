/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: hosted-sse-observer.ts の projectEvents()（DB のイベント行を public/web 各面の
// JSON 形に射影する関数）の vitest テスト。describe.each で public（snake_case・秒精度の created_at）と
// web（camelCase・ミリ秒の createdAt）の 2 面を、it.each で is_terminal の値 false/0/true/1 の 4 通りを
// 組み合わせて検証する。DB ドライバー（H2/MySQL）によって真偽値が boolean または 0/1 で返るため、
// どちらでも terminal が正しい boolean になることを確認する必要がある。
// また item_id / content_part_id が null の場合に出力から除かれることも期待値で確認している。
import { describe, expect, it } from 'vitest';
import { projectEvents } from './hosted-sse-observer.js';

describe.each([
  {
    surface: 'public',
    expected: {
      schema_version: 1,
      projection_version: 1,
      sequence: 7,
      event_id: 'event',
      session_id: 'session',
      turn_id: 'turn',
      type: 'turn.completed',
      created_at: 1_700_000_000,
      data: { status: 'completed' },
    },
  },
  {
    surface: 'web',
    expected: {
      schemaVersion: 1,
      projectionVersion: 1,
      sequence: 7,
      eventId: 'event',
      sessionId: 'session',
      turnId: 'turn',
      type: 'turn.completed',
      createdAt: 1_700_000_000_123,
      data: { status: 'completed' },
    },
  },
])('projectEvents ($surface)', ({ surface, expected }) => {
  it.each([
    [false, false],
    [0, false],
    [true, true],
    [1, true],
  ])('projects the canonical SQL terminal flag %s', (flag, terminal) => {
    const rows = [
      {
        schema_version: 1,
        projection_version: 1,
        sequence_id: 7,
        event_id: 'event',
        session_id: 'session',
        turn_id: 'turn',
        item_id: null,
        content_part_id: null,
        event_type: 'turn.completed',
        gmt_create: 1_700_000_000_123,
        data_json: '{"status":"completed"}',
        is_terminal: flag,
      },
    ];

    expect(projectEvents(rows, surface)).toEqual([{ ...expected, terminal }]);
  });
});
