/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

import { useRef, useState, useEffect } from 'react';
import { describe, expect, it } from 'vitest';
import { Box, Text, type DOMElement } from 'ink';
import { render } from '../../test-utils/render.js';
import { waitFor } from '../../test-utils/async.js';

// 【補足】このファイルの役割: ink の <Box> コンポーネントの scrollTop prop（スクロール位置）のテスト。
// overflowY="scroll" の Box で内容が scrollTop 行分ずれて表示されること、そして
// レンダラーが内部で調整した scrollTop（範囲内への補正や最下部追従）を、
// prop が変わらない再レンダリングで上書きしないことを検証する。
// render() は test-utils/render.js のテスト用レンダラーで、lastFrame() で最後に描画された文字列を得る。

// 【補足】row-0〜row-(count-1) の Text 要素を作るヘルパーと、フレーム文字列から空行を除いた行の配列を返すヘルパー。
const rows = (count: number) =>
  Array.from({ length: count }, (_, i) => <Text key={i}>row-{i}</Text>);

const visibleRows = (frame: string) =>
  frame
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

describe('<Box scrollTop>', () => {
  // 【補足】高さ 5 の領域に 20 行を入れ scrollTop=3 とすると、row-3〜row-7 だけが見えること。
  it('translates the content by the scrollTop prop', async () => {
    const { lastFrame, waitUntilReady, unmount } = await render(
      <Box overflowY="scroll" height={5} flexDirection="column" scrollTop={3}>
        <Box flexShrink={0} flexDirection="column">
          {rows(20)}
        </Box>
      </Box>,
    );
    await waitUntilReady();
    expect(visibleRows(lastFrame())).toEqual([
      'row-3',
      'row-4',
      'row-5',
      'row-6',
      'row-7',
    ]);
    unmount();
  });

  it('keeps a renderer-adjusted scrollTop until the prop value changes', async () => {
    // 【補足】コンポーネント内の state 更新関数と DOM ノードをテスト側から操作できるよう外の変数に取り出す。
    // ラベル変更は「scrollTop prop を変えないが再レンダリングは起きる」状況を作るために使う。
    let setLabel: (label: string) => void = () => {};
    let setScrollTop: (top: number) => void = () => {};
    let node: DOMElement | null = null;

    const Harness = () => {
      const ref = useRef<DOMElement>(null);
      const [label, setLabelState] = useState('a');
      const [scrollTop, setScrollTopState] = useState(3);
      setLabel = setLabelState;
      setScrollTop = setScrollTopState;
      useEffect(() => {
        node = ref.current;
      });
      return (
        <Box flexDirection="column">
          <Text>label-{label}</Text>
          <Box
            ref={ref}
            overflowY="scroll"
            height={5}
            flexDirection="column"
            scrollTop={scrollTop}
          >
            <Box flexShrink={0} flexDirection="column">
              {rows(20)}
            </Box>
          </Box>
        </Box>
      );
    };

    const { lastFrame, waitUntilReady, unmount } = await render(<Harness />);
    await waitUntilReady();
    expect(visibleRows(lastFrame())).toEqual([
      'label-a',
      'row-3',
      'row-4',
      'row-5',
      'row-6',
      'row-7',
    ]);

    // The renderer owns node.scrollTop between prop changes (clamping,
    // at-bottom follow). A commit that does not change the prop must not
    // re-assert the stale prop value over it.
    // prop が変わらない間、node.scrollTop の範囲調整や最下部への追従はレンダラーが担う。
    // prop を変更しないコミットで、その古い値を設定し直してはいけない。
    node!.scrollTop = 6;
    setLabel('b');
    await waitFor(() => {
      expect(lastFrame()).toContain('label-b');
    });
    await waitUntilReady();
    expect(visibleRows(lastFrame())).toEqual([
      'label-b',
      'row-6',
      'row-7',
      'row-8',
      'row-9',
      'row-10',
    ]);

    // A changed prop value wins again.
    // prop の値が変わったときは、新しい値を再び優先する。
    setScrollTop(1);
    await waitFor(() => {
      expect(lastFrame()).toContain('row-1');
    });
    await waitUntilReady();
    expect(visibleRows(lastFrame())).toEqual([
      'label-b',
      'row-1',
      'row-2',
      'row-3',
      'row-4',
      'row-5',
    ]);
    unmount();
  });
});
