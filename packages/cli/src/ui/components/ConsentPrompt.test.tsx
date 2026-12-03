/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: <ConsentPrompt />（ConsentPrompt.tsx）のテスト。
// ConsentPrompt は「本当に実行しますか？」のような同意確認を出し、Yes/No のラジオボタンで選ばせる汎用部品
// （拡張機能のインストール確認などで使われる）。prompt が文字列なら Markdown として描画し、
// React 要素ならそのまま描画する。端末の高さが限られるときは本文の高さを絞り、切り詰めた旨を表示する。
// 子部品（RadioButtonSelect, MarkdownDisplay）とキー入力フックはモックにして、渡された props と
// コールバック呼び出しを検証する。
import { Text } from 'ink';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render } from 'ink-testing-library';
import { ConsentPrompt } from './ConsentPrompt.js';
import { RadioButtonSelect } from './shared/RadioButtonSelect.js';
import { MarkdownDisplay } from '../utils/MarkdownDisplay.js';
import { useKeypress, type Key } from '../hooks/useKeypress.js';

// 【補足】子コンポーネントは何も描画しない（null を返す）vi.fn() に置き換え、呼び出し時の props だけを記録する。
vi.mock('../hooks/useKeypress.js', () => ({ useKeypress: vi.fn() }));

vi.mock('./shared/RadioButtonSelect.js', () => ({
  RadioButtonSelect: vi.fn(() => null),
}));

vi.mock('../utils/MarkdownDisplay.js', () => ({
  MarkdownDisplay: vi.fn(() => null),
}));

const MockedRadioButtonSelect = vi.mocked(RadioButtonSelect);
const MockedMarkdownDisplay = vi.mocked(MarkdownDisplay);

describe('ConsentPrompt', () => {
  const onConfirm = vi.fn();
  const terminalWidth = 80;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  // 【補足】dismissOnEscape を指定した場合、Esc キーで「拒否（false）」として onConfirm を 1 回だけ呼ぶ。
  // mock.lastCall は最後の呼び出し引数。[ハンドラー, オプション] を分割代入で取り出している。
  it('declines on Escape when the owning dialog enables it', () => {
    render(
      <ConsentPrompt
        prompt="Move?"
        onConfirm={onConfirm}
        terminalWidth={terminalWidth}
        dismissOnEscape
      />,
    );

    const [handleKeypress, options] = vi.mocked(useKeypress).mock.lastCall!;
    expect(options.isActive).toBe(true);
    handleKeypress({ name: 'escape' } as Key);
    expect(onConfirm).toHaveBeenCalledExactlyOnceWith(false);
  });

  // 【補足】文字列のプロンプトは MarkdownDisplay に渡される。React コンポーネントのモックは
  // (props, 第 2 引数) で呼ばれるので、toHaveBeenCalledWith の 2 番目は undefined になる。
  it('renders a string prompt with MarkdownDisplay', () => {
    const prompt = 'Are you sure?';
    render(
      <ConsentPrompt
        prompt={prompt}
        onConfirm={onConfirm}
        terminalWidth={terminalWidth}
      />,
    );

    expect(MockedMarkdownDisplay).toHaveBeenCalledWith(
      {
        isPending: true,
        text: prompt,
        contentWidth: terminalWidth,
      },
      undefined,
    );
  });

  // 【補足】高さ制限時の本文の高さ計算の例: 利用可能 12 行 → 枠や選択肢などの固定部分 7 行を引いて本文 5 行。
  // 以下 3 つのテストは境界値:
  //   - 8 行 → 本文 1 行 + 「Content truncated」の通知
  //   - 9 行 → 本文 2 行分あるが、通知 1 行を入れるため本文 1 行 + 通知
  //   - 10 行 → 本文 3 行で、通知なし【推測: 通知が出るのは本文が 2 行以下のとき】
  it('passes a constrained height to MarkdownDisplay when terminal height is limited', () => {
    const prompt = 'Are you sure?';
    render(
      <ConsentPrompt
        prompt={prompt}
        onConfirm={onConfirm}
        terminalWidth={terminalWidth}
        availableTerminalHeight={12}
      />,
    );

    expect(MockedMarkdownDisplay).toHaveBeenCalledWith(
      {
        isPending: true,
        text: prompt,
        contentWidth: terminalWidth,
        availableTerminalHeight: 5,
      },
      undefined,
    );
  });

  it('shows a truncation notice when the prompt is reduced to one row', () => {
    const prompt = 'This operation needs careful review.';
    const { lastFrame } = render(
      <ConsentPrompt
        prompt={prompt}
        onConfirm={onConfirm}
        terminalWidth={terminalWidth}
        availableTerminalHeight={8}
      />,
    );

    expect(MockedMarkdownDisplay).toHaveBeenCalledWith(
      {
        isPending: true,
        text: prompt,
        contentWidth: terminalWidth,
        availableTerminalHeight: 1,
      },
      undefined,
    );
    expect(lastFrame()).toContain('Content truncated');
  });

  it('shows a truncation notice at the two-row prompt boundary', () => {
    const prompt = 'This operation needs careful review.';
    const { lastFrame } = render(
      <ConsentPrompt
        prompt={prompt}
        onConfirm={onConfirm}
        terminalWidth={terminalWidth}
        availableTerminalHeight={9}
      />,
    );

    expect(MockedMarkdownDisplay).toHaveBeenCalledWith(
      {
        isPending: true,
        text: prompt,
        contentWidth: terminalWidth,
        availableTerminalHeight: 1,
      },
      undefined,
    );
    expect(lastFrame()).toContain('Content truncated');
  });

  it('does not show a truncation notice at the three-row prompt boundary', () => {
    const prompt = 'This operation needs careful review.';
    const { lastFrame } = render(
      <ConsentPrompt
        prompt={prompt}
        onConfirm={onConfirm}
        terminalWidth={terminalWidth}
        availableTerminalHeight={10}
      />,
    );

    expect(MockedMarkdownDisplay).toHaveBeenCalledWith(
      {
        isPending: true,
        text: prompt,
        contentWidth: terminalWidth,
        availableTerminalHeight: 3,
      },
      undefined,
    );
    expect(lastFrame()).not.toContain('Content truncated');
  });

  // 【補足】プロンプトが React 要素（JSX）の場合は Markdown 変換をせず、そのまま描画する。
  it('renders a ReactNode prompt directly', () => {
    const prompt = <Text>Are you sure?</Text>;
    const { lastFrame } = render(
      <ConsentPrompt
        prompt={prompt}
        onConfirm={onConfirm}
        terminalWidth={terminalWidth}
      />,
    );

    expect(MockedMarkdownDisplay).not.toHaveBeenCalled();
    expect(lastFrame()).toContain('Are you sure?');
  });

  // 【補足】ラジオボタンの onSelect に渡されたコールバックを取り出して直接呼び、選択値がそのまま onConfirm に届くことを確認する。
  it('calls onConfirm with true when "Yes" is selected', () => {
    const prompt = 'Are you sure?';
    render(
      <ConsentPrompt
        prompt={prompt}
        onConfirm={onConfirm}
        terminalWidth={terminalWidth}
      />,
    );

    const onSelect = MockedRadioButtonSelect.mock.calls[0][0].onSelect;
    onSelect(true);

    expect(onConfirm).toHaveBeenCalledWith(true);
  });

  it('calls onConfirm with false when "No" is selected', () => {
    const prompt = 'Are you sure?';
    render(
      <ConsentPrompt
        prompt={prompt}
        onConfirm={onConfirm}
        terminalWidth={terminalWidth}
      />,
    );

    const onSelect = MockedRadioButtonSelect.mock.calls[0][0].onSelect;
    onSelect(false);

    expect(onConfirm).toHaveBeenCalledWith(false);
  });

  // 【補足】選択肢は Yes（true）と No（false）の 2 つ。
  it('passes correct items to RadioButtonSelect', () => {
    const prompt = 'Are you sure?';
    render(
      <ConsentPrompt
        prompt={prompt}
        onConfirm={onConfirm}
        terminalWidth={terminalWidth}
      />,
    );

    expect(MockedRadioButtonSelect).toHaveBeenCalledWith(
      expect.objectContaining({
        items: [
          { label: 'Yes', value: true, key: 'Yes' },
          { label: 'No', value: false, key: 'No' },
        ],
      }),
      undefined,
    );
  });
});
