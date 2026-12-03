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

// 【補足】このファイルの役割: サブエージェント（.qwen/agents 等で定義されるエージェント）の
// 有効/無効を settings.json の `agents.overrides.<名前>.enabled` に書き込むユーティリティ。
// 汎用のトグル処理（どのスコープに書くか、既に同じ状態か等の判定）は featureToggleUtils.ts の
// enableFeature()/disableFeature() に任せ、ここでは「agents 用の読み書き方法（Strategy）」だけを定義する。
// 主な呼び出し元: ui/components/AgentBrowser.tsx（/agents 画面でのトグル操作）。
// 結果メッセージの文面組み立ては agentUtils.ts の renderAgentActionFeedback() が担当。

/**
 * Metadata representing the result of an agent settings operation.
 */
// エージェント設定の操作結果を示すメタデータ。
// 【補足】`Omit<T, 'featureName'>` は T から featureName フィールドを除いた型を作る TypeScript の
// ユーティリティ型。汎用名 featureName を agentName に置き換えた結果型にしている。
export interface AgentActionResult
  extends Omit<FeatureActionResult, 'featureName'> {
  agentName: string;
}

// 【補足】Strategy パターン（Java と同じ考え方）。featureToggleUtils の汎用ロジックが、
// 「有効化が必要か」「明示的に無効化されているか」の判定と、実際の書き込み方法をここから呼び出す。
// - needsEnabling: enabled が true でなければ（未設定 or false）有効化が必要とみなす。
// - isExplicitlyDisabled: enabled === false と明示されているときだけ true（未設定は「無効」ではない）。
// settings.setValue() はパス配列で JSON の深い位置に値を書き、該当スコープの settings.json に保存する。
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
// 【補足】`const { featureName, ...rest } = ...` は分割代入 + 残余（rest）構文。featureName だけ取り出し、
// 残りのフィールドを rest にまとめて、agentName という名前で詰め直して返している。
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
