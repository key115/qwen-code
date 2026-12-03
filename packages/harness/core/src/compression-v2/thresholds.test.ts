/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: thresholds.ts（コンテキストウィンドウと自動圧縮しきい値の計算）の単体テスト。
// 計算の関係（数値は thresholds.ts の定数）:
//   1. 生のウィンドウ（raw）= リクエストで解決済みのウィンドウ ?? tokenLimit(model)、ENV_AUTOCOMPACT_WINDOW で小さくだけできる
//   2. 有効ウィンドウ（effective）= raw − 要約出力の予約分（min(出力上限, 20,000)）、0 未満にはしない
//   3. 自動圧縮しきい値 = effective − max(13,000, effective × 5%)。ENV_AUTOCOMPACT_PCT_OVERRIDE で下げることだけできる
//   4. 警告／エラー段階 = しきい値 − 20,000、ブロック上限 = effective − 3,000（ENV_BLOCKING_LIMIT_OVERRIDE で上書き可）
// 例: ウィンドウ 128,000 → effective 108,000 → しきい値 108,000 − 13,000 = 95,000。
// テスト名の [CTX61] / [CTX71] は仕様項目の識別子【推測】。
// 環境変数は vi.stubEnv で差し替え、afterEach の vi.unstubAllEnvs() で毎回元に戻す。

import {
  ENV_AUTOCOMPACT_WINDOW,
  ENV_AUTOCOMPACT_PCT_OVERRIDE,
  ENV_BLOCKING_LIMIT_OVERRIDE,
} from '../config/brand.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { tokenLimit } from '../core/tokenLimits.js';
import type { Model } from '../provider/model/model.js';
import {
  ERROR_THRESHOLD_BUFFER_TOKENS,
  MANUAL_COMPACT_BUFFER_TOKENS,
  MIN_AUTOCOMPACT_BUFFER_TOKENS,
  WARNING_THRESHOLD_BUFFER_TOKENS,
  calculateTokenWarningState,
  calculateTokenWarningStateForContextWindow,
  getAutoCompactBufferTokens,
  getAutoCompactThreshold,
  getAutoCompactThresholdForContextWindow,
  getEffectiveContextWindowSize,
  getRawContextWindowSize,
  getSummaryReserveTokens,
} from './thresholds.js';

// 【補足】モデル未指定（undefined）でテストする。tokenLimit(undefined) は既定のトークン上限を返すので、
// 期待値は具体的な数値ではなく tokenLimit(MODEL) などの関数から計算して比較している。
const MODEL: Model | undefined = undefined;

afterEach(() => {
  vi.unstubAllEnvs();
});

// 【補足】生のコンテキストウィンドウの決定と、デバッグ用環境変数 ENV_AUTOCOMPACT_WINDOW による制限を検証する。
describe('getRawContextWindowSize [CTX61]', () => {
  it('returns tokenLimit(model) by default', () => {
    expect(getRawContextWindowSize(MODEL)).toBe(tokenLimit(MODEL));
  });

  it('honors ENV_AUTOCOMPACT_WINDOW to clamp the raw window down', () => {
    vi.stubEnv(ENV_AUTOCOMPACT_WINDOW, '100000');
    expect(getRawContextWindowSize(MODEL)).toBe(100_000);
  });

  // 【補足】環境変数でモデル上限より大きい値を指定しても、上限を超えない（Math.min で小さい方を採る）ことを確認する。
  it('never raises the raw window above the model limit', () => {
    vi.stubEnv(ENV_AUTOCOMPACT_WINDOW, String(tokenLimit(MODEL) * 10));
    expect(getRawContextWindowSize(MODEL)).toBe(tokenLimit(MODEL));
  });

  // 【補足】第 2 引数（リクエスト用に解決済みのウィンドウ）があれば、モデルの tokenLimit より優先される。
  it('prefers the context window already resolved for the request', () => {
    expect(getRawContextWindowSize(undefined, 128_000)).toBe(128_000);
  });

  it('still applies the debug clamp to a request-resolved window', () => {
    vi.stubEnv(ENV_AUTOCOMPACT_WINDOW, '100000');
    expect(getRawContextWindowSize(undefined, 128_000)).toBe(100_000);
  });

  // 【補足】数値でない／0／負の値は不正な上書きとして無視されることを確認する（2 番目の要素はテスト名用の説明）。
  it.each([
    ['not-a-number', 'non-numeric'],
    ['0', 'zero'],
    ['-500', 'negative'],
  ])('ignores ENV_AUTOCOMPACT_WINDOW=%s (%s)', (value: string) => {
    vi.stubEnv(ENV_AUTOCOMPACT_WINDOW, value);
    expect(getRawContextWindowSize(MODEL)).toBe(tokenLimit(MODEL));
  });
});

// 【補足】有効ウィンドウ = 生のウィンドウ − 要約出力の予約分、が負にならないことを検証する。
describe('getEffectiveContextWindowSize [CTX61]', () => {
  it('reserves compact summary output tokens from the raw window', () => {
    expect(getEffectiveContextWindowSize(MODEL)).toBe(
      tokenLimit(MODEL) - getSummaryReserveTokens(MODEL),
    );
  });

  // 【補足】ウィンドウ 10,000 は予約分（最大 20,000）より小さいので、結果は負ではなく 0 になる。
  it('clamps to 0 when the raw window is smaller than the summary reserve', () => {
    vi.stubEnv(ENV_AUTOCOMPACT_WINDOW, '10000');
    expect(getEffectiveContextWindowSize(MODEL)).toBe(0);
  });
});

// 【補足】自動圧縮しきい値の計算と、割合で上書きする ENV_AUTOCOMPACT_PCT_OVERRIDE の扱いを検証する。
describe('getAutoCompactThreshold [CTX61]', () => {
  it('returns effectiveWindow - max(13k, 5% effectiveWindow) by default', () => {
    const effective = getEffectiveContextWindowSize(MODEL);
    expect(getAutoCompactThreshold(MODEL)).toBe(
      effective - getAutoCompactBufferTokens(effective),
    );
  });

  // 【補足】50% を指定すると「有効ウィンドウ × 0.5」が通常のしきい値より小さいので、そちらが採用される。
  it('ENV_AUTOCOMPACT_PCT_OVERRIDE lowers the threshold when percent is below base', () => {
    vi.stubEnv(ENV_AUTOCOMPACT_WINDOW, '100000');
    vi.stubEnv(ENV_AUTOCOMPACT_PCT_OVERRIDE, '50');
    const effective = getEffectiveContextWindowSize(MODEL);
    expect(getAutoCompactThreshold(MODEL)).toBe(Math.floor(effective * 0.5));
  });

  // 【補足】100% を指定しても通常のしきい値より上げることはできない（デバッグ用の上書きで溢れを招かないため）。
  it('ENV_AUTOCOMPACT_PCT_OVERRIDE never raises the threshold above base', () => {
    vi.stubEnv(ENV_AUTOCOMPACT_PCT_OVERRIDE, '100');
    const effective = getEffectiveContextWindowSize(MODEL);
    const base = effective - getAutoCompactBufferTokens(effective);
    expect(getAutoCompactThreshold(MODEL)).toBe(base);
  });

  // 【補足】0 以下・100 超・非数値の割合は無視され、通常のしきい値になることを確認する。
  it.each([
    ['not-a-number', 'non-numeric'],
    ['0', 'zero'],
    ['-10', 'negative'],
    ['150', 'over 100'],
  ])('ignores ENV_AUTOCOMPACT_PCT_OVERRIDE=%s (%s)', (value: string) => {
    vi.stubEnv(ENV_AUTOCOMPACT_PCT_OVERRIDE, value);
    const effective = getEffectiveContextWindowSize(MODEL);
    expect(getAutoCompactThreshold(MODEL)).toBe(
      effective - getAutoCompactBufferTokens(effective),
    );
  });

  // 【補足】有効ウィンドウが 0 のときしきい値も 0（負にならない）。
  it('clamps the threshold to 0 when there is no effective input budget', () => {
    vi.stubEnv(ENV_AUTOCOMPACT_WINDOW, '10000');
    expect(getAutoCompactThreshold(MODEL)).toBe(0);
  });

  // 【補足】ルーティング用の別名モデル（routing alias）のように model からは上限が分からない場合でも、
  // リクエストで解決済みのウィンドウ 128,000 から計算できる: 128,000 − 20,000 = 108,000、108,000 − 13,000 = 95,000。
  it('derives the threshold from the request window for a routing alias', () => {
    expect(getAutoCompactThreshold(undefined, 128_000)).toBe(95_000);
  });
});

// 【補足】有効ウィンドウを直接渡す版。200,000 − max(13,000, 10,000) = 187,000 になる。
// （引数は既に要約予約分を引いた「有効」ウィンドウとして扱われる点に注意。）
describe('getAutoCompactThresholdForContextWindow [CTX61]', () => {
  it('derives the threshold from the provided context window', () => {
    expect(getAutoCompactThresholdForContextWindow(200_000)).toBe(187_000);
  });
});

// 【補足】トークン使用量から UI 表示用の警告段階（残り割合と各フラグ）を計算する処理を検証する。
// 各フラグが「ちょうど境界値で true に切り替わる」こと（境界値 − 1 では false）を個別に確認している。
describe('calculateTokenWarningState [CTX71]', () => {
  it('returns 100% remaining when tokenUsage is 0', () => {
    const state = calculateTokenWarningState(0, MODEL);
    expect(state.percentLeft).toBe(100);
    expect(state.isAboveWarningThreshold).toBe(false);
    expect(state.isAboveErrorThreshold).toBe(false);
    expect(state.isAboveAutoCompactThreshold).toBe(false);
    expect(state.isAtBlockingLimit).toBe(false);
  });

  // 【補足】使用量がしきい値を大きく超えても残り割合はマイナスにならず 0 で止まる。
  it('clamps percentLeft to 0 when usage exceeds threshold', () => {
    const threshold = getAutoCompactThreshold(MODEL);
    const state = calculateTokenWarningState(threshold * 10, MODEL);
    expect(state.percentLeft).toBe(0);
  });

  it('flips isAboveWarningThreshold at threshold - WARNING buffer', () => {
    const threshold = getAutoCompactThreshold(MODEL);
    const warning = threshold - WARNING_THRESHOLD_BUFFER_TOKENS;
    expect(
      calculateTokenWarningState(warning - 1, MODEL).isAboveWarningThreshold,
    ).toBe(false);
    expect(
      calculateTokenWarningState(warning, MODEL).isAboveWarningThreshold,
    ).toBe(true);
  });

  it('flips isAboveErrorThreshold at threshold - ERROR buffer', () => {
    const threshold = getAutoCompactThreshold(MODEL);
    const error = threshold - ERROR_THRESHOLD_BUFFER_TOKENS;
    expect(
      calculateTokenWarningState(error - 1, MODEL).isAboveErrorThreshold,
    ).toBe(false);
    expect(calculateTokenWarningState(error, MODEL).isAboveErrorThreshold).toBe(
      true,
    );
  });

  it('flips isAboveAutoCompactThreshold exactly at the auto-compact threshold', () => {
    const threshold = getAutoCompactThreshold(MODEL);
    expect(
      calculateTokenWarningState(threshold - 1, MODEL)
        .isAboveAutoCompactThreshold,
    ).toBe(false);
    expect(
      calculateTokenWarningState(threshold, MODEL).isAboveAutoCompactThreshold,
    ).toBe(true);
  });

  // 【補足】ブロック上限（これ以上は送信を拒否し手動圧縮を求める）はしきい値ではなく有効ウィンドウ − 3,000 が基準。
  it('flips isAtBlockingLimit at effectiveWindow - MANUAL_COMPACT buffer', () => {
    const effective = getEffectiveContextWindowSize(MODEL);
    const blocking = effective - MANUAL_COMPACT_BUFFER_TOKENS;
    expect(
      calculateTokenWarningState(blocking - 1, MODEL).isAtBlockingLimit,
    ).toBe(false);
    expect(calculateTokenWarningState(blocking, MODEL).isAtBlockingLimit).toBe(
      true,
    );
  });

  // 【補足】デバッグ用環境変数でブロック上限を 500 にすると、500 で true・499 で false になる。
  it('ENV_BLOCKING_LIMIT_OVERRIDE overrides the blocking limit', () => {
    vi.stubEnv(ENV_BLOCKING_LIMIT_OVERRIDE, '500');
    expect(calculateTokenWarningState(499, MODEL).isAtBlockingLimit).toBe(
      false,
    );
    expect(calculateTokenWarningState(500, MODEL).isAtBlockingLimit).toBe(true);
  });

  // 【補足】不正なブロック上限の上書き値は無視され、既定値（有効ウィンドウ − 3,000）が使われる。
  it.each([
    ['not-a-number', 'non-numeric'],
    ['0', 'zero'],
    ['-1', 'negative'],
  ])(
    'ignores ENV_BLOCKING_LIMIT_OVERRIDE=%s (%s), falling back to default',
    (value: string) => {
      vi.stubEnv(ENV_BLOCKING_LIMIT_OVERRIDE, value);
      const effective = getEffectiveContextWindowSize(MODEL);
      const defaultBlocking = effective - MANUAL_COMPACT_BUFFER_TOKENS;
      expect(
        calculateTokenWarningState(defaultBlocking - 1, MODEL)
          .isAtBlockingLimit,
      ).toBe(false);
      expect(
        calculateTokenWarningState(defaultBlocking, MODEL).isAtBlockingLimit,
      ).toBe(true);
    },
  );

  // 【補足】ウィンドウを 100,000 に絞った状態でも、しきい値ちょうどで自動圧縮フラグが立ち、残り 0% になる。
  it('composes correctly with ENV_AUTOCOMPACT_WINDOW override', () => {
    vi.stubEnv(ENV_AUTOCOMPACT_WINDOW, '100000');
    const effective = getEffectiveContextWindowSize(MODEL);
    const threshold = effective - getAutoCompactBufferTokens(effective);
    const state = calculateTokenWarningState(threshold, MODEL);
    expect(state.isAboveAutoCompactThreshold).toBe(true);
    expect(state.percentLeft).toBe(0);
  });

  // 【補足】しきい値が 0 のとき残り割合の計算で 0 除算（結果 NaN / Infinity）にならず 0 を返し、
  // 全フラグが立つ（もう余裕が無い）ことを確認する。
  it('handles a 0 auto-compact threshold without dividing by zero', () => {
    vi.stubEnv(ENV_AUTOCOMPACT_WINDOW, '10000');
    const state = calculateTokenWarningState(0, MODEL);
    expect(state.percentLeft).toBe(0);
    expect(state.isAboveAutoCompactThreshold).toBe(true);
    expect(state.isAtBlockingLimit).toBe(true);
  });
});

// 【補足】有効ウィンドウを直接受け取る版（CLI のステータス表示など、ウィンドウ計算済みの呼び出し側向け）を検証する。
describe('calculateTokenWarningStateForContextWindow [CTX71]', () => {
  // 【補足】有効ウィンドウ 200,000 → しきい値 187,000、警告・エラー段階 167,000、ブロック上限 197,000。
  // 使用量 181,400 は警告・エラーは超えるが、自動圧縮しきい値とブロック上限には届かない。
  it('uses the provided context window for warning and error thresholds', () => {
    const state = calculateTokenWarningStateForContextWindow(181_400, 200_000);

    expect(state.isAboveWarningThreshold).toBe(true);
    expect(state.isAboveErrorThreshold).toBe(true);
    expect(state.isAboveAutoCompactThreshold).toBe(false);
    expect(state.isAtBlockingLimit).toBe(false);
  });

  // 【補足】有効ウィンドウ 0（予算なし）ならすべてのフラグが立ち、残り 0% になる。
  it('flags blocking when the context window budget is exhausted', () => {
    expect(calculateTokenWarningStateForContextWindow(100, 0)).toEqual({
      percentLeft: 0,
      isAboveWarningThreshold: true,
      isAboveErrorThreshold: true,
      isAboveAutoCompactThreshold: true,
      isAtBlockingLimit: true,
    });
  });

  // 【補足】有効ウィンドウ = 13,000 だとしきい値は 13,000 − 13,000 = 0。このとき残り割合が NaN にならないことを確認する。
  it('does not produce NaN when the auto-compact threshold is zero', () => {
    const state = calculateTokenWarningStateForContextWindow(
      0,
      MIN_AUTOCOMPACT_BUFFER_TOKENS,
    );

    expect(state.percentLeft).toBe(0);
  });
});
