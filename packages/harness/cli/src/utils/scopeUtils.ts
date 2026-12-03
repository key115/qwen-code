/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { AgentSource } from '@qwen-code/core';
import { ConfigSource } from '@qwen-code/core';
import { SettingScope, type LoadableSettingScope } from '../config/settings.js';

// 【補足】このファイルの役割: エージェント・スキル・フックの「どこから読み込まれたか（取得元）」から、
// 有効/無効などの変更をどの設定ファイル（スコープ）に保存すべきかを決める小さなヘルパー。
// 主な呼び出し元: ui/components/AgentBrowser.tsx、SkillBrowser.tsx、SkillDetailView.tsx、HookDetailView.tsx。
// 例: プロジェクトの .qwen/ 配下にあるスキルを無効化したら、プロジェクト設定に書く（他のプロジェクトに影響させない）。

/**
 * Determines the appropriate setting scope based on an agent or skill source.
 *
 * Project-sourced resources save to Project (project-level settings),
 * while all other sources (built-in, user, extension, flag) save to User
 * (global settings).
 */
// エージェントやスキルの取得元から、適切な設定スコープを決める。
// プロジェクト由来のリソースは Project（プロジェクト設定）、
// それ以外（組み込み、ユーザー、拡張、フラグ）は User（グローバル
// 設定）に保存する。
export function getScopeForAgentSource(
  source: AgentSource | undefined,
): LoadableSettingScope {
  if (source === 'project') return SettingScope.Project;
  return SettingScope.User;
}

/**
 * Determines the appropriate setting scope based on a hook's ConfigSource.
 *
 * - Project hooks save to Project scope
 * - Local hooks save to Local scope
 * - All other sources (User, System, Runtime, Extensions, Flag) save to User scope
 */
// フックの ConfigSource から適切な設定スコープを決める。
// - プロジェクトのフックは Project スコープに保存する。
// - ローカルのフックは Local スコープに保存する。
// - その他の取得元（User、System、Runtime、Extensions、Flag）はすべて User スコープに保存する。
export function getScopeForHookSource(
  source: ConfigSource,
): LoadableSettingScope {
  if (source === ConfigSource.Project) return SettingScope.Project;
  if (source === ConfigSource.Local) return SettingScope.Local;
  return SettingScope.User;
}
