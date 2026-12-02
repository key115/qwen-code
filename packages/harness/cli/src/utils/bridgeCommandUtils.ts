/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Shared helpers for bridge/remote slash command safety gating.
 * Used by both the interactive TUI (AppContainer) and the non-interactive
 * (headless/remote-worker) paths.
 */
// ブリッジやリモートからスラッシュコマンドを安全に実行できるか判定する共通処理。
// 対話型 TUI（AppContainer）と非対話型の経路（ヘッドレス、
// リモートワーカー）の両方で使う。

import type { BridgeCommandType, SlashCommand } from '../ui/commands/types.js';

/**
 * Built-in commands that are safe to execute when triggered via remote
 * control / bridge sessions.
 */
// リモート制御やブリッジのセッションから安全に呼び出せる
// 組み込みコマンド。
export const BRIDGE_SAFE_BUILTIN_COMMANDS = new Set([
  'clear',
  'compact',
  'release-notes',
  'usage',
]);

/**
 * Resolve the `bridgeCommandType` for a slash command, calling it if it's
 * a function (some commands determine their type dynamically based on args).
 */
// スラッシュコマンドの `bridgeCommandType` を求める。
// 引数に応じて種別を決めるコマンドでは関数になっているので、呼び出して値を得る。
export function getBridgeCommandType(
  command: SlashCommand,
  args: string,
  input: string,
): BridgeCommandType | undefined {
  const bridgeCommandType = command.bridgeCommandType;
  return typeof bridgeCommandType === 'function'
    ? bridgeCommandType(args, { input, command })
    : bridgeCommandType;
}

/**
 * Build a standard "not available over Remote Control" rejection decision.
 */
// リモート制御では利用できない場合の、標準の拒否結果を作る。
export function buildBridgeBlockedDecision(commandName: string): {
  allow: false;
  message: string;
} {
  return {
    allow: false,
    message: `/${commandName} isn't available over Remote Control.`,
  };
}
