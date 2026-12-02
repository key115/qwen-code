/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: CLI 引数と stdin の状態から「対話モード（TUI）で起動すべきか」を判定する。
// 主な呼び出し元: packages/cli/src/config/config.ts（設定読み込み時の interactive 判定）、
// packages/cli/src/llm.tsx（起動処理の分岐）。
// 判定ルール:
// - `-i/--prompt-interactive` が指定されていれば常に対話モード
// - それ以外は、クエリ（位置引数）も `-p/--prompt` も無く、かつ stdin が端末（TTY）のときだけ対話モード
//   （パイプ入力 `echo foo | qwen` などは非対話モードになる）
// 第 2 引数はデフォルト引数（default parameter）で、テストから TTY 状態を差し替えられるようにしている。
export function isInteractiveInvocation(
  args: {
    promptInteractive?: string;
    query?: string;
    prompt?: string;
  },
  stdinIsTTY = process.stdin.isTTY ?? false,
): boolean {
  return Boolean(
    args.promptInteractive || (!args.query && !args.prompt && stdinIsTTY),
  );
}
