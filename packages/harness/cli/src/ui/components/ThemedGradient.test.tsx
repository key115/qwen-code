/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { render } from '../../test-utils/render.js';
import { ThemedGradient } from './ThemedGradient.js';
import { describe, it, expect, vi } from 'vitest';

// Mock theme to control gradient
// グラデーションの条件を制御するため、テーマをテスト用の実装に置き換える。
vi.mock('../semantic-colors.js', () => ({
  theme: {
    ui: {
      gradient: ['red', 'blue'],
      focus: 'green',
    },
    background: {
      focus: 'darkgreen',
    },
    text: {
      accent: 'cyan',
    },
  },
}));

describe('ThemedGradient', () => {
  it('renders children', async () => {
    const { lastFrame, unmount } = await render(
      <ThemedGradient>Hello</ThemedGradient>,
    );
    expect(lastFrame()).toContain('Hello');
    unmount();
  });

  // Note: Testing actual gradient application is hard with ink-testing-library
  // as it often renders as plain text or ANSI codes.
  // We mainly ensure it doesn't crash and renders content.
  // ink-testing-library はプレーンテキストまたは ANSI コードで結果を返すことが多く、グラデーションそのものは検証しにくい。
  // ここでは主に、異常終了せず内容を描画することを確認する。
});
