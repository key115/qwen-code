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
  domainEnablement,
  headers,
  hookPin,
  settleTimeoutMs,
  state,
  store,
  useHostedTextSession,
} from './hosted-harness-session.test-helper.js';
import {
  capturedWakeSession,
  mockBrokerBroker,
  prewriteMonitorSession,
  recoveryFileSession,
} from './hosted-harness-session-wake.test-helper.js';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import supertest from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { LocalJsonlManagedSessionJournalStore } from '@qwen-code/qwen-code-core/managed-runtime/local-jsonl-managed-session-journal-store.js';
import { ManagedSessionStoreHttpError } from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';
import { openManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { submitPrEventInput } from './hosted-pr-watch-session.js';
import { PR_EVENT_INPUT_SOURCE } from '@qwen-code/qwen-code-core/managed-runtime/managed-pr-watch-operations.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import { readHostedClassifierUserText } from './hosted-harness-session.js';
import { HostedWorkspaceBroker } from './hosted-workspace-broker.js';
import { HostedMonitorWakeScheduler } from './hosted-monitor-wake.js';

// 【補足】このファイルの役割: Hosted Harness セッション（hosted-harness-session.ts の
// registerHostedHarnessSessionRoutes が登録する HTTP ルート群）のうち、「予約された起床（scheduled wake）」
// まわりの振る舞いを supertest で HTTP 越しに検証する。対象となる入力（input）は次の 3 種類:
//   - Monitor 通知（バックグラウンド監視が発火したときのターン）
//   - loop wakeup（/loop や cron_create / loop_wakeup ツールが予約する定期ティック、source='loop'）
//   - pr_event（PR 監視が CI 失敗などを検知して投入する入力、source=PR_EVENT_INPUT_SOURCE）
// これらはセッションジャーナル（journal、JSONL 形式のイベントログ）に「input.accepted」として先に書かれ、
// ウェイクポンプ（wake pump、hosted-monitor-wake.ts の HostedMonitorWakeScheduler）が期限（notBefore）
// 到来後に通常ターンとして実行する。テストは主に次を確かめる:
//   1. セッション close / v2 lifecycle の close で未実行の入力が session_closing として清算（settle）されること
//   2. 期限到来の入力がポンプ経由で実行され、未到来なら延期されること
//   3. アイドル停止（suspend）・コンテキスト圧縮（compaction）との相互作用
//   4. pr_event 投入ルート（/channels/operations）がポンプの有無で正しく受理・拒否・保留すること
// 共通の準備は hosted-harness-session.test-helper.ts / hosted-harness-session-wake.test-helper.ts にある。
// 【補足】describe 名は他の hosted-harness-session.*.test.ts と共通（元は 1 ファイルだったものを分割したため）【推測】。
describe('Hosted Harness no-tool session', () => {
  // 【補足】beforeEach で一時ディレクトリ・モック状態（state）を初期化し、afterEach でセッション削除と
  // モック復元を行うフックを登録する（test-helper の useHostedTextSession）。
  useHostedTextSession();

  // 【補足】detach（クライアントの切り離し）が認可チェックの失敗（ネットワーク障害 / 書き込み権限の競合 409）で
  // 拒否された場合、セッションはまだ生きているので Monitor のウェイクスケジューラを閉じてはいけない、という検証。
  // 誤って閉じると、セッションは残るのに予約された起床が二度と発火しなくなる。
  // 手順: 1回目の detach を 503 で失敗させる → close も Broker の release も呼ばれていない →
  // status は 200 のまま → 2回目の detach が成功(204)して初めて close が 1 回呼ばれ、status は 404 になる。
  // 【補足】it.each は Java の JUnit @ParameterizedTest に近く、配列の各要素を cause として同じテストを回す。
  it.each([
    new TypeError('network timeout'),
    new ManagedSessionStoreHttpError(
      409,
      'managed_session_writer_conflict',
      'Writer fenced',
    ),
  ])(
    'keeps the Monitor wake scheduler after refused detach: %s',
    async (cause) => {
      mockBrokerBroker();
      // 【補足】spyOn は本物の close を呼びつつ呼び出し回数を記録する（mockImplementation していないため）。
      const closeWake = vi.spyOn(HostedMonitorWakeScheduler.prototype, 'close');
      const server = await app(true);
      const created = await headers(supertest(server).post('/session'))
        .send({
          sessionId: SESSION_ID,
          sessionScope: 'thread',
          managedSessionStore: store(),
          toolProfile: 'hosted-workspace-shell/1',
          captureBytes: 1024 * 1024,
        })
        .expect(200);
      const authorize = (request: supertest.Test) =>
        headers(request).set(
          'X-Qwen-Client-Id',
          created.body.clientId as string,
        );
      // 【補足】次の 1 回だけ通常操作の認可（モック）を cause で失敗させる。
      state.authorizeOrdinary.mockRejectedValueOnce(cause);
      await authorize(supertest(server).post(`/session/${SESSION_ID}/detach`))
        .send({})
        .expect(503);
      expect(closeWake).not.toHaveBeenCalled();
      expect(HostedWorkspaceBroker.prototype.release).not.toHaveBeenCalled();
      await authorize(
        supertest(server).get(`/session/${SESSION_ID}/status`),
      ).expect(200);
      await authorize(supertest(server).post(`/session/${SESSION_ID}/detach`))
        .send({})
        .expect(204);
      expect(closeWake).toHaveBeenCalledOnce();
      await authorize(
        supertest(server).get(`/session/${SESSION_ID}/status`),
      ).expect(404);
    },
  );

  // 【補足】ジャーナルに未清算の Monitor 通知ターンが残っている状態でセッションをロードし（recoveryRequired=true）、
  // DELETE でセッションを閉じると、そのターンが outcome='cancelled' / stopReason='session_closing' で
  // ちょうど 1 回 turn.settled として記録されることを確認する。清算されないと次回ロード時に古い通知が
  // 実行されたり、ワークスペースの close/delete が保留中の入力に阻まれたりする。
  it('settles a pending Monitor notification as session_closing when the Session closes', async () => {
    domainEnablement.monitorRun = true;
    const notificationTurnId = await prewriteMonitorSession();
    mockBrokerBroker();
    const server = await app(true);
    const loaded = await headers(
      supertest(server).post(`/session/${SESSION_ID}/load`),
    ).send({ managedSessionStore: store() });
    expect(loaded.status).toBe(200);
    expect(loaded.body.recoveryRequired).toBe(true);
    expect(
      (await headers(supertest(server).delete(`/session/${SESSION_ID}`)))
        .status,
    ).toBe(204);
    const journal = await LocalJsonlManagedSessionJournalStore.read({
      transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
      runtimeBaseDir: state.root,
      sessionKey: {
        tenantId: 'tenant',
        workspaceId: 'workspace',
        sessionId: SESSION_ID,
      },
    });
    const settled = journal.events.filter(
      (event) =>
        event.kind === 'turn.settled' &&
        event.payload['turnId'] === notificationTurnId,
    );
    expect(settled).toHaveLength(1);
    expect(settled[0]!.payload).toMatchObject({
      outcome: 'cancelled',
      stopReason: 'session_closing',
    });
    expect(
      (
        await headers(
          supertest(server).get(`/session/${SESSION_ID}/status`),
        ).set('X-Qwen-Client-Id', loaded.body.clientId as string)
      ).status,
    ).toBe(404);
  });

  // 【補足】loop wakeup 版の close 清算テスト。HTTP サーバーを立てる前に openManagedSession で
  // ジャーナルへ直接 1 時間後が期限（notBefore）の loop 入力を書き込み（事前状態の作成）、
  // その後サーバーでロード → DELETE し、清算イベントを検査する。
  it('settles a pending loop wakeup as session_closing when the Session closes', async () => {
    // 【補足】sessionKey はテナント / ワークスペース / セッションの 3 つ組でセッションを一意に識別する。
    const key = {
      tenantId: 'tenant',
      workspaceId: 'workspace',
      sessionId: SESSION_ID,
    };
    const resources = LocalManagedSessionResourceStore.create({
      runtimeBaseDir: state.root,
      sessionKey: key,
    });
    const managed = await openManagedSession({
      runtimeBaseDir: state.root,
      transcriptPath: '',
      sessionId: SESSION_ID,
      sessionKey: key,
      cwd: state.root,
      version: 'hosted-harness/1',
      workerId: BOOT_ID,
      activationLeaseDurationMs: 60_000,
      journalStore: new LocalJsonlManagedSessionJournalStore({
        runtimeBaseDir: state.root,
        sessionId: SESSION_ID,
        transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
      }),
      resourceStore: resources,
      create: {
        definitionRef: await resources.publish(
          'managed-definition',
          Buffer.from(
            JSON.stringify({
              engine: 'managed',
              sessionId: SESSION_ID,
              toolProfile: 'hosted-workspace-shell/1',
              hookCatalog: hookPin,
            }),
          ),
        ),
        rootSnapshotRef: await resources.publish(
          'managed-root',
          Buffer.from(JSON.stringify({ cwd: state.root })),
        ),
        createdBy: 'hosted-harness',
      },
    });
    const loopTurnId = 'loop:wakeup-close-1';
    try {
      // A not-yet-due wakeup: the pump defers it, so only the close may
      // settle it. Without the loop source in the close lists it would
      // survive the DELETE and fire after reload.
      //
      // 日本語
      // まだ期限が来ていない wakeup: ポンプはこれを延期するので、清算できるのは close だけである。
      // close 時の清算対象ソース一覧に loop が含まれていないと、DELETE 後も生き残り、
      // 再ロード後に発火してしまう。
      // 【補足】submitInput の第 1 引数はコマンド（冪等性のための commandId と内容ダイジェスト）、
      // 第 2 引数は入力本体。contentRef / admissionRef はリソースストアに保存した本文・受理情報への参照。
      await managed.authority.submitInput(
        {
          operation: 'submitInput',
          commandId: loopTurnId,
          sessionKey: key,
          contentDigest: 'a'.repeat(64),
        },
        {
          inputId: loopTurnId,
          turnId: loopTurnId,
          source: 'loop',
          contentRef: await managed.resources.publish(
            'managed-input',
            Buffer.from(JSON.stringify({ text: '/loop tick' }), 'utf8'),
          ),
          admissionRef: await managed.resources.publish(
            'managed-admission',
            Buffer.from('{}', 'utf8'),
          ),
          deadline: null,
          wakeReason: 'input',
          notBefore: Date.now() + 3_600_000,
        },
      );
    } finally {
      // 【補足】事前書き込み用のハンドルを閉じ、書き込みロック（writer リース）を解放してからサーバーに渡す。
      await managed.close().catch(() => undefined);
    }
    mockBrokerBroker();
    const server = await app(true);
    const loaded = await headers(
      supertest(server).post(`/session/${SESSION_ID}/load`),
    ).send({ managedSessionStore: store() });
    expect(loaded.status).toBe(200);
    expect(
      (await headers(supertest(server).delete(`/session/${SESSION_ID}`)))
        .status,
    ).toBe(204);
    const journal = await LocalJsonlManagedSessionJournalStore.read({
      transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
      runtimeBaseDir: state.root,
      sessionKey: key,
    });
    const settled = journal.events.filter(
      (event) =>
        event.kind === 'turn.settled' && event.payload['turnId'] === loopTurnId,
    );
    expect(settled).toHaveLength(1);
    expect(settled[0]!.payload).toMatchObject({
      outcome: 'cancelled',
      stopReason: 'session_closing',
    });
  });

  // 【補足】同じ検証を lifecycle プロトコル v2 の経路で行う。v2 では DELETE ではなく
  // POST /session/:id/lifecycle に phase='settle_resources'（副作用を伴わない close 段階）を送って
  // 資源を清算し、最後に detach する。lifecycleAuthority（operationId + claimGeneration）は
  // コントロールプレーンがこの操作を行う権限を持つことを示す値で、load 時と同じものを渡す必要がある。
  it('settles a pending loop wakeup in the v2 lifecycle non-effects close', async () => {
    const key = {
      tenantId: 'tenant',
      workspaceId: 'workspace',
      sessionId: SESSION_ID,
    };
    const resources = LocalManagedSessionResourceStore.create({
      runtimeBaseDir: state.root,
      sessionKey: key,
    });
    const managed = await openManagedSession({
      runtimeBaseDir: state.root,
      transcriptPath: '',
      sessionId: SESSION_ID,
      sessionKey: key,
      cwd: state.root,
      version: 'hosted-harness/1',
      workerId: BOOT_ID,
      activationLeaseDurationMs: 60_000,
      journalStore: new LocalJsonlManagedSessionJournalStore({
        runtimeBaseDir: state.root,
        sessionId: SESSION_ID,
        transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
      }),
      resourceStore: resources,
      create: {
        definitionRef: await resources.publish(
          'managed-definition',
          Buffer.from(
            JSON.stringify({
              engine: 'managed',
              sessionId: SESSION_ID,
              toolProfile: 'hosted-workspace-shell/1',
              hookCatalog: hookPin,
            }),
          ),
        ),
        rootSnapshotRef: await resources.publish(
          'managed-root',
          Buffer.from(JSON.stringify({ cwd: state.root })),
        ),
        createdBy: 'hosted-harness',
      },
    });
    const loopTurnId = 'loop:wakeup-v2-close-1';
    try {
      await managed.authority.submitInput(
        {
          operation: 'submitInput',
          commandId: loopTurnId,
          sessionKey: key,
          contentDigest: 'a'.repeat(64),
        },
        {
          inputId: loopTurnId,
          turnId: loopTurnId,
          source: 'loop',
          contentRef: await managed.resources.publish(
            'managed-input',
            Buffer.from(JSON.stringify({ text: '/loop tick' }), 'utf8'),
          ),
          admissionRef: await managed.resources.publish(
            'managed-admission',
            Buffer.from('{}', 'utf8'),
          ),
          deadline: null,
          wakeReason: 'input',
          notBefore: Date.now() + 3_600_000,
        },
      );
    } finally {
      await managed.close().catch(() => undefined);
    }
    mockBrokerBroker();
    const server = await app(true);
    const authority = { operationId: 'v2-close-loop', claimGeneration: 1 };
    const loaded = await headers(
      supertest(server).post(`/session/${SESSION_ID}/load`),
    ).send({
      managedSessionStore: store(),
      toolProfile: 'hosted-workspace-shell/1',
      lifecycleProtocolVersion: 2,
      lifecycleAuthority: authority,
    });
    expect(loaded.status).toBe(200);
    const cleanup = (request: supertest.Test) =>
      headers(request).set('X-Qwen-Client-Id', loaded.body.clientId as string);
    // The non-effects close phase must settle the parked loop wakeup; without
    // LOOP_INPUT_SOURCE in that phase's source list it survives the close.
    // 副作用なし close 段階は、待機中の loop wakeup を清算しなければならない。その段階の
    // ソース一覧に LOOP_INPUT_SOURCE がないと、close 後も生き残ってしまう。
    await cleanup(supertest(server).post(`/session/${SESSION_ID}/lifecycle`))
      .send({
        protocolVersion: 2,
        phase: 'settle_resources',
        kind: 'close',
        toolProfile: 'hosted-workspace-shell/1',
        sessionKey: key,
        authority,
      })
      .expect(200);
    const journal = await LocalJsonlManagedSessionJournalStore.read({
      transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
      runtimeBaseDir: state.root,
      sessionKey: key,
    });
    const settled = journal.events.filter(
      (event) =>
        event.kind === 'turn.settled' && event.payload['turnId'] === loopTurnId,
    );
    expect(settled).toHaveLength(1);
    expect(settled[0]!.payload).toMatchObject({
      outcome: 'cancelled',
      stopReason: 'session_closing',
    });
    await cleanup(supertest(server).post(`/session/${SESSION_ID}/detach`))
      .send({ authority })
      .expect(204);
  });

  it('settles a pending pr_event input as session_closing when the Session closes', async () => {
    // R2-2: a not-yet-due pr_event input the pump deferred. Without
    // PR_EVENT_INPUT_SOURCE in DELETE's settle source list it survives the
    // close and fires after reload, pinning Workspace close/delete.
    //
    // 日本語
    // R2-2（レビュー指摘番号）: ポンプが延期した、まだ期限前の pr_event 入力。DELETE 時の清算対象
    // ソース一覧に PR_EVENT_INPUT_SOURCE がないと close 後も生き残って再ロード後に発火し、
    // ワークスペースの close/delete を足止めする（pin する）。
    // 【補足】inputId は「prw-<64 桁の 16 進ダイジェスト>:input」形式（PR 監視入力の ID 形式を模したもの）。
    const inputId = `prw-${'e'.repeat(64)}:input`;
    await prewritePrEventInput(inputId, Date.now() + 3_600_000);
    mockBrokerBroker();
    const server = await app(true);
    const loaded = await headers(
      supertest(server).post(`/session/${SESSION_ID}/load`),
    ).send({ managedSessionStore: store() });
    expect(loaded.status).toBe(200);
    expect(
      (await headers(supertest(server).delete(`/session/${SESSION_ID}`)))
        .status,
    ).toBe(204);
    const journal = await LocalJsonlManagedSessionJournalStore.read({
      transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
      runtimeBaseDir: state.root,
      sessionKey: {
        tenantId: 'tenant',
        workspaceId: 'workspace',
        sessionId: SESSION_ID,
      },
    });
    const settled = journal.events.filter(
      (event) =>
        event.kind === 'turn.settled' && event.payload['turnId'] === inputId,
    );
    expect(settled).toHaveLength(1);
    expect(settled[0]!.payload).toMatchObject({
      outcome: 'cancelled',
      stopReason: 'session_closing',
    });
    // Settled model-free: the close spoke for an input that never ran.
    // モデルを呼ばずに清算されている: 一度も実行されなかった入力について close が結果を代弁した。
    expect(state.model).not.toHaveBeenCalled();
  });

  it('settles a pending pr_event input in the v2 lifecycle non-effects close', async () => {
    // R2-2, second arm: the settle_resources phase carries its own source
    // list. Without PR_EVENT_INPUT_SOURCE there the input survives the
    // non-effects close exactly as it would survive DELETE.
    //
    // 日本語
    // R2-2 のもう一方の経路: settle_resources 段階は独自の清算対象ソース一覧を持つ。
    // そこに PR_EVENT_INPUT_SOURCE がないと、DELETE の場合と同じく入力が副作用なし close を生き延びる。
    const inputId = `prw-${'f'.repeat(64)}:input`;
    await prewritePrEventInput(inputId, Date.now() + 3_600_000);
    mockBrokerBroker();
    const server = await app(true);
    const key = {
      tenantId: 'tenant',
      workspaceId: 'workspace',
      sessionId: SESSION_ID,
    };
    const authority = { operationId: 'v2-close-pr-event', claimGeneration: 1 };
    const loaded = await headers(
      supertest(server).post(`/session/${SESSION_ID}/load`),
    ).send({
      managedSessionStore: store(),
      toolProfile: 'hosted-workspace-shell/1',
      lifecycleProtocolVersion: 2,
      lifecycleAuthority: authority,
    });
    expect(loaded.status).toBe(200);
    const cleanup = (request: supertest.Test) =>
      headers(request).set('X-Qwen-Client-Id', loaded.body.clientId as string);
    await cleanup(supertest(server).post(`/session/${SESSION_ID}/lifecycle`))
      .send({
        protocolVersion: 2,
        phase: 'settle_resources',
        kind: 'close',
        toolProfile: 'hosted-workspace-shell/1',
        sessionKey: key,
        authority,
      })
      .expect(200);
    const journal = await LocalJsonlManagedSessionJournalStore.read({
      transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
      runtimeBaseDir: state.root,
      sessionKey: key,
    });
    const settled = journal.events.filter(
      (event) =>
        event.kind === 'turn.settled' && event.payload['turnId'] === inputId,
    );
    expect(settled).toHaveLength(1);
    expect(settled[0]!.payload).toMatchObject({
      outcome: 'cancelled',
      stopReason: 'session_closing',
    });
    expect(state.model).not.toHaveBeenCalled();
    await cleanup(supertest(server).post(`/session/${SESSION_ID}/detach`))
      .send({ authority })
      .expect(204);
  });

  // 【補足】ツールプロファイル hosted-workspace-shell/3（公開サブエージェント publicChildAgentsVersion と
  // 承認モード選択 approvalSelection に対応する版）でセッション作成・再ロード・プロンプト投入が受理されることを確認する。
  it('admits a shell/3 Session with public children and approval selection', async () => {
    mockBrokerBroker();
    const server = await app(true);
    const created = await headers(supertest(server).post('/session'))
      .send({
        sessionId: SESSION_ID,
        sessionScope: 'thread',
        managedSessionStore: store(),
        toolProfile: 'hosted-workspace-shell/3',
        approvalMode: 'default',
        publicChildAgentsVersion: 1,
      })
      .expect(200);
    const authorize = (request: supertest.Test) =>
      headers(request).set('X-Qwen-Client-Id', created.body.clientId);
    // A load with the same public-child profile must reattach, not refuse the
    // profile the control plane admitted.
    // 同じ public-child プロファイルでの load は再接続（reattach）されるべきで、コントロールプレーンが
    // 受理済みのプロファイルを拒否してはならない。
    const attached = await headers(
      supertest(server).post(`/session/${SESSION_ID}/load`),
    )
      .send({
        managedSessionStore: store(),
        toolProfile: 'hosted-workspace-shell/3',
        publicChildAgentsVersion: 1,
        passiveManagedRuntimeRecovery: true,
      })
      .expect(200);
    expect(attached.body.clientId).toBe(created.body.clientId);
    // A prompt carrying approval selection is admitted on shell/3.
    // shell/3 では承認モード選択（approval selection）付きのプロンプトが受理される。
    // 【補足】payloadDigest はプロンプト本文の SHA-256。サーバー側で再計算して改ざん・取り違えを検出する。
    // 202 Accepted はターンが非同期に開始されたことを表す。
    const prompt = [{ type: 'text', text: 'plan this' }];
    await authorize(supertest(server).post(`/session/${SESSION_ID}/prompt`))
      .send({
        prompt,
        promptId: PROMPT_ID,
        payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
        approvalSelection: { mode: 'yolo', revision: 1 },
      })
      .expect(202);
  });

  // 【補足】shell/4 プロファイルで、モデル（state.model のスタブ）が cron_create ツールを呼ぶと、
  // 本番と同じ配線（HostedCronSession → ストアのオートメーション作成チャネル）を通って
  // state.automationCreates にスケジュール定義が 1 件記録されることを確認する。
  // state.model は LLM の代わりにテストが振る舞いを決めるモックで、ここではツール実行を直接駆動する。
  it('a shell/4 prompt turn creates its cron schedule through the wired store channel', async () => {
    mockBrokerBroker();
    state.model.mockReset();
    state.model.mockImplementation(async (input) => {
      // The production construction of HostedCronSession is the load path's
      // `session.crons` assignment; deleting it turns this drive into the
      // "Cron schedules are unavailable" refusal with an empty recorder.
      //
      // 日本語
      // 本番で HostedCronSession が組み立てられるのは load 経路の `session.crons` への代入である。
      // それを消すと、このテストの駆動は「Cron schedules are unavailable」という拒否に変わり、
      // 記録（recorder）は空のままになる。
      // 【補足】setLoopClassifier で「常に許可」の権限分類器（classifier）を登録する。cron の登録（arming）は
      // 分類器の審査を必須とするため（次のテストで未登録時の拒否を検証）。`?.` は関数が無ければ呼ばない。
      input.setLoopClassifier?.(async () => ({
        allowed: true,
        reason: null,
      }));
      const call = {
        name: 'cron_create',
        callId: 'call-cron-wired',
        args: {
          cron: '*/5 * * * *',
          prompt: '/loop watch CI',
          recurring: true,
        },
        isClientInitiated: false,
        prompt_id: input.promptId ?? '',
      };
      // 【補足】toolTurn.execute はモデルの関数呼び出し（functionCall）を実際のツール実行に回す入口。
      // 第 1 引数はツール呼び出し要求、第 2 引数はモデル応答側の parts 表現。
      const responses = await input.toolTurn!.execute(
        [call],
        [
          {
            functionCall: { id: call.callId, name: call.name, args: call.args },
          },
        ],
        'stub-model',
        input.signal,
      );
      expect(responses[0].functionResponse?.response?.['executionStatus']).toBe(
        'success',
      );
      return { text: 'scheduled', model: 'stub-model' };
    });
    const server = await app(true);
    const created = await headers(supertest(server).post('/session')).send({
      sessionId: SESSION_ID,
      sessionScope: 'thread',
      managedSessionStore: store(),
      toolProfile: 'hosted-workspace-shell/4',
    });
    expect(created.status).toBe(200);
    const prompt = [{ type: 'text', text: 'schedule the watch' }];
    await headers(supertest(server).post(`/session/${SESSION_ID}/prompt`))
      .set('X-Qwen-Client-Id', created.body.clientId)
      .send({
        prompt,
        promptId: PROMPT_ID,
        payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
      })
      .expect(202);
    await vi.waitFor(
      async () => {
        expect(state.automationCreates).toHaveLength(1);
      },
      { timeout: settleTimeoutMs() },
    );
    // 【補足】session_mode='persistent' は同じセッションに起床をかける指定。idempotencyKey は
    // 「loop:<64 桁ハッシュ>:create」形式で、再試行しても二重登録されないための冪等キー。
    const created0 = state.automationCreates[0]!;
    expect(created0.definition['cron']).toBe('*/5 * * * *');
    expect(created0.definition['prompt']).toBe('/loop watch CI');
    expect(created0.definition['session_mode']).toBe('persistent');
    expect(created0.idempotencyKey).toMatch(/^loop:[0-9a-f]{64}:create$/u);
    await vi.waitFor(
      async () => {
        const status = await headers(
          supertest(server).get(`/session/${SESSION_ID}/status`),
        ).set('X-Qwen-Client-Id', created.body.clientId);
        expect(status.body.hasActivePrompt).toBe(false);
      },
      { timeout: settleTimeoutMs() },
    );
    await headers(supertest(server).delete(`/session/${SESSION_ID}`));
  });

  // 【補足】権限分類器が登録されていない状態で cron_create を呼ぶと、審査なしで登録されるのではなく
  // エラーで拒否され、オートメーションが 1 件も作られないことを確認する（fail closed の安全側動作）。
  it('cron_create without an active classifier is refused, not admitted unreviewed', async () => {
    mockBrokerBroker();
    state.model.mockReset();
    // 【補足】モック内で受け取ったツール応答をテスト本体側で検査するために外へ取り出す変数。
    let seen: Record<string, unknown> | undefined;
    state.model.mockImplementation(async (input) => {
      // No setLoopClassifier: the arm-time review has no active classifier.
      // setLoopClassifier を呼ばない: 登録時の審査に使える分類器が存在しない状態にする。
      const call = {
        name: 'cron_create',
        callId: 'call-cron-unclassified',
        args: {
          cron: '*/5 * * * *',
          prompt: '/loop watch CI',
          recurring: true,
        },
        isClientInitiated: false,
        prompt_id: input.promptId ?? '',
      };
      const responses = await input.toolTurn!.execute(
        [call],
        [
          {
            functionCall: { id: call.callId, name: call.name, args: call.args },
          },
        ],
        'stub-model',
        input.signal,
      );
      seen = responses[0].functionResponse?.response as Record<string, unknown>;
      return { text: 'refused', model: 'stub-model' };
    });
    const server = await app(true);
    const created = await headers(supertest(server).post('/session')).send({
      sessionId: SESSION_ID,
      sessionScope: 'thread',
      managedSessionStore: store(),
      toolProfile: 'hosted-workspace-shell/4',
    });
    expect(created.status).toBe(200);
    const prompt = [{ type: 'text', text: 'schedule the watch' }];
    await headers(supertest(server).post(`/session/${SESSION_ID}/prompt`))
      .set('X-Qwen-Client-Id', created.body.clientId)
      .send({
        prompt,
        promptId: PROMPT_ID,
        payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
      })
      .expect(202);
    await vi.waitFor(
      async () => {
        expect(seen).toBeDefined();
      },
      { timeout: settleTimeoutMs() },
    );
    expect(seen!['error']).toContain(
      'No active permission classifier for cron arming.',
    );
    expect(state.automationCreates).toHaveLength(0);
    await vi.waitFor(
      async () => {
        const status = await headers(
          supertest(server).get(`/session/${SESSION_ID}/status`),
        ).set('X-Qwen-Client-Id', created.body.clientId);
        expect(status.body.hasActivePrompt).toBe(false);
      },
      { timeout: settleTimeoutMs() },
    );
    await headers(supertest(server).delete(`/session/${SESSION_ID}`));
  });

  // 【補足】期限切れ（notBefore が 1 秒前）の loop wakeup をジャーナルに事前書き込みしてロードすると、
  // ウェイクポンプが拾って通常ターンとして実行し、turn.settled が outcome='completed' で記録され、
  // モデル（スタブ）が呼ばれることを確認する。
  it('delivers a due loop wakeup through the wake pump as an ordinary turn', async () => {
    const key = {
      tenantId: 'tenant',
      workspaceId: 'workspace',
      sessionId: SESSION_ID,
    };
    const resources = LocalManagedSessionResourceStore.create({
      runtimeBaseDir: state.root,
      sessionKey: key,
    });
    const managed = await openManagedSession({
      runtimeBaseDir: state.root,
      transcriptPath: '',
      sessionId: SESSION_ID,
      sessionKey: key,
      cwd: state.root,
      version: 'hosted-harness/1',
      workerId: BOOT_ID,
      activationLeaseDurationMs: 60_000,
      journalStore: new LocalJsonlManagedSessionJournalStore({
        runtimeBaseDir: state.root,
        sessionId: SESSION_ID,
        transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
      }),
      resourceStore: resources,
      create: {
        definitionRef: await resources.publish(
          'managed-definition',
          Buffer.from(
            JSON.stringify({
              engine: 'managed',
              sessionId: SESSION_ID,
              toolProfile: 'hosted-workspace-shell/1',
              hookCatalog: hookPin,
            }),
          ),
        ),
        rootSnapshotRef: await resources.publish(
          'managed-root',
          Buffer.from(JSON.stringify({ cwd: state.root })),
        ),
        createdBy: 'hosted-harness',
      },
    });
    const loopTurnId = 'loop:wakeup-deliver-1';
    try {
      // A due wakeup: the pump must admit the loop source and pick it, not
      // park it. Deleting the loop admission or the notBefore pick strands it.
      // 期限が来ている wakeup: ポンプは loop ソースを受け入れて取り出す（pick）べきで、待機させてはならない。
      // loop の受け入れ処理か notBefore による取り出しを消すと、これは置き去りになる。
      await managed.authority.submitInput(
        {
          operation: 'submitInput',
          commandId: loopTurnId,
          sessionKey: key,
          contentDigest: 'a'.repeat(64),
        },
        {
          inputId: loopTurnId,
          turnId: loopTurnId,
          source: 'loop',
          contentRef: await managed.resources.publish(
            'managed-input',
            Buffer.from(JSON.stringify({ text: '/loop tick' }), 'utf8'),
          ),
          admissionRef: await managed.resources.publish(
            'managed-admission',
            Buffer.from('{}', 'utf8'),
          ),
          deadline: null,
          wakeReason: 'input',
          notBefore: Date.now() - 1_000,
        },
      );
    } finally {
      await managed.close().catch(() => undefined);
    }
    mockBrokerBroker();
    state.model.mockReset();
    state.model.mockResolvedValue({ text: 'stub reply', model: 'stub-model' });
    const server = await app(true);
    const loaded = await headers(
      supertest(server).post(`/session/${SESSION_ID}/load`),
    ).send({ managedSessionStore: store() });
    expect(loaded.status).toBe(200);
    // 【補足】ポンプは非同期に動くので、vi.waitFor で条件が満たされるまでジャーナルを 50ms 間隔で読み直す。
    await vi.waitFor(
      async () => {
        const journal = await LocalJsonlManagedSessionJournalStore.read({
          transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
          runtimeBaseDir: state.root,
          sessionKey: key,
        });
        const settled = journal.events.filter(
          (event) =>
            event.kind === 'turn.settled' &&
            event.payload['turnId'] === loopTurnId,
        );
        expect(settled).toHaveLength(1);
        expect(settled[0]!.payload['outcome']).toBe('completed');
      },
      { timeout: settleTimeoutMs(), interval: 50 },
    );
    expect(state.model).toHaveBeenCalled();
    await headers(supertest(server).delete(`/session/${SESSION_ID}`));
  });

  it('delivers a committed pr_event input through the wake pump as an ordinary turn', async () => {
    // R2-9a: pr_event rides the wake pump. Deleting it from
    // isWakeInputSource makes the pump's next() skip the input, so no turn
    // ever runs and the wait below times out. The real funnel's envelope
    // must also read back as the turn's text.
    //
    // 日本語
    // R2-9a: pr_event はウェイクポンプに乗って実行される。isWakeInputSource から pr_event を消すと
    // ポンプの next() がこの入力を飛ばすため、ターンが一度も走らず下の待機がタイムアウトする。
    // また本物の投入経路（funnel、submitPrEventInput）が作るエンベロープ（envelope、包み）が、
    // ターンのテキストとして読み戻されなければならない。
    const inputId = `prw-${'d'.repeat(64)}:input`;
    await prewritePrEventInput(inputId);
    mockBrokerBroker();
    state.model.mockReset();
    state.model.mockResolvedValue({ text: 'stub reply', model: 'stub-model' });
    const server = await app(true);
    const loaded = await headers(
      supertest(server).post(`/session/${SESSION_ID}/load`),
    ).send({ managedSessionStore: store() });
    expect(loaded.status).toBe(200);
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
        const accepted = journal.events.filter(
          (event) =>
            event.kind === 'input.accepted' &&
            event.payload['inputId'] === inputId,
        );
        expect(accepted).toHaveLength(1);
        expect(accepted[0]!.payload['source']).toBe(PR_EVENT_INPUT_SOURCE);
        const settled = journal.events.filter(
          (event) =>
            event.kind === 'turn.settled' &&
            event.payload['turnId'] === inputId,
        );
        expect(settled).toHaveLength(1);
        expect(settled[0]!.payload['outcome']).toBe('completed');
      },
      { timeout: settleTimeoutMs(), interval: 50 },
    );
    expect(state.model).toHaveBeenCalled();
    // The pump reads the pinned envelope's `text`, not its raw bytes: the
    // prompt must BE the wrapped text. The fragments are asserted from the
    // edges because the raw JSON also carries them, escaped — only a
    // startsWith/endsWith pair tells the prompt from the envelope bytes, and
    // an empty read fails both.
    //
    // 日本語
    // ポンプは固定（pin）されたエンベロープの生バイトではなく、その `text` を読む。つまりプロンプトは
    // 包まれた後のテキストそのものでなければならない。断片を両端から検証しているのは、生の JSON にも
    // 同じ断片がエスケープされた形で含まれているからで、startsWith/endsWith の組でしかプロンプトと
    // エンベロープのバイト列を見分けられない。空の読み取りなら両方とも失敗する。
    // 【補足】mock.calls.at(-1)![0] は最後のモデル呼び出しの第 1 引数。
    const modelInput = state.model.mock.calls.at(-1)![0] as {
      promptId?: string;
      prompt?: string;
    };
    expect(modelInput.promptId).toBe(inputId);
    expect(
      modelInput.prompt?.startsWith(
        '<pr-watch-event>\n<pr>Owner/Repo#7</pr>\n<transition>ci_failure</transition>\n',
      ),
    ).toBe(true);
    expect(
      modelInput.prompt?.endsWith(
        '</pr-watch-event>\nInspect the pull request.',
      ),
    ).toBe(true);
    await headers(supertest(server).delete(`/session/${SESSION_ID}`));
  });

  // 【補足】600ms 後が期限の loop wakeup をロードした直後はまだ実行されず（延期）、
  // 期限到来後に実行・清算されることを確認する。ポンプの延期タイマーの配線を検証している。
  it('defers a future loop wakeup and delivers it once due', async () => {
    const loopTurnId = 'loop:wakeup-compaction';
    await prewriteLoopWakeupInput(Date.now() + 600);
    mockBrokerBroker();
    state.model.mockReset();
    state.model.mockResolvedValue({ text: 'stub reply', model: 'stub-model' });
    const server = await app(true);
    const loaded = await headers(
      supertest(server).post(`/session/${SESSION_ID}/load`),
    ).send({ managedSessionStore: store() });
    expect(loaded.status).toBe(200);
    const readSettled = async () => {
      const journal = await LocalJsonlManagedSessionJournalStore.read({
        transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
        runtimeBaseDir: state.root,
        sessionKey: {
          tenantId: 'tenant',
          workspaceId: 'workspace',
          sessionId: SESSION_ID,
        },
      });
      return journal.events.filter(
        (event) =>
          event.kind === 'turn.settled' &&
          event.payload['turnId'] === loopTurnId,
      );
    };
    // Not yet due: the pump must park it on the deferral timer, not fire it
    // early. Removing the next()->deferUntil wiring strands it and the wait
    // below times out.
    // まだ期限前: ポンプはこれを延期タイマーに載せて待たせるべきで、早く発火させてはならない。
    // next() から deferUntil への配線を消すと置き去りになり、下の待機がタイムアウトする。
    expect(await readSettled()).toHaveLength(0);
    expect(state.model).not.toHaveBeenCalled();
    await vi.waitFor(
      async () => {
        const settled = await readSettled();
        expect(settled).toHaveLength(1);
        expect(settled[0]!.payload['outcome']).toBe('completed');
      },
      { timeout: settleTimeoutMs(), interval: 50 },
    );
    expect(state.model).toHaveBeenCalled();
    await headers(supertest(server).delete(`/session/${SESSION_ID}`));
  });

  // 【補足】実行された loop ティックの中でモデルが loop_wakeup ツールを呼ぶと、次のティック（successor）が
  // 予約され、ジャーナルに source='loop' の input.accepted が 2 件（元 + 後続）になり、後続の notBefore が
  // 元より後であることを確認する。/loop の自己継続（ティックが次のティックを予約する）の配線テスト。
  // 機能フラグ QWEN_MANAGED_AGENT_LOOP_ENABLED を一時的に有効にし、finally で元の値に戻す。
  it('a delivered loop tick arms its successor through the wired funnel', async () => {
    const gateKey = 'QWEN_MANAGED_AGENT_LOOP_ENABLED';
    const gateBefore = process.env[gateKey];
    process.env[gateKey] = 'true';
    try {
      await prewriteLoopWakeupInput(
        Date.now() - 1_000,
        'hosted-workspace-shell/3',
      );
      // shell/3 reads the live approval selection (like shell/1); the staged
      // legacy-yolo Session must carry a matching selection row or the wake
      // turn's live read fails closed before it can arm the successor.
      //
      // 日本語
      // shell/3 は（shell/1 と同様に）現在の承認モード選択をその場で読む。事前に用意した旧来 yolo の
      // セッションには対応する選択行が必要で、無いとウェイクターンでの読み取りが fail closed（安全側で失敗）し、
      // 後続ティックを予約する前に止まってしまう。
      state.approvalSelections.set(SESSION_ID, { mode: 'yolo', revision: 0 });
      mockBrokerBroker();
      state.model.mockReset();
      state.model.mockImplementation(async (input) => {
        // The delivered tick publishes its classifier and arms the next tick
        // through the tool turn the wake driver wired.
        // 実行されたティックは自分の分類器を公開し、ウェイクドライバーが配線したツールターン経由で
        // 次のティックを予約する。
        input.setLoopClassifier?.(async () => ({
          allowed: true,
          reason: null,
        }));
        const call = {
          name: 'loop_wakeup',
          callId: 'call-successor-arm',
          args: { delaySeconds: 60, prompt: '/loop next tick' },
          isClientInitiated: false,
          prompt_id: input.promptId ?? '',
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
          'stub-model',
          input.signal,
        );
        return { text: 'armed successor', model: 'stub-model' };
      });
      const server = await app(true);
      const loaded = await headers(
        supertest(server).post(`/session/${SESSION_ID}/load`),
      ).send({ managedSessionStore: store() });
      expect(loaded.status).toBe(200);
      // Removing loops/wakeKick/setLoopClassifier from the wake driver's tool
      // turn makes the delivered tick's arm throw and no successor lands.
      // ウェイクドライバーのツールターンから loops / wakeKick / setLoopClassifier のどれかを外すと、
      // 実行されたティックでの予約が例外になり、後続ティックは登録されない。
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
          const loopInputs = journal.events.filter(
            (event) =>
              event.kind === 'input.accepted' &&
              event.payload['source'] === 'loop',
          );
          expect(loopInputs).toHaveLength(2);
          const first = loopInputs.find(
            (event) => event.payload['inputId'] === 'loop:wakeup-compaction',
          );
          const successor = loopInputs.find(
            (event) => event.payload['inputId'] !== 'loop:wakeup-compaction',
          );
          expect(successor).toBeDefined();
          expect(successor!.payload['notBefore']).toBeGreaterThan(
            first!.payload['notBefore'] as number,
          );
        },
        { timeout: settleTimeoutMs(), interval: 50 },
      );
      await headers(supertest(server).delete(`/session/${SESSION_ID}`));
    } finally {
      if (gateBefore === undefined) delete process.env[gateKey];
      else process.env[gateKey] = gateBefore;
    }
  });

  // 【補足】テスト用ヘルパー: HTTP サーバーを介さず openManagedSession でセッションを新規作成し、
  // ID 'loop:wakeup-compaction' の loop 入力を指定の notBefore（ミリ秒の時刻）で書き込んで閉じる。
  // notBefore を過去にすれば即実行対象、未来にすれば延期対象になる。toolProfile の既定値は shell/1。
  async function prewriteLoopWakeupInput(
    notBefore: number,
    toolProfile = 'hosted-workspace-shell/1',
  ): Promise<void> {
    const key = {
      tenantId: 'tenant',
      workspaceId: 'workspace',
      sessionId: SESSION_ID,
    };
    const resources = LocalManagedSessionResourceStore.create({
      runtimeBaseDir: state.root,
      sessionKey: key,
    });
    const managed = await openManagedSession({
      runtimeBaseDir: state.root,
      transcriptPath: '',
      sessionId: SESSION_ID,
      sessionKey: key,
      cwd: state.root,
      version: 'hosted-harness/1',
      workerId: BOOT_ID,
      activationLeaseDurationMs: 60_000,
      journalStore: new LocalJsonlManagedSessionJournalStore({
        runtimeBaseDir: state.root,
        sessionId: SESSION_ID,
        transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
      }),
      resourceStore: resources,
      create: {
        definitionRef: await resources.publish(
          'managed-definition',
          Buffer.from(
            JSON.stringify({
              engine: 'managed',
              sessionId: SESSION_ID,
              toolProfile,
              hookCatalog: hookPin,
            }),
          ),
        ),
        rootSnapshotRef: await resources.publish(
          'managed-root',
          Buffer.from(JSON.stringify({ cwd: state.root })),
        ),
        createdBy: 'hosted-harness',
      },
    });
    const loopTurnId = 'loop:wakeup-compaction';
    try {
      await managed.authority.submitInput(
        {
          operation: 'submitInput',
          commandId: loopTurnId,
          sessionKey: key,
          contentDigest: 'a'.repeat(64),
        },
        {
          inputId: loopTurnId,
          turnId: loopTurnId,
          source: 'loop',
          contentRef: await managed.resources.publish(
            'managed-input',
            Buffer.from(JSON.stringify({ text: '/loop tick' }), 'utf8'),
          ),
          admissionRef: await managed.resources.publish(
            'managed-admission',
            Buffer.from('{}', 'utf8'),
          ),
          deadline: null,
          wakeReason: 'input',
          notBefore,
        },
      );
    } finally {
      await managed.close().catch(() => undefined);
    }
  }

  /**
   * A Session journal owning one committed pr_event input. With no
   * `notBefore` the input rides the real injection funnel and is due at
   * once; a future `notBefore` parks it past the pump's pick so only the
   * close path may settle it (the funnel itself carries no deferral).
   *
   * 日本語
   * 確定済み（committed）の pr_event 入力を 1 件持つセッションジャーナルを用意する。`notBefore` を
   * 省略すると、入力は本物の投入経路（submitPrEventInput）を通り、すぐに実行対象になる。未来の
   * `notBefore` を指定するとポンプの取り出し対象から外れて待機し、清算できるのは close 経路だけになる
   * （投入経路自体には延期の仕組みがないため、その場合は submitInput を直接呼ぶ）。
   */
  async function prewritePrEventInput(
    inputId: string,
    notBefore?: number,
  ): Promise<void> {
    const key = {
      tenantId: 'tenant',
      workspaceId: 'workspace',
      sessionId: SESSION_ID,
    };
    const resources = LocalManagedSessionResourceStore.create({
      runtimeBaseDir: state.root,
      sessionKey: key,
    });
    const managed = await openManagedSession({
      runtimeBaseDir: state.root,
      transcriptPath: '',
      sessionId: SESSION_ID,
      sessionKey: key,
      cwd: state.root,
      version: 'hosted-harness/1',
      workerId: BOOT_ID,
      activationLeaseDurationMs: 60_000,
      journalStore: new LocalJsonlManagedSessionJournalStore({
        runtimeBaseDir: state.root,
        sessionId: SESSION_ID,
        transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
      }),
      resourceStore: resources,
      create: {
        definitionRef: await resources.publish(
          'managed-definition',
          Buffer.from(
            JSON.stringify({
              engine: 'managed',
              sessionId: SESSION_ID,
              toolProfile: 'hosted-workspace-shell/1',
              hookCatalog: hookPin,
            }),
          ),
        ),
        rootSnapshotRef: await resources.publish(
          'managed-root',
          Buffer.from(JSON.stringify({ cwd: state.root })),
        ),
        createdBy: 'hosted-harness',
      },
    });
    try {
      if (notBefore === undefined) {
        await submitPrEventInput(managed, key, {
          inputId,
          owner: 'Owner',
          repo: 'Repo',
          prNumber: 7,
          transition: 'ci_failure',
          headSha: 'a'.repeat(40),
          evidence: 'Failed checks: build.',
          text: 'Inspect the pull request.',
          episode: 1,
        });
      } else {
        await managed.authority.submitInput(
          {
            operation: 'submitInput',
            commandId: inputId,
            sessionKey: key,
            contentDigest: 'a'.repeat(64),
          },
          {
            inputId,
            turnId: inputId,
            source: PR_EVENT_INPUT_SOURCE,
            contentRef: await managed.resources.publish(
              'managed-input',
              Buffer.from(
                JSON.stringify({ text: 'Inspect the pull request.' }),
                'utf8',
              ),
            ),
            admissionRef: await managed.resources.publish(
              'managed-admission',
              Buffer.from('{}', 'utf8'),
            ),
            deadline: null,
            wakeReason: 'input',
            notBefore,
          },
        );
      }
    } finally {
      await managed.close().catch(() => undefined);
    }
  }

  // 【補足】readHostedClassifierUserText（hosted-harness-session.ts）は「ターン ID → ユーザー入力テキスト」の
  // Map を作り、権限分類器が予約（arm）の妥当性を審査するときの根拠に使う。loop 入力（{text} 形式）と
  // 通常のプロンプト（parts 配列形式）の両方が Map に載ることを確認する。
  it('classifier user-text map carries loop continuations for arm vetting', async () => {
    const key = {
      tenantId: 'tenant',
      workspaceId: 'workspace',
      sessionId: SESSION_ID,
    };
    const resources = LocalManagedSessionResourceStore.create({
      runtimeBaseDir: state.root,
      sessionKey: key,
    });
    const managed = await openManagedSession({
      runtimeBaseDir: state.root,
      transcriptPath: '',
      sessionId: SESSION_ID,
      sessionKey: key,
      cwd: state.root,
      version: 'hosted-harness/1',
      workerId: BOOT_ID,
      activationLeaseDurationMs: 60_000,
      journalStore: new LocalJsonlManagedSessionJournalStore({
        runtimeBaseDir: state.root,
        sessionId: SESSION_ID,
        transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
      }),
      resourceStore: resources,
      create: {
        definitionRef: await resources.publish(
          'managed-definition',
          Buffer.from(
            JSON.stringify({
              engine: 'managed',
              sessionId: SESSION_ID,
              toolProfile: 'hosted-workspace-shell/1',
            }),
          ),
        ),
        rootSnapshotRef: await resources.publish(
          'managed-root',
          Buffer.from(JSON.stringify({ cwd: state.root })),
        ),
        createdBy: 'hosted-harness',
      },
    });
    try {
      const submit = async (turnId: string, source: string) => {
        const envelope =
          source === 'loop'
            ? { text: `text of ${turnId}` }
            : [{ type: 'text', text: `text of ${turnId}` }];
        await managed.authority.submitInput(
          {
            operation: 'submitInput',
            commandId: turnId,
            sessionKey: key,
            contentDigest: 'a'.repeat(64),
          },
          {
            inputId: turnId,
            turnId,
            source,
            contentRef: await managed.resources.publish(
              'managed-input',
              Buffer.from(JSON.stringify(envelope), 'utf8'),
            ),
            admissionRef: await managed.resources.publish(
              'managed-admission',
              Buffer.from('{}', 'utf8'),
            ),
            deadline: null,
            wakeReason: 'input',
            notBefore: null,
          },
        );
      };
      await submit('loop:tick-1', 'loop');
      await submit('prompt-human', 'hosted-harness');
      const map = await readHostedClassifierUserText({
        managed,
      } as unknown as Parameters<typeof readHostedClassifierUserText>[0]);
      // A fired loop tick must find its own prompt here, or its successor
      // arm is refused as unavailable; removing loop from the map reds this.
      // 発火した loop ティックはここで自分のプロンプトを見つけられなければならない。さもないと
      // 後続の予約が「利用不可」として拒否される。Map から loop を外すとこのテストが失敗する。
      expect(map.get('loop:tick-1')).toBe('text of loop:tick-1');
      expect(map.get('prompt-human')).toBe('text of prompt-human');
    } finally {
      await managed.close().catch(() => undefined);
    }
  });

  // 【補足】アイドル停止（idle suspend、150ms 無操作でセッションをメモリから降ろす機能）と延期中 wakeup の関係を検証する。
  //   - wakeDispatch=true（コントロールプレーンが起床を代行する環境）: 停止してよい。停止時に
  //     「保留中の起床あり・期限 dueAt=notBefore」がスタンプ（wakeStamps）として通知され、status は 404 になる。
  //   - wakeDispatch=false（代行なし）: 停止するとプロセス内のポンプしか起床できないので停止してはならず、
  //     600ms 待っても status は 200 のまま、スタンプも出ない。
  it.each([false, true])(
    'suspends beside an unattempted deferred loop wakeup only where the control plane dispatches it (wakeDispatch=%s)',
    async (wakeDispatch) => {
      const notBefore = Date.now() + 3_600_000;
      await prewriteLoopWakeupInput(notBefore);
      mockBrokerBroker();
      state.wakeDispatch = wakeDispatch;
      state.wakeStamps.length = 0;
      try {
        const server = await app(true, undefined, true, { idleSuspendMs: 150 });
        const loaded = await headers(
          supertest(server).post(`/session/${SESSION_ID}/load`),
        ).send({
          managedSessionStore: store(),
          toolProfile: 'hosted-workspace-shell/1',
        });
        expect(loaded.status).toBe(200);
        const status = () =>
          headers(supertest(server).get(`/session/${SESSION_ID}/status`)).set(
            'X-Qwen-Client-Id',
            loaded.body.clientId as string,
          );
        if (wakeDispatch) {
          await vi.waitFor(
            async () => {
              expect((await status()).status).toBe(404);
            },
            { timeout: 5000 },
          );
          expect(state.wakeStamps).toEqual([
            { pending: true, dueAt: notBefore },
          ]);
        } else {
          await new Promise((resolve) => setTimeout(resolve, 600));
          expect((await status()).status).toBe(200);
          expect(state.wakeStamps).toEqual([]);
          await headers(supertest(server).delete(`/session/${SESSION_ID}`));
        }
      } finally {
        state.wakeDispatch = false;
      }
    },
  );

  // 【補足】延期中（期限前）の loop wakeup があっても、コンテキスト圧縮（/context/compress）が
  // 「セッション使用中（session_context_busy）」で拒否されないことを確認する。何時間も先の予約のせいで
  // 圧縮が永久にできなくなるのを防ぐための例外扱い（carve-out）の検証。
  it('does not keep the Session busy while a loop wakeup is still deferred', async () => {
    await prewriteLoopWakeupInput(Date.now() + 3_600_000);
    mockBrokerBroker();
    const server = await app(true);
    const loaded = await headers(
      supertest(server).post(`/session/${SESSION_ID}/load`),
    ).send({
      managedSessionStore: store(),
      toolProfile: 'hosted-workspace-shell/1',
    });
    expect(loaded.status).toBe(200);
    const compress = await headers(
      supertest(server).post(`/session/${SESSION_ID}/context/compress`),
    )
      .set('X-Qwen-Client-Id', loaded.body.clientId as string)
      .send({
        operationId: 'compaction-deferred-loop',
        expectedCompactionRevision: 0,
      });
    // The parked wakeup must not trip the host busy() gate. This fixture has
    // no compression model config, so admission proceeds past busy() into
    // createConfig; removing the busy() carve-out instead refuses up front
    // with session_context_busy.
    //
    // 日本語
    // 待機中の wakeup がホストの busy() 判定に引っかかってはならない。このフィクスチャには圧縮用モデルの
    // 設定がないため、受理処理は busy() を通過して createConfig まで進む（そこで別の理由で失敗しうる）。
    // busy() の例外扱いを消すと、最初の段階で session_context_busy として拒否される。
    expect(compress.body.code).not.toBe('session_context_busy');
    await headers(supertest(server).delete(`/session/${SESSION_ID}`));
  });

  // 【補足】前のテストの対になるケース。期限到来済みで未実行の loop wakeup がある間は、すぐにターンとして
  // 実行されるはずなので、圧縮は 409 session_context_busy で拒否されるべき。
  it('refuses context compaction while a due loop wakeup is still pending', async () => {
    await prewriteLoopWakeupInput(Date.now() - 1_000);
    mockBrokerBroker();
    // Park the pump so the due wakeup stays pending (unsettled) for the
    // admission check instead of being delivered as a turn.
    // ポンプを止めておき、期限到来の wakeup がターンとして実行されずに保留（未清算）のまま
    // 受理判定の時点まで残るようにする（kick を何もしない関数に差し替える）。
    vi.spyOn(HostedMonitorWakeScheduler.prototype, 'kick').mockImplementation(
      () => {},
    );
    const server = await app(true);
    const loaded = await headers(
      supertest(server).post(`/session/${SESSION_ID}/load`),
    ).send({
      managedSessionStore: store(),
      toolProfile: 'hosted-workspace-shell/1',
    });
    expect(loaded.status).toBe(200);
    const compress = await headers(
      supertest(server).post(`/session/${SESSION_ID}/context/compress`),
    )
      .set('X-Qwen-Client-Id', loaded.body.clientId as string)
      .send({
        operationId: 'compaction-due-loop',
        expectedCompactionRevision: 0,
      });
    expect(compress.status).toBe(409);
    expect(compress.body.code).toBe('session_context_busy');
    await headers(supertest(server).delete(`/session/${SESSION_ID}`));
  });

  // 【補足】ウェイクポンプを持たないセッション（external-files プロファイル）への pr_event 投入は
  // 409 pr_event_wake_unavailable で恒久的に拒否されることを確認する。
  it('refuses a pr_event input to a Session with no wake pump', async () => {
    const server = await app(true);
    const created = await headers(supertest(server).post('/session'))
      .send({
        sessionId: SESSION_ID,
        sessionScope: 'thread',
        managedSessionStore: store(),
        toolProfile: 'hosted-workspace-external-files/1',
      })
      .expect(200);
    // The external-files profile installs neither automations nor channels,
    // so there is no in-process wake pump. A pr_event input must be refused,
    // not acknowledged into a Session that can never run it: a false 202 would
    // make the adapter record the transition as fired and drop it, while the
    // input also pins Workspace close/delete.
    //
    // 日本語
    // external-files プロファイルはオートメーションもチャネルも組み込まないので、プロセス内のウェイクポンプが
    // 存在しない。pr_event 入力は拒否されるべきで、決して実行できないセッションに受理（202）として
    // 受け付けてはならない。誤って 202 を返すと、アダプターはその状態遷移を「発火済み」と記録して捨ててしまい、
    // しかも入力がワークスペースの close/delete を足止めする。
    const response = await headers(
      supertest(server).post(`/session/${SESSION_ID}/channels/operations`),
    )
      .set('X-Qwen-Client-Id', created.body.clientId as string)
      .send({
        operationId: randomUUID(),
        kind: 'submit_pr_event_input',
        inputId: `prw-${'a'.repeat(64)}:input`,
        owner: 'Owner',
        repo: 'Repo',
        prNumber: 7,
        transition: 'ci_failure',
        headSha: 'a'.repeat(40),
        evidence: 'Failed checks: build.',
        text: 'Inspect the pull request.',
        episode: 1,
      });
    expect(response.status).toBe(409);
    expect(response.body.code).toBe('pr_event_wake_unavailable');
  });

  it('defers a pr_event input to a Session still in recovery cleanup', async () => {
    // A resident opened for recovery cleanup registers before its funnel and
    // pump exist, and the next full load replaces it with one that has both.
    // The permanent refusal retires the PR-watch binding, so this window must
    // answer retryably instead.
    //
    // 日本語
    // 回復のための後片付け（recovery cleanup）用に開かれた常駐セッションは、投入経路とポンプができる前に
    // 登録され、次のフルロードで両方を備えたセッションに置き換えられる。恒久的な拒否は PR 監視の束縛
    // （binding）を引退させてしまうので、この期間は再試行可能な応答（503 pr_event_wake_pending）を返すべきである。
    // 【補足】手順: recoveryFileSession でプロンプトを流し、Runtime 後片付け義務を残した（owe）状態で
    // 常駐セッションを閉じる → cancellationTakeover 付きでロードすると recoveryCleanupOnly=true になる →
    // その状態で pr_event を投入して 503 を確認する。
    const f = await recoveryFileSession();
    await f.submit();
    await f.idle();
    await f.owe();
    f.resident.monitorWake?.close();
    await f.resident.managed.close();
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
    const response = await headers(
      supertest(server).post(`/session/${SESSION_ID}/channels/operations`),
    )
      .set('X-Qwen-Client-Id', loaded.body.clientId as string)
      .send({
        operationId: randomUUID(),
        kind: 'submit_pr_event_input',
        inputId: `prw-${'c'.repeat(64)}:input`,
        owner: 'Owner',
        repo: 'Repo',
        prNumber: 7,
        transition: 'ci_failure',
        headSha: 'a'.repeat(40),
        evidence: 'Failed checks: build.',
        text: 'Inspect the pull request.',
        episode: 1,
      });
    expect(response.status).toBe(503);
    expect(response.body.code).toBe('pr_event_wake_pending');
    await headers(supertest(server).post(`/session/${SESSION_ID}/detach`))
      .set('X-Qwen-Client-Id', loaded.body.clientId as string)
      .expect(204);
  });

  it('accepts a pr_event input into the resident Session that owns the wake pump', async () => {
    // R2-9b: the positive half of the refusal above. The default profile
    // installs a wake pump, so the route must commit through THIS
    // Session's own managed authority and session key — swapping either
    // lands the input nowhere (or refuses) and the journal read below
    // finds no admission.
    //
    // 日本語
    // R2-9b: 上の拒否テストの肯定側。既定のプロファイルはウェイクポンプを組み込むので、ルートは
    // このセッション自身の managed authority（書き込み権限ハンドル）と sessionKey で入力を確定させなければ
    // ならない。どちらかを取り違えると入力はどこにも届かない（または拒否される）ため、下のジャーナル
    // 読み取りで受理イベントが見つからない。
    mockBrokerBroker();
    const server = await app(true);
    const created = await headers(supertest(server).post('/session'))
      .send({
        sessionId: SESSION_ID,
        sessionScope: 'thread',
        managedSessionStore: store(),
      })
      .expect(200);
    expect(capturedWakeSession().monitorWake).toBeDefined();
    const inputId = `prw-${'b'.repeat(64)}:input`;
    const response = await headers(
      supertest(server).post(`/session/${SESSION_ID}/channels/operations`),
    )
      .set('X-Qwen-Client-Id', created.body.clientId as string)
      .send({
        operationId: randomUUID(),
        kind: 'submit_pr_event_input',
        inputId,
        owner: 'Owner',
        repo: 'Repo',
        prNumber: 7,
        transition: 'ci_failure',
        headSha: 'a'.repeat(40),
        evidence: 'Failed checks: build.',
        text: 'Inspect the pull request.',
        episode: 1,
      });
    expect(response.status).toBe(202);
    expect(response.body).toMatchObject({
      inputId,
      turnId: inputId,
      replayed: false,
    });
    const journal = await LocalJsonlManagedSessionJournalStore.read({
      transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
      runtimeBaseDir: state.root,
      sessionKey: {
        tenantId: 'tenant',
        workspaceId: 'workspace',
        sessionId: SESSION_ID,
      },
    });
    const accepted = journal.events.filter(
      (event) =>
        event.kind === 'input.accepted' && event.payload['inputId'] === inputId,
    );
    expect(accepted).toHaveLength(1);
    expect(accepted[0]!.payload).toMatchObject({
      source: PR_EVENT_INPUT_SOURCE,
      turnId: inputId,
    });
    await headers(supertest(server).delete(`/session/${SESSION_ID}`)).set(
      'X-Qwen-Client-Id',
      created.body.clientId as string,
    );
  });
});
