/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render } from 'ink-testing-library';
import { act } from '@testing-library/react';
import { PluginChoicePrompt } from './PluginChoicePrompt.js';
import { useKeypress } from '../hooks/useKeypress.js';

// 【補足】このファイルの役割: PluginChoicePrompt（拡張機能のマーケットプレイスに複数プラグインが
// 含まれるとき、インストールするプラグインを 1 つ選ばせるプロンプト。DialogManager.tsx などから表示される）のテスト。
// 検証項目: タイトル・一覧・説明・操作ヘルプの描画、長い一覧でのスクロール表示（more above/below, (1/15)）、
// キー操作（Esc でキャンセル、Enter / 数字キーで選択、Ctrl+N/P で上下移動）。

// 【補足】useKeypress をモック化し、コンポーネントが登録したキー処理関数を mock.calls から取り出して
// 疑似的なキーイベントを直接渡せるようにする（実際の stdin を使わずにキー操作をテストするため）。
vi.mock('../hooks/useKeypress.js', () => ({
  useKeypress: vi.fn(),
}));

const mockedUseKeypress = vi.mocked(useKeypress);

describe('PluginChoicePrompt', () => {
  const onSelect = vi.fn();
  const onCancel = vi.fn();
  const terminalWidth = 80;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('rendering', () => {
    it('renders marketplace name in title', () => {
      const { lastFrame } = render(
        <PluginChoicePrompt
          marketplaceName="test-marketplace"
          plugins={[{ name: 'plugin1' }]}
          onSelect={onSelect}
          onCancel={onCancel}
          terminalWidth={terminalWidth}
        />,
      );

      expect(lastFrame()).toContain('test-marketplace');
    });

    it('renders plugin names', () => {
      const { lastFrame } = render(
        <PluginChoicePrompt
          marketplaceName="test"
          plugins={[
            { name: 'plugin1', description: 'First plugin' },
            { name: 'plugin2', description: 'Second plugin' },
          ]}
          onSelect={onSelect}
          onCancel={onCancel}
          terminalWidth={terminalWidth}
        />,
      );

      expect(lastFrame()).toContain('plugin1');
      expect(lastFrame()).toContain('plugin2');
    });

    it('renders description for selected plugin only', () => {
      const { lastFrame } = render(
        <PluginChoicePrompt
          marketplaceName="test"
          plugins={[
            { name: 'plugin1', description: 'First plugin description' },
            { name: 'plugin2', description: 'Second plugin description' },
          ]}
          onSelect={onSelect}
          onCancel={onCancel}
          terminalWidth={terminalWidth}
        />,
      );

      // First plugin is selected by default, should show its description
      // （既定では先頭のプラグインが選択されているので、その説明が表示されるはず）
      expect(lastFrame()).toContain('First plugin description');
    });

    it('renders help text', () => {
      const { lastFrame } = render(
        <PluginChoicePrompt
          marketplaceName="test"
          plugins={[{ name: 'plugin1' }]}
          onSelect={onSelect}
          onCancel={onCancel}
          terminalWidth={terminalWidth}
        />,
      );

      expect(lastFrame()).toContain('↑↓');
      expect(lastFrame()).toContain('Enter');
      expect(lastFrame()).toContain('Escape');
    });
  });

  // 【補足】一覧が表示可能行数を超えると一部だけを表示し、上下に「more above / more below」と
  // 現在位置「(n/全件)」を出すスクロール表示の検証。
  describe('scrolling behavior', () => {
    it('does not show scroll indicators for small lists', () => {
      const { lastFrame } = render(
        <PluginChoicePrompt
          marketplaceName="test"
          plugins={[
            { name: 'plugin1' },
            { name: 'plugin2' },
            { name: 'plugin3' },
          ]}
          onSelect={onSelect}
          onCancel={onCancel}
          terminalWidth={terminalWidth}
        />,
      );

      expect(lastFrame()).not.toContain('more above');
      expect(lastFrame()).not.toContain('more below');
    });

    it('shows "more below" indicator for long lists', () => {
      const plugins = Array.from({ length: 15 }, (_, i) => ({
        name: `plugin${i + 1}`,
      }));

      const { lastFrame } = render(
        <PluginChoicePrompt
          marketplaceName="test"
          plugins={plugins}
          onSelect={onSelect}
          onCancel={onCancel}
          terminalWidth={terminalWidth}
        />,
      );

      // At the beginning, should show "more below" but not "more above"
      // （先頭にいる間は「more below」だけを表示し、「more above」は出さない）
      expect(lastFrame()).not.toContain('more above');
      expect(lastFrame()).toContain('more below');
    });

    it('shows progress indicator for long lists', () => {
      const plugins = Array.from({ length: 15 }, (_, i) => ({
        name: `plugin${i + 1}`,
      }));

      const { lastFrame } = render(
        <PluginChoicePrompt
          marketplaceName="test"
          plugins={plugins}
          onSelect={onSelect}
          onCancel={onCancel}
          terminalWidth={terminalWidth}
        />,
      );

      // Should show progress like "(1/15)"
      // （「(1/15)」のような現在位置表示が出るはず）
      expect(lastFrame()).toContain('(1/15)');
    });
  });

  // 【補足】キー操作の検証。`as never` は Key 型の必須項目を省略するための強制キャスト（テスト専用の手抜き）。
  describe('keyboard navigation', () => {
    // 【補足】プロンプト表示中は isActive: true でキー購読が有効になっていることを確認する。
    it('registers keypress handler', () => {
      render(
        <PluginChoicePrompt
          marketplaceName="test"
          plugins={[{ name: 'plugin1' }]}
          onSelect={onSelect}
          onCancel={onCancel}
          terminalWidth={terminalWidth}
        />,
      );

      expect(mockedUseKeypress).toHaveBeenCalledWith(expect.any(Function), {
        isActive: true,
      });
    });

    it('calls onCancel when escape is pressed', () => {
      render(
        <PluginChoicePrompt
          marketplaceName="test"
          plugins={[{ name: 'plugin1' }]}
          onSelect={onSelect}
          onCancel={onCancel}
          terminalWidth={terminalWidth}
        />,
      );

      const keypressHandler = mockedUseKeypress.mock.calls[0][0];
      keypressHandler({ name: 'escape', sequence: '\x1b' } as never);

      expect(onCancel).toHaveBeenCalled();
    });

    it('calls onSelect with plugin name when enter is pressed', () => {
      render(
        <PluginChoicePrompt
          marketplaceName="test"
          plugins={[{ name: 'test-plugin' }]}
          onSelect={onSelect}
          onCancel={onCancel}
          terminalWidth={terminalWidth}
        />,
      );

      const keypressHandler = mockedUseKeypress.mock.calls[0][0];
      keypressHandler({ name: 'return', sequence: '\r' } as never);

      expect(onSelect).toHaveBeenCalledWith('test-plugin');
    });

    it('calls onSelect with correct plugin when number key 1-9 is pressed', () => {
      render(
        <PluginChoicePrompt
          marketplaceName="test"
          plugins={[
            { name: 'plugin1' },
            { name: 'plugin2' },
            { name: 'plugin3' },
          ]}
          onSelect={onSelect}
          onCancel={onCancel}
          terminalWidth={terminalWidth}
        />,
      );

      const keypressHandler = mockedUseKeypress.mock.calls[0][0];
      keypressHandler({ name: '2', sequence: '2' } as never);

      expect(onSelect).toHaveBeenCalledWith('plugin2');
    });

    // 【補足】Ctrl+N（次）/ Ctrl+P（前）は readline / Emacs 系の上下移動キー。矢印キーと同様に動くことを検証。
    // act() は React の状態更新を確定させてから検証するためのラッパー（state 変更後に再描画を待つ）。
    // '\u000E' / '\u0010' はそれぞれ Ctrl+N / Ctrl+P を押したときに端末が送る制御文字。
    it('navigates with Ctrl+N/P readline aliases', () => {
      const { lastFrame } = render(
        <PluginChoicePrompt
          marketplaceName="test"
          plugins={[{ name: 'plugin1' }, { name: 'plugin2' }]}
          onSelect={onSelect}
          onCancel={onCancel}
          terminalWidth={terminalWidth}
        />,
      );

      const keypressHandler = mockedUseKeypress.mock.calls[0][0];
      act(() => {
        keypressHandler({
          name: 'n',
          sequence: '\u000E',
          ctrl: true,
        } as never);
      });
      expect(lastFrame()).toContain('❯ plugin2');

      act(() => {
        keypressHandler({
          name: 'p',
          sequence: '\u0010',
          ctrl: true,
        } as never);
      });
      expect(lastFrame()).toContain('❯ plugin1');
    });
  });

  describe('selection indicator', () => {
    it('shows selection indicator for first plugin by default', () => {
      const { lastFrame } = render(
        <PluginChoicePrompt
          marketplaceName="test"
          plugins={[{ name: 'plugin1' }, { name: 'plugin2' }]}
          onSelect={onSelect}
          onCancel={onCancel}
          terminalWidth={terminalWidth}
        />,
      );

      expect(lastFrame()).toContain('❯');
    });
  });
});
