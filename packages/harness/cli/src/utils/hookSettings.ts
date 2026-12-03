/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  SettingScope,
  type LoadableSettingScope,
  type LoadedSettings,
} from '../config/settings.js';
import {
  ConfigSource,
  getHookKey,
  type HookRegistryEntry,
  type HookDefinition,
  type HookConfig,
} from '@qwen-code/core';

// 【補足】このファイルの役割: フック（ツール実行前後などのイベントで自動実行されるシェルコマンド等）の
// 定義を settings.json から削除する。主な呼び出し元: ui/components/HookDetailView.tsx（/hooks 画面の削除操作）。
// settings.json 上のフック構造（例）:
//   "hooks": { "PreToolUse": [ { "matcher": "Bash", "hooks": [ { "type": "command", "command": "..." } ] } ] }
// イベント名 → 定義（matcher ごと）の配列 → 各定義の hooks 配列、という 3 段の入れ子になっている。

export interface HookRemoveResult {
  status: 'success' | 'not-found' | 'error';
  /** Error message if status is 'error'. */
  // 状態が 'error' の場合のエラーメッセージ。
  error?: string;
}

/**
 * Maps a ConfigSource to the LoadableSettingScope that owns its hook definitions.
 * Returns undefined for sources that cannot be user-edited (Plugins, Flag).
 */
// ConfigSource を、そのフック定義を管理する LoadableSettingScope に対応付ける。
// ユーザーが編集できない取得元（Plugins、Flag）には undefined を返す。
// 【補足】Local は settings.local.json 相当のローカル専用スコープ【推測】。default に来るのはプラグイン由来や
// CLI フラグ由来など、ユーザーが編集できる設定ファイルを持たない取得元。
function getScopeForSource(
  source: ConfigSource,
): LoadableSettingScope | undefined {
  switch (source) {
    case ConfigSource.Project:
      return SettingScope.Project;
    case ConfigSource.User:
      return SettingScope.User;
    case ConfigSource.Local:
      return SettingScope.Local;
    default:
      return undefined;
  }
}

/**
 * Removes a hook definition from the settings file that owns it.
 *
 * Finds the hook's HookConfig inside `hooks.<eventName>[].hooks[]` by matching
 * via `getHookKey()`, removes it, and cleans up empty parent structures.
 * 仅提交目标事件的变更，不重新合并同事件的并发编辑。
 */
// フック定義を、それを管理する設定ファイルから削除する。
// `getHookKey()` で照合して `hooks.<eventName>[].hooks[]`
// 内の HookConfig を探して削除し、空になった親構造を取り除く。
// （上の中国語の訳）対象イベントの変更だけを書き込み、同じイベントへの並行編集を再マージすることはしない。
// 【補足】処理の流れ:
//  1. フックの出どころ（Project/User/Local）から書き込み先スコープを決める。プラグインや CLI フラグ由来は削除不可。
//  2. そのスコープの hooks.<eventName> を取り出し、matcher が一致する定義の中から getHookKey() が
//     同じ（＝同一内容の）フックを除外する。
//  3. hooks が空になった定義は丸ごと削除し、イベント配下が空なら hooks.<eventName> 自体を undefined にする。
//  4. settings.setValue() でファイルに保存する。
export function removeHook(
  settings: LoadedSettings,
  hookEntry: HookRegistryEntry,
): HookRemoveResult {
  const scope = getScopeForSource(hookEntry.source);
  if (!scope) {
    return {
      status: 'error',
      error: `Cannot remove hooks from source: ${hookEntry.source}`,
    };
  }

  const eventName = hookEntry.eventName as string;
  const hooks = settings.forScope(scope).settings.hooks as
    | Record<string, HookDefinition[]>
    | undefined;
  const current = hooks?.[eventName];
  if (!Array.isArray(current)) return { status: 'not-found' };
  // 【補足】getHookKey() はフック設定の内容から一意キーを作る（同一内容のフックを同一とみなすため）。
  const targetKey = getHookKey(hookEntry.config);
  let found = false;
  const updatedDefinitions: HookDefinition[] = [];
  for (const definition of current as HookDefinition[]) {
    if (definition.matcher !== hookEntry.matcher) {
      updatedDefinitions.push(definition);
      continue;
    }
    const filteredHooks = definition.hooks.filter(
      (hook: HookConfig) => getHookKey(hook) !== targetKey,
    );
    if (filteredHooks.length < definition.hooks.length) found = true;
    if (filteredHooks.length > 0) {
      updatedDefinitions.push({ ...definition, hooks: filteredHooks });
    }
  }
  if (!found) return { status: 'not-found' };
  const success = settings.setValue(
    scope,
    ['hooks', eventName],
    updatedDefinitions.length > 0 ? updatedDefinitions : undefined,
  );
  if (!success) {
    return {
      status: 'error',
      error: 'Failed to remove hook from settings.',
    };
  }
  return { status: 'success' };
}
