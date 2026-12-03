/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 旧来の設定項目 `mcpServerCommand`（1 本のコマンド文字列で MCP サーバーを起動する指定）を、
// 通常の MCP サーバー設定（MCPServerConfig）に変換して mcpServers に追加する。
// 呼び出し元: packages/harness/cli/src/config/config.ts（CLI の設定読み込み時）。
import { parse } from 'shell-quote';
import type { MCPServerConfig } from '../mcpServerConfig.js';

// 【補足】mcpServerCommand が指定されていれば、シェル風にパースして先頭をコマンド、残りを引数とし、
// サーバー名 'mcp' として mcpServers に登録する（同名の既存エントリは上書きされる）。渡されたオブジェクト自体を変更して返す。
export function populateMcpServerCommand(
  mcpServers: Record<string, MCPServerConfig>,
  mcpServerCommand: string | undefined,
): Record<string, MCPServerConfig> {
  if (mcpServerCommand) {
    const cmd = mcpServerCommand;
    // 【補足】shell-quote の parse はクォートや環境変数（process.env で展開）を解釈して引数配列にする。
    // ただしパイプ `|` やリダイレクトなどの演算子はオブジェクトとして返るため、下の行で文字列以外が混ざっていたらエラーにする。
    const args = parse(cmd, process.env) as string[];
    if (args.some((arg) => typeof arg !== 'string')) {
      throw new Error('failed to parse mcpServerCommand: ' + cmd);
    }
    // use generic server name 'mcp'; tag as flag-source so downstream
    // governance/UI classify this legacy entry-point consistently with
    // --mcp-config / the brand-prefixed MCP_CONFIG env var
    // (see docs/design/mcp-source-model.md).
    //
    // 日本語
    // 汎用のサーバー名 'mcp' を使う。さらに「フラグ由来（flag-source）」のタグを付け、下流のガバナンスや UI が
    // この旧来の入口を --mcp-config やブランド接頭辞付きの MCP_CONFIG 環境変数と一貫して分類できるようにする
    // （docs/design/mcp-source-model.md を参照）。
    mcpServers['mcp'] = {
      command: args[0],
      args: args.slice(1),
      scope: 'flag',
    };
  }
  return mcpServers;
}
