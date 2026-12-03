/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  isReservedStandaloneSessionSourceType,
  parseSessionSource,
} from './session-source.js';

// 【補足】このファイルの役割: packages/acp-bridge/src/session-source.ts の単体テスト。
// セッションの作成元（sourceType / sourceId）を外部入力から検証する parseSessionSource() と、
// 予約済み作成元 'standalone' の判定関数を確認する。parseSessionSource() は例外を投げず
// `{ error }` を返す設計で、本番では packages/cli/src/serve/routes/session.ts などの HTTP ルートが
// その error を 400 応答に変換する。

describe('parseSessionSource', () => {
  // 【補足】作成元の指定なし（両方 undefined）は空オブジェクト、正しい組は両方を返す。
  it('accepts an absent source or a valid source pair', () => {
    expect(parseSessionSource(undefined, undefined)).toEqual({});
    expect(parseSessionSource('scheduled_task', 'task-123')).toEqual({
      sourceType: 'scheduled_task',
      sourceId: 'task-123',
    });
  });

  // 【補足】sourceId だけの指定は不可（種別の分からない ID は意味を持たないため）。
  // expect.stringContaining は「その部分文字列を含む任意の文字列」にマッチする非対称マッチャー。
  it('requires sourceType when sourceId is provided', () => {
    expect(parseSessionSource(undefined, 'task-123')).toEqual({
      error: expect.stringContaining('sourceType'),
    });
  });

  // 【補足】sourceType のパターン /^[a-z][a-z0-9_-]{0,63}$/ に反する値（大文字、空白、空文字、65 文字）を拒否する。
  // テスト名の %j は値を JSON 形式で埋め込む指定（空文字や改行が見えるようにするため）。
  it.each(['ScheduledTask', 'scheduled task', '', 'a'.repeat(65)])(
    'rejects invalid sourceType %j',
    (sourceType) => {
      expect(parseSessionSource(sourceType, undefined)).toEqual({
        error: expect.stringContaining('sourceType'),
      });
    },
  );

  // 【補足】sourceId は空文字、制御文字（改行など）を含むもの、257 文字以上（上限 256）を拒否する。
  it.each(['', 'bad\nvalue', 'a'.repeat(257)])(
    'rejects invalid sourceId %j',
    (sourceId) => {
      expect(parseSessionSource('scheduled_task', sourceId)).toEqual({
        error: expect.stringContaining('sourceId'),
      });
    },
  );

  // 【補足】予約済みの 'standalone' だけを true とし、通常の 'default' や未指定は false。
  it('identifies only the reserved standalone source type', () => {
    expect(isReservedStandaloneSessionSourceType('standalone')).toBe(true);
    expect(isReservedStandaloneSessionSourceType('default')).toBe(false);
    expect(isReservedStandaloneSessionSourceType(undefined)).toBe(false);
  });
});
