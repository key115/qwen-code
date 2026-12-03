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
// 【補足】このファイルの役割: スマホ等からのリモート制御（Remote Control / bridge）経由で
// 届いたスラッシュコマンドを、ローカル TUI と同じように実行してよいかを判定するための部品。
// 対話的な UI（ダイアログ等）を前提とするコマンドを遠隔から実行すると画面が固まったり危険な操作に
// なりうるため、許可リスト方式で絞っている。主な利用箇所: ui/AppContainer.tsx の判定関数。

import type { BridgeCommandType, SlashCommand } from '../ui/commands/types.js';

/**
 * Built-in commands that are safe to execute when triggered via remote
 * control / bridge sessions.
 */
// リモート制御やブリッジのセッションから安全に呼び出せる
// 組み込みコマンド。
// 【補足】ここに無い組み込みコマンドは、bridgeCommandType で明示的に許可されていない限り拒否される
// （判定は ui/AppContainer.tsx 側）。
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
// 【補足】`typeof x === 'function'` で「値そのもの」か「値を返す関数」かを実行時に見分けている。
// undefined を返した場合は、そのコマンドに遠隔実行用の種別指定が無いことを意味する。
export function getBridgeCommandType(
  command: SlashCommand,
  args: string,
  input: string,
): BridgeCommandType | undefined {
  // 【補足】bridgeCommandType は「固定値」または「(args, ctx) => 種別」のどちらかを取りうるユニオン型のプロパティ。
  const bridgeCommandType = command.bridgeCommandType;
  return typeof bridgeCommandType === 'function'
    ? bridgeCommandType(args, { input, command })
    : bridgeCommandType;
}

/**
 * Build a standard "not available over Remote Control" rejection decision.
 */
// リモート制御では利用できない場合の、標準の拒否結果を作る。
// 【補足】戻り値型 `{ allow: false; message: string }` の `false` はリテラル型で、「必ず false」であることを
// 型として表している。呼び出し側の判定結果ユニオン（allow: true | false）と組み合わせて使われる。
export function buildBridgeBlockedDecision(commandName: string): {
  allow: false;
  message: string;
} {
  return {
    allow: false,
    message: `/${commandName} isn't available over Remote Control.`,
  };
}
