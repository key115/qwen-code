/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { writeStderrLine } from './stdioHelpers.js';

// These helpers live in a leaf module (no import of cli.ts or llm.tsx) so
// both the entry point and the lazily-loaded llm.tsx can share them. A
// static import of cli.ts from llm.tsx makes esbuild hoist the entry into a
// shared chunk under `splitting: true`, which silently disables the bootstrap
// guard at the bottom of cli.ts and leaves the bundled CLI dead.
//
// 日本語
// これらのヘルパーは、エントリーポイントと遅延読み込みする llm.tsx の両方で共有できるよう、
// cli.ts や llm.tsx をインポートしない末端のモジュールに置く。
// llm.tsx が cli.ts を静的にインポートすると、esbuild は `splitting: true` の場合に
// エントリーポイントを共有チャンクに移し、cli.ts の末尾の起動チェックが通知なしに無効になる。
// その結果、バンドル版の CLI は起動しなくなる。

function getErrnoCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') {
    return undefined;
  }
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

export function isExpectedPtyRaceError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }

  const message = error.message;
  const code = getErrnoCode(error);

  // The direction of the failed I/O does not change the class of the race:
  // `write EIO` is the same pty teardown as `read EIO`, only observed from the
  // other side. It is what Ink's throttled log write raises once the terminal
  // is closed or detached, and node delivers it asynchronously out of the
  // stream write callback, so it lands here as an uncaughtException (#11783).
  //
  // 日本語
  // 入出力のどちらが失敗しても、競合の種類は変わらない。
  // `write EIO` と `read EIO` は、同じ PTY の終了処理を別々の側から観測したもの。
  // 端末が閉じるか切断されると、Ink の間隔制限付きログ書き込みでこのエラーが発生する。
  // Node.js はこれをストリームの書き込みコールバックから非同期に伝えるため、
  // ここに uncaughtException として届く（#11783）。
  if (
    (code === 'EIO' && message.includes('read')) ||
    message.includes('read EIO') ||
    (code === 'EIO' && message.includes('write')) ||
    message.includes('write EIO')
  ) {
    return true;
  }

  if (
    (code === 'EAGAIN' && message.includes('read')) ||
    message.includes('read EAGAIN')
  ) {
    return true;
  }

  return (
    message.includes('ioctl(2) failed, EBADF') ||
    message.includes('Cannot resize a pty that has already exited')
  );
}

/**
 * The process-level `uncaughtException` handler registered at the entry point,
 * before the session ID (and thus the debug-log path) is known. Benign PTY
 * teardown races are suppressed; anything else is reported to stderr and fatal.
 *
 * `setupUncaughtExceptionHandler` in llm.tsx removes this handler and
 * installs a session-aware replacement once interactive startup is far enough
 * along to leave the alternate screen and write the debug file. Exactly one
 * listener must be active: two would conflict (the first calls `process.exit`
 * before the second runs) and this basic one lacks the visibility behavior.
 *
 * 日本語
 * エントリーポイントで登録するプロセス全体の `uncaughtException` ハンドラー。
 * セッション ID が未確定で、デバッグログのパスがまだ分からない段階で使う。
 * 害のない PTY 終了時の競合は抑制し、それ以外は標準エラーに報告して異常終了する。
 * llm.tsx の `setupUncaughtExceptionHandler` は、対話モードの起動が、端末の代替画面を抜けて
 * デバッグファイルを書ける段階まで進んだ時点で、このハンドラーをセッション対応版に入れ替える。
 * 有効なリスナーは必ず 1 つ。2 つあると、先のリスナーが次のリスナーより先に `process.exit` を呼び、
 * こちらの基本版にはエラーを見える状態で表示する処理がないため、後続の処理が機能しない。
 */
export function handleUncaughtException(error: unknown): void {
  if (isExpectedPtyRaceError(error)) {
    return;
  }

  if (error instanceof Error) {
    writeStderrLine(error.stack ?? error.message);
  } else {
    writeStderrLine(String(error));
  }
  process.exit(1);
}
