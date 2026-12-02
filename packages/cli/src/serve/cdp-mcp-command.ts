/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: CDP（Chrome DevTools Protocol）トンネル経由のブラウザ
// 自動操作を MCP ツールとして提供するための、外部アダプターコマンドの設定を読む小さな
// ヘルパー群。
// - resolveCdpMcpCommand: packages/cli/src/serve/acp-http/index.ts で、起動する stdio MCP
//   アダプターのコマンドを取得するのに使われる
// - isBrowserAutomationMcpAvailable: run-qwen-serve.ts と server/serve-features.ts で、
//   `browser_automation_mcp` 機能タグを広告するかの判定（capabilities.ts のトグル）に使われる

import { resolveAcpHttpEnabled } from './acp-http-enabled.js';

/** Stdio MCP adapter command used by the optional CDP browser automation bridge. （任意機能である CDP ブラウザ自動操作ブリッジが使う、stdio 型 MCP アダプターのコマンドを指定する環境変数名） */
export const QWEN_CDP_MCP_COMMAND_ENV = 'QWEN_CDP_MCP_COMMAND';

// 【補足】環境変数からコマンド文字列を取り出す。未設定・空白のみなら undefined。
// `?.` はオプショナルチェーンで、値が undefined なら trim() を呼ばずに undefined を返す。
export function resolveCdpMcpCommand(
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  const command = env[QWEN_CDP_MCP_COMMAND_ENV]?.trim();
  return command ? command : undefined;
}

// 【補足】ブラウザ自動操作 MCP が使えるのは次の 4 条件がすべて揃ったときだけ:
//   1. CDP の WS トンネルが有効（cdpTunnelOverWs）
//   2. トークン認証が設定されていない（!opts.token）【推測】トークン付きデーモンでは
//      この経路の認証が未対応のため無効にしている
//   3. HTTP の ACP 経路が有効
//   4. アダプターコマンドが設定されている
export function isBrowserAutomationMcpAvailable(
  opts: {
    cdpTunnelOverWs?: boolean;
    token?: string;
  },
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  return (
    opts.cdpTunnelOverWs === true &&
    !opts.token &&
    resolveAcpHttpEnabled(env) &&
    resolveCdpMcpCommand(env) !== undefined
  );
}
