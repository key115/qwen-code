/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: コンテキスト（メモリ）ファイル名の設定状態を管理する
// packages/core/src/utils/memory-constants.ts の setMemoryFilename() 等を検証するテスト。
// QWEN.md / AGENTS.md のような「プロジェクト指示ファイル」の名前はモジュール内の状態として保持され、
// 旧エントリポイント packages/core/src/tools/memory-config.ts（再エクスポートのみ）や
// 旧名 *GeminiMd* 系の関数とも同じ状態を共有していることを確認する。
import { vi, describe, it, expect, beforeEach } from 'vitest';
import {
  AGENT_CONTEXT_FILENAME,
  DEFAULT_CONTEXT_FILENAME,
  setMemoryFilename,
  getCurrentMemoryFilename,
  getAllMemoryFilenames,
} from '../utils/memory-constants.js';
import {
  getAllGeminiMdFilenames as getToolAllGeminiMdFilenames,
  setMemoryFilename as setToolMemoryFilename,
  getCurrentMemoryFilename as getToolCurrentMemoryFilename,
  getAllMemoryFilenames as getToolAllMemoryFilenames,
  setGeminiMdFilename as setToolGeminiMdFilename,
} from '../tools/memory-config.js';

// Mock dependencies
// 依存モジュールをモックする
vi.mock(import('node:fs/promises'), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    mkdir: vi.fn(),
    readFile: vi.fn(),
  };
});

// 【補足】ファイル作成やホームディレクトリ参照が実際に起きないよう、fs/promises の一部と os をモック化している。
vi.mock('os');

describe('setMemoryFilename', () => {
  // 【補足】ファイル名はモジュールレベルの共有状態なので、各テストの前に既定（QWEN.md, AGENTS.md）へ戻す。
  beforeEach(() => {
    setMemoryFilename([DEFAULT_CONTEXT_FILENAME, AGENT_CONTEXT_FILENAME]);
  });

  it('should update currentMemoryFilename when a valid new name is provided', () => {
    const newName = 'CUSTOM_CONTEXT.md';
    setMemoryFilename(newName);
    expect(getCurrentMemoryFilename()).toBe(newName);
  });

  it('should not update currentMemoryFilename if the new name is empty or whitespace', () => {
    // 【補足】空文字や空白のみの名前は無視され、現在の設定が維持されることを確認する。
    const initialName = getCurrentMemoryFilename(); // Get current before trying to change （変更を試みる前に現在値を取得する）
    setMemoryFilename('  ');
    expect(getCurrentMemoryFilename()).toBe(initialName);

    setMemoryFilename('');
    expect(getCurrentMemoryFilename()).toBe(initialName);
  });

  // 【補足】配列を渡すと先頭が「現在のファイル名」、全体が「読み込み対象のファイル名一覧」になる。
  it('should handle an array of filenames', () => {
    const newNames = ['CUSTOM_CONTEXT.md', 'ANOTHER_CONTEXT.md'];
    setMemoryFilename(newNames);
    expect(getCurrentMemoryFilename()).toBe('CUSTOM_CONTEXT.md');
    expect(getAllMemoryFilenames()).toEqual(newNames);
  });

  // 【補足】旧エントリポイント（tools/memory-config.ts）経由の取得・設定が同じ状態を読み書きすることを確認する。
  it('shares filename state with the legacy tools memory config entrypoint', () => {
    setMemoryFilename(['CUSTOM_CONTEXT.md', 'AGENTS.md']);
    expect(getToolCurrentMemoryFilename()).toBe('CUSTOM_CONTEXT.md');
    expect(getToolAllMemoryFilenames()).toEqual(getAllMemoryFilenames());

    setToolMemoryFilename('LEGACY_CONTEXT.md');
    expect(getCurrentMemoryFilename()).toBe('LEGACY_CONTEXT.md');
    expect(getAllMemoryFilenames()).toEqual(['LEGACY_CONTEXT.md']);
  });

  // 【補足】旧名 setGeminiMdFilename / getAllGeminiMdFilenames（Gemini CLI 由来の公開名）も新しい状態に繋がっていること。
  it('keeps the legacy public names wired to the renamed state', () => {
    setToolGeminiMdFilename('LEGACY_NAME.md');
    expect(getCurrentMemoryFilename()).toBe('LEGACY_NAME.md');
    expect(getToolAllGeminiMdFilenames()).toEqual(['LEGACY_NAME.md']);
  });
});
