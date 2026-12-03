/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { ConfigurationError } from './config.js';
import { runMcp } from './mcp.js';
import { installEnvironmentProxy } from './proxy.js';

// 【補足】このファイルの役割: external-context MCP サーバーのエントリーポイント（dist/main.js）。
// Qwen Code 本体が qwen-extension.json / managed-mcp.json の設定に従って `node dist/main.js` を
// 子プロセスとして起動し、標準入出力（stdio）経由で MCP 通信する。
// 処理の流れ:
//   1. installEnvironmentProxy(): HTTP_PROXY 等の環境変数に従うプロキシ設定を fetch 全体に適用
//   2. runMcp()（mcp.ts）: QWEN_EXTERNAL_CONTEXT_CONFIG の設定を読み、MCP サーバーを起動
// 【補足】ESM ではモジュール直下で await が書ける（トップレベル await）。
// エラー時は ConfigurationError のメッセージだけを出し、それ以外は汎用メッセージにする。
// 想定外の例外メッセージには URL や資格情報が混ざる恐れがあるため、詳細を stderr に出さない設計。
// process.exitCode を設定して終了コード 1 にする（process.exit() と違い、出力のフラッシュを待てる）。
try {
  installEnvironmentProxy();
  await runMcp();
} catch (error) {
  const message =
    error instanceof ConfigurationError
      ? error.message
      : 'External context startup failed.';
  process.stderr.write(`[external-context] ${message}\n`);
  process.exitCode = 1;
}
