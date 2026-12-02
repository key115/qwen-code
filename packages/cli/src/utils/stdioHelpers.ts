/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { stripVTControlCharacters } from 'node:util';

/**
 * Utility functions for writing to stdout/stderr in CLI commands.
 *
 * These helpers are used instead of console.log/console.error in standalone
 * CLI commands (like `qwen extensions list`) where the output IS the user-facing
 * result, not debug logging.
 *
 * For debug/diagnostic logging, use `createDebugLogger()` from @qwen-code/qwen-code-core.
 *
 * 日本語
 * CLI コマンドで標準出力や標準エラーに書き込むヘルパー。
 * `qwen extensions list` などの単体の CLI コマンドでは、出力がユーザー向けの結果になる。
 * デバッグログではないため、console.log や console.error の代わりにこのヘルパーを使う。
 * デバッグや診断のログには @qwen-code/qwen-code-core の `createDebugLogger()` を使う。
 */

// Control characters are intentionally stripped from daemon log lines.
//
// 日本語
// デーモンのログ行から制御文字を意図的に除く。
/* eslint-disable no-control-regex */
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f]/g;
export const LOG_LINE_UNSAFE_RE =
  /[\x00-\x1f\x7f-\x9f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g;
/* eslint-enable no-control-regex */

/**
 * Renders Store- or cause-derived free text safe for a single-line daemon
 * stderr/log sink: terminal escape sequences and C0/C1 controls are removed
 * first (`stripAnsiAndControl` removes them outright), then the
 * log-line-unsafe class — `\r`, U+2028/U+2029, bidi overrides and invisible
 * formatters — becomes a space, capped at 4096. The order is load-bearing:
 * the second step substitutes a space per character, so an escape sequence
 * reaching it would leave its `[2J` tail behind.
 *
 * 日本語
 * ストアや例外の原因から得た自由記述を、デーモンの標準エラーやログに安全な 1 行にする。
 * 端末のエスケープシーケンスと C0/C1 制御文字は `stripAnsiAndControl` で先に取り除く。
 * 続いて、ログ行に適さない `\r`、U+2028/U+2029、双方向の上書き、不可視の書式文字を
 * 空白に置き換え、4096 を上限とする。この順序が重要。後の処理は 1 文字ずつ空白に
 * 置き換えるため、エスケープシーケンスがそこまで届くと末尾の `[2J` が残る。
 */
export function sanitizeDaemonLogLine(text: string): string {
  return stripAnsiAndControl(text)
    .replace(LOG_LINE_UNSAFE_RE, ' ')
    .slice(0, 4096);
}

/**
 * Writes a message to stdout with a trailing newline.
 * Use for normal command output that the user expects to see.
 * Avoids double newlines if the message already ends with one.
 *
 * 日本語
 * メッセージの末尾に改行を付けて標準出力へ書く。
 * ユーザーが期待する、通常のコマンド出力に使う。
 * すでに改行で終わる場合は重ねて付けない。
 */
export const writeStdoutLine = (message: string): void => {
  process.stdout.write(message.endsWith('\n') ? message : `${message}\n`);
};

/**
 * Writes a message to stderr with a trailing newline.
 * Use for error messages in CLI commands.
 * Avoids double newlines if the message already ends with one.
 *
 * 日本語
 * メッセージの末尾に改行を付けて標準エラーへ書く。
 * CLI コマンドのエラーメッセージに使う。
 * すでに改行で終わる場合は重ねて付けない。
 */
export const writeStderrLine = (message: string): void => {
  process.stderr.write(message.endsWith('\n') ? message : `${message}\n`);
};

/**
 * `writeStdoutLine` that cannot throw.
 *
 * Same contract as `writeStderrLineSafe`: use it where the write is
 * incidental to the work in hand — an informational block whose reader
 * going away (`qwen … | head`) must not fail the command.
 *
 * 日本語
 * 例外を投げない `writeStdoutLine`。
 * `writeStderrLineSafe` と同様、書き込みが本来の処理に付随する場合にだけ使う。
 * `qwen … | head` などで案内の読み取り側がいなくなっても、コマンドを失敗させない場合が該当する。
 */
export const writeStdoutLineSafe = (message: string): void => {
  try {
    writeStdoutLine(message);
  } catch {
    // stdout is gone. Whatever this line had to say, its reader left.
    //
    // 日本語
    // 標準出力は閉じている。この行の内容にかかわらず、読み取り側はすでに終了した。
  }
};

/**
 * `writeStderrLine` that cannot throw.
 *
 * `process.stderr.write` throws on EPIPE or a closed fd — reachable whenever
 * the reader goes away (`qwen … | head`) or a daemon redirects its stderr. Most
 * of the CLI *wants* that to be loud, so this is not the default.
 *
 * Use it only where the write is incidental to the work in hand and failing it
 * would destroy something real: a diagnostic emitted mid-way through replaying
 * a transcript, say, where a throw would abandon the remaining records.
 *
 * 日本語
 * 例外を投げない `writeStderrLine`。
 * `process.stderr.write` は EPIPE や閉じたファイル記述子で例外を投げる。
 * `qwen … | head` などで読み取り側が終了した場合や、デーモンが標準エラーをリダイレクトした場合に起こり得る。
 * CLI の大半ではその失敗を明示する必要があるため、例外を抑えるのは既定の動作ではない。
 * 書き込みが本来の作業に付随し、失敗すると作業を失う箇所にだけ使う。
 * たとえばトランスクリプトの再生途中で診断を書き込むとき、例外を投げれば残りのレコードを再生できなくなる。
 */
export const writeStderrLineSafe = (message: string): void => {
  try {
    writeStderrLine(message);
  } catch {
    // stderr is gone. There is, definitionally, nowhere to report that.
    //
    // 日本語
    // 標準エラーは閉じているため、この状態を報告する出力先もない。
  }
};

/**
 * Clears the terminal screen.
 * Use instead of console.clear() to satisfy no-console lint rules.
 *
 * 日本語
 * 端末の画面を消去する。
 * no-console の lint ルールに従い、console.clear() の代わりに使う。
 */
export const clearScreen = (): void => {
  console.clear();
};

/**
 * Ignore a broken output pipe (`qwen … | head`, a daemon's closed redirect)
 * for the rest of this process.
 *
 * EPIPE arrives two ways when the reader goes away: a synchronous throw out
 * of the write (the `…Safe` writers above catch that) and an asynchronous
 * `'error'` event on the stream, which crashes the process as an unhandled
 * error unless a listener is present. This destroys the stream on the async
 * path — the convention `cost-ledger` and `nonInteractiveCli` use. Call it
 * once at the top of a command handler whose stdout IS its result, so a
 * reader that leaves cannot crash the process AFTER the work is done (for a
 * command that has already mutated state, that turns a completed action into
 * a crash-class exit). Idempotent listeners are fine — a CLI handler runs
 * once and the process then exits, so nothing detaches them.
 *
 * 日本語
 * このプロセスの残りの実行中は、閉じた出力パイプ（`qwen … | head`、
 * デーモンの閉じたリダイレクトなど）でのエラーを無視する。
 * 読み取り側がいなくなると、EPIPE は 2 通りに届く。書き込みが同期的に投げる例外は、上の
 * `…Safe` 関数が捕捉する。ストリームの非同期の `'error'` イベントにはリスナーが必要で、
 * なければ未処理エラーでプロセスが落ちる。ここでは `cost-ledger` や `nonInteractiveCli` と同じく、
 * 非同期の経路でストリームを破棄する。標準出力が処理結果になるコマンドのハンドラーの先頭で
 * 1 回呼び、読み取り側が終了しても、本来の作業が終わった後にプロセスがクラッシュしないようにする。
 * すでに状態を変更したコマンドでは、完了した操作が異常終了扱いになるのを防ぐ。
 * リスナーの処理は冪等なので、取り外す必要はない。CLI ハンドラーは 1 回実行した後に終了する。
 */
export const ignoreBrokenPipe = (): void => {
  process.stdout.on('error', (err: NodeJS.ErrnoException): void => {
    if (err.code === 'EPIPE') process.stdout.destroy();
  });
  process.stderr.on('error', (err: NodeJS.ErrnoException): void => {
    if (err.code === 'EPIPE') process.stderr.destroy();
  });
};

/**
 * Removes terminal escape sequences and residual C0/C1 control characters
 * from untrusted text. Mirrors `stripAnsiAndControl` exported from
 * `@qwen-code/qwen-code-core`: this file must stay resolvable from
 * `scripts/tests` (the e2e runner suite reaches it through
 * hosted-harness-profile), and that lane runs without a core build, so the
 * `./*` probed core subpath does not exist there. `stdioHelpers.test.ts`
 * asserts the copy against core's on a shared corpus that includes core's
 * OSC-8 case, so a core-side hardening or a local weakening reds that suite.
 *
 * 日本語
 * 信頼できないテキストから、端末のエスケープシーケンスと残りの C0/C1 制御文字を取り除く。
 * `@qwen-code/qwen-code-core` が公開する `stripAnsiAndControl` と同じ動作にする。
 * このファイルは `scripts/tests` から解決できる必要がある。その e2e 実行のテストが
 * hosted-harness-profile 経由でここに到達するが、テストは core をビルドせずに動くため、
 * 参照する core のサブパス `./*` がない。`stdioHelpers.test.ts` は core の OSC-8 のケースを
 * 含む共通データで両方の動作を照合し、core 側の強化やこちらの弱体化で結果に差が出れば失敗する。
 */
export function stripAnsiAndControl(text: string): string {
  return stripVTControlCharacters(text).replace(CONTROL_CHARS_RE, '');
}
