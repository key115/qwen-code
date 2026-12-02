/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 環境変数 `QWEN_SERVE_ACP_HTTP` を解釈し、デーモン
// （`qwen serve`）の HTTP 経由の ACP 機能群を有効にするかを判定する唯一の関数を提供する。
// 主な呼び出し元: packages/cli/src/serve/run-qwen-serve.ts、
// packages/cli/src/serve/acp-http/index.ts（マウント判定）、
// packages/cli/src/serve/server/serve-features.ts（機能広告）、
// packages/cli/src/serve/cdp-mcp-command.ts（CDP-MCP の有効化判定）。

/**
 * Single source of truth for whether the daemon's HTTP ACP surface is enabled.
 *
 * The HTTP ACP surface — `/acp`, the Phase 4 `/workspaces/:workspace/acp`, the
 * reverse client-MCP/CDP WS, and the `/voice/stream` WS — is on by default and
 * opts out only when `QWEN_SERVE_ACP_HTTP=0`. Several call sites (mount, voice
 * advertisement, CDP-MCP gating, capability advertisement) each interpreted
 * this env var independently; routing them through this helper keeps the
 * interpretation identical everywhere.
 *
 * 日本語
 * デーモンの HTTP ACP 機能が有効かどうかを判定する、唯一の判断基準（single source of truth）。
 *
 * HTTP ACP 機能 —— `/acp`、Phase 4 の `/workspaces/:workspace/acp`、逆方向の
 * client-MCP/CDP WebSocket、`/voice/stream` WebSocket —— は既定で有効であり、
 * `QWEN_SERVE_ACP_HTTP=0` のときだけ無効化（オプトアウト）される。以前は複数の呼び出し箇所
 * （マウント、音声機能の広告、CDP-MCP の有効化判定、ケイパビリティ広告）がそれぞれ独自に
 * この環境変数を解釈していたが、このヘルパーを経由させることで解釈をどこでも同一に保つ。
 *
 * 【補足】判定は「文字列 '0' と厳密に一致するか」だけ。'false' や '' は無効化にならない点に注意。
 * 引数 `env` は既定値 `process.env` を持つデフォルト引数で、テストや子プロセス用の
 * 環境（例: run-qwen-serve.ts の `daemonRuntimeBaseEnv`）を差し替えて判定できるようにしている。
 */
export function resolveAcpHttpEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return env['QWEN_SERVE_ACP_HTTP'] !== '0';
}
