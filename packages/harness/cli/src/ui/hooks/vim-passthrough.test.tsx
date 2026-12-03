/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Vim モードのキー処理フック useVim（vim.ts）の「素通し（passthrough）」動作のテスト。
// Vim モードが有効でも、Vim として意味を持たないキー（F12 や Ctrl-X など）は useVim が処理せず
// handleInput() が false を返す必要がある。false が返ると、呼び出し側（入力欄 InputPrompt など）が
// そのキーを通常のショートカットとして処理できる。true を返してしまうとキーが Vim に「飲み込まれ」て効かなくなる。
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook } from '../../test-utils/render.js';
import { act } from 'react';
import { useVim, type VimMode } from './vim.js';
import type { TextBuffer } from '../components/shared/text-buffer.js';
import type { Key } from './useKeypress.js';

// Mock the VimModeContext
// VimModeContext をモックに差し替えます。
const mockVimContext = {
  vimEnabled: true,
  vimMode: 'INSERT' as VimMode,
  toggleVimEnabled: vi.fn(),
  setVimMode: vi.fn(),
};

vi.mock('../contexts/VimModeContext.js', () => ({
  useVimMode: () => mockVimContext,
  VimModeProvider: ({ children }: { children: React.ReactNode }) => children,
}));

// 【補足】キー入力イベント（Key）を組み立てるヘルパー。指定しなかった項目は空文字/false で埋める。
// Partial<Key> は「Key の全プロパティを省略可能にした型」で、TypeScript のユーティリティ型。
const createKey = (partial: Partial<Key>): Key => ({
  name: partial.name || '',
  sequence: partial.sequence || '',
  shift: partial.shift || false,
  alt: partial.alt || false,
  ctrl: partial.ctrl || false,
  cmd: partial.cmd || false,
  insertable: partial.insertable || false,
  ...partial,
});

describe('useVim passthrough', () => {
  let mockBuffer: Partial<TextBuffer>;

  beforeEach(() => {
    vi.clearAllMocks();
    mockBuffer = {
      text: 'hello',
      handleInput: vi.fn().mockReturnValue(false),
      vimEscapeInsertMode: vi.fn(),
      setText: vi.fn(),
    };
    mockVimContext.vimEnabled = true;
  });

  // 【補足】it.each は表形式のパラメータ化テスト（JUnit の @ParameterizedTest に相当）。
  // INSERT / NORMAL の両モード × F12 / Ctrl-X の 4 通りで、handleInput が false（未処理）を返すことを確認する。
  // テスト名の $name / $mode は各行の値で置き換えられる。
  it.each([
    {
      mode: 'INSERT' as VimMode,
      name: 'F12',
      key: createKey({ name: 'f12', sequence: '\u001b[24~' }),
    },
    {
      mode: 'INSERT' as VimMode,
      name: 'Ctrl-X',
      key: createKey({ name: 'x', ctrl: true, sequence: '\x18' }),
    },
    {
      mode: 'NORMAL' as VimMode,
      name: 'F12',
      key: createKey({ name: 'f12', sequence: '\u001b[24~' }),
    },
    {
      mode: 'NORMAL' as VimMode,
      name: 'Ctrl-X',
      key: createKey({ name: 'x', ctrl: true, sequence: '\x18' }),
    },
  ])('should pass through $name in $mode mode', async ({ mode, key }) => {
    mockVimContext.vimMode = mode;
    const { result } = await renderHook(() => useVim(mockBuffer as TextBuffer));

    let handled = true;
    act(() => {
      handled = result.current.handleInput(key);
    });

    expect(handled).toBe(false);
  });
});
