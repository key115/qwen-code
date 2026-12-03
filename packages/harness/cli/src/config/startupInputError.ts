/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: CLI 起動直後（引数解析の段階）のエラー表示と、例外の種類による
// 終了処理の振り分けに使うエラークラス群。
// - commands/index.ts が引数検証の失敗時に reportStartupInputError() を呼ぶ
// - qwen.tsx の main() が program.parseAsync() の catch で、
//   RootCommandExecutionError → 中身を投げ直す / StartupInputError → 表示済みなので再表示しない /
//   それ以外 → emitStartupError で表示、と振り分け、exitAfterCleanup で終了コード 1 で終わる。

import { runLogger, writeToStderr } from '@qwen-code/core';

/**
 * Typed error used to signal that a startup validation failure has already
 * been emitted to stderr and the CLI should exit with a non-zero code.
 */
// 起動時の検証エラーを標準エラー出力に報告済みで、CLI を
// ゼロ以外のコードで終了すべきことを表す型付きエラー。
export class StartupInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StartupInputError';
  }
}

/**
 * Wraps a failure thrown by the root command's own execution
 * (handleRootCommand) so main()'s parse epilogue can tell it apart from an argv
 * parsing failure and rethrow the original error untouched. Without this marker
 * the generic parse-error epilogue would swallow FatalError exit codes.
 */
// ルートコマンド自体の実行（handleRootCommand）で
// 発生した失敗を包む。main() の解析後の処理が引数解析の
// 失敗と区別し、元の例外をそのまま投げ直せるようにする。この印がなければ、
// 一般の解析エラー処理が FatalError の終了コードを失う。
// 【補足】`constructor(readonly reason: unknown)` は TypeScript のパラメータプロパティ構文で、
// 引数の宣言と同時に同名の readonly フィールドを定義・代入する（Java なら フィールド宣言 + this.reason = reason）。
export class RootCommandExecutionError extends Error {
  constructor(readonly reason: unknown) {
    super('Root command execution failed');
    this.name = 'RootCommandExecutionError';
  }
}

/**
 * Emit a user-facing error during pre-init startup (argv parsing), before the
 * Config object / Ink TUI exist. `runLogger.error` alone is invisible this early
 * — its sink is unattached, so it only reaches the diagnostic log file. We keep
 * that diagnostic record and additionally write to the real stderr via the
 * sanctioned escape hatch so the user actually sees the error.
 */
// Config や Ink TUI がまだ存在しない初期化前の
// 引数解析で、利用者向けにエラーを表示する。この段階では
// `runLogger.error` の表示先がまだ接続されておらず、
// 診断ログにしか届かない。その記録は残したうえで、
// 用意された専用の経路から実際の標準エラー出力にも書く。
export function emitStartupError(message: string): void {
  runLogger.error(message);
  writeToStderr(`${message}\n`);
}

/**
 * Reports a startup validation failure, then leaves via the bounded exit path.
 * Every argv validation branch shares this epilogue, so the exit policy
 * lives in one place instead of being restated per branch.
 */
// 起動時の検証失敗を報告し、時間制限のある終了経路で抜ける。
// すべての引数検証の分岐がこの後処理を共用し、
// 終了方針を 1 か所で定義する。
// 【補足】戻り値型 Promise<never> は「正常に値を返すことは決してない（必ず例外になる）」ことを表す。
// 実際にプロセスを終了するのはこの関数ではなく、StartupInputError を捕捉した qwen.tsx の
// main() 側の exitAfterCleanup()（上記コメントの「時間制限のある終了経路」はそちらを指す）。
export async function reportStartupInputError(message: string): Promise<never> {
  emitStartupError(message);
  throw new StartupInputError(message);
}
