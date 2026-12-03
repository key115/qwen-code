/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Process-wide entry clock.
 *
 * `main()` marks the clock early so later startup stages (and local structured
 * logs) can measure elapsed time without threading timestamps through their
 * parameters.
 */
// プロセス共通の起動時計。
// `main()` の早い段階で開始時刻を記録する。
// その後の起動処理やローカルの構造化ログで、各関数の引数に時刻を渡さずに経過時間を
// 測れる。
// 【補足】このファイルの役割: 起動性能計測のための「時計」をモジュールレベルの変数として保持する。
// 主な呼び出し元: src/qwen.tsx（markProcessStart()/endCliStartup()）、startup/rootCommandHandler.ts
// （sinceProcessStartMs()）。startupProfiler は core の起動プロファイラーで、start() でフェーズ計測を始め、
// 返ってきたハンドルの end() で終了時刻を記録する（'cli_startup' 全体と 'parse_arguments' 引数解析）。
// ES モジュールのトップレベル変数はモジュール内で 1 つだけ存在するので、Java の static フィールドに近い。
import { startupProfiler, type StartupPhaseHandle } from '@qwen-code/core';

let mainStartTime: number | undefined;
let cliStartupPhaseHandle: StartupPhaseHandle | undefined;
let parseArgsTimerHandle: StartupPhaseHandle | undefined;

/** Marks main() entry; safe to call again (tests, repeated main runs). */
// main() の開始時刻を記録する。テストや main の繰り返し実行で再度呼んでも問題ない。
export function markProcessStart(): void {
  stopParseArgsTimer();
  endCliStartup();
  mainStartTime = Date.now();
  cliStartupPhaseHandle = startupProfiler.start('cli_startup');
}

/** Milliseconds since main() started, or undefined when not yet marked. */
// main() の開始からの経過ミリ秒。未記録なら undefined。
export function sinceProcessStartMs(): number | undefined {
  return mainStartTime === undefined ? undefined : Date.now() - mainStartTime;
}

// 【補足】起動フェーズ（cli_startup）の計測を終える。2 回呼んでも安全（ハンドルを undefined に戻すため）。
export function endCliStartup(): void {
  cliStartupPhaseHandle?.end();
  cliStartupPhaseHandle = undefined;
}

// 【補足】コマンドライン引数解析（parse_arguments）フェーズの計測開始／終了。
export function startParseArgsTimer(): void {
  stopParseArgsTimer();
  parseArgsTimerHandle = startupProfiler.start('parse_arguments');
}

export function stopParseArgsTimer(): void {
  parseArgsTimerHandle?.end();
  parseArgsTimerHandle = undefined;
}

/** Resets the clock for tests. */
// テスト用に時計をリセットする。
export function resetProcessStartForTesting(): void {
  stopParseArgsTimer();
  endCliStartup();
  mainStartTime = undefined;
  cliStartupPhaseHandle = undefined;
  parseArgsTimerHandle = undefined;
}
