/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StdioMcpConnector } from '../connector/stdioConnector.js';
import { connectToMcpServer } from '../connector/connectMcpServer.js';
import { discoverTools } from './mcp-tool.js';
import { ENV_MCP_TOOL_IDLE_TIMEOUT } from './mcp-timeouts.js';
import { McpClientContext } from '../mcpClientContext.js';
import { ToolErrorType } from '../../tools/tool-error.js';

// 【補足】このファイルの役割: stdio 接続（子プロセスとして起動する）MCP サーバーに対して、
// 実際に Node.js の子プロセス（tools/test-fixtures/mcp-timeout-server.mjs、応答が遅いテスト用サーバー）を
// 起動し、ツール実行が止まらないときの 3 種類の終わり方を区別できることを検証する結合テスト。
//   - ハードタイムアウト（サーバー設定の timeout 超過）→ ツールエラー結果として返す
//   - アイドルタイムアウト（進捗が一定時間ない）→ 同じくツールエラー結果、メッセージで区別
//   - ユーザーによるキャンセル（Ctrl+C 等で AbortSignal が中断）→ AbortError で reject
// どれも約 1 秒で発生するよう設定し、経過時間でも確認している。

const EMPTY_CONTEXT = new McpClientContext({
  sanitizationConfig: {
    enableEnvironmentVariableRedaction: true,
    allowedEnvironmentVariables: [],
    blockedEnvironmentVariables: [],
  },
  emitDiagnostic: vi.fn(),
  isTrustedFolder: () => true,
});

describe('MCP stdio tool hard timeout', () => {
  // 【補足】vi.stubEnv() で書き換えた環境変数をテストごとに元に戻す。
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  // 【補足】`as const` で配列を文字列リテラルのユニオン型として扱い、failure の型を
  // 'hard timeout' | 'idle timeout' | 'user cancellation' に絞っている（Java の enum に近い使い方）。
  // ケースごとに 1 種類のタイムアウトだけが約 1 秒で効くよう、他方は無効化または長め（10 秒）に設定する。
  it.each(['hard timeout', 'idle timeout', 'user cancellation'] as const)(
    'distinguishes %s on a slow stdio call',
    async (failure) => {
      vi.stubEnv(
        ENV_MCP_TOOL_IDLE_TIMEOUT,
        failure === 'idle timeout' ? '1000' : '0',
      );
      vi.stubEnv('MCP_TOOL_TIMEOUT', '10000');
      const fixture = fileURLToPath(
        new URL(
          '../../tools/test-fixtures/mcp-timeout-server.mjs',
          import.meta.url,
        ),
      );
      const serverConfig = {
        command: process.execPath,
        args: [fixture],
        timeout: failure === 'hard timeout' ? 1_000 : undefined,
      };
      const client = await connectToMcpServer({
        clientVersion: '0.0.0',
        serverName: 'timeout-test',
        serverConfig,
        debugMode: false,
        cliConfig: EMPTY_CONTEXT,
        connector: new StdioMcpConnector(),
      });

      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const tools = await discoverTools(
          'timeout-test',
          serverConfig,
          client,
          {
            callMcpTool: (params, options) =>
              client.callTool(params, options),
          },
          EMPTY_CONTEXT,
        );
        const startedAt = performance.now();

        const controller = new AbortController();
        if (failure === 'user cancellation') {
          timer = setTimeout(() => controller.abort(), 1_000);
        }
        // 【補足】build() で引数を検証した呼び出しオブジェクトを作り、execute() に中断シグナルを渡して実行する。
        // キャンセル時は Promise が AbortError で reject され、タイムアウト時は正常に resolve して
        // result.error にエラー情報が入る（LLM にエラー内容を返して会話を続けられるようにするため）。
        // mcp_server_responded: false は「サーバーからは何も返ってこなかった」ことを示す。
        const execution = tools[0].build({}).execute(controller.signal);
        if (failure === 'user cancellation') {
          await expect(execution).rejects.toMatchObject({ name: 'AbortError' });
        } else {
          const result = await execution;
          expect(result.error).toMatchObject({
            type: ToolErrorType.MCP_TOOL_ERROR,
            message: expect.stringMatching(/timed out|timeout/i),
          });
          expect(result.data).toMatchObject({
            mcp_operation_outcome: 'timeout',
            mcp_server_responded: false,
          });
          expect(result.isError).toBeUndefined();
          expect(result.mcpResult).toBeUndefined();
          if (failure === 'idle timeout') {
            expect(result.error?.message).toContain('MCP tool idle timeout');
          }
        }

        // 【補足】約 1 秒で打ち切られたことを確認（早すぎ＝誤判定、遅すぎ＝タイムアウトが効いていない）。
        const elapsedMs = performance.now() - startedAt;
        expect(elapsedMs).toBeGreaterThanOrEqual(800);
        expect(elapsedMs).toBeLessThan(3_000);
      } finally {
        clearTimeout(timer);
        await client.close();
      }
    },
  );

  // 【補足】サーバー設定の timeout（1 秒）は「ツール実行」用であり、initialize や tools/list には
  // 適用されないことを確認。テスト用サーバーは初期化と一覧取得を 1.2 秒遅らせるが、
  // これらには MCP_TIMEOUT（2.5 秒）が使われるので成功し、ツールが 1 件検出される。
  it('does not apply the server tool timeout to initialize or discovery', async () => {
    vi.stubEnv('MCP_TIMEOUT', '2500');
    const fixture = fileURLToPath(
      new URL(
        '../../tools/test-fixtures/mcp-timeout-server.mjs',
        import.meta.url,
      ),
    );
    const serverConfig = {
      command: process.execPath,
      args: [fixture],
      env: {
        MCP_TIMEOUT_FIXTURE_INITIALIZE_DELAY: '1200',
        MCP_TIMEOUT_FIXTURE_LIST_DELAY: '1200',
      },
      timeout: 1_000,
    };
    const client = await connectToMcpServer({
      clientVersion: '0.0.0',
      serverName: 'request-timeout-test',
      serverConfig,
      debugMode: false,
      cliConfig: EMPTY_CONTEXT,
      connector: new StdioMcpConnector(),
    });

    try {
      const tools = await discoverTools(
        'request-timeout-test',
        serverConfig,
        client,
        {
          callMcpTool: (params, options) =>
            client.callTool(params, options),
        },
        EMPTY_CONTEXT,
      );

      expect(tools).toHaveLength(1);
    } finally {
      await client.close();
    }
  });
});
