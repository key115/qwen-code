/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 対話シェル（PTY）にフォーカスがあるとき、キー入力をシェルへ転送する
// ShellInputPrompt（packages/cli/src/ui/components/ShellInputPrompt.tsx）のテスト。
// Ctrl+C はアプリ側（終了操作 Command.QUIT）が使うキーなので PTY へ送らないこと、
// 一方 Ctrl+D などは制御文字としてそのまま送ることを検証する。
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from 'ink-testing-library';
import { ShellExecutionService } from '@qwen-code/qwen-code-core/services/shellExecutionService.js';
import { useKeypress, type Key } from '../hooks/useKeypress.js';
import { ShellInputPrompt } from './ShellInputPrompt.js';

// 【補足】useKeypress をモックし、コンポーネントが登録したキーハンドラーを mock.calls から取り出して
// テストから直接呼べるようにする。
vi.mock('../hooks/useKeypress.js', () => ({
  useKeypress: vi.fn(),
}));

// 【補足】実際の PTY（擬似端末）を起動しないよう、ShellExecutionService の書き込み・スクロールを
// モック関数に置き換える。writeToPty に渡された内容で「何がシェルへ送られたか」を検証する。
vi.mock('@qwen-code/qwen-code-core/services/shellExecutionService.js', () => ({
  ShellExecutionService: {
    writeToPty: vi.fn(),
    scrollPty: vi.fn(),
  },
}));

// 【補足】Key オブジェクトを既定値で作り、必要な項目だけ上書きするヘルパー。
const key = (overrides: Partial<Key>): Key => ({
  name: '',
  ctrl: false,
  meta: false,
  shift: false,
  paste: false,
  sequence: '',
  ...overrides,
});

describe('ShellInputPrompt', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // 【補足】検証の流れ:
  // 1. 'FOCUS_C' を 1 文字ずつ入力 → そのまま PTY に書き込まれる（16 進で 464f4355535f43）。
  // 2. Ctrl+C（\x03）を入力 → アプリの終了キーなので PTY へは送られず、バイト列は変わらない。
  // 3. Ctrl+D（\x04）を入力 → シェルへの EOF として送られ、末尾に 04 が追加される。
  // バイト列を 16 進文字列で比較しているのは、制御文字を目に見える形で厳密に比べるため。
  it('does not write the application-owned Ctrl+C byte to a focused shell', () => {
    const { unmount } = render(
      <ShellInputPrompt activeShellPtyId={123} focus={true} />,
    );
    try {
      const handleKey = vi.mocked(useKeypress).mock.calls.at(-1)?.[0];
      expect(handleKey).toBeDefined();
      for (const char of 'FOCUS_C') {
        handleKey!(key({ name: char.toLowerCase(), sequence: char }));
      }
      // 【補足】writeToPty の呼び出し履歴から第 2 引数（送信文字列）だけを取り出して連結し、16 進表現にする。
      // `([, input]) => input` は配列の分割代入で、1 番目の要素（PTY ID）を読み飛ばしている。
      const bytes = () =>
        Buffer.from(
          vi
            .mocked(ShellExecutionService.writeToPty)
            .mock.calls.map(([, input]) => input)
            .join(''),
        ).toString('hex');
      expect(bytes()).toBe('464f4355535f43');

      handleKey!(key({ name: 'c', ctrl: true, sequence: '\x03' }));

      expect(bytes()).toBe('464f4355535f43');

      handleKey!(key({ name: 'd', ctrl: true, sequence: '\x04' }));

      expect(bytes()).toBe('464f4355535f4304');
    } finally {
      unmount();
    }
  });
});
