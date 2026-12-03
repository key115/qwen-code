/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { debugLogger } from '../utils/debugLogger.js';
import type { MCPServerConfig } from './config.js';

// 【補足】このファイルの役割: 設定ファイルに書かれた MCP サーバーの `type`（通信方式 =
// トランスポート）表記ゆれを正規化する。
// - stdio: 子プロセスを起動し標準入出力で通信 / sse: Server-Sent Events /
//   http: Streamable HTTP / ws: WebSocket
// 呼び出し元: packages/harness/cli/src/config/config.ts（設定読み込み時）、
// packages/harness/cli/src/thread-manager/mcp/sessionControl.ts、
// packages/harness/core/src/mcp/oauthCredentialIdentity.ts（normalizeMcpServerType）。
// 正規化しないと、他ツール（例: Claude Code 形式の .mcp.json）で使われる
// `streamable-http` 表記のサーバーが正しく接続されない。

// 【補足】認識できる正規の type 一覧。Set は Java の HashSet に相当。
const VALID_TYPES = new Set(['stdio', 'sse', 'http', 'ws']);

const TYPE_ALIASES: Record<string, string> = {
  'streamable-http': 'http',
};

/** The canonical spelling of an MCP transport type (`streamable-http` → `http`). （MCP トランスポート種別の正規表記を返す。別名でなければ入力をそのまま返す） */
export function normalizeMcpServerType(type: string): string {
  return TYPE_ALIASES[type] ?? type;
}

/**
 * Normalizes MCP server type values across all configured servers.
 * - Maps known aliases (e.g., 'streamable-http' -> 'http')
 * - Strips 'stdio' type since it's auto-inferred from the presence of 'command'
 * - Logs a warning for unrecognized type values
 *
 * 日本語
 * 設定済みの全 MCP サーバーについて type の値を正規化する。
 * - 既知の別名を正規名に置き換える（例: 'streamable-http' -> 'http'）
 * - 'stdio' は 'command' の有無から自動推定されるため、type 指定を取り除く
 * - 認識できない type 値には警告ログを出す（ただし設定自体はそのまま残す）
 *
 * 【補足】元のマップは変更せず、新しいマップを返す。
 */
export function normalizeMcpServerConfigs(
  servers: Record<string, MCPServerConfig>,
): Record<string, MCPServerConfig> {
  const result: Record<string, MCPServerConfig> = {};
  for (const [name, config] of Object.entries(servers)) {
    result[name] = normalizeSingleServerType(name, config);
  }
  return result;
}

function normalizeSingleServerType(
  serverName: string,
  config: MCPServerConfig,
): MCPServerConfig {
  // At runtime, type can be any string from JSON despite the TypeScript type constraint
  // TypeScript の型上は限定された値でも、実行時には JSON から来た任意の文字列があり得る。
  // 【補足】TS の型は実行時に検査されない（Java のようなキャスト時チェックが無い）ため、
  // いったん Record<string, unknown> として扱い、生の値を読む。
  const raw = config as Record<string, unknown>;
  const rawType = raw['type'] as string | undefined;
  if (rawType === undefined) {
    return config;
  }

  // Check for alias mapping (e.g. streamable-http -> http)
  // 別名の対応表に載っているか確認する（例: streamable-http -> http）
  const alias = TYPE_ALIASES[rawType];
  if (alias) {
    // eslint-disable-next-line @typescript-eslint/no-misused-spread
    return { ...config, type: alias } as MCPServerConfig;
  }

  // 'stdio' is auto-inferred from 'command', strip it
  // 'stdio' は 'command' から自動推定されるので取り除く
  if (rawType === 'stdio') {
    const { type: _, ...rest } = config as Record<string, unknown>;
    return rest as MCPServerConfig;
  }

  // Warn for unrecognized types
  // 認識できない type には警告を出す（debugLogger はデバッグ用ログで、通常は画面に出ない）
  if (!VALID_TYPES.has(rawType)) {
    debugLogger.warn(
      `MCP server '${serverName}': unrecognized type '${rawType}'. ` +
        `Valid types are: stdio, sse, http, ws, streamable-http. ` +
        `The server may not work as expected.`,
    );
  }

  return config;
}
