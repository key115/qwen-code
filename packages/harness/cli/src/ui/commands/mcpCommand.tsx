/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: /mcp スラッシュコマンドの定義。
// MCP（Model Context Protocol: 外部ツールやデータをモデルに提供するサーバーの標準プロトコル）サーバーを管理する。
//   - /mcp                  … 対話型の MCP 一覧ダイアログ（'mcpBrowser'）を開く
//   - /mcp reload（refresh） … 設定を読み直して MCP サーバーへ再接続し、ツール一覧を更新する
// ダイアログは ui/hooks/slashCommandProcessor.ts の dialog 分岐で表示される。
// BuiltinCommandLoader.ts で組み込みコマンドとして登録される。

import type {
  SlashCommand,
  SlashCommandActionReturn,
  CommandContext,
} from './types.js';
import { CommandKind } from './types.js';
import { parseSlashCommand } from '../../utils/commands.js';
import { refreshMcpServersFromDisk } from '../../config/config.js';

const reloadCommand: SlashCommand = {
  name: 'reload',
  altNames: ['refresh'],
  description: 'Reloads MCP servers',
  kind: CommandKind.BUILT_IN,
  autoExecute: true,
  takesArgs: false,
  action: async (
    context: CommandContext,
  ): Promise<void | SlashCommandActionReturn> => {
    const agentContext = context.services.agentContext;
    const config = agentContext?.config;
    if (!config) {
      return {
        type: 'message',
        messageType: 'error',
        content: 'Config not loaded.',
      };
    }

    const mcpClientManager = config.getMcpClientManager();
    if (!mcpClientManager) {
      return {
        type: 'message',
        messageType: 'error',
        content: 'Could not retrieve mcp client manager.',
      };
    }

    context.ui.addItem({
      type: 'info',
      text: 'Reloading MCP servers...',
    });

    // Re-read settings from disk (settings.json, .mcp.json, settings.local.json)
    // so servers added since startup — e.g. via `qwen mcp add` or the
    // `/mcp-config` skill from inside the MCP browser — are picked up.
    // Project-scope servers that have never been approved are returned as
    // `pending` and surfaced to the user via the approval dialog.
    // settings.json、.mcp.json、settings.local.json をディスクから読み直し、起動後に qwen mcp add や MCP 一覧の /mcp-config スキルで追加したサーバーも検出する。
    // 未承認のプロジェクトサーバーは pending として返し、承認ダイアログに表示する。
    let pendingApproval: Record<
      string,
      import('@qwen-code/core').MCPServerConfig
    > = {};
    try {
      const refreshed = refreshMcpServersFromDisk(
        config,
        config.getSessionArtifactProjectRoot(),
      );
      pendingApproval = refreshed.pending;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      context.ui.addItem({
        type: 'error',
        text: `Failed to re-read MCP server config from disk: ${message}`,
      });
    }

    // 【補足】再読み込みの手順: (1) 管理対象の MCP サーバー設定を更新 → (2) クライアントを再起動して再接続
    // → (3) MCP 由来のツール・プロンプトなどのコンテキストを更新 → (4) MCP プロンプト由来のスラッシュコマンドを再読み込み。
    // ディスクの再読み込みに失敗しても、既存の設定で再接続は続行する。
    await config.reloadManagedMcpServers();
    await mcpClientManager.restart();

    await config.refreshMcpContext();

    // Reload the slash commands to reflect the changes.
    // スラッシュコマンドを再読み込みして変更を反映する。
    context.ui.reloadCommands();

    // 【補足】未承認のプロジェクトスコープのサーバーがあれば、承認ダイアログ（'mcpApproval'）を開く。
    // リポジトリに置かれた .mcp.json の任意コマンドを勝手に実行しないための安全策。
    if (Object.keys(pendingApproval).length > 0) {
      context.ui.addItem({
        type: 'info',
        text: `MCP servers reloaded. ${Object.keys(pendingApproval).length} new project-scope server(s) need your approval.`,
      });
      return {
        type: 'dialog',
        dialog: 'mcpApproval',
        props: { pending: pendingApproval },
      };
    }

    return {
      type: 'message',
      messageType: 'info',
      content: 'MCP servers reloaded successfully.',
    };
  },
};

export const mcpCommand: SlashCommand = {
  name: 'mcp',
  description: 'Manage configured Model Context Protocol (MCP) servers',
  kind: CommandKind.BUILT_IN,
  // 【補足】起動時の MCP 関連の準備（'mcp-budget' ゲート）が終わってから実行する（types.ts の requiredStartupGates 参照）。
  requiredStartupGates: ['mcp-budget'],
  autoExecute: false,
  subCommands: [reloadCommand],
  action: async (
    context: CommandContext,
    args: string,
  ): Promise<void | SlashCommandActionReturn> => {
    // 【補足】引数があればサブコマンドとして解釈して実行する（例: "/mcp reload" → args = "reload"）。
    // `!` は非 null アサーション（non-null assertion）。subCommands が必ず定義済みだとコンパイラーに伝える。
    if (args) {
      const parsed = parseSlashCommand(`/${args}`, mcpCommand.subCommands!);
      if (parsed.commandToExecute?.action) {
        return parsed.commandToExecute.action(context, parsed.args);
      }
    }
    // Default action: open the interactive MCP browser dialog.
    // 既定では対話型の MCP 一覧ダイアログを開く。
    return { type: 'dialog', dialog: 'mcpBrowser' };
  },
};
