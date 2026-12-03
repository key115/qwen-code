/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: モデルのメタデータから「選べるコンテキストウィンドウ」
// （1 回のリクエストで扱える最大トークン数の段階。例: 200K / 400K / 1M）を求める
// ./context-windows.ts のテスト。結果はコンテキストサイズ切り替え UI や
// コンテキスト圧縮（compaction）の閾値計算に影響する。
// 入力は snake_case のサーバー由来の生データ（available_context_windows / max_input_tokens / context_config）。
import { describe, expect, it } from 'vitest';
import {
  getSupportedContextWindows,
  parseContextWindowConfig,
  supportsContextWindow,
} from './context-windows.js';

describe('context window model metadata', () => {
  // 【補足】明示的なウィンドウ一覧があれば、それが max_input_tokens（180K）より大きくても絞り込まずにそのまま返す。
  // 明示リストの方が新しく正確な情報とみなす方針。
  it('returns explicit windows without max_input_tokens filtering', () => {
    const model = {
      available_context_windows: [200_000, 400_000, 1_000_000],
      max_input_tokens: 180_000,
    };

    expect(getSupportedContextWindows(model)).toEqual([
      200_000, 400_000, 1_000_000,
    ]);
  });

  // 【補足】明示リストがある場合、サポート判定は「リストに含まれるか」で行う（180K はリストに無いので false）。
  it('supports explicit windows even when they exceed max_input_tokens', () => {
    const model = {
      available_context_windows: [200_000, 400_000, 1_000_000],
      max_input_tokens: 180_000,
    };

    expect(supportsContextWindow(model, 1_000_000)).toBe(true);
    expect(supportsContextWindow(model, 180_000)).toBe(false);
  });

  // 【補足】明示リストが無いときは max_input_tokens 以下かどうかで判定する。
  it('falls back to max_input_tokens when no explicit list is present', () => {
    const model = {
      max_input_tokens: 180_000,
    };

    expect(supportsContextWindow(model, 128_000)).toBe(true);
    expect(supportsContextWindow(model, 200_000)).toBe(false);
  });

  // 【補足】context_config（段階名 → { token_count, is_default }）を解析し、
  //   - token_count が数値でない段階（invalid）は無視
  //   - 残りをトークン数の昇順に並べる（入力の順番は 1M が先でも結果は 200K から）
  //   - is_default の段階を defaultWindow にする
  // ことを確認する。
  it('parses context_config tiers into sorted windows and the default tier', () => {
    expect(
      parseContextWindowConfig({
        '1M': { token_count: 1_000_000 },
        invalid: { token_count: 'bad' },
        '200K': { token_count: 200_000, is_default: true },
        '400K': { token_count: 400_000 },
      }),
    ).toEqual({
      windows: [200_000, 400_000, 1_000_000],
      defaultWindow: 200_000,
    });
  });
});
