/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { render } from 'ink-testing-library';
import { describe, it, expect } from 'vitest';
import { ToolsList } from './ToolsList.js';
import { type ToolDefinition } from '../../types.js';

// 【補足】このファイルの役割: `/tools` コマンドで表示するツール一覧（ToolsList.tsx）の表示テスト。
// 説明文あり/なし/ツールなしの描画結果はスナップショット（__snapshots__ 内に保存した期待出力）と比較し、
// 表示が意図せず変わったら失敗するようにしている。説明文に Markdown の箇条書きや強調を含め、
// 幅 40 列での折り返しも確認できるようにしている。
const mockTools: ToolDefinition[] = [
  {
    name: 'test-tool-one',
    displayName: 'Test Tool One',
    description: 'This is the first test tool.',
  },
  {
    name: 'test-tool-two',
    displayName: 'Test Tool Two',
    description: `This is the second test tool.
  1. Tool descriptions support markdown formatting.
  2. **note** use this tool wisely and be sure to consider how this tool interacts with word wrap.
  3. **important** this tool is awesome.`,
  },
  {
    name: 'test-tool-three',
    displayName: 'Test Tool Three',
    description: 'This is the third test tool.',
  },
];

describe('<ToolsList />', () => {
  it('renders correctly with descriptions', () => {
    const { lastFrame } = render(
      <ToolsList tools={mockTools} showDescriptions={true} contentWidth={40} />,
    );
    expect(lastFrame()).toMatchSnapshot();
  });

  it('renders correctly without descriptions', () => {
    const { lastFrame } = render(
      <ToolsList
        tools={mockTools}
        showDescriptions={false}
        contentWidth={40}
      />,
    );
    expect(lastFrame()).toMatchSnapshot();
  });

  it('renders correctly with no tools', () => {
    const { lastFrame } = render(
      <ToolsList tools={[]} showDescriptions={true} contentWidth={40} />,
    );
    expect(lastFrame()).toMatchSnapshot();
  });

  // 【補足】fixedOnly（メディア処理方針で固定的にしか使われないツール）には「[fixed-only」の目印を付け、
  // 通常のツールには付けないこと。
  it('marks fixed-only media-policy tools and leaves others unmarked', () => {
    const tools: ToolDefinition[] = [
      {
        name: 'omni_downsample_image',
        displayName: 'DownsampleImage',
        fixedOnly: true,
      },
      { name: 'read_file', displayName: 'ReadFile' },
    ];
    const { lastFrame } = render(
      <ToolsList tools={tools} showDescriptions={false} contentWidth={80} />,
    );
    const frame = lastFrame() ?? '';
    // The marker must be attached to the fixed-only tool's line only.
    // 目印は fixed-only のツールの行にだけ付いていなければならない。
    const downsampleLine = frame
      .split('\n')
      .find((line) => line.includes('DownsampleImage'));
    expect(downsampleLine).toContain('[fixed-only');
    const readFileLine = frame
      .split('\n')
      .find((line) => line.includes('ReadFile'));
    expect(readFileLine).not.toContain('fixed-only');
  });
});
