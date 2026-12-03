/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Verifies auto-compact threshold math interacts correctly with the
 * context-window-config branch's selection feature.
 *
 * Three cases must hold:
 *   (1) Gate OFF                            → threshold ≈ tokenLimit(model)
 *   (2) Gate ON, no user selection          → threshold ≈ tokenLimit(model)
 *   (3) Gate ON, user has picked 1M         → threshold ≈ 1M (not 200K)
 *
 * Without these, picking 1M would either be ignored (case 3 = case 2) or
 * gate-off users would silently see inflated thresholds (B2 regression).
 *
 * 日本語
 * 自動圧縮の閾値計算が、context-window-config ブランチで追加された
 * 「コンテキストウィンドウ選択機能」と正しく連動することを検証する。
 *
 * 次の 3 ケースが成り立たなければならない:
 *   (1) ゲート OFF                              → 閾値 ≈ tokenLimit(model)
 *   (2) ゲート ON、ユーザーが未選択               → 閾値 ≈ tokenLimit(model)
 *   (3) ゲート ON、ユーザーが 1M を選択           → 閾値 ≈ 1M（200K ではない）
 *
 * これらが無いと、1M を選んでも無視される（ケース 3 = ケース 2 になる）か、
 * ゲート OFF のユーザーが気付かないうちに膨らんだ閾値を使ってしまう（B2 回帰）。
 *
 * 【補足】このファイルの役割: ./thresholds.ts の閾値計算関数群のテスト。
 * 用語の整理:
 *   - raw window（生のウィンドウ）: モデルが受け付けられる入力トークン数。選択値があればそれ
 *   - effective window（有効ウィンドウ）: raw から要約出力用の予約分（summary reserve）を引いたもの
 *   - 自動圧縮閾値: effective から余裕分（buffer）を引いたもの。これを超えると自動圧縮が走る
 * 第 2 引数 source は、ユーザーが選んだ（または設定から解決された）コンテキストウィンドウ。
 */

import { ENV_AUTOCOMPACT_WINDOW } from '../config/brand.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getAutoCompactThreshold,
  getEffectiveContextWindowSize,
  getAutoCompactBufferTokens,
  getRawContextWindowSize,
  getSummaryReserveTokens,
} from './thresholds.js';
import type { Model } from '../provider/model/model.js';
import { testListedModel } from '../test-utils/listed-model.js';

// 【補足】テスト用モデル: 入力上限 200K、出力上限 20K、選択可能なウィンドウは 200K と 1M（既定 200K）。
const MODEL = 'claude-sonnet-4';
const MAX_INPUT_TOKENS = 200_000;
const MAX_OUTPUT_TOKENS = 20_000;
const ONE_MILLION = 1_000_000;

let model: Model;

beforeEach(() => {
  model = testListedModel(MODEL, {
    max_input_tokens: MAX_INPUT_TOKENS,
    max_output_tokens: MAX_OUTPUT_TOKENS,
    available_context_windows: [MAX_INPUT_TOKENS, ONE_MILLION],
    default_context_window: MAX_INPUT_TOKENS,
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('Auto-compact ↔ context-window interaction', () => {
  it('Case 1: gate OFF — threshold uses tokenLimit (max_input_tokens), not inflated to 1M', () => {
    // No context-window source at all → falls back to tokenLimit(model)
    // （コンテキストウィンドウの指定が一切無い → tokenLimit(model) にフォールバックする）
    expect(getRawContextWindowSize(model)).toBe(MAX_INPUT_TOKENS);
    expect(getEffectiveContextWindowSize(model)).toBe(
      MAX_INPUT_TOKENS - getSummaryReserveTokens(model),
    );

    const effective = getEffectiveContextWindowSize(model);
    const buffer = getAutoCompactBufferTokens(effective);
    expect(getAutoCompactThreshold(model)).toBe(effective - buffer);

    // CRITICAL: the threshold must NOT be derived from 1_000_000.
    // （重要: 閾値を 1_000_000 から算出してはならない。）
    expect(getAutoCompactThreshold(model)).toBeLessThan(MAX_INPUT_TOKENS);
    expect(getAutoCompactThreshold(model)).toBeGreaterThan(
      MAX_INPUT_TOKENS / 2,
    );
  });

  it('Case 2: gate ON, user has NOT selected — threshold uses default (max_input_tokens)', () => {
    // Config returns max_input_tokens via getEffectiveContextWindow because
    // user has no selection (Config.getEffectiveContextWindow falls back to tokenLimit).
    // （ユーザーが未選択なので、Config は getEffectiveContextWindow 経由で max_input_tokens を返す
    //   （Config.getEffectiveContextWindow は tokenLimit にフォールバックする）。）
    const source = MAX_INPUT_TOKENS;

    expect(getRawContextWindowSize(model, source)).toBe(MAX_INPUT_TOKENS);
    expect(getEffectiveContextWindowSize(model, source)).toBe(
      MAX_INPUT_TOKENS - getSummaryReserveTokens(model),
    );

    const effective = getEffectiveContextWindowSize(model, source);
    const buffer = getAutoCompactBufferTokens(effective);
    expect(getAutoCompactThreshold(model, source)).toBe(effective - buffer);
  });

  it('Case 3: gate ON + selected 1M — threshold uses 1M, not 200K', () => {
    const source = ONE_MILLION;

    expect(getRawContextWindowSize(model, source)).toBe(ONE_MILLION);
    expect(getEffectiveContextWindowSize(model, source)).toBe(
      ONE_MILLION - getSummaryReserveTokens(model),
    );

    const effective = getEffectiveContextWindowSize(model, source);
    const buffer = getAutoCompactBufferTokens(effective);
    expect(getAutoCompactThreshold(model, source)).toBe(effective - buffer);

    // CRITICAL: with 1M selected, compaction must NOT fire at the 200K mark.
    // （重要: 1M を選んだ場合、200K 付近で圧縮が発火してはならない。）
    expect(getAutoCompactThreshold(model, source)).toBeGreaterThan(
      MAX_INPUT_TOKENS,
    );
  });

  it('Case 4: selecting 1M then clearing returns threshold to default', () => {
    // First, with 1M selected.
    // （まず 1M を選択した状態。）
    const selected = ONE_MILLION;
    expect(getRawContextWindowSize(model, selected)).toBe(ONE_MILLION);
    expect(getEffectiveContextWindowSize(model, selected)).toBe(
      ONE_MILLION - getSummaryReserveTokens(model),
    );

    // Then user clears the selection — effective window collapses to default.
    // （次にユーザーが選択を解除すると、有効ウィンドウは既定値に戻る。）
    const cleared = MAX_INPUT_TOKENS;
    expect(getRawContextWindowSize(model, cleared)).toBe(MAX_INPUT_TOKENS);
    expect(getEffectiveContextWindowSize(model, cleared)).toBe(
      MAX_INPUT_TOKENS - getSummaryReserveTokens(model),
    );
  });

  // 【補足】ENV_AUTOCOMPACT_WINDOW を設定すると、1M を選択していても 50,000 に制限されること。
  it('ENV_AUTOCOMPACT_WINDOW env override is honored regardless of context_window selection', () => {
    const source = ONE_MILLION;
    vi.stubEnv(ENV_AUTOCOMPACT_WINDOW, '50000');

    // Override should clamp the raw window down for debugging.
    // （デバッグ用に、上書き値で生のウィンドウを小さい方へ制限できること。）
    expect(getRawContextWindowSize(model, source)).toBe(50_000);
    expect(getEffectiveContextWindowSize(model, source)).toBe(
      50_000 - getSummaryReserveTokens(model),
    );
  });
});
