/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { laterActivityTimestamp } from './activity-timestamp.js';

// 【補足】このファイルの役割: ./activity-timestamp.ts の laterActivityTimestamp()（ライブ値と
// 永続値のうち遅い方の活動時刻を選ぶ純関数）の単体テスト。
// この関数は session-list.ts（一覧の updatedAt 合成）や live/live-task-service.ts から呼ばれ、
// どのルートから見ても同じセッションの「最終活動時刻」が一致することを保証する。
// テストは 3 観点: (1) 両方有効なら遅い方、同時刻ならライブ側の表記を維持
// (2) 無効・欠落した候補は有効な候補を押しのけない (3) 両方無効ならライブ側をそのまま通す。

describe('laterActivityTimestamp', () => {
  // 【補足】第 1 引数がライブ値、第 2 引数が永続値。どちらが遅くても遅い方が返ることを確認する。
  it('picks the later candidate from either side', () => {
    expect(
      laterActivityTimestamp(
        '2026-05-17T12:00:09.000Z',
        '2026-05-17T12:00:05.000Z',
      ),
    ).toBe('2026-05-17T12:00:09.000Z');
    expect(
      laterActivityTimestamp(
        '2026-05-17T12:00:01.000Z',
        '2026-05-17T12:00:05.000Z',
      ),
    ).toBe('2026-05-17T12:00:05.000Z');
    // Equal instants keep the live spelling so a tie cannot flip the reported
    // string back and forth between two encodings of the same time.
    // 同じ瞬間（Z 表記と +00:00 表記）ならライブ側の表記を保つ。そうしないと同時刻のとき、
    // 報告される文字列が同じ時刻の 2 つの表記の間で行ったり来たりしてしまう。
    expect(
      laterActivityTimestamp(
        '2026-05-17T12:00:05.000Z',
        '2026-05-17T12:00:05.000+00:00',
      ),
    ).toBe('2026-05-17T12:00:05.000Z');
  });

  // 【補足】undefined や Date.parse() で NaN になる文字列は、ライブ側・永続側どちらにあっても
  // 有効な値に負ける（有効な値が返る）ことを両方向で確認する。
  it('never lets an absent or unparseable candidate displace a valid one', () => {
    expect(laterActivityTimestamp(undefined, '2026-05-17T12:00:05.000Z')).toBe(
      '2026-05-17T12:00:05.000Z',
    );
    expect(
      laterActivityTimestamp('not-a-timestamp', '2026-05-17T12:00:05.000Z'),
    ).toBe('2026-05-17T12:00:05.000Z');
    expect(laterActivityTimestamp('2026-05-17T12:00:05.000Z', undefined)).toBe(
      '2026-05-17T12:00:05.000Z',
    );
    expect(
      laterActivityTimestamp('2026-05-17T12:00:05.000Z', 'not-a-timestamp'),
    ).toBe('2026-05-17T12:00:05.000Z');
  });

  it('passes a candidate through unchanged when neither side parses', () => {
    // Defensive tail: no caller can currently supply two invalid candidates,
    // but dropping it would silently turn an unparseable stored value into
    // `undefined` and erase the only evidence of the bad data.
    // 防御的な末尾処理: 現状、無効な候補を 2 つ渡せる呼び出し元は無い。しかしこの処理を消すと、
    // パース不能な保存値が黙って `undefined` に変わり、不正データの唯一の証拠が消えてしまう。
    // 【補足】期待値: 片方が undefined なら残りの（無効な）文字列、両方文字列ならライブ側、
    // 両方 undefined なら undefined（`live ?? persisted` の挙動そのもの）。
    expect(laterActivityTimestamp(undefined, 'not-a-timestamp')).toBe(
      'not-a-timestamp',
    );
    expect(laterActivityTimestamp('not-a-timestamp', undefined)).toBe(
      'not-a-timestamp',
    );
    expect(laterActivityTimestamp('live-garbage', 'persisted-garbage')).toBe(
      'live-garbage',
    );
    expect(laterActivityTimestamp(undefined, undefined)).toBeUndefined();
  });
});
