/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen serve --open-with-auth` オプションの前処理。
// ループバック限定・Web Shell 必須であることを検証し、Bearer トークンが未設定なら一時的なランダム
// トークン（32 バイト、base64url）を生成して options.token に設定する。
// 呼び出し元: packages/cli/src/serve/fast-path.ts（動的 import で applyOpenWithAuth(parsed.options) を呼ぶ）、
// packages/cli/src/commands/serve.ts（applyOpenWithAuth(serveOptions)）。
import { randomBytes } from 'node:crypto';
import { writeStderrLine } from '../utils/stdioHelpers.js';
import { isLoopbackBind } from './loopback-binds.js';
import { resolveServeToken } from './serve-token.js';
import type { ServeOptions } from './types.js';
import { resolveWebShellDir } from './web-shell-resolver.js';

// 【補足】`Pick<T, K>` は型 T から指定キーだけを取り出したユーティリティ型。`&` で requireWebShell を追加した
// 交差型（intersection type）にしている。
type OpenWithAuthOptions = Pick<
  ServeOptions,
  'hostname' | 'serveWebShell' | 'token'
> & {
  requireWebShell?: boolean;
};

// 【補足】options を直接書き換える（戻り値なし）。条件を満たさなければ Error を投げる（fast-path.ts では
// 呼び出し元がメッセージを stderr に出して終了する）。既存トークン（--token 引数や環境変数 QWEN_SERVER_TOKEN）が
// あればそれを優先する。
// 一時トークンを使った場合は、他クライアント向けには明示的な共有トークンを使うよう stderr に案内する。
export function applyOpenWithAuth(options: OpenWithAuthOptions): void {
  if (!isLoopbackBind(options.hostname)) {
    throw new Error('--open-with-auth requires a loopback --hostname.');
  }
  if (options.serveWebShell === false) {
    throw new Error('--open-with-auth requires the Web Shell; omit --no-web.');
  }
  if (!resolveWebShellDir()) {
    throw new Error('--open-with-auth requires built Web Shell assets.');
  }
  options.requireWebShell = true;

  const configuredToken = resolveServeToken(options.token);
  if (configuredToken) {
    options.token = configuredToken;
    return;
  }

  options.token = randomBytes(32).toString('base64url');
  writeStderrLine(
    'qwen serve: temporary bearer authentication enabled for this Web Shell ' +
      'launch; use an explicit shared token for additional clients.',
  );
}
