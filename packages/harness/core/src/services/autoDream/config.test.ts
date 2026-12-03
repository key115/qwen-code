/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: AutoDream の有効/無効と実行間隔の設定を決める resolveDreamConfig（./config.ts）のテスト。
// 有効判定には複数の入力があり、優先順位が重要:
//   - SDK からのメモリリクエスト実行中 → 常に無効（最優先）
//   - 対話モード（TUI）: ユーザー設定 enabled が明示されていればそれ、無ければ
//     QCS（リモートの機能フラグ、feature gate）の値
//   - 非対話モード（headless）: 環境変数 ENV_MEMORY_HEADLESS（メモリ機能全体のマスタースイッチ）が
//     有効なら既定で有効、ENV_DREAM で個別に無効化できる。マスタースイッチが無ければ無効
// スケジュール値（minHours: 前回から何時間経過したら実行 / minSessions: 何セッション溜まったら実行 /
// scanThrottleMinutes: 走査の最小間隔）は不正値なら既定値に戻す。
// 機能フラグ判定（isAutoDreamFeatureGateEnabled）はモック化し、テストごとに true/false を切り替える。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config, DreamSettings } from '../../config/config.js';
import {
  ENV_DREAM,
  ENV_MEMORY_HEADLESS,
} from '../../config/brand.js';
import { resolveDreamConfig } from './config.js';

const mocks = vi.hoisted(() => ({
  isAutoDreamFeatureGateEnabled: vi.fn(),
}));

vi.mock('../../config-service/features/autoDream.js', () => ({
  isAutoDreamFeatureGateEnabled: mocks.isAutoDreamFeatureGateEnabled,
}));

// 【補足】resolveDreamConfig が参照する 3 メソッドだけを持つ偽 Config を作る。既定は対話モード・SDK リクエストなし。
function configWithDreamSettings(
  settings: DreamSettings,
  options: {
    interactive?: boolean;
    sdkMemoryRequestActive?: boolean;
  } = {},
): Config {
  return {
    getDreamSettings: () => settings,
    isInteractive: () => options.interactive ?? true,
    isSdkMemoryRequestActive: () =>
      options.sdkMemoryRequestActive ?? false,
  } as unknown as Config;
}

describe('resolveDreamConfig', () => {
  beforeEach(() => {
    mocks.isAutoDreamFeatureGateEnabled.mockReset();
    mocks.isAutoDreamFeatureGateEnabled.mockReturnValue(false);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  // 【補足】何も設定せず機能フラグも off なら無効。スケジュールの既定値（24 時間 / 5 セッション / 10 分）を確認する。
  it('defaults to disabled while preserving scheduling defaults', () => {
    expect(resolveDreamConfig(configWithDreamSettings({}))).toEqual({
      enabled: false,
      minHours: 24,
      minSessions: 5,
      scanThrottleMinutes: 10,
    });
  });

  // 【補足】TUI でユーザーが enabled を明示していなければ機能フラグ（on）に従う。
  // 小数のスケジュール値（0.01 時間など）も正の値なら有効値としてそのまま使われる。
  it('uses the QCS gate when TUI has no explicit setting', () => {
    mocks.isAutoDreamFeatureGateEnabled.mockReturnValue(true);
    expect(
      resolveDreamConfig(
        configWithDreamSettings({
          minHours: 0.01,
          minSessions: 1,
          scanThrottleMinutes: 0.1,
        }),
      ),
    ).toEqual({
      enabled: true,
      minHours: 0.01,
      minSessions: 1,
      scanThrottleMinutes: 0.1,
    });
  });

  // 【補足】ユーザーの明示設定は機能フラグより優先される（フラグ off でも true なら有効、フラグ on でも false なら無効）。
  it('lets an explicit TUI setting override the QCS gate', () => {
    expect(
      resolveDreamConfig(configWithDreamSettings({ enabled: true })).enabled,
    ).toBe(true);

    mocks.isAutoDreamFeatureGateEnabled.mockReturnValue(true);
    expect(
      resolveDreamConfig(configWithDreamSettings({ enabled: false })).enabled,
    ).toBe(false);
  });

  // 【補足】非対話モードでメモリのマスタースイッチが on なら、設定の enabled: false があっても有効になる
  // （headless では TUI 用の設定ではなく環境変数で制御する）。
  it('enables Dream by default when ordinary headless master is enabled', () => {
    vi.stubEnv(ENV_MEMORY_HEADLESS, '1');

    expect(
      resolveDreamConfig(
        configWithDreamSettings(
          { enabled: false },
          { interactive: false },
        ),
      ).enabled,
    ).toBe(true);
  });

  // 【補足】マスタースイッチ on でも ENV_DREAM=0 なら AutoDream だけ個別に無効化できる。
  it('lets ordinary headless disable Dream independently', () => {
    vi.stubEnv(ENV_MEMORY_HEADLESS, '1');
    vi.stubEnv(ENV_DREAM, '0');

    expect(
      resolveDreamConfig(
        configWithDreamSettings({}, { interactive: false }),
      ).enabled,
    ).toBe(false);
  });

  // 【補足】ENV_DREAM=1 だけではダメで、マスタースイッチが無ければ無効のまま。
  it('keeps ordinary headless Dream off without its master switch', () => {
    vi.stubEnv(ENV_DREAM, '1');

    expect(
      resolveDreamConfig(
        configWithDreamSettings({}, { interactive: false }),
      ).enabled,
    ).toBe(false);
  });

  // 【補足】すべてのスイッチが on でも、SDK のメモリリクエスト実行中は必ず無効（SDK 側の制御と衝突させない）。
  it('always disables Dream for SDK Memory requests', () => {
    vi.stubEnv(ENV_MEMORY_HEADLESS, '1');
    vi.stubEnv(ENV_DREAM, '1');
    mocks.isAutoDreamFeatureGateEnabled.mockReturnValue(true);

    expect(
      resolveDreamConfig(
        configWithDreamSettings(
          { enabled: true },
          { interactive: false, sdkMemoryRequestActive: true },
        ),
      ).enabled,
    ).toBe(false);
  });

  // 【補足】0・負数・NaN のスケジュール値は既定値に置き換える（0 時間間隔で毎ターン実行される等の暴走を防ぐ）。
  it('falls back to defaults for invalid scheduling settings', () => {
    expect(
      resolveDreamConfig(
        configWithDreamSettings({
          enabled: false,
          minHours: 0,
          minSessions: -1,
          scanThrottleMinutes: Number.NaN,
        }),
      ),
    ).toEqual({
      enabled: false,
      minHours: 24,
      minSessions: 5,
      scanThrottleMinutes: 10,
    });
  });
});
