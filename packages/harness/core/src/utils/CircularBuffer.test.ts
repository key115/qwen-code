/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import { CircularBuffer } from './CircularBuffer.js';

// 【補足】このファイルの役割: 固定容量のリングバッファ（CircularBuffer）の単体テスト。
// CircularBuffer は「直近 N 件だけを保持し、古いものから自動で捨てる」入れ物で、
// ログや出力履歴のように無制限に溜めるとメモリを圧迫するデータを扱う箇所で使われる。
// ここでは add / getRecent / length / clear の振る舞い、とくに
// 容量超過時の追い出し（eviction）と、内部インデックスの巻き戻り（wrap around）が
// 正しく「古い順 → 新しい順」の並びを保つかを検証する。
// 【補足】`new CircularBuffer<string>(5)` の `<string>` は Java のジェネリクスと同じ型引数。

describe('CircularBuffer', () => {
  // 【補足】容量未満のとき: 追加順どおりに取り出せ、getRecent(n) は「末尾 n 件」を返すこと。
  it('add and getRecent for items under capacity', () => {
    const buf = new CircularBuffer<string>(5);
    buf.add('a');
    buf.add('b');
    buf.add('c');
    expect(buf.getRecent(5)).toEqual(['a', 'b', 'c']);
    expect(buf.getRecent(2)).toEqual(['b', 'c']);
    expect(buf.length()).toBe(3);
  });

  // 【補足】容量 3 に 4 件入れると最古の 1 が追い出され、[2,3,4] が残ること。
  it('evicts oldest when capacity exceeded', () => {
    const buf = new CircularBuffer<number>(3);
    buf.add(1);
    buf.add(2);
    buf.add(3);
    buf.add(4);
    expect(buf.getRecent(3)).toEqual([2, 3, 4]);
    expect(buf.length()).toBe(3);
  });

  // 【補足】書き込み位置が配列末尾から先頭へ何周も戻っても（10 件 / 容量 3）、
  // 取り出し順が時系列（古い→新しい）のまま崩れないことを確認する。
  // インデックス計算（剰余）の off-by-one バグを検出するためのケース。
  it('wraps around multiple times correctly', () => {
    const buf = new CircularBuffer<number>(3);
    for (let i = 1; i <= 10; i++) {
      buf.add(i);
    }
    expect(buf.getRecent(3)).toEqual([8, 9, 10]);
    expect(buf.getRecent(1)).toEqual([10]);
    expect(buf.length()).toBe(3);
  });

  // 【補足】以下 2 件は境界値: 要求数より少ない/0 件のとき、undefined 埋めや例外にならず
  // 実在する分だけ（または空配列）を返すこと。
  it('getRecent returns fewer items when buffer has fewer', () => {
    const buf = new CircularBuffer<string>(10);
    buf.add('x');
    expect(buf.getRecent(5)).toEqual(['x']);
  });

  it('getRecent returns empty array for empty buffer', () => {
    const buf = new CircularBuffer<string>(5);
    expect(buf.getRecent(3)).toEqual([]);
    expect(buf.length()).toBe(0);
  });

  // 【補足】clear() で中身と件数がリセットされ、その後の再追加でも古いデータが混ざらないこと。
  it('clear resets the buffer', () => {
    const buf = new CircularBuffer<number>(5);
    buf.add(1);
    buf.add(2);
    buf.clear();
    expect(buf.getRecent(5)).toEqual([]);
    expect(buf.length()).toBe(0);
  });

  it('works correctly after clear and re-add', () => {
    const buf = new CircularBuffer<string>(3);
    buf.add('a');
    buf.add('b');
    buf.clear();
    buf.add('x');
    buf.add('y');
    expect(buf.getRecent(3)).toEqual(['x', 'y']);
    expect(buf.length()).toBe(2);
  });

  // 【補足】容量 1 という最小構成でも、追加のたびに唯一の要素が置き換わること。
  it('handles capacity of 1', () => {
    const buf = new CircularBuffer<string>(1);
    buf.add('a');
    expect(buf.getRecent(1)).toEqual(['a']);
    buf.add('b');
    expect(buf.getRecent(1)).toEqual(['b']);
    expect(buf.length()).toBe(1);
  });
});
