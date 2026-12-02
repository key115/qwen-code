/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Project-level MCP server approval system.
 *
 * MCP servers from project-level sources (Project settings.json,
 * Local settings.local.json, and .mcp.json) require explicit
 * user approval before they can connect. This module provides:
 *
 * - Status determination (approved / rejected / pending)
 * - Filtering of MCP servers by approval status
 * - Persistence of approval decisions to User scope settings
 */
// プロジェクト単位の MCP サーバーの承認を管理する。
// プロジェクト単位の読み込み元（Project の settings.json、Local の
// settings.local.json、.mcp.json）に由来する MCP
// サーバーは、接続前に利用者の明示的な承認を必要とする。このモジュールは以下を担当する。
// - 承認状態（承認・拒否・保留）の判定
// - 承認状態に応じた MCP サーバーの絞り込み
// - User スコープの設定への承認結果の保存

import type { MCPServerConfig } from '@qwen-code/core';
import type { LoadedSettings } from '../settings.js';
import type { MergedSettings } from '../settingsSchema.js';
import type { CommandSettings } from '../createCliSettingsService.js';
import { SettingScope } from '../settings.js';
import { normalizeServerId } from './mcpServerEnablement.js';

export type ProjectMcpServerStatus = 'approved' | 'rejected' | 'pending';

/**
 * Identify which server names are project-level (i.e. require approval).
 *
 * A server is project-level if:
 * 1. It appears in Project or Local scope but NOT in User scope, OR
 * 2. It comes from .mcp.json
 */
// どのサーバー名がプロジェクト単位で、承認の対象となるかを判定する。
// 次のいずれかに該当するサーバーをプロジェクト単位として扱う。
// 1. Project または Local スコープにあり、User スコープにはない。
// 2. .mcp.json から読み込んだサーバーである。
export function getProjectMcpServerNames(
  loaded: LoadedSettings,
  mcpJsonServers?: Record<string, MCPServerConfig>,
): Set<string> {
  const projectNames = new Set<string>();

  const userServers = loaded.user.settings.mcpServers ?? {};
  const projectServers = loaded.project.settings.mcpServers ?? {};
  const localServers = loaded.local.settings.mcpServers ?? {};

  const userServerNamesNormalized = new Set(
    Object.keys(userServers).map(normalizeServerId),
  );

  // Project scope servers not in User scope
  // Project スコープにはあり、User スコープにはないサーバー。
  for (const name of Object.keys(projectServers)) {
    if (!userServerNamesNormalized.has(normalizeServerId(name))) {
      projectNames.add(normalizeServerId(name));
    }
  }

  // Local scope servers not in User scope
  // Local スコープにはあり、User スコープにはないサーバー。
  for (const name of Object.keys(localServers)) {
    if (!userServerNamesNormalized.has(normalizeServerId(name))) {
      projectNames.add(normalizeServerId(name));
    }
  }

  // All .mcp.json servers
  // .mcp.json のすべてのサーバー。
  if (mcpJsonServers) {
    for (const name of Object.keys(mcpJsonServers)) {
      projectNames.add(normalizeServerId(name));
    }
  }

  return projectNames;
}

/**
 * Determine the approval status of a single project-level MCP server.
 */
// プロジェクト単位の MCP サーバー 1 件の承認状態を判定する。
export function getProjectMcpServerStatus(
  serverName: string,
  mcpSettings: MergedSettings['mcp'],
): ProjectMcpServerStatus {
  const normalizedName = normalizeServerId(serverName);

  // Check rejected list first
  // まず拒否リストを確認する。
  if (
    mcpSettings?.disabledProjectMcpServers?.some(
      (name) => normalizeServerId(name) === normalizedName,
    )
  ) {
    return 'rejected';
  }

  // Check approved list or enable-all flag
  // 承認リストと一括有効化フラグを確認する。
  if (
    mcpSettings?.enableAllProjectMcpServers ||
    mcpSettings?.enabledProjectMcpServers?.some(
      (name) => normalizeServerId(name) === normalizedName,
    )
  ) {
    return 'approved';
  }

  return 'pending';
}

/**
 * Filter MCP servers by approval status. Only servers whose names appear
 * in `projectServerNames` are subject to approval; all others pass through.
 *
 * In non-interactive mode, all non-rejected project servers are auto-approved.
 */
// 承認状態に応じて MCP サーバーを絞り込む。`projectServerNames` に
// 名前があるサーバーだけが承認の対象で、他のサーバーはそのまま通す。
// 非対話モードでは、明示的に拒否されたものを除き、プロジェクトのサーバーをすべて自動承認する。
export function filterMcpServersByApproval(
  mcpServers: Record<string, MCPServerConfig>,
  projectServerNames: Set<string>,
  mcpSettings: MergedSettings['mcp'],
  isNonInteractive: boolean,
): {
  approved: Record<string, MCPServerConfig>;
  pending: Record<string, MCPServerConfig>;
} {
  const approved: Record<string, MCPServerConfig> = {};
  const pending: Record<string, MCPServerConfig> = {};

  for (const [name, config] of Object.entries(mcpServers)) {
    if (!projectServerNames.has(normalizeServerId(name))) {
      // Not a project server — always approved (user-level)
      // プロジェクトに由来しないユーザー単位のサーバーは常に承認する。
      approved[name] = config;
      continue;
    }

    const status = getProjectMcpServerStatus(name, mcpSettings);

    if (status === 'approved') {
      approved[name] = config;
    } else if (status === 'rejected') {
      // Rejected servers are excluded from both maps
      // 拒否済みのサーバーは両方の対応表から除外する。
    } else {
      // Pending
      // 承認待ち
      if (isNonInteractive) {
        approved[name] = config;
      } else {
        pending[name] = config;
      }
    }
  }

  return { approved, pending };
}

/**
 * Approve a specific project MCP server.
 * Adds to enabledProjectMcpServers and removes from disabledProjectMcpServers
 * in User scope.
 */
// プロジェクトの特定の MCP サーバーを承認する。
// User スコープの enabledProjectMcpServers に追加し、disabledProjectMcpServers
// から取り除く。
export function approveProjectMcpServer(
  serverName: string,
  loaded: CommandSettings,
): boolean {
  const normalizedName = normalizeServerId(serverName);
  return loaded.mutateScope(
    SettingScope.User,
    (editor) => {
      const disabled = stringArray(
        editor.get('mcp.disabledProjectMcpServers'),
      );
      editor.set(
        'mcp.disabledProjectMcpServers',
        disabled.filter(
          (name) => normalizeServerId(name) !== normalizedName,
        ),
      );

      const enabled = stringArray(
        editor.get('mcp.enabledProjectMcpServers'),
      );
      if (
        !enabled.some((name) => normalizeServerId(name) === normalizedName)
      ) {
        editor.set('mcp.enabledProjectMcpServers', [...enabled, serverName]);
      }
    },
  );
}

/**
 * Reject a specific project MCP server.
 * Adds to disabledProjectMcpServers and removes from enabledProjectMcpServers
 * in User scope.
 */
// プロジェクトの特定の MCP サーバーを拒否する。
// User スコープの disabledProjectMcpServers に追加し、enabledProjectMcpServers
// から取り除く。
export function rejectProjectMcpServer(
  serverName: string,
  loaded: CommandSettings,
): boolean {
  const normalizedName = normalizeServerId(serverName);
  return loaded.mutateScope(
    SettingScope.User,
    (editor) => {
      const enabled = stringArray(
        editor.get('mcp.enabledProjectMcpServers'),
      );
      editor.set(
        'mcp.enabledProjectMcpServers',
        enabled.filter((name) => normalizeServerId(name) !== normalizedName),
      );

      const disabled = stringArray(
        editor.get('mcp.disabledProjectMcpServers'),
      );
      if (
        !disabled.some((name) => normalizeServerId(name) === normalizedName)
      ) {
        editor.set('mcp.disabledProjectMcpServers', [
          ...disabled,
          serverName,
        ]);
      }
    },
  );
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string')
    : [];
}

/**
 * Approve all project MCP servers (current and future).
 * Sets enableAllProjectMcpServers to true in User scope.
 */
// 現在と今後のすべてのプロジェクト MCP サーバーを承認する。
// User スコープの enableAllProjectMcpServers を true にする。
export function approveAllProjectMcpServers(
  loaded: CommandSettings,
): boolean {
  return loaded.setValue(
    SettingScope.User,
    'mcp.enableAllProjectMcpServers',
    true,
  );
}

/**
 * Reset all project-level MCP server approval/rejection choices.
 * Clears enabledProjectMcpServers, disabledProjectMcpServers, and
 * enableAllProjectMcpServers in User scope so that the user will be
 * re-prompted on next startup.
 */
// プロジェクト単位の MCP サーバーについて、承認と拒否の選択をすべてリセットする。
// User スコープの enabledProjectMcpServers、
// disabledProjectMcpServers、enableAllProjectMcpServers を消去し、
// 次の起動時に利用者に再度確認する。
export function resetProjectMcpChoices(
  loaded: CommandSettings,
): boolean {
  return loaded.mutateScope(
    SettingScope.User,
    (editor) => {
      editor.set('mcp.enabledProjectMcpServers', []);
      editor.set('mcp.disabledProjectMcpServers', []);
      editor.set('mcp.enableAllProjectMcpServers', false);
    },
  );
}
