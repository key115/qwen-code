/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { McpProgressTracker } from '../client/progress.js';
import { coreEvents, CoreEvent } from '../../utils/events.js';
import { runWithToolCallContext } from '../../utils/toolCallContext.js';
import type { ToolUseContext } from '../../tools/tool-types.js';
import type { Client  } from '@modelcontextprotocol/client';
import type { MCPServerConfig } from '../mcpServerConfig.js';
import type { McpClientContext } from '../mcpClientContext.js';
import { discoverTools, type McpToolCaller } from './mcp-tool.js';

// 【補足】このファイルの役割: MCP ツール実行の「キャンセル」と「進捗通知の振り分け」を検証する。
//   1. ユーザーが中断（AbortController.abort()）したとき、その中断シグナルが MCP SDK の
//      callTool 呼び出しまで届き、ツール実行が 'Tool call aborted' で終わること
//   2. 1 つの MCP 接続を複数セッションで共有しているとき、進捗通知（progress notification）が
//      progressToken を手がかりに正しい発信元セッションへ届けられ、呼び出し終了後は届かなくなること
// MCP SDK の Client と McpClientContext は必要最小限のメソッドだけを持つ簡易モック。

const config = {
  type: 'http',
  url: 'http://example.test/mcp',
} as MCPServerConfig;
const context = {
  sanitizationConfig: {
    enableEnvironmentVariableRedaction: true,
    allowedEnvironmentVariables: [],
    blockedEnvironmentVariables: [],
  },
  emitMcpDiagnostic: vi.fn(),
} as unknown as McpClientContext;

const client = {
  getServerCapabilities: () => ({ tools: {}, prompts: {} }),
  listTools: async () => ({
    tools: [
      {
        name: 'slow',
        description: 'slow tool',
        inputSchema: { type: 'object', properties: {} },
      },
    ],
  }),
} as unknown as Client;

describe('MCP tool cancellation', () => {
  // 【補足】callMcpTool のモックは、受け取った signal を記録し、中断されるまで永遠に終わらない Promise を返す
  // （実際の遅いツールを再現）。10ms 後に abort() し、(1) 実行が中断エラーで reject され、
  // (2) モックが受け取った signal も中断済みであること（＝シグナルが下層まで転送されている）を確認する。
  // 転送されないと、UI 上はキャンセルしても MCP サーバー側の処理が走り続けてしまう。
  it('forwards the caller abort signal to the MCP call', async () => {
    let receivedSignal: AbortSignal | undefined;
    const callMcpTool: McpToolCaller['callMcpTool'] = vi.fn(
      async (_params, options): Promise<never> => {
        receivedSignal = options?.signal;
        return await new Promise<never>((_resolve, reject) => {
          if (options?.signal?.aborted) {
            reject(new Error('aborted'));
            return;
          }
          options?.signal?.addEventListener(
            'abort',
            () => reject(new Error('aborted')),
            { once: true },
          );
        });
      },
    );

    const tools = await discoverTools(
      'slow-server',
      config,
      client,
      { callMcpTool },
      context,
    );
    const controller = new AbortController();
    const promise = tools[0].build({}).execute(controller.signal);
    await new Promise((resolve) => setTimeout(resolve, 10));
    controller.abort();

    await expect(promise).rejects.toThrow('Tool call aborted');
    expect(receivedSignal?.aborted).toBe(true);
  });
});

// 【補足】テスト名（中国語）の意味: 「共有 MCP 接続では token ごとに呼び出し元セッションを記録し、
// 呼び出し終了後にその紐付けを消す」。
// 手順:
//   1. 同じ callId でセッション A・B・セッション無しの 3 回ツールを呼ぶ（pending に 3 件たまる）
//   2. 各呼び出しの progressToken で進捗を送る → A と B の分だけ McpProgress イベントが発行される
//      （セッション無しの呼び出しはイベント対象外）
//   3. A の呼び出しを完了させた後に A の token で進捗を送っても、もうイベントは出ない（紐付けが消えている）
// 期待されるイベント列は [B, A, B]。これがずれると別セッションの UI に進捗が表示されてしまう。
// runWithToolCallContext() は AsyncLocalStorage（Java の ThreadLocal に近い仕組み）で callId 等を渡すユーティリティ。
it('共享 MCP 连接按 token 记录发起会话，调用结束后清除归属', async () => {
  const tracker = new McpProgressTracker('shared');
  const pending: Array<{ token: string; finish: () => void }> = [];
  const [tool] = await discoverTools(
    'shared',
    config,
    client,
    {
      callMcpTool: (params) =>
        new Promise((resolve) => {
          pending.push({
            token: String(params._meta?.['progressToken']),
            finish: () => resolve({ content: [{ type: 'text', text: 'ok' }] }),
          });
        }),
    },
    context,
    { progressReporter: tracker },
  );
  const run = (sessionId?: string) =>
    runWithToolCallContext({ callId: 'same', toolCallScopeId: 'root' }, () =>
      tool.build({}).executeWithContext!({
        sessionId,
        signal: new AbortController().signal,
      } as ToolUseContext),
    );
  const progress = (index: number) =>
    tracker.handleProgress({
      params: { progressToken: pending[index].token, progress: index },
    });
  const observed = vi.fn();
  coreEvents.on(CoreEvent.McpProgress, observed);
  const tasks = [run('A'), run('B'), run()];
  try {
    await vi.waitFor(() => expect(pending).toHaveLength(3));
    progress(1);
    progress(0);
    progress(2);
    pending[0].finish();
    await tasks[0];
    progress(0);
    progress(1);
    expect(
      observed.mock.calls.map(([event]) => [event.sessionId, event.callId]),
    ).toEqual([
      ['B', 'same'],
      ['A', 'same'],
      ['B', 'same'],
    ]);
  // 【補足】finally でイベント購読を解除し、未完了の呼び出しをすべて完了させて Promise を待つ（後続テストへの漏れ防止）。
  } finally {
    coreEvents.off(CoreEvent.McpProgress, observed);
    pending.forEach((call) => call.finish());
    await Promise.all(tasks);
  }
});
