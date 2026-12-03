/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./autoCompactModelThresholdCaps.ts の単体テスト。
// このモジュールは QCS（リモート設定サービス）から「モデルごとの自動圧縮閾値の上限」
// （例: { enabled: true, model_threshold_caps: { qfmodel: 600000 } }）を読み取り、
// getAutoCompactModelThresholdCap(modelKey) で上限値（無ければ undefined）を返す。
// 呼び出し元は ../auto-compact.ts の runAutoCompactStage()。
// 設定はリモートから来る信頼できない値なので、不正な形式・値をすべて安全に無視
// （＝上限なしにフォールバック）できるかを重点的に検証する。
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AUTO_COMPACT_MODEL_THRESHOLD_CAPS_GATE,
  getAutoCompactModelThresholdCap,
  registerAutoCompactModelThresholdCapsFeature,
} from './autoCompactModelThresholdCaps.js';

// 【補足】設定サービスとロガーをモック化する。vi.hoisted() により vi.mock のファクトリからも参照できる。
const mocks = vi.hoisted(() => ({
  getConfigValue: vi.fn(),
  log: vi.fn(),
  subscribeConfigValue: vi.fn(),
}));

vi.mock('../../config-service/index.js', () => ({
  getConfigValue: mocks.getConfigValue,
  subscribeConfigValue: mocks.subscribeConfigValue,
}));
vi.mock('../../utils/runLogger.js', () => ({
  runLogger: { log: mocks.log },
}));
const payload = {
  enabled: true,
  model_threshold_caps: { qmodel_38max: 600000, qfmodel: 600000 },
};

// 【補足】subscribeConfigValue() に登録された変更リスナーを捕まえておき、テストから
// 「設定が更新された」イベントを手動で発火できるようにするための変数。
let valueListener: ((value: unknown) => void) | undefined;

describe('auto compact model threshold caps', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    valueListener = undefined;
    mocks.subscribeConfigValue.mockImplementation(
      (_key: string, listener: (value: unknown) => void) => {
        valueListener = listener;
        return () => {};
      },
    );
  });

  // 【補足】機能登録時に、設定キー（ゲート）の変更購読を開始すること。
  it('subscribes to the opt-in key', () => {
    registerAutoCompactModelThresholdCapsFeature();

    expect(mocks.subscribeConfigValue).toHaveBeenCalledWith(
      AUTO_COMPACT_MODEL_THRESHOLD_CAPS_GATE,
      expect.any(Function),
    );
  });
  // 【補足】値が undefined の更新通知は無視し、ログも出さないこと。
  it('ignores undefined source updates', () => {
    registerAutoCompactModelThresholdCapsFeature();
    valueListener?.(undefined);

    expect(mocks.log).not.toHaveBeenCalled();
  });

  // 【補足】設定値がオブジェクトでも JSON 文字列でも読めること。モデルキーは完全一致のみ
  // （'qfmodel-custom' のような前方一致は不可）。'toString' のような Object.prototype の
  // プロパティ名を渡しても、継承されたメソッドを上限値と誤認しないことも確認する。
  it.each([payload, JSON.stringify(payload)])(
    'reads exact model keys from the cached config: %j',
    (value) => {
      mocks.getConfigValue.mockReturnValue(value);
      expect(getAutoCompactModelThresholdCap('qmodel_38max')).toBe(600000);
      expect(getAutoCompactModelThresholdCap('qfmodel')).toBe(600000);
      expect(getAutoCompactModelThresholdCap('cmodel')).toBeUndefined();
      expect(getAutoCompactModelThresholdCap('qfmodel-custom')).toBeUndefined();
      expect(getAutoCompactModelThresholdCap('toString')).toBeUndefined();
    },
  );
  // 【補足】設定が無い・壊れた JSON・配列・真偽値・無関係なオブジェクト・無効化（enabled: false）・
  // enabled が文字列 'true'・caps が配列、のいずれでも上限なし（undefined）にフォールバックすること。
  it.each([
    undefined,
    null,
    '',
    '{broken',
    [],
    true,
    { text: 'test' },
    { ...payload, enabled: false },
    { ...payload, enabled: 'true' },
    { enabled: true, model_threshold_caps: [] },
  ])('falls back with an absent or invalid config: %j', (value) => {
    mocks.getConfigValue.mockReturnValue(value);
    expect(getAutoCompactModelThresholdCap('qmodel_38max')).toBeUndefined();
  });
  // 【補足】あるモデルの上限値が不正（0 以下、小数、NaN、無限大、安全な整数範囲外、文字列、真偽値、null）
  // でも、そのモデルだけを無視し、他のモデルの正しい上限は使い続けること。
  it.each([
    0,
    -1,
    1.5,
    NaN,
    Infinity,
    Number.MAX_SAFE_INTEGER + 1,
    '600000',
    true,
    null,
  ])('ignores invalid caps without discarding other models: %j', (cap) => {
    mocks.getConfigValue.mockReturnValue({
      enabled: true,
      model_threshold_caps: { qmodel_38max: cap, qfmodel: 600000 },
    });
    expect(getAutoCompactModelThresholdCap('qmodel_38max')).toBeUndefined();
    expect(getAutoCompactModelThresholdCap('qfmodel')).toBe(600000);
  });
  // 【補足】設定の変更（600000 → 500000）や削除が即座に反映され、古い上限値が残らないこと
  // （呼び出しのたびに最新の設定値を読む）。
  it('observes updates and deletion without retaining a stale cap', () => {
    mocks.getConfigValue.mockReturnValue(payload);
    expect(getAutoCompactModelThresholdCap('qfmodel')).toBe(600000);
    mocks.getConfigValue.mockReturnValue({
      enabled: true,
      model_threshold_caps: { qfmodel: 500000 },
    });
    expect(getAutoCompactModelThresholdCap('qfmodel')).toBe(500000);
    mocks.getConfigValue.mockReturnValue(undefined);
    expect(getAutoCompactModelThresholdCap('qfmodel')).toBeUndefined();
  });
});
