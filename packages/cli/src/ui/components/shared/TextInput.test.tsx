/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: TextInput（ダイアログ等で使う 1 行/複数行のテキスト入力欄）のキー処理テスト。
// 特に Enter の扱いを検証する: 複数行モード（height > 1）では Enter で送信、Shift/Ctrl+Enter で改行挿入。
// 単一行モード（height = 1）では改行の概念がないので Shift+Enter でも送信する。
// あわせて、長い値を中央で「...」省略する表示（ellipsizeOverflow。API キー等の確認用）も確認する。
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render } from 'ink-testing-library';
import { TextInput } from './TextInput.js';
import { useKeypress } from '../../hooks/useKeypress.js';
import type { Key } from '../../hooks/useKeypress.js';

// 【補足】useKeypress（キー入力購読フック）をモックし、TextInput が登録したハンドラを
// テストから直接呼べるようにする。実際の端末入力（stdin）を経由せずにキー操作を再現するため。
vi.mock('../../hooks/useKeypress.js', () => ({
  useKeypress: vi.fn(),
}));

vi.mock('../../hooks/usePreferredEditor.js');

vi.mock('../../semantic-colors.js', () => ({
  theme: {
    text: { accent: 'cyan' },
    background: { primary: '#1E1E1E' },
    status: { error: 'red' },
  },
}));

const mockedUseKeypress = vi.mocked(useKeypress);

// 【補足】全フィールドに既定値を入れた Key オブジェクトを作り、必要な項目だけ上書きするヘルパー。
function makeKey(overrides: Partial<Key>): Key {
  return {
    name: '',
    ctrl: false,
    meta: false,
    shift: false,
    paste: false,
    sequence: '',
    ...overrides,
  };
}

function captureKeypressHandler(): (key: Key) => void {
  const calls = mockedUseKeypress.mock.calls;
  if (calls.length === 0) {
    throw new Error('useKeypress was not called');
  }
  // Return the most recent handler
  // 最新のハンドラを返す（再描画のたびに useKeypress が呼ばれ、最後の呼び出しが現在有効なハンドラ）。
  return calls[calls.length - 1]![0] as (key: Key) => void;
}

describe('TextInput', () => {
  let onChange: ReturnType<typeof vi.fn>;
  let onSubmit: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    onChange = vi.fn();
    onSubmit = vi.fn();
  });

  describe('multiline mode (height > 1)', () => {
    it('submits on plain Enter', () => {
      render(
        <TextInput
          value=""
          onChange={onChange}
          onSubmit={onSubmit}
          height={5}
        />,
      );

      const handler = captureKeypressHandler();
      handler(makeKey({ name: 'return', sequence: '\r' }));

      expect(onSubmit).toHaveBeenCalledTimes(1);
    });

    it('does NOT submit on Shift+Enter — inserts newline instead', () => {
      render(
        <TextInput
          value=""
          onChange={onChange}
          onSubmit={onSubmit}
          height={5}
        />,
      );

      const handler = captureKeypressHandler();
      handler(makeKey({ name: 'return', shift: true, sequence: '\r' }));

      expect(onSubmit).not.toHaveBeenCalled();
      // onChange should be called with the newline character
      // onChange は改行文字を含む値で呼ばれるはず
      expect(onChange).toHaveBeenCalled();
    });

    it('does NOT submit on Ctrl+Enter — inserts newline instead', () => {
      render(
        <TextInput
          value=""
          onChange={onChange}
          onSubmit={onSubmit}
          height={5}
        />,
      );

      const handler = captureKeypressHandler();
      handler(makeKey({ name: 'return', ctrl: true, sequence: '\r' }));

      expect(onSubmit).not.toHaveBeenCalled();
      expect(onChange).toHaveBeenCalled();
    });
  });

  describe('single-line mode (height = 1)', () => {
    it('submits on plain Enter', () => {
      render(
        <TextInput
          value=""
          onChange={onChange}
          onSubmit={onSubmit}
          height={1}
        />,
      );

      const handler = captureKeypressHandler();
      handler(makeKey({ name: 'return', sequence: '\r' }));

      expect(onSubmit).toHaveBeenCalledTimes(1);
    });

    it('submits on Shift+Enter (no newline concept in single-line)', () => {
      render(
        <TextInput
          value=""
          onChange={onChange}
          onSubmit={onSubmit}
          height={1}
        />,
      );

      const handler = captureKeypressHandler();
      handler(makeKey({ name: 'return', shift: true, sequence: '\r' }));

      expect(onSubmit).toHaveBeenCalledTimes(1);
    });

    // 【補足】ellipsizeOverflow 有効時、幅 20 に収まらない値は先頭と末尾を残して中央を「...」にする。
    // 末尾まで見えるので、長いトークン等を入力したときに正しく貼り付けられたか確認しやすい。
    it('ellipsizes long single-line values in the middle when enabled', () => {
      const { lastFrame } = render(
        <TextInput
          value="sk-token-plan-abcdefghijklmnopqrstuvwxyz0123456789"
          onChange={onChange}
          inputWidth={20}
          ellipsizeOverflow
        />,
      );

      expect(lastFrame()).toContain('sk-token-...23456789');
    });
  });
});
