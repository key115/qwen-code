/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SlashCommand } from '../ui/commands/types.js';

/**
 * Defines the contract for any class that can load and provide slash commands.
 * This allows the CommandService to be extended with new command sources
 * (e.g., file-based, remote APIs) without modification.
 *
 * Loaders should receive any necessary dependencies (like Config) via their
 * constructor.
 */
// スラッシュコマンドを読み込んで提供するクラスのインターフェースを定義する。
// これにより、CommandService 自体を変更せずに、
// ファイルやリモート API など新しいコマンドの取得元を追加できる。
// Config などの依存先は、ローダーのコンストラクターで
// 受け取る。
export interface ICommandLoader {
  /**
   * Discovers and returns a list of slash commands from the loader's source.
   * @param signal An AbortSignal to allow cancellation.
   * @returns A promise that resolves to an array of SlashCommand objects.
   */
  // ローダーの取得元を探索し、見つかったスラッシュコマンドの一覧を返す。
  // 引数：signal：中止を許可する AbortSignal。
  // 戻り値：SlashCommand オブジェクトの配列に解決される Promise。
  loadCommands(signal: AbortSignal): Promise<SlashCommand[]>;
}

export interface CommandConflict {
  name: string;
  losers: Array<{
    command: SlashCommand;
    renamedTo: string;
    reason: SlashCommand;
  }>;
}
