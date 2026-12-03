/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { vi, describe, it, expect } from 'vitest';
import { createMockCommandContext } from './mockCommandContext.js';

// 【補足】このファイルの役割: テスト用ファクトリ createMockCommandContext()（mockCommandContext.ts）自体の
// テスト。既定のモックが揃っていること、浅い/深い上書きが他の既定値を壊さずに適用されることを確認する。
// このファクトリは多数のコマンドテストの土台なので、マージ処理が壊れると広範囲のテストが誤動作する。
describe('createMockCommandContext', () => {
  it('should return a valid CommandContext object with default mocks', () => {
    const context = createMockCommandContext();

    // Just a few spot checks to ensure the structure is correct
    // and functions are mocks.
    // 構造が正しく、関数がモックになっていることを確かめるための簡単な抜き取り検査。
    expect(context).toBeDefined();
    expect(context.ui.addItem).toBeInstanceOf(Function);
    expect(vi.isMockFunction(context.ui.addItem)).toBe(true);
  });

  it('should apply top-level overrides correctly', () => {
    const mockClear = vi.fn();
    const overrides = {
      ui: {
        clear: mockClear,
      },
    };

    const context = createMockCommandContext(overrides);

    // Call the function to see if the override was used
    // 上書きした関数が使われるか確かめるため、実際に呼び出す
    context.ui.clear();

    // Assert that our specific mock was called, not the default
    // 既定のモックではなく、差し替えたモックが呼ばれたことを検証する
    expect(mockClear).toHaveBeenCalled();
    // And that other defaults are still in place
    // そして他の既定値はそのまま残っていること
    expect(vi.isMockFunction(context.ui.addItem)).toBe(true);
  });

  it('should apply deeply nested overrides correctly', () => {
    // This is the most important test for factory's logic.
    // ファクトリのロジック（再帰マージ）にとって最も重要なテスト。
    const mockConfig = {
      getProjectRoot: () => '/test/project',
      getModel: () => 'gemini-pro',
    };

    const overrides = {
      services: {
        config: mockConfig,
      },
    };

    const context = createMockCommandContext(overrides);

    expect(context.services.config).toBeDefined();
    expect(context.services.config?.getModel()).toBe('gemini-pro');
    expect(context.services.config?.getProjectRoot()).toBe('/test/project');

    // Verify a default property on the same nested object is still there
    // 同じネストしたオブジェクト（services）上の既定プロパティ（logger）が残っていることを確認する
    expect(context.services.logger).toBeDefined();
  });
});
