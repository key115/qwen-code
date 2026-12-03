/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: live-config.ts（live 評価の環境変数設定の読み取り）の単体テスト。
// 設定ミスが「黙って何も計測しない」結果にならず、明確な例外になることを確認する。
import { describe, expect, it } from 'vitest';
import { liveModels, selectCases } from './live-config.js';

const CASES = ['bill', 'checklist', 'form', 'comparator'];
const GATING = {
  QWEN_GENERATED_UI_LIVE_BASE_URL: 'https://example.invalid/v1',
  QWEN_GENERATED_UI_LIVE_API_KEY: 'key',
  QWEN_GENERATED_UI_LIVE_MODEL: 'qwen-model',
};

// 【補足】各テストの検証内容:
//   - 指定なしなら全ケース、指定ありなら前後の空白を除いた部分集合を元の並び順で返す
//   - 存在しないケース名（タイプミス）は例外にする
//   - 判定対象モデルは 3 変数すべて必須（未設定・一部空は例外）
//   - 比較用モデルは 3 変数揃えば追加され、一部だけなら不足分の変数名を示して例外にする
describe('live evaluation settings', () => {
  it('selects every case by default and a named subset in order', () => {
    expect(selectCases(CASES)).toEqual(CASES);
    expect(selectCases(CASES, ' form, bill ')).toEqual(['bill', 'form']);
  });

  it('rejects an unknown case name instead of running nothing', () => {
    expect(() => selectCases(CASES, 'billl')).toThrow(
      'unknown QWEN_GENERATED_UI_LIVE_CASES: billl',
    );
  });

  it('requires a complete gating model', () => {
    expect(() => liveModels({})).toThrow('QWEN_GENERATED_UI_LIVE=1 needs');
    expect(() =>
      liveModels({ ...GATING, QWEN_GENERATED_UI_LIVE_MODEL: '' }),
    ).toThrow('set QWEN_GENERATED_UI_LIVE_MODEL');
    expect(liveModels(GATING)).toEqual([
      {
        label: 'gating:qwen-model',
        baseUrl: 'https://example.invalid/v1',
        apiKey: 'key',
        model: 'qwen-model',
      },
    ]);
  });

  it('adds a complete comparison model and rejects a partial one', () => {
    expect(
      liveModels({
        ...GATING,
        QWEN_GENERATED_UI_COMPARE_BASE_URL: 'https://other.invalid/v1',
        QWEN_GENERATED_UI_COMPARE_API_KEY: 'other',
        QWEN_GENERATED_UI_COMPARE_MODEL: 'other-model',
      }).map((model) => model.label),
    ).toEqual(['gating:qwen-model', 'comparison:other-model']);
    expect(() =>
      liveModels({ ...GATING, QWEN_GENERATED_UI_COMPARE_MODEL: 'other' }),
    ).toThrow(
      'set QWEN_GENERATED_UI_COMPARE_BASE_URL, QWEN_GENERATED_UI_COMPARE_API_KEY',
    );
  });
});
