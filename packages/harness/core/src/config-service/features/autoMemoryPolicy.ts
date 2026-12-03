/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { runLogger } from '../../utils/runLogger.js';
import { getConfigValue, subscribeConfigValue } from '../index.js';
import { parseFiniteInteger } from './gateParseUtils.js';

// 【補足】このファイルの役割: 機能ゲート 'auto_memory_policy' を解釈し、ターン完了時（Turn Complete）の
// 自動メモリ生成を行うか、何ターンごとに抽出するかを決める。
// 利用元: packages/harness/core/src/services/autoMemoryExtractionService.ts
// （isAutoMemoryTurnCompleteGenerationEnabled() と getAutoMemoryExtractionEveryNTurns() を参照）。

export const AUTO_MEMORY_POLICY_FEATURE_GATE = 'auto_memory_policy';
export const DEFAULT_AUTO_MEMORY_EXTRACTION_EVERY_N_TURNS = 1;

export interface AutoMemoryPolicyConfig {
  /** Whether native Turn Complete automatic memory generation is enabled. （ネイティブのターン完了時自動メモリ生成を有効にするか） */
  enabled: boolean;
  // 【補足】何ターン分の対象ターンが溜まったら抽出を走らせるか（1 なら毎ターン）。
  extractionEveryNTurns: number;
}

const DEFAULT_CONFIG: AutoMemoryPolicyConfig = {
  enabled: false,
  extractionEveryNTurns: DEFAULT_AUTO_MEMORY_EXTRACTION_EVERY_N_TURNS,
};

let currentConfig: AutoMemoryPolicyConfig = DEFAULT_CONFIG;

// 【補足】厳格な検証: enabled が true で、間隔が正の整数（小数は不可。Number(raw) と切り捨て後が一致すること）
// のときだけ採用する。どれか 1 つでも満たさなければ設定全体を既定値（無効）に戻す（部分的な採用はしない）。
// 例: { enabled: true, extraction_every_n_turns: 2.5 } → 既定値。'3'（文字列）は 3 として採用。
function parseAutoMemoryPolicy(value: unknown): AutoMemoryPolicyConfig {
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return DEFAULT_CONFIG;
    }
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return DEFAULT_CONFIG;
  }

  const record = value as Record<string, unknown>;
  const rawInterval =
    record['extraction_every_n_turns'] ??
    record['extractionEveryNTurns'];
  const parsedInterval = parseFiniteInteger(
    rawInterval,
  );
  if (
    record['enabled'] !== true ||
    parsedInterval === undefined ||
    parsedInterval <= 0 ||
    Number(rawInterval) !== parsedInterval
  ) {
    return DEFAULT_CONFIG;
  }
  return { enabled: true, extractionEveryNTurns: parsedInterval };
}

function refreshRemoteConfig(): void {
  currentConfig = parseAutoMemoryPolicy(
    getConfigValue(AUTO_MEMORY_POLICY_FEATURE_GATE)
  );
}

export function getAutoMemoryPolicyConfig(): Readonly<AutoMemoryPolicyConfig> {
  refreshRemoteConfig();
  return currentConfig;
}

export function isAutoMemoryTurnCompleteGenerationEnabled(): boolean {
  return getAutoMemoryPolicyConfig().enabled;
}

/** Number of eligible completed turns accumulated before extraction runs. （抽出を実行するまでに蓄積する、対象となる完了ターン数） */
export function getAutoMemoryExtractionEveryNTurns(): number {
  return getAutoMemoryPolicyConfig().extractionEveryNTurns;
}

// 【補足】更新を購読して currentConfig を差し替える。ただし getAutoMemoryPolicyConfig() は毎回読み直すので、
// 購読側の更新は主にログ出力のため。undefined（削除）は無視する。
export function registerAutoMemoryPolicyFeature(): void {
  subscribeConfigValue(AUTO_MEMORY_POLICY_FEATURE_GATE, (value) => {
    if (value === undefined) {
      return;
    }
      currentConfig = parseAutoMemoryPolicy(value);
      runLogger.log(
        '[config-service] auto_memory_policy feature gate value received',
        {
          enabled: currentConfig.enabled,
          extractionEveryNTurns: currentConfig.extractionEveryNTurns,
        },
      );
  });
}

/** @internal test-only （テスト専用） */
export function _resetAutoMemoryPolicyFeatureForTesting(): void {
  currentConfig = DEFAULT_CONFIG;
}
