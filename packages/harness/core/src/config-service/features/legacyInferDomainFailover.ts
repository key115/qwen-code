/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { runLogger } from '../../utils/runLogger.js';
import { getConfigValue, subscribeConfigValue } from '../index.js';
import { parseEnabledGateValue } from './gateParseUtils.js';

// 【補足】このファイルの役割: 旧来の推論ドメイン（infer domain＝モデル推論 API のエンドポイント）のフェイルオーバー
// （障害時に別ドメインへ切り替える仕組み）を有効にするかの機能ゲート。
// 【推測】現時点で本番コードからの参照は見当たらず、env-config-service.integration.test.ts でのみ使われている。

export const LEGACY_INFER_DOMAIN_FAILOVER_FEATURE_GATE =
  'legacy_infer_domain_failover';

// 【補足】最後に有効だった値（last known-good）。不正な値が来ても直前の値を維持するために保持する。
let currentEnabled = false;

// 【補足】最新値を読み、解釈できた場合だけ currentEnabled を更新して返す。
// 値が無い・不正な場合は前回値（初期値 false）を返す。
function resolveEnabled(): boolean {
  const freshValue = getConfigValue(LEGACY_INFER_DOMAIN_FAILOVER_FEATURE_GATE);
  if (freshValue !== undefined) {
    const parsed = parseEnabledGateValue(freshValue);
    if (parsed !== undefined) currentEnabled = parsed;
  }
  return currentEnabled;
}

export function isLegacyInferDomainFailoverEnabledByFeatureGate(): boolean {
  return resolveEnabled();
}

// 【補足】更新を購読する。undefined は無視、解釈不能な値は警告して無視（前回値を維持）、有効な値なら反映する。
export function registerLegacyInferDomainFailoverFeature(): void {
  subscribeConfigValue(LEGACY_INFER_DOMAIN_FAILOVER_FEATURE_GATE, (value) => {
    if (value === undefined) {
      return;
    }
      const parsed = parseEnabledGateValue(value);
      if (parsed === undefined) {
        runLogger.warn(
          '[config-service] Ignoring invalid legacy_infer_domain_failover feature gate value',
          { value },
        );
        return;
      }
      currentEnabled = parsed;
      runLogger.log(
        '[config-service] legacy_infer_domain_failover feature gate value received',
        { enabled: parsed },
      );
  });
}

/** @internal test-only （テスト専用） */
export function _resetLegacyInferDomainFailoverFeatureGateForTesting(): void {
  currentEnabled = false;
}
