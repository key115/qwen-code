/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { ENV_FEATURE_PREFIX } from '../../config/brand.js';
import { runLogger } from '../../utils/runLogger.js';
import { getConfigValue, subscribeConfigValue } from '../index.js';
import {
  parseBoolean,
  parseEnabledGateValue,
} from './gateParseUtils.js';

// 【補足】このファイルの役割: コードベースのバックフロー（codebase backflow）機能の機能ゲート 'codebase_backflow' を解釈する。
// 有効/無効フラグと、利用を許可する組織 ID のリスト（allowed_org_ids）を持つ。
// 環境変数 `<ENV_FEATURE_PREFIX>CODEBASE_BACKFLOW` で有効/無効を上書きできる（組織リストは上書きされない）。
// ハーネス内では packages/harness/core/src/index.ts から再エクスポートされるだけで、機能の実体（何をどこへ
// 還流するか）はこのリポジトリ外の製品層にあると思われる【推測】。

export const CODEBASE_BACKFLOW_FEATURE_GATE = 'codebase_backflow';
export const CODEBASE_BACKFLOW_FEATURE_ENV =
  `${ENV_FEATURE_PREFIX}CODEBASE_BACKFLOW`;

export interface CodebaseBackflowConfig {
  enabled: boolean;
  allowedOrgIds: readonly string[];
}

const DEFAULT_CONFIG: CodebaseBackflowConfig = {
  enabled: false,
  allowedOrgIds: [],
};

// 【補足】最後に有効だったリモート設定（last known-good）と、有効/無効の変化を受け取るリスナー集合。
let currentConfig = DEFAULT_CONFIG;
const listeners = new Set<(enabled: boolean) => void>();

// 【補足】環境変数による上書き値。未設定・空白のみなら undefined（上書きなし）。解釈不能な値も undefined。
function getEnvironmentOverride(): boolean | undefined {
  const raw = process.env[CODEBASE_BACKFLOW_FEATURE_ENV];
  return raw === undefined || raw.trim() === ''
    ? undefined
    : parseEnabledGateValue(raw);
}

export function isCodebaseBackflowEnabled(): boolean {
  return getCodebaseBackflowConfig().enabled;
}

// 【補足】最新のリモート設定を反映した上で、環境変数の上書きがあれば enabled だけ差し替えた新しいオブジェクトを返す
// （`{ ...currentConfig, enabled: x }` はスプレッド構文による浅いコピー＋上書き。元の currentConfig は変更しない）。
export function getCodebaseBackflowConfig(): CodebaseBackflowConfig {
  resolveRemoteConfig();
  const environmentOverride = getEnvironmentOverride();
  return environmentOverride === undefined
    ? currentConfig
    : { ...currentConfig, enabled: environmentOverride };
}

// 【補足】指定組織 ID が許可リストに含まれるか。ID が未指定・空なら常に false。
// enabled フラグはここでは見ないので、呼び出し側は isCodebaseBackflowEnabled() と組み合わせて使う想定【推測】。
export function isCodebaseBackflowOrganizationAllowed(
  organizationId: string | undefined,
): boolean {
  if (!organizationId) return false;
  return getCodebaseBackflowConfig().allowedOrgIds.includes(organizationId);
}

// 【補足】リモート値があり、かつ正しく解析できたときだけ currentConfig を更新する（不正値なら前回値を維持）。
function resolveRemoteConfig(): void {
  const remoteValue = getConfigValue(CODEBASE_BACKFLOW_FEATURE_GATE);
  if (remoteValue !== undefined) {
    const parsed = parseConfig(remoteValue);
    if (parsed !== undefined) currentConfig = parsed;
  }
}

// 【補足】期待する形: { "enabled": true|false, "allowed_org_ids": ["org1", ...] }（JSON 文字列でも可）。
// enabled が真偽値として解釈できない、allowed_org_ids が配列でない、要素に非文字列/空文字が 1 つでもある、
// のいずれかなら全体を不正（undefined）とする。ID は trim し、new Set で重複を除いてから配列に戻す。
function parseConfig(value: unknown): CodebaseBackflowConfig | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    try {
      value = JSON.parse(trimmed);
    } catch {
      return undefined;
    }
  }

  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined;
  }

  const record = value as Record<string, unknown>;
  const enabled = parseBoolean(record['enabled']);
  const rawAllowedOrgIds = record['allowed_org_ids'];
  if (enabled === undefined || !Array.isArray(rawAllowedOrgIds)) {
    return undefined;
  }

  const allowedOrgIds: string[] = [];
  for (const rawOrgId of rawAllowedOrgIds) {
    if (typeof rawOrgId !== 'string' || rawOrgId.trim() === '') {
      return undefined;
    }
    allowedOrgIds.push(rawOrgId.trim());
  }

  return {
    enabled,
    allowedOrgIds: [...new Set(allowedOrgIds)],
  };
}

// 【補足】有効/無効の変化を購読する。登録時点で既に有効なら、マイクロタスク（queueMicrotask＝現在の同期処理が
// 終わった直後に実行されるキュー）で true を 1 回通知する。登録直後に同期的にコールバックが走って
// 呼び出し側の初期化途中で副作用が起きるのを避けるためと思われる【推測】。その間に解除されていれば通知しない。
// 戻り値は解除関数。
export function subscribeCodebaseBackflowEnabled(
  listener: (enabled: boolean) => void,
): () => void {
  listeners.add(listener);
  if (isCodebaseBackflowEnabled()) {
    queueMicrotask(() => {
      if (listeners.has(listener)) notifyListener(listener, true);
    });
  }
  return () => listeners.delete(listener);
}

// 【補足】リスナー 1 つを呼ぶ。例外は警告ログに留め、他のリスナーへの通知や設定購読処理を止めないようにする。
function notifyListener(
  listener: (enabled: boolean) => void,
  enabled: boolean,
): void {
  try {
    listener(enabled);
  } catch (error) {
    runLogger.warn(
      '[config-service] codebase_backflow listener failed',
      error,
    );
  }
}

function notifyListeners(enabled: boolean): void {
  for (const listener of listeners) notifyListener(listener, enabled);
}

// 【補足】リモート値の更新を購読する。不正値は警告して無視。有効な値なら currentConfig を更新し、
// 環境変数の上書きがあればその値、無ければリモートの enabled でリスナーへ通知する
// （値が変わっていなくても毎回通知する点に注意）。ログには組織 ID 自体ではなく件数だけを出す。
export function registerCodebaseBackflowFeature(): void {
  subscribeConfigValue(CODEBASE_BACKFLOW_FEATURE_GATE, (value) => {
    if (value === undefined) {
      return;
    }

    const parsed = parseConfig(value);
    if (parsed === undefined) {
      runLogger.warn(
        '[config-service] Ignoring invalid codebase_backflow feature gate value',
        { value },
      );
      return;
    }
    currentConfig = parsed;
    notifyListeners(getEnvironmentOverride() ?? parsed.enabled);
    runLogger.log(
      '[config-service] codebase_backflow feature gate value received',
      {
        enabled: parsed.enabled,
        allowedOrgCount: parsed.allowedOrgIds.length,
      },
    );
  });
}
