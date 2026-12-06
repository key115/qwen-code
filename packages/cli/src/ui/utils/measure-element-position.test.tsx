/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef } from 'react';
import { describe, it, expect } from 'vitest';
import { render, Box, Text, type DOMElement } from 'ink';
import {
  measureElementPosition,
  layoutRowForEvent,
} from './measure-element-position.js';

// 【補足】このファイルの役割: measure-element-position.ts の単体テスト。
// measureElementPosition は Ink の <Box> の位置・サイズを yoga レイアウトから求め、
// layoutRowForEvent はマウスイベントの端末行（1 始まり）をレイアウト行（0 始まり）に変換する。
// どちらも VirtualizedList.tsx や mouse-hit.ts などのクリック/ホイール当たり判定に使われるため、
// 座標がずれるとクリック位置と反応する項目が食い違う。
// 前半は実際に Ink で描画して計測し、後半は yogaNode を偽装した最小オブジェクトで計算だけを検証する。

// 【補足】本物の端末に書き込まないテスト用 stdout。Object.create で process.stdout を
// プロトタイプにしつつ、columns/rows（80x24 の端末サイズ）と write（何もしない）だけ上書きする。
function createTestStdout() {
  const stdout = Object.create(process.stdout, {
    columns: { value: 80 },
    rows: { value: 24 },
    write: {
      value() {
        return true;
      },
    },
  });
  return { stdout };
}

// 【補足】各テストは共通して次の手順をとる:
//   1. useRef で計測対象の <Box> を参照し、useEffect（描画後に実行される）内で計測して外側の変数に保存する
//      （描画中に呼ぶとレイアウト未計算で 0 が返るため、必ず描画後に呼ぶ）。
//   2. Ink の render で描画し、50ms 待ってエフェクトを実行させてから unmount する。
//   3. 保存した結果の x/y/width/height を検証する。
describe('measureElementPosition', () => {
  it('should return {0,0} for root-level element', async () => {
    const { stdout } = createTestStdout();
    let result: ReturnType<typeof measureElementPosition> | null = null;

    function Test() {
      const ref = useRef<DOMElement>(null);
      useEffect(() => {
        if (ref.current) {
          result = measureElementPosition(ref.current);
        }
      }, []);
      return (
        <Box ref={ref}>
          <Text>hello</Text>
        </Box>
      );
    }

    const app = render(<Test />, {
      stdout,
      patchConsole: false,
    });
    await new Promise((r) => setTimeout(r, 50));
    app.unmount();

    expect(result).not.toBeNull();
    expect(result!.x).toBe(0);
    expect(result!.y).toBe(0);
    expect(result!.width).toBeGreaterThan(0);
    expect(result!.height).toBeGreaterThan(0);
  });

  // 【補足】親の padding が子の座標に加算されること（yoga の親チェーンを辿って積算する処理）を確認する。
  it('should accumulate parent padding/margin offsets', async () => {
    const { stdout } = createTestStdout();
    let result: ReturnType<typeof measureElementPosition> | null = null;

    function Test() {
      const ref = useRef<DOMElement>(null);
      useEffect(() => {
        if (ref.current) {
          result = measureElementPosition(ref.current);
        }
      }, []);
      return (
        <Box paddingLeft={3} paddingTop={2}>
          <Box ref={ref}>
            <Text>nested</Text>
          </Box>
        </Box>
      );
    }

    const app = render(<Test />, {
      stdout,
      patchConsole: false,
    });
    await new Promise((r) => setTimeout(r, 50));
    app.unmount();

    expect(result).not.toBeNull();
    expect(result!.x).toBe(3);
    expect(result!.y).toBe(2);
  });

  // 【補足】縦並び（column）で上に高さ 3 の兄弟要素があれば、対象の y は 3 になることを確認する。
  it('should account for sibling offset', async () => {
    const { stdout } = createTestStdout();
    let result: ReturnType<typeof measureElementPosition> | null = null;

    function Test() {
      const ref = useRef<DOMElement>(null);
      useEffect(() => {
        if (ref.current) {
          result = measureElementPosition(ref.current);
        }
      }, []);
      return (
        <Box flexDirection="column">
          <Box height={3}>
            <Text>sibling above</Text>
          </Box>
          <Box ref={ref}>
            <Text>target</Text>
          </Box>
        </Box>
      );
    }

    const app = render(<Test />, {
      stdout,
      patchConsole: false,
    });
    await new Promise((r) => setTimeout(r, 50));
    app.unmount();

    expect(result).not.toBeNull();
    expect(result!.y).toBe(3);
  });

  // 【補足】yogaNode を持たない（アンマウント済み・未レイアウトの）ノードでは例外を投げず全て 0 を返すこと。
  // `as unknown as DOMElement` は TypeScript の型チェックを迂回して偽オブジェクトを渡すための二段キャスト。
  it('should return zeroes for unmounted node', () => {
    const fakeNode = {
      yogaNode: undefined,
      parentNode: undefined,
    } as unknown as DOMElement;
    const result = measureElementPosition(fakeNode);
    expect(result).toEqual({ x: 0, y: 0, width: 0, height: 0 });
  });
});

// 【補足】layoutRowForEvent(node, terminalRow, terminalRows) の検証。
// インラインモードでは描画フレームが端末より高いと上部がスクロールアウトするため、
// そのずれ（アンカー。list-mouse.ts の frameAnchor）を補正してレイアウト行を求める必要がある。
describe('layoutRowForEvent', () => {
  // A root node whose frame is `frameHeight` rows tall.
  // フレームの高さが `frameHeight` 行になるルートノード（yogaNode を最小限に偽装したもの）。
  const rootNode = (frameHeight: number): DOMElement =>
    ({
      yogaNode: { getComputedHeight: () => frameHeight },
      parentNode: undefined,
    }) as unknown as DOMElement;

  it('maps a 1-based terminal row to a 0-based layout row when the frame fits', () => {
    // Frame fits the terminal → anchor 0 → layout row = terminalRow - 1.
    // フレームが端末に収まる → アンカーは 0 → レイアウト行 = 端末行 - 1。
    const node = rootNode(40);
    expect(layoutRowForEvent(node, 1, 40)).toBe(0);
    expect(layoutRowForEvent(node, 6, 40)).toBe(5);
  });

  it('applies the negative anchor correction when the frame overflows', () => {
    // Frame 12 rows, terminal 8 → anchor -4 → +4-row correction.
    // フレーム 12 行・端末 8 行 → アンカーは -4（上 4 行が画面外）→ 4 行分を補正する。
    const node = rootNode(12);
    // terminalRow 7 → 7 - 1 - (-4) = 10.
    // 端末行 7 のときは 7 - 1 - (-4) = 10 となる。
    expect(layoutRowForEvent(node, 7, 8)).toBe(10);
  });
});
