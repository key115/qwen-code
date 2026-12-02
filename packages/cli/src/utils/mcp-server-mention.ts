/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: プロンプト中の `@mcp:<サーバー名>` 形式のメンション（MCP サーバー参照）を扱う。
// - 参照文字列の解析・生成（parseMcpServerRef / buildMcpServerRef）
// - 設定済み MCP サーバーとの大文字小文字を無視した照合（matchMcpServerByRef）
// - LLM に渡す「このサーバーを優先して使ってほしい」という補助コンテキスト文の生成（buildMcpServerContextText）
// 主な呼び出し元: packages/cli/src/ui/hooks/atCommandProcessor.ts（`@` コマンドの処理）。
// MCP（Model Context Protocol）は外部ツール・リソースを LLM に提供するためのプロトコル。
// `import type` は型情報だけを読み込み、実行時のコードには残らない ESM/TypeScript の構文。
import type { Config, MCPServerConfig } from '@qwen-code/qwen-code-core';

export const MCP_SERVER_REF_PREFIX = 'mcp:';

// 【補足】`mcp:` で始まる参照ならサーバー名を取り出して返し、そうでなければ（または名前が空なら）null を返す。
export function parseMcpServerRef(pathName: string): { name: string } | null {
  if (!pathName.startsWith(MCP_SERVER_REF_PREFIX)) return null;
  const name = pathName.slice(MCP_SERVER_REF_PREFIX.length);
  if (!name) return null;
  return { name };
}

export function buildMcpServerRef(serverName: string): string {
  return `${MCP_SERVER_REF_PREFIX}${serverName}`;
}

// 【補足】設定上のサーバー名と大文字小文字を無視して照合し、見つかれば正式な名前と設定を返す。
// `servers[matchedName]!` の `!` は非 null アサーション（non-null assertion）で、
// 「ここでは undefined にならない」とコンパイラに伝えるだけの構文（実行時チェックはしない）。
export function matchMcpServerByRef(
  name: string,
  servers: Record<string, MCPServerConfig>,
): { serverName: string; server: MCPServerConfig } | undefined {
  const lower = name.toLowerCase();
  const matchedName = Object.keys(servers).find(
    (serverName) => serverName.toLowerCase() === lower,
  );
  if (!matchedName) return undefined;
  return { serverName: matchedName, server: servers[matchedName]! };
}

// 【補足】ユーザーが明示的にメンションした MCP サーバーについて、LLM 向けの補助テキストを組み立てる。
// 強制ではなく「関連があれば優先して使ってほしい」という助言（advisory）である旨を英語で伝え、
// そのサーバーが提供するリソース数・プロンプト数があれば併記する。
// `config.getPromptRegistry?.()` はオプショナルチェーンによるメソッド呼び出しで、メソッド自体が
// 存在しない（テスト用の部分モックなど）場合も例外にならず undefined になる。
export function buildMcpServerContextText(
  config: Config,
  serverName: string,
): string {
  const lines = [
    `--- MCP Server: ${serverName} ---`,
    `The user explicitly mentioned this MCP server. Prefer using tools and resources from this server when relevant for this turn. This is advisory context, not a hard restriction.`,
  ];

  const prompts =
    config.getPromptRegistry?.()?.getPromptsByServer(serverName) ?? [];
  const resources =
    config.getResourceRegistry?.()?.getResourcesByServer(serverName) ?? [];

  const details: string[] = [];
  if (resources.length > 0) {
    details.push(`- Resources: ${resources.length}`);
  }
  if (prompts.length > 0) {
    details.push(`- Prompts: ${prompts.length}`);
  }

  if (details.length > 0) {
    lines.push('Available capabilities from this MCP server:');
    lines.push(...details);
  }

  lines.push(`--- End MCP Server: ${serverName} ---`);
  return lines.join('\n');
}
