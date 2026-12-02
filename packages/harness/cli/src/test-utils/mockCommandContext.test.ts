/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { vi, describe, it, expect } from 'vitest';
import { createMockCommandContext } from './mockCommandContext.js';

describe('createMockCommandContext', () => {
  it('should return a valid CommandContext object with default mocks', () => {
    const context = createMockCommandContext();

    // Just a few spot checks to ensure the structure is correct
    // and functions are mocks.
    // 構造が正しく、関数がモックになっていることを
    // 数か所で確認する。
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
    // 関数を呼び、上書きした実装が使われるか確認する。
    context.ui.clear();

    // Assert that our specific mock was called, not the default
    // 既定のモックではなく、ここで指定したモックが呼ばれたことを検証する。
    expect(mockClear).toHaveBeenCalled();
    // And that other defaults are still in place
    // 他の既定値が維持されていることも確認する。
    expect(vi.isMockFunction(context.ui.addItem)).toBe(true);
  });

  it('should apply deeply nested overrides correctly', () => {
    // This is the most important test for factory's logic.
    // ファクトリーの動作を確認するうえで最も重要なテスト。
    const mockConfig = {
      getProjectRoot: () => '/test/project',
      getModel: () => 'gemini-pro',
    };

    const overrides = {
      services: {
        agentContext: { config: mockConfig },
      },
    };

    const context = createMockCommandContext(overrides);

    expect(context.services.agentContext).toBeDefined();
    expect(context.services.agentContext?.config?.getModel()).toBe(
      'gemini-pro',
    );
    expect(context.services.agentContext?.config?.getProjectRoot()).toBe(
      '/test/project',
    );

    // Verify a default property on the same nested object is still there
    // 同じ入れ子オブジェクト内の、上書きしなかった既定プロパティが残ることを確認する。
    expect(context.services.logger).toBeDefined();
  });
});
