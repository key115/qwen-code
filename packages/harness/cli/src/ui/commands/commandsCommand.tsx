/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: スラッシュコマンド /commands の定義。カスタムコマンド
// （ユーザーが用意したコマンド定義ファイル）を読み直したうえで、利用可能な全スラッシュコマンドを
// CommandsList ダイアログで一覧表示する。
import {
  type CommandContext,
  type SlashCommand,
  type SlashCommandActionReturn,
  CommandKind,
} from './types.js';
import { CommandsList } from '../components/views/CommandsList.js';

/**
 * Action for `/commands`.
 * Reloads custom commands, then displays an interactive dialog listing
 * all registered slash commands grouped by kind.
 */
// /commands はカスタムコマンドを再読み込みし、登録されているスラッシュコマンドを種類別に並べた対話式のダイアログを開く。
async function commandsAction(
  context: CommandContext,
): Promise<void | SlashCommandActionReturn> {
  // Reload commands first so the list is up-to-date
  // 最新の一覧を表示するため、先にコマンドを再読み込みする。
  context.ui.reloadCommands();

  return {
    type: 'custom_dialog',
    component: <CommandsList onClose={() => context.ui.removeComponent()} />,
  };
}

export const commandsCommand: SlashCommand = {
  name: 'commands',
  description: 'Reload and list all available slash commands',
  kind: CommandKind.BUILT_IN,
  autoExecute: true,
  isSafeConcurrent: true,
  action: commandsAction,
};
