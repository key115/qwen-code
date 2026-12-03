/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Unified types for the Installed tab — covers plugins, failed plugins, and
 * MCP servers in a single discriminated union.
 */
// インストール済みタブの共通型。
// プラグイン、読み込みに失敗したプラグイン、MCP サーバーを種類で判別できる共用体で表す。

import type {
  FailedPluginItem,
  InstalledPluginItem,
  PendingPluginItem,
  PluginMcpServerItem,
  PluginMcpServerStatus,
  PluginRuntimeItem,
} from '@qwen-code/core';

// ---------------------------------------------------------------------------
// Unified item union — rendered by UnifiedInstalledCell
// ---------------------------------------------------------------------------
// UnifiedInstalledCell が描画する項目の共用体

// 【補足】このファイルの役割: インストール済みタブで使う型と、スコープ別グループの表示名・並び順の定数を定義する。
// 型の実体は core パッケージにあり、ここでは UI 側の名前で別名（type alias）を付けているだけ。
// 利用箇所: installedPluginPresentation.ts、useInstalledPluginItems.ts、UnifiedInstalledCell.tsx など。
export type UnifiedPluginItem = InstalledPluginItem;
export type UnifiedFailedPluginItem = FailedPluginItem;
export type McpServerStatus = PluginMcpServerStatus;
export type UnifiedMcpServerItem = PluginMcpServerItem;
export type UnifiedPendingPluginItem = PendingPluginItem;
export type UnifiedInstalledItem = PluginRuntimeItem;

// ---------------------------------------------------------------------------
// Scope grouping for display
// ---------------------------------------------------------------------------
// 表示用にスコープ別にまとめる処理

export type ScopeGroup =
  | 'flag'
  | 'project'
  | 'local'
  | 'user'
  | 'builtin'
  | 'removing';

// 【補足】Record<ScopeGroup, string> にすると、ScopeGroup の全値にラベルが定義されていることをコンパイラが保証する
// （1 つでも欠けると型エラーになる）。
export const SCOPE_GROUP_LABELS: Record<ScopeGroup, string> = {
  flag: 'Flag',
  project: 'Project',
  local: 'Local',
  user: 'User',
  builtin: 'Built-in',
  removing: 'Removing',
};

// 【補足】一覧での表示順。起動フラグ指定 → プロジェクト → ローカル → ユーザー → 組み込み → 削除予定 の順に並ぶ。
export const SCOPE_GROUP_ORDER: ScopeGroup[] = [
  'flag',
  'project',
  'local',
  'user',
  'builtin',
  'removing',
];
