/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  BOOT_ID,
  PROMPT_ID,
  SESSION_ID,
  app,
  expectFullStreamedAnswer,
  headers,
  hookApp,
  hookPin,
  mcpApp,
  neverStartedReconcile,
  settleTimeoutMs,
  state,
  store,
  useHostedTextSession,
} from './hosted-harness-session.test-helper.js';
import {
  AUTOMATION_ID,
  automationDefinition,
  fireBody,
} from './hosted-harness-session-wake.test-helper.js';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import supertest from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import {
  LocalJsonlManagedSessionJournalHandle,
  LocalJsonlManagedSessionJournalStore,
} from '@qwen-code/qwen-code-core/managed-runtime/local-jsonl-managed-session-journal-store.js';
import { LocalManagedSessionAuthority } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-authority.js';
import { ManagedSessionStoreHttpError } from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';
import { type ManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import { HostedHookSession } from './hosted-hook-session.js';
import { HostedMcpSession } from './hosted-mcp-session.js';
import {
  HostedWorkspaceBroker,
  HostedWorkspaceBrokerRejection,
} from './hosted-workspace-broker.js';
import { HookEventName } from '@qwen-code/qwen-code-core/hooks/types.js';
import type {
  ManagedHookCatalog,
  ManagedHookControl,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-hook-protocol.js';
import { HostedChildRunSession } from './hosted-child-run-session.js';

// 【補足】このファイルの役割: hosted-harness セッション（hosted-harness-session.ts が登録する HTTP ルート群）の
// 「ライフサイクル（lifecycle）」— セッションの close / delete / detach / load（引き継ぎ）/ インスタンスの drain —
// を、supertest で本物の Express ルートを叩いて検証する統合寄りの単体テスト。
// 主な検証観点:
//   - POST /session/:id/lifecycle（close/delete）で SessionEnd / SessionDelete Hook がちょうど 1 回だけ実行され、
//     再試行（claimGeneration を上げた再送）でも再実行されない（冪等性）
//   - ライフサイクル権限（lifecycleAuthority: operationId + claimGeneration）による引き継ぎ（adoption）と、
//     その最中・後に通常のプロンプト等を拒否する（409 hosted_lifecycle_operation_active）こと
//   - ストアの認可失敗を 503（再試行可能）として返す分類
//   - v2 プロトコル（effects → prepare_resources → settle_resources の 3 フェーズ）での Shell / MCP の資源解放順序
//   - インスタンスの drain（QUIESCING → DRAINED）でターンやウェイク入力を壊さないこと
// 共通フィクスチャ（app / hookApp / mcpApp / state など）は hosted-harness-session.test-helper.ts にある。
// 外部ランタイムとの通信（HostedWorkspaceBroker）と LLM（state.model）はモック。
describe('Hosted Harness no-tool session', () => {
  // 【補足】各テストの前後で一時ディレクトリ・モックの初期化と後片付けを行う共通セットアップ。
  useHostedTextSession();

  // 【補足】モデルのストリーミング応答の途中で、コーディネーターが driveRuntimeRecovery: true 付きの
  // load（引き継ぎ要求）を 2 回送っても、実行中のターンを中断・再実行せず同じ clientId / イベント位置を
  // 返し直す（re-answer）ことを確認する。モデル呼び出しが 1 回のままで、最終的に完全な応答が
  // 1 つの終端イベントとして記録されることも検証する。
  // modelHeld / firstChunk は Promise を手動で resolve して、非同期処理の進行タイミングを固定する常套手段。
  it('re-answers a drive takeover while the resident model turn is active', async () => {
    let releaseModel!: () => void;
    let markFirstChunk!: () => void;
    const modelHeld = new Promise<void>((resolve) => {
      releaseModel = resolve;
    });
    const firstChunk = new Promise<void>((resolve) => {
      markFirstChunk = resolve;
    });
    const text = 'COORDINATOR_RECOVERED';
    state.model.mockImplementationOnce(async ({ textDeltas }) => {
      await textDeltas!.delta('COORDINATOR_');
      markFirstChunk();
      await modelHeld;
      await textDeltas!.delta('RECOVERED');
      return { text, model: 'test-model' };
    });

    const server = await app();
    const created = await headers(supertest(server).post('/session')).send({
      sessionId: SESSION_ID,
      sessionScope: 'thread',
      managedSessionStore: store(),
    });
    expect(created.status).toBe(200);
    const prompt = [{ type: 'text', text: 'COORDINATOR_ONLY' }];
    await headers(supertest(server).post(`/session/${SESSION_ID}/prompt`))
      .set('X-Qwen-Client-Id', created.body.clientId as string)
      .send({
        prompt,
        promptId: PROMPT_ID,
        payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
      })
      .expect(202);
    await firstChunk;

    const load = () =>
      headers(supertest(server).post(`/session/${SESSION_ID}/load`)).send({
        managedSessionStore: store(),
        driveRuntimeRecovery: true,
      });
    const takeover = await load();
    expect(takeover.status).toBe(200);
    expect(takeover.body.clientId).toBe(created.body.clientId);
    const redriven = await load();
    expect(redriven.status).toBe(200);
    expect(redriven.body).toMatchObject({
      clientId: takeover.body.clientId,
      eventEpoch: takeover.body.eventEpoch,
      lastEventId: takeover.body.lastEventId,
    });
    expect(state.model).toHaveBeenCalledTimes(1);

    releaseModel();
    await vi.waitFor(
      async () => {
        const status = await headers(
          supertest(server).get(`/session/${SESSION_ID}/status`),
        ).set('X-Qwen-Client-Id', created.body.clientId as string);
        expect(status.body.hasActivePrompt).toBe(false);
      },
      { timeout: settleTimeoutMs() },
    );
    const transcript = await headers(
      supertest(server).get(`/session/${SESSION_ID}/transcript?limit=256`),
    ).set('X-Qwen-Client-Id', created.body.clientId as string);
    expectFullStreamedAnswer(transcript.body, text);
    expect(
      transcript.body.events.filter((event: { type: string }) =>
        ['turn_complete', 'turn_error'].includes(event.type),
      ),
    ).toHaveLength(1);
    expect(state.model).toHaveBeenCalledTimes(1);
    await headers(supertest(server).delete(`/session/${SESSION_ID}`)).expect(
      204,
    );
  });

  // 【補足】close なら SessionEnd、delete なら SessionEnd → SessionDelete の Hook が 1 回だけ実行され、
  // claimGeneration を 2 にした再送でも同じ応答を返して Hook を再実行しないことを確認する。
  // ライフサイクル処理中は prompt / cancel を 409 で拒否し、ワークスペースの release は detach まで
  // 行わない（Hook が使った実行環境をコーディネーターが detach するまで保持する）。
  it.each(['close', 'delete'] as const)(
    'settles %s lifecycle Hooks once and retains the attachment until detach',
    async (kind) => {
      const { server, authorize, requests, release } = await hookApp();
      const operation = {
        kind,
        sessionKey: {
          tenantId: 'tenant',
          workspaceId: 'workspace',
          sessionId: SESSION_ID,
        },
        authority: { operationId: 'op-l3', claimGeneration: 1 },
      };
      const first = await authorize(
        supertest(server).post(`/session/${SESSION_ID}/lifecycle`),
      ).send(operation);
      expect(first.status).toBe(200);
      expect(
        first.body.effects.map((effect: { event: string }) => effect.event),
      ).toEqual(
        kind === 'close' ? ['SessionEnd'] : ['SessionEnd', 'SessionDelete'],
      );
      expect(release).not.toHaveBeenCalled();
      const retry = await authorize(
        supertest(server).post(`/session/${SESSION_ID}/lifecycle`),
      ).send({
        ...operation,
        authority: { ...operation.authority, claimGeneration: 2 },
      });
      expect(retry.status).toBe(200);
      expect(retry.body).toEqual(first.body);
      expect(
        requests
          .filter((request) => request.kind === 'hook-execute')
          .map((request) => request.input.hook_event_name),
      ).toEqual(
        kind === 'close' ? ['SessionEnd'] : ['SessionEnd', 'SessionDelete'],
      );
      await authorize(supertest(server).post(`/session/${SESSION_ID}/prompt`))
        .send({})
        .expect(409);
      await authorize(supertest(server).post(`/session/${SESSION_ID}/cancel`))
        .send({})
        .expect(409);
      await authorize(supertest(server).post(`/session/${SESSION_ID}/detach`))
        .send({ authority: { operationId: 'op-l3', claimGeneration: 2 } })
        .expect(204);
      expect(release).toHaveBeenCalled();
      expect(state.model).not.toHaveBeenCalled();
    },
  );

  // 【補足】コーディネーター側が Hook 効果の回復を（このハーネスへの lifecycle 要求なしに）済ませ、
  // ストアがすでに DRAINING（通常の認可は 409）になっている状況。authority 付きの detach は
  // ライフサイクル認可（authorizeLifecycle）経由で許可され、ジャーナルへの追記や Hook 実行を一切せずに
  // セッションを切り離すこと、authority が無い・clientId が違う detach は 404 になることを確認する。
  // releaseActivation を失敗させるモックは「ジャーナル追記が既にフェンスされている」状況の再現。
  it.each([true, false])(
    'authorizes detach after the coordinator recovers effects without a Harness lifecycle request (clientId=%s)',
    async (withClientId) => {
      const { server, authorize, requests } = await hookApp();
      const transcriptPath = path.join(state.root, `${SESSION_ID}.jsonl`);
      const transcript = await readFile(transcriptPath, 'utf8');
      const releaseActivation = vi
        .spyOn(LocalManagedSessionAuthority.prototype, 'releaseActivation')
        .mockRejectedValue(new Error('journal appends are fenced'));
      state.authorizeOrdinary.mockRejectedValue(
        new ManagedSessionStoreHttpError(
          409,
          'managed_session_lifecycle_active',
          'DRAINING',
        ),
      );
      const authority = {
        operationId: 'recovered-effects',
        claimGeneration: 2,
      };
      await headers(supertest(server).post(`/session/${SESSION_ID}/detach`))
        .send({})
        .expect(404);
      await headers(supertest(server).post(`/session/${SESSION_ID}/detach`))
        .set('X-Qwen-Client-Id', 'wrong-client')
        .send({ authority })
        .expect(404);
      expect(state.authorizeLifecycle).not.toHaveBeenCalled();
      await (withClientId ? authorize : headers)(
        supertest(server).post(`/session/${SESSION_ID}/detach`),
      )
        .send({ authority })
        .expect(204);
      expect(state.setLifecycleAuthority).toHaveBeenLastCalledWith(authority);
      expect(state.authorizeLifecycle).toHaveBeenCalledExactlyOnceWith();
      expect(state.authorizeOrdinary).not.toHaveBeenCalled();
      expect(releaseActivation).not.toHaveBeenCalled();
      expect(await readFile(transcriptPath, 'utf8')).toBe(transcript);
      expect(requests).toEqual([]);
      expect(state.model).not.toHaveBeenCalled();
      await authorize(supertest(server).post(`/session/${SESSION_ID}/prompt`))
        .send({})
        .expect(404);
    },
  );

  // 【補足】アイドル中のセッションに lifecycleAuthority 付きの load が来たとき、セッションを開き直さず
  // （ストア記述子が増えない・トランスクリプト不変）既存のアタッチメント（同じ clientId）を引き継ぐことを確認する。
  // 引き継ぎ後は、正しい clientId でも prompt / cancel は 409、clientId 無し・不一致は 404。
  // 同じ lifecycle 要求を 2 回送っても Hook は 1 回だけ実行される。
  it.each(['close', 'delete'] as const)(
    'adopts the original idle attachment for %s without reopening or replaying Hooks',
    async (kind) => {
      const { server, authorize, definition, requests, clientId } =
        await hookApp();
      const descriptorCount = state.storeOptions.length;
      const transcriptPath = path.join(state.root, `${SESSION_ID}.jsonl`);
      const transcript = await readFile(transcriptPath, 'utf8');
      state.assertWritable.mockClear();
      const authority = { operationId: 'adopt-original', claimGeneration: 1 };
      const load = () =>
        headers(supertest(server).post(`/session/${SESSION_ID}/load`)).send({
          ...definition,
          lifecycleAuthority: authority,
        });
      const adopted = await load();
      expect(adopted.status).toBe(200);
      expect(adopted.body.clientId).toBe(clientId);
      expect(state.storeOptions).toHaveLength(descriptorCount);
      expect(state.assertWritable).toHaveBeenCalledTimes(1);
      expect(await readFile(transcriptPath, 'utf8')).toBe(transcript);
      expect(requests).toEqual([]);
      const operation = {
        kind,
        sessionKey: {
          tenantId: 'tenant',
          workspaceId: 'workspace',
          sessionId: SESSION_ID,
        },
        authority,
      };
      await authorize(
        supertest(server).post(`/session/${SESSION_ID}/lifecycle`),
      )
        .send(operation)
        .expect(200);
      expect((await load()).body.clientId).toBe(adopted.body.clientId);
      await authorize(
        supertest(server).post(`/session/${SESSION_ID}/lifecycle`),
      )
        .send(operation)
        .expect(200);
      expect(
        requests
          .filter((request) => request.kind === 'hook-execute')
          .map((request) => request.input.hook_event_name),
      ).toEqual(
        kind === 'close' ? ['SessionEnd'] : ['SessionEnd', 'SessionDelete'],
      );
      for (const route of ['prompt', 'cancel']) {
        await headers(
          supertest(server).post(`/session/${SESSION_ID}/${route}`),
        ).expect(404);
        await headers(supertest(server).post(`/session/${SESSION_ID}/${route}`))
          .set('X-Qwen-Client-Id', randomUUID())
          .expect(404);
        await authorize(
          supertest(server).post(`/session/${SESSION_ID}/${route}`),
        ).expect(409);
      }
      await headers(supertest(server).delete(`/session/${SESSION_ID}`))
        .set('X-Qwen-Client-Id', randomUUID())
        .expect(404);
      await headers(supertest(server).delete(`/session/${SESSION_ID}`)).expect(
        409,
      );
      await authorize(supertest(server).post(`/session/${SESSION_ID}/detach`))
        .send({ authority })
        .expect(204);
      expect(state.model).not.toHaveBeenCalled();
    },
  );

  // 【補足】次の 2 テストは「一度も開始されなかった子ラン（child run）」の調停処理
  // （reconcileNeverStartedChildRuns、hosted-never-started-reconcile.ts）が、新規セッションを開く際に
  // 1 回呼ばれること、そしてその完了までセッション作成の応答が返らないことを確認する。
  // 調停前に応答してしまうと、取り残された子ランと新しい操作が競合し得るため。
  it('runs the never-started reconcile for a fresh Session open', async () => {
    neverStartedReconcile.fn.mockClear();
    await hookApp();
    expect(neverStartedReconcile.fn).toHaveBeenCalledTimes(1);
    expect(neverStartedReconcile.fn).toHaveBeenCalledWith(
      expect.objectContaining({
        authority: expect.anything(),
        resources: expect.anything(),
        childRuns: expect.any(HostedChildRunSession),
        brokerOptions: expect.anything(),
      }),
    );
  });

  it('holds the fresh Session open until the never-started reconcile completes', async () => {
    neverStartedReconcile.fn.mockClear();
    let release!: () => void;
    neverStartedReconcile.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let opened = false;
    const pending = hookApp().then((app) => {
      opened = true;
      return app;
    });
    try {
      await vi.waitFor(
        () => expect(neverStartedReconcile.fn).toHaveBeenCalledTimes(1),
        { timeout: settleTimeoutMs() },
      );
      expect(opened).toBe(false);
    } finally {
      release();
    }
    await pending;
    expect(opened).toBe(true);
  });

  // 【補足】引き継ぎ（adoption）の load で、ストアの接続情報（テナント・ワークスペース・書き込みトークン・
  // URL・writerId）のどれか 1 つでも元のセッションと違えば 409 で拒否し、ストアへの書き込み確認や
  // 権限設定に一切進まないことを確認する。別テナントのセッションを乗っ取られないためのセキュリティ上の検証。
  it.each([
    { tenantId: 'foreign' },
    { workspaceId: 'foreign' },
    { writerToken: 'f'.repeat(40) },
    { baseUrl: 'https://foreign-store.test' },
    { writerId: randomUUID() },
  ])(
    'refuses lifecycle adoption with a different original grant: %s',
    async (changed) => {
      const { server, authorize, definition, requests } = await hookApp();
      state.assertWritable.mockClear();
      await headers(supertest(server).post(`/session/${SESSION_ID}/load`))
        .send({
          ...definition,
          managedSessionStore: { ...store(), ...changed },
          lifecycleAuthority: { operationId: 'adopt', claimGeneration: 1 },
        })
        .expect(409);
      expect(state.assertWritable).not.toHaveBeenCalled();
      expect(state.setLifecycleAuthority).not.toHaveBeenCalled();
      expect(requests).toEqual([]);
      await authorize(supertest(server).post(`/session/${SESSION_ID}/detach`))
        .send({})
        .expect(204);
    },
  );

  // 【補足】手順:
  //   1. ストアが引き継ぎを拒否（assertWritable が失敗）→ 503 を返し、権限を元（undefined）に戻す
  //   2. 'current' の引き継ぎを assertWritable で保留させている間に、別の 'competing' 引き継ぎは 409
  //   3. 'current' 成立後は、別 operationId の引き継ぎも、authority 無しの load も 409
  //   4. 新規作成（POST /session）に lifecycleAuthority を付けるのは不正なので 400
  // 並行する引き継ぎ要求が互いの権限を上書きしないことを確認している。
  it('restores original authority after refused adoption and guards concurrent claims', async () => {
    const { server, authorize, definition, requests } = await hookApp();
    const load = (operationId: string) =>
      headers(supertest(server).post(`/session/${SESSION_ID}/load`)).send({
        ...definition,
        lifecycleAuthority: { operationId, claimGeneration: 1 },
      });
    state.assertWritable.mockRejectedValueOnce(new Error('claim refused'));
    expect((await load('stale')).status).toBe(503);
    expect(state.setLifecycleAuthority).toHaveBeenLastCalledWith(undefined);
    let release!: () => void;
    state.assertWritable.mockImplementationOnce(
      () =>
        new Promise<undefined>((resolve) => {
          release = () => resolve(undefined);
        }),
    );
    const pending = load('current').then((response) => response);
    await vi.waitFor(() => expect(release).toBeDefined());
    try {
      expect((await load('competing')).status).toBe(409);
      expect(requests).toEqual([]);
    } finally {
      release();
    }
    expect((await pending).status).toBe(200);
    expect((await load('other-operation')).status).toBe(409);
    await headers(supertest(server).post(`/session/${SESSION_ID}/load`))
      .send(definition)
      .expect(409);
    await headers(supertest(server).post('/session'))
      .send({
        ...definition,
        lifecycleAuthority: { operationId: 'create', claimGeneration: 1 },
      })
      .expect(400);
    await authorize(supertest(server).post(`/session/${SESSION_ID}/detach`))
      .send({ authority: { operationId: 'current', claimGeneration: 1 } })
      .expect(204);
  });

  // 【補足】通常操作（prompt / title 変更 / Hook 操作）のストア認可（authorizeOrdinary）を保留させている
  // 間にライフサイクル引き継ぎが成立した場合、認可が後から通っても、その通常操作は 409
  // hosted_lifecycle_operation_active で拒否され、Hook 実行・モデル呼び出し・ジャーナル追記が
  // 一切起きないことを確認する（認可前チェック＝preflight と実行の間の競合状態（race condition）対策）。
  it.each(['prompt', 'title', 'hooks/operations'])(
    'refuses a late ordinary %s preflight after lifecycle adoption',
    async (route) => {
      const { server, authorize, definition, requests } = await hookApp();
      const transcriptPath = path.join(state.root, `${SESSION_ID}.jsonl`);
      const before = await readFile(transcriptPath, 'utf8');
      let release!: () => void;
      state.authorizeOrdinary.mockImplementationOnce(
        () =>
          new Promise<undefined>((resolve) => {
            release = () => resolve(undefined);
          }),
      );
      const prompt = [{ type: 'text', text: 'late request' }];
      const pending = authorize(
        supertest(server).post(`/session/${SESSION_ID}/${route}`),
      )
        .send(
          route === 'title'
            ? { title: 'late title' }
            : route === 'hooks/operations'
              ? {
                  operationId: 'ea17a7bc-b8d6-4f42-9e82-3859309fe92a',
                  event: 'Notification',
                  input: { message: 'late', notification_type: 'test' },
                }
              : {
                  prompt,
                  promptId: PROMPT_ID,
                  payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
                },
        )
        .then((response) => response);
      await vi.waitFor(() => expect(release).toBeDefined());
      try {
        await headers(supertest(server).post(`/session/${SESSION_ID}/load`))
          .send({
            ...definition,
            lifecycleAuthority: { operationId: 'adopt', claimGeneration: 1 },
          })
          .expect(200);
      } finally {
        release();
      }
      const refused = await pending;
      expect(refused.status).toBe(409);
      expect(refused.body.code).toBe('hosted_lifecycle_operation_active');
      expect(requests).toEqual([]);
      expect(state.model).not.toHaveBeenCalled();
      expect(await readFile(transcriptPath, 'utf8')).toBe(before);
      await authorize(supertest(server).post(`/session/${SESSION_ID}/detach`))
        .send({ authority: { operationId: 'adopt', claimGeneration: 1 } })
        .expect(204);
    },
  );

  // 【補足】authority 付き detach のライフサイクル認可が失敗（古い claim）したら 503 を返し、
  // 権限を元に戻してアタッチメントを保持すること。その後、ストアが DRAINING なので authority 無しの
  // 通常 detach は 409、正しい claim の detach は 204 で成功することを確認する。
  it.each([true, false])(
    'retains the attachment and restores authority when a recovered detach claim is rejected (clientId=%s)',
    async (withClientId) => {
      const { server, authorize, requests } = await hookApp();
      state.authorizeOrdinary.mockRejectedValue(
        new ManagedSessionStoreHttpError(
          409,
          'managed_session_lifecycle_active',
          'DRAINING',
        ),
      );
      state.authorizeLifecycle.mockRejectedValueOnce(new Error('stale claim'));
      await (withClientId ? authorize : headers)(
        supertest(server).post(`/session/${SESSION_ID}/detach`),
      )
        .send({ authority: { operationId: 'stale', claimGeneration: 1 } })
        .expect(503);
      expect(state.setLifecycleAuthority).toHaveBeenLastCalledWith(undefined);
      expect(requests).toEqual([]);
      await authorize(supertest(server).post(`/session/${SESSION_ID}/detach`))
        .send({})
        .expect(409);
      await (withClientId ? authorize : headers)(
        supertest(server).post(`/session/${SESSION_ID}/detach`),
      )
        .send({ authority: { operationId: 'valid', claimGeneration: 2 } })
        .expect(204);
      expect(state.authorizeLifecycle).toHaveBeenCalledTimes(2);
      expect(requests).toEqual([]);
    },
  );

  // 【補足】claimGeneration: 0 のような不正な authority は 400 で弾き、ライフサイクル認可や権限設定に
  // 進まない（＝不正値でストアのフェンスを迂回させない）ことを確認する。
  it.each([true, false])(
    'rejects malformed detach authority without bypassing a persistent fence (clientId=%s)',
    async (withClientId) => {
      const { server, authorize, requests } = await hookApp();
      state.authorizeOrdinary.mockRejectedValue(
        new ManagedSessionStoreHttpError(
          409,
          'managed_session_lifecycle_active',
          'DRAINING',
        ),
      );
      await (withClientId ? authorize : headers)(
        supertest(server).post(`/session/${SESSION_ID}/detach`),
      )
        .send({ authority: { operationId: 'malformed', claimGeneration: 0 } })
        .expect(400);
      expect(state.authorizeLifecycle).not.toHaveBeenCalled();
      expect(state.setLifecycleAuthority).not.toHaveBeenCalled();
      await (withClientId ? authorize : headers)(
        supertest(server).post(`/session/${SESSION_ID}/detach`),
      )
        .send({ authority: { operationId: 'valid', claimGeneration: 2 } })
        .expect(204);
      expect(requests).toEqual([]);
    },
  );

  // 【補足】clientId が無い・違うリクエストは、ストアへの認可問い合わせ（外部 I/O）より先に
  // 404 hosted_session_not_found で弾くことを確認する。順序が逆だと、無関係なクライアントが
  // ストアへの負荷をかけたり、セッションの存在有無を推測したりできてしまう。
  it.each(['title', 'prompt'] as const)(
    'checks attachment identity before ordinary Store authorization for %s',
    async (route) => {
      const { server, authorize } = await hookApp();
      state.authorizeOrdinary.mockClear();
      for (const clientId of [undefined, 'wrong-client']) {
        const request = headers(
          supertest(server).post(`/session/${SESSION_ID}/${route}`),
        );
        if (clientId) request.set('X-Qwen-Client-Id', clientId);
        const rejected = await request.send({ title: 'renamed' });
        expect(rejected.status).toBe(404);
        expect(rejected.body.code).toBe('hosted_session_not_found');
        expect(state.authorizeOrdinary).not.toHaveBeenCalled();
      }
      await authorize(supertest(server).post(`/session/${SESSION_ID}/title`))
        .send({ title: 'renamed' })
        .expect(200);
      expect(state.authorizeOrdinary).toHaveBeenCalledOnce();
      await authorize(supertest(server).post(`/session/${SESSION_ID}/detach`))
        .send({})
        .expect(204);
    },
  );

  // 【補足】ライフサイクルプロトコル未対応（protocol 0）の旧来クライアント向け互換性テスト。
  // 通常の操作は拒否される状態でも、DELETE /session/:id は 'legacy-close' 種別の認可で受け付けられ、
  // SessionEnd → SessionDelete の Hook が実行されることを確認する。
  it('uses the legacy close admission for an attached protocol zero Session with Hooks', async () => {
    const { server, authorize, requests } = await hookApp();
    state.authorizeOrdinary.mockImplementation(async (kind) => {
      if (kind !== 'legacy-close')
        throw new ManagedSessionStoreHttpError(
          409,
          'managed_session_lifecycle_active',
          'Ordinary admission closed',
        );
    });
    await authorize(supertest(server).post(`/session/${SESSION_ID}/prompt`))
      .send({})
      .expect(409);
    await authorize(supertest(server).delete(`/session/${SESSION_ID}`)).expect(
      204,
    );
    expect(state.authorizeOrdinary).toHaveBeenLastCalledWith('legacy-close');
    expect(
      requests
        .filter((request) => request.kind === 'hook-execute')
        .map((request) => request.input.hook_event_name),
    ).toEqual(['SessionEnd', 'SessionDelete']);
  });

  // 【補足】ストアの通常認可がネットワークエラー・503・書き込み者競合（writer_conflict）で失敗したとき、
  // prompt / detach はどれも 503 hosted_execution_authorization_unavailable（一時的に利用不可＝再試行可）
  // として返すことを確認する。原因ごとに別コードを返すとクライアントの再試行判断が複雑になるため、
  // 「権限が無い」と誤解させない一律の分類にしている【推測】。
  it.each([
    ['prompt', new TypeError('network timeout')],
    ['detach', new TypeError('network timeout')],
    [
      'prompt',
      new ManagedSessionStoreHttpError(
        503,
        'internal_error',
        'Store unavailable',
      ),
    ],
    [
      'detach',
      new ManagedSessionStoreHttpError(
        503,
        'internal_error',
        'Store unavailable',
      ),
    ],
    [
      'prompt',
      new ManagedSessionStoreHttpError(
        409,
        'managed_session_writer_conflict',
        'Writer fenced',
      ),
    ],
    [
      'detach',
      new ManagedSessionStoreHttpError(
        409,
        'managed_session_writer_conflict',
        'Writer fenced',
      ),
    ],
  ])(
    'reports an ordinary %s authorization failure as unavailable: %s',
    async (route, cause) => {
      const { server, authorize, requests } = await hookApp();
      state.authorizeOrdinary.mockRejectedValueOnce(cause);
      const rejected = await authorize(
        supertest(server).post(`/session/${SESSION_ID}/${route}`),
      ).send({});
      expect(rejected.status).toBe(503);
      expect(rejected.body.code).toBe(
        'hosted_execution_authorization_unavailable',
      );
      expect(state.model).not.toHaveBeenCalled();
      expect(requests).toEqual([]);
      await authorize(supertest(server).post(`/session/${SESSION_ID}/detach`))
        .send({})
        .expect(204);
    },
  );

  // 【補足】ストアが v2 の workspace_lifecycle_claim_fenced（close が進行中）を返した場合は、
  // 一時障害（503）ではなく 409 hosted_lifecycle_operation_active（ライフサイクル操作中）に対応付けることを確認する。
  it.each(['prompt', 'detach'])(
    'maps a fenced v2 claim to the lifecycle conflict for ordinary %s',
    async (route) => {
      const { server, authorize, requests } = await hookApp();
      state.authorizeOrdinary.mockRejectedValueOnce(
        new ManagedSessionStoreHttpError(
          409,
          'workspace_lifecycle_claim_fenced',
          'Close in flight',
        ),
      );
      const refused = await authorize(
        supertest(server).post(`/session/${SESSION_ID}/${route}`),
      ).send({});
      expect(refused.status).toBe(409);
      expect(refused.body.code).toBe('hosted_lifecycle_operation_active');
      expect(state.model).not.toHaveBeenCalled();
      expect(requests).toEqual([]);
      await authorize(supertest(server).post(`/session/${SESSION_ID}/detach`))
        .send({})
        .expect(204);
    },
  );

  // 【補足】キャンセル要求（requestCancel）のジャーナル追記が失敗しても、実行中ターンの AbortSignal は
  // 中断（aborted）させたうえで 503 hosted_cancel_commit_failed を返すことを確認する。
  // 永続化に失敗したからといって中断まで諦めると、ユーザーが止めたいターンが走り続けてしまうため。
  // appendExecutionEvent を prototype ごと spy し、requestCancel のときだけ失敗させ他は本物を呼ぶ。
  it('aborts an active Turn and returns 503 when durable cancellation fails', async () => {
    const { server, authorize } = await hookApp();
    let signal!: AbortSignal;
    let finish!: () => void;
    state.model.mockImplementationOnce(
      (input) =>
        new Promise((resolve) => {
          signal = input.signal;
          finish = () => resolve({ text: '', model: 'test-model' });
        }),
    );
    const prompt = [
      { type: 'text', text: 'cancel while Store is unavailable' },
    ];
    const payloadDigest = `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`;
    await authorize(supertest(server).post(`/session/${SESSION_ID}/prompt`))
      .send({ prompt, promptId: PROMPT_ID, payloadDigest })
      .expect(202);
    await vi.waitFor(
      () => expect(state.model).toHaveBeenCalledOnce(),
      // #14101: the admission crosses fsync-backed journal commits before
      // the model call; the default 1s waitFor window flaked on a loaded
      // CI runner (#13219).
      // （#14101: 受理処理はモデル呼び出しの前に fsync 付きのジャーナルコミットを経る。既定の 1 秒の
      //   waitFor では、負荷の高い CI ランナーで不安定だった（#13219）。）
      { timeout: settleTimeoutMs() },
    );
    const original =
      LocalManagedSessionAuthority.prototype.appendExecutionEvent;
    const append = vi
      .spyOn(LocalManagedSessionAuthority.prototype, 'appendExecutionEvent')
      .mockImplementation(function (
        this: LocalManagedSessionAuthority,
        ...args
      ) {
        if (args[0].operation === 'requestCancel')
          return Promise.reject(new Error('Store unavailable'));
        return Reflect.apply(original, this, args);
      });
    try {
      const response = await authorize(
        supertest(server).post(`/session/${SESSION_ID}/cancel`),
      );
      expect(response.status).toBe(503);
      expect(response.body.code).toBe('hosted_cancel_commit_failed');
      expect(signal.aborted).toBe(true);
    } finally {
      append.mockRestore();
      finish();
    }
    await vi.waitFor(
      async () => {
        const status = await authorize(
          supertest(server).get(`/session/${SESSION_ID}/status`),
        );
        expect(status.body.hasActivePrompt).toBe(false);
      },
      // #14101: the cancelled turn's settle crosses fsync-backed journal
      // commits before the active flag clears; the default 1s waitFor
      // window flaked on a loaded CI runner (#13219).
      // （#14101: キャンセルされたターンの決着処理は、実行中フラグが下りる前に fsync 付きの
      //   ジャーナルコミットを経る。既定の 1 秒の waitFor では負荷の高い CI ランナーで不安定だった（#13219）。）
      { timeout: settleTimeoutMs() },
    );
    await authorize(
      supertest(server).post(`/session/${SESSION_ID}/detach`),
    ).expect(204);
  });

  it.each([
    new TypeError('network timeout'),
    new ManagedSessionStoreHttpError(
      503,
      'internal_error',
      'Store unavailable',
    ),
    new ManagedSessionStoreHttpError(
      409,
      'managed_session_writer_conflict',
      'Writer fenced',
    ),
  ])(
    // 【補足】ストアの通常認可が失敗する状況でも、正しい clientId の cancel は認可を問い合わせずに
    // 204 で受け付けてターンを中断することを確認する（キャンセルは安全側の操作なので、ストア障害で
    // 止められないようにする）。clientId 無しの cancel は 404 で、ターンは中断されない。
    'cancels an active Turn despite ordinary authorization failure: %s',
    async (cause) => {
      const { server, authorize } = await hookApp();
      let signal!: AbortSignal;
      let finish!: () => void;
      state.model.mockImplementationOnce(
        (input) =>
          new Promise((resolve) => {
            signal = input.signal;
            finish = () => resolve({ text: '', model: 'test-model' });
            signal.addEventListener('abort', finish, { once: true });
          }),
      );
      const prompt = [{ type: 'text', text: 'wait for cancellation' }];
      const payloadDigest = `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`;
      await authorize(supertest(server).post(`/session/${SESSION_ID}/prompt`))
        .send({ prompt, promptId: PROMPT_ID, payloadDigest })
        .expect(202);
      await vi.waitFor(
        () => expect(state.model).toHaveBeenCalledTimes(1),
        // #14101: the admission crosses fsync-backed journal commits before
        // the model call; the default 1s waitFor window flaked on a loaded
        // CI runner (#13219).
        // （#14101: 受理処理はモデル呼び出しの前に fsync 付きジャーナルコミットを経るため、
        //   既定の 1 秒では負荷の高い CI ランナーで不安定だった（#13219）。）
        { timeout: settleTimeoutMs() },
      );
      state.authorizeOrdinary.mockClear();
      state.authorizeOrdinary.mockRejectedValue(cause);
      try {
        await headers(
          supertest(server).post(`/session/${SESSION_ID}/cancel`),
        ).expect(404);
        expect(signal.aborted).toBe(false);
        await authorize(
          supertest(server).post(`/session/${SESSION_ID}/cancel`),
        ).expect(204);
        expect(signal.aborted).toBe(true);
        expect(state.authorizeOrdinary).not.toHaveBeenCalled();
      } finally {
        finish();
      }
      await vi.waitFor(
        async () => {
          const status = await authorize(
            supertest(server).get(`/session/${SESSION_ID}/status`),
          );
          expect(status.body.hasActivePrompt).toBe(false);
        },
        // #14101: the cancelled turn's settle crosses fsync-backed journal
        // commits before the active flag clears; the default 1s waitFor
        // window flaked on a loaded CI runner (#13219).
        // （#14101: キャンセルされたターンの決着は、実行中フラグが下りる前に fsync 付き
        //   ジャーナルコミットを経るため、既定の 1 秒では不安定だった（#13219）。）
        { timeout: settleTimeoutMs() },
      );
      state.authorizeOrdinary.mockResolvedValue(undefined);
      await authorize(
        supertest(server).post(`/session/${SESSION_ID}/detach`),
      ).expect(204);
    },
  );

  // 【補足】v2 ライフサイクルプロトコルは 3 フェーズ:
  //   1. effects … SessionEnd / SessionDelete などの Hook（副作用）を実行
  //   2. prepare_resources … 資源解放の準備
  //   3. settle_resources … ワークスペース等の資源を実際に解放
  // Shell プロファイルのセッションで、effects を 2 回（claimGeneration 1, 2）送っても Hook は 1 回だけで、
  // release は effects の時点では呼ばれず、資源フェーズで drain: true 付きでちょうど 1 回呼ばれることを確認する。
  // 事前の Notification Hook は、Hook セッションが既に使われている状態を作るためのもの。
  it.each(['close', 'delete'] as const)(
    'v2 Shell %s settles Hooks once before resource phases',
    async (kind) => {
      const { server, authorize, requests, release } = await hookApp(
        'hosted-workspace-shell/1',
      );
      const initialHook = randomUUID();
      await authorize(
        supertest(server).post(`/session/${SESSION_ID}/hooks/operations`),
      )
        .send({
          operationId: initialHook,
          event: 'Notification',
          input: { message: 'ready', notification_type: 'test' },
        })
        .expect(200);
      await vi.waitFor(async () => {
        const result = await authorize(
          supertest(server).get(
            `/session/${SESSION_ID}/hooks/operations/${initialHook}`,
          ),
        );
        expect(result.body.state).toBe('settled');
      });
      requests.length = 0;
      const operation = {
        protocolVersion: 2,
        phase: 'effects',
        kind,
        toolProfile: 'hosted-workspace-shell/1',
        sessionKey: {
          tenantId: 'tenant',
          workspaceId: 'workspace',
          sessionId: SESSION_ID,
        },
        authority: { operationId: `v2-${kind}`, claimGeneration: 1 },
      };
      for (const claimGeneration of [1, 2]) {
        await authorize(
          supertest(server).post(`/session/${SESSION_ID}/lifecycle`),
        )
          .send({
            ...operation,
            authority: { ...operation.authority, claimGeneration },
          })
          .expect(200);
      }
      expect(
        requests
          .filter((request) => request.kind === 'hook-execute')
          .map((request) => request.input.hook_event_name),
      ).toEqual(
        kind === 'close' ? ['SessionEnd'] : ['SessionEnd', 'SessionDelete'],
      );
      expect(release).not.toHaveBeenCalled();
      for (const phase of ['prepare_resources', 'settle_resources']) {
        await authorize(
          supertest(server).post(`/session/${SESSION_ID}/lifecycle`),
        )
          .send({
            ...operation,
            phase,
            authority: { ...operation.authority, claimGeneration: 2 },
          })
          .expect(200);
      }
      expect(release).toHaveBeenCalledExactlyOnceWith({ drain: true });
      expect(state.model).not.toHaveBeenCalled();
      await authorize(supertest(server).post(`/session/${SESSION_ID}/detach`))
        .send({ authority: { ...operation.authority, claimGeneration: 2 } })
        .expect(204);
    },
  );

  // 【補足】prepare_resources でストアが返した特定の拒否コードを、汎用コードに書き換えず
  // そのまま（503 + 同じ code）コーディネーターへ伝えることを確認する。コーディネーターは
  // このコードを見て次の対処（再試行・身元確認など）を決めるため。
  it.each([
    'workspace_lifecycle_claim_fenced',
    'workspace_close_identity_unverified',
  ])('preserves %s during v2 resource preparation', async (code) => {
    const { server, authorize } = await hookApp('hosted-workspace-shell/1');
    state.assertWritable.mockRejectedValueOnce(
      new ManagedSessionStoreHttpError(409, code, 'Cleanup rejected'),
    );
    const refused = await authorize(
      supertest(server).post(`/session/${SESSION_ID}/lifecycle`),
    ).send({
      protocolVersion: 2,
      phase: 'prepare_resources',
      kind: 'close',
      toolProfile: 'hosted-workspace-shell/1',
      sessionKey: {
        tenantId: 'tenant',
        workspaceId: 'workspace',
        sessionId: SESSION_ID,
      },
      authority: { operationId: 'fenced-v2-shell', claimGeneration: 1 },
    });
    expect(refused.status).toBe(503);
    expect(refused.body.code).toBe(code);
    expect(state.model).not.toHaveBeenCalled();
    await authorize(
      supertest(server).post(`/session/${SESSION_ID}/detach`),
    ).expect(204);
  });

  // 【補足】effects 完了後に一度 detach したセッションを、別のプロセスが「コールドロード」（メモリ上に
  // 無い状態から load）して資源フェーズだけを続行するケース。後片付けのためのロードなので、
  // SessionStart Hook の実行、ワークスペースの warm（事前起動）、モデル呼び出しといった新しい実行を
  // 一切始めないことを確認する。
  it('cold-loads a v2 Shell cleanup claim without SessionStart or new execution', async () => {
    const { server, authorize, definition, requests } = await hookApp(
      'hosted-workspace-shell/1',
    );
    await authorize(
      supertest(server).post(`/session/${SESSION_ID}/hooks/operations`),
    )
      .send({
        operationId: randomUUID(),
        event: 'Notification',
        input: { message: 'ready', notification_type: 'test' },
      })
      .expect(200);
    const operation = {
      protocolVersion: 2,
      phase: 'effects',
      kind: 'close',
      toolProfile: 'hosted-workspace-shell/1',
      sessionKey: {
        tenantId: 'tenant',
        workspaceId: 'workspace',
        sessionId: SESSION_ID,
      },
      authority: { operationId: 'cold-v2-shell', claimGeneration: 1 },
    };
    await authorize(supertest(server).post(`/session/${SESSION_ID}/lifecycle`))
      .send(operation)
      .expect(200);
    await authorize(supertest(server).post(`/session/${SESSION_ID}/detach`))
      .send({ authority: operation.authority })
      .expect(204);
    requests.length = 0;
    vi.mocked(HostedWorkspaceBroker.prototype.warm).mockClear();
    const authority = { ...operation.authority, claimGeneration: 2 };
    const loaded = await headers(
      supertest(server).post(`/session/${SESSION_ID}/load`),
    )
      .send({
        ...definition,
        lifecycleProtocolVersion: 2,
        lifecycleAuthority: authority,
      })
      .expect(200);
    const cleanup = (request: supertest.Test) =>
      headers(request).set('X-Qwen-Client-Id', loaded.body.clientId);
    for (const phase of ['prepare_resources', 'settle_resources']) {
      await cleanup(supertest(server).post(`/session/${SESSION_ID}/lifecycle`))
        .send({ ...operation, phase, authority })
        .expect(200);
    }
    expect(requests).toHaveLength(0);
    expect(HostedWorkspaceBroker.prototype.warm).not.toHaveBeenCalled();
    expect(state.model).not.toHaveBeenCalled();
    await cleanup(supertest(server).post(`/session/${SESSION_ID}/detach`))
      .send({ authority })
      .expect(204);
  });

  // 【補足】MCP（Model Context Protocol）サーバー付きセッションの v2 close。effects フェーズでは
  // MCP の解放（mcp-release）を行わず、settle_resources で 1 回だけ解放すること、MCP セッション自身の
  // Broker（所有者）が release されること、mcp_configuration ドメインの全レコードが released になることを確認する。
  // さらに応答が失われた想定で settle_resources を再送しても、二重解放や再 acquire が起きないこと（冪等性）も見る。
  // closeResources の spy は、呼び出し時の this（mock.contexts）から HostedMcpSession の実体を得るために使う。
  it('v2 MCP effects retain the owner until resources settle', async () => {
    const closeResources = vi.spyOn(
      HostedMcpSession.prototype,
      'closeResources',
    );
    const { server, authorize, requests } = await mcpApp();
    await authorize(
      supertest(server).post(`/session/${SESSION_ID}/mcp/operations`),
    )
      .send({
        operationId: randomUUID(),
        serverId: 'demo',
        request: { kind: 'resource_read', uri: 'memory://note' },
      })
      .expect(202);
    const operation = {
      protocolVersion: 2,
      phase: 'effects',
      kind: 'close',
      toolProfile: 'hosted-workspace-mcp/1',
      sessionKey: {
        tenantId: 'tenant',
        workspaceId: 'workspace',
        sessionId: SESSION_ID,
      },
      authority: { operationId: 'v2-mcp', claimGeneration: 1 },
    };
    await authorize(supertest(server).post(`/session/${SESSION_ID}/lifecycle`))
      .send(operation)
      .expect(200);
    expect(
      requests.filter((request) => request.kind === 'mcp-release'),
    ).toHaveLength(0);
    // The terminal release happens in settle_resources, the last phase; a
    // reload of a closing Session carries a lifecycle authority, which sets
    // mcpClosing, so no acquire follows it.
    //
    // 日本語
    // 最終的な解放は最後のフェーズである settle_resources で行われる。close 中のセッションを再ロードすると
    // ライフサイクル権限を伴うので mcpClosing が立ち、その後に acquire が続くことはない。
    vi.spyOn(HostedWorkspaceBroker.prototype, 'mountClaim').mockReturnValue(
      'v2-close-claim',
    );
    const releaseMount = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'releaseMount')
      .mockResolvedValue();
    for (const phase of ['prepare_resources', 'settle_resources']) {
      await authorize(
        supertest(server).post(`/session/${SESSION_ID}/lifecycle`),
      )
        .send({ ...operation, phase })
        .expect(200);
    }
    expect(
      requests.filter((request) => request.kind === 'mcp-release'),
    ).toHaveLength(1);
    // The MCP session's own owner is the one released, and every row it
    // configured ends released, as the release fault gates require.
    // （解放されるのは MCP セッション自身の所有者であり、それが構成したすべての行は、解放の故障ゲートが
    //   要求するとおり released で終わる。）
    // 【補足】Reflect.get で private フィールド session を読むのは、テストから内部状態を観察するため
    // （TypeScript の private はコンパイル時だけの制約）。
    const mcp = closeResources.mock.contexts[0] as HostedMcpSession;
    expect(
      vi.mocked(HostedWorkspaceBroker.prototype.release).mock.contexts,
    ).toContain(mcp.broker);
    expect(releaseMount).not.toHaveBeenCalled();
    const releaseStates = () =>
      (Reflect.get(mcp, 'session') as ManagedSession).authority
        .extensionRecordsInDomain('mcp_configuration')
        .map(
          (entry) => (entry.record as { releaseState?: string }).releaseState,
        );
    expect(releaseStates()).not.toHaveLength(0);
    expect(releaseStates()).toEqual(releaseStates().map(() => 'released'));
    // A retried settle_resources, as after a lost answer, finds every row
    // released: it dispatches no second release and acquires nothing.
    // （応答が失われた後のように settle_resources が再試行されても、すべての行が released 済みなので、
    //   2 回目の解放は送られず、何も acquire されない。）
    const acquire = vi.mocked(HostedWorkspaceBroker.prototype.acquire);
    acquire.mockClear();
    await authorize(supertest(server).post(`/session/${SESSION_ID}/lifecycle`))
      .send({ ...operation, phase: 'settle_resources' })
      .expect(200);
    expect(
      requests.filter((request) => request.kind === 'mcp-release'),
    ).toHaveLength(1);
    expect(acquire).not.toHaveBeenCalled();
    expect(releaseStates()).toEqual(releaseStates().map(() => 'released'));
    expect(state.model).not.toHaveBeenCalled();
    await authorize(supertest(server).post(`/session/${SESSION_ID}/detach`))
      .send({ authority: operation.authority })
      .expect(204);
  });

  it('releases the Hook owner it shares with MCP on a v2 close', async () => {
    // With both an MCP server and a Hook catalog the Hook session borrows the
    // MCP broker, so the MCP release on a close releases the owner the
    // SessionEnd Hook ran on as well.
    //
    // 日本語
    // MCP サーバーと Hook カタログの両方があると、Hook セッションは MCP の Broker を借りて使う。そのため
    // close 時の MCP 解放は、SessionEnd Hook が実行された所有者も同時に解放することになる。
    // 【補足】hooks.broker と mcp.broker が同一オブジェクトであること、release が 1 回で済むことを確認する。
    const catalog: ManagedHookCatalog = {
      ...hookPin,
      hooks: [HookEventName.SessionEnd, HookEventName.SessionDelete].map(
        (eventName) => ({
          hookId: eventName,
          eventName,
          sequential: false,
          async: false,
          failClosed: true,
          onceKey: null,
          config: { type: 'command' as const },
        }),
      ),
    };
    vi.spyOn(HostedWorkspaceBroker.prototype, 'warm').mockResolvedValue();
    vi.spyOn(
      HostedWorkspaceBroker.prototype,
      'authorizeLifecycle',
    ).mockResolvedValue();
    const hookRequests: ManagedHookControl[] = [];
    vi.spyOn(HostedWorkspaceBroker.prototype, 'hookControl').mockImplementation(
      async (operation) => {
        hookRequests.push(operation);
        if (operation.kind === 'hook-catalog')
          return {
            operationId: operation.operationId,
            state: 'settled',
            catalog: { ...catalog, ...operation.pin },
          };
        return {
          operationId: operation.operationId,
          state: 'settled',
          result: { success: true, outcome: 'success', duration: 0 },
        };
      },
    );
    const closeResources = vi.spyOn(
      HostedMcpSession.prototype,
      'closeResources',
    );
    const hookClose = vi.spyOn(HostedHookSession.prototype, 'close');
    const { server, authorize, requests } = await mcpApp(
      false,
      ['demo'],
      'hosted-workspace-mcp/1',
      { hookCatalog: hookPin, approvalMode: 'yolo' },
    );
    await authorize(
      supertest(server).post(`/session/${SESSION_ID}/mcp/operations`),
    )
      .send({
        operationId: randomUUID(),
        serverId: 'demo',
        request: { kind: 'resource_read', uri: 'memory://note' },
      })
      .expect(202);
    const operation = {
      protocolVersion: 2,
      kind: 'close',
      toolProfile: 'hosted-workspace-mcp/1',
      sessionKey: {
        tenantId: 'tenant',
        workspaceId: 'workspace',
        sessionId: SESSION_ID,
      },
      authority: { operationId: 'v2-shared', claimGeneration: 1 },
    };
    vi.spyOn(HostedWorkspaceBroker.prototype, 'mountClaim').mockReturnValue(
      'v2-close-claim',
    );
    const releaseMount = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'releaseMount')
      .mockResolvedValue();
    for (const phase of ['effects', 'prepare_resources', 'settle_resources']) {
      await authorize(
        supertest(server).post(`/session/${SESSION_ID}/lifecycle`),
      )
        .send({ ...operation, phase })
        .expect(200);
    }
    expect(
      hookRequests.filter((request) => request.kind === 'hook-execute'),
    ).not.toHaveLength(0);
    const mcp = closeResources.mock.contexts[0] as HostedMcpSession;
    const hooks = hookClose.mock.contexts[0] as HostedHookSession;
    expect(hooks.broker).toBe(mcp.broker);
    expect(
      requests.filter((request) => request.kind === 'mcp-release'),
    ).toHaveLength(1);
    expect(
      vi.mocked(HostedWorkspaceBroker.prototype.release).mock.contexts,
    ).toContain(mcp.broker);
    expect(releaseMount).not.toHaveBeenCalled();
    const releaseStates = (
      Reflect.get(mcp, 'session') as ManagedSession
    ).authority
      .extensionRecordsInDomain('mcp_configuration')
      .map((entry) => (entry.record as { releaseState?: string }).releaseState);
    expect(releaseStates).not.toHaveLength(0);
    expect(releaseStates).toEqual(releaseStates.map(() => 'released'));
    await authorize(supertest(server).post(`/session/${SESSION_ID}/detach`))
      .send({ authority: operation.authority })
      .expect(204);
  });

  // 【補足】delete の途中で権限（ACL）が取り消されるケース。SessionEnd の実行直後から
  // authorizeLifecycle が失敗するようにして 1 回目は 503 で止め、権限回復後の再試行で
  // まだ送っていない SessionDelete だけを実行し、SessionEnd を繰り返したりキャンセル（hook-cancel）したり
  // しないことを確認する。Hook は外部に副作用を持ち得るので「実行済みを二度やらない」ことが重要。
  it('resumes the undispatched Delete Hook after revocation without cancelling or repeating End', async () => {
    const { server, authorize, requests } = await hookApp();
    let permitted = true;
    const control = vi.mocked(HostedWorkspaceBroker.prototype.hookControl);
    const original = control.getMockImplementation()!;
    control.mockImplementation(async (request) => {
      const result = await original(request);
      if (request.kind === 'hook-execute') permitted = false;
      return result;
    });
    vi.mocked(
      HostedWorkspaceBroker.prototype.authorizeLifecycle,
    ).mockImplementation(async () => {
      if (!permitted) throw new Error('ACL revoked');
    });
    const operation = {
      kind: 'delete',
      sessionKey: {
        tenantId: 'tenant',
        workspaceId: 'workspace',
        sessionId: SESSION_ID,
      },
      authority: { operationId: 'op-revoked', claimGeneration: 1 },
    };
    const first = await authorize(
      supertest(server).post(`/session/${SESSION_ID}/lifecycle`),
    ).send(operation);
    expect(first.status).toBe(503);
    expect(
      requests
        .filter((request) => request.kind === 'hook-execute')
        .map((request) => request.input.hook_event_name),
    ).toEqual(['SessionEnd']);
    vi.mocked(
      HostedWorkspaceBroker.prototype.authorizeLifecycle,
    ).mockResolvedValue();
    const retry = await authorize(
      supertest(server).post(`/session/${SESSION_ID}/lifecycle`),
    ).send({
      ...operation,
      authority: { ...operation.authority, claimGeneration: 2 },
    });
    expect(retry.status).toBe(200);
    expect(
      requests
        .filter((request) => request.kind === 'hook-execute')
        .map((request) => request.input.hook_event_name),
    ).toEqual(['SessionEnd', 'SessionDelete']);
    expect(
      requests.filter((request) => request.kind === 'hook-cancel'),
    ).toHaveLength(0);
    await authorize(supertest(server).post(`/session/${SESSION_ID}/detach`))
      .send({ authority: { operationId: 'op-revoked', claimGeneration: 2 } })
      .expect(204);
  });

  // 【補足】SessionEnd Hook が非同期（async）で、Broker が 'running'（実行中）を返し続ける間は
  // SessionDelete を送らず 503 を返すことを確認する。End が終わった後の再試行で Delete が実行され、
  // End のキャンセルも発生しない。End と Delete の順序保証の検証。
  it('waits for an async End child to settle before dispatching Delete', async () => {
    const { server, authorize, requests } = await hookApp(
      'hosted-workspace-files/1',
      true,
    );
    const control = vi.mocked(HostedWorkspaceBroker.prototype.hookControl);
    const original = control.getMockImplementation()!;
    let endSettled = false;
    control.mockImplementation(async (request) => {
      if (
        !endSettled &&
        (request.kind === 'hook-status' ||
          (request.kind === 'hook-execute' &&
            request.input.hook_event_name === HookEventName.SessionEnd))
      ) {
        requests.push(request);
        return { operationId: request.operationId, state: 'running' };
      }
      return original(request);
    });
    const operation = {
      kind: 'delete',
      sessionKey: {
        tenantId: 'tenant',
        workspaceId: 'workspace',
        sessionId: SESSION_ID,
      },
      authority: { operationId: 'async-end', claimGeneration: 1 },
    };
    try {
      await authorize(
        supertest(server).post(`/session/${SESSION_ID}/lifecycle`),
      )
        .send(operation)
        .expect(503);
      expect(
        requests
          .filter((request) => request.kind === 'hook-execute')
          .map((request) => request.input.hook_event_name),
      ).toEqual(['SessionEnd']);
    } finally {
      endSettled = true;
    }
    await authorize(supertest(server).post(`/session/${SESSION_ID}/lifecycle`))
      .send({
        ...operation,
        authority: { operationId: 'async-end', claimGeneration: 2 },
      })
      .expect(200);
    expect(
      requests
        .filter((request) => request.kind === 'hook-execute')
        .map((request) => request.input.hook_event_name),
    ).toEqual(['SessionEnd', 'SessionDelete']);
    expect(
      requests.filter((request) => request.kind === 'hook-cancel'),
    ).toEqual([]);
    await authorize(supertest(server).post(`/session/${SESSION_ID}/detach`))
      .send({ authority: { operationId: 'async-end', claimGeneration: 2 } })
      .expect(204);
  });

  // 【補足】無効な claim の lifecycle 要求が 503 で拒否されても、セッションに「操作中」の状態が
  // 残らず、その後の正しい claim（別 operationId・別 kind）の操作が通常どおり実行できることを確認する。
  it('allows the valid operation after an invalid lifecycle claim is rejected', async () => {
    const { server, authorize, requests } = await hookApp();
    state.authorizeLifecycle.mockRejectedValueOnce(new Error('stale claim'));
    const operation = {
      kind: 'close',
      sessionKey: {
        tenantId: 'tenant',
        workspaceId: 'workspace',
        sessionId: SESSION_ID,
      },
      authority: { operationId: 'invalid', claimGeneration: 1 },
    };
    await authorize(supertest(server).post(`/session/${SESSION_ID}/lifecycle`))
      .send(operation)
      .expect(503);
    expect(requests).toHaveLength(0);
    await authorize(supertest(server).post(`/session/${SESSION_ID}/lifecycle`))
      .send({
        ...operation,
        kind: 'delete',
        authority: { operationId: 'valid', claimGeneration: 2 },
      })
      .expect(200);
    expect(
      requests
        .filter((request) => request.kind === 'hook-execute')
        .map((request) => request.input.hook_event_name),
    ).toEqual(['SessionEnd', 'SessionDelete']);
    await authorize(supertest(server).post(`/session/${SESSION_ID}/detach`))
      .send({ authority: { operationId: 'valid', claimGeneration: 2 } })
      .expect(204);
  });

  // 【補足】Broker が Hook の結果を 'outcome_unknown'（実行されたか不明）と返した場合、
  // 引き継ぎ（claimGeneration 2）後も 503 のまま止めておき、SessionEnd を再送もキャンセルもしないことを
  // 確認する。実行されたかもしれない Hook を勝手に再実行・取り消しすると副作用が二重・不整合になるため、
  // 分からないものは「分からない」として保留する（fail-closed）設計。
  it('keeps an unknown End blocked without cancelling or redispatching it on takeover', async () => {
    const { server, authorize, requests } = await hookApp();
    const control = vi.mocked(HostedWorkspaceBroker.prototype.hookControl);
    const original = control.getMockImplementation()!;
    control.mockImplementation(async (request) => {
      if (request.kind === 'hook-catalog') return original(request);
      requests.push(request);
      return { operationId: request.operationId, state: 'outcome_unknown' };
    });
    const operation = {
      kind: 'delete',
      sessionKey: {
        tenantId: 'tenant',
        workspaceId: 'workspace',
        sessionId: SESSION_ID,
      },
      authority: { operationId: 'unknown-delete', claimGeneration: 1 },
    };
    await authorize(supertest(server).post(`/session/${SESSION_ID}/lifecycle`))
      .send(operation)
      .expect(503);
    await authorize(supertest(server).post(`/session/${SESSION_ID}/lifecycle`))
      .send({
        ...operation,
        authority: { ...operation.authority, claimGeneration: 2 },
      })
      .expect(503);
    expect(
      requests
        .filter((request) => request.kind === 'hook-execute')
        .map((request) => request.input.hook_event_name),
    ).toEqual(['SessionEnd']);
    expect(
      requests.filter((request) => request.kind === 'hook-cancel'),
    ).toHaveLength(0);
    expect(state.model).not.toHaveBeenCalled();
    control.mockImplementation(original);
    await authorize(supertest(server).post(`/session/${SESSION_ID}/detach`))
      .send({
        authority: { operationId: 'unknown-delete', claimGeneration: 2 },
      })
      .expect(204);
  });

  // 【補足】DELETE でジャーナルを封印（seal: 以後の追記を禁止する確定処理）している最中に届いた
  // 新しいプロンプトは、409 hosted_session_closing で拒否されモデルも呼ばれないことを確認する。
  // seal を spy して entered() で開始を通知し、gate で完了を止めることで「封印中」の瞬間を作り出している。
  it('refuses a new prompt while the journal close is still sealing', async () => {
    const server = await app();
    const created = await headers(supertest(server).post('/session')).send({
      sessionId: SESSION_ID,
      sessionScope: 'thread',
      managedSessionStore: store(),
    });
    expect(created.status).toBe(200);
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const original = LocalJsonlManagedSessionJournalHandle.prototype.seal;
    vi.spyOn(
      LocalJsonlManagedSessionJournalHandle.prototype,
      'seal',
    ).mockImplementation(async function (
      this: LocalJsonlManagedSessionJournalHandle,
      commit,
    ) {
      entered();
      await gate;
      await original.call(this, commit);
    });
    const closing = headers(
      supertest(server).delete(`/session/${SESSION_ID}`),
    ).then((response) => response);
    await started;
    try {
      const prompt = [{ type: 'text', text: 'late input' }];
      const rejected = await headers(
        supertest(server).post(`/session/${SESSION_ID}/prompt`),
      )
        .set('X-Qwen-Client-Id', created.body.clientId as string)
        .send({
          prompt,
          promptId: PROMPT_ID,
          payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
        });
      expect(rejected.status).toBe(409);
      expect(rejected.body.code).toBe('hosted_session_closing');
      expect(state.model).not.toHaveBeenCalled();
    } finally {
      release();
    }
    expect((await closing).status).toBe(204);
  });

  // 【補足】自動化（automation）スケジュールの「ゲート」（発火前に Shell で実行する判定コマンド）が完了した後、
  // ワークスペースの release が 503 で失敗した場合の drain 挙動を確認する。
  //   - retry=false: release 失敗で資源が保持されたままなので、drain しても DRAINED にならず QUIESCING に留まり、
  //     所有権の解放（ownershipReleases）も行わない（解放できていない資源を「空」と偽らない）
  //   - retry=true: release を成功に戻して fire を再送すると 202 になり、drain は DRAINED まで進み
  //     placementEpoch 1 の所有権が解放される
  // /internal/hosted-harness/v1/instance は、このハーネスインスタンス全体の状態とカウンタを返す内部ルート。
  it.each([false, true])(
    'retains a completed gate release failure while the pool drains (retry: %s)',
    async (retry) => {
      const server = await app(true, 'pod-gate');
      vi.spyOn(HostedWorkspaceBroker.prototype, 'warm').mockResolvedValue();
      const acquire = vi
        .spyOn(HostedWorkspaceBroker.prototype, 'acquire')
        .mockResolvedValue();
      const prepare = vi
        .spyOn(HostedWorkspaceBroker.prototype, 'prepareReplayable')
        .mockResolvedValue({
          executionCallId: 'gate-execution',
          settled: {
            executionStatus: 'success',
            responseParts: [{ text: '{"kind":"quiet","durationMs":3}' }],
          },
        });
      const release = vi
        .spyOn(HostedWorkspaceBroker.prototype, 'release')
        .mockRejectedValue(
          new HostedWorkspaceBrokerRejection(503, 'runtime_unavailable', {
            message: 'fixture release refused',
          }),
        );
      const created = await headers(supertest(server).post('/session')).send({
        sessionId: SESSION_ID,
        sessionScope: 'thread',
        toolProfile: 'hosted-workspace-shell/1',
        managedSessionStore: { ...store(), writerToken: 'a'.repeat(32) },
        harnessPlacement: {
          instanceId: 'pod-gate',
          bootId: BOOT_ID,
          placementEpoch: 1,
        },
      });
      expect(created.status).toBe(200);
      const authorized = (request: supertest.Test) =>
        headers(request).set(
          'X-Qwen-Client-Id',
          created.body.clientId as string,
        );
      const operations = (body: Record<string, unknown>) =>
        authorized(
          supertest(server).post(
            `/session/${SESSION_ID}/automations/operations`,
          ),
        ).send({ operationId: randomUUID(), ...body });
      const snapshot = () =>
        headers(supertest(server).get('/internal/hosted-harness/v1/instance'));
      try {
        expect(
          (
            await operations({
              kind: 'define_schedule',
              scheduleId: AUTOMATION_ID,
              definition: { ...automationDefinition, gate: 'printf gate' },
            })
          ).status,
        ).toBe(202);
        const before = await snapshot();
        const fired = await operations(fireBody());
        expect(fired.status).toBe(503);
        expect(fired.body.code).toBe('automation_operation_failed');
        expect(release).toHaveBeenCalledTimes(1);
        expect(prepare).toHaveBeenCalledTimes(1);
        expect(acquire).not.toHaveBeenCalled();
        expect(state.model).not.toHaveBeenCalled();
        if (retry) {
          release.mockResolvedValue();
          const retried = await operations(fireBody());
          expect(retried.status).toBe(202);
          expect(retried.body.gate.outcome).toBe('quiet');
        }
        await vi.waitFor(
          async () => {
            const ended = await snapshot();
            expect(ended.body.counters.inFlightMutations).toBe(0);
            expect(ended.body.counters.openingSessions).toBe(0);
          },
          { timeout: settleTimeoutMs() },
        );
        const drained = await headers(
          supertest(server).post('/internal/hosted-harness/v1/instance:drain'),
        ).send({ operationId: randomUUID(), expectedBootId: BOOT_ID });
        expect(drained.status).toBe(202);
        await vi.waitFor(
          async () => {
            const after = await snapshot();
            const observation = {
              before: before.body,
              fire: { status: fired.status, body: fired.body },
              drain: { status: drained.status, body: drained.body },
              after: after.body,
              ownershipReleases: state.ownershipReleases,
            };
            expect(observation).toMatchObject({
              after: {
                state: retry ? 'DRAINED' : 'QUIESCING',
                counters: {
                  inFlightMutations: 0,
                  attachedSessions: retry ? 0 : 1,
                  heldResources: retry ? 0 : 1,
                },
              },
              ownershipReleases: retry ? [{ placementEpoch: 1 }] : [],
            });
          },
          { timeout: settleTimeoutMs() },
        );
      } finally {
        release.mockResolvedValue();
        await authorized(supertest(server).delete(`/session/${SESSION_ID}`));
      }
    },
  );

  // 【補足】セッションを開いている途中（定義リソースの read を gate で止めている）に drain が来たケース。
  // 開きかけのセッションは hosted_harness_quiescing で失敗するが、初期化が中断されたまま
  // 結末が確定していないので、インスタンスは DRAINED を名乗らず QUIESCING（openingSessions=1）に留まり、
  // 所有権も解放しないことを確認する。未確定の状態を「完了」と主張しない安全側の設計。
  it('keeps interrupted initialization unresolved after quiesce instead of claiming DRAINED', async () => {
    const server = await app(false, 'pod-a');
    let entered!: () => void;
    let unblock!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      unblock = resolve;
    });
    const original = LocalManagedSessionResourceStore.prototype.read;
    let held = false;
    const read = vi
      .spyOn(LocalManagedSessionResourceStore.prototype, 'read')
      .mockImplementation(async function (
        this: LocalManagedSessionResourceStore,
        ref,
      ) {
        if (ref.kind === 'managed-definition' && !held) {
          held = true;
          entered();
          await gate;
        }
        return original.call(this, ref);
      });
    const opening = headers(supertest(server).post('/session'))
      .send({
        sessionId: SESSION_ID,
        sessionScope: 'thread',
        managedSessionStore: { ...store(), writerToken: 'a'.repeat(32) },
        harnessPlacement: {
          instanceId: 'pod-a',
          bootId: BOOT_ID,
          placementEpoch: 1,
        },
      })
      .then((response) => response);
    try {
      await started;
      const draining = await headers(
        supertest(server).post('/internal/hosted-harness/v1/instance:drain'),
      ).send({ operationId: randomUUID(), expectedBootId: BOOT_ID });
      expect(draining.body.state).toBe('QUIESCING');
      expect(draining.body.counters.openingSessions).toBeGreaterThan(0);
      unblock();
      expect((await opening).body.code).toBe('hosted_harness_quiescing');
      const unresolved = await headers(
        supertest(server).get('/internal/hosted-harness/v1/instance'),
      );
      expect(unresolved.body.state).toBe('QUIESCING');
      expect(unresolved.body.counters.openingSessions).toBe(1);
      expect(state.ownershipReleases).toHaveLength(0);
      expect(state.model).not.toHaveBeenCalled();
    } finally {
      unblock();
      await opening;
      read.mockRestore();
    }
  });

  // 【補足】実行中のフォアグラウンドターンがある状態で自動化を fire（ウェイク入力がキューに入る）し、drain する。
  // 確認すること:
  //   1. drain 直後は QUIESCING。同じ promptId の再送は冪等に 202、新しい promptId は hosted_harness_quiescing で拒否
  //   2. 実行中ターンが終わると DRAINED になり、所有権が 1 回解放される（モデル呼び出しは 1 回のまま）
  //   3. キューのウェイク入力はジャーナル上「受理済み（input.accepted）だが未決着（turn.settled 無し）」のまま残る
  //      ＝開始もキャンセルもされず、次の配置先（別インスタンス）で実行できる
  //   4. lifecycle.changed イベントは書かれない（drain はセッションのライフサイクル変更ではない）
  it('quiesces after the running Turn and releases without starting or cancelling queued wake input', async () => {
    const server = await app(false, 'pod-a');
    const created = await headers(supertest(server).post('/session')).send({
      sessionId: SESSION_ID,
      sessionScope: 'thread',
      managedSessionStore: { ...store(), writerToken: 'a'.repeat(32) },
      harnessPlacement: {
        instanceId: 'pod-a',
        bootId: BOOT_ID,
        placementEpoch: 1,
      },
    });
    expect(created.status).toBe(200);
    const authorized = (request: supertest.Test) =>
      headers(request).set('X-Qwen-Client-Id', created.body.clientId as string);
    const operations = (body: Record<string, unknown>) =>
      authorized(
        supertest(server).post(`/session/${SESSION_ID}/automations/operations`),
      ).send({ operationId: randomUUID(), ...body });
    expect(
      (
        await operations({
          kind: 'define_schedule',
          scheduleId: AUTOMATION_ID,
          definition: automationDefinition,
        })
      ).status,
    ).toBe(202);
    let finish!: () => void;
    state.model.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      return { text: 'finished original Turn', model: 'test-model' };
    });
    const prompt = [{ type: 'text', text: 'foreground before drain' }];
    const body = {
      promptId: PROMPT_ID,
      prompt,
      payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
    };
    const submit = (payload: Record<string, unknown>) =>
      authorized(supertest(server).post(`/session/${SESSION_ID}/prompt`)).send(
        payload,
      );
    expect((await submit(body)).status).toBe(202);
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    const fired = await operations(fireBody());
    expect(fired.status).toBe(202);
    try {
      const drained = await headers(
        supertest(server).post('/internal/hosted-harness/v1/instance:drain'),
      ).send({ operationId: randomUUID(), expectedBootId: BOOT_ID });
      expect(drained.body.state).toBe('QUIESCING');
      expect((await submit(body)).status).toBe(202);
      expect(
        (await submit({ ...body, promptId: randomUUID() })).body.code,
      ).toBe('hosted_harness_quiescing');
      expect(state.ownershipReleases).toHaveLength(0);
      finish();
      await vi.waitFor(
        async () => {
          const instance = await headers(
            supertest(server).get('/internal/hosted-harness/v1/instance'),
          );
          expect(instance.body.state).toBe('DRAINED');
        },
        { timeout: settleTimeoutMs() },
      );
      expect(state.model).toHaveBeenCalledTimes(1);
      expect(state.ownershipReleases).toHaveLength(1);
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
        journal.events.filter(
          (event) =>
            event.kind === 'input.accepted' &&
            event.payload['turnId'] === fired.body.inputId,
        ),
      ).toHaveLength(1);
      expect(
        journal.events.filter(
          (event) =>
            event.kind === 'turn.settled' &&
            event.payload['turnId'] === fired.body.inputId,
        ),
      ).toHaveLength(0);
      expect(
        journal.events.filter((event) => event.kind === 'lifecycle.changed'),
      ).toHaveLength(0);
    } finally {
      finish?.();
    }
  });
});
