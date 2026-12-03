/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SlashCommand } from '../ui/commands/types.js';

// 【補足】このファイルの役割: スラッシュコマンド（/help など）を供給する「ローダー」の共通
// インターフェースと、コマンド名衝突の記録型を定義する。
// 実装クラス: BuiltinCommandLoader / SkillCommandLoader / PluginCommandLoader /
// McpPromptLoader / WorkflowCommandLoader（いずれも同じ services ディレクトリ）。
// 利用側: CommandService.ts（ローダー群をまとめて読み込む）、SlashCommandResolver.ts（衝突解決）。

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

// 【補足】同名コマンドが複数のローダーから来たときの解決結果。name が衝突した名前、
// losers が元の名前を譲って改名された側のコマンドと、改名後の名前（renamedTo）・
// 改名の原因になった相手側のコマンド（reason）。SlashCommandResolver.trackConflict() が記録する。
export interface CommandConflict {
  name: string;
  losers: Array<{
    command: SlashCommand;
    renamedTo: string;
    reason: SlashCommand;
  }>;
}
