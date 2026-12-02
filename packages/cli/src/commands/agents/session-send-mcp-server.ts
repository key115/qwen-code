/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview The `session_send` stdio MCP server itself, loaded only when
 * `qwen agents session-send-mcp` runs (see session-send-mcp.ts). Nothing
 * here writes to stdout except the MCP transport.
 */
// session_send の標準入出力 MCP サーバー本体。
// qwen agents session-send-mcp を実行したときだけ読み込む（session-send-mcp.ts 参照）。
// 標準出力に書き込むのは MCP の通信処理だけ。

// 【補足】このファイルの役割: MCP（Model Context Protocol）SDK を使って、ツール session_send を 1 つだけ持つ
// MCP サーバーを標準入出力（stdio）上で動かす。外部エージェント（Claude Code / Codex など）がこのプロセスを
// MCP サーバーとして起動し、モデルが session_send を呼ぶと、デーモンの共有チャットへメッセージが投稿される。
// 呼び出し元: ../../cli.ts の 'session-send-mcp' 高速経路と、./session-send-mcp.ts のコマンド handler（どちらも動的 import）。
// デーモン側で起動設定を作るのは ../../serve/session-agents/ 配下（orchestrator.ts、adapters/agent-process.ts）。
// 重い MCP SDK と zod をこのファイルに隔離し、通常の CLI 起動時には読み込まれないようにしている。
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import {
  postSessionSend,
  SESSION_SEND_DESCRIPTION,
  SESSION_SEND_TEXT_DESCRIPTION,
  SESSION_SEND_TOKEN_ENV,
  SESSION_SEND_TOOL_NAME,
} from './session-send-mcp.js';

// 【補足】MCP サーバーを生成し、session_send ツールを登録する。
// - inputSchema は zod スキーマ（実行時の型検証ライブラリ。Java の Bean Validation に近い）で、
//   SDK がこれを JSON Schema に変換してクライアント（モデル）に公開し、呼び出し時の引数も検証する。
// - ツール実行時は postSessionSend でデーモンへ POST。成功なら 'sent' をテキストで返す。
// - 失敗しても例外は投げず、isError: true の結果としてエラー文を返す（モデルが読んで対処できるように）。
// - `'text' as const` はリテラル型 'text' として扱わせるための指定（SDK の型が string ではなく 'text' を要求するため）。
// maxToolInputElements は、1 回の tools/call の arguments に含められる配列要素とオブジェクトメンバーの合計数の上限
// （SDK の McpServerOptions の定義による）。巨大な入力による負荷を抑える。
function createSessionSendMcpServer(
  url: string,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
): McpServer {
  const server = new McpServer(
    { name: 'qwen-session', version: '1.0.0' },
    { maxToolInputElements: 100_000 },
  );
  server.registerTool(
    SESSION_SEND_TOOL_NAME,
    {
      description: SESSION_SEND_DESCRIPTION,
      inputSchema: {
        text: z.string().describe(SESSION_SEND_TEXT_DESCRIPTION),
      },
    },
    async ({ text }) => {
      try {
        const answer = await postSessionSend(
          url,
          env[SESSION_SEND_TOKEN_ENV],
          text,
          fetchImpl,
        );
        return { content: [{ type: 'text' as const, text: answer }] };
      } catch (error) {
        return {
          isError: true,
          content: [
            {
              type: 'text' as const,
              text: error instanceof Error ? error.message : String(error),
            },
          ],
        };
      }
    },
  );
  return server;
}

/** Serves `session_send` on stdio until the client goes away. */
// クライアントが切断するまで、標準入出力経由で session_send を提供する。
export async function runSessionSendMcp(
  url: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const server = createSessionSendMcpServer(url, env);
  const transport = new StdioServerTransport();
  // Resolve only when the client goes away: the CLI exits as soon as a
  // subcommand handler returns.
  // サブコマンドのハンドラーが戻ると CLI が終了するため、クライアントが切断するまで完了させない。
  const closed = new Promise<void>((resolve) => {
    server.server.onclose = () => resolve();
    process.stdin.once('end', () => resolve());
    process.stdin.once('close', () => resolve());
  });

  // 【補足】接続後は closed が解決するまで待機する。MCP 側の切断（onclose）か、stdin の end/close
  // （親プロセスがパイプを閉じた）のどれか最初のもので終了し、最後にサーバーを閉じる（失敗は無視）。
  await server.connect(transport);
  await closed;
  await server.close().catch(() => {});
}
