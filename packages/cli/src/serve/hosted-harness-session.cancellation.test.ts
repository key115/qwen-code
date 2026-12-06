/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Hosted Harness セッション（hosted-harness-session.ts）の「ターン取り消し（cancel）」と、
// 取り消しにまつわる回復（recovery）動作の結合テスト。
// 主に次のルート・処理を supertest 経由で検証する:
//   - POST /session/:id/cancel（実装: hosted-harness-session/turn-cancellation.ts）
//   - POST /session/:id/load の cancellationTakeover / passiveManagedRuntimeRecovery / driveRuntimeRecovery 指定
//     （実装: hosted-harness-session/session-open.ts。前のハーネスが死んだ後に別プロセスがセッションを引き継ぐ）
//   - POST /session/:id/managed-runtime/{cancel,continue}（パークされたターンの回復指示の再送）
// 中心となる不変条件は「遅れて届いた・古いターン宛ての取り消しが、後から始まった別のターン（Runtime）を
// 中断・決着・解放してはならない」こと。用語:
//   - パーク（park）: ツール実行途中などで中断され、回復待ちのまま止まったターン
//   - Runtime / Broker: ツールを実際に実行する外部ワークスペースと、その HTTP クライアント（HostedWorkspaceBroker）
//   - ジャーナル: セッションの永続イベントログ（input.accepted / turn.settled / cancel.requested など）
import {
  PROMPT_ID,
  SESSION_ID,
  app,
  headers,
  neverStartedReconcile,
  settleTimeoutMs,
  state,
  store,
  useHostedTextSession,
} from './hosted-harness-session.test-helper.js';
import {
  AUTOMATION_ID,
  AUTOMATION_SLOT,
  automationDefinition,
  capturedWakeSession,
  mockBrokerBroker,
  recoveryFileSession,
} from './hosted-harness-session-wake.test-helper.js';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import supertest from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { LocalJsonlManagedSessionJournalStore } from '@qwen-code/qwen-code-core/managed-runtime/local-jsonl-managed-session-journal-store.js';
import type { openManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { LlmRequestPreparationError } from '@qwen-code/qwen-code-core/core/llm-chat.js';
import type { ChatRecord } from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
import { HostedWorkspaceBroker } from './hosted-workspace-broker.js';
import { hostedRuntimeSessionId } from './hosted-workspace-tool-turn.js';
import { HostedAutomationSession } from './hosted-automation-session.js';
import { AUTOMATION_INPUT_SOURCE } from '@qwen-code/qwen-code-core/managed-runtime/managed-automation-operations.js';
import { HostedMonitorWakeScheduler } from './hosted-monitor-wake.js';

// 【補足】describe 名は他の分割テストファイルと共通。useHostedTextSession() が共通の前後処理を登録する。
describe('Hosted Harness no-tool session', () => {
  useHostedTextSession();

  // 【補足】ツール実行前（predispatch）にクラッシュしたターンの回復を検証する。シナリオ:
  //   1. モデルが write_file を 2 つ呼ぶ。Broker.prepare は 1 回目は成功（tool.intent が 1 件ジャーナルへ）、
  //      2 回目ではジャーナルに cancel.requested を書いたうえで例外を投げ、ハーネスのクラッシュを模擬する
  //   2. セッションは recoveryBlocked になる。execute（実ツール実行）は一度も呼ばれていない
  //   3. 別サーバー（replacementServer）が driveRuntimeRecovery 付きで load → ターンが cancelled で決着し、
  //      途中までのファイル履歴（pending）も片付き、Runtime は 1 回だけ解放（release）される
  //   4. さらに別サーバーで load し、新しいプロンプトが普通に実行できる（ブロックが残っていない）
  it('clears predispatch partial intent file history before the cancelled terminal', async () => {
    // 【補足】モデルのモック内で捕まえる、元のサーバーが開いた ManagedSession（ジャーナルへの直接書き込みに使う）。
    let originalManaged: Awaited<ReturnType<typeof openManagedSession>>;
    // 【補足】Broker（外部ワークスペース）のモック。warm 時に Runtime の束縛情報を設定し、acquire / release は成功扱い。
    vi.spyOn(HostedWorkspaceBroker.prototype, 'warm').mockImplementation(
      async function (this: HostedWorkspaceBroker) {
        this.runtime = {
          bindingId: 'original-binding',
          generation: '1',
          workspaceGeneration: '1',
        };
      },
    );
    vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire').mockResolvedValue();
    vi.spyOn(
      HostedWorkspaceBroker.prototype,
      'activeHoldRuntimeSessionIds',
    ).mockResolvedValue([]);
    const release = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'release')
      .mockResolvedValue();
    const execute = vi.spyOn(HostedWorkspaceBroker.prototype, 'execute');
    // 【補足】1 回目の prepare は実行 ID を返す。2 回目は、ユーザーの取り消し要求（cancel.requested）を
    // ジャーナルへ追記した直後に例外を投げる＝「取り消しが記録された直後にプロセスが落ちた」状況を再現する。
    let prepareOrdinal = 0;
    vi.spyOn(HostedWorkspaceBroker.prototype, 'prepare').mockImplementation(
      async () => {
        if (prepareOrdinal++ === 0) return 'original-execution-1';
        const authority = originalManaged.authority;
        const commandId = `hosted-cancel:${PROMPT_ID}`;
        await authority.appendExecutionEvent(
          {
            operation: 'requestCancel',
            commandId,
            sessionKey: authority.sessionHeader.sessionKey,
            contentDigest: createHash('sha256').update(PROMPT_ID).digest('hex'),
          },
          (sequence) => ({
            v: 1,
            sequence,
            eventId: commandId,
            sessionKey: authority.sessionHeader.sessionKey,
            kind: 'cancel.requested',
            occurredAt: Date.now(),
            payload: {
              requestId: commandId,
              target: { turnId: PROMPT_ID },
              reason: 'user',
              requestedBy: 'hosted',
            },
          }),
          { class: 'trusted_entry' },
        );
        throw new Error('crash after first prepared intent');
      },
    );
    // 【補足】モデルのモック: 2 つの write_file 呼び出しを toolTurn.execute でまとめて実行させる。
    // 2 回目の prepare が例外を投げるので、'never reached' は返らない。
    state.model.mockImplementationOnce(async ({ toolTurn, signal }) => {
      originalManaged = (
        toolTurn as unknown as { session: typeof originalManaged }
      ).session;
      const calls = [0, 1].map((ordinal) => ({
        name: 'write_file',
        callId: `original-call-${ordinal}`,
        args: { file_path: `original-${ordinal}.txt`, content: 'original' },
        isClientInitiated: false,
        prompt_id: PROMPT_ID,
      }));
      await toolTurn!.execute(
        calls,
        calls.map((call) => ({
          functionCall: { id: call.callId, name: call.name, args: call.args },
        })),
        'test-model',
        signal,
      );
      return { text: 'never reached', model: 'test-model' };
    });
    const server = await app(true);
    const created = await headers(supertest(server).post('/session')).send({
      sessionId: SESSION_ID,
      sessionScope: 'thread',
      managedSessionStore: store(),
      toolProfile: 'hosted-workspace-files/1',
      approvalMode: 'yolo',
    });
    expect(created.status).toBe(200);
    const prompt = [{ type: 'text', text: 'write original' }];
    await headers(supertest(server).post(`/session/${SESSION_ID}/prompt`))
      .set('X-Qwen-Client-Id', created.body.clientId)
      .send({
        prompt,
        promptId: PROMPT_ID,
        payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
      })
      .expect(202);
    // 【補足】ターンはパークされ、実行中プロンプトは無いが回復待ち（recoveryBlocked: true）になる。
    await vi.waitFor(
      async () => {
        const status = await headers(
          supertest(server).get(`/session/${SESSION_ID}/status`),
        ).set('X-Qwen-Client-Id', created.body.clientId);
        expect(status.body).toMatchObject({
          hasActivePrompt: false,
          recoveryBlocked: true,
        });
      },
      { timeout: settleTimeoutMs() },
    );
    // 【補足】tool.intent（ツール実行の意図の記録）は 1 回目の分だけ。実ツール実行 execute は呼ばれていない。
    const before = await LocalJsonlManagedSessionJournalStore.read({
      transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
      runtimeBaseDir: state.root,
      sessionKey: {
        tenantId: 'tenant',
        workspaceId: 'workspace',
        sessionId: SESSION_ID,
      },
    });
    expect(
      before.events.filter((event) => event.kind === 'tool.intent'),
    ).toHaveLength(1);
    expect(execute).not.toHaveBeenCalled();
    // 【補足】元クライアントをデタッチし、別プロセス相当の新サーバーで driveRuntimeRecovery 付き load を行う。
    await headers(supertest(server).post(`/session/${SESSION_ID}/detach`))
      .set('X-Qwen-Client-Id', created.body.clientId)
      .expect(204);
    const replacementServer = await app(true);
    const loaded = await headers(
      supertest(replacementServer).post(`/session/${SESSION_ID}/load`),
    ).send({ managedSessionStore: store(), driveRuntimeRecovery: true });
    expect(loaded.status).toBe(200);
    await vi.waitFor(async () => {
      const status = await headers(
        supertest(replacementServer).get(`/session/${SESSION_ID}/status`),
      ).set('X-Qwen-Client-Id', loaded.body.clientId);
      expect(status.body).toMatchObject({
        hasActivePrompt: false,
        recoveryBlocked: false,
      });
    });
    // 【補足】ターン決着（turn.settled）は 1 件だけで outcome は cancelled。モデル再実行・execute は無く、release は 1 回。
    const after = await LocalJsonlManagedSessionJournalStore.read({
      transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
      runtimeBaseDir: state.root,
      sessionKey: {
        tenantId: 'tenant',
        workspaceId: 'workspace',
        sessionId: SESSION_ID,
      },
    });
    const terminals = after.events.filter(
      (event) => event.kind === 'turn.settled',
    );
    expect(terminals).toHaveLength(1);
    expect(terminals[0].payload['outcome']).toBe('cancelled');
    expect(state.model).toHaveBeenCalledTimes(1);
    expect(execute).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledTimes(1);
    await headers(
      supertest(replacementServer).post(`/session/${SESSION_ID}/detach`),
    )
      .set('X-Qwen-Client-Id', loaded.body.clientId)
      .expect(204);
    // 【補足】さらに別サーバーで通常の load をして、新しいプロンプトが受理・決着し、ブロックが残らないことを確認する。
    const nextServer = await app(true);
    const reloaded = await headers(
      supertest(nextServer).post(`/session/${SESSION_ID}/load`),
    ).send({ managedSessionStore: store() });
    expect(reloaded.status).toBe(200);
    const nextPromptId = '55555555-5555-4555-8555-555555555555';
    const nextPrompt = [{ type: 'text', text: 'say hello after cancellation' }];
    await headers(supertest(nextServer).post(`/session/${SESSION_ID}/prompt`))
      .set('X-Qwen-Client-Id', reloaded.body.clientId)
      .send({
        prompt: nextPrompt,
        promptId: nextPromptId,
        payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(nextPrompt)).digest('hex')}`,
      })
      .expect(202);
    await vi.waitFor(async () => {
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
            event.kind === 'turn.settled' &&
            event.payload['turnId'] === nextPromptId,
        ),
      ).toHaveLength(1);
      const status = await headers(
        supertest(nextServer).get(`/session/${SESSION_ID}/status`),
      ).set('X-Qwen-Client-Id', reloaded.body.clientId);
      expect(status.body).toMatchObject({
        hasActivePrompt: false,
        recoveryBlocked: false,
      });
    });
    expect(state.model).toHaveBeenCalledTimes(2);
    expect(execute).not.toHaveBeenCalled();
    await headers(supertest(nextServer).post(`/session/${SESSION_ID}/detach`))
      .set('X-Qwen-Client-Id', reloaded.body.clientId)
      .expect(204);
  });

  // 【補足】取り消し要求の永続化（ジャーナルへのコミット）の応答が遅れて返ってきた場合でも、
  // 取り消しの対象は「要求時点で実行中だった元のターン」であり、その間に始まった次のターンを中断しないこと。
  // 手順: 元ターン実行中に cancel → コミット直後で応答を止める → 元ターンを完了させる → 次のターンを開始
  // → 止めていた応答を解放 → cancel は 204、次のターンの signal は abort されていない。
  it('targets the original active turn when the durable cancel reply arrives late', async () => {
    // 【補足】modelGate: 元ターンのモデル応答を止める / cancelAckGate: 取り消しコミット後の応答を止める。
    let originalManaged: Awaited<ReturnType<typeof openManagedSession>>;
    let finishModel!: () => void;
    let releaseCancelAck!: () => void;
    let cancelCommitted = false;
    const modelGate = new Promise<void>((resolve) => {
      finishModel = resolve;
    });
    const cancelAckGate = new Promise<void>((resolve) => {
      releaseCancelAck = resolve;
    });
    vi.spyOn(HostedWorkspaceBroker.prototype, 'warm').mockResolvedValue();
    state.model.mockImplementationOnce(async ({ toolTurn }) => {
      originalManaged = (
        toolTurn as unknown as { session: typeof originalManaged }
      ).session;
      await modelGate;
      return { text: 'original answer completed', model: 'test-model' };
    });
    const server = await app(true);
    const created = await headers(supertest(server).post('/session')).send({
      sessionId: SESSION_ID,
      sessionScope: 'thread',
      managedSessionStore: store(),
      toolProfile: 'hosted-workspace-files/1',
      approvalMode: 'yolo',
    });
    expect(created.status).toBe(200);
    const prompt = [{ type: 'text', text: 'complete original answer' }];
    await headers(supertest(server).post(`/session/${SESSION_ID}/prompt`))
      .set('X-Qwen-Client-Id', created.body.clientId)
      .send({
        prompt,
        promptId: PROMPT_ID,
        payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
      })
      .expect(202);
    await vi.waitFor(() => expect(originalManaged).toBeDefined());
    // 【補足】appendExecutionEvent をラップし、requestCancel のコミットが終わった後で cancelAckGate まで待たせる。
    const append = originalManaged!.authority.appendExecutionEvent.bind(
      originalManaged!.authority,
    );
    vi.spyOn(
      originalManaged!.authority,
      'appendExecutionEvent',
    ).mockImplementation(async (...args) => {
      const result = await append(...args);
      if (args[0].operation === 'requestCancel') {
        cancelCommitted = true;
        await cancelAckGate;
      }
      return result;
    });
    // 【補足】cancel リクエストを送るが、ここでは await しない（応答はゲート解放まで返らない）。
    const cancelResponse = headers(
      supertest(server).post(`/session/${SESSION_ID}/cancel`),
    )
      .set('X-Qwen-Client-Id', created.body.clientId)
      .timeout(settleTimeoutMs())
      .then((response) => response);
    // A preceding assertion can fail before the request is awaited below.
    // 下で await するより前に、手前のアサーションが失敗する可能性がある。
    // 【補足】その場合に未処理の Promise 拒否（unhandled rejection）にならないよう、catch を付けておく。
    void cancelResponse.catch(() => {});
    let finishNextModel!: () => void;
    try {
      // 【補足】取り消しがコミットされたのを確認してから元ターンを完了させ、セッションがアイドルに戻るのを待つ。
      await vi.waitFor(() => expect(cancelCommitted).toBe(true), {
        timeout: settleTimeoutMs(),
      });
      finishModel();
      await vi.waitFor(async () => {
        const status = await headers(
          supertest(server).get(`/session/${SESSION_ID}/status`),
        ).set('X-Qwen-Client-Id', created.body.clientId);
        expect(status.body).toMatchObject({
          hasActivePrompt: false,
          recoveryBlocked: false,
        });
      });
      // 【補足】次のターン用のモデルモック。nextSignal で中断されたかどうかを観察する。
      let nextSignal: AbortSignal | undefined;
      const nextModelGate = new Promise<void>((resolve) => {
        finishNextModel = resolve;
      });
      state.model.mockImplementationOnce(async ({ signal }) => {
        nextSignal = signal;
        await nextModelGate;
        return { text: 'next answer completed', model: 'test-model' };
      });
      const nextPrompt = [{ type: 'text', text: 'complete the next answer' }];
      await headers(supertest(server).post(`/session/${SESSION_ID}/prompt`))
        .set('X-Qwen-Client-Id', created.body.clientId)
        .send({
          prompt: nextPrompt,
          promptId: randomUUID(),
          payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(nextPrompt)).digest('hex')}`,
        })
        .expect(202);
      await vi.waitFor(() => expect(nextSignal).toBeDefined());
      // 【補足】ここで遅れていた取り消し応答を解放する。cancel は 204 で返り、次のターンは中断されていない。
      releaseCancelAck();
      const cancelled = await cancelResponse;
      expect(cancelled.status).toBe(204);
      expect(nextSignal!.aborted).toBe(false);
      finishNextModel();
      await vi.waitFor(async () => {
        const status = await headers(
          supertest(server).get(`/session/${SESSION_ID}/status`),
        ).set('X-Qwen-Client-Id', created.body.clientId);
        expect(status.body).toMatchObject({
          hasActivePrompt: false,
          recoveryBlocked: false,
        });
      });
      // 【補足】ジャーナル: cancel.requested は 1 件、ターン決着は元ターンと次ターンの 2 件。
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
        journal.events.filter((event) => event.kind === 'cancel.requested'),
      ).toHaveLength(1);
      expect(
        journal.events.filter((event) => event.kind === 'turn.settled'),
      ).toHaveLength(2);
      await headers(supertest(server).post(`/session/${SESSION_ID}/detach`))
        .set('X-Qwen-Client-Id', created.body.clientId)
        .expect(204);
    } finally {
      // 【補足】失敗時も含め、全てのゲートを解放してハングを防ぐ。
      finishModel();
      releaseCancelAck();
      finishNextModel?.();
      await cancelResponse.catch(() => {});
    }
  });

  // 【補足】元のプロンプト（PROMPT_ID）宛ての遅れた取り消しが、後から始まったターンを中断しないこと。
  // publicChildren=true は公開子エージェント（public child agents）を有効にしたシェルプロファイル付きのセッションで同じ検証を行う。
  // 期待: 元 ID への cancel → 204（何もしない）、未知 ID → 409、null → 400、後のターン ID → そのターンだけ中断。
  it.each([false, true])(
    'keeps a later active Turn safe from a delayed original cancellation (public children: %s)',
    async (publicChildren) => {
      if (publicChildren) mockBrokerBroker();
      const server = await app(publicChildren);
      const created = await headers(supertest(server).post('/session'))
        .send({
          sessionId: SESSION_ID,
          sessionScope: 'thread',
          managedSessionStore: store(),
          ...(publicChildren
            ? {
                toolProfile: 'hosted-workspace-shell/1',
                approvalMode: 'yolo',
                publicChildAgentsVersion: 1,
              }
            : {}),
        })
        .expect(200);
      const authorize = (request: supertest.Test) =>
        headers(request).set('X-Qwen-Client-Id', created.body.clientId);
      const idle = () =>
        vi.waitFor(
          async () => {
            const status = await authorize(
              supertest(server).get(`/session/${SESSION_ID}/status`),
            ).expect(200);
            expect(status.body.hasActivePrompt).toBe(false);
          },
          { timeout: settleTimeoutMs() },
        );
      const prompt = [{ type: 'text', text: 'original' }];
      const payloadDigest = `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`;
      await authorize(supertest(server).post(`/session/${SESSION_ID}/prompt`))
        .send({ prompt, promptId: PROMPT_ID, payloadDigest })
        .expect(202);
      await idle();
      // 【補足】passiveManagedRuntimeRecovery 付きの load で同じクライアントとして再アタッチする（clientId が変わらない）。
      const attached = await headers(
        supertest(server).post(`/session/${SESSION_ID}/load`),
      )
        .send({
          managedSessionStore: store(),
          passiveManagedRuntimeRecovery: true,
          ...(publicChildren
            ? {
                toolProfile: 'hosted-workspace-shell/1',
                publicChildAgentsVersion: 1,
              }
            : {}),
        })
        .expect(200);
      expect(attached.body.clientId).toBe(created.body.clientId);
      // 【補足】後のターンのモデルモック。abort されたら結果を返して終了する。
      let laterSignal!: AbortSignal;
      let finishLater!: () => void;
      state.model.mockImplementationOnce(
        ({ signal }) =>
          new Promise((resolve) => {
            laterSignal = signal;
            finishLater = () => resolve({ text: 'later', model: 'test-model' });
            signal.addEventListener('abort', finishLater, { once: true });
          }),
      );
      const later = randomUUID();
      await authorize(supertest(server).post(`/session/${SESSION_ID}/prompt`))
        .send({ prompt, promptId: later, payloadDigest })
        .expect(202);
      await vi.waitFor(() => expect(state.model).toHaveBeenCalledTimes(2), {
        timeout: settleTimeoutMs(),
      });
      // 【補足】promptId を指定して取り消すヘルパー（対象を明示した targeted cancel）。
      const cancel = (promptId: unknown) =>
        authorize(supertest(server).post(`/session/${SESSION_ID}/cancel`)).send(
          {
            promptId,
          },
        );
      try {
        await cancel(PROMPT_ID).expect(204);
        expect(laterSignal.aborted).toBe(false);
        await cancel(randomUUID()).expect(409);
        await cancel(null).expect(400);
        expect(laterSignal.aborted).toBe(false);
        const status = await authorize(
          supertest(server).get(`/session/${SESSION_ID}/status`),
        ).expect(200);
        expect(status.body.hasActivePrompt).toBe(true);
        await cancel(later).expect(204);
        expect(laterSignal.aborted).toBe(true);
      } finally {
        finishLater();
      }
      // 【補足】アイドルになった後の取り消しは、どちらの ID でも 204（冪等）。
      await idle();
      await cancel(PROMPT_ID).expect(204);
      await cancel(later).expect(204);
      const saved = await LocalJsonlManagedSessionJournalStore.read({
        transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
        runtimeBaseDir: state.root,
        sessionKey: {
          tenantId: 'tenant',
          workspaceId: 'workspace',
          sessionId: SESSION_ID,
        },
      });
      // 【補足】ジャーナル上の取り消し対象。publicChildren のときは元ターン宛ての取り消しも記録される
      // （子エージェントのソース停止のため、と【推測】）が、どちらの場合も後のターン宛ては 1 件だけ。
      expect(
        saved.events
          .filter((event) => event.kind === 'cancel.requested')
          .map((event) => event.payload['target']),
      ).toEqual([
        ...(publicChildren ? [{ turnId: PROMPT_ID }] : []),
        { turnId: later },
      ]);
      expect(state.model).toHaveBeenCalledTimes(2);
      await authorize(
        supertest(server).post(`/session/${SESSION_ID}/detach`),
      ).expect(204);
    },
  );

  // 【補足】パークされた元のターン（モデル呼び出しの準備段階 LlmRequestPreparationError で停止）への targeted cancel は、
  // 409 hosted_turn_recovery_required で拒否し、中断も再実行も cancel.requested の記録もしないこと。
  // パークされたターンは回復手順（load による引き継ぎ）でのみ扱うため。
  it('refuses a targeted cancel for an original parked Turn without aborting or driving it', async () => {
    const f = await recoveryFileSession();
    state.model.mockRejectedValueOnce(new LlmRequestPreparationError('parked'));
    await f.submit();
    await f.idle();
    const response = await f
      .authorize(supertest(f.server).post(`/session/${SESSION_ID}/cancel`))
      .send({ promptId: PROMPT_ID })
      .expect(409);
    expect(response.body.code).toBe('hosted_turn_recovery_required');
    expect(state.model).toHaveBeenCalledOnce();
    const authority = f.resident.managed.authority;
    expect(
      authority
        .eventsInSequenceRange(1, authority.committedSequence)
        .filter((event) => event.kind === 'cancel.requested'),
    ).toEqual([]);
  });

  // 【補足】後の入力（later）がパークされている状態で、元のプロンプト（PROMPT_ID）を名指しした取り消し引き継ぎ load
  // （cancellationTakeover）が届いた場合、ID 不一致として 409 hosted_cancel_identity_mismatch で拒否し、
  // later のパーク状態・Runtime（acquire / warm / release）に一切触れないこと。
  // cold=true はセッションを閉じて別サーバーで load する（プロセス再起動相当）、false は常駐中のサーバーに load する。
  it.each([false, true])(
    'refuses a delayed original cancellation load for a later parked input (cold: %s)',
    async (cold) => {
      const f = await recoveryFileSession();
      await f.submit();
      await f.idle();
      const later = randomUUID();
      const prompt = [{ type: 'text', text: 'later parked input' }];
      state.model.mockRejectedValueOnce(
        new LlmRequestPreparationError('parked'),
      );
      await f
        .authorize(supertest(f.server).post(`/session/${SESSION_ID}/prompt`))
        .send({
          prompt,
          promptId: later,
          payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
        })
        .expect(202);
      await f.idle();
      // 【補足】later を回復対象のターンとし、その Runtime の後片付け義務（hosted.cleanup）を記録しておく。
      f.resident.recoveredTurn = later;
      await f.owe(later);
      f.resident.monitorWake?.close();
      if (cold) await f.resident.managed.close();
      // 【補足】ここまでの Broker 呼び出し記録を消し、load 中に呼ばれたかどうかだけを見る。
      const releases = vi.mocked(HostedWorkspaceBroker.prototype.release);
      releases.mockClear();
      vi.mocked(HostedWorkspaceBroker.prototype.acquire).mockClear();
      vi.mocked(HostedWorkspaceBroker.prototype.warm).mockClear();
      const server = cold ? await app(true) : f.server;
      const response = await headers(
        supertest(server).post(`/session/${SESSION_ID}/load`),
      )
        .send({
          managedSessionStore: store(),
          toolProfile: 'hosted-workspace-files/1',
          passiveManagedRuntimeRecovery: true,
          cancellationTakeover: true,
          cancellationPromptId: PROMPT_ID,
        })
        .expect(409);
      expect(response.body.code).toBe('hosted_cancel_identity_mismatch');
      // 【補足】拒否応答に回復メタ情報や clientId は含まれず、later の状態も Broker 呼び出しも変わらない。
      expect(
        response.body._meta?.['qwen.daemon.managedRuntimeRecovery'],
      ).toBeUndefined();
      expect(response.body.clientId).toBeUndefined();
      expect(f.resident.recoveredTurn).toBe(later);
      expect(releases).not.toHaveBeenCalled();
      expect(HostedWorkspaceBroker.prototype.acquire).not.toHaveBeenCalled();
      expect(HostedWorkspaceBroker.prototype.warm).not.toHaveBeenCalled();
      expect(state.model).toHaveBeenCalledTimes(2);
      const saved = await LocalJsonlManagedSessionJournalStore.read({
        transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
        runtimeBaseDir: state.root,
        sessionKey: {
          tenantId: 'tenant',
          workspaceId: 'workspace',
          sessionId: SESSION_ID,
        },
      });
      expect(
        saved.events.some(
          (event) =>
            event.kind === 'turn.settled' && event.payload['turnId'] === later,
        ),
      ).toBe(false);
    },
  );

  // 【補足】元のプロンプトがパークされ、その後ろにウェイク（ポンプ）所有の自動化入力がキューされている状態で、
  // 元プロンプト宛ての取り消し引き継ぎ load をすると、元プロンプトだけが cancelled で決着し、
  // 自動化入力（run レコード・Runtime）には一切触れないこと。
  it.each([false, true])(
    'settles only the original parked input when a later wake-owned input is queued (cold: %s)',
    async (cold) => {
      const f = await recoveryFileSession();
      state.model.mockRejectedValueOnce(
        new LlmRequestPreparationError('parked'),
      );
      await f.submit();
      await f.idle();
      f.resident.monitorWake?.close();
      const managed = f.resident.managed;
      const key = managed.authority.sessionHeader.sessionKey;
      // 【補足】同じセッションに自動化を定義・発火し、ポンプ所有の入力（source: AUTOMATION_INPUT_SOURCE）をキューに積む。
      const automations = new HostedAutomationSession(
        {
          authority: managed.authority,
          resources: managed.resources,
          sink: managed.sink,
        },
        key,
      );
      await automations.define({
        scheduleId: AUTOMATION_ID,
        operationId: randomUUID(),
        definition: automationDefinition,
      });
      const queued = await automations.fire({
        scheduleId: AUTOMATION_ID,
        definitionRevision: 1,
        occurrenceKey: AUTOMATION_SLOT,
        trigger: 'scheduled',
        firedAt: Date.now(),
      });
      const originalRun = managed.authority.extensionRecord(
        'automation_run',
        queued.run!.automationRunId,
      );
      expect(originalRun).toBeDefined();
      // 【補足】前提確認: 最後に受理された入力が自動化入力で、元プロンプトはまだ決着していない。
      const before = managed.authority.eventsInSequenceRange(
        1,
        managed.authority.committedSequence,
      );
      expect(
        before.findLast((event) => event.kind === 'input.accepted')?.payload,
      ).toMatchObject({
        turnId: queued.inputId,
        source: AUTOMATION_INPUT_SOURCE,
      });
      expect(
        before.some(
          (event) =>
            event.kind === 'turn.settled' &&
            event.payload['turnId'] === PROMPT_ID,
        ),
      ).toBe(false);
      // Observe this cancellation request separately from the independent queued-input pump.
      // この取り消し要求を、独立して動くキュー入力のポンプとは切り離して観察する。
      // 【補足】kick（ポンプ起動）が呼ばれたらスケジューラを閉じるだけにし、自動化入力が実行されないようにする。
      vi.spyOn(HostedMonitorWakeScheduler.prototype, 'kick').mockImplementation(
        function (this: HostedMonitorWakeScheduler) {
          this.close();
        },
      );
      if (cold) await managed.close();
      // 【補足】Broker 呼び出しの記録をリセットし、cancel（Runtime 実行の取り消し）はモックで成功扱いにする。
      const acquire = vi.mocked(HostedWorkspaceBroker.prototype.acquire);
      const warm = vi.mocked(HostedWorkspaceBroker.prototype.warm);
      const release = vi.mocked(HostedWorkspaceBroker.prototype.release);
      const cancel = vi
        .spyOn(HostedWorkspaceBroker.prototype, 'cancel')
        .mockResolvedValue();
      acquire.mockClear();
      warm.mockClear();
      release.mockClear();
      const server = cold ? await app(true) : f.server;
      const loaded = await headers(
        supertest(server).post(`/session/${SESSION_ID}/load`),
      )
        .send({
          managedSessionStore: store(),
          toolProfile: 'hosted-workspace-files/1',
          passiveManagedRuntimeRecovery: true,
          cancellationTakeover: true,
          cancellationPromptId: PROMPT_ID,
        })
        .expect(200);
      expect(
        loaded.body._meta?.['qwen.daemon.managedRuntimeRecovery'],
      ).toBeUndefined();
      // 【補足】cold の場合は新サーバーが作ったセッションを、そうでなければ常駐セッションを検査対象にする。
      const current = cold ? capturedWakeSession() : f.resident;
      current.monitorWake?.close();
      const authority = current.managed.authority;
      const after = authority.eventsInSequenceRange(
        1,
        authority.committedSequence,
      );
      // 【補足】決着は元プロンプトの cancelled 1 件だけ。自動化入力への cancel.requested は無く、run レコードは不変。
      // モデル呼び出しは最初の 1 回のみ、Broker の cancel も呼ばれず、自動化入力用の Runtime セッション ID で
      // acquire / warm / release されていないことを確認する。
      expect(
        after
          .filter((event) => event.kind === 'turn.settled')
          .map((event) => ({
            turnId: event.payload['turnId'],
            outcome: event.payload['outcome'],
          })),
      ).toEqual([{ turnId: PROMPT_ID, outcome: 'cancelled' }]);
      expect(
        after.some(
          (event) =>
            event.kind === 'cancel.requested' &&
            (event.payload['target'] as { turnId?: string } | undefined)
              ?.turnId === queued.inputId,
        ),
      ).toBe(false);
      expect(
        authority.extensionRecord(
          'automation_run',
          queued.run!.automationRunId,
        ),
      ).toEqual(originalRun);
      expect(state.model).toHaveBeenCalledOnce();
      expect(state.model.mock.calls[0]?.[0].promptId).toBe(PROMPT_ID);
      expect(cancel).not.toHaveBeenCalled();
      for (const broker of [
        ...acquire.mock.contexts,
        ...warm.mock.contexts,
        ...release.mock.contexts,
      ]) {
        expect((broker as HostedWorkspaceBroker).runtimeSessionId).not.toBe(
          hostedRuntimeSessionId(queued.inputId),
        );
      }
      await headers(supertest(server).post(`/session/${SESSION_ID}/detach`))
        .set('X-Qwen-Client-Id', loaded.body.clientId)
        .expect(204);
    },
  );

  // 【補足】取り消し引き継ぎ load が決着処理を await している間、ロードゲート（hooksBusy）を保持し続け、
  // その間の新規プロンプトを 409 hosted_hook_operation_active で拒否すること。決着後（失敗時も）はゲートを解放すること。
  // failSettlement=true では決着に必要な認可読み取りを失敗させ、load は 409、ターンは未決着のままになる。
  it.each([false, true])(
    'holds the original cancellation load gate across its await and releases it after settlement (failure: %s)',
    async (failSettlement) => {
      const f = await recoveryFileSession();
      state.model.mockRejectedValueOnce(
        new LlmRequestPreparationError('parked'),
      );
      await f.submit();
      await f.idle();
      // 【補足】harnessRunAuthorization を 1 回だけ差し替え、呼ばれたこと（entered）を通知してから gate 解放まで待たせる。
      const original =
        f.resident.managed.authority.harnessRunAuthorization.bind(
          f.resident.managed.authority,
        );
      let entered!: () => void;
      let release!: () => void;
      const entering = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const authorization = vi
        .spyOn(f.resident.managed.authority, 'harnessRunAuthorization')
        .mockImplementationOnce(async () => {
          entered();
          await gate;
          return original();
        });
      if (failSettlement)
        authorization.mockRejectedValueOnce(new Error('settle unavailable'));
      // 【補足】load を開始する（await しない）。決着処理の途中で止まっている間に検査する。
      const loading = headers(
        supertest(f.server).post(`/session/${SESSION_ID}/load`),
      )
        .send({
          managedSessionStore: store(),
          toolProfile: 'hosted-workspace-files/1',
          passiveManagedRuntimeRecovery: true,
          cancellationTakeover: true,
          cancellationPromptId: PROMPT_ID,
        })
        .then((response) => response);
      try {
        await entering;
        expect(f.resident.hooksBusy).toBe(true);
        // 【補足】成功ケースでは、決着待ちの間に cancelled のターン結果レコードを書き込み、ブロックを外しておく
        // （決着処理が進む状態を模擬）。それでもゲートは保持されたままであることを下で確認する。
        if (!failSettlement) {
          await f.resident.managed.sink.write({
            uuid: randomUUID(),
            parentUuid: null,
            sessionId: SESSION_ID,
            timestamp: new Date().toISOString(),
            type: 'system',
            subtype: 'turn_result',
            cwd: state.root,
            version: 'hosted-harness/1',
            daemonPromptId: PROMPT_ID,
            systemPayload: {
              promptId: PROMPT_ID,
              state: 'cancelled',
              stopReason: 'cancelled',
              endedAt: Date.now(),
            },
          } as ChatRecord);
          f.resident.blocked = false;
        }
        const prompt = [{ type: 'text', text: 'must wait for original load' }];
        const rejected = await f
          .authorize(supertest(f.server).post(`/session/${SESSION_ID}/prompt`))
          .send({
            prompt,
            promptId: randomUUID(),
            payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
          })
          .expect(409);
        expect(rejected.body.code).toBe('hosted_hook_operation_active');
        expect(state.model).toHaveBeenCalledOnce();
      } finally {
        release();
      }
      // 【補足】ゲートを解放した後: load は成功 200 / 失敗 409、いずれでも hooksBusy は false に戻る。
      const loaded = await loading;
      expect(loaded.status).toBe(failSettlement ? 409 : 200);
      expect(f.resident.hooksBusy).toBe(false);
      expect(state.model).toHaveBeenCalledOnce();
      const events = f.resident.managed.authority.eventsInSequenceRange(
        1,
        f.resident.managed.authority.committedSequence,
      );
      expect(
        events.some(
          (event) =>
            event.kind === 'turn.settled' &&
            event.payload['turnId'] === PROMPT_ID,
        ),
      ).toBe(!failSettlement);
      // 【補足】成功時はその後の新しいプロンプトが普通に受理・実行される。
      if (!failSettlement) {
        const prompt = [{ type: 'text', text: 'after original load' }];
        await f
          .authorize(supertest(f.server).post(`/session/${SESSION_ID}/prompt`))
          .send({
            prompt,
            promptId: randomUUID(),
            payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
          })
          .expect(202);
        await f.idle();
        expect(state.model).toHaveBeenCalledTimes(2);
      }
    },
  );

  // 【補足】再起動後の取り消し引き継ぎ load で、元の入力が既に終端（決着済み）だった場合は、
  // 後片付け専用のアタッチ（recoveryCleanupOnly: true）だけを行い、Runtime の取得・調停・ポンプ起動をしないこと。
  it('uses only cleanup attachment when the original cancellation load finds a terminal input after restart', async () => {
    const f = await recoveryFileSession();
    await f.submit();
    await f.idle();
    // 【補足】Runtime の後片付け義務を記録してからセッションを閉じる（プロセス停止相当）。
    await f.owe();
    f.resident.monitorWake?.close();
    await f.resident.managed.close();
    vi.mocked(HostedWorkspaceBroker.prototype.acquire).mockClear();
    vi.mocked(HostedWorkspaceBroker.prototype.warm).mockClear();
    neverStartedReconcile.fn.mockClear();
    // 【補足】ポンプ起動（kick）が呼ばれないことを観察するためのスパイ。
    const kick = vi.spyOn(HostedMonitorWakeScheduler.prototype, 'kick');
    kick.mockClear();
    const server = await app(true);
    const loaded = await headers(
      supertest(server).post(`/session/${SESSION_ID}/load`),
    )
      .send({
        managedSessionStore: store(),
        toolProfile: 'hosted-workspace-files/1',
        passiveManagedRuntimeRecovery: true,
        cancellationTakeover: true,
        cancellationPromptId: PROMPT_ID,
      })
      .expect(200);
    expect(loaded.body.recoveryCleanupOnly).toBe(true);
    expect(
      loaded.body._meta?.['qwen.daemon.managedRuntimeRecovery'],
    ).toBeUndefined();
    expect(HostedWorkspaceBroker.prototype.acquire).not.toHaveBeenCalled();
    expect(HostedWorkspaceBroker.prototype.warm).not.toHaveBeenCalled();
    expect(neverStartedReconcile.fn).not.toHaveBeenCalled();
    expect(kick).not.toHaveBeenCalled();
    expect(state.model).toHaveBeenCalledOnce();
    await headers(supertest(server).post(`/session/${SESSION_ID}/detach`))
      .set('X-Qwen-Client-Id', loaded.body.clientId)
      .expect(204);
  });

  // 【補足】回復ルート（cancel / continue）と、その再送の状態（admitted: 受付済みの記録あり / settled: 記録なし＝決着済み）の組み合わせ。
  const recoveryReplayCases = [
    ['cancel', 'admitted'],
    ['cancel', 'settled'],
    ['continue', 'admitted'],
    ['continue', 'settled'],
  ] as const;

  // 【補足】元プロンプトの回復指示（managed-runtime/cancel|continue）が再送（replay）されたとき、
  // その間にパークされた後の入力（later）と、later が保持している Runtime リースに一切影響しないこと。
  it.each(recoveryReplayCases)(
    'keeps a later parked input and its held Runtime untouched by an original %s %s replay',
    async (route, replay) => {
      const f = await recoveryFileSession();
      await f.submit();
      await f.idle();
      f.resident.monitorWake?.close();
      const authority = f.resident.managed.authority;
      const checkpointId = 'original-checkpoint';
      const activationId = 'original-activation';
      // 【補足】admitted: 元の回復要求を受付済みとして記録しておく / settled: 記録を消して決着済み扱いにする。
      if (replay === 'admitted')
        f.resident.admissions.set(PROMPT_ID, {
          digest: `recovery:${checkpointId}:${activationId}`,
          lastEventId: authority.committedSequence,
        });
      else f.resident.admissions.delete(PROMPT_ID);
      // 【補足】後の入力 later をジャーナルへ直接投入する（ユーザープロンプト由来の入力として）。
      const later = randomUUID();
      const bytes = Buffer.from(
        JSON.stringify([{ type: 'text', text: 'later' }]),
      );
      await authority.submitInput(
        {
          operation: 'submitInput',
          commandId: later,
          sessionKey: authority.sessionHeader.sessionKey,
          contentDigest: createHash('sha256').update(bytes).digest('hex'),
        },
        {
          inputId: later,
          turnId: later,
          source: 'hosted-harness',
          contentRef: await f.resident.managed.resources.publish(
            'managed-input',
            bytes,
          ),
          admissionRef: await f.resident.managed.resources.publish(
            'managed-admission',
            Buffer.from('{}'),
          ),
          deadline: null,
          wakeReason: 'input',
        },
      );
      // 【補足】later が Runtime リースを保持し、終端ルートによる後片付け義務を負っている状態にする。
      const lease = {
        promptId: later,
        runtimeSessionId: hostedRuntimeSessionId(later),
      };
      f.resident.recoveredTurn = later;
      f.resident.runtimeLeaseHeld = lease;
      f.resident.runtimeLeaseOwedByTerminalRoute = true;
      const before = authority.eventsInSequenceRange(
        1,
        authority.committedSequence,
      );
      expect(before.some((event) => event.kind === 'hosted.cleanup')).toBe(
        false,
      );
      const release = vi.mocked(HostedWorkspaceBroker.prototype.release);
      release.mockClear();
      // 【補足】元プロンプト（PROMPT_ID）宛ての回復指示を送る。応答は受理（accepted: true）だが、何も変えてはならない。
      const response = await f
        .authorize(
          supertest(f.server).post(
            `/session/${SESSION_ID}/managed-runtime/${route}`,
          ),
        )
        .send({ promptId: PROMPT_ID, checkpointId, activationId })
        .expect(200);
      expect(response.body).toMatchObject({
        accepted: true,
        promptId: PROMPT_ID,
      });
      // 【補足】setImmediate を 2 回待ち、非同期で走りうる後片付けにイベントループを譲ってから確認する。
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
      // 【補足】release は呼ばれず、later のリース・後片付け義務・回復対象は不変、ジャーナルにも新しいイベントが無い。
      expect(release).not.toHaveBeenCalled();
      expect(f.resident.runtimeLeaseHeld).toBe(lease);
      expect(f.resident.runtimeLeaseOwedByTerminalRoute).toBe(true);
      expect(f.resident.recoveredTurn).toBe(later);
      expect(
        authority.eventsInSequenceRange(1, authority.committedSequence),
      ).toEqual(before);
      expect(
        before.some(
          (event) =>
            event.kind === 'turn.settled' &&
            event.payload['turnId'] === PROMPT_ID,
        ),
      ).toBe(true);
      expect(
        before.some(
          (event) =>
            event.kind === 'turn.settled' && event.payload['turnId'] === later,
        ),
      ).toBe(false);
      expect(state.model).toHaveBeenCalledOnce();
    },
  );

  // 【補足】元プロンプト自身が保持する Runtime の後片付けが失敗した場合、回復指示の再送で
  // 「その元の Runtime の解放だけ」が再試行され、成功するとリースが外れること。
  it.each(recoveryReplayCases)(
    'retries only the original held Runtime cleanup on its %s %s replay',
    async (route, replay) => {
      const f = await recoveryFileSession();
      await f.submit();
      await f.idle();
      f.resident.monitorWake?.close();
      const authority = f.resident.managed.authority;
      const checkpointId = 'original-checkpoint';
      const activationId = 'original-activation';
      if (replay === 'admitted')
        f.resident.admissions.set(PROMPT_ID, {
          digest: `recovery:${checkpointId}:${activationId}`,
          lastEventId: authority.committedSequence,
        });
      else f.resident.admissions.delete(PROMPT_ID);
      // 【補足】今回は元プロンプト自身が Runtime リースを保持している。
      const lease = {
        promptId: PROMPT_ID,
        runtimeSessionId: hostedRuntimeSessionId(PROMPT_ID),
      };
      f.resident.runtimeLeaseHeld = lease;
      f.resident.runtimeLeaseOwedByTerminalRoute = true;
      // 【補足】最初の release は失敗させる（元 Runtime への返却が一時的に不可）。
      const release = vi.mocked(HostedWorkspaceBroker.prototype.release);
      release.mockClear();
      release.mockRejectedValueOnce(
        new Error('original handback is unavailable'),
      );
      const send = () =>
        f
          .authorize(
            supertest(f.server).post(
              `/session/${SESSION_ID}/managed-runtime/${route}`,
            ),
          )
          .send({ promptId: PROMPT_ID, checkpointId, activationId })
          .expect(200);
      // 【補足】1 回目: release が失敗し、リースと後片付け義務は残る。
      await send();
      await vi.waitFor(() => expect(release).toHaveBeenCalledTimes(1));
      expect(f.resident.runtimeLeaseHeld).toBe(lease);
      expect(f.resident.runtimeLeaseOwedByTerminalRoute).toBe(true);
      // 【補足】2 回目: release が成功し、リースが外れる。どちらの release も元の Runtime セッション ID 宛て。
      await send();
      await vi.waitFor(() =>
        expect(f.resident.runtimeLeaseHeld).toBeUndefined(),
      );
      expect(f.resident.runtimeLeaseOwedByTerminalRoute).toBe(false);
      expect(release).toHaveBeenCalledTimes(2);
      expect(
        release.mock.contexts.map(
          (broker) => (broker as HostedWorkspaceBroker).runtimeSessionId,
        ),
      ).toEqual([lease.runtimeSessionId, lease.runtimeSessionId]);
      expect(state.model).toHaveBeenCalledOnce();
    },
  );
});
