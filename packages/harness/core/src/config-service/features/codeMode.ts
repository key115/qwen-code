/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { BRAND_FIXED_ENV_PREFIX } from '../../config/brand.js';

import { runLogger } from '../../utils/runLogger.js';
import type { CodeModeSetting } from '../../codemode/settings.js';
import { getConfigValue, subscribeConfigValue } from '../index.js';
import {
  parseBoolean,
  parseEnabledGateValue,
  parseObjectGateValue,
} from './gateParseUtils.js';

// 【補足】このファイルの役割: Code Mode（packages/harness/core/src/codemode/ 配下の機能）の展開を制御する機能ゲート
// 'code_mode' を解釈する。環境変数 `<BRAND_FIXED_ENV_PREFIX>ENABLE_CODE_MODE`（既定ブランドでは QWEN_ENABLE_CODE_MODE）が
// 明示されていればリモート値より優先する。
// 利用元: packages/harness/core/src/config/config.ts（getCodeModeFeatureConfig()）。

export const CODE_MODE_FEATURE_GATE = 'code_mode';
export const CODE_MODE_FEATURE_ENV = `${BRAND_FIXED_ENV_PREFIX}ENABLE_CODE_MODE`;

// 【補足】enabled: 機能自体を使えるか。defaultMode: ユーザー設定が無いときの既定モード（'off' | 'on' | 'only'）。
export interface CodeModeFeatureConfig {
  readonly enabled: boolean;
  readonly defaultMode: CodeModeSetting;
}

// 【補足】既定モードの決定:
// 1. リモートの defaultMode が 'off'/'on'/'only' ならそれを採用
// 2. リモートに defaultMode が無く（undefined）、環境変数で有効化されていれば 'on'
// 3. それ以外（不正値・環境変数なし等）は 'off'
function resolveDefaultMode(
  remote: unknown,
  environmentEnabled: boolean | undefined,
): CodeModeSetting {
  if (remote === 'off' || remote === 'on' || remote === 'only') return remote;
  // Only an omitted remote default inherits 'on' from the environment; an invalid one stays off.
  // リモートの既定モードが省略されている場合だけ環境変数から 'on' を引き継ぐ。不正な値なら off のまま。
  if (remote === undefined && environmentEnabled) return 'on';
  return 'off';
}

// 【補足】enabled の決定: 環境変数が true/false として解釈できればそれを最優先（`??` は左辺が undefined のときだけ右辺）。
// 無ければリモート値（オブジェクトならそれ、オブジェクトでなければ生の値）を parseEnabledGateValue で判定し、
// === true のときだけ有効（undefined＝不正値は無効扱い）。`record?.['defaultMode']` はオプショナルチェーン。
function parseCodeModeFeatureConfig(value: unknown): CodeModeFeatureConfig {
  const record = parseObjectGateValue(value);
  // An explicit environment false also overrides an enabled remote rollout.
  // 環境変数で明示的に false を指定した場合も、リモートで有効化された展開より優先される。
  const environmentEnabled = parseBoolean(process.env[CODE_MODE_FEATURE_ENV]);
  return {
    enabled:
      environmentEnabled ?? parseEnabledGateValue(record ?? value) === true,
    defaultMode: resolveDefaultMode(
      record?.['defaultMode'],
      environmentEnabled,
    ),
  };
}

/**
 * Missing or malformed remote values disable rollout unless the environment
 * overrides; never reuse another identity's value.
 *
 * 日本語
 * リモート値が欠落・不正なら、環境変数で上書きされない限り展開は無効。
 * 別のアイデンティティ（別ユーザー等）の値を再利用しないこと。
 * 【補足】そのためキャッシュ変数を持たず、毎回 getConfigValue() から解決している。
 */
export function getCodeModeFeatureConfig(): CodeModeFeatureConfig {
  return parseCodeModeFeatureConfig(getConfigValue(CODE_MODE_FEATURE_GATE));
}

// 【補足】購読は解釈結果をログに出すだけ（状態は保持しない）。
export function registerCodeModeFeature(): void {
  subscribeConfigValue(CODE_MODE_FEATURE_GATE, (value) => {
    runLogger.log(
      '[config-service] code_mode feature gate value received',
      parseCodeModeFeatureConfig(value),
    );
  });
}
