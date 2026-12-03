/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: getSupportedReasoningEfforts（./efforts.ts）のテスト。
// 推論モデル（reasoning / thinking モデル）で選べる「推論努力度（reasoning effort）」の一覧を返す関数で、
// モデルが思考を無効化できる（supports_disabled）場合は 'none' を末尾に加える。
// この一覧はモデル設定 UI やリクエスト時の effort 値の検証に使われる。
import { describe, expect, it } from 'vitest';
import { getSupportedReasoningEfforts } from './efforts.js';

describe('getSupportedReasoningEfforts', () => {
  it("returns 'none' when the model can disable thinking", () => {
    const model = {
      efforts: ['low', 'medium', 'high'],
      supports_disabled: true,
    };
    expect(getSupportedReasoningEfforts(model)).toEqual([
      'low',
      'medium',
      'high',
      'none',
    ]);
  });

  it('preserves the advertised efforts when thinking cannot be disabled', () => {
    const model = {
      efforts: ['medium', 'high', 'max'],
      supports_disabled: false,
    };
    expect(getSupportedReasoningEfforts(model)).toEqual([
      'medium',
      'high',
      'max',
    ]);
  });

  // 【補足】努力度が 1 つも無いが無効化だけはできる、という境界ケースでも ['none'] を返す。
  it("returns 'none' for the supports-disabled-only edge case", () => {
    const model = { efforts: [], supports_disabled: true };
    expect(getSupportedReasoningEfforts(model)).toEqual(['none']);
  });
});
