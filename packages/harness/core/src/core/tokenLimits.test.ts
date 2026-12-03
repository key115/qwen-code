/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
// 【補足】このファイルの役割: tokenLimit() / outputTokenLimit()（core/tokenLimits.ts）の単体テスト。
// モデル一覧（listed model）が宣言するコンテキストウィンドウ・最大出力トークン数の読み取りと、
// 宣言が無い・不正な場合の既定値へのフォールバックを検証する。
// これらの値は会話圧縮（compaction）の開始判定や出力トークンの予約量に使われるため、誤ると要求が上限超過で失敗する。
import {
  tokenLimit,
  outputTokenLimit,
  DEFAULT_TOKEN_LIMIT,
  DEFAULT_OUTPUT_TOKEN_LIMIT,
} from './tokenLimits.js';
import { testListedModel } from '../test-utils/listed-model.js';

describe('tokenLimit', () => {
  // 【補足】モデル未指定・未知のときは既定値（DEFAULT_TOKEN_LIMIT = 1,048,576）を返す。
  it('should return the default token limit for an unknown model', () => {
    expect(tokenLimit(undefined)).toBe(DEFAULT_TOKEN_LIMIT);
  });

  it('should return the default token limit if no model is provided', () => {
    expect(tokenLimit(undefined)).toBe(DEFAULT_TOKEN_LIMIT);
  });

  it('should have the correct default token limit value', () => {
    expect(DEFAULT_TOKEN_LIMIT).toBe(1_048_576);
  });

  it('should return maxContextTokens from the listed model', () => {
    // 【補足】モデルが宣言した入力上限（max_input_tokens）がそのまま使われる。
    expect(
      tokenLimit(testListedModel('qwen-max', { max_input_tokens: 131072 })),
    ).toBe(131072);
  });

  // 【補足】選択可能なコンテキストウィンドウ（200K/400K/1M）があっても tokenLimit は宣言値のまま。
  // 拡張ウィンドウは機能ゲート付きのオプトインで、Config.getEffectiveContextWindow 経由でのみ使う。
  it('should NOT inflate via selectable context windows — opt-in via Config.getEffectiveContextWindow only', () => {
    // tokenLimit reflects the model's declared input limit. The selectable
    // context window tiers sit behind the context_window_selection feature
    // gate; tokenLimit must not silently inflate for users who never opted in.
    //
    // 日本語
    // tokenLimit はモデルが宣言した入力上限を表す。選択可能なコンテキストウィンドウの段階は
    // context_window_selection 機能ゲート（feature gate）の裏にあり、オプトインしていないユーザーに対して
    // tokenLimit が黙って大きな値を返してはならない。
    const model = testListedModel('qwen-max', {
      max_input_tokens: 180_000,
      available_context_windows: [200_000, 400_000, 1_000_000],
    });
    expect(tokenLimit(model)).toBe(180_000);
  });

  it('should fall back to default when the listed model has maxContextTokens of 0', () => {
    // 【補足】宣言値 0 は「未設定」とみなして既定値に戻す。
    expect(
      tokenLimit(testListedModel('some-model', { max_input_tokens: 0 })),
    ).toBe(DEFAULT_TOKEN_LIMIT);
  });

  // 【補足】訳: 無効な上限値 %s のときは既定値を使う（0・負数・NaN・無限大はすべて無効）。
  it.each([0, -1, NaN, Infinity, -Infinity])(
    '无效限额 %s 使用默认值',
    (limit) => {
      const model = {
        ...testListedModel('invalid'),
        limits: { maxContextTokens: limit, maxOutputTokens: limit },
      };
      expect(tokenLimit(model)).toBe(DEFAULT_TOKEN_LIMIT);
      expect(outputTokenLimit(model)).toBe(DEFAULT_OUTPUT_TOKEN_LIMIT);
    },
  );

  it('输出限额直接读取模型字段', () => {
    // 【補足】訳: 出力上限はモデルのフィールド（max_output_tokens）を直接読む。モデル未指定なら既定値。
    expect(
      outputTokenLimit(
        testListedModel('output', {
          max_output_tokens: 8192,
        }),
      ),
    ).toBe(8192);
    expect(outputTokenLimit(undefined)).toBe(DEFAULT_OUTPUT_TOKEN_LIMIT);
  });

  it('uses the provider default for output reservation when no hard limit is known', () => {
    // 【補足】ハードな出力上限が不明なとき、出力トークンの予約量としてプロバイダーの既定設定（defaultModelConfig）を使う。
    // ただし source が 'qoder'（公式モデル）の場合は既定値、limits.maxOutputTokens が宣言されていればそれが最優先。
    const model = {
      ...testListedModel('custom'),
      source: 'gateway',
      limits: { maxContextTokens: 128_000 },
      defaultModelConfig: { context: { maxOutputTokens: 4096 } },
    };
    expect(outputTokenLimit(model)).toBe(4096);
    expect(outputTokenLimit({ ...model, source: 'qoder' })).toBe(
      DEFAULT_OUTPUT_TOKEN_LIMIT,
    );
    expect(
      outputTokenLimit({
        ...model,
        limits: { ...model.limits, maxOutputTokens: 16384 },
      }),
    ).toBe(16384);
  });
});
