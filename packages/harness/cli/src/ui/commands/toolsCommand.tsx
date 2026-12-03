/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  type CommandContext,
  type SlashCommand,
  type SlashCommandActionReturn,
  CommandKind,
} from './types.js';
import { MessageType } from '../types.js';
import { ToolsList } from '../components/views/ToolsList.js';
import { BRAND_CLI_NAME } from '@qwen-code/core';

// 【補足】このファイルの役割: `/tools` コマンドの定義。
// エージェントが使えるツール（ファイル読み書き、シェル実行、MCP サーバー提供ツール等）を
// ToolRegistry から取得し、ToolsList ダイアログで一覧表示する。

// 【補足】ツール一覧を表示用の形に変換する。
// MCP（Model Context Protocol）経由のツールだけが serverName プロパティを持つので、
// `'serverName' in tool` で存在確認してから取り出す（in 演算子は TypeScript の型の絞り込みにも使われる）。
async function listTools(
  context: CommandContext,
): Promise<void | SlashCommandActionReturn> {
  const toolRegistry = context.services.agentContext?.toolRegistry;
  if (!toolRegistry) {
    context.ui.addItem({
      type: MessageType.ERROR,
      text: 'Could not retrieve tool registry.',
    });
    return;
  }

  const tools = toolRegistry.getAllTools();

  const toolItems = tools.map((tool) => ({
    name: tool.name,
    displayName: tool.displayName,
    description: tool.description,
    serverName: ('serverName' in tool ? tool.serverName : undefined) as
      | string
      | undefined,
  }));

  return {
    type: 'custom_dialog',
    component: (
      <ToolsList
        tools={toolItems}
        onClose={() => context.ui.removeComponent()}
      />
    ),
  };
}

export const toolsCommand: SlashCommand = {
  name: 'tools',
  get description() {
    return `List available ${BRAND_CLI_NAME} tools.`;
  },
  kind: CommandKind.BUILT_IN,
  autoExecute: true,
  isSafeConcurrent: true,
  action: async (context: CommandContext) => listTools(context),
};
