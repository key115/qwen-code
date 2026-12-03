/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: CLI に組み込まれた（ハードコードされた）スラッシュコマンド
// （/help, /clear, /compact, /model, /resume など）の一覧を返すローダー。ICommandLoader（services/types.ts）の実装。
// 主な呼び出し元: CommandService.create() に渡すローダー配列として、
// src/ui/hooks/slashCommandProcessor.ts（対話モード）と src/nonInteractiveCliCommands.ts（非対話モード）で生成される。
// 各コマンドの実装本体は src/ui/commands/*Command.ts にある。
import { isDevelopment } from '../installation/source.js';
import type { ICommandLoader } from './types.js';
import {
  CommandKind,
  type SlashCommand,
  type CommandContext,
} from '../ui/commands/types.js';
import type { MessageActionReturn, Config } from '@qwen-code/core';
import { aboutCommand } from '../ui/commands/aboutCommand.js';
import { releaseNotesCommand } from '../ui/commands/releaseNotesCommand.js';
import { agentsCommand } from '../ui/commands/agentsCommand.js';
import { btwCommand } from '../ui/commands/btwCommand.js';
import { rewindCommand } from '../ui/commands/rewindCommand.js';
import { clearCommand } from '../ui/commands/clearCommand.js';
import { newCommand } from '../ui/commands/newCommand.js';
import { branchCommand } from '../ui/commands/branchCommand.js';
import { subtaskCommand } from '../ui/commands/subtaskCommand.js';
import { commandsCommand } from '../ui/commands/commandsCommand.js';
import { compactCommand } from '../ui/commands/compressCommand.js';
import { copyCommand } from '../ui/commands/copyCommand.js';
import { corgiCommand } from '../ui/commands/corgiCommand.js';
import { editorCommand } from '../ui/commands/editorCommand.js';
import { effortCommand } from '../ui/commands/effortCommand.js';
import { exportCommand } from '../ui/commands/exportCommand.js';
import { helpCommand } from '../ui/commands/helpCommand.js';
import { shortcutsCommand } from '../ui/commands/shortcutsCommand.js';
import { diffCommand } from '../ui/commands/diffCommand.js';
import { reviewCommand } from '../ui/commands/reviewCommand.js';
import { hooksCommand } from '../ui/commands/hooksCommand.js';
import { initCommand } from '../ui/commands/initCommand.js';
import { insightsCommand } from '../ui/commands/insightsCommand.js';
import { mcpCommand } from '../ui/commands/mcpCommand.js';
import { memoryCommand } from '../ui/commands/memoryCommand.js';
import { modelCommand } from '../ui/commands/modelCommand.js';
import { planCommand } from '../ui/commands/planCommand.js';
import { goalCommand } from '../ui/commands/goalCommand.js';
import { crontabCommand } from '../ui/commands/crontabCommand.js';
import { policiesCommand } from '../ui/commands/policiesCommand.js';
import { profileCommand } from '../ui/commands/profileCommand.js';
import { quitCommand } from '../ui/commands/quitCommand.js';
import { continueCommand } from '../ui/commands/continueCommand.js';
import { renameCommand } from '../ui/commands/renameCommand.js';
import { resumeCommand } from '../ui/commands/resumeCommand.js';
import { usageCommand } from '../ui/commands/usageCommand.js';
import { statusCommand } from '../ui/commands/statusCommand.js';
import { addDirCommand } from '../ui/commands/addDirCommand.js';
import { contextCommand } from '../ui/commands/contextCommand.js';
import { contextWindowCommand } from '../ui/commands/contextWindowCommand.js';
import { themeCommand } from '../ui/commands/themeCommand.js';
import { toolsCommand } from '../ui/commands/toolsCommand.js';
import { skillsCommand } from '../ui/commands/skillsCommand.js';
import { outputStyleCommand } from '../ui/commands/outputStyleCommand.js';
import { settingsCommand } from '../ui/commands/settingsCommand.js';
import {
  tasksCommand,
  workflowsCommand,
} from '../ui/commands/tasksCommand.js';
import { vimCommand } from '../ui/commands/vimCommand.js';
import {
  marketplaceCommand,
  pluginsCommand,
} from '../ui/commands/pluginsCommand.js';
import { statuslineCommand } from '../ui/commands/statuslineCommand.js';
import { keyboardDebugCommand } from '../ui/commands/keyboardDebugCommand.js';
import { keyboardContextsCommand } from '../ui/commands/keyboardContextsCommand.js';

/**
 * Loads the core, hard-coded slash commands that are an integral part
 * of the CLI application.
 */
// CLI 本体に組み込まれた、固定のスラッシュコマンドを
// 読み込む。
// 【補足】`implements ICommandLoader` は Java と同じくインターフェース実装の宣言だが、TypeScript は構造的型付けなので
// 形が合っていれば implements が無くても代入できる（ここでは意図を明示し、型チェックを強めるために書いている）。
// config が null のこともある（設定なしでコマンド一覧だけ欲しい場合【推測】）。その場合は条件付きコマンドの多くが除外される。
export class BuiltinCommandLoader implements ICommandLoader {
  constructor(private config: Config | null) {}

  /**
   * Gathers all raw built-in command definitions, injects dependencies where
   * needed (e.g., config) and filters out any that are not available.
   *
   * @param _signal An AbortSignal (unused for this synchronous loader).
   * @returns A promise that resolves to an array of `SlashCommand` objects.
   */
  // 組み込みコマンドの元の定義をすべて集め、
  // 必要に応じて設定などの依存先を注入し、利用できないものを除く。
  // 引数：_signal：中止用の AbortSignal。この同期ローダーでは使わない。
  // 戻り値：`SlashCommand` 配列に解決する Promise。
  // 【注意: 実装との差異】「同期ローダー」「依存を注入する」とあるが、現在は terminalSetupCommand を動的 import（await）しており、
  // 依存の注入も行っていない（config に応じてコマンドを含める/除外するだけ）。
  // 【補足】条件付きで含めるコマンド:
  //   - /terminal-setup: 対話モードかつ ACP モードでないときだけ（必要時のみ読み込むため動的 import）
  //   - /agents: エージェント機能が有効なとき、/plan: プランモードが有効なとき
  //   - /mcp: MCP が設定で無効なら、エラーメッセージを返すだけの代替コマンドに差し替える
  //   - /skills: スキル機能が無効なら除外、管理者が無効化していればエラーを返す代替コマンド
  //   - キーボードのデバッグ用コマンド: 開発ビルド（isDevelopment）のときだけ
  // `...(cond ? [x] : [])` は条件付きで配列要素を展開するイディオム。
  async loadCommands(_signal: AbortSignal): Promise<SlashCommand[]> {
    const terminalSetupCommands =
      this.config?.isInteractive?.() === true &&
      this.config.getAcpMode?.() !== true
        ? [(await import('../ui/commands/terminalSetupCommand.js')).terminalSetupCommand]
        : [];

    const allDefinitions: Array<SlashCommand | null> = [
      aboutCommand,
      releaseNotesCommand,
      ...(this.config?.isAgentsEnabled() ? [agentsCommand] : []),
      btwCommand,
      branchCommand,
      subtaskCommand,
      clearCommand,
      newCommand,
      commandsCommand,
      compactCommand,
      copyCommand,
      corgiCommand,
      editorCommand,
      effortCommand,
      exportCommand,
      helpCommand,
      shortcutsCommand,
      hooksCommand,
      diffCommand,
      reviewCommand,
      insightsCommand,
      initCommand,
      ...(this.config?.getMcpEnabled() === false
        ? [
            {
              name: 'mcp',
              description:
                'Manage configured Model Context Protocol (MCP) servers',
              kind: CommandKind.BUILT_IN,
              autoExecute: false,
              subCommands: [],
              action: async (
                _context: CommandContext,
              ): Promise<MessageActionReturn> => ({
                type: 'message',
                messageType: 'error',
                content: 'MCP is disabled by settings.',
              }),
            },
          ]
        : [mcpCommand]),
      memoryCommand,
      modelCommand,
      marketplaceCommand,
      pluginsCommand,
      ...(this.config?.isPlanEnabled() ? [planCommand] : []),
      goalCommand,
      crontabCommand,
      policiesCommand,
      profileCommand,
      ...(isDevelopment ? [keyboardDebugCommand, keyboardContextsCommand] : []),
      quitCommand,
      rewindCommand,
      continueCommand,
      renameCommand,
      resumeCommand,
      usageCommand,
      statusCommand,
      addDirCommand,
      contextCommand,
      contextWindowCommand,
      themeCommand,
      toolsCommand,
      outputStyleCommand,
      ...(this.config?.isSkillsSupportEnabled()
        ? this.config?.getSkillManager()?.isAdminEnabled() === false
          ? [
              {
                name: 'skills',
                description: 'Manage agent skills',
                kind: CommandKind.BUILT_IN,
                isSafeConcurrent: true,
                autoExecute: false,
                subCommands: [],
                action: async (
                  _context: CommandContext,
                ): Promise<MessageActionReturn> => ({
                  type: 'message',
                  messageType: 'error',
                  content: 'Agent skills are disabled by settings.',
                }),
              },
            ]
          : [skillsCommand]
        : []),
      settingsCommand,
      statuslineCommand,
      tasksCommand,
      workflowsCommand,
      vimCommand,
      ...terminalSetupCommands,
    ];
    // 【補足】`(cmd): cmd is SlashCommand => ...` は型ガード付きのアロー関数。filter の結果の型から null が除かれ、
    // SlashCommand[] として扱えるようになる（型ガードが無いと (SlashCommand | null)[] のまま）。
    const commands = allDefinitions.filter(
      (cmd): cmd is SlashCommand => cmd !== null,
    );
    return commands;
  }
}
