/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  query,
  isSDKAssistantMessage,
  isSDKSystemMessage,
  type SDKMessage,
  type SubagentConfig,
} from '@qwen-code/sdk';
import {
  SDKTestHelper,
  createSharedTestOptions,
  findToolUseBlocks,
  findToolResults,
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

// 【補足】このファイルの役割: SDK の query() の options.agents で渡したサブエージェント（subagent）定義が
// CLI に登録され、`agent` ツール経由で委譲（delegation）されることを E2E で検証する。
// 実モデルではなく integration-tests/fake-openai-server.ts の偽 OpenAI 互換サーバーを使い、
// 「何番目のリクエストに何を返すか」を決め打ちしてモデルの揺れに左右されないテストにしている。
// サブエージェントは親エージェントから `agent` ツールで起動される子エージェントで、独自のシステムプロンプトと
// 利用可能ツールの制限（tools）を持てる。

const SHARED_TEST_OPTIONS = createSharedTestOptions();
// 【補足】CLI がローカルの偽サーバーへ接続するとき HTTP プロキシを経由しないよう NO_PROXY を設定する。
// docker/podman サンドボックス内で CLI が動く場合は、ホスト側の偽サーバーに host.docker.internal で届くよう
// そのホスト名も含める（値は integration-tests/test-helper.ts で定義）。
const LOCAL_OPENAI_NO_PROXY = IS_CONTAINER_SANDBOX
  ? CONTAINER_SANDBOX_NO_PROXY
  : '127.0.0.1,localhost';
const FAKE_SERVER_OPTIONS = fakeServerHostOptions();

// 【補足】query() に渡す「偽サーバーをモデルとして使う」ためのオプション。authType 'openai' と
// OPENAI_BASE_URL で CLI の LLM 通信先を偽サーバーに向ける。`as const` はリテラル型 'openai' として
// 推論させるための指定（付けないと string 型に広がり、authType の型に合わなくなる）。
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

describe('Subagents (E2E)', () => {
  let helper: SDKTestHelper;
  let testWorkDir: string;
  let fakeResponse: FakeOpenAIHandler;
  let fakeServer: FakeOpenAIServer;

  // 【補足】各テストの前に作業ディレクトリと偽サーバーを用意する。偽サーバーのハンドラーは
  // `(context) => fakeResponse(context)` と間接参照にしているので、各テストが fakeResponse 変数を
  // 差し替えるだけで応答を変えられる（既定は単に 'Done.' と返す）。
  beforeEach(async () => {
    helper = new SDKTestHelper();
    testWorkDir = await helper.setup('subagent-tests');
    await helper.createFile('test.txt', 'Hello from test file\n');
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

  // 【補足】level: 'session'（このセッション限りの定義）のサブエージェントを 2 つ渡し、system/init メッセージの
  // agents 一覧に両方の名前が載ることを確認する。init を受け取った時点で return して検証を終える
  // （finally で q.close() が呼ばれ CLI プロセスも終了する）。
  it('registers multiple session-level subagents', async () => {
    const agents: SubagentConfig[] = [
      {
        name: 'greeter',
        description: 'Responds to greetings',
        systemPrompt: 'You are a friendly greeter.',
        level: 'session',
      },
      {
        name: 'math-helper',
        description: 'Helps with math problems',
        systemPrompt: 'You are a math expert.',
        level: 'session',
      },
    ];
    const q = query({
      prompt: 'Hello',
      options: {
        ...SHARED_TEST_OPTIONS,
        ...fakeModelOptions(fakeServer.baseUrl),
        cwd: testWorkDir,
        agents,
      },
    });

    try {
      for await (const message of q) {
        if (isSDKSystemMessage(message) && message.subtype === 'init') {
          expect(message.agents).toEqual(
            expect.arrayContaining(['greeter', 'math-helper']),
          );
          return;
        }
      }
      throw new Error('Missing init message');
    } finally {
      await q.close();
    }
  });

  it('delegates a file read to a tool-restricted subagent', async () => {
    // `agent` is natively deferred, and a deferred tool stays out of the
    // advertised declaration list even after `tool_search` selects it, so this
    // case pins the `tools.visible` contract instead: the subagent catalogue
    // has to ride in the first request for the assertion below to mean
    // anything.
    //
    // 日本語
    // `agent` ツールは本来「遅延（deferred）」ツールで、遅延ツールは `tool_search` で選ばれた後も
    // 宣言リスト（モデルに提示するツール一覧）に載らない。そこでこのケースでは代わりに `tools.visible`
    // の契約を固定する: 下のアサーションが意味を持つには、サブエージェントの一覧が最初のリクエストに
    // 含まれていなければならないためである。
    // 【補足】このテストの流れ（偽サーバーの応答をリクエスト順で決め打ち）:
    // 1. 1 回目のストリーミングリクエスト（親エージェント）: `agent` ツールで file-reader に委譲する tool call を返す。
    // 2. サブエージェントのリクエスト（tools に read_file を含む）: read_file の tool call を返す。
    // 3. それ以降: 'Done.' と返して終了させる。
    // stream が true でないリクエストはメモリー選択などの補助的な呼び出しなので、空の JSON で応答する。
    // 検証内容: (a) 親のツール定義に file-reader の説明が載る、(b) read_file 呼び出しの parent_tool_use_id が
    // agent 呼び出しの ID と一致する（＝サブエージェント内の呼び出しと判別できる）、(c) 読み取り結果が正しい、
    // (d) サブエージェントのツールが tools: ['read_file'] に制限され write_file を含まない。
    testWorkDir = await helper.setup('subagent-tests', {
      settings: { tools: { visible: ['agent'] } },
    });
    await helper.createFile('test.txt', 'Hello from test file\n');
    const fileReaderAgent: SubagentConfig = {
      name: 'file-reader',
      description: 'Reads a requested file and reports its exact contents.',
      systemPrompt: 'Read the requested file and report its exact contents.',
      level: 'session',
      tools: ['read_file'],
    };
    const testFile = helper.getPath('test.txt');
    let sentReadFile = false;
    let subagentToolNames: string[] = [];
    let streamingRequestIndex = 0;
    fakeResponse = ({ body }) => {
      if (body['stream'] !== true) {
        return { content: '{"selected_memories":[]}' };
      }
      const requestIndex = streamingRequestIndex++;
      if (requestIndex === 0) {
        return {
          toolCalls: [
            fakeToolCall('agent', {
              description: 'Read test file',
              prompt: `Read ${testFile} and return its exact contents.`,
              subagent_type: 'file-reader',
              run_in_background: false,
            }),
          ],
        };
      }
      const toolNames = Array.isArray(body['tools'])
        ? body['tools']
            .map(
              (tool) =>
                (tool as { function?: { name?: unknown } }).function?.name,
            )
            .filter((name): name is string => typeof name === 'string')
        : [];
      if (!sentReadFile && toolNames.includes('read_file')) {
        sentReadFile = true;
        subagentToolNames = toolNames;
        return {
          toolCalls: [fakeToolCall('read_file', { file_path: testFile })],
        };
      }
      return { content: 'Done.' };
    };
    const q = query({
      prompt: `Ask the file-reader subagent to read ${testFile}.`,
      options: {
        ...SHARED_TEST_OPTIONS,
        ...fakeModelOptions(fakeServer.baseUrl),
        cwd: testWorkDir,
        agents: [fileReaderAgent],
        permissionMode: 'yolo',
      },
    });

    const messages: SDKMessage[] = [];
    let agentToolUseId: string | undefined;
    let readFileParentToolUseId: string | null | undefined;

    try {
      for await (const message of q) {
        messages.push(message);
        if (!isSDKAssistantMessage(message)) continue;

        const agentToolUse = findToolUseBlocks(message, 'agent')[0];
        if (agentToolUse) agentToolUseId = agentToolUse.id;

        if (findToolUseBlocks(message, 'read_file').length > 0) {
          readFileParentToolUseId = message.parent_tool_use_id;
        }
      }

      expect(
        fakeServer.requests.find(({ body }) => body['stream'] === true)?.body[
          'tools'
        ],
      ).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            function: expect.objectContaining({
              name: 'agent',
              description: expect.stringContaining('file-reader'),
            }),
          }),
        ]),
      );
      expect(agentToolUseId).toBeDefined();
      expect(readFileParentToolUseId).toBe(agentToolUseId);
      const readResults = findToolResults(messages, 'read_file');
      expect(readResults).toHaveLength(1);
      expect(readResults[0]?.isError).toBe(false);
      expect(readResults[0]?.content).toContain('Hello from test file');

      expect(subagentToolNames).toContain('read_file');
      expect(subagentToolNames).not.toContain('write_file');
      assertSuccessfulCompletion(messages);
    } finally {
      await q.close();
    }
  });

  // 【補足】agents に空配列を渡してもエラーにならず、init の agents が空配列になることを確認する（境界値のテスト）。
  it('accepts an empty subagent array', async () => {
    const q = query({
      prompt: 'Hello',
      options: {
        ...SHARED_TEST_OPTIONS,
        ...fakeModelOptions(fakeServer.baseUrl),
        cwd: testWorkDir,
        agents: [],
      },
    });

    try {
      for await (const message of q) {
        if (isSDKSystemMessage(message) && message.subtype === 'init') {
          expect(message.agents).toEqual([]);
          return;
        }
      }
      throw new Error('Missing init message');
    } finally {
      await q.close();
    }
  });
});
