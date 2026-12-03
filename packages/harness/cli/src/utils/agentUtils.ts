/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SettingScope } from '../config/settings.js';
import type { AgentActionResult } from './agentSettings.js';
import type { AgentSource } from '@qwen-code/core';

// 【補足】このファイルの役割: エージェント関連の表示用ユーティリティ。
// - AGENT_SOURCE_LABELS: エージェント定義の出どころ（組み込み/ユーザー/プロジェクト/プラグイン/
//   CLI フラグ）を画面表示名に変換する表。commands/agents/list.ts、ui/components/AgentBrowser.tsx、
//   AgentDetailEditor.tsx で使われる。
// - renderAgentActionFeedback(): agentSettings.ts の enableAgent()/disableAgent() の結果から
//   「Agent "x" enabled by ...」のようなユーザー向けメッセージを組み立てる。

/** Canonical display labels for each agent source, shared across CLI and UI. */
// CLI と UI が共有する、エージェントの取得元ごとの標準表示名。
// 【補足】`Record<AgentSource, string>` はキーが AgentSource ユニオンの全値であることを型で強制する。
// AgentSource に新しい値が増えたらここでコンパイルエラーになり、ラベル追加漏れを防げる。
export const AGENT_SOURCE_LABELS: Record<AgentSource, string> = {
  'built-in': 'Built-in',
  user: 'User',
  project: 'Project',
  plugin: 'Plugin',
  flag: 'Flag',
};

/**
 * Shared logic for building the core agent action message while allowing the
 * caller to control how each scope and its path are rendered (e.g., bolding or
 * dimming).
 *
 * This function ONLY returns the description of what happened. It is up to the
 * caller to append any interface-specific guidance.
 */
// エージェントに対する操作のメッセージを組み立てる共通処理。
// 各スコープとパスの描画方法（太字や淡色など）は呼び出し側で
// 決められる。
// この関数が返すのは操作結果の説明だけ。
// 画面固有の案内は呼び出し側で追記する。
// 【補足】メッセージの分岐:
//  1. status が 'error' → エラー文（無ければ汎用文）。
//  2. status が 'no-op'（既に目的の状態）→ 「既に enabled/disabled」。
//  3. それ以外 → 変更したスコープ + 既に目的状態だったスコープを合わせて列挙する。
//     2 スコープ（例: user と workspace）なら「A and B」、1 つならそのスコープ名だけを出す。
export function renderAgentActionFeedback(
  result: AgentActionResult,
  formatScope: (label: string, path: string) => string,
): string {
  const { agentName, action, status, error } = result;

  if (status === 'error') {
    return (
      error ||
      `An error occurred while attempting to ${action} agent "${agentName}".`
    );
  }

  if (status === 'no-op') {
    return `Agent "${agentName}" is already ${action === 'enable' ? 'enabled' : 'disabled'}.`;
  }

  const isEnable = action === 'enable';
  const actionVerb = isEnable ? 'enabled' : 'disabled';
  const preposition = isEnable
    ? 'by setting it to enabled in'
    : 'by setting it to disabled in';

  const formatScopeItem = (s: { scope: SettingScope; path: string }) => {
    const label = s.scope.toLowerCase();
    return formatScope(label, s.path);
  };

  const totalAffectedScopes = [
    ...result.modifiedScopes,
    ...result.alreadyInStateScopes,
  ];

  if (totalAffectedScopes.length === 2) {
    const s1 = formatScopeItem(totalAffectedScopes[0]);
    const s2 = formatScopeItem(totalAffectedScopes[1]);

    if (isEnable) {
      return `Agent "${agentName}" ${actionVerb} ${preposition} ${s1} and ${s2} settings.`;
    } else {
      return `Agent "${agentName}" is now disabled in both ${s1} and ${s2} settings.`;
    }
  }

  const s = formatScopeItem(totalAffectedScopes[0]);
  return `Agent "${agentName}" ${actionVerb} ${preposition} ${s} settings.`;
}
