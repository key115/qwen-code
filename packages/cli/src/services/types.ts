/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: スラッシュコマンドのローダー（読み込み元）が実装すべき
// インターフェース ICommandLoader を定義する。CommandService.ts がこのインターフェースの配列を受け取り、
// 各ローダーの結果を統合する。実装例: McpPromptLoader.ts、FileCommandLoader、
// interactive-mod-session.ts（Mods 由来のコマンド）。
// `import type` は型としてのみ使う import で、コンパイル後の JS からは消える（実行時の依存にならない）。
import type { SlashCommand } from '../ui/commands/types.js';

/**
 * Defines the contract for any class that can load and provide slash commands.
 * This allows the CommandService to be extended with new command sources
 * (e.g., file-based, remote APIs) without modification.
 *
 * Loaders should receive any necessary dependencies (like Config) via their
 * constructor.
 *
 * 日本語
 * スラッシュコマンドを読み込んで提供できるクラスが満たすべき契約を定義する。
 * これにより CommandService を変更することなく、新しいコマンドの取得元
 * （例: ファイルベース、リモート API）で拡張できる。
 *
 * ローダーは必要な依存（Config など）をコンストラクタ経由で受け取るべきである。
 */
export interface ICommandLoader {
  /**
   * Discovers and returns a list of slash commands from the loader's source.
   *
   * 日本語
   * ローダーの取得元からスラッシュコマンドを探索し、その一覧を返す。
   * 【補足】AbortSignal は Java の Future.cancel() に近いキャンセル通知の仕組み。
   * CommandService.create() は受け取った signal を各ローダーにそのまま渡すだけで、AbortController を
   * 持つその呼び出し元（ui/hooks/slashCommandProcessor.ts など）が abort() を呼ぶと signal.aborted が true になる。
   * @param signal An AbortSignal to allow cancellation. （キャンセルを可能にする AbortSignal。）
   * @returns A promise that resolves to an array of SlashCommand objects. （SlashCommand オブジェクトの配列で解決される Promise。）
   */
  loadCommands(signal: AbortSignal): Promise<SlashCommand[]>;
}
