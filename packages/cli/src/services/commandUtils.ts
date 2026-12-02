/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Utility functions for slash command mode filtering.
 *
 * This module provides the core capability-based filtering logic that replaces
 * the hardcoded ALLOWED_BUILTIN_COMMANDS_NON_INTERACTIVE whitelist.
 *
 * 日本語
 * スラッシュコマンドを実行モードで絞り込むためのユーティリティ関数群。
 *
 * このモジュールは、ハードコードされていた許可リスト ALLOWED_BUILTIN_COMMANDS_NON_INTERACTIVE に代わる、
 * 能力（capability）ベースの絞り込みロジックの中核を提供する。
 */

// 【補足】このファイルの役割: 各コマンドが宣言する supportedModes（'interactive' | 'non_interactive' | 'acp'）
// に基づいてモード別にコマンドを絞り込むことと、無効化リスト照合用の名前一覧を作ること。
// - 呼び出し元: CommandService.ts（create() の無効化処理と getCommandsForMode()）、
//   commandMetadata.ts の formatSupportedModes()、nonInteractiveCliCommands.ts など。

import {
  CommandKind,
  type ExecutionMode,
  type SlashCommand,
} from '../ui/commands/types.js';
import { skillRestrictionNames } from '@qwen-code/qwen-code-core';

/**
 * Every name a `slashCommands.disabled` entry can gate this command with,
 * normalized for comparison against a denylist.
 *
 * A skill command's registry name carries its extension prefix (`rust:pdf`)
 * while an entry written before that prefix existed holds the authored name
 * (`pdf`), so both are returned and the denylist can match either. This is the
 * matcher the gate uses (`CommandService.create`) and the surfaces that must
 * report the same verdict use — a message-only copy of it drifts the moment
 * one side learns about a spelling the other does not.
 *
 * 日本語
 * `slashCommands.disabled` のエントリがこのコマンドを無効化するのに使い得るすべての名前を、
 * 拒否リストとの比較用に正規化して返す。
 *
 * スキルコマンドのレジストリ名は拡張機能の接頭辞を持つ（`rust:pdf`）一方、その接頭辞ができる前に
 * 書かれたエントリは作者が付けた名前（`pdf`）を持つ。そのため両方を返し、拒否リストがどちらにも一致できる
 * ようにする。これは無効化の判定（`CommandService.create`）が使う照合関数であり、同じ判定結果を報告すべき
 * 表示箇所も同じものを使う。メッセージ用だけの複製を作ると、片方だけが新しい綴りを知った時点で食い違いが生じる。
 * 【補足】例: { name: 'rust:pdf', skillDetail: { authoredName: 'pdf' }, altNames: ['p'] } → ['rust:pdf', 'pdf', 'p']。
 * スキル名の正規化は core の skillRestrictionNames()（packages/core/src/skills/types.ts）に委譲する。
 */
export function commandRestrictionNames(
  cmd: Pick<SlashCommand, 'name' | 'altNames' | 'skillDetail' | 'workflowName'>,
): string[] {
  const names = cmd.skillDetail
    ? skillRestrictionNames(cmd.skillDetail)
    : [cmd.name.trim().toLowerCase()];
  return [
    ...names,
    // An extension workflow renamed on a collision still answers to the name
    // its extension documents.
    // 衝突によってリネームされた拡張機能のワークフローも、その拡張機能が文書化している名前で照合できる。
    ...(cmd.workflowName ? [cmd.workflowName.trim().toLowerCase()] : []),
    ...(cmd.altNames ?? []).map((name) => name.trim().toLowerCase()),
  ];
}

/**
 * Returns the effective list of execution modes for a command.
 *
 * All commands must explicitly declare `supportedModes` (Phase 2+ requirement).
 * If a command omits it, this function falls back to a conservative default
 * based on `CommandKind` — built-in commands default to interactive-only,
 * while file/skill/mcp-prompt commands default to all modes.
 *
 * 日本語
 * コマンドの実効的な実行モード一覧を返す。
 *
 * すべてのコマンドは `supportedModes` を明示的に宣言しなければならない（Phase 2 以降の要件）。
 * 省略された場合、この関数は `CommandKind` に基づく保守的な既定値にフォールバックする。
 * 組み込みコマンドは対話モードのみ、ファイル／スキル／MCP プロンプトのコマンドは全モードが既定。
 *
 * @param cmd The slash command to evaluate.（評価対象のスラッシュコマンド）
 * @returns The list of execution modes in which the command is available.（コマンドが利用可能な実行モードの一覧）
 */
export function getEffectiveSupportedModes(cmd: SlashCommand): ExecutionMode[] {
  // Explicit declaration is always authoritative.
  // 明示的な宣言が常に最優先。
  if (cmd.supportedModes !== undefined) {
    return cmd.supportedModes;
  }

  // Fallback based on CommandKind for commands that omit supportedModes.
  // Built-in commands without a declaration are conservative (interactive only).
  // File / skill / MCP-prompt commands retain their historical all-mode behavior.
  //
  // 日本語
  // supportedModes を省略したコマンドは CommandKind に基づいてフォールバックする。
  // 宣言の無い組み込みコマンドは保守的に扱う（対話モードのみ）。
  // ファイル／スキル／MCP プロンプトのコマンドは、従来どおり全モードで動く挙動を維持する。
  switch (cmd.kind) {
    case CommandKind.BUILT_IN:
      return ['interactive'];
    case CommandKind.FILE:
    case CommandKind.SKILL:
    case CommandKind.MCP_PROMPT:
      return ['interactive', 'non_interactive', 'acp'];
    default:
      return ['interactive'];
  }
}

/**
 * Filters a list of commands to those available in the given execution mode.
 *
 * This function replaces `filterCommandsForNonInteractive`. It does NOT filter
 * out hidden commands — that responsibility belongs to the caller (e.g.,
 * CommandService.getCommandsForMode).
 *
 * 日本語
 * コマンド一覧を、指定した実行モードで利用可能なものだけに絞り込む。
 *
 * この関数は `filterCommandsForNonInteractive` を置き換えるもの。非表示（hidden）コマンドの除外は
 * 行わない。それは呼び出し側（例: CommandService.getCommandsForMode）の責務。
 *
 * @param commands The full list of loaded commands.（読み込まれた全コマンドの一覧）
 * @param mode The target execution mode.（対象の実行モード）
 * @returns Commands that support the given mode.（指定モードをサポートするコマンド）
 */
export function filterCommandsForMode(
  commands: readonly SlashCommand[],
  mode: ExecutionMode,
): SlashCommand[] {
  return commands.filter((cmd) =>
    getEffectiveSupportedModes(cmd).includes(mode),
  );
}
