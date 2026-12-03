/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, useState } from 'react';
import { Box, render, Text, type Instance } from 'ink';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MouseEvent } from '../utils/mouse.js';
import { TextSelectionController } from './use-text-selection.js';

// 【補足】このファイルの役割: ./use-text-selection.tsx の TextSelectionController（マウス操作を
// テキスト選択に変換する画面なしコンポーネント）を、本物の Ink の render() で描画し、
// 「選択中の領域の内容が変わったら、古いハイライトを残さず再描画する」ことを検証する回帰テスト。
// ink-testing-library ではなく本物の render を使うのは、実際の端末出力（stdout.write に渡る文字列）
// に選択背景色が含まれるかを確認したいため。モックの使い方の詳しいテストは
// ./use-text-selection.test.tsx にある。

// 【補足】vi.hoisted() はモックファクトリ（vi.mock は import より前に巻き上げられる）から参照する
// 値を、同じく巻き上げて先に作っておくための仕組み。ここでは、コンポーネントが登録した
// マウスイベントハンドラーを横取りして保持し、テストから直接マウスイベントを送り込む。
const mocks = vi.hoisted(() => ({
  mouseHandler: undefined as ((event: MouseEvent) => void) | undefined,
}));

// 【補足】本物の useMouseEvents は stdin の端末マウスシーケンスを解析するが、テストでは
// ハンドラーを保存するだけのモックに置き換える。
vi.mock('../hooks/useMouseEvents.js', () => ({
  useMouseEvents: (handler: (event: MouseEvent) => void) => {
    mocks.mouseHandler = handler;
  },
}));

// 【補足】マウスを離すとクリップボードへコピーされるので、OS のクリップボードに触れないようモックする。
vi.mock('../utils/commandUtils.js', () => ({
  copyToClipboard: vi.fn().mockResolvedValue(undefined),
}));

// 【補足】選択セルに付く背景色（256 色の 240 番）のエスケープシーケンス。
const SELECTION_BG = '\u001B[48;5;240m';
let current: Instance | undefined;

// 【補足】React の state 更新を伴うので、アンマウントも act() で包んで後片付けする。
afterEach(async () => {
  if (current) {
    await act(async () => current!.unmount());
    current = undefined;
  }
  mocks.mouseHandler = undefined;
});

// 【補足】テスト用マウスイベントの生成ヘルパー。col/row は端末の 1 始まり座標。
const mouseEvent = (
  name: MouseEvent['name'],
  col: number,
  row: number,
): MouseEvent => ({
  name,
  col,
  row,
  shift: false,
  meta: false,
  ctrl: false,
  button: 'left',
});

describe('TextSelectionController render invalidation', () => {
  // 【補足】手順:
  //   1. 偽の stdout（80x24 の TTY。write された文字列を writes に記録）で Harness を描画する。
  //   2. 2 行目（"status"、getAdditionalSelectableRects で追加の選択可能領域にしている）を
  //      ドラッグで選択し、出力にハイライトが含まれることを確認する。
  //   3. その行の内容を 'footer' に変えると、TextSelectionController のフレーム購読が内容の変化を
  //      検知して選択をクリアする。
  //   4. 最後に出力された 'footer' を含む描画に、ハイライトが残っていないことを確認する。
  // これが無いと、内容が置き換わった後も古い座標に灰色の帯が残り、ユーザーが選んでいない
  // テキストが選択されているように見えてしまう。
  it('publishes a repaint without stale highlight after footer content changes', async () => {
    // 【補足】Object.create(process.stdout, {...}) は本物の stdout をプロトタイプにして、
    // 一部プロパティだけ上書きした偽オブジェクトを作る（Java の匿名サブクラスで一部メソッドを
    // オーバーライドするのに近い）。
    const writes: string[] = [];
    const stdout = Object.create(process.stdout, {
      columns: { value: 80 },
      rows: { value: 24 },
      isTTY: { value: true },
      write: {
        value(
          chunk: string | Uint8Array,
          encodingOrCallback?: BufferEncoding | (() => void),
          callback?: () => void,
        ) {
          writes.push(String(chunk));
          const done =
            typeof encodingOrCallback === 'function'
              ? encodingOrCallback
              : callback;
          done?.();
          return true;
        },
      },
    }) as NodeJS.WriteStream;
    // 【補足】`let x!: T` の `!` は「使用前に必ず代入される」とコンパイラに伝える明確な代入アサーション。
    // Harness の描画時に setFooter を呼ぶ関数が代入され、テストから外部的に state を変更できる。
    let updateFooter!: () => void;

    function Harness() {
      const [footer, setFooter] = useState('status');
      updateFooter = () => setFooter('footer');
      return (
        <Box flexDirection="column">
          <Text>hello</Text>
          <Text>{footer}</Text>
          <TextSelectionController
            isActive
            getViewportRect={() => ({ x: 0, y: 0, width: 5, height: 1 })}
            getAdditionalSelectableRects={() => [
              { x: 0, y: 1, width: 6, height: 1 },
            ]}
            getScrollState={() => ({
              scrollTop: 0,
              scrollHeight: 1,
              innerHeight: 1,
            })}
            hitTestScrollbar={() => false}
          />
        </Box>
      );
    }

    let app!: Instance;
    await act(async () => {
      app = render(<Harness />, {
        stdout,
        interactive: true,
        incrementalRendering: false,
        maxFps: 30,
        patchConsole: false,
      });
      current = app;
    });
    await app.waitUntilRenderFlush();

    // 【補足】2 行目の 1 列目で押下し 6 列目で離す（"status" 全体の選択）。
    await act(async () => {
      mocks.mouseHandler!(mouseEvent('left-press', 1, 2));
      mocks.mouseHandler!(mouseEvent('left-release', 6, 2));
    });
    await app.waitUntilRenderFlush();
    expect(writes.some((write) => write.includes(SELECTION_BG))).toBe(true);
    writes.length = 0;

    // 【補足】maxFps: 30 で描画が間引かれるため、120ms 待って再描画が確実に出力されるようにする。
    await act(async () => {
      updateFooter();
      await new Promise((resolve) => setTimeout(resolve, 120));
    });
    await app.waitUntilRenderFlush();

    const footerWrites = writes.filter((write) => write.includes('footer'));
    expect(footerWrites.length).toBeGreaterThan(0);
    expect(footerWrites.at(-1)).not.toContain(SELECTION_BG);
  });
});
