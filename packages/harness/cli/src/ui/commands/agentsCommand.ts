/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: スラッシュコマンド /agents の定義。
//   - /agents（引数なし）: サブエージェント（subagent）の一覧・管理ダイアログ（agentBrowser）を開く
//   - /agents reload（別名 refresh）: ディスク上のエージェント定義ファイルを読み直し、
//     ツール一覧とシステムプロンプトにも反映する
// services/BuiltinCommandLoader.ts で組み込みコマンドとして登録される。
import { MessageType } from '../types.js';
import type {
  CommandContext,
  SlashCommand,
  SlashCommandActionReturn,
} from './types.js';
import { CommandKind } from './types.js';
import { parseSlashCommand } from '../../utils/commands.js';
import {
  emitLoadErrorSummary,
  type ConfigLoadError,
} from '@qwen-code/core';

// 【補足】エージェント定義の読み込みエラー一覧を 1 行の要約文に変換する。
// core の emitLoadErrorSummary は結果をコールバックで渡す設計なので、ローカル変数に受け取って返している。
// エラーも警告もなければ undefined を返す（= 正常として扱われる）。
function getAgentLoadErrorSummary(
  errors: readonly ConfigLoadError[],
): string | undefined {
  let summary: string | undefined;
  emitLoadErrorSummary(errors, 'agent', (_severity, message) => {
    summary = message;
  });
  return summary;
}

const reloadCommand: SlashCommand = {
  name: 'reload',
  altNames: ['refresh'],
  description: 'Reload agents from disk and refresh tools & system prompt',
  kind: CommandKind.BUILT_IN,
  isSafeConcurrent: true,
  autoExecute: true,
  action: async (context: CommandContext) => {
    const config = context.services.agentContext?.config;
    if (!config) {
      context.ui.addItem({
        type: MessageType.ERROR,
        text: 'Agent context is not available.',
      });
      return;
    }

    context.ui.addItem(
      {
        type: MessageType.INFO,
        text: 'Reloading agents...',
      },
      Date.now(),
    );

    // 【補足】AgentRegistry はエージェント定義を保持するレジストリ。reload() で再探索し、
    // 見つかった数と読み込みエラーの有無に応じて INFO か WARNING を表示する。
    try {
      const registry = config.getAgentRegistry();
      await registry.reload();
      const agentNames = registry.getAllDiscoveredAgentNames();
      const loadErrorSummary = getAgentLoadErrorSummary(
        registry.getLoadErrors(),
      );
      context.ui.addItem(
        {
          type: loadErrorSummary ? MessageType.WARNING : MessageType.INFO,
          text: loadErrorSummary
            ? `Agents reloaded with issues. ${loadErrorSummary} ${agentNames.length} agent(s) discovered.`
            : `Agents reloaded successfully. ${agentNames.length} agent(s) discovered.`,
        },
        Date.now(),
      );
    } catch (err) {
      context.ui.addItem(
        {
          type: MessageType.ERROR,
          text: `Failed to reload agents: ${err instanceof Error ? err.message : String(err)}`,
        },
        Date.now(),
      );
    }
  },
};

export const agentsCommand: SlashCommand = {
  name: 'agents',
  description: 'Manage agents',
  kind: CommandKind.BUILT_IN,
  isSafeConcurrent: true,
  autoExecute: false,
  subCommands: [reloadCommand],
  action: async (
    context: CommandContext,
    args: string,
  ): Promise<SlashCommandActionReturn | void> => {
    // 【補足】`/agents reload` のように引数があれば、それをサブコマンドとして解釈して実行する。
    // 該当するサブコマンドがなければ、下の既定動作（一覧ダイアログ）にフォールバックする。
    if (args) {
      const parsed = parseSlashCommand(`/${args}`, [reloadCommand]);
      if (parsed.commandToExecute?.action) {
        return parsed.commandToExecute.action(context, parsed.args);
      }
    }
    // Default: open agent browser
    // 既定ではエージェントの一覧を開く。
    return { type: 'dialog', dialog: 'agentBrowser' };
  },
};
