/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: auto_memory 機能ゲート（./autoMemory.ts）のテスト。
// 自動メモリ（会話から有用な情報を抽出して保存する機能）は「プロジェクト単位」と「ユーザー単位」の 2 つのスコープを持ち、
// このゲートがそれぞれの有効/無効（project_enabled / user_enabled）を決める。
// 設定サービスとログをモックし、値の解釈・旧フィールドの無視・変更時の通知を確認する。
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getConfigValue: vi.fn(),
  subscribeConfigValue: vi.fn(),
  runLogger: {
    log: vi.fn(),
  },
}));

vi.mock('../index.js', () => ({
  getConfigValue: mocks.getConfigValue,
  subscribeConfigValue: mocks.subscribeConfigValue,
}));

vi.mock('../../utils/runLogger.js', () => ({
  runLogger: mocks.runLogger,
}));

describe('config-service/features/autoMemory', () => {
  let feature: typeof import('./autoMemory.js');

  // 【補足】モジュールを読み直して内部状態（前回のゲート値）をリセットし、vi.unstubAllEnvs() で
  // テスト中に vi.stubEnv() した環境変数も元に戻す。
  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    mocks.getConfigValue.mockReset();
    mocks.subscribeConfigValue.mockReset();
    feature = await import('./autoMemory.js');
  });

  // 【補足】値が無いときは両スコープとも無効（default-off）で、resolveAutoMemoryEnabled() も false であることを確認する。
  it('registers the default-off auto_memory gate', () => {
    feature.registerAutoMemoryFeature();

    expect(mocks.subscribeConfigValue).toHaveBeenCalledWith(
      'auto_memory',
      expect.any(Function),
    );
    expect(feature.getAutoMemoryFeatureGateConfig()).toEqual({
      projectEnabled: false,
      userEnabled: false,
    });
    expect(feature.resolveAutoMemoryEnabled()).toBe(false);
  });

  // 【補足】以前の形式の { enabled: true } は廃止（retired）されたため無視され、有効にならないことを確認する。
  // 古い設定が残っていても意図せず自動メモリが有効化されないようにするための回帰テスト。
  it('ignores the retired value.enabled field', () => {
    mocks.getConfigValue.mockReturnValue({ enabled: true });
    expect(feature.isAutoMemoryFeatureGateEnabled()).toBe(false);
    expect(feature.isAutoMemoryProjectFeatureGateEnabled()).toBe(false);
    expect(feature.isAutoMemoryUserFeatureGateEnabled()).toBe(false);
    expect(feature.resolveAutoMemoryEnabled()).toBe(false);

    mocks.getConfigValue.mockReturnValue(undefined);
    expect(feature.resolveAutoMemoryEnabled()).toBe(false);

    mocks.getConfigValue.mockReturnValue({ enabled: false });
    expect(feature.isAutoMemoryFeatureGateEnabled()).toBe(false);
    expect(feature.resolveAutoMemoryEnabled()).toBe(false);

    mocks.getConfigValue.mockReturnValue({});
    expect(feature.resolveAutoMemoryEnabled()).toBe(false);

    mocks.getConfigValue.mockReturnValue({ text: 'test' });
    expect(feature.resolveAutoMemoryEnabled()).toBe(false);
  });

  // 【補足】project_enabled と user_enabled を独立に解釈すること、snake_case と camelCase どちらのキー名も受け付けること、
  // 無関係なフィールド（extraction_every_n_turns は autoMemoryPolicy 側の設定）は無視されることを確認する。
  it('resolves project and user rollout defaults independently', () => {
    mocks.getConfigValue.mockReturnValue({
      project_enabled: false,
      user_enabled: true,
      extraction_every_n_turns: 9,
    });
    expect(feature.getAutoMemoryFeatureGateConfig()).toEqual({
      projectEnabled: false,
      userEnabled: true,
    });

    mocks.getConfigValue.mockReturnValue({
      projectEnabled: true,
      userEnabled: false,
    });
    expect(feature.getAutoMemoryFeatureGateConfig()).toEqual({
      projectEnabled: true,
      userEnabled: false,
    });
  });

  // 【補足】JSON 文字列の値も解釈でき、どちらかのスコープが有効なら resolveAutoMemoryEnabled() は true になることを確認する。
  it('accepts a JSON-encoded gate value', () => {
    mocks.getConfigValue.mockReturnValue(
      '{"project_enabled":true,"user_enabled":false}',
    );
    expect(feature.resolveAutoMemoryEnabled()).toBe(true);
    expect(feature.isAutoMemoryProjectFeatureGateEnabled()).toBe(true);
    expect(feature.isAutoMemoryUserFeatureGateEnabled()).toBe(false);
  });

  // 【補足】購読コールバックに値を流し込み、ランタイム側のハンドラ（setAutoMemoryFeatureGateChangeHandler で登録）が
  // 「状態が実際に変わったときだけ」呼ばれることを確認する。同じ値の 2 回目は通知されないので、呼び出しは計 3 回になる。
  it('notifies the runtime only when either scope state changes', () => {
    feature.registerAutoMemoryFeature();
    const valueListener = mocks.subscribeConfigValue.mock.calls[0]?.[1] as (
      value: unknown,
    ) => void;
    const listener = vi.fn();
    feature.setAutoMemoryFeatureGateChangeHandler(listener);

    valueListener({ project_enabled: true });
    valueListener({ project_enabled: true });
    valueListener({ user_enabled: true });
    valueListener({});

    expect(listener).toHaveBeenNthCalledWith(1, {
      projectEnabled: true,
      userEnabled: false,
    });
    expect(listener).toHaveBeenNthCalledWith(2, {
      projectEnabled: false,
      userEnabled: true,
    });
    expect(listener).toHaveBeenNthCalledWith(3, {
      projectEnabled: false,
      userEnabled: false,
    });
    expect(listener).toHaveBeenCalledTimes(3);
  });
});
