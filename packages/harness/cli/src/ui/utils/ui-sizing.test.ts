/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ui-sizing.ts の calculateMainAreaWidth() の単体テスト。
// 画面のメイン領域の幅を端末幅から計算する（代替画面バッファ使用時は 1 列減らす）。呼び出し元は ui/AppContainer.tsx。
// ただし現在このテストは it.skip で無効化されており、実行されない。

import { describe, it, expect } from 'vitest';
import { calculateMainAreaWidth } from './ui-sizing.js';
import type { Config } from '@qwen-code/core';

describe('ui-sizing', () => {
  describe('calculateMainAreaWidth', () => {
    // skip: 现存失败
    // スキップ: 現在失敗しているため。
    // 【推測】実装は isAlternateBufferEnabled() 経由で config.getScreenReader() も呼ぶが、
    // 下のモック Config はそのメソッドを持たないため失敗すると考えられる。
    it.skip.each([
      // expected, width, altBuffer （各行の並び: 期待値, 端末幅, 代替バッファ使用の有無）
      [80, 80, false],
      [100, 100, false],
      [79, 80, true],
      [99, 100, true],
    ])(
      'should return %i when width=%i and altBuffer=%s',
      (expected, width, altBuffer) => {
        const mockConfig = {
          getUseAlternateBuffer: () => altBuffer,
          getUseTerminalBuffer: () => false,
        } as unknown as Config;
        expect(calculateMainAreaWidth(width, mockConfig)).toBe(expected);
      },
    );
  });
});
