/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type * as vscode from 'vscode';

// 【補足】このファイルの役割:
// - 拡張全体で使う簡易ロガー。`logger.info(...)` などで呼ぶと、現在の出力先（sink）に書き込む。
// - 起動直後は console に出し、packages/vscode-ide-companion/src/extension.ts の activate() が
//   createLogger(outputChannel, redactLogCredentials) を呼んだ後は VS Code の「出力」パネル
//   （OutputChannel）に書き込むよう切り替わる。
// - ログに API キー等が漏れないよう、オブジェクトを JSON 化するときに機密っぽいキーの値を伏せ字にする。
// - `import type * as vscode` は型だけを使う import なので、vscode モジュールが無い環境（単体テストなど）でも読み込める。

export const LOG_LEVELS = ['debug', 'error', 'info', 'log', 'warn'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

// 【補足】ログの実際の書き込み先を表す関数型（Strategy パターン）。差し替えることで出力先を変える。
type LogSink = (level: LogLevel, args: unknown[]) => void;

// 【補足】伏せ字にするキー名（小文字化し '-' と '_' を除いた形で比較する。例: "api_key" や "API-Key" も一致）。
const sensitiveKeys = new Set([
  'accesstoken',
  'apikey',
  'authorization',
  'cookie',
  'password',
  'refreshtoken',
  'secret',
  'token',
]);

const defaultSink: LogSink = (level, args) => {
  globalThis.console[level](...args);
};

// 【補足】モジュールスコープの可変変数（ESM モジュールは 1 度だけ評価されるので、実質シングルトンの状態）。
let sink = defaultSink;

// 【補足】ログ引数 1 個を文字列化する。文字列はそのまま、Error はスタックトレース、それ以外は JSON 化。
// JSON.stringify の replacer 関数で、各キー・値ごとに以下を行う:
// - 機密キーの値 → '<redacted>'
// - bigint（JSON.stringify は通常例外を投げる）→ "123n" のような文字列
// - ネストした Error → スタックトレース
// - 循環参照（同じオブジェクトを 2 回目に見たとき）→ '[Circular]'（WeakSet で既出を記録）
// JSON.stringify が undefined を返す値（関数など）や例外時は String(value) にフォールバックする。
function formatValue(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }
  if (value instanceof Error) {
    return value.stack ?? value.message;
  }

  const seen = new WeakSet<object>();
  try {
    return (
      JSON.stringify(value, (key, nestedValue: unknown) => {
        const normalizedKey = key.replace(/[-_]/g, '').toLowerCase();
        if (sensitiveKeys.has(normalizedKey)) {
          return '<redacted>';
        }
        if (typeof nestedValue === 'bigint') {
          return `${nestedValue}n`;
        }
        if (nestedValue instanceof Error) {
          return nestedValue.stack ?? nestedValue.message;
        }
        if (typeof nestedValue === 'object' && nestedValue !== null) {
          if (seen.has(nestedValue)) {
            return '[Circular]';
          }
          seen.add(nestedValue);
        }
        return nestedValue;
      }) ?? String(value)
    );
  } catch {
    return String(value);
  }
}

export function formatLogArgs(args: unknown[]): string {
  return args.map(formatValue).join(' ');
}

export function isLogLevel(value: unknown): value is LogLevel {
  return LOG_LEVELS.includes(value as LogLevel);
}

// 【補足】出力先を console に戻す（主にテストや拡張の終了処理用）。
export function resetLoggerSink(): void {
  sink = defaultSink;
}

// 【補足】各ファイルが import して使うロガー本体。呼び出し時点の sink を参照するので、
// createLogger() で後から出力先を差し替えても、既に import 済みのコードにも反映される。
export const logger = {
  debug: (...args: unknown[]) => sink('debug', args),
  error: (...args: unknown[]) => sink('error', args),
  info: (...args: unknown[]) => sink('info', args),
  log: (...args: unknown[]) => sink('log', args),
  warn: (...args: unknown[]) => sink('warn', args),
};

// 【補足】出力先を VS Code の OutputChannel に切り替える。各行は "[INFO] ..." の形式で、
// sanitize（extension.ts では認証情報のマスク処理）を通してから書き込む。
// OutputChannel が既に破棄されているなどで書き込みに失敗したら console に出す。
// 名前に反してロガーを返すのではなく、モジュール内の sink を差し替える（戻り値は void）。
export function createLogger(
  outputChannel: vscode.OutputChannel,
  sanitize: (message: string) => string = (message) => message,
): void {
  sink = (level, args) => {
    const label = level === 'log' ? 'INFO' : level.toUpperCase();
    const line = sanitize(`[${label}] ${formatLogArgs(args)}`);
    try {
      outputChannel.appendLine(line);
    } catch {
      globalThis.console[level](line);
    }
  };
}
