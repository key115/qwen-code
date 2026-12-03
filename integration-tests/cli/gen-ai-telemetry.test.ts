/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: OpenTelemetry の GenAI セマンティック規約（`gen_ai.*` 属性）に沿った
// テレメトリ出力を、ビルド済み CLI + 偽の OpenAI 互換サーバーで E2E 検証する統合テスト。
// - 対象スパン: `qwen-code.interaction`（1 ターン全体、invoke_agent）、`qwen-code.llm_request`（モデル呼び出し、chat）、
//   `qwen-code.tool`（ツール実行、execute_tool）。
// - TestRig の設定で telemetry.target='local' となり、スパンは作業ディレクトリの telemetry.log に JSON で書き出される。
// - 関連実装: packages/core/src/telemetry/gen-ai-request.ts（リクエスト属性の組み立て）、
//   packages/core/src/telemetry/config.ts（QWEN_TELEMETRY_USER_ID 等の環境変数の読み込み）。
import { afterEach, describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { TestRig } from '../test-helper.js';
import {
  fakeToolCall,
  startFakeOpenAIServer,
  type FakeOpenAIServer,
} from '../fake-openai-server.js';

// 【補足】telemetry.log に出力されるスパン 1 件分のうち、テストが参照するフィールドだけを型にしたもの。
// `?:` はオプショナルプロパティ（存在しない可能性がある）。_spanContext / parentSpanContext で親子関係を確かめる。
type TelemetryRecord = {
  name?: string;
  attributes?: Record<string, unknown>;
  _spanContext?: { traceId?: string; spanId?: string };
  parentSpanContext?: { traceId?: string; spanId?: string };
  status?: { code?: number; message?: string };
  events?: Array<{ name?: string }>;
  resource?: {
    _rawAttributes?: Array<[string, unknown]>;
  };
};

// 【補足】Windows とコンテナ型サンドボックス有効時はスキップ（ホスト上の偽モデルサーバーに届かないため）。
// describeLocal は条件に応じて describe / describe.skip を切り替える別名。
const SKIP =
  process.platform === 'win32' ||
  Boolean(
    process.env['QWEN_SANDBOX'] &&
      process.env['QWEN_SANDBOX']!.toLowerCase() !== 'false',
  );
const describeLocal = SKIP ? describe.skip : describe;

let rig: TestRig | undefined;
let server: FakeOpenAIServer | undefined;

// 【補足】telemetry.log は JSON オブジェクトを `}\n{` 区切りで連結した形式（JSON Lines ではなく複数行に整形された
// オブジェクトの連続）なので、区切りで分割して括弧を補い、1 件ずつ JSON.parse する。壊れた断片は捨てる。
function parseTelemetry(content: string): TelemetryRecord[] {
  return content
    .split(/}\n{/)
    .map((value, index, values) => {
      const prefix = index === 0 ? '' : '{';
      const suffix = index === values.length - 1 ? '' : '}';
      return `${prefix}${value}${suffix}`.trim();
    })
    .filter(Boolean)
    .flatMap((value) => {
      try {
        return [JSON.parse(value) as TelemetryRecord];
      } catch {
        return [];
      }
    });
}

// 【補足】process.env を一時的に書き換え、元に戻す関数を返す（undefined は「変数を削除」の意味）。
// 子プロセスとして起動される CLI はこの環境変数を継承する。vi.stubEnv を使わず手動で退避・復元している。
function setEnvironment(
  values: Record<string, string | undefined>,
): () => void {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(values)) {
    previous.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return () => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

afterEach(async () => {
  await server?.close();
  server = undefined;
  await rig?.cleanup();
  rig = undefined;
});

describeLocal('GenAI telemetry fields', () => {
  // 【補足】ツール呼び出しを 1 回含む完全な 1 ターンで、LLM スパンとツールスパンの GenAI 属性が揃っていることを検証する。
  // 偽モデルは 1 回目にテキスト + run_shell_command(pwd) のツール呼び出しを返し、
  // 2 回目は n=2 に対応して 2 つの選択肢（choice）を返す（1 つ目はストリーミングの分割チャンク）。
  it('exports aligned LLM and tool fields across a complete tool turn', async () => {
    server = await startFakeOpenAIServer(({ requestIndex }) =>
      requestIndex === 0
        ? {
            model: 'provider-model-tool',
            content: 'I will run the tool.',
            toolCalls: [
              fakeToolCall(
                'run_shell_command',
                { command: 'pwd' },
                'provider-call-123',
              ),
            ],
            usage: {
              prompt_tokens: 20,
              completion_tokens: 4,
              total_tokens: 24,
              prompt_tokens_details: { cached_tokens: 3 },
            },
          }
        : {
            model: 'provider-model-final',
            choices: [
              {
                index: 0,
                contentChunks: ['Tool ', 'completed.'],
                finishReason: 'stop',
              },
              {
                index: 1,
                content: 'Alternative final answer.',
                finishReason: 'stop',
              },
            ],
            usage: {
              prompt_tokens: 30,
              completion_tokens: 5,
              total_tokens: 35,
            },
          },
    );

    rig = new TestRig();
    await rig.setup('gen-ai-telemetry', {
      settings: {
        security: { auth: { selectedType: 'openai' } },
        model: {
          name: 'request-model',
          generationConfig: {
            samplingParams: {
              n: 2,
              max_tokens: 128,
              temperature: 0,
              top_p: 0.8,
              frequency_penalty: -0.1,
              presence_penalty: 0.2,
              stop: ['END', 'DONE'],
            },
          },
        },
        ui: { enableFollowupSuggestions: false },
        outboundCorrelation: { propagateTraceContext: true },
        // The background memory extractor fires after tool-completing
        //
        // 日本語
        // バックグラウンドの記憶抽出（memory extractor）はツールを完了したターンの後に動作し、
        // 3 本目の llm_request スパンとリクエストを追加してしまうため無効化する。
        // turns and would add a third llm_request span and request.
        memory: { enableManagedAutoMemory: false },
      },
    });

    // 【補足】偽サーバーへ向けるための環境変数。プロキシ系は削除してローカル通信がプロキシを経由しないようにする。
    // QWEN_TELEMETRY_INCLUDE_SENSITIVE_SPAN_ATTRIBUTES=true でプロンプト・応答・ツール引数等の機微情報もスパンに含める。
    // QWEN_TELEMETRY_USER_ID はスパン属性 gen_ai.user.id に入るユーザー ID。
    const restoreEnvironment = setEnvironment({
      HOME: rig.testDir!,
      QWEN_HOME: join(rig.testDir!, '.qwen'),
      OPENAI_API_KEY: 'fake-key',
      OPENAI_BASE_URL: server.baseUrl,
      OPENAI_MODEL: 'request-model',
      QWEN_MODEL: 'request-model',
      NO_PROXY: '127.0.0.1,localhost',
      no_proxy: '127.0.0.1,localhost',
      HTTP_PROXY: undefined,
      HTTPS_PROXY: undefined,
      ALL_PROXY: undefined,
      http_proxy: undefined,
      https_proxy: undefined,
      all_proxy: undefined,
      DASHSCOPE_PROXY_BASE_URL: undefined,
      QWEN_TELEMETRY_INCLUDE_SENSITIVE_SPAN_ATTRIBUTES: 'true',
      QWEN_TELEMETRY_USER_ID: 'integration-user-079458',
    });

    try {
      await rig.run(
        'Run the requested tool and then report completion.',
        '--output-format',
        'json',
      );
    } finally {
      restoreEnvironment();
    }

    // 【補足】ここから検証。主な観点:
    // 1. interaction スパンは 1 本で、ユーザー入力と最終回答（最初の choice のみ）を持ち、
    //    途中のテキスト・別 choice・ツール呼び出し ID は含まない。モデル名は qwen-code.model に入れる。
    // 2. llm_request スパンは 2 本で、リクエストパラメーター（n, max_tokens, temperature 等）、
    //    応答モデル名、finish_reason、トークン使用量（キャッシュ読み取り含む）が gen_ai.* 名で記録される。
    // 3. 入力メッセージの role 列が実際の API リクエストと一致し、2 回目の入力にはツール結果が含まれる。
    // 4. gen_ai.tool.definitions が実際に送ったツール定義と一致する。
    // 5. 旧形式の独自属性名（input_tokens, temperature など）が残っていない。
    // 6. tool スパンにツール名・呼び出し ID・引数・結果が入り、旧属性名は無い。
    // 7. すべての子スパンが interaction スパンを親とし同じトレース ID を持ち、ステータスは OK（0）。
    // 8. ユーザー ID は 3 種の正規スパンにだけ付き、リソース属性や他のスパンには漏れない。
    // 9. 偽サーバーへのリクエストに W3C traceparent ヘッダーが付き、baggage にユーザー ID が漏れない。
    const records = parseTelemetry(rig.readFile('telemetry.log'));
    const llmSpans = records.filter(
      (record) => record.name === 'qwen-code.llm_request',
    );
    expect(llmSpans).toHaveLength(2);

    const firstLlm = llmSpans[0]!.attributes!;
    const secondLlm = llmSpans[1]!.attributes!;
    const interactionSpans = records.filter(
      (record) => record.name === 'qwen-code.interaction',
    );
    expect(interactionSpans).toHaveLength(1);
    const interactionSpan = interactionSpans[0]!;
    expect(interactionSpan?.attributes?.['gen_ai.user.id']).toBe(
      'integration-user-079458',
    );
    expect(interactionSpan.attributes).toMatchObject({
      'gen_ai.operation.name': 'invoke_agent',
      'gen_ai.agent.name': 'qwen-code',
      'gen_ai.conversation.id': expect.any(String),
      'qwen-code.model': 'request-model',
    });
    expect(interactionSpan.attributes).not.toHaveProperty(
      'gen_ai.request.model',
    );
    expect(interactionSpan.attributes).not.toHaveProperty(
      'gen_ai.provider.name',
    );
    expect(interactionSpan.attributes).not.toHaveProperty('gen_ai.output.type');
    expect(
      JSON.parse(
        interactionSpan.attributes?.['gen_ai.input.messages'] as string,
      ),
    ).toEqual([
      {
        role: 'user',
        parts: [
          {
            type: 'text',
            content: 'Run the requested tool and then report completion.',
          },
        ],
      },
    ]);
    expect(
      JSON.parse(
        interactionSpan.attributes?.['gen_ai.output.messages'] as string,
      ),
    ).toEqual([
      {
        role: 'assistant',
        parts: [{ type: 'text', content: 'Tool completed.' }],
        finish_reason: 'stop',
      },
    ]);
    const interactionMessages = JSON.stringify({
      input: interactionSpan.attributes?.['gen_ai.input.messages'],
      output: interactionSpan.attributes?.['gen_ai.output.messages'],
    });
    expect(interactionMessages).not.toContain('I will run the tool.');
    expect(interactionMessages).not.toContain('Alternative final answer.');
    expect(interactionMessages).not.toContain('provider-call-123');
    expect(firstLlm).toMatchObject({
      'gen_ai.user.id': 'integration-user-079458',
      'gen_ai.operation.name': 'chat',
      'gen_ai.provider.name': 'openai',
      'gen_ai.request.model': 'request-model',
      'gen_ai.request.choice.count': 2,
      'gen_ai.request.max_tokens': 128,
      'gen_ai.request.temperature': 0,
      'gen_ai.request.top_p': 0.8,
      'gen_ai.request.frequency_penalty': -0.1,
      'gen_ai.request.presence_penalty': 0.2,
      'gen_ai.request.stop_sequences': ['END', 'DONE'],
      'gen_ai.response.model': 'provider-model-tool',
      'gen_ai.response.finish_reasons': ['tool_calls'],
      'gen_ai.usage.input_tokens': 20,
      'gen_ai.usage.output_tokens': 4,
      'gen_ai.usage.cache_read.input_tokens': 3,
    });
    expect(secondLlm).toMatchObject({
      'gen_ai.user.id': 'integration-user-079458',
      'gen_ai.operation.name': 'chat',
      'gen_ai.provider.name': 'openai',
      'gen_ai.request.choice.count': 2,
      'gen_ai.request.max_tokens': 128,
      'gen_ai.request.temperature': 0,
      'gen_ai.request.top_p': 0.8,
      'gen_ai.request.frequency_penalty': -0.1,
      'gen_ai.request.presence_penalty': 0.2,
      'gen_ai.request.stop_sequences': ['END', 'DONE'],
      'gen_ai.response.model': 'provider-model-final',
      'gen_ai.response.finish_reasons': ['stop', 'stop'],
      'gen_ai.usage.input_tokens': 30,
      'gen_ai.usage.output_tokens': 5,
    });
    expect(firstLlm['gen_ai.conversation.id']).toEqual(
      secondLlm['gen_ai.conversation.id'],
    );
    expect(firstLlm['gen_ai.conversation.id']).toEqual(expect.any(String));

    const firstRequest = server.requests[0]!.body;
    const firstInput = JSON.parse(
      firstLlm['gen_ai.input.messages'] as string,
    ) as Array<Record<string, unknown>>;
    const secondInput = JSON.parse(
      secondLlm['gen_ai.input.messages'] as string,
    ) as Array<Record<string, unknown>>;
    expect(firstInput.map((message) => message['role'])).toEqual(
      (firstRequest['messages'] as Array<Record<string, unknown>>).map(
        (message) => message['role'],
      ),
    );
    expect(
      JSON.stringify(firstInput).includes(
        'Run the requested tool and then report completion.',
      ),
    ).toBe(true);
    expect(
      secondInput.some(
        (message) =>
          message['role'] === 'tool' &&
          JSON.stringify(message).includes('provider-call-123'),
      ),
    ).toBe(true);
    expect(secondInput.length).toBeGreaterThan(firstInput.length);
    expect(firstLlm).not.toHaveProperty('gen_ai.system_instructions');
    expect(secondLlm).not.toHaveProperty('gen_ai.system_instructions');

    const rawTools = firstRequest['tools'] as Array<{
      type: string;
      function: {
        name: string;
        description?: string;
        parameters?: object;
      };
    }>;
    const toolDefinitions = JSON.parse(
      firstLlm['gen_ai.tool.definitions'] as string,
    ) as Array<Record<string, unknown>>;
    expect(toolDefinitions).toEqual(
      rawTools.map((tool) => ({
        type: tool.type,
        name: tool.function.name,
        ...(tool.function.description !== undefined
          ? { description: tool.function.description }
          : {}),
        ...(tool.function.parameters !== undefined
          ? { parameters: tool.function.parameters }
          : {}),
      })),
    );

    expect(JSON.parse(firstLlm['gen_ai.output.messages'] as string)).toEqual([
      {
        role: 'assistant',
        parts: [
          { type: 'text', content: 'I will run the tool.' },
          {
            type: 'tool_call',
            id: 'provider-call-123',
            name: 'run_shell_command',
            arguments: { command: 'pwd' },
          },
        ],
        finish_reason: 'tool_calls',
      },
    ]);
    expect(JSON.parse(secondLlm['gen_ai.output.messages'] as string)).toEqual([
      {
        role: 'assistant',
        parts: [{ type: 'text', content: 'Tool completed.' }],
        finish_reason: 'stop',
      },
      {
        role: 'assistant',
        parts: [{ type: 'text', content: 'Alternative final answer.' }],
        finish_reason: 'stop',
      },
    ]);

    for (const attributes of [firstLlm, secondLlm]) {
      expect(attributes).not.toHaveProperty('gen_ai.agent.name');
      expect(attributes).not.toHaveProperty('qwen-code.model');
      expect(attributes).not.toHaveProperty('response_id');
      expect(attributes).not.toHaveProperty('input_tokens');
      expect(attributes).not.toHaveProperty('output_tokens');
      expect(attributes).not.toHaveProperty('cached_input_tokens');
      expect(attributes).not.toHaveProperty('gen_ai.usage.cached_tokens');
      expect(attributes).not.toHaveProperty(
        'gen_ai.server.time_to_first_token',
      );
      expect(attributes).not.toHaveProperty('gen_ai.usage.reasoning_tokens');
      expect(attributes).not.toHaveProperty('choice_count');
      expect(attributes).not.toHaveProperty('max_tokens');
      expect(attributes).not.toHaveProperty('temperature');
      expect(attributes).not.toHaveProperty('top_p');
      expect(attributes).not.toHaveProperty('frequency_penalty');
      expect(attributes).not.toHaveProperty('presence_penalty');
      expect(attributes).not.toHaveProperty('stop_sequences');
      expect(attributes).not.toHaveProperty('system_prompt');
      expect(attributes).not.toHaveProperty('tools');
      expect(attributes).not.toHaveProperty('tools_count');
      expect(attributes).not.toHaveProperty('response.model_output');
    }
    expect(records.flatMap((record) => record.events ?? [])).not.toContainEqual(
      expect.objectContaining({ name: 'tool_schema' }),
    );

    expect(server.requests).toHaveLength(2);
    for (const { body } of server.requests) {
      expect(body).toMatchObject({
        n: 2,
        max_tokens: 128,
        temperature: 0,
        top_p: 0.8,
        frequency_penalty: -0.1,
        presence_penalty: 0.2,
        stop: ['END', 'DONE'],
      });
    }

    const toolSpan = records.find(
      (record) =>
        record.name === 'qwen-code.tool' &&
        record.attributes?.['gen_ai.tool.name'] === 'run_shell_command',
    );
    expect(toolSpan?.attributes).toMatchObject({
      'gen_ai.user.id': 'integration-user-079458',
      'gen_ai.operation.name': 'execute_tool',
      'gen_ai.agent.name': 'qwen-code',
      'gen_ai.tool.name': 'run_shell_command',
      'gen_ai.tool.type': 'function',
      'gen_ai.tool.call.id': 'provider-call-123',
      'tool.call_id': 'provider-call-123',
    });
    expect(toolSpan?.attributes?.['gen_ai.tool.description']).toEqual(
      expect.any(String),
    );
    expect(
      JSON.parse(
        toolSpan?.attributes?.['gen_ai.tool.call.arguments'] as string,
      ),
    ).toEqual({ command: 'pwd' });
    expect(
      JSON.parse(toolSpan?.attributes?.['gen_ai.tool.call.result'] as string),
    ).toMatchObject({ output: expect.any(String) });
    expect(toolSpan?.attributes).not.toHaveProperty('tool.name');
    expect(toolSpan?.attributes).not.toHaveProperty('tool_input');
    expect(toolSpan?.attributes).not.toHaveProperty('tool_result');

    const interactionContext = interactionSpan._spanContext!;
    expect(interactionContext.traceId).toEqual(expect.any(String));
    expect(interactionContext.spanId).toEqual(expect.any(String));
    for (const child of [...llmSpans, toolSpan!]) {
      expect(child._spanContext?.traceId).toBe(interactionContext.traceId);
      expect(child.parentSpanContext).toMatchObject({
        traceId: interactionContext.traceId,
        spanId: interactionContext.spanId,
      });
    }
    for (const span of [interactionSpan, ...llmSpans, toolSpan!]) {
      expect(span.status?.code).toBe(0);
    }

    const canonicalSpanNames = new Set([
      'qwen-code.interaction',
      'qwen-code.llm_request',
      'qwen-code.tool',
    ]);
    for (const record of records) {
      const attributes = record.attributes ?? {};
      const resourceAttributes = new Map(record.resource?._rawAttributes ?? []);
      expect(resourceAttributes.has('gen_ai.user.id')).toBe(false);
      expect(attributes).not.toHaveProperty('enduser.id');
      expect(attributes).not.toHaveProperty('user.id');
      if (!record.name || !canonicalSpanNames.has(record.name)) {
        expect(attributes).not.toHaveProperty('gen_ai.user.id');
      }
    }

    expect(server.requests).toHaveLength(2);
    for (const request of server.requests) {
      expect(request.headers['traceparent']).toEqual(expect.any(String));
      expect(String(request.headers['baggage'] ?? '')).not.toContain(
        'integration-user-079458',
      );
    }
  });

  // 【補足】QWEN_TELEMETRY_USER_ID を未設定にしたとき、interaction / llm_request スパンに gen_ai.user.id が付かないことを検証する。
  // （ARMS は Alibaba Cloud のアプリケーション監視サービス。このユーザー ID はその連携向けの属性）
  it('omits the ARMS user ID when it is not configured', async () => {
    server = await startFakeOpenAIServer(() => ({
      model: 'provider-model',
      content: 'Done.',
      usage: {
        prompt_tokens: 10,
        completion_tokens: 2,
        total_tokens: 12,
      },
    }));

    rig = new TestRig();
    await rig.setup('gen-ai-telemetry-no-user', {
      settings: {
        security: { auth: { selectedType: 'openai' } },
        model: { name: 'request-model' },
        ui: { enableFollowupSuggestions: false },
      },
    });

    const restoreEnvironment = setEnvironment({
      HOME: rig.testDir!,
      QWEN_HOME: join(rig.testDir!, '.qwen'),
      OPENAI_API_KEY: 'fake-key',
      OPENAI_BASE_URL: server.baseUrl,
      OPENAI_MODEL: 'request-model',
      QWEN_MODEL: 'request-model',
      QWEN_TELEMETRY_USER_ID: undefined,
      NO_PROXY: '127.0.0.1,localhost',
      no_proxy: '127.0.0.1,localhost',
      HTTP_PROXY: undefined,
      HTTPS_PROXY: undefined,
      ALL_PROXY: undefined,
      http_proxy: undefined,
      https_proxy: undefined,
      all_proxy: undefined,
      DASHSCOPE_PROXY_BASE_URL: undefined,
    });

    try {
      await rig.run('Reply with done.', '--output-format', 'json');
    } finally {
      restoreEnvironment();
    }

    const records = parseTelemetry(rig.readFile('telemetry.log'));
    const interactionSpan = records.find(
      (record) => record.name === 'qwen-code.interaction',
    );
    const llmSpan = records.find(
      (record) => record.name === 'qwen-code.llm_request',
    );
    expect(interactionSpan?.attributes ?? {}).not.toHaveProperty(
      'gen_ai.user.id',
    );
    expect(llmSpan?.attributes ?? {}).not.toHaveProperty('gen_ai.user.id');
  });

  // 【補足】n=1（既定値）のときは gen_ai.request.choice.count を出さないこと、および
  // 機微情報の出力を無効（false）にしたとき、メッセージ本文・システム指示・ツール定義・ツール引数/結果が
  // スパンに含まれないことを検証する（ツールの説明文は機微情報ではないので残る）。
  it('omits the default choice count and sensitive tool payloads', async () => {
    server = await startFakeOpenAIServer(({ requestIndex }) =>
      requestIndex === 0
        ? {
            model: 'provider-model-tool',
            toolCalls: [
              fakeToolCall(
                'run_shell_command',
                { command: 'pwd' },
                'provider-call-sensitive-off',
              ),
            ],
            usage: {
              prompt_tokens: 10,
              completion_tokens: 2,
              total_tokens: 12,
            },
          }
        : {
            model: 'provider-model-final',
            content: 'Done.',
            usage: {
              prompt_tokens: 15,
              completion_tokens: 2,
              total_tokens: 17,
            },
          },
    );

    rig = new TestRig();
    await rig.setup('gen-ai-default-choice-count', {
      settings: {
        security: { auth: { selectedType: 'openai' } },
        model: {
          name: 'request-model',
          generationConfig: {
            samplingParams: { n: 1 },
          },
        },
        ui: { enableFollowupSuggestions: false },
        // The background memory extractor fires after tool-completing
        //
        // 日本語
        // バックグラウンドの記憶抽出はツール完了ターンの後に動作し、3 本目の llm_request スパンとリクエストを追加してしまうため無効化する。
        // turns and would add a third llm_request span and request.
        memory: { enableManagedAutoMemory: false },
      },
    });

    const restoreEnvironment = setEnvironment({
      HOME: rig.testDir!,
      QWEN_HOME: join(rig.testDir!, '.qwen'),
      OPENAI_API_KEY: 'fake-key',
      OPENAI_BASE_URL: server.baseUrl,
      OPENAI_MODEL: 'request-model',
      QWEN_MODEL: 'request-model',
      NO_PROXY: '127.0.0.1,localhost',
      no_proxy: '127.0.0.1,localhost',
      HTTP_PROXY: undefined,
      HTTPS_PROXY: undefined,
      ALL_PROXY: undefined,
      http_proxy: undefined,
      https_proxy: undefined,
      all_proxy: undefined,
      DASHSCOPE_PROXY_BASE_URL: undefined,
      QWEN_TELEMETRY_INCLUDE_SENSITIVE_SPAN_ATTRIBUTES: 'false',
    });

    try {
      await rig.run(
        'Run the requested tool and reply with done.',
        '--output-format',
        'json',
      );
    } finally {
      restoreEnvironment();
    }

    expect(server.requests.length).toBeGreaterThan(0);
    for (const { body } of server.requests) {
      expect(body).toMatchObject({ n: 1 });
    }

    const records = parseTelemetry(rig.readFile('telemetry.log'));
    const interactionSpan = records.find(
      (record) => record.name === 'qwen-code.interaction',
    );
    expect(interactionSpan?.attributes).not.toHaveProperty(
      'gen_ai.input.messages',
    );
    expect(interactionSpan?.attributes).not.toHaveProperty(
      'gen_ai.output.messages',
    );
    const llmSpans = records.filter(
      (record) => record.name === 'qwen-code.llm_request',
    );
    expect(llmSpans).toHaveLength(server.requests.length);
    for (const llmSpan of llmSpans) {
      expect(llmSpan.attributes).not.toHaveProperty(
        'gen_ai.request.choice.count',
      );
      expect(llmSpan.attributes).not.toHaveProperty('gen_ai.input.messages');
      expect(llmSpan.attributes).not.toHaveProperty('gen_ai.output.messages');
      expect(llmSpan.attributes).not.toHaveProperty(
        'gen_ai.system_instructions',
      );
      expect(llmSpan.attributes).not.toHaveProperty('gen_ai.tool.definitions');
    }
    const toolSpan = records.find(
      (record) =>
        record.name === 'qwen-code.tool' &&
        record.attributes?.['gen_ai.tool.name'] === 'run_shell_command',
    );
    expect(toolSpan?.attributes?.['gen_ai.tool.description']).toEqual(
      expect.any(String),
    );
    expect(toolSpan?.attributes).not.toHaveProperty(
      'gen_ai.tool.call.arguments',
    );
    expect(toolSpan?.attributes).not.toHaveProperty('gen_ai.tool.call.result');
  });
});
