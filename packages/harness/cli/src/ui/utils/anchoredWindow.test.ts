/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ui/utils/anchoredWindow.ts の anchoredWindow() のテスト。
// anchoredWindow は長いリスト（例: 表示する履歴項目）の「末尾側だけを表示するウィンドウ」を計算する。
// 1 件増えるたびに先頭をずらすと、再描画のたびに表示が全部変わって重くなるので、
// 先頭位置（アンカー）を固定したまま capacity + step 件までは伸ばし、超えたらまとめて step 件ぶん以上進めて capacity 件に戻す。
// アンカーは「キー（項目 ID）と位置」の組で、前に項目が挿入されてもキーで同じ項目を探し直せる。
import { describe, expect, it } from 'vitest';
import {
  anchoredWindow,
  type AnchoredWindowAnchor,
} from './anchoredWindow.js';

// 【補足】テストで使うウィンドウの基本サイズ（capacity）と、超過を許す伸び幅（step）。つまり最大 60 件まで伸びる。
const CAPACITY = 50;
const STEP = 10;

type Item = { id: number; value: string };

const createItems = (count: number, startId = 1): Item[] =>
  Array.from({ length: count }, (_, index) => ({
    id: startId + index,
    value: `item-${startId + index}`,
  }));

// 【補足】テスト共通の設定で anchoredWindow を呼ぶヘルパー。keyOf は項目から安定したキー（id）を取り出す関数。
const windowItems = (
  items: readonly Item[],
  anchor: AnchoredWindowAnchor<number>,
) =>
  anchoredWindow(items, anchor, {
    capacity: CAPACITY,
    step: STEP,
    keyOf: (item) => item.id,
  });

describe('anchoredWindow', () => {
  // 【補足】境界値の確認: アンカーなしの場合、60 件（capacity + step）までは全件表示し、61 件で初めて先頭を 11 進めて 50 件にする。
  it.each([
    [50, 0, 50],
    [60, 0, 60],
    [61, 11, 50],
  ])(
    'uses the strict capacity boundary for %i items',
    (length, expectedStart, expectedLength) => {
      const result = windowItems(createItems(length), null);

      expect(result.startIndex).toBe(expectedStart);
      expect(result.items).toHaveLength(expectedLength);
    },
  );

  // 【補足】一度進めたアンカー（開始位置 11）は 71 件（= 11 + 60）まで保たれ、72 件で再び進む（開始 22、50 件）。
  // 前回の結果の anchor を次回に渡して使う、実際の呼び出し方を再現している。
  it('holds the new anchor through 71 items and advances again at 72', () => {
    const firstAdvance = windowItems(createItems(61), null);
    const atSeventyOne = windowItems(createItems(71), firstAdvance.anchor);
    const atSeventyTwo = windowItems(createItems(72), atSeventyOne.anchor);

    expect(firstAdvance.startIndex).toBe(11);
    expect(atSeventyOne.startIndex).toBe(11);
    expect(atSeventyOne.items).toHaveLength(60);
    expect(atSeventyTwo.startIndex).toBe(22);
    expect(atSeventyTwo.items).toHaveLength(50);
  });

  // 【補足】アンカー位置より前に 2 件挿入されても、保存したキー（id 12）を探して開始位置を 13 に補正する（表示が飛ばない）。
  it('finds a stable key after items are inserted before its stored index', () => {
    const initial = windowItems(createItems(61), null);
    const withPrefix = [
      { id: -2, value: 'prefix-2' },
      { id: -1, value: 'prefix-1' },
      ...createItems(61),
    ];

    const result = windowItems(withPrefix, initial.anchor);

    expect(result.startIndex).toBe(13);
    expect(result.anchor).toEqual({ key: 12, index: 13 });
  });

  // 【補足】キーが見つからない場合は保存した位置を使うが、その位置が範囲外なら先頭（0）に戻す。
  it('falls back to the stored index only while it remains in bounds', () => {
    const items = createItems(20);

    expect(windowItems(items, { key: 999, index: 7 }).startIndex).toBe(7);
    expect(windowItems(items, { key: 999, index: 20 }).startIndex).toBe(0);
  });

  // 【補足】元の配列を書き換えず、slice した部分配列を返すこと（React の状態配列を壊さないため）。
  it('does not mutate or truncate the source collection', () => {
    const source = createItems(61);
    const snapshot = [...source];

    const result = windowItems(source, null);

    expect(source).toEqual(snapshot);
    expect(source).toHaveLength(61);
    expect(result.items).toEqual(source.slice(11));
  });

  // 【補足】1〜250 件まで 1 件ずつ増やしながら呼び続けても、常に最後の項目が含まれ、件数が上限（60）を超えないことを確認する。
  it('keeps the logical tail correct through repeated advances', () => {
    let anchor: AnchoredWindowAnchor<number> = null;

    for (let length = 1; length <= 250; length++) {
      const source = createItems(length);
      const result = windowItems(source, anchor);
      anchor = result.anchor;

      expect(result.items.at(-1)).toBe(source.at(-1));
      expect(result.items).toEqual(source.slice(result.startIndex));
      expect(result.items.length).toBeLessThanOrEqual(CAPACITY + STEP);
    }
  });

  // 【補足】capacity が 0 以下、step が負など不正な設定は RangeError で即座に拒否する。
  it('rejects invalid window parameters', () => {
    expect(() =>
      anchoredWindow([], null, {
        capacity: 0,
        step: STEP,
        keyOf: (item: Item) => item.id,
      }),
    ).toThrow(RangeError);
    expect(() =>
      anchoredWindow([], null, {
        capacity: CAPACITY,
        step: -1,
        keyOf: (item: Item) => item.id,
      }),
    ).toThrow(RangeError);
  });
});
