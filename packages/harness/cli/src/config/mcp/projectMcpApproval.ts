/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: リポジトリ側に置かれた MCP サーバー設定を、利用者の承認なしに
// 起動しないためのセキュリティ上の関門。信頼できないリポジトリを開いただけで任意コマンド
// （stdio 型 MCP サーバーはローカルプロセスとして起動される）が走るのを防ぐ。
// 主な呼び出し元:
// - config/config.ts（getProjectMcpServerNames / filterMcpServersByApproval で起動時に絞り込む）
// - ui/AppContainer.tsx（承認ダイアログの結果を approve/reject/approveAll で保存する）
// - commands/mcp/resetProjectChoices.ts（`qwen mcp reset-project-choices` 相当で選択をリセット）
// 承認結果は常に User スコープ（~/.qwen/settings.json）に保存される。プロジェクト側の
// 設定ファイルに保存すると、リポジトリ作成者が「承認済み」を仕込めてしまうため【推測】。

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

// 【補足】文字列リテラルのユニオン型。Java の enum に近いが、実行時は単なる文字列で、
// 3 つ以外の値を代入するとコンパイルエラーになる。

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

  // 【補足】User スコープに同名のサーバーがあれば、利用者自身が設定したものとみなして
  // 承認対象から外す。名前は normalizeServerId() で正規化してから比較し、
  // 大文字小文字などの表記揺れで承認をすり抜けたり、二重登録したりしないようにする。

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

  // 【補足】判定の優先順位は「拒否 > 承認（個別 or 一括）> 保留」。拒否を先に見ることで、
  // enableAllProjectMcpServers が true でも個別に拒否したサーバーは起動しない。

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

  // 【補足】戻り値の approved は実際に接続してよいサーバー、pending は起動時に承認ダイアログで
  // 利用者に確認すべきサーバー（config/config.ts がこれを UI に渡す）。
  // 非対話モード（-p などのヘッドレス実行）ではダイアログを出せないため保留分も承認扱いにする。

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
  // 【補足】mutateScope() は User スコープの設定ファイルを読み込み→editor で変更→保存する
  // 一連の処理を 1 トランザクションとして行い、保存に成功したかを boolean で返す。
  // 反対側のリストから先に除去するので、承認と拒否の両方に同じ名前が残ることはない。
  // 保存する名前は正規化前の serverName（表示用の元の表記を残すため【推測】）。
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

// 【補足】設定ファイルの値は利用者が手で編集できるので型を信用せず、string 以外を捨てる。
// `(entry): entry is string => ...` は型ガード（type guard）で、filter 後の配列を
// string[] として扱えるようにする TypeScript 固有の書き方。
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
