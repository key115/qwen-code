/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Minimal stderr logger. The repository bans `console`; a daemon still needs
 * operator-facing diagnostics, and stderr is the right channel for them
 * (stdout carries the machine-readable listening line only).
 *
 * 日本語
 * 最小限の stderr 用ロガー。リポジトリでは `console` の使用が禁止されているが、デーモンには運用者向けの
 * 診断出力が必要で、その出力先としては stderr が適切である
 * （stdout は機械可読な「待ち受け開始（listening）」の 1 行だけを流すため）。
 */

// 【補足】このファイルの役割: qwen-live デーモン全体で使う LiveLogger を提供する。
// - 生成元: packages/qwen-live/src/index.ts（--debug 指定時は 'debug'）、daemon.ts、
//   orchestrator/live-session.ts、host/live-host-coordinator.ts など（注入が無い場合の既定値）
// - 出力形式: "[qwen-live] <ISO 時刻> <LEVEL> <message>"
// - テスト: packages/qwen-live/src/logger.test.ts

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

// 【補足】レベルの大小比較用の数値。Record<K, V> は「キー K すべてに値 V を持つオブジェクト」の型で、
// Java の EnumMap に近い使い方をしている。
const LEVEL_ORDER: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

// 【補足】コンストラクタ引数を省略すると環境変数 QWEN_LIVE_LOG_LEVEL を使い、それも無ければ 'info'。
// `private readonly minLevel` はパラメータプロパティ（引数宣言と同時にフィールドを定義する TS の構文）。
// 環境変数は `as` で型を付けているだけで検証していないため、不正な値は write() 内の `?? 20`
// で info 相当として扱われる。
export class LiveLogger {
  constructor(
    private readonly minLevel: LogLevel = (process.env[
      'QWEN_LIVE_LOG_LEVEL'
    ] as LogLevel | undefined) ?? 'info',
  ) {}

  get debugEnabled(): boolean {
    return this.minLevel === 'debug';
  }

  private write(level: LogLevel, message: string): void {
    if (LEVEL_ORDER[level] < (LEVEL_ORDER[this.minLevel] ?? 20)) return;
    process.stderr.write(
      `[qwen-live] ${new Date().toISOString()} ${level.toUpperCase()} ${message}\n`,
    );
  }

  debug(message: string): void {
    this.write('debug', message);
  }
  info(message: string): void {
    this.write('info', message);
  }
  warn(message: string): void {
    this.write('warn', message);
  }
  error(message: string): void {
    this.write('error', message);
  }
}
