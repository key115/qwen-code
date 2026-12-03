/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: QoderProvider（Qoder ゲートウェイ経由で LLM を呼ぶモデルプロバイダー、qoderProvider.ts）の結合テスト。
// モックするのは「物理的なネットワーク送信」（Transport）だけで、プロバイダー・エンコーダー/デコーダー（codec）・
// Qoder API クライアント・パイプラインのバルブ（valve: 認証ヘッダー付与や帰属情報付与を行う中間処理）はすべて本物を使う。
// 主な検証対象は「帰属情報（attribution）」: どのセッション・どのターン（request set）・どの業務（business）・
// どのサブタスクのリクエストかを、HTTP ヘッダー（X-Session-Id, X-Request-Set-Id, X-Request-Id）と
// リクエストボディの metadata（business_id, business_type, sub_task, task_id, source_session_id, context_length）として
// 正しくゲートウェイへ送ること。課金・利用統計・障害調査がこの情報に依存するため、
// ツール呼び出しの継続・401 時のトークン再取得・切断時の再送・並行実行・呼び出し側による後からの書き換えでも崩れないことを確認する。
// 加えて、エラー分類（クォータ不足・混雑・権限エラー）と、キャンセル時に一切送信しないことも確認する。
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { SettingsService } from '@qwen-code/resource';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CustomRequest } from '../../client/request/customRequest.js';
import type { CustomResponse } from '../../client/response/customResponse.js';
import type { Transport } from '../../client/transport/transport.js';
import { initializeI18nService, resetI18nService } from '../../i18n/index.js';
import { QoderCredentialStore } from '../../qoder/api/credential-store.js';
import { createQoderClient } from '../../qoder/api/client/qoderClientFactory.js';
import type { QoderTokenProvider } from '../../qoder/api/client/pipeline/valve/authValve.js';
import { formatApiErrorDisplayMessage } from '../../utils/errorParsing.js';
import { resolveErrorPresentation } from '../../utils/errorPresentation.js';
import type { ModelStreamResponse } from '../modelStreamResponse.js';
import { ModelProviderManager } from '../impl/modelProviderManager.js';
import { ModelTransportManager } from '../transport/modelTransportManager.js';
import { ResponsesTransport } from '../transport/impl/responsesTransport.js';
import { QoderProvider } from './qoderProvider.js';
import type { QoderModelStreamRequest } from './qoderModelStreamRequest.js';

// 【補足】Transport が受け取った 1 回分の物理送信の記録。logicalRequestId は論理的なリクエスト ID（再送しても同じ）で、
// ヘッダーの X-Request-Id（物理送信ごとに変わる）と区別するために保持する。
interface SentRequest {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
  logicalRequestId?: string;
}
// 【補足】キューに積む「疑似レスポンスを返す関数」。送信のたびに先頭から 1 つ取り出して使う。
type Reply = () => Response | Promise<Response>;

/** Only the physical network is replaced; provider, codecs, API and valves are real. （物理ネットワークだけを差し替え、プロバイダー・codec・API・valve は本物を使う） */
// 【補足】仕組み:
// 1. モデル一覧 API（/model/list）への要求には、'auto' モデル 1 件だけの固定カタログを返す（provider.start() 時の読み込み用）。
// 2. それ以外（推論リクエスト）は URL・ヘッダー・JSON ボディを sends に記録し、replies キューの先頭の応答を返す。
// 3. キューが空なら例外にして、想定外の追加送信（意図しないリトライなど）をテストで検出できるようにする。
class RecordingTransport implements Transport {
  readonly sends: SentRequest[] = [];
  readonly replies: Reply[] = [];

  async invoke(
    request: CustomRequest,
    response: CustomResponse,
  ): Promise<void> {
    if (request.url.includes('/model/list')) {
      response.raw = new Response(
        JSON.stringify({
          qcode: [
            {
              key: 'auto',
              display_name: 'Auto',
              enable: true,
              is_default: true,
              context_config: {
                '200k': { token_count: 200000, is_default: true },
              },
            },
          ],
        }),
      );
      return;
    }
    this.sends.push({
      url: request.url,
      headers: { ...request.headers },
      body: JSON.parse(String(request.body)) as Record<string, unknown>,
      logicalRequestId: request.requestId,
    });
    const reply = this.replies.shift();
    if (!reply) throw new Error('No synthetic response queued');
    response.raw = await reply();
  }
}
// 【補足】イベント配列を SSE（Server-Sent Events: `data: <JSON>\n\n` 形式のストリーミング応答）の Response に変換するヘルパー。
function sse(events: unknown[]): Response {
  return new Response(
    events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''),
    {
      headers: { 'Content-Type': 'text/event-stream' },
    },
  );
}
// 【補足】OpenAI Responses API 形式の「正常完了したストリーム」を作るヘルパー。
// tool=true なら read_file のツール呼び出し（function_call）で終わる応答、false なら 'answer' というテキストで終わる応答になる。
// イベント順は response.created → output_item.added → output_item.done → response.completed で、実際の API の流れを模している。
function complete(tool = false): Response {
  const item = tool
    ? {
        id: 'fc-item',
        type: 'function_call',
        call_id: 'call-1',
        name: 'read_file',
        arguments: '{}',
      }
    : {
        id: 'msg-1',
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: 'answer', annotations: [] }],
      };
  const response = {
    id: 'resp-1',
    model: 'auto',
    status: 'completed',
    output: [item],
    usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
  };
  return sse([
    {
      type: 'response.created',
      response: { ...response, status: 'in_progress', output: [], usage: null },
    },
    { type: 'response.output_item.added', output_index: 0, item },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response },
  ]);
}
// 【補足】各テストで作った一時ディレクトリやプロバイダーの後始末関数を貯め、afterEach で作成と逆順に実行する。
// splice(0) は配列を空にしつつ中身を取り出すイディオム。偽タイマー（fake timers）やモックも毎回元に戻す。
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});
// 【補足】テスト環境を組み立てるヘルパー。手順:
// 1. 一時ディレクトリに資格情報ファイルを作り、有効期限内の合成トークンを QoderCredentialStore に保存する。
// 2. RecordingTransport を差し込んだ本物の Qoder クライアントを作る（generateId で物理送信 ID を wire-1, wire-2... に固定）。
// 3. QoderProvider を起動してカタログを読み込み、'auto' モデルを main 用途で選択（select）しておく。
// 4. 帰属情報を指定してリクエストを作る request() 関数を返す（引数を省略すると session-1 / turn-1 / business=turn-1 / type=agent）。
// tokens 引数でトークン取得処理を差し替えられ、401 リフレッシュのテストで使う。
async function setup(
  tokens: QoderTokenProvider = {
    getAccessToken: async () => 'synthetic-token',
  },
) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qoder-attribution-'));
  cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
  const store = new QoderCredentialStore({
    filePath: path.join(dir, 'credentials.json'),
  });
  await store.upsert({
    region: 'global',
    userId: 'synthetic-user',
    userName: 'Synthetic',
    accessToken: 'synthetic-token',
    refreshToken: 'synthetic-refresh',
    expiresAt: Date.now() + 3600000,
  });
  const wire = new RecordingTransport();
  let physicalId = 0;
  const gatewayBaseUrl = 'https://synthetic.invalid';
  const client = createQoderClient({
    region: 'global',
    gatewayBaseUrl,
    credentialStore: store,
    tokenProvider: tokens,
    transport: wire,
    generateId: () => `wire-${++physicalId}`,
  });
  const provider = new QoderProvider({
    client,
    gatewayBaseUrl,
    settingsService: new SettingsService(),
  });
  cleanups.push(() => provider.stop());
  await provider.start();
  const model = await provider.getModel('auto');
  if (!model) throw new Error('Synthetic catalog did not load');
  const resolution = await provider.select({
    purpose: 'main',
    mainModel: model,
  });
  function request(
    sessionId = 'session-1',
    requestSetId = 'turn-1',
    businessId = requestSetId,
    type = 'agent',
  ): QoderModelStreamRequest {
    return {
      resolution,
      prompt: {
        messages: [
          { role: 'system', content: 'Synthetic instruction' },
          { role: 'user', content: 'Synthetic input' },
        ],
      },
      qoder: {
        identity: {
          sessionId,
          requestSetId,
          requestId: `logical-${requestSetId}`,
        },
        business: { id: businessId, type },
      },
    };
  }
  return { provider, wire, request, model };
}
// 【補足】ストリーミング応答の全イベントを for await で読み切り、最終メッセージ（completed の Promise の結果）と一緒に返す。
async function drain(response: ModelStreamResponse) {
  const events = [];
  for await (const event of response.events) events.push(event);
  return { events, message: await response.completed };
}

describe('QoderProvider attribution through the real Responses API chain', () => {
  // 【補足】基本ケース: カタログの読み込み、ユーザー設定（contextWindow=100000）の反映、1 回の推論送信を確認する。
  // 送信先 URL（AgentId クエリ付き）、認証・クライアント種別・セッション/ターンのヘッダー、
  // ボディの metadata（business_id/type、context_length は選択したコンテキスト窓）を検証する。
  // また Qoder ゲートウェイには prompt_cache_key を送らない（cacheKey を渡しても除去される）ことも確認。
  it('preserves catalog/preferences and sends selected context and actual business', async () => {
    const h = await setup();
    expect((await h.provider.listModels()).map((model) => model.key)).toEqual([
      'auto',
    ]);
    h.provider.setModelConfig(h.model, { context: { contextWindow: 100000 } });
    const resolution = await h.provider.select({
      purpose: 'main',
      mainModel: h.model,
    });
    h.wire.replies.push(() => complete());
    const { message, events } = await drain(
      await h.provider.inference({
        ...h.request('session-1', 'turn-1', 'business-1', 'code_review'),
        resolution,
        cacheKey: 'session-1',
      }),
    );
    expect(message.blocks).toEqual([{ type: 'text', text: 'answer' }]);
    expect(
      events.some((event) => event.type === 'content_block_complete'),
    ).toBe(true);
    expect(h.wire.sends).toHaveLength(1);
    expect(h.wire.sends[0]).toMatchObject({
      url: 'https://synthetic.invalid/api/v1/responses?AgentId=agent_common',
      logicalRequestId: 'logical-turn-1',
      headers: {
        Authorization: 'Bearer synthetic-token',
        'Cosy-ClientType': '13',
        'X-Session-Id': 'session-1',
        'X-Request-Set-Id': 'turn-1',
      },
      body: {
        model: 'auto',
        instructions: 'Synthetic instruction',
        stream: true,
        store: false,
        metadata: {
          session_type: 'qcode',
          business_id: 'business-1',
          business_type: 'code_review',
          context_length: '100000',
        },
      },
    });
    expect(h.wire.sends[0].body).not.toHaveProperty('prompt_cache_key');
  });

  // 【補足】ModelProviderManager（複数プロバイダーを束ねる管理クラス）経由でも同じ送信になること、
  // およびカスタムプロバイダーの再読み込み（replaceCustomProviders）で製品組み込みの Qoder プロバイダーが消えないことを確認。
  it('routes through the session manager and retains the product provider on custom refresh', async () => {
    const h = await setup();
    const manager = new ModelProviderManager({
      userProviders: [h.provider],
      modelTransportManager: new ModelTransportManager([
        new ResponsesTransport(),
      ]),
      settingsService: new SettingsService(),
    });
    cleanups.push(() => manager.stop());
    await manager.start();
    manager.setMainModel(h.model);
    await manager.replaceCustomProviders(undefined, undefined);
    const resolution = await manager.select({ purpose: 'main' });
    h.wire.replies.push(() => complete());
    const message = await (
      await manager.inference({ ...h.request(), resolution })
    ).completed;
    expect(message.blocks).toEqual([{ type: 'text', text: 'answer' }]);
    expect(h.wire.sends[0].body['metadata']).toMatchObject({
      business_id: 'turn-1',
    });
  });

  // 【補足】1 ターン内のツール呼び出し継続（tool_use → ツール結果を付けて再送信）では同じ turn/business を保ち、
  // 新しいターン（turn-2）では値が変わることを確認。X-Request-Id は物理送信ごとに一意（3 回で 3 種類）。
  // 2 回目の送信ボディにツール結果が function_call_output として含まれることも確認する。
  it('keeps turn/business through tool continuation and changes them for a new turn', async () => {
    const h = await setup();
    h.wire.replies.push(
      () => complete(true),
      () => complete(),
      () => complete(),
    );
    expect(
      (await (await h.provider.inference(h.request())).completed).stopReason,
    ).toBe('tool_use');
    const input = h.request();
    await (
      await h.provider.inference({
        ...input,
        prompt: {
          messages: [
            ...input.prompt.messages,
            {
              role: 'assistant' as const,
              content: '',
              toolCalls: [{ id: 'call-1', name: 'read_file', arguments: '{}' }],
            },
            {
              role: 'tool' as const,
              toolCallId: 'call-1',
              content: 'synthetic file',
            },
          ],
        },
      })
    ).completed;
    await (
      await h.provider.inference(h.request('session-1', 'turn-2'))
    ).completed;
    expect(h.wire.sends.map((send) => send.headers['X-Session-Id'])).toEqual([
      'session-1',
      'session-1',
      'session-1',
    ]);
    expect(
      h.wire.sends.map((send) => send.headers['X-Request-Set-Id']),
    ).toEqual(['turn-1', 'turn-1', 'turn-2']);
    expect(h.wire.sends.map((send) => send.body['metadata'])).toEqual([
      expect.objectContaining({ business_id: 'turn-1' }),
      expect.objectContaining({ business_id: 'turn-1' }),
      expect.objectContaining({ business_id: 'turn-2' }),
    ]);
    expect(
      new Set(h.wire.sends.map((send) => send.headers['X-Request-Id'])).size,
    ).toBe(3);
    expect(h.wire.sends[1].body['input']).toEqual(
      expect.arrayContaining([
        {
          type: 'function_call_output',
          call_id: 'call-1',
          output: 'synthetic file',
        },
      ]),
    );
  });

  // 【補足】並行して 2 つの推論を走らせても帰属情報が混ざらないこと、そして inference() 呼び出し直後に
  // 呼び出し側が入力オブジェクトを書き換えても送信内容に影響しない（呼び出し時点のスナップショットが使われる）ことを確認。
  // Object.assign で後から値を書き換えるのは「共有オブジェクトを参照のまま使っていないか」を炙り出すため。
  // `a.qoder!` の `!` は非 null アサーション（「ここでは undefined ではない」とコンパイラに伝える TypeScript 構文）。
  it('isolates concurrent snapshots from each other and later caller mutations', async () => {
    const h = await setup();
    h.wire.replies.push(
      async () => {
        await Promise.resolve();
        return complete();
      },
      () => complete(),
    );
    const a = h.request('session-a', 'turn-a', 'business-a');
    const b = h.request('session-b', 'turn-b', 'business-b', 'code_review');
    Object.assign(a.qoder!.business!, { sub_task: 'agent_sub_search' });
    Object.assign(b.qoder!.business!, { sub_task: 'title_generation' });
    Object.assign(a.qoder!.identity, { sourceSessionId: 'parent-a' });
    Object.assign(b.qoder!.identity, { sourceSessionId: 'parent-b' });
    Object.assign(a.qoder!, { taskRouting: { taskId: 'agent_summary' } });
    Object.assign(b.qoder!, { taskRouting: { taskId: 'sec_scan' } });
    const pendingA = h.provider.inference(a);
    const pendingB = h.provider.inference(b);
    Object.assign(a.qoder!.identity, {
      sessionId: 'mutated',
      sourceSessionId: 'mutated',
    });
    Object.assign(a.qoder!.taskRouting!, { taskId: 'mutated' });
    Object.assign(a.qoder!.business!, { id: 'mutated', sub_task: 'mutated' });
    await Promise.all([
      pendingA.then((response) => response.completed),
      pendingB.then((response) => response.completed),
    ]);
    expect(
      h.wire.sends.find((send) => send.headers['X-Session-Id'] === 'session-a')
        ?.body['metadata'],
    ).toMatchObject({
      business_id: 'business-a',
      business_type: 'agent',
      sub_task: 'agent_sub_search',
      task_id: 'agent_summary',
      source_session_id: 'parent-a',
    });
    expect(
      h.wire.sends.find((send) => send.headers['X-Session-Id'] === 'session-b')
        ?.body['metadata'],
    ).toMatchObject({
      business_id: 'business-b',
      business_type: 'code_review',
      sub_task: 'title_generation',
      task_id: 'sec_scan',
      source_session_id: 'parent-b',
    });
  });

  // 【補足】親ターン・子エージェント（別セッション）・タイトル生成の 3 種類の実行で、
  // それぞれ別のターン ID / セッション ID を使いつつ、親の business（id/type/model_key）を引き継いで metadata に載せることを確認。
  // business の name のような metadata に載らない項目は送られないことも、toEqual（完全一致）で確認している。
  it('keeps parent business for distinct child/title execution IDs and sends attribution metadata', async () => {
    const h = await setup();
    const executions = [
      {
        turn: 'parent-turn',
        session: 'session-1',
        subTask: undefined,
        taskId: undefined,
        sourceSessionId: undefined,
      },
      {
        turn: 'child-turn',
        session: 'child-session',
        subTask: 'agent_sub_search',
        taskId: undefined,
        sourceSessionId: 'session-1',
      },
      {
        turn: 'title-execution',
        session: 'session-1',
        subTask: 'title_generation',
        taskId: 'agent_summary',
        sourceSessionId: undefined,
      },
    ];
    for (const {
      turn,
      session,
      subTask,
      taskId,
      sourceSessionId,
    } of executions) {
      h.wire.replies.push(() => complete());
      const input = h.request(session, turn, 'parent-business', 'code_review');
      Object.assign(input.qoder!.business!, {
        ...(subTask !== undefined ? { sub_task: subTask } : {}),
        model_key: 'original-model',
        name: 'synthetic business',
      });
      Object.assign(input.qoder!.identity, { sourceSessionId });
      Object.assign(input.qoder!, { taskRouting: { taskId } });
      await (
        await h.provider.inference(input)
      ).completed;
    }
    expect(
      h.wire.sends.map((send) => send.headers['X-Request-Set-Id']),
    ).toEqual(['parent-turn', 'child-turn', 'title-execution']);
    expect(h.wire.sends.map((send) => send.headers['X-Session-Id'])).toEqual([
      'session-1',
      'child-session',
      'session-1',
    ]);
    for (const [index, send] of h.wire.sends.entries())
      expect(send.body['metadata']).toEqual({
        session_type: 'qcode',
        business_id: 'parent-business',
        business_type: 'code_review',
        model_key: 'original-model',
        ...(executions[index].subTask !== undefined
          ? { sub_task: executions[index].subTask }
          : {}),
        ...(executions[index].taskId !== undefined
          ? { task_id: executions[index].taskId }
          : {}),
        ...(executions[index].sourceSessionId !== undefined
          ? { source_session_id: executions[index].sourceSessionId }
          : {}),
        context_length: '200000',
      });
  });

  // 【補足】アクセストークン期限切れ（HTTP 401）時: 1 回目は古いトークン（stale）で送って 401 を受け、
  // forceRefresh: true でトークンを再取得（fresh）して再送する。再送でも帰属情報は同一、X-Request-Id だけ新しくなることを確認。
  // mockResolvedValueOnce の 1 個目（catalog-token）は起動時のカタログ取得で消費される。
  it('keeps attribution through 401 refresh with a new ID for each physical send', async () => {
    const getAccessToken = vi
      .fn()
      .mockResolvedValueOnce('catalog-token')
      .mockResolvedValueOnce('stale')
      .mockResolvedValueOnce('fresh');
    const h = await setup({ getAccessToken });
    h.wire.replies.push(
      () => new Response('expired', { status: 401 }),
      () => complete(),
    );
    const input = h.request();
    Object.assign(input.qoder!.business!, { sub_task: 'agent_sub_search' });
    Object.assign(input.qoder!.identity, { sourceSessionId: 'parent-session' });
    Object.assign(input.qoder!, { taskRouting: { taskId: 'agent_summary' } });
    await (
      await h.provider.inference(input)
    ).completed;
    expect(h.wire.sends.map((send) => send.headers['Authorization'])).toEqual([
      'Bearer stale',
      'Bearer fresh',
    ]);
    expect(getAccessToken).toHaveBeenLastCalledWith({ forceRefresh: true });
    expect(h.wire.sends).toHaveLength(2);
    expect(h.wire.sends[0].headers['X-Request-Id']).not.toBe(
      h.wire.sends[1].headers['X-Request-Id'],
    );
    for (const send of h.wire.sends) {
      expect(send.headers['X-Session-Id']).toBe('session-1');
      expect(send.headers['X-Request-Set-Id']).toBe('turn-1');
      expect(send.body['metadata']).toMatchObject({
        business_id: 'turn-1',
        sub_task: 'agent_sub_search',
        task_id: 'agent_summary',
        source_session_id: 'parent-session',
      });
    }
  });

  // 【補足】task_id / source_session_id の決定ルールを表形式で確認する（$label はケース名に置換される）:
  // - 明示 taskId があれば policyTaskId より優先。
  // - 明示 taskId が無ければ policyTaskId にフォールバック。
  // - omitTaskId: true なら task_id を送らない。
  // - ルーティング情報が空なら既定値をでっち上げない。
  // いずれの場合も値は metadata にだけ入り、ヘッダーやボディ直下には出ないことを確認。
  it.each([
    {
      label: 'explicit task over policy task',
      routing: { taskId: 'agent_summary', policyTaskId: 'policy-task' },
      expectedTaskId: 'agent_summary',
      sourceSessionId: 'parent-session',
    },
    {
      label: 'policy task fallback without a source session',
      routing: { policyTaskId: 'policy-task' },
      expectedTaskId: 'policy-task',
      sourceSessionId: undefined,
    },
    {
      label: 'explicit task omission with a source session',
      routing: {
        taskId: 'agent_summary',
        policyTaskId: 'policy-task',
        omitTaskId: true,
      },
      expectedTaskId: undefined,
      sourceSessionId: 'parent-session',
    },
    {
      label: 'empty routing without invented defaults',
      routing: {},
      expectedTaskId: undefined,
      sourceSessionId: undefined,
    },
    {
      label: 'source session without task routing',
      routing: undefined,
      expectedTaskId: undefined,
      sourceSessionId: 'parent-session',
    },
  ])(
    'maps $label through metadata',
    async ({ routing, expectedTaskId, sourceSessionId }) => {
      const h = await setup();
      h.wire.replies.push(() => complete());
      const input = h.request();
      Object.assign(input.qoder!, { taskRouting: routing });
      Object.assign(input.qoder!.identity, { sourceSessionId });
      await (
        await h.provider.inference(input)
      ).completed;
      const send = h.wire.sends[0];
      expect(send.body['metadata']).toEqual({
        session_type: 'qcode',
        business_id: 'turn-1',
        business_type: 'agent',
        context_length: '200000',
        ...(expectedTaskId !== undefined ? { task_id: expectedTaskId } : {}),
        ...(sourceSessionId !== undefined
          ? { source_session_id: sourceSessionId }
          : {}),
      });
      expect(send.headers['X-Session-Id']).toBe('session-1');
      expect(send.headers).not.toHaveProperty('X-Source-Session');
      expect(send.body).not.toHaveProperty('task_id');
      expect(send.body).not.toHaveProperty('source_session_id');
    },
  );

  // 【補足】sub_task は空文字や大文字混じりでも正規化（小文字化・除外など）せず、そのまま送ることを確認（%j は JSON 形式で埋め込み）。
  it.each(['', 'Agent_Sub_Search'])(
    'preserves the supplied string sub_task %j without normalization',
    async (subTask) => {
      const h = await setup();
      h.wire.replies.push(() => complete());
      const input = h.request();
      Object.assign(input.qoder!.business!, { sub_task: subTask });
      await (
        await h.provider.inference(input)
      ).completed;
      expect(h.wire.sends[0].body['metadata']).toMatchObject({
        business_id: 'turn-1',
        business_type: 'agent',
        sub_task: subTask,
      });
    },
  );

  // 【補足】ストリームが途中で切れた（response.created だけで終わった）場合、プロバイダーが自動で再送（replay）する。
  // その際、最初の呼び出し時点の帰属情報スナップショットを使い、途中で呼び出し側が書き換えた値（'mutated'）は使わないことを確認。
  // vi.useFakeTimers() と runAllTimersAsync() で再送前の待機（バックオフ）を即座に進めている。
  it('keeps the snapshot on Provider replay after a truncated stream', async () => {
    const h = await setup();
    vi.useFakeTimers();
    h.wire.replies.push(
      () =>
        sse([
          {
            type: 'response.created',
            response: { id: 'truncated', model: 'auto' },
          },
        ]),
      () => complete(),
    );
    const input = h.request();
    Object.assign(input.qoder!.business!, { sub_task: 'title_generation' });
    Object.assign(input.qoder!.identity, { sourceSessionId: 'parent-session' });
    Object.assign(input.qoder!, { taskRouting: { taskId: 'agent_summary' } });
    const response = await h.provider.inference(input);
    Object.assign(input.qoder!.business!, { sub_task: 'mutated' });
    Object.assign(input.qoder!.identity, { sourceSessionId: 'mutated' });
    Object.assign(input.qoder!.taskRouting!, { taskId: 'mutated' });
    await vi.runAllTimersAsync();
    expect((await response.completed).blocks).toEqual([
      { type: 'text', text: 'answer' },
    ]);
    expect(h.wire.sends).toHaveLength(2);
    expect(h.wire.sends[0].headers['X-Request-Id']).not.toBe(
      h.wire.sends[1].headers['X-Request-Id'],
    );
    expect(h.wire.sends[0].body['metadata']).toEqual(
      h.wire.sends[1].body['metadata'],
    );
    expect(h.wire.sends[1].body['metadata']).toMatchObject({
      sub_task: 'title_generation',
      task_id: 'agent_summary',
      source_session_id: 'parent-session',
    });
    expect(
      h.wire.sends.map((send) => send.headers['X-Request-Set-Id']),
    ).toEqual(['turn-1', 'turn-1']);
  });

  // 【補足】HTTP 402 + insufficient_quota、および HTTP 403 + 業務コード '122'（Credits 上限超過）を
  // quota_exhausted（クォータ不足）と分類し、再送しない（送信 1 回のみ）ことを確認。403 を権限エラーと誤分類しないための検証。
  it.each([
    [402, 'insufficient_quota'],
    [403, '122'],
  ])('classifies HTTP %i with code %s as quota without replaying', async (status, code) => {
    const h = await setup();
    h.wire.replies.push(
      () =>
        new Response(
          JSON.stringify({
            error: { code, message: 'quota exhausted' },
          }),
          { status },
        ),
    );
    await expect(
      (await h.provider.inference(h.request())).completed,
    ).rejects.toMatchObject({ kind: 'quota_exhausted', status, code });
    expect(h.wire.sends).toHaveLength(1);
  });

  // 【補足】混雑（キューイング）を示すコード 10605 の判定:
  // - エラー本文の code が直接 10605、または message 内の JSON に包まれた 10605 → rate_limited（混雑）として扱う。
  // - 平文のメッセージ中に「10605」という文字が出るだけの権限エラー → auth のまま。
  // さらに i18n を初期化し、利用者向け表示メッセージ（resolveErrorPresentation → formatApiErrorDisplayMessage）が期待どおりになることも確認。
  it.each([
    {
      name: 'direct 10605',
      error: { code: 10605, message: 'Queued' },
      code: '10605',
      kind: 'rate_limited',
      text: 'The model is busy and could not complete the request. Please try again later.',
    },
    {
      name: 'wrapped 10605',
      error: {
        code: '403',
        message: JSON.stringify({
          code: 10605,
          subCode: 'CALL_COUNT_LIMIT',
          retryAfterSeconds: 10,
        }),
      },
      code: '10605',
      kind: 'rate_limited',
      text: 'The model is busy and could not complete the request. Please try again later.',
    },
    {
      name: 'permission error mentioning 10605 in plain text',
      error: { code: '403', message: 'Permission denied. Reference 10605.' },
      code: '403',
      kind: 'auth',
      text: 'You do not have access to this model service. Please check your account permissions.',
    },
  ])('presents $name without replaying HTTP 403', async ({ error, code, kind, text }) => {
    const h = await setup();
    initializeI18nService();
    cleanups.push(async () => resetI18nService());
    h.wire.replies.push(() => Response.json({ error }, { status: 403 }));

    const response = await h.provider.inference(h.request());
    const failure = await response.completed.catch((caught: unknown) => caught);

    expect(failure).toMatchObject({ code, kind, status: 403 });
    const presentation = resolveErrorPresentation(failure, 'qoder');
    expect(
      formatApiErrorDisplayMessage(
        presentation.displayErrorCode,
        presentation.fallbackMessage,
      ),
    ).toBe(text);
    expect(h.wire.sends).toHaveLength(1);
  });

  // 【補足】ストリーム内のエラーイベント（type: 'error'）のコード malformed_response を、
  // カスタムプロバイダー側のコード体系に置き換えずにそのまま保持し、kind: 'protocol' と分類することを確認。
  // completed とイベントストリームの両方が同じエラーオブジェクトで reject されることも確認する。
  it('preserves Qoder protocol error codes outside the Custom Provider range', async () => {
    const h = await setup();
    h.wire.replies.push(() =>
      sse([
        {
          type: 'error',
          code: 'malformed_response',
          message: 'Invalid response',
        },
      ]),
    );
    const response = await h.provider.inference(h.request());
    const failure = await response.completed.catch((error: unknown) => error);
    await expect(drain(response)).rejects.toBe(failure);
    expect(failure).toMatchObject({
      kind: 'protocol',
      code: 'malformed_response',
    });
    expect(h.wire.sends).toHaveLength(1);
  });

  // 【補足】呼び出し側が渡した business の id が空など不正な場合、勝手に作り直さず、送信前（before_output）に invalid_request で拒否することを確認。
  it('rejects malformed supplied business before dispatch instead of regenerating it', async () => {
    const h = await setup();
    const input = h.request();
    Object.assign(input.qoder!.business!, { id: '' });
    await expect(h.provider.inference(input)).rejects.toMatchObject({
      kind: 'invalid_request',
      phase: 'before_output',
      message: expect.stringContaining('non-empty id and type'),
    });
    expect(h.wire.sends).toHaveLength(0);
  });

  // 【補足】qoder 帰属情報を持たない単発ユーティリティ要求では、business_id などの帰属 metadata を一切付けないことを確認。
  // `const { qoder: _qoder, ...input } = ...` は分割代入で qoder プロパティだけを除いた残りを input に入れる書き方。
  it('does not invent a shared business for standalone utility requests', async () => {
    const h = await setup();
    h.wire.replies.push(() => complete());
    const { qoder: _qoder, ...input } = h.request();
    await (
      await h.provider.inference(input)
    ).completed;
    expect(h.wire.sends[0].body['metadata']).not.toHaveProperty('business_id');
    expect(h.wire.sends[0].body['metadata']).not.toHaveProperty(
      'business_type',
    );
    expect(h.wire.sends[0].body['metadata']).not.toHaveProperty('sub_task');
    expect(h.wire.sends[0].body['metadata']).not.toHaveProperty('task_id');
    expect(h.wire.sends[0].body['metadata']).not.toHaveProperty(
      'source_session_id',
    );
  });

  // 【補足】すでに中断（abort）済みの AbortSignal を渡すと、ネットワーク送信を一度も行わずに AbortError で失敗することを確認。
  it('honors cancellation before any physical send', async () => {
    const h = await setup();
    const controller = new AbortController();
    controller.abort();
    await expect(
      h.provider.inference({
        ...h.request(),
        control: { signal: controller.signal },
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(h.wire.sends).toHaveLength(0);
  });
});
