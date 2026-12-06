/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import readline from 'node:readline';
import { CoreEvent, coreEvents } from './events.js';
import { FatalAuthenticationError } from './errors.js';
import { createWorkingStdio, writeToStdout } from './stdio.js';
import { isHeadlessMode } from './headless.js';
import { BRAND_CLI_NAME } from '../config/brand.js';
import { raceWithAbortSignal } from './abort-race.js';

// 【補足】このファイルの役割: OAuth ログインでブラウザを開く前に、ユーザーの同意（Y/n）を得る。
// 主な呼び出し元: mcp/authorization.ts、mcp/connector/oauth/provider.ts（MCP サーバーの OAuth 認証）、
// cli/src/ui/components/mcpAuthSession.ts。
// 実行モードにより同意の取り方が変わる:
// - ヘッドレス（非対話）モード: 標準入力から readline で 1 行読み取る
// - 対話モード（TUI）: coreEvents に ConsentRequest イベントを発行し、UI 側のダイアログに答えてもらう

/**
 * Requests consent from the user for OAuth login.
 * Handles both interactive and non-interactive (headless) modes.
 *
 * 日本語
 * OAuth ログインについてユーザーに同意を求める。
 * 対話モードと非対話（ヘッドレス）モードの両方に対応する。
 * 【補足】signal（AbortSignal）が中断されると、回答待ちを打ち切って例外で抜ける（raceWithAbortSignal 参照）。
 */
export async function getConsentForOauth(
  prompt: string,
  signal?: AbortSignal,
): Promise<boolean> {
  signal?.throwIfAborted();
  const finalPrompt =
    (prompt ? prompt + ' ' : '') +
    'Opening authentication page in your browser. ';

  // 【補足】分岐の意図:
  // 1. ヘッドレスモードなら端末で直接 Y/n を聞く。
  // 2. ConsentRequest を購読しているリスナー（= TUI のダイアログ）がいれば UI に問い合わせる。
  // 3. どちらも無い（同意を得る手段が無い）なら、勝手にブラウザを開かず致命的エラーにする。
  if (isHeadlessMode()) {
    return getOauthConsentNonInteractive(finalPrompt, signal);
  } else if (coreEvents.listenerCount(CoreEvent.ConsentRequest) > 0) {
    return getOauthConsentInteractive(finalPrompt, signal);
  }
  throw new FatalAuthenticationError(
    'Authentication consent could not be obtained.\n' +
      `Please run ${BRAND_CLI_NAME} in an interactive terminal to authenticate, ` +
      'or use NO_BROWSER=true for manual authentication.',
  );
}

// 【補足】非対話モード用: 標準入力から 1 行読み、空入力または "y" なら同意（既定値 Yes）とみなす。
// readline は finally で必ず close し、stdin を掴んだままプロセスが終了できなくなるのを防ぐ。
async function getOauthConsentNonInteractive(
  prompt: string,
  signal?: AbortSignal,
) {
  const rl = readline.createInterface({
    input: process.stdin,
    output: createWorkingStdio().stdout,
    terminal: true,
  });

  const fullPrompt = prompt + 'Do you want to continue? [Y/n]: ';
  writeToStdout(`\n${fullPrompt}`);

  try {
    const result = new Promise<boolean>((resolve) => {
      rl.on('line', (answer) => {
        resolve(['y', ''].includes(answer.trim().toLowerCase()));
      });
    });
    return await (signal ? raceWithAbortSignal(result, signal) : result);
  } finally {
    rl.close();
  }
}

// 【補足】対話モード用: UI へ同意要求イベントを送り、UI が onConfirm コールバックを呼んだ時点で Promise を解決する。
// コールバック型の API を Promise に包む典型パターン（Java の CompletableFuture を complete する感覚に近い）。
async function getOauthConsentInteractive(
  prompt: string,
  signal?: AbortSignal,
) {
  const fullPrompt = prompt + '\n\nDo you want to continue?';
  const result = new Promise<boolean>((resolve) => {
    coreEvents.emitConsentRequest({
      prompt: fullPrompt,
      ...(signal ? { signal } : {}),
      onConfirm: (confirmed: boolean) => {
        resolve(confirmed);
      },
    });
  });
  return signal ? raceWithAbortSignal(result, signal) : result;
}
