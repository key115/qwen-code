/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: auto_dream 機能ゲート（./autoDream.ts）のテスト。
// Dream は蓄積した自動メモリをバックグラウンドで整理・統合する処理で、このゲートが有効なときだけ動く。
// 設定サービス（../index.js）とログ出力（runLogger）をモックし、値の解釈ルールと変更通知時のログ出力を確認する。
// 実運用では EnvConfigService が既定で {"enabled":true} を返すが、このファイルでは getConfigValue を直接モックしているので
// 「値が無ければ無効（default-off）」というパーサー自体の既定動作を見ている。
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

describe('config-service/features/autoDream', () => {
  let feature: typeof import('./autoDream.js');

  // 【補足】vi.resetModules() でモジュールキャッシュを捨て、動的 import で autoDream.js を読み直す。
  // モジュール内部に保持される状態（最後に受け取ったゲート値など）がテスト間で持ち越されないようにするため。
  // `typeof import('./autoDream.js')` はモジュールの型だけを取り出す TypeScript の書き方。
  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    mocks.getConfigValue.mockReset();
    mocks.subscribeConfigValue.mockReset();
    feature = await import('./autoDream.js');
  });

  // 【補足】登録時に 'auto_dream' キーを購読し、値が無い間は無効であることを確認する。
  it('registers the default-off auto_dream gate', () => {
    feature.registerAutoDreamFeature();

    expect(mocks.subscribeConfigValue).toHaveBeenCalledWith(
      'auto_dream',
      expect.any(Function),
    );
    expect(feature.isAutoDreamFeatureGateEnabled()).toBe(false);
  });

  // 【補足】{ enabled: true } だけが有効。enabled:false、空オブジェクト、無関係なフィールド、
  // 素の true（オブジェクトでない boolean）や undefined は無効と判定されることを確認する。
  it('enables only when value.enabled is true', () => {
    mocks.getConfigValue.mockReturnValue({ enabled: true });
    expect(feature.isAutoDreamFeatureGateEnabled()).toBe(true);

    for (const value of [
      { enabled: false },
      {},
      { text: 'test' },
      true,
      undefined,
    ]) {
      mocks.getConfigValue.mockReturnValue(value);
      expect(feature.isAutoDreamFeatureGateEnabled()).toBe(false);
    }
  });

  // 【補足】設定サービスから JSON 文字列のまま届いた値もパースして解釈できることを確認する。
  it('accepts a JSON-encoded gate value', () => {
    mocks.getConfigValue.mockReturnValue('{"enabled":true}');
    expect(feature.isAutoDreamFeatureGateEnabled()).toBe(true);
  });

  // 【補足】購読コールバックを取り出して手動で呼び、リモート（設定サービス）からの変更を擬似再現する。
  // 受け取るたびに「実際に適用された状態」（enabled: true/false）がログに出ることを確認する。
  it('applies remote changes and logs the effective state', () => {
    feature.registerAutoDreamFeature();
    const valueListener = mocks.subscribeConfigValue.mock.calls[0]?.[1] as (
      value: unknown,
    ) => void;

    valueListener({ enabled: true });
    expect(mocks.runLogger.log).toHaveBeenLastCalledWith(
      '[config-service] auto_dream feature gate value received',
      { enabled: true },
    );

    valueListener({ text: 'test' });
    expect(mocks.runLogger.log).toHaveBeenLastCalledWith(
      '[config-service] auto_dream feature gate value received',
      { enabled: false },
    );
  });
});
