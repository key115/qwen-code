/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// The connector dimension of an MCP server: which `McpConnector` the runtime
// hands a config to. Deliberately coarser than the wire transports the MCP SDK
// exposes — `http` covers every URL-based transport (Streamable HTTP, legacy
// SSE, and the non-standard `ws`), because they share the one property that
// matters when picking a connector: no child process to own. The concrete
// transport is chosen inside the connector from `config.type`.
//
// 日本語
// MCP サーバーの「コネクター（connector）」の種別。ランタイムが設定（config）をどの
// `McpConnector` に渡すかを表す。MCP SDK が提供する通信方式（wire transport）より
// わざと粗い分類にしている。`http` は URL ベースの全トランスポート（Streamable HTTP、
// 旧来の SSE、非標準の `ws`）をまとめて表す。コネクター選択で重要な性質
// 「所有すべき子プロセスがない」が共通だからである。具体的なトランスポートは
// コネクター内部で `config.type` を見て選ぶ。
//
// 【補足】このファイルの役割: MCP サーバー設定 1 件を見て、どの接続方式
// （stdio の子プロセス起動 / Xcode のブリッジ / URL 接続 / SDK 内蔵）で扱うかを判定する。
// 判定結果は connector/types.ts の McpConnectorMap（種別→コネクターの Map）のキーとして使われ、
// connector/connectMcpServer.ts の接続処理がここで得た種別でコネクターを引く（mcpManager.ts も
// stdio かどうかの判定などに使う）。

import type { MCPServerConfig } from '../mcpServerConfig.js';

// 【補足】文字列リテラルのユニオン型（union type）。Java の enum に近いが、実体はただの文字列で、
// この 4 つ以外の値を代入するとコンパイルエラーになる。
export type McpTransportType = 'stdio' | 'xcode' | 'http' | 'sdk-hosted';

/**
 * Resolve which connector a config belongs to: an explicitly SDK-hosted server
 * first, then any configured endpoint, then a command to spawn.
 *
 * Returns `undefined` for a config with nothing to connect to. Callers turn that
 * into a diagnostic rather than throwing, so one malformed server in a settings
 * file cannot abort the whole startup pass.
 *
 * 日本語
 * 設定がどのコネクターに属するかを決める。優先順位は
 * 「明示的に SDK 内蔵（sdk-hosted）と指定されたサーバー」→「接続先 URL が設定されている」→
 * 「起動するコマンドがある」の順。
 *
 * 接続先が何もない設定には `undefined` を返す。呼び出し側は例外を投げずに診断メッセージへ変換するため、
 * 設定ファイル内のサーバー 1 件が壊れていても起動処理全体が止まらない。
 *
 * 【補足】判定の具体例:
 * 1. `{ type: 'sdk' }` → 'sdk-hosted'
 * 2. `{ httpUrl: 'https://...' }` や `{ type: 'sse', url: ... }` → 'http'
 * 3. `{ command: 'xcrun', args: ['mcpbridge'] }` → 'xcode'（Xcode の MCP ブリッジは専用コネクター）
 * 4. `{ command: 'npx', args: [...] }` → 'stdio'（子プロセスを起動して標準入出力で通信）
 * 5. どれにも当たらない → undefined
 */
export function resolveMcpTransportType(
  config: MCPServerConfig,
): McpTransportType | undefined {
  if (config.type === 'sdk') return 'sdk-hosted';
  if (
    config.type === 'http' ||
    config.type === 'sse' ||
    config.type === 'ws' ||
    config.httpUrl ||
    config.url
  ) {
    return 'http';
  }
  if (config.command) {
    return config.command === 'xcrun' &&
      (config.args ?? []).includes('mcpbridge')
      ? 'xcode'
      : 'stdio';
  }
  return undefined;
}
