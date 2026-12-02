/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { CommandKind, type SlashCommand } from '../ui/commands/types.js';

// 【補足】このファイルの役割: TUI 用のスラッシュコマンド（SlashCommand）のうち、ACP クライアント（IDE）から
// 利用可能なものを選別し、ACP の available_commands_update 通知用の形に変換する。
// acpSessionHost.ts で `commands.filter(isCommandAvailableInAcp).map(toAcpSupportedCommand)` として使われる。
// TUI 専用の対話ダイアログを開くような組み込みコマンドは IDE では動かないため、許可リスト方式で絞っている【推測】。

// 【補足】ACP クライアントに広告する 1 コマンド分の情報。argumentHint は入力補完のヒント（文字列か配列、無ければ null）。
export interface AcpSupportedCommand {
  name: string;
  description: string;
  argumentHint?: string | readonly string[] | null;
}

// 【補足】ACP で使ってよい組み込み（BUILT_IN）コマンドの許可リスト。
// 逆に ACP_EXCLUDED_DYNAMIC_COMMANDS は、通常は許可される種類でも除外するコマンド（'loop' は繰り返し実行系で IDE 非対応【推測】）。
const ACP_SUPPORTED_BUILT_IN_COMMANDS = new Set(['rewind', 'rename', 'goal']);
const ACP_EXCLUDED_DYNAMIC_COMMANDS = new Set(['loop']);

// 【補足】判定順: 非表示 → 不可 / 除外リスト → 不可 / 組み込み → 許可リストにあれば可 /
// それ以外はスキル・プラグイン・MCP プロンプト・ワークフロー・動的コマンドの種類なら可（それ以外の種類は不可）。
export function isCommandAvailableInAcp(command: SlashCommand): boolean {
  if (command.hidden === true) {
    return false;
  }

  if (ACP_EXCLUDED_DYNAMIC_COMMANDS.has(command.name)) {
    return false;
  }

  if (command.kind === CommandKind.BUILT_IN) {
    return ACP_SUPPORTED_BUILT_IN_COMMANDS.has(command.name);
  }

  return (
    command.kind === CommandKind.SKILL ||
    command.kind === CommandKind.PLUGIN ||
    command.kind === CommandKind.MCP_PROMPT ||
    command.kind === CommandKind.WORKFLOW ||
    command.kind === CommandKind.DYNAMIC
  );
}

// 【補足】ACP 向けの表示情報に変換する。rewind は ACP ではメッセージ ID を引数に取る形で動くため説明文と引数ヒントを
// 専用のものに差し替え、rename は引数ヒントだけ '<title>' を付与する。その他は元の説明と引数ヒント
// （argumentHint → argNames → null の順で採用）をそのまま使う。
export function toAcpSupportedCommand(
  command: SlashCommand,
): AcpSupportedCommand {
  if (command.name === 'rewind') {
    return {
      name: command.name,
      description:
        'Rewind conversation and checkpointed files to before a user message by id',
      argumentHint: '<message-id>',
    };
  }

  if (command.name === 'rename') {
    return {
      name: command.name,
      description: command.description ?? '',
      argumentHint: '<title>',
    };
  }

  return {
    name: command.name,
    description: command.description ?? '',
    argumentHint: command.argumentHint ?? command.argNames ?? null,
  };
}
