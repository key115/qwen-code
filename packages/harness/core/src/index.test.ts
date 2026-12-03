/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';

// 【補足】このファイルの役割: harness/core パッケージのテストスイートが「テストファイル 0 件」で
// 失敗扱いにならないようにするためのプレースホルダー（placeholder）テスト。
// 実際の機能検証は各モジュール横の *.test.ts（hooks/、i18n/、input/ など）が担う。
// 【推測】パッケージ作成初期に CI を通すために置かれ、そのまま残っているもの。

describe('placeholder tests', () => {
  it('should pass', () => {
    expect(true).toBe(true);
  });
});
