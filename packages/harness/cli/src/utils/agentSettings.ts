/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SettingScope, LoadedSettings } from '../config/settings.js';
import {
  type FeatureActionResult,
  type FeatureToggleStrategy,
  enableFeature,
  disableFeature,
} from './featureToggleUtils.js';

/**
 * Metadata representing the result of an agent settings operation.
 */
// エージェント設定の操作結果を示すメタデータ。
export interface AgentActionResult
  extends Omit<FeatureActionResult, 'featureName'> {
  agentName: string;
}

const agentStrategy: FeatureToggleStrategy = {
  needsEnabling: (settings, scope, agentName) => {
    const agentOverrides = settings.forScope(scope).settings.agents?.overrides;
    return agentOverrides?.[agentName]?.enabled !== true;
  },
  enable: (settings, scope, agentName) =>
    settings.setValue(
      scope,
      ['agents', 'overrides', agentName, 'enabled'],
      true,
    ),
  isExplicitlyDisabled: (settings, scope, agentName) => {
    const agentOverrides = settings.forScope(scope).settings.agents?.overrides;
    return agentOverrides?.[agentName]?.enabled === false;
  },
  disable: (settings, scope, agentName) =>
    settings.setValue(
      scope,
      ['agents', 'overrides', agentName, 'enabled'],
      false,
    ),
};

/**
 * Enables an agent by setting `agents.overrides.<agentName>.enabled` to `true`.
 * When a scope is provided, only that scope is written to.
 */
// `agents.overrides.<agentName>.enabled` を `true` にしてエージェントを有効にする。
// スコープの指定があれば、そのスコープだけに書き込む。
export function enableAgent(
  settings: LoadedSettings,
  agentName: string,
  scope?: SettingScope,
): AgentActionResult {
  const { featureName, ...rest } = enableFeature(
    settings,
    agentName,
    agentStrategy,
    scope,
  );
  return {
    ...rest,
    agentName: featureName,
  };
}

/**
 * Disables an agent by setting `agents.overrides.<agentName>.enabled` to `false`
 * in the specified scope.
 */
// 指定したスコープの `agents.overrides.<agentName>.enabled` を `false`
// にしてエージェントを無効にする。
export function disableAgent(
  settings: LoadedSettings,
  agentName: string,
  scope: SettingScope,
): AgentActionResult {
  const { featureName, ...rest } = disableFeature(
    settings,
    agentName,
    scope,
    agentStrategy,
  );
  return {
    ...rest,
    agentName: featureName,
  };
}
