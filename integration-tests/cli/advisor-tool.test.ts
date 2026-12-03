/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// ネイティブの Advisor ツール（実行役モデル executor とは別の「助言役モデル advisor」に相談する仕組み）の E2E テスト。
// バンドル済み CLI を stream-json 入出力のヘッドレスモードで起動し、偽 OpenAI サーバーが
// body.model（executor-model / advisor-model）で応答を出し分ける。
// 検証内容: ツール検索経由の遅延（deferred）発見、助言役へのトランスクリプト転送と助言の再注入、
// 助言役の失敗からの継続、サブエージェントからの相談、セッション内の利用回数上限、--advisor off での無効化。
import { afterEach, describe, expect, it, vi } from 'vitest';
import { join } from 'node:path';
import {
  CONTAINER_SANDBOX_NO_PROXY,
  fakeServerHostOptions,
  IS_CONTAINER_SANDBOX,
  TestRig,
} from '../test-helper.js';
import {
  fakeToolCall,
  startFakeOpenAIServer,
  type FakeOpenAIServer,
} from '../fake-openai-server.js';

// 【補足】JSON の任意オブジェクトを表す型の別名（Java の Map<String, Object> 相当）。
type JsonObject = Record<string, unknown>;

// 【補足】テストごとに作る rig とサーバー。afterEach で必ず閉じ、環境変数のスタブも元に戻す。
let rig: TestRig | undefined;
let server: FakeOpenAIServer | undefined;

afterEach(async () => {
  vi.unstubAllEnvs();
  await server?.close();
  await rig?.cleanup();
  server = undefined;
  rig = undefined;
});

// 【補足】要求本文の messages 配列からオブジェクトだけを取り出す。`value is JsonObject` は型述語（type predicate）で、
// filter の結果の型を JsonObject[] に絞り込む（Java には無い TypeScript 特有の仕組み）。
function messages(body: JsonObject): JsonObject[] {
  return Array.isArray(body['messages'])
    ? body['messages'].filter(
        (value): value is JsonObject =>
          typeof value === 'object' && value !== null,
      )
    : [];
}

// 【補足】メッセージの content（文字列、またはパーツ配列）からテキストだけを連結して取り出す。
function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) =>
      typeof part === 'object' &&
      part !== null &&
      typeof (part as JsonObject)['text'] === 'string'
        ? String((part as JsonObject)['text'])
        : '',
    )
    .join('\n');
}

// 【補足】要求内の全メッセージのテキストを連結する。偽サーバーが「今どの段階か」を判定するのに使う。
function requestText(body: JsonObject): string {
  return messages(body)
    .map((message) => contentText(message['content']))
    .join('\n');
}

// 【補足】要求でモデルに宣言されたツール名（tools[].function.name）の一覧を返す。
function toolNames(body: JsonObject): string[] {
  return Array.isArray(body['tools'])
    ? body['tools'].flatMap((tool) => {
        if (typeof tool !== 'object' || tool === null) return [];
        const fn = (tool as JsonObject)['function'];
        if (typeof fn !== 'object' || fn === null) return [];
        const name = (fn as JsonObject)['name'];
        return typeof name === 'string' ? [name] : [];
      })
    : [];
}

// 【補足】子 CLI に引き継がれる環境変数を vi.stubEnv で設定する。HOME/QWEN_HOME をテストディレクトリに隔離し、
// 偽サーバーへ向けるため API キー・ベース URL・モデル名を設定、プロキシ変数を空にする。
// コンテナサンドボックスではホスト側へ届くよう CONTAINER_SANDBOX_NO_PROXY を使う。
function configureEnv(testDir: string, baseUrl: string): void {
  const noProxy = IS_CONTAINER_SANDBOX
    ? CONTAINER_SANDBOX_NO_PROXY
    : '127.0.0.1,localhost';
  vi.stubEnv('HOME', testDir);
  vi.stubEnv('QWEN_HOME', join(testDir, '.qwen'));
  vi.stubEnv('QWEN_RUNTIME_DIR', join(testDir, '.qwen'));
  vi.stubEnv('OPENAI_API_KEY', 'fake-key');
  vi.stubEnv('OPENAI_BASE_URL', baseUrl);
  vi.stubEnv('OPENAI_MODEL', 'executor-model');
  vi.stubEnv('QWEN_MODEL', 'executor-model');
  for (const name of [
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'ALL_PROXY',
    'http_proxy',
    'https_proxy',
    'all_proxy',
  ]) {
    vi.stubEnv(name, '');
  }
  vi.stubEnv('NO_PROXY', noProxy);
  vi.stubEnv('no_proxy', noProxy);
}

// 【補足】executor-model と advisor-model の 2 つを modelProviders に登録した設定で rig を用意する。
// advisorMaxUses は 1 セッション内の相談回数の上限（0 は無制限。packages/core/src/config/config.ts で既定値 0 = 無制限として扱われる）、
// visible=false なら advisor ツールを最初から見せず、tool_search による遅延発見を要求する（threshold: 0）。
async function setupRig(
  baseUrl: string,
  advisorMaxUses = 0,
  visible = true,
): Promise<TestRig> {
  const nextRig = new TestRig();
  await nextRig.setup('native advisor tool', {
    settings: {
      modelProviders: {
        openai: [
          {
            id: 'executor-model',
            name: 'Executor Model',
            baseUrl,
            envKey: 'OPENAI_API_KEY',
          },
          {
            id: 'advisor-model',
            name: 'Advisor Model',
            baseUrl,
            envKey: 'OPENAI_API_KEY',
          },
        ],
      },
      security: { auth: { selectedType: 'openai' } },
      advisorModel: 'advisor-model',
      advisorMaxUses,
      tools: { visible: visible ? ['advisor'] : [] },
      toolSearch: { threshold: 0 },
      ui: { enableFollowupSuggestions: false },
      // The background memory extractor adds an executor-model request to
      // every tool-completing turn; these tests assert exact request counts.
      // 日本語
      // バックグラウンドのメモリ抽出は、ツールが完了するターンのたびに executor-model への要求を 1 件追加する。
      // これらのテストは要求件数を厳密に検証するので無効にする。
      memory: { enableManagedAutoMemory: false },
    },
  });
  configureEnv(nextRig.testDir!, baseUrl);
  return nextRig;
}

// 【補足】stream-json 形式で initialize の control_request と user メッセージを stdin に流し、
// ヘッドレス CLI を 1 回実行して出力を返す。advisor に 'off' を渡すとセッションで Advisor を無効化する。
async function runPrompt(prompt: string, advisor = 'advisor-model') {
  const sessionId = crypto.randomUUID();
  const input = [
    {
      type: 'control_request',
      request_id: 'initialize-advisor-test',
      request: { subtype: 'initialize' },
    },
    {
      type: 'user',
      session_id: sessionId,
      message: { role: 'user', content: prompt },
      parent_tool_use_id: null,
    },
  ]
    .map((message) => JSON.stringify(message))
    .join('\n');
  return rig!.run(
    { stdin: input },
    '--auth-type',
    'openai',
    '--model',
    'executor-model',
    '--advisor',
    advisor,
    '--openai-base-url',
    server!.baseUrl,
    '--openai-api-key',
    'fake-key',
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
  );
}

describe('native Advisor tool', () => {
  // 【補足】advisor ツールが初期宣言に含まれない（visible=false）場合でも、tool_search('select:advisor') で発見し、
  // tool_call ブリッジ経由で呼び出せることを検証する。その間 executor へのツール宣言は変化しない
  // （advisor は宣言に追加されず、tool_search / tool_call のみ）。助言役への要求は 1 件で、ツールは渡されない。
  it('discovers a deferred advisor and consults through the bridge without changing declarations', async () => {
    server = await startFakeOpenAIServer(({ body }) => {
      if (body['model'] === 'advisor-model') {
        return { content: 'Deferred consultation succeeded.' };
      }
      if (body['stream'] !== true) {
        return { content: '{"selected_memories":[]}' };
      }
      const text = requestText(body);
      if (text.includes('Deferred consultation succeeded.')) {
        return { content: 'Executor continued after deferred advice.' };
      }
      const found = messages(body).some(
        (message) =>
          message['role'] === 'tool' &&
          contentText(message['content']).includes('<functions>'),
      );
      return {
        toolCalls: [
          found
            ? fakeToolCall(
                'tool_call',
                { name: 'advisor', arguments: {} },
                'consult',
              )
            : fakeToolCall(
                'tool_search',
                { query: 'select:advisor' },
                'discover',
              ),
        ],
      };
    }, fakeServerHostOptions());
    rig = await setupRig(server.baseUrl, 0, false);
    const output = await runPrompt(
      'Assess this substantial implementation approach.',
    );
    expect(output).toContain('Executor continued after deferred advice.');
    const requests = server.requests.map((request) => request.body);
    const executor = requests.filter(
      (body) => body['model'] === 'executor-model' && body['stream'] === true,
    );
    expect(executor.length).toBe(3);
    expect(requestText(executor[0])).toContain('gather context first');
    for (const body of executor) {
      expect(toolNames(body)).not.toContain('advisor');
      expect(toolNames(body)).toContain('tool_search');
      expect(toolNames(body)).toContain('tool_call');
    }
    expect(toolNames(executor[2])).toEqual(toolNames(executor[0]));
    const advisor = requests.filter(
      (body) => body['model'] === 'advisor-model',
    );
    expect(advisor).toHaveLength(1);
    expect(toolNames(advisor[0])).toEqual([]);
  });

  // 【補足】助言役（ツール無しモデル）へ、executor のシステム指示・ツール宣言・それまでの会話（過去ターン、
  // ツール結果、アシスタントの発言）を JSON の証拠として転送し、その助言が executor の会話へ再注入されて
  // 最終回答に至ることを検証する。
  it('forwards the transcript to a no-tools model and reinjects its review', async () => {
    let evidenceFile = '';
    server = await startFakeOpenAIServer(({ body }) => {
      if (body['model'] === 'advisor-model') {
        return {
          content: 'The approach is sound. Finish the task.',
        };
      }
      if (body['stream'] !== true) {
        return { content: '{"selected_memories":[]}' };
      }
      const text = requestText(body);
      if (text.includes('The approach is sound.')) {
        return { content: 'Final answer after Advisor feedback.' };
      }
      if (text.includes('wire-level evidence')) {
        return {
          content: 'I found the evidence and will ask for a second opinion.',
          toolCalls: [fakeToolCall('advisor', {}, 'advisor-call')],
        };
      }
      if (text.includes('Review the task and finish.')) {
        return {
          content: 'I will inspect the evidence first.',
          toolCalls: [
            fakeToolCall('read_file', { file_path: evidenceFile }, 'read-call'),
          ],
        };
      }
      return { content: 'Prior answer with unique context.' };
    }, fakeServerHostOptions());

    rig = await setupRig(server.baseUrl);
    evidenceFile = rig.createFile('evidence.txt', 'wire-level evidence');
    const sessionId = crypto.randomUUID();
    const input = [
      {
        type: 'control_request',
        request_id: 'initialize-advisor-test',
        request: { subtype: 'initialize' },
      },
      {
        type: 'user',
        session_id: sessionId,
        message: { role: 'user', content: 'Remember this prior request.' },
        parent_tool_use_id: null,
      },
      {
        type: 'user',
        session_id: sessionId,
        message: { role: 'user', content: 'Review the task and finish.' },
        parent_tool_use_id: null,
      },
    ]
      .map((message) => JSON.stringify(message))
      .join('\n');

    const output = await rig.run(
      { stdin: input },
      '--auth-type',
      'openai',
      '--model',
      'executor-model',
      '--advisor',
      'advisor-model',
      '--openai-base-url',
      server.baseUrl,
      '--openai-api-key',
      'fake-key',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
    );

    expect(output).toContain('Final answer after Advisor feedback.');
    const requests = server.requests.map((request) => request.body);
    const executorRequests = requests.filter(
      (body) => body['stream'] === true && body['model'] === 'executor-model',
    );
    const advisorRequests = requests.filter(
      (body) => body['model'] === 'advisor-model',
    );
    expect(
      executorRequests.some((request) =>
        toolNames(request).includes('advisor'),
      ),
    ).toBe(true);
    expect(advisorRequests).toHaveLength(1);
    expect(toolNames(advisorRequests[0]!)).toEqual([]);

    const advisorText = requestText(advisorRequests[0]!);
    const evidenceText = messages(advisorRequests[0]!)
      .map((message) => contentText(message['content']))
      .find((text) => text.startsWith('{'));
    expect(evidenceText).toBeDefined();
    const evidence = JSON.parse(evidenceText!) as JsonObject;
    expect(advisorText).toContain('independent senior advisor');
    expect(JSON.stringify(evidence['executorSystemInstruction'])).toContain(
      'You are Qwen Code',
    );
    expect(JSON.stringify(evidence['executorToolDeclarations'])).toContain(
      'read_file',
    );
    const transcript = JSON.stringify(evidence['transcript']);
    expect(transcript).toContain('Remember this prior request.');
    expect(transcript).toContain('Prior answer with unique context.');
    expect(transcript).toContain('wire-level evidence');
    expect(transcript).toContain('I will inspect the evidence first.');
    expect(transcript).toContain(
      'I found the evidence and will ask for a second opinion.',
    );
  });

  // 【補足】助言役のプロバイダーがエラーを返しても、エラー内容がツール結果として executor に返り、
  // executor が処理を続けられることを検証する。
  it('lets the executor continue after an Advisor failure', async () => {
    server = await startFakeOpenAIServer(({ body }) => {
      if (body['model'] === 'advisor-model') {
        return { errorContent: 'ADVISOR_PROVIDER_FAILURE' };
      }
      if (body['stream'] !== true) {
        return { content: '{"selected_memories":[]}' };
      }
      const text = requestText(body);
      if (text.includes('ADVISOR_PROVIDER_FAILURE')) {
        return { content: 'Executor continued without Advisor.' };
      }
      return {
        content: 'I will ask Advisor.',
        toolCalls: [fakeToolCall('advisor', {}, 'advisor-failure-call')],
      };
    }, fakeServerHostOptions());
    rig = await setupRig(server.baseUrl);

    const output = await runPrompt('Test Advisor failure handling.');

    expect(output).toContain('Executor continued without Advisor.');
    expect(
      server.requests.filter(
        (request) => request.body['model'] === 'advisor-model',
      ),
    ).toHaveLength(1);
  });

  // 【補足】通常のサブエージェント（.qwen/agents/consultant.md、tools: advisor）が Advisor に相談するとき、
  // 親ではなくサブエージェント自身の会話（システム指示・タスク）が転送されることを検証する。
  // 親だけが知る PARENT_ONLY_TASK が助言役への要求に含まれないことが肝心。
  it('lets an ordinary subagent consult with its own conversation', async () => {
    server = await startFakeOpenAIServer(({ body }) => {
      if (body['model'] === 'advisor-model')
        return { content: 'Child advice: check the independent evidence.' };
      if (body['stream'] !== true)
        return { content: '{"selected_memories":[]}' };
      const text = requestText(body);
      if (text.includes('CHILD_FINISHED'))
        return { content: 'PARENT_FINISHED' };
      if (text.includes('Child advice:')) return { content: 'CHILD_FINISHED' };
      const child = messages(body).some(
        (m) =>
          m['role'] === 'system' &&
          contentText(m['content']).includes('CONSULTANT_ONLY_SYSTEM'),
      );
      if (child)
        return {
          content: 'Child orientation complete.',
          toolCalls: [fakeToolCall('advisor', {}, 'child-consult')],
        };
      return {
        content: 'Delegating.',
        toolCalls: [
          fakeToolCall(
            'agent',
            {
              subagent_type: 'consultant',
              run_in_background: false,
              description: 'Independent check',
              prompt: 'CHILD_ONLY_TASK: inspect the reasoning and finish.',
            },
            'launch-child',
          ),
        ],
      };
    }, fakeServerHostOptions());
    rig = await setupRig(server.baseUrl);
    rig.mkdir('.qwen/agents');
    rig.createFile(
      '.qwen/agents/consultant.md',
      '---\nname: consultant\ndescription: Independent reasoning consultant\ntools: advisor\n---\nCONSULTANT_ONLY_SYSTEM: examine your task independently.',
    );
    const output = await runPrompt(
      'PARENT_ONLY_TASK: delegate an independent check.',
    );
    expect(output).toContain('PARENT_FINISHED');
    const calls = server.requests.filter(
      (r) => r.body['model'] === 'advisor-model',
    );
    expect(calls).toHaveLength(1);
    expect(toolNames(calls[0]!.body)).toEqual([]);
    const evidence = requestText(calls[0]!.body);
    expect(evidence).toContain('CONSULTANT_ONLY_SYSTEM');
    expect(evidence).toContain('CHILD_ONLY_TASK');
    expect(evidence).toContain('Child orientation complete.');
    expect(evidence).not.toContain('PARENT_ONLY_TASK');
  });

  // 【補足】advisorMaxUses=1 のとき、2 回目の相談は助言役に要求を送らず「usage limit reached」を返し、
  // executor がそれを受けて処理を続けられることを検証する。
  it('continues after the session limit without a second Advisor request', async () => {
    server = await startFakeOpenAIServer(({ body }) => {
      if (body['model'] === 'advisor-model')
        return { content: 'First independent advice.' };
      if (body['stream'] !== true)
        return { content: '{"selected_memories":[]}' };
      if (requestText(body).includes('usage limit reached'))
        return { content: 'Continued after the limit.' };
      return {
        content: 'Consulting.',
        toolCalls: [
          fakeToolCall(
            'advisor',
            {},
            `consult-${server?.requests.length ?? 0}`,
          ),
        ],
      };
    }, fakeServerHostOptions());
    rig = await setupRig(server.baseUrl, 1);
    const output = await runPrompt('Exercise the session limit.');
    expect(output).toContain('Continued after the limit.');
    expect(
      server.requests.filter((r) => r.body['model'] === 'advisor-model'),
    ).toHaveLength(1);
  });

  // 【補足】--advisor off でセッションの Advisor を無効にすると、executor のツール宣言に advisor が現れず、
  // 助言役への要求も一切発生しないことを検証する。
  it('does not expose or request Advisor when the session override is off', async () => {
    server = await startFakeOpenAIServer(
      ({ body }) => ({
        content:
          body['stream'] === true
            ? 'Advisor is not available in this request.'
            : '{"selected_memories":[]}',
      }),
      fakeServerHostOptions(),
    );
    rig = await setupRig(server.baseUrl);

    const output = await runPrompt('Check the available tools.', 'off');

    expect(output).toContain('Advisor is not available in this request.');
    const executorRequests = server.requests.filter(
      (request) => request.body['model'] === 'executor-model',
    );
    expect(
      executorRequests.every(
        (request) => !toolNames(request.body).includes('advisor'),
      ),
    ).toBe(true);
    expect(
      server.requests.some(
        (request) => request.body['model'] === 'advisor-model',
      ),
    ).toBe(false);
  });
});
