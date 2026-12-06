/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Hosted ハーネスセッション（hosted-harness-session.ts）の
// 「モデル設定・モデル選択・承認モード選択・個人メモリー（personal memory）」に関する振る舞いを検証するテスト。
// 主な観点:
// - セッション作成時に固定した定義（modelConfigDigest / memoryStoreId）を、後の create / load で
//   省略すると定義の食い違い（hosted_agent_definition_conflict）として拒否されること
// - メモリーストアが紐付いたセッションだけが、ワークスペース（Runtime）なしで context_* ツールを使えること
// - プロンプトごとの modelSelection / approvalSelection がジャーナルに永続化され、同じ promptId の再送
//   （replay）で内容が変わっていれば 409 となること（常駐 resident でもコールド cold load 後でも）
// - クラッシュ後のリカバリー時に、確定済みのツール結果や受理済みモデル選択が復元されること
// 【補足】「resident-load」はメモリー上に常駐しているセッションへの再ロード、「cold-load」はサーバー
// （app()）を作り直してディスクのジャーナルから開き直すロードを指す。
import {
  PROMPT_ID,
  SESSION_ID,
  app,
  headers,
  settleTimeoutMs,
  state,
  store,
  useHostedTextSession,
} from './hosted-harness-session.test-helper.js';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import type { Part } from '@google/genai';
import supertest from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { LocalJsonlManagedSessionJournalStore } from '@qwen-code/qwen-code-core/managed-runtime/local-jsonl-managed-session-journal-store.js';
import {
  ManagedSessionStoreHttpError,
  ManagedSessionStoreTransportError,
} from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';
import { type LlmPreparedRequest } from '@qwen-code/qwen-code-core/core/llm-chat.js';
import { HostedWorkspaceBroker } from './hosted-workspace-broker.js';
import { HostedToolRecoveryRequiredError } from './hosted-workspace-tool-turn.js';

// 【補足】useHostedTextSession() は各テスト前後に一時ディレクトリ・モデルモック等を用意・片付けする共通セットアップ。
describe('Hosted Harness no-tool session', () => {
  useHostedTextSession();

  // 【補足】modelConfigDigest（プライベートなモデル設定の SHA-256）付きで作ったセッションに対し、
  // それを省略した create / load を送ると 409 hosted_agent_definition_conflict になることを、
  // 新規作成・常駐ロード・コールドロードの 3 経路で確認する。省略を「設定なし」と解釈して黙って
  // 受け入れると、別のモデル設定でセッションが動いてしまうため。
  it.each(['create', 'resident-load', 'cold-load'])(
    'refuses an omitted Session model configuration digest on %s',
    async (operation) => {
      let server = await app();
      const created = await headers(supertest(server).post('/session')).send({
        sessionId: SESSION_ID,
        sessionScope: 'thread',
        managedSessionStore: store(),
        modelConfigDigest: `sha256:${'a'.repeat(64)}`,
      });
      expect(created.status).toBe(200);
      if (operation === 'cold-load') {
        await headers(supertest(server).post(`/session/${SESSION_ID}/detach`))
          .set('X-Qwen-Client-Id', created.body.clientId as string)
          .expect(204);
        server = await app();
      }
      const result = await headers(
        supertest(server).post(
          operation === 'create' ? '/session' : `/session/${SESSION_ID}/load`,
        ),
      ).send({
        sessionId: SESSION_ID,
        sessionScope: 'thread',
        managedSessionStore: store(),
      });
      expect(result.status).toBe(409);
      expect(result.body.code).toBe('hosted_agent_definition_conflict');
      expect(state.model).not.toHaveBeenCalled();
    },
  );

  // 【補足】個人メモリーストア（memoryStoreId）についても同様に、省略は定義の食い違いとして拒否する。
  // また作成時点ではメモリー API（state.memory）を呼ばない（使うまで遅延させる）ことも確認する。
  it.each(['create', 'resident-load', 'cold-load'])(
    'refuses an omitted personal memory binding on %s',
    async (operation) => {
      let server = await app();
      const created = await headers(supertest(server).post('/session')).send({
        sessionId: SESSION_ID,
        sessionScope: 'thread',
        managedSessionStore: store(),
        memoryStoreId: 'memstore_personal',
      });
      expect(created.status).toBe(200);
      expect(state.memory).not.toHaveBeenCalled();
      if (operation === 'cold-load') {
        await headers(supertest(server).post(`/session/${SESSION_ID}/detach`))
          .set('X-Qwen-Client-Id', created.body.clientId as string)
          .expect(204);
        server = await app();
      }
      const result = await headers(
        supertest(server).post(
          operation === 'create' ? '/session' : `/session/${SESSION_ID}/load`,
        ),
      ).send({
        sessionId: SESSION_ID,
        sessionScope: 'thread',
        managedSessionStore: store(),
      });
      expect(result.status).toBe(409);
      expect(result.body.code).toBe('hosted_agent_definition_conflict');
      expect(state.memory).not.toHaveBeenCalled();
    },
  );

  // 【補足】メモリーストアが紐付いている（bound=true）場合だけ、ワークスペース無しでも:
  // - モデル入力に memory が渡り、ツール宣言が context_search / remember / get / forget の 4 つになる
  // - recall（関連メモリーの事前想起）と context_search ツールの実行ができる
  // 紐付いていない場合は memory も toolTurn も undefined。どちらの場合もワークスペースの warm（起動準備）は呼ばれない。
  // 最後にジャーナルを直接読み、turn.settled の outcome が completed であること、
  // メモリー API の呼び出し順が binding → recall → search であることを検証する。
  it.each([false, true])(
    'enables personal memory without a Workspace only when bound: %s',
    async (bound) => {
      const server = await app();
      state.memory.mockImplementation(async (query: { operation: string }) =>
        query.operation === 'binding'
          ? { enabled: true, memoryStoreId: 'memstore_personal' }
          : { status: 'ok', items: [{ memoryId: 'entry', content: 'saved' }] },
      );
      const warm = vi.spyOn(HostedWorkspaceBroker.prototype, 'warm');
      // 【補足】mockImplementationOnce で 1 回目のモデル呼び出しだけ独自処理にし、その中で入力内容を検証している。
      state.model.mockImplementationOnce(async (input) => {
        expect(input.userPrompt).toBe(true);
        if (bound) {
          expect(input.memory).toBeDefined();
          const tools = await input.toolTurn!.declarations(input.signal);
          expect(tools.map((tool) => tool.name)).toEqual([
            'context_search',
            'context_remember',
            'context_get',
            'context_forget',
          ]);
          await input.memory!.recall(PROMPT_ID, 'preferences', input.signal);
          const call = {
            name: 'context_search',
            callId: 'call-memory',
            args: { query: 'preferences' },
            isClientInitiated: false,
            prompt_id: PROMPT_ID,
          };
          await input.toolTurn!.execute(
            [call],
            [
              {
                functionCall: {
                  id: call.callId,
                  name: call.name,
                  args: call.args,
                },
              },
            ],
            'test-model',
            input.signal,
          );
        } else {
          expect(input.memory).toBeUndefined();
          expect(input.toolTurn).toBeUndefined();
        }
        return { text: 'memory checked', model: 'test-model' };
      });
      const created = await headers(supertest(server).post('/session')).send({
        sessionId: SESSION_ID,
        sessionScope: 'thread',
        managedSessionStore: store(),
        ...(bound ? { memoryStoreId: 'memstore_personal' } : {}),
      });
      expect(created.status).toBe(200);
      expect(state.memory).not.toHaveBeenCalled();
      const prompt = [{ type: 'text', text: 'preferences' }];
      await headers(supertest(server).post(`/session/${SESSION_ID}/prompt`))
        .set('X-Qwen-Client-Id', created.body.clientId as string)
        .send({
          prompt,
          promptId: PROMPT_ID,
          payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
        })
        .expect(202);
      await vi.waitFor(
        async () => {
          const status = await headers(
            supertest(server).get(`/session/${SESSION_ID}/status`),
          ).set('X-Qwen-Client-Id', created.body.clientId as string);
          expect(status.body.hasActivePrompt).toBe(false);
        },
        { timeout: settleTimeoutMs() },
      );
      const journal = await LocalJsonlManagedSessionJournalStore.read({
        transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
        runtimeBaseDir: state.root,
        sessionKey: {
          tenantId: 'tenant',
          workspaceId: 'workspace',
          sessionId: SESSION_ID,
        },
      });
      expect(
        journal.events.find((event) => event.kind === 'turn.settled')?.payload[
          'outcome'
        ],
      ).toBe('completed');
      expect(state.memory.mock.calls.map(([query]) => query.operation)).toEqual(
        bound ? ['binding', 'recall', 'search'] : [],
      );
      expect(warm).not.toHaveBeenCalled();
    },
  );

  // 【補足】メモリー検索の結果がジャーナルに確定（commit）した直後にクラッシュした場合のリカバリーを確認する。
  // 1. モデルが context_search を実行し、結果がコミットされた後に HostedToolRecoveryRequiredError を投げる
  //    → セッションは recoveryBlocked になる。
  // 2. 常駐のまま、またはサーバーを作り直して（cold）driveRuntimeRecovery: true で load する。
  // 3. 2 回目のモデル呼び出しには resumeFromToolResults としてコミット済みの結果が渡り、
  //    メモリー検索（search）は再実行されない（合計 1 回）。ワークスペースも起動しない。
  // 外部副作用を伴うツールを再実行しないことが、リカバリーの重要な要件。
  it.each(['resident-load', 'cold-load'])(
    'resumes committed personal memory results without a Runtime on %s',
    async (operation) => {
      let server = await app();
      state.memory.mockImplementation(async (query: { operation: string }) =>
        query.operation === 'binding'
          ? { enabled: true, memoryStoreId: 'memstore_personal' }
          : { status: 'ok', items: [{ memoryId: 'entry', content: 'saved' }] },
      );
      const warm = vi.spyOn(HostedWorkspaceBroker.prototype, 'warm');
      let committed: Part[] = [];
      state.model.mockImplementationOnce(async (input) => {
        await input.toolTurn!.declarations(input.signal);
        const call = {
          name: 'context_search',
          callId: 'call-memory',
          args: { query: 'preferences' },
          isClientInitiated: false,
          prompt_id: PROMPT_ID,
        };
        // Durable journal parts omit in-memory provenance symbols.
        // 永続化されたジャーナル上のパーツには、メモリー内だけの出所（provenance）シンボルは含まれない。
        // 【補足】structuredClone でディープコピーすると Symbol キーのプロパティが落ちるので、
        // ジャーナルから復元される形と同じ比較対象を作れる。
        committed = structuredClone(
          await input.toolTurn!.execute(
            [call],
            [
              {
                functionCall: {
                  id: call.callId,
                  name: call.name,
                  args: call.args,
                },
              },
            ],
            'test-model',
            input.signal,
          ),
        );
        throw new HostedToolRecoveryRequiredError(
          'Crash after committed memory result',
        );
      });
      const created = await headers(supertest(server).post('/session')).send({
        sessionId: SESSION_ID,
        sessionScope: 'thread',
        managedSessionStore: store(),
        memoryStoreId: 'memstore_personal',
      });
      expect(created.status).toBe(200);
      const clientId = created.body.clientId as string;
      const prompt = [{ type: 'text', text: 'preferences' }];
      await headers(supertest(server).post(`/session/${SESSION_ID}/prompt`))
        .set('X-Qwen-Client-Id', clientId)
        .send({
          prompt,
          promptId: PROMPT_ID,
          payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
        })
        .expect(202);
      await vi.waitFor(
        async () => {
          const status = await headers(
            supertest(server).get(`/session/${SESSION_ID}/status`),
          ).set('X-Qwen-Client-Id', clientId);
          expect(status.body.recoveryBlocked).toBe(true);
          expect(status.body.hasActivePrompt).toBe(false);
        },
        { timeout: settleTimeoutMs() },
      );
      expect(committed).toEqual([
        expect.objectContaining({
          functionResponse: expect.objectContaining({ id: 'call-memory' }),
        }),
      ]);
      if (operation === 'cold-load') {
        await headers(supertest(server).post(`/session/${SESSION_ID}/detach`))
          .set('X-Qwen-Client-Id', clientId)
          .expect(204);
        server = await app();
      }
      state.model.mockResolvedValueOnce({
        text: 'recovered memory result',
        model: 'test-model',
      });
      const loaded = await headers(
        supertest(server).post(`/session/${SESSION_ID}/load`),
      ).send({
        sessionScope: 'thread',
        managedSessionStore: store(),
        memoryStoreId: 'memstore_personal',
        driveRuntimeRecovery: true,
      });
      expect(loaded.status).toBe(200);
      await vi.waitFor(
        async () => {
          expect(state.model).toHaveBeenCalledTimes(2);
          const status = await headers(
            supertest(server).get(`/session/${SESSION_ID}/status`),
          ).set('X-Qwen-Client-Id', loaded.body.clientId as string);
          expect(status.body.hasActivePrompt).toBe(false);
          expect(status.body.recoveryBlocked).toBe(false);
        },
        { timeout: settleTimeoutMs() },
      );
      expect(state.model.mock.calls[1][0].resumeFromToolResults).toEqual(
        committed,
      );
      expect(
        state.memory.mock.calls.filter(
          ([request]) => request.operation === 'search',
        ),
      ).toHaveLength(1);
      expect(warm).not.toHaveBeenCalled();
    },
  );

  // 【補足】プライベートなモデル設定（modelConfig）をストアから読む際の障害（HTTP 503 / 通信エラー）は、
  // 一般的なモデルエラーに丸めず「ストア障害」として扱い、turn.settled の stopReason が
  // managed_session_store_unavailable になることを確認する。原因を正しく分類しないと、
  // クライアント側でリトライすべきか設定を直すべきか判断できない。
  it.each([
    new ManagedSessionStoreHttpError(
      503,
      'store_unavailable',
      'store is unavailable',
    ),
    new ManagedSessionStoreTransportError('store connection failed'),
  ])(
    'preserves a private model configuration Store outage as a Store failure: %s',
    async (cause) => {
      const server = await app();
      const created = await headers(supertest(server).post('/session')).send({
        sessionId: SESSION_ID,
        sessionScope: 'thread',
        managedSessionStore: store(),
        modelConfigDigest: `sha256:${'a'.repeat(64)}`,
      });
      expect(created.status).toBe(200);
      state.modelConfig.mockRejectedValueOnce(cause);
      state.model.mockImplementationOnce(async (input) => {
        await input.modelConfig!();
        return { text: 'unreachable', model: 'test-model' };
      });
      const prompt = [{ type: 'text', text: 'read configuration' }];
      await headers(supertest(server).post(`/session/${SESSION_ID}/prompt`))
        .set('X-Qwen-Client-Id', created.body.clientId as string)
        .send({
          prompt,
          promptId: PROMPT_ID,
          payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
        })
        .expect(202);
      await vi.waitFor(
        async () => {
          const journal = await LocalJsonlManagedSessionJournalStore.read({
            transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
            runtimeBaseDir: state.root,
            sessionKey: {
              tenantId: 'tenant',
              workspaceId: 'workspace',
              sessionId: SESSION_ID,
            },
          });
          const settled = journal.events.find(
            (event) => event.kind === 'turn.settled',
          );
          expect(settled?.payload['stopReason']).toBe(
            'managed_session_store_unavailable',
          );
        },
        { timeout: settleTimeoutMs() },
      );
      expect(state.modelConfig).toHaveBeenCalledOnce();
    },
  );

  // 【補足】プロンプトの modelSelection（モデル ID とリビジョン）がジャーナルに永続化されることを確認する。
  // - 同じ promptId で別のモデル選択を送る（内容の異なる再送）と 409。
  // - 同じ内容の再送は 202（冪等）。
  // - サーバーを作り直したコールドロード後も同じ判定になる（ジャーナルから復元されている）。
  // - 新しい promptId なら別のモデル選択を使える。モデルに渡った選択は model-a → model-b の順。
  it('persists model selection and refuses changed resident and cold prompt replays', async () => {
    let server = await app();
    const created = await headers(supertest(server).post('/session')).send({
      sessionId: SESSION_ID,
      sessionScope: 'thread',
      managedSessionStore: store(),
    });
    let clientId = created.body.clientId as string;
    const prompt = [{ type: 'text', text: 'model selection' }];
    const request = {
      prompt,
      promptId: PROMPT_ID,
      payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
      modelSelection: { modelId: 'model-a', revision: 1 },
    };
    // 【補足】(body = request) はデフォルト引数。引数省略時は元のリクエストをそのまま再送する。
    const send = (body = request) =>
      headers(supertest(server).post(`/session/${SESSION_ID}/prompt`))
        .set('X-Qwen-Client-Id', clientId)
        .send(body);
    const idle = () =>
      vi.waitFor(
        async () => {
          const result = await headers(
            supertest(server).get(`/session/${SESSION_ID}/status`),
          ).set('X-Qwen-Client-Id', clientId);
          expect(result.body.hasActivePrompt).toBe(false);
        },
        // The turn's settle crosses fsync-backed journal commits before the
        // active flag clears; the default 1s waitFor window flaked on a loaded
        // CI runner (#14101, #13219).
        //
        // 日本語
        // ターンの決着処理は、アクティブフラグが下りる前に fsync を伴うジャーナルコミットを経由する。
        // 既定の 1 秒の waitFor 枠では、負荷の高い CI ランナーで不安定（flaky）になった（#14101, #13219）。
        { timeout: settleTimeoutMs() },
      );
    await send().expect(202);
    await idle();
    expect(state.model.mock.calls[0][0].modelSelection).toEqual(
      request.modelSelection,
    );
    await send({
      ...request,
      modelSelection: { modelId: 'model-b', revision: 2 },
    }).expect(409);
    await send().expect(202);
    await headers(supertest(server).post(`/session/${SESSION_ID}/detach`))
      .set('X-Qwen-Client-Id', clientId)
      .expect(204);
    server = await app();
    const loaded = await headers(
      supertest(server).post(`/session/${SESSION_ID}/load`),
    ).send({ managedSessionStore: store() });
    expect(loaded.status).toBe(200);
    clientId = loaded.body.clientId as string;
    await send({
      ...request,
      modelSelection: { modelId: 'model-b', revision: 2 },
    }).expect(409);
    await send().expect(202);
    await send({
      ...request,
      promptId: randomUUID(),
      modelSelection: { modelId: 'model-b', revision: 2 },
    }).expect(202);
    await idle();
    expect(
      state.model.mock.calls.map(([input]) => input.modelSelection),
    ).toEqual([request.modelSelection, { modelId: 'model-b', revision: 2 }]);
  });

  // 【補足】承認モード選択（approvalSelection）についても、モデル選択と同じく永続化と再送時の一致検査が
  // 行われることを、対応するツールプロファイル × カスタムエージェント定義の有無 × 選択の有無の全組み合わせで確認する。
  // flatMap で「プロファイル一覧 × [選択なし, yolo]」の直積を作っている。
  // テスト名の $approvalSelection 等は、it.each にオブジェクトを渡したときのプロパティ参照の書き方。
  it.each(
    [
      { toolProfile: 'hosted-workspace-files/1', custom: false },
      { toolProfile: 'hosted-workspace-files/1', custom: true },
      { toolProfile: 'hosted-workspace-shell/1', custom: true },
      { toolProfile: 'hosted-workspace-shell/3', custom: true },
      { toolProfile: 'hosted-workspace-shell/3', custom: false },
      { toolProfile: 'hosted-workspace-files/3', custom: true },
      { toolProfile: 'hosted-workspace-files/3', custom: false },
    ].flatMap((profile) =>
      [undefined, { mode: 'yolo', revision: 1 }].map((approvalSelection) => ({
        ...profile,
        approvalSelection,
      })),
    ),
  )(
    'preserves approval selection $approvalSelection for $toolProfile custom=$custom across resident and cold replays',
    async ({ approvalSelection, toolProfile, custom }) => {
      // 【補足】custom=true のときだけカスタムエージェント定義（agentId / revision / digest）を付ける。
      // load 時は model 抜きの定義で照合する。
      const agentDefinition = custom
        ? {
            agentId: `agent_${'a'.repeat(32)}`,
            revision: '1',
            digest: 'b'.repeat(64),
          }
        : undefined;
      let server = await app(true);
      const created = await headers(supertest(server).post('/session')).send({
        sessionId: SESSION_ID,
        sessionScope: 'thread',
        managedSessionStore: store(),
        toolProfile,
        approvalMode: 'default',
        agentDefinition: agentDefinition && {
          ...agentDefinition,
          model: { id: 'configured' },
        },
      });
      expect(created.status).toBe(200);
      let clientId = created.body.clientId as string;
      const prompt = [{ type: 'text', text: 'approval selection' }];
      const request = {
        prompt,
        promptId: PROMPT_ID,
        payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
        approvalSelection,
      };
      const send = (body = request) =>
        headers(supertest(server).post(`/session/${SESSION_ID}/prompt`))
          .set('X-Qwen-Client-Id', clientId)
          .send(body);
      const idle = () =>
        vi.waitFor(
          async () => {
            const result = await headers(
              supertest(server).get(`/session/${SESSION_ID}/status`),
            ).set('X-Qwen-Client-Id', clientId);
            expect(result.body.hasActivePrompt).toBe(false);
          },
          { timeout: settleTimeoutMs() },
        );
      await send().expect(202);
      await idle();
      expect(state.model).toHaveBeenCalledTimes(1);
      await send({
        ...request,
        approvalSelection: { mode: 'auto-edit', revision: 2 },
      }).expect(409);
      await send().expect(202);
      await headers(supertest(server).post(`/session/${SESSION_ID}/detach`))
        .set('X-Qwen-Client-Id', clientId)
        .expect(204);
      server = await app(true);
      const loaded = await headers(
        supertest(server).post(`/session/${SESSION_ID}/load`),
      ).send({
        managedSessionStore: store(),
        toolProfile,
        agentDefinition,
      });
      expect(loaded.status).toBe(200);
      clientId = loaded.body.clientId as string;
      await send({
        ...request,
        approvalSelection: { mode: 'auto-edit', revision: 2 },
      }).expect(409);
      await send().expect(202);
      await send({
        ...request,
        promptId: randomUUID(),
        approvalSelection: { mode: 'auto-edit', revision: 2 },
      }).expect(202);
      await idle();
      expect(state.model).toHaveBeenCalledTimes(2);
    },
  );

  // 【補足】カスタムエージェント定義があっても、承認モード選択をサポートしないツールプロファイル
  // （プロファイル無し・files/2・read/1・team-lead/1）では approvalSelection を 400
  // invalid_hosted_approval_selection で拒否し、モデルを呼ばないことを確認する。
  it.each([
    undefined,
    'hosted-workspace-files/2',
    'hosted-workspace-read/1',
    'hosted-workspace-team-lead/1',
  ])(
    'refuses custom approval selection outside the supported profiles (%s)',
    async (toolProfile) => {
      const server = await app(true);
      const created = await headers(supertest(server).post('/session')).send({
        sessionId: SESSION_ID,
        sessionScope: 'thread',
        managedSessionStore: store(),
        toolProfile,
        approvalMode: 'default',
        agentDefinition: {
          agentId: `agent_${'a'.repeat(32)}`,
          revision: '1',
          digest: 'b'.repeat(64),
          model: { id: 'configured' },
        },
      });
      expect(created.status).toBe(200);
      const prompt = [{ type: 'text', text: 'unsupported selection' }];
      const refused = await headers(
        supertest(server).post(`/session/${SESSION_ID}/prompt`),
      )
        .set('X-Qwen-Client-Id', created.body.clientId)
        .send({
          prompt,
          promptId: PROMPT_ID,
          payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
          approvalSelection: { mode: 'yolo', revision: 1 },
        });
      expect(refused.status).toBe(400);
      expect(refused.body.code).toBe('invalid_hosted_approval_selection');
      expect(state.model).not.toHaveBeenCalled();
    },
  );

  // 【補足】モデル呼び出しの途中で中断（HostedToolRecoveryRequiredError）されたターンを、
  // 別サーバーで driveRuntimeRecovery により再実行する際、最初に受理したモデル選択（model-b, revision 2）が
  // 復元されてモデルに渡ることを確認する。
  // 1 回目のモデル呼び出しでは prepareModel（リクエストの事前記録）と beginMainAttempt（メイン試行開始の記録）を
  // 行ってから中断し、「モデル呼び出し中にクラッシュした」状態をジャーナル上に再現している。
  it('restores the accepted model selection before re-running an interrupted model', async () => {
    const server = await app();
    const created = await headers(supertest(server).post('/session')).send({
      sessionId: SESSION_ID,
      sessionScope: 'thread',
      managedSessionStore: store(),
    });
    state.model.mockImplementationOnce(async (input) => {
      // 【補足】prepareModel はモデル入力の公開型に含まれない内部メソッドなので、as unknown as {...} で
      // 型を付け直して取り出している（Java のキャストより強引な、型検査を迂回する書き方）。
      const prepare = (
        input as unknown as {
          prepareModel(
            prepared: LlmPreparedRequest,
            round: number,
            pending: boolean,
          ): Promise<
            | import('@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js').ManagedSessionDurableRef
            | undefined
          >;
        }
      ).prepareModel;
      const ref = await prepare(
        {
          request: {
            model: 'model-b',
            contents: [
              { role: 'user', parts: [{ text: 'restore model selection' }] },
            ],
            config: {},
          },
          history: [],
          completedToolCallIds: [],
          routeSelector: 'openai:model-b',
          providerPin: 'a'.repeat(64),
          promptTokensForClamp: 0,
        },
        0,
        false,
      );
      await input.modelScope!.beginMainAttempt('model-b', ref);
      throw new HostedToolRecoveryRequiredError('interrupted');
    });
    const prompt = [{ type: 'text', text: 'restore model selection' }];
    const modelSelection = { modelId: 'model-b', revision: 2 };
    await headers(supertest(server).post(`/session/${SESSION_ID}/prompt`))
      .set('X-Qwen-Client-Id', created.body.clientId)
      .send({
        prompt,
        promptId: PROMPT_ID,
        modelSelection,
        payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
      })
      .expect(202);
    // The slow-host settle budget, not vitest's 1 s default: at load ~90 with
    // ~100 concurrent vitest processes the recovery-blocked state had not
    // settled before the default expired (#15528's post-merge run).
    //
    // 日本語
    // 低速ホスト向けの決着待ち時間を使う（vitest 既定の 1 秒ではない）: 負荷 90 前後で約 100 の vitest プロセスが
    // 並行している状況では、既定時間内にリカバリー待ち状態へ落ち着かなかった（#15528 のマージ後の実行）。
    await vi.waitFor(
      async () => {
        const status = await headers(
          supertest(server).get(`/session/${SESSION_ID}/status`),
        ).set('X-Qwen-Client-Id', created.body.clientId);
        expect(status.body.hasActivePrompt).toBe(false);
        expect(status.body.recoveryBlocked).toBe(true);
      },
      { timeout: settleTimeoutMs() },
    );
    await headers(supertest(server).post(`/session/${SESSION_ID}/detach`))
      .set('X-Qwen-Client-Id', created.body.clientId)
      .expect(204);
    const replacement = await app();
    const loaded = await headers(
      supertest(replacement).post(`/session/${SESSION_ID}/load`),
    )
      .send({ managedSessionStore: store(), driveRuntimeRecovery: true })
      .expect(200);
    await vi.waitFor(() => expect(state.model).toHaveBeenCalledTimes(2), {
      timeout: settleTimeoutMs(),
    });
    await vi.waitFor(
      async () => {
        const status = await headers(
          supertest(replacement).get(`/session/${SESSION_ID}/status`),
        ).set('X-Qwen-Client-Id', loaded.body.clientId);
        expect(status.body.hasActivePrompt).toBe(false);
        expect(status.body.recoveryBlocked).toBe(false);
      },
      { timeout: settleTimeoutMs() },
    );
    expect(
      state.model.mock.calls.map(([input]) => input.modelSelection),
    ).toEqual([modelSelection, modelSelection]);
  });
});
