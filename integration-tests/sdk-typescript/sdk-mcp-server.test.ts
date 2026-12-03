/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * E2E tests for SDK-embedded MCP servers
 *
 * Tests that the SDK can create and manage MCP servers running in the SDK process
 * using the tool() and createSdkMcpServer() APIs.
 *
 * 日本語
 * SDK 組み込み（SDK-embedded）MCP サーバーの E2E テスト。
 *
 * SDK が tool() と createSdkMcpServer() API を使って、SDK のプロセス内で動く MCP サーバーを
 * 作成・管理できることを検証する。
 *
 * 【補足】このファイルの役割: mcp-server.test.ts が「別プロセスの MCP サーバー」を使うのに対し、こちらは
 * テストコード（SDK 側の Node.js プロセス）の中に MCP サーバーを作り、ツールの実装関数を直接持たせる。
 * CLI がそのツールを呼ぶと、SDK との制御メッセージ経由で SDK 側の関数が実行され、結果が CLI に返る。
 * また、MCP ツールは「遅延（deferred）ツール」として扱われ、最初はモデルに公開されない。モデルは
 * 1. tool_search ツールに `select:<ツール名>` を渡してツールを選び、
 * 2. tool_call（名前と引数を包んで対象ツールを呼ぶ中継ツール、bridge envelope）で呼び出す、
 * という手順を踏む。このテストはフェイク LLM サーバーにその手順どおりのツール呼び出しを返させ、
 * ツールが実行されること、選んだツールがモデルへのツール宣言一覧に追加されないこと（プロンプトキャッシュの
 * 先頭部分を安定させるため）を確認する。
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { z } from 'zod';
import {
  query,
  tool,
  createSdkMcpServer,
  isSDKSystemMessage,
  type SDKMessage,
  type SDKSystemMessage,
} from '@qwen-code/sdk';
import {
  SDKTestHelper,
  findToolResults,
  createSharedTestOptions,
  assertSuccessfulCompletion,
} from './test-helper.js';
import {
  fakeToolCall,
  startFakeOpenAIServer,
  type FakeOpenAIHandler,
  type FakeOpenAIServer,
} from '../fake-openai-server.js';
import {
  IS_CONTAINER_SANDBOX,
  CONTAINER_SANDBOX_NO_PROXY,
  fakeServerHostOptions,
} from '../test-helper.js';

// 【補足】permissionMode: 'yolo' でツール実行の確認を省略する（このファイルは権限制御を検証対象にしていない）。
const SHARED_TEST_OPTIONS = {
  ...createSharedTestOptions(),
  permissionMode: 'yolo' as const,
};
const LOCAL_OPENAI_NO_PROXY = IS_CONTAINER_SANDBOX
  ? CONTAINER_SANDBOX_NO_PROXY
  : '127.0.0.1,localhost';
const FAKE_SERVER_OPTIONS = fakeServerHostOptions();

// 【補足】フェイクサーバーに接続させるための query() オプション（CLI 子プロセスへの環境変数でダミー API キーと URL を渡す）。
function fakeModelOptions(baseUrl: string) {
  return {
    model: 'fake-model',
    authType: 'openai' as const,
    env: {
      NO_PROXY: LOCAL_OPENAI_NO_PROXY,
      no_proxy: LOCAL_OPENAI_NO_PROXY,
      OPENAI_API_KEY: 'fake-key',
      OPENAI_BASE_URL: baseUrl,
      OPENAI_MODEL: 'fake-model',
      QWEN_MODEL: 'fake-model',
    },
  };
}

// 【補足】フェイクサーバーが受けたストリーミングリクエストのうち requestIndex 番目について、
// モデルに公開（advertise）されたツール名の一覧を返す。stream: false のリクエストは補助的なもの
// （メモリ想起の選択など）なので除外する。`?.` はオプショナルチェーンで、該当要素が無ければ undefined になる。
function advertisedToolNames(
  fakeServer: FakeOpenAIServer,
  requestIndex: number,
): string[] {
  const tools = fakeServer.requests.filter(
    ({ body }) => body['stream'] === true,
  )[requestIndex]?.body['tools'];
  if (!Array.isArray(tools)) return [];
  return tools.flatMap((entry): string[] => {
    const name = (entry as { function?: { name?: unknown } }).function?.name;
    return typeof name === 'string' ? [name] : [];
  });
}

// MCP tool names are generated with the pattern: mcp__<serverName>__<toolName>
// MCP ツール名は mcp__<サーバー名>__<ツール名> というパターンで生成される。
const MCP_CALCULATE_SUM = 'mcp__sdk-calculator__calculate_sum';
const MCP_REVERSE_STRING = 'mcp__sdk-calculator__reverse_string';
const MCP_MAYBE_FAIL = 'mcp__sdk-error-test__maybe_fail';
const MCP_DELAYED_RESPONSE = 'mcp__sdk-async__delayed_response';

describe('SDK MCP Server Integration (E2E)', () => {
  let helper: SDKTestHelper;
  let testDir: string;
  // 【補足】フェイクサーバーの応答ロジックを各テストで差し替えられるよう、変数に入れておく
  // （サーバーは beforeEach で 1 度だけ起動し、ハンドラーは毎回 fakeResponse を呼ぶ）。
  let fakeResponse: FakeOpenAIHandler;
  let fakeServer: FakeOpenAIServer;

  beforeEach(async () => {
    helper = new SDKTestHelper();
    testDir = await helper.setup('sdk-mcp-server-integration');
    fakeResponse = () => ({ content: 'Done.' });
    fakeServer = await startFakeOpenAIServer(
      (context) => fakeResponse(context),
      FAKE_SERVER_OPTIONS,
    );
  });

  afterEach(async () => {
    await fakeServer.close();
    await helper.cleanup();
  });

  // 【補足】SDK 組み込み MCP サーバーのツールを呼び出す基本ケースのグループ。
  describe('Basic SDK MCP Tool Usage', () => {
    // 【補足】1 つの SDK MCP サーバーに 2 つのツールを登録し、tool_search → tool_call の手順で両方を呼べることを確認する。
    it('routes multiple tools from one SDK MCP server', async () => {
      // Define a simple calculator tool using the tool() API with Zod schema
      // tool() API と Zod スキーマで、簡単な計算ツールを定義する。
      // 【補足】Zod はスキーマ定義ライブラリ。`.shape` で各プロパティのスキーマを取り出して tool() に渡す。
      // 引数は（ツール名, 説明, 入力スキーマ, 実装関数）で、args の型はスキーマから自動推論される。
      const calculatorTool = tool(
        'calculate_sum',
        'Calculate the sum of two numbers',
        z.object({
          a: z.number().describe('First number'),
          b: z.number().describe('Second number'),
        }).shape,
        async (args) => ({
          content: [{ type: 'text', text: String(args.a + args.b) }],
        }),
      );
      const stringTool = tool(
        'reverse_string',
        'Reverse a string',
        { text: z.string().describe('The text to reverse') },
        async (args) => ({
          content: [
            { type: 'text', text: args.text.split('').reverse().join('') },
          ],
        }),
      );

      // Create SDK MCP server with the tool
      // そのツールを持つ SDK MCP サーバーを作る。
      const serverConfig = createSdkMcpServer({
        name: 'sdk-calculator',
        version: '1.0.0',
        tools: [calculatorTool, stringTool],
      });
      let streamingRequestIndex = 0;
      // 【補足】フェイクモデルの台本:
      // - stream: false のリクエスト（メモリ想起の選択などの補助リクエスト）には「選択なし」の JSON を返す。
      // - 0 番目のストリーミングリクエスト: tool_search で 2 つの MCP ツールを選ばせる。
      // - 1 番目: tool_call で 2 つのツールを呼ばせる。
      // - それ以降: 'Done.' で会話を終える。
      fakeResponse = ({ body }) => {
        if (body['stream'] !== true) {
          return { content: '{"selected_memories":[]}' };
        }
        const requestIndex = streamingRequestIndex++;
        if (requestIndex === 0) {
          return {
            toolCalls: [
              fakeToolCall('tool_search', {
                query: `select:${MCP_CALCULATE_SUM},${MCP_REVERSE_STRING}`,
              }),
            ],
          };
        }
        if (requestIndex === 1) {
          // Invoke the selected deferred tools through the tool_call bridge
          // envelope — the documented path after `select:` — so this test
          // exercises resolveDeferredToolCall end-to-end through query(), not
          // just the declaration side (R2-15).
          // 選択した遅延ツールを tool_call の中継用エンベロープ経由で呼び出す。これは `select:` の後の
          // ドキュメント化された手順であり、このテストが宣言側だけでなく、query() を通して
          // resolveDeferredToolCall を端から端まで実行することになる（R2-15）。
          return {
            toolCalls: [
              fakeToolCall('tool_call', {
                name: MCP_CALCULATE_SUM,
                arguments: { a: 25, b: 17 },
              }),
              fakeToolCall('tool_call', {
                name: MCP_REVERSE_STRING,
                arguments: { text: 'hello world' },
              }),
            ],
          };
        }
        return { content: 'Done.' };
      };

      const q = query({
        prompt: 'Calculate 25 + 17, then reverse hello world.',
        options: {
          ...SHARED_TEST_OPTIONS,
          ...fakeModelOptions(fakeServer.baseUrl),
          cwd: testDir,
          mcpServers: {
            'sdk-calculator': serverConfig,
          },
        },
      });

      const messages: SDKMessage[] = [];
      let systemMessage: SDKSystemMessage | null = null;

      try {
        for await (const message of q) {
          messages.push(message);

          if (isSDKSystemMessage(message) && message.subtype === 'init') {
            systemMessage = message;
          }
        }

        // ToolSearch + ToolCall bridge contract: tools fetched via
        // `select:` stay hidden from the model-facing declaration list so
        // the prompt-cache prefix remains stable; the model reaches them
        // through `tool_call` (direct invocation by name still executes).
        // ToolSearch + ToolCall の中継の約束事: `select:` で取得したツールは、モデル向けの宣言一覧には
        // 出さないまま（プロンプトキャッシュの先頭部分を安定させるため）にし、モデルは `tool_call` 経由で
        // それらに到達する（名前を指定した直接呼び出しも実行はされる）。
        const advertisedAfterSelect = advertisedToolNames(fakeServer, 1);
        // Positive controls (R2-9): the snapshot must be the post-select
        // declaration list — non-empty and carrying both alwaysLoad bridge
        // tools — otherwise the not.toContain assertions below would pass
        // vacuously on an emptied or shifted request.
        // 陽性対照（positive controls、R2-9）: スナップショットは select 後の宣言一覧でなければならない。
        // つまり空でなく、常時読み込み（alwaysLoad）の中継ツール 2 つを含んでいる必要がある。そうでないと、
        // 下の not.toContain の検証が、空になった（またはずれた）リクエストに対して無意味に通ってしまう。
        expect(advertisedAfterSelect).toContain('tool_search');
        expect(advertisedAfterSelect).toContain('tool_call');
        expect(advertisedAfterSelect).not.toContain(MCP_CALCULATE_SUM);
        expect(advertisedAfterSelect).not.toContain(MCP_REVERSE_STRING);

        // The envelope invocation surfaces under the model-facing name
        // ('tool_call') in the SDK transcript — the scheduler keeps
        // modelFacingName on the wire and only resolves the target for
        // execution — so pair the results by that name and check contents.
        // エンベロープによる呼び出しは、SDK のやり取り記録の中ではモデル向けの名前（'tool_call'）で現れる。
        // スケジューラーはやり取り上は modelFacingName を保ち、実行時にだけ対象ツールを解決するためである。
        // そのため、結果はその名前で対応づけて内容を確認する。
        const bridgeResults = findToolResults(messages, 'tool_call');
        expect(bridgeResults).toHaveLength(2);
        expect(bridgeResults.every((r) => !r.isError)).toBe(true);
        const bridgeContents = bridgeResults.map((r) => r.content);
        expect(bridgeContents.some((c) => c.includes('42'))).toBe(true);
        expect(bridgeContents.some((c) => c.includes('dlrow olleh'))).toBe(
          true,
        );
        expect(
          systemMessage?.mcp_servers?.some(
            (server) => server.name === 'sdk-calculator',
          ),
        ).toBe(true);
        assertSuccessfulCompletion(messages);
      } finally {
        await q.close();
      }
    });

    // 【補足】セッションを再開（resume）したとき、前回 tool_search で選んで使った MCP ツールが、
    // 再度 tool_search しなくても使える（ツール宣言に含まれている）ことを確認する。流れ:
    // 1. 1 回目のクエリ: tool_search → calculate_sum を直接呼んで 25 + 17 = 42。
    // 2. resume: sessionId で同じセッションを再開し、モデルが calculate_sum を直接呼んで 8 + 5 = 13。
    // 3. 再開後のリクエストのツール一覧に calculate_sum が含まれていることも確認する。
    it('keeps previously used MCP tools available when resuming a session', async () => {
      // Resume needs a persisted transcript; the rest of this suite keeps
      // recording disabled so enable it only for this case.
      // resume には保存されたやり取りの記録が必要。このスイートの他のケースは記録を無効にしたままなので、
      // このケースでだけ有効にする。
      testDir = await helper.setup('sdk-mcp-server-integration', {
        chatRecording: true,
      });

      const calculatorTool = tool(
        'calculate_sum',
        'Calculate the sum of two numbers',
        z.object({
          a: z.number().describe('First number'),
          b: z.number().describe('Second number'),
        }).shape,
        async (args) => ({
          content: [{ type: 'text', text: String(args.a + args.b) }],
        }),
      );
      const serverConfig = createSdkMcpServer({
        name: 'sdk-calculator',
        version: '1.0.0',
        tools: [calculatorTool],
      });
      let streamingRequestIndex = 0;
      let resumedToolCallServed = false;
      let resumed = false;
      fakeResponse = ({ body }) => {
        if (body['stream'] !== true) {
          return { content: '{"selected_memories":[]}' };
        }
        const tools = body['tools'];
        const advertisedNames = Array.isArray(tools)
          ? tools.flatMap((entry): string[] => {
              const name = (entry as { function?: { name?: unknown } }).function
                ?.name;
              return typeof name === 'string' ? [name] : [];
            })
          : [];
        const requestIndex = streamingRequestIndex++;
        if (requestIndex === 0) {
          return {
            toolCalls: [
              fakeToolCall('tool_search', {
                query: `select:${MCP_CALCULATE_SUM}`,
              }),
            ],
          };
        }
        if (requestIndex === 1) {
          return {
            toolCalls: [fakeToolCall(MCP_CALCULATE_SUM, { a: 25, b: 17 })],
          };
        }
        if (
          resumed &&
          !resumedToolCallServed &&
          advertisedNames.includes(MCP_CALCULATE_SUM)
        ) {
          resumedToolCallServed = true;
          // The resumed model calls the historical tool directly, without a
          // second tool_search request.
          // 再開後のモデルは、2 回目の tool_search をせずに過去に使ったツールを直接呼ぶ。
          return {
            toolCalls: [fakeToolCall(MCP_CALCULATE_SUM, { a: 8, b: 5 })],
          };
        }
        return { content: 'Done.' };
      };

      const firstQuery = query({
        prompt: 'Calculate 25 + 17.',
        options: {
          ...SHARED_TEST_OPTIONS,
          ...fakeModelOptions(fakeServer.baseUrl),
          cwd: testDir,
          mcpServers: { 'sdk-calculator': serverConfig },
        },
      });
      const firstMessages: SDKMessage[] = [];
      // 【補足】getSessionId() でセッション ID を取っておき、後の resume オプションに渡す。
      const sessionId = firstQuery.getSessionId();
      try {
        for await (const message of firstQuery) {
          firstMessages.push(message);
        }
        expect(
          findToolResults(firstMessages, MCP_CALCULATE_SUM)[0]?.content,
        ).toContain('42');
        assertSuccessfulCompletion(firstMessages);
      } finally {
        await firstQuery.close();
      }

      // 【補足】1 回目のクエリで発生したストリーミングリクエスト数を記録し、再開後のリクエストだけを slice で切り出せるようにする。
      const firstQueryStreamingRequests = fakeServer.requests.filter(
        ({ body }) => body['stream'] === true,
      ).length;
      resumed = true;
      const resumedQuery = query({
        prompt: 'Now calculate 8 + 5 with the same tool.',
        options: {
          ...SHARED_TEST_OPTIONS,
          ...fakeModelOptions(fakeServer.baseUrl),
          cwd: testDir,
          resume: sessionId,
          mcpServers: { 'sdk-calculator': serverConfig },
        },
      });
      const resumedMessages: SDKMessage[] = [];
      try {
        for await (const message of resumedQuery) {
          resumedMessages.push(message);
        }

        const resumedRequests = fakeServer.requests
          .filter(({ body }) => body['stream'] === true)
          .slice(firstQueryStreamingRequests);
        expect(
          resumedRequests.some(({ body }) => {
            const tools = body['tools'];
            return (
              Array.isArray(tools) &&
              tools.some(
                (entry) =>
                  (entry as { function?: { name?: unknown } }).function
                    ?.name === MCP_CALCULATE_SUM,
              )
            );
          }),
        ).toBe(true);
        const resumedResults = findToolResults(
          resumedMessages,
          MCP_CALCULATE_SUM,
        );
        expect(resumedResults).toHaveLength(1);
        expect(resumedResults[0]?.isError).toBe(false);
        expect(resumedResults[0]?.content).toContain('13');
        assertSuccessfulCompletion(resumedMessages);
      } finally {
        await resumedQuery.close();
      }
    });
  });

  // 【補足】ツールの実装関数が例外を投げた場合に、クエリ全体は失敗せず「エラーのツール結果」としてモデルに返ることを検証するグループ。
  describe('SDK MCP Tool Error Handling', () => {
    it('should handle tool errors gracefully', async () => {
      // Define a tool that throws an error with Zod schema
      // Zod スキーマで、エラーを投げるツールを定義する。
      const errorTool = tool(
        'maybe_fail',
        'A tool that may fail based on input',
        {
          shouldFail: z.boolean().describe('If true, the tool will fail'),
        },
        async (args) => {
          if (args.shouldFail) {
            throw new Error('Tool intentionally failed');
          }
          return { content: [{ type: 'text', text: 'Success!' }] };
        },
      );

      const serverConfig = createSdkMcpServer({
        name: 'sdk-error-test',
        version: '1.0.0',
        tools: [errorTool],
      });
      let streamingRequestIndex = 0;
      // 【補足】0 番目で tool_search、1 番目で shouldFail: true を付けてツールを直接呼ばせ、以降は 'Done.'。
      // `a ? b : c ? d : e` は三項演算子の入れ子（if / else if / else と同じ意味）。
      fakeResponse = ({ body }) => {
        if (body['stream'] !== true) {
          return { content: '{"selected_memories":[]}' };
        }
        const requestIndex = streamingRequestIndex++;
        return requestIndex === 0
          ? {
              toolCalls: [
                fakeToolCall('tool_search', {
                  query: `select:${MCP_MAYBE_FAIL}`,
                }),
              ],
            }
          : requestIndex === 1
            ? {
                toolCalls: [fakeToolCall(MCP_MAYBE_FAIL, { shouldFail: true })],
              }
            : { content: 'Done.' };
      };

      const q = query({
        prompt: 'Run the failing operation.',
        options: {
          ...SHARED_TEST_OPTIONS,
          ...fakeModelOptions(fakeServer.baseUrl),
          cwd: testDir,
          debug: false,
          mcpServers: {
            'sdk-error-test': serverConfig,
          },
        },
      });

      const messages: SDKMessage[] = [];

      try {
        for await (const message of q) {
          messages.push(message);
        }

        // Bridge contract: selected deferred tools remain hidden from the
        // advertised declaration list (stable prompt-cache prefix). Positive
        // controls (R2-9) keep the not.toContain assertion honest: the
        // snapshot must be a real, non-empty post-select declaration list.
        // 中継の約束事: 選択した遅延ツールは、公開される宣言一覧には出さないまま（プロンプトキャッシュの
        // 先頭部分を安定させるため）にする。陽性対照（R2-9）によって not.toContain の検証が無意味に
        // 通らないようにする: スナップショットは select 後の、実在する空でない宣言一覧でなければならない。
        const advertisedAfterSelect = advertisedToolNames(fakeServer, 1);
        expect(advertisedAfterSelect).toContain('tool_search');
        expect(advertisedAfterSelect).toContain('tool_call');
        expect(advertisedAfterSelect).not.toContain(MCP_MAYBE_FAIL);
        const toolResults = findToolResults(messages, MCP_MAYBE_FAIL);
        expect(toolResults).toHaveLength(1);
        expect(toolResults[0]?.isError).toBe(true);
        expect(toolResults[0]?.content).toContain('Tool intentionally failed');
        assertSuccessfulCompletion(messages);
      } finally {
        await q.close();
      }
    });
  });

  // 【補足】ツールの実装関数が非同期（await で待ち時間を挟む）でも、結果が正しく CLI に返ることを検証するグループ。
  describe('Async Tool Handlers', () => {
    it('should handle async tool handlers with delays', async () => {
      // Define a tool with async delay using Zod schema
      // Zod スキーマで、非同期の待ち時間を含むツールを定義する。
      const delayedTool = tool(
        'delayed_response',
        'Returns a value after a delay',
        {
          delay: z.number().describe('Delay in milliseconds (max 100)'),
          value: z.string().describe('Value to return'),
        },
        async (args) => {
          // Cap delay at 100ms for test performance
          // テストの実行時間のため、待ち時間は最大 100ms に抑える。
          const actualDelay = Math.min(args.delay, 100);
          await new Promise((resolve) => setTimeout(resolve, actualDelay));
          return {
            content: [{ type: 'text', text: `Delayed result: ${args.value}` }],
          };
        },
      );

      const serverConfig = createSdkMcpServer({
        name: 'sdk-async',
        version: '1.0.0',
        tools: [delayedTool],
      });
      let streamingRequestIndex = 0;
      fakeResponse = ({ body }) => {
        if (body['stream'] !== true) {
          return { content: '{"selected_memories":[]}' };
        }
        const requestIndex = streamingRequestIndex++;
        return requestIndex === 0
          ? {
              toolCalls: [
                fakeToolCall('tool_search', {
                  query: `select:${MCP_DELAYED_RESPONSE}`,
                }),
              ],
            }
          : requestIndex === 1
            ? {
                toolCalls: [
                  fakeToolCall(MCP_DELAYED_RESPONSE, {
                    delay: 50,
                    value: 'test_async',
                  }),
                ],
              }
            : { content: 'Done.' };
      };

      const q = query({
        prompt: 'Run the delayed operation.',
        options: {
          ...SHARED_TEST_OPTIONS,
          ...fakeModelOptions(fakeServer.baseUrl),
          cwd: testDir,
          debug: false,
          mcpServers: {
            'sdk-async': serverConfig,
          },
        },
      });

      const messages: SDKMessage[] = [];

      try {
        for await (const message of q) {
          messages.push(message);
        }

        // Bridge contract: selected deferred tools remain hidden from the
        // advertised declaration list (stable prompt-cache prefix). Positive
        // controls (R2-9) keep the not.toContain assertion honest: the
        // snapshot must be a real, non-empty post-select declaration list.
        // 中継の約束事: 選択した遅延ツールは、公開される宣言一覧には出さないまま（プロンプトキャッシュの
        // 先頭部分を安定させるため）にする。陽性対照（R2-9）によって not.toContain の検証が無意味に
        // 通らないようにする: スナップショットは select 後の、実在する空でない宣言一覧でなければならない。
        const advertisedAfterSelect = advertisedToolNames(fakeServer, 1);
        expect(advertisedAfterSelect).toContain('tool_search');
        expect(advertisedAfterSelect).toContain('tool_call');
        expect(advertisedAfterSelect).not.toContain(MCP_DELAYED_RESPONSE);
        const toolResults = findToolResults(messages, MCP_DELAYED_RESPONSE);
        expect(toolResults).toHaveLength(1);
        expect(toolResults[0]?.isError).toBe(false);
        expect(toolResults[0]?.content.toLowerCase()).toMatch(/test_async/i);
        assertSuccessfulCompletion(messages);
      } finally {
        await q.close();
      }
    });
  });
});
