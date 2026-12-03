/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Dream (memory consolidation) configuration.
 *
 * Dream enablement depends on the caller mode:
 * - TUI: explicit local setting, otherwise the QCS rollout gate.
 * - Ordinary headless: the headless master switch plus the Dream env override.
 * - SDK Memory: always disabled.
 *
 * 日本語
 * Dream（記憶の整理・統合 = memory consolidation）の設定。
 *
 * Dream を有効にするかどうかは呼び出し元のモードで決まる:
 * - TUI（対話画面）: ローカル設定で明示されていればそれに従い、なければ QCS の段階的ロールアウト用ゲート（feature gate）に従う。
 * - 通常のヘッドレス（非対話）実行: ヘッドレス用のマスタースイッチ環境変数と、Dream 用の環境変数による上書きで決まる。
 * - SDK Memory リクエスト: 常に無効。
 */

// 【補足】このファイルの役割: Dream（過去セッションの記録を読み返して長期記憶ファイルを
// 整理し直すバックグラウンド処理）の「有効/無効」と「いつ走らせるかの閾値」を決める。
// 主な呼び出し元:
// - ./autoDreamService.ts の tryRunDream()（実行するかの判定）
// - packages/harness/cli/src/utils/runtimeSettingsUtils.ts（設定画面などでの有効状態表示）
// 設定値は Config.getDreamSettings() が返すマージ済みの `dream` 設定ブロックから読む。

import { isAutoDreamFeatureGateEnabled } from '../../config-service/features/autoDream.js';
import type { Config } from '../../config/config.js';
import {
  getAutoMemoryHeadlessDreamEnvOverride,
  isAutoMemoryHeadlessEnvEnabled,
} from '../../config/brand.js';

export interface DreamConfig {
  /** Separate opt-in for background consolidation. （バックグラウンド整理を使うかの個別オプトイン） */
  enabled: boolean;
  /** Hours between consolidation runs. （整理処理の最小実行間隔（時間）） */
  minHours: number;
  /** Minimum sessions accumulated since last consolidation. （前回の整理以降に溜まっている必要がある最小セッション数） */
  minSessions: number;
  /** Minutes between consecutive transcript directory scans. （セッション記録ディレクトリを走査する間隔の下限（分）） */
  scanThrottleMinutes: number;
}

// 【補足】設定が無い／不正値（0 以下や数値以外）のときに使う既定値。
// 既定では「24 時間以上経過」かつ「5 セッション以上溜まった」ときだけ Dream が走る。

const DEFAULTS: DreamConfig = {
  enabled: false,
  minHours: 24,
  minSessions: 5,
  scanThrottleMinutes: 10,
};

/**
 * Resolves Dream enablement and scheduling thresholds from the merged
 * `dream` settings block, falling back to built-in defaults.
 *
 * 日本語
 * マージ済みの `dream` 設定ブロックから、Dream の有効/無効とスケジュール閾値を決定する。
 * 設定が無い項目は組み込みの既定値（DEFAULTS）を使う。
 *
 * 【補足】判定の優先順位:
 * 1. SDK Memory リクエスト実行中 → 必ず無効
 * 2. 非対話（ヘッドレス）→ ヘッドレス用マスタースイッチが ON、かつ Dream 用の上書き環境変数が
 *    明示的に false でない（未設定なら `?? true` で有効扱い）
 * 3. 対話（TUI）→ settings.enabled が boolean ならそれ、なければ feature gate の値
 * `config.getDreamSettings?.()` の `?.` はメソッド自体が無い（テスト用の簡易 Config など）場合に
 * undefined を返すオプショナル呼び出しで、`?? {}` で空オブジェクトにフォールバックしている。
 */
export function resolveDreamConfig(config: Config): DreamConfig {
  const settings = config.getDreamSettings?.() ?? {};
  let enabled: boolean;

  if (config.isSdkMemoryRequestActive()) {
    enabled = false;
  } else if (!config.isInteractive()) {
    enabled =
      isAutoMemoryHeadlessEnvEnabled() &&
      (getAutoMemoryHeadlessDreamEnvOverride() ?? true);
  } else {
    enabled =
      typeof settings.enabled === 'boolean'
        ? settings.enabled
        : isAutoDreamFeatureGateEnabled();
  }

  return {
    enabled,
    minHours:
      typeof settings.minHours === 'number' && settings.minHours > 0
        ? settings.minHours
        : DEFAULTS.minHours,
    minSessions:
      typeof settings.minSessions === 'number' && settings.minSessions > 0
        ? settings.minSessions
        : DEFAULTS.minSessions,
    scanThrottleMinutes:
      typeof settings.scanThrottleMinutes === 'number' &&
      settings.scanThrottleMinutes > 0
        ? settings.scanThrottleMinutes
        : DEFAULTS.scanThrottleMinutes,
  };
}
