/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { truncateIndexContent } from './memory-index.js';

// 【補足】このファイルの役割: memory-index.ts の truncateIndexContent()（MEMORY.md 索引の切り詰め）を検証する。
// MEMORY.md は自動メモリ（auto-memory）の索引で、loadScopedMemoryIndexes() などがコンテキストへ注入する前に
// この関数で「最大行数」「最大 UTF-8 バイト数」の上限内に収める。上限を超えたら切り捨てて警告文を付ける。
// 索引が大きすぎるとコンテキストウィンドウ（context window）を圧迫するため、この上限の挙動が重要になる。

describe('truncateIndexContent', () => {
  // 【補足】行数・バイト数どちらの上限内にも収まる場合は、内容をそのまま返し警告も付けないことを確認する。
  // 'one\ntwo' は 2 行・7 バイトなので、上限 (2, 7) ちょうどでも切り詰められない（境界値テスト）。
  it('preserves an index within both limits without adding a notice', () => {
    const content = 'one\ntwo';

    expect(truncateIndexContent(content, 2, 7)).toBe(content);
  });

  // 【補足】it.each はテーブル駆動テスト（JUnit の @ParameterizedTest 相当）。各行のオブジェクトが 1 ケースになり、
  // テスト名の $limit にはそのオブジェクトの limit プロパティが埋め込まれる。
  // 3 ケース: (1) 行数だけ超過 (2) UTF-8 バイト数だけ超過 (3) 両方超過。
  // (2) の '用户\n参考' は漢字 1 文字が UTF-8 で 3 バイトなので 6+1+6=13 バイト。上限 7 では 1 行目（6 バイト）だけ残る。
  // 文字数ではなくバイト数で数えていること、行の途中で切らず行単位で切ることを確かめている。
  // 期待値の警告文は「一部しか読み込まれていない」ことだけを伝え、メモリ整理（maintenance）を促す文言は含まない。
  it.each([
    {
      limit: 'lines',
      content: 'one\ntwo\nthree',
      maxLines: 2,
      maxBytes: 100,
      retained: 'one\ntwo',
      size: '3 lines (limit: 2)',
    },
    {
      limit: 'UTF-8 bytes',
      content: '用户\n参考',
      maxLines: 10,
      maxBytes: 7,
      retained: '用户',
      size: '13 bytes (limit: 7)',
    },
    {
      limit: 'both lines and bytes',
      content: 'one\ntwo\nthree',
      maxLines: 2,
      maxBytes: 5,
      retained: 'one',
      size: '3 lines and 13 bytes',
    },
  ])(
    'reports partial loading for $limit without requesting memory maintenance',
    ({ content, maxLines, maxBytes, retained, size }) => {
      expect(truncateIndexContent(content, maxLines, maxBytes)).toBe(
        `${retained}\n\n> WARNING: MEMORY.md is ${size}. Only part of it was loaded.`,
      );
    },
  );
});
