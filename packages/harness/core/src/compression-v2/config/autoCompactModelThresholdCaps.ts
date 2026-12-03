/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  getConfigValue,
  subscribeConfigValue,
} from '../../config-service/index.js';
import { runLogger } from '../../utils/runLogger.js';

// 【補足】このファイルの役割: リモート設定サービス（config-service）から配信される
// 「モデルごとの自動圧縮しきい値の上限（トークン数）」を読み取る。
// 値の形の例: { "enabled": true, "model_threshold_caps": { "<モデルキー>": 120000 } }（JSON 文字列でも可）。
// 呼び出し元: auto-compact.ts（モデルキーに対する上限を取得してしきい値を下げる）、
// config-service/features/index.ts（registerAutoCompactModelThresholdCapsFeature で購読登録）。
// 【補足】config-service 上の設定キー（フィーチャーゲート名）。
export const AUTO_COMPACT_MODEL_THRESHOLD_CAPS_GATE =
  'auto_compact_model_threshold_caps';

// 【補足】未知の値（unknown）を安全に検証して { モデルキー: 正の安全整数 } だけを返す。
// 文字列なら JSON として解釈し、失敗・enabled !== true・形式不正のいずれでも空オブジェクト（＝上限なし）を返す。
// 不正な設定で自動圧縮が壊れないよう、例外は投げずに「無効」扱いにする設計。
function parseCaps(value: unknown): Readonly<Record<string, number>> {
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return {};
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const record = value as Record<string, unknown>;
  if (record['enabled'] !== true) return {};
  const caps = record['model_threshold_caps'];
  if (!caps || typeof caps !== 'object' || Array.isArray(caps)) return {};
  return Object.fromEntries(
    Object.entries(caps).filter(
      ([key, cap]) =>
        key.length > 0 &&
        typeof cap === 'number' &&
        Number.isSafeInteger(cap) &&
        cap > 0,
    ),
  );
}

// 【補足】指定モデルの上限を返す。Object.hasOwn でプロトタイプ由来のキー（"toString" 等）を誤って拾わないようにしている。
// 上限が無ければ undefined（呼び出し側は通常のしきい値を使う）。
export function getAutoCompactModelThresholdCap(
  model: string,
): number | undefined {
  const caps = parseCaps(
    getConfigValue(AUTO_COMPACT_MODEL_THRESHOLD_CAPS_GATE),
  );
  return Object.hasOwn(caps, model) ? caps[model] : undefined;
}

// 【補足】設定値の変更を購読し、受信内容をログに出すだけ（値自体は都度 getConfigValue で読むのでキャッシュはしない）。
// undefined（未配信）のときはログを出さない。
export function registerAutoCompactModelThresholdCapsFeature(): void {
  subscribeConfigValue(AUTO_COMPACT_MODEL_THRESHOLD_CAPS_GATE, (value) => {
    if (value === undefined) {
      return;
    }

    runLogger.log('[config-service] auto_compact_model_threshold_caps received', {
      modelThresholdCaps: parseCaps(value),
    });
  });
}
