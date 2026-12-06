/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Hosted ハーネスセッションの「ランタイム（Runtime）の後始末」を検証するテスト。
// ここでのランタイムは、ツール（シェル・ファイル操作・Monitor 等）を実際に実行する外部ワークスペース環境で、
// HostedWorkspaceBroker（hosted-workspace-broker.ts）経由で warm（起動準備）/ acquire（取得）/
// release（解放。{ drain: true } で保持中のタスクごと止める解放）/ releaseMount（ストレージのマウントだけ返却）を行う。
// 主な観点:
// - セッション close 時の Monitor 監視ループの決着（stop_requested か、解放が証明できない runtime_lost か）
// - リカバリー待ち（recoveryBlocked）になったターンでも、マウントのリース（lease）だけは返却すること（#13800）
// - ターンが保持（hold）したランタイムを、close 時に drain 付き release で返すこと、およびプロセス再起動後に
//   Broker の永続的な hold 行からその「drain 義務」を復元すること（#13856 / #13930 / #13986）
// - 後始末負債（cleanup debt: まだ済んでいない release）の清算タイミングとリカバリー時の扱い
// Broker は実プロセスに繋がず、各テストで vi.spyOn(HostedWorkspaceBroker.prototype, ...) によりモック化している。
// コメント中の #番号 は GitHub の Issue/PR、R1-2 等はレビューラウンドの指摘番号【推測】。
import {
  BOOT_ID,
  PROMPT_ID,
  SESSION_ID,
  app,
  domainEnablement,
  headers,
  hookPin,
  neverStartedReconcile,
  settleTimeoutMs,
  state,
  store,
  useHostedTextSession,
  wakeDeps,
} from './hosted-harness-session.test-helper.js';
import {
  capturedWakeSession,
  recoveryFileSession,
} from './hosted-harness-session-wake.test-helper.js';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import supertest from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import * as modelRecovery from './hosted-model-recovery.js';
import { LocalJsonlManagedSessionJournalStore } from '@qwen-code/qwen-code-core/managed-runtime/local-jsonl-managed-session-journal-store.js';
import { openManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { commitHostedFileHistory } from './hosted-file-history.js';
import { hasHostedCleanupDebt } from './hosted-turn-cleanup.js';
import {
  LlmRequestPreparationError,
  type LlmPreparedRequest,
} from '@qwen-code/qwen-code-core/core/llm-chat.js';
import { ManagedSessionRecordSink } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-record-sink.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import { parseMonitorRun } from '@qwen-code/qwen-code-core/managed-runtime/managed-extension-record.js';
import { assertManagedSessionDurableRef } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import {
  HostedHookRecoveryRequiredError,
  HostedHookSession,
  hostedConfigScopedOwnerId,
} from './hosted-hook-session.js';
import { HostedMcpRecoveryRequiredError } from './hosted-mcp-session.js';
import {
  HostedWorkspaceBroker,
  HostedWorkspaceBrokerRejection,
} from './hosted-workspace-broker.js';
import {
  HostedToolRecoveryRequiredError,
  hostedRuntimeSessionId,
  HostedWorkspaceToolTurn,
} from './hosted-workspace-tool-turn.js';
import { HostedMonitorLoop } from './hosted-monitor-loop.js';
import { HostedMonitorWakeScheduler } from './hosted-monitor-wake.js';

describe('Hosted Harness no-tool session', () => {
  // 【補足】useHostedTextSession() は各テスト前後に一時ディレクトリ・モデルモック等を用意・片付けする共通セットアップ。
  useHostedTextSession();

  // 【補足】Monitor ツール（長時間動くコマンド、例: tail -f を監視し続けるツール）で開始した監視が、
  // セッションを閉じたときに stop_requested（停止要求による終了）として決着することを確認する。
  // 1. Broker の prepareV3 / executeV3 をモック化し、Monitor が「detached（切り離されて継続実行）」で開始した応答を返す。
  // 2. モデルが monitor ツールを 1 回呼ぶターンを実行し、完了を待つ。
  // 3. この時点では monitor_run レコードは running / running_attached のまま（監視ループだけが終端を書ける）。
  // 4. DELETE でセッションを閉じると、監視ループの stop() が 1 回呼ばれ、レコードが cancelled / settled /
  //    stop_requested になる。
  it('settles a running Monitor watch as stop_requested when the Session closes', async () => {
    // 【補足】domainEnablement は test-helper のフラグ。monitor_run ドメイン（Monitor の実行記録）を有効化する。
    domainEnablement.monitorRun = true;
    vi.spyOn(HostedWorkspaceBroker.prototype, 'warm').mockResolvedValue();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire').mockImplementation(
      async function (this: HostedWorkspaceBroker) {
        this.runtime = {
          bindingId: 'binding-1',
          generation: '1',
          workspaceGeneration: '1',
        };
      },
    );
    vi.spyOn(HostedWorkspaceBroker.prototype, 'release').mockResolvedValue();
    vi.spyOn(
      HostedWorkspaceBroker.prototype,
      'registerPublisher',
    ).mockResolvedValue('1');
    vi.spyOn(HostedWorkspaceBroker.prototype, 'prepareV3').mockResolvedValue({
      executionCallId: 'monitor-execution',
      runtimeBindingId: 'binding-1',
      bindingGeneration: '1',
    });
    vi.spyOn(HostedWorkspaceBroker.prototype, 'executeV3').mockResolvedValue({
      executionStatus: 'success',
      responseParts: [
        {
          text: 'Monitor watch started under unit qwen-mon-rt. It keeps running after this result and holds its Runtime until it exits; read its status and output through the task surface.',
        },
      ],
      capture: {
        captureStatus: 'detached',
        captureReason: null,
        manifest: null,
        previewTruncated: false,
        deliveryStatus: 'pending',
      },
    });
    vi.spyOn(
      HostedWorkspaceBroker.prototype,
      'acknowledgeV3',
    ).mockResolvedValue();
    // 【補足】Monitor 開始時に出力の公開許可（/grants）を求めるので、それだけ OPEN を返す。他の経路は想定外として失敗させる。
    state.publicationRequest.mockImplementation(
      async (_resources, route, _body) => {
        if (route === '/grants') return { state: 'OPEN' };
        throw new Error('Unexpected publication route ' + route);
      },
    );
    const stop = vi.spyOn(HostedMonitorLoop.prototype, 'stop');
    const key = {
      tenantId: 'tenant',
      workspaceId: 'workspace',
      sessionId: SESSION_ID,
    };
    // 【補足】ジャーナルを直接読み、monitor_run ドメインの最新コミット（domain.committed）が指す
    // リソース（レコード本体）をリソースストアから読み出して parseMonitorRun で解析するヘルパー。
    // commits.at(-1) は配列の末尾要素（Java の list.get(list.size()-1) 相当）。
    const readMonitorRun = async () => {
      const journal = await LocalJsonlManagedSessionJournalStore.read({
        transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
        runtimeBaseDir: state.root,
        sessionKey: key,
      });
      const commits = journal.events.filter(
        (event) =>
          event.kind === 'domain.committed' &&
          event.payload['domain'] === 'monitor_run',
      );
      expect(commits.length).toBeGreaterThan(0);
      const ref = assertManagedSessionDurableRef(
        commits.at(-1)!.payload['recordRef'],
        'monitor_run record',
      );
      return parseMonitorRun(
        JSON.parse(
          (
            await LocalManagedSessionResourceStore.create({
              runtimeBaseDir: state.root,
              sessionKey: key,
            }).read(ref)
          ).toString('utf8'),
        ),
      );
    };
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
    const clientId = created.body.clientId as string;
    state.model.mockImplementationOnce(async ({ toolTurn, signal }) => {
      const call = {
        name: 'monitor',
        callId: 'monitor-call',
        args: { command: 'tail -f build.log' },
        isClientInitiated: false,
        prompt_id: PROMPT_ID,
      };
      await toolTurn!.execute(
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
        signal,
      );
      return { text: 'monitor started', model: 'test-model' };
    });
    const prompt = [{ type: 'text', text: 'watch the build' }];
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
        expect(status.body.hasActivePrompt).toBe(false);
      },
      { timeout: settleTimeoutMs() },
    );
    // Admission attached the record but nothing settled it: a live
    // observation loop is the only owner of its terminal write.
    // 受付（admission）時にレコードは紐付けられたが、まだ誰も決着させていない: 終端の書き込みを担えるのは、
    // 稼働中の監視（observation）ループだけである。
    expect((await readMonitorRun()).stopReason).toBeNull();
    expect((await readMonitorRun()).run.state).toBe('running');
    expect((await readMonitorRun()).run.execution).toBe('running_attached');
    expect(stop).not.toHaveBeenCalled();
    expect(
      (
        await headers(supertest(server).delete(`/session/${SESSION_ID}`)).set(
          'X-Qwen-Client-Id',
          clientId,
        )
      ).status,
    ).toBe(204);
    expect(stop).toHaveBeenCalledTimes(1);
    const settled = await readMonitorRun();
    expect(settled.stopReason).toBe('stop_requested');
    expect(settled.run.state).toBe('cancelled');
    expect(settled.run.execution).toBe('settled');
  });

  // 【補足】前のテストと同じ手順だが、ランタイムの release が 409 runtime_session_busy で拒否される場合。
  // 解放が成功したと証明できないため、セッションは recoveryBlocked になり、close 後の Monitor レコードは
  // stop_requested ではなく recovery_blocked / runtime_lost / outcome_unknown（結果不明）として残ることを確認する。
  // 実際にはタスクがまだ動いているかもしれないのに「停止した」と記録すると、後で再構築（rebuild）できなくなる。
  it('parks a Monitor on runtime_lost when the Session closes over a refused release', async () => {
    domainEnablement.monitorRun = true;
    vi.spyOn(HostedWorkspaceBroker.prototype, 'warm').mockResolvedValue();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire').mockImplementation(
      async function (this: HostedWorkspaceBroker) {
        this.runtime = {
          bindingId: 'binding-1',
          generation: '1',
          workspaceGeneration: '1',
        };
      },
    );
    // The turn's terminal settlement rides this release; a busy refusal
    // leaves the Runtime's sweep unproven: the Session is still here, so
    // is every task it hosted, stopped or not — nobody may say which.
    //
    // 日本語
    // ターンの終端の決着はこの release に依存する。busy による拒否は、ランタイムの掃除（sweep）が済んだことを
    // 証明しない: セッションはまだここにあり、そこでホストしていたタスクもすべて（止まっていようといまいと）残っている。
    // どちらなのかは誰にも言えない。
    vi.spyOn(HostedWorkspaceBroker.prototype, 'release').mockRejectedValue(
      new HostedWorkspaceBrokerRejection(409, 'runtime_session_busy'),
    );
    vi.spyOn(
      HostedWorkspaceBroker.prototype,
      'registerPublisher',
    ).mockResolvedValue('1');
    vi.spyOn(HostedWorkspaceBroker.prototype, 'prepareV3').mockResolvedValue({
      executionCallId: 'monitor-execution',
      runtimeBindingId: 'binding-1',
      bindingGeneration: '1',
    });
    vi.spyOn(HostedWorkspaceBroker.prototype, 'executeV3').mockResolvedValue({
      executionStatus: 'success',
      responseParts: [
        {
          text: 'Monitor watch started under unit qwen-mon-rt. It keeps running after this result and holds its Runtime until it exits; read its status and output through the task surface.',
        },
      ],
      capture: {
        captureStatus: 'detached',
        captureReason: null,
        manifest: null,
        previewTruncated: false,
        deliveryStatus: 'pending',
      },
    });
    vi.spyOn(
      HostedWorkspaceBroker.prototype,
      'acknowledgeV3',
    ).mockResolvedValue();
    state.publicationRequest.mockImplementation(
      async (_resources, route, _body) => {
        if (route === '/grants') return { state: 'OPEN' };
        throw new Error('Unexpected publication route ' + route);
      },
    );
    const stop = vi.spyOn(HostedMonitorLoop.prototype, 'stop');
    const key = {
      tenantId: 'tenant',
      workspaceId: 'workspace',
      sessionId: SESSION_ID,
    };
    const readMonitorRun = async () => {
      const journal = await LocalJsonlManagedSessionJournalStore.read({
        transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
        runtimeBaseDir: state.root,
        sessionKey: key,
      });
      const commits = journal.events.filter(
        (event) =>
          event.kind === 'domain.committed' &&
          event.payload['domain'] === 'monitor_run',
      );
      expect(commits.length).toBeGreaterThan(0);
      const ref = assertManagedSessionDurableRef(
        commits.at(-1)!.payload['recordRef'],
        'monitor_run record',
      );
      return parseMonitorRun(
        JSON.parse(
          (
            await LocalManagedSessionResourceStore.create({
              runtimeBaseDir: state.root,
              sessionKey: key,
            }).read(ref)
          ).toString('utf8'),
        ),
      );
    };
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
    const clientId = created.body.clientId as string;
    state.model.mockImplementationOnce(async ({ toolTurn, signal }) => {
      const call = {
        name: 'monitor',
        callId: 'monitor-call',
        args: { command: 'tail -f build.log' },
        isClientInitiated: false,
        prompt_id: PROMPT_ID,
      };
      await toolTurn!.execute(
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
        signal,
      );
      return { text: 'monitor started', model: 'test-model' };
    });
    const prompt = [{ type: 'text', text: 'watch the build' }];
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
        expect(status.body.hasActivePrompt).toBe(false);
        expect(status.body.recoveryBlocked).toBe(true);
      },
      { timeout: settleTimeoutMs() },
    );
    expect((await readMonitorRun()).stopReason).toBeNull();
    expect((await readMonitorRun()).run.execution).toBe('running_attached');
    expect(
      (
        await headers(supertest(server).delete(`/session/${SESSION_ID}`)).set(
          'X-Qwen-Client-Id',
          clientId,
        )
      ).status,
    ).toBe(204);
    // The loop still ends locally — only the record claim changes: the
    // Runtime was never told anything stopped, so the run must keep an
    // unproven end with its rebuild path, never mint stop_requested.
    //
    // 日本語
    // 監視ループ自体はローカルで終了する — 変わるのはレコードの主張内容だけ: ランタイムには何かが止まったとは
    // 一度も伝わっていないので、実行記録は再構築の道筋を持つ「証明されていない終了」のままでなければならず、
    // stop_requested を作り出してはならない。
    expect(stop).toHaveBeenCalledTimes(1);
    const parked = await readMonitorRun();
    expect(parked.stopReason).toBeNull();
    expect(parked.run.state).toBe('recovery_blocked');
    expect(parked.run.reason).toBe('runtime_lost');
    expect(parked.run.execution).toBe('outcome_unknown');
  });

  // 【補足】ツールを実行したターンが、各種「リカバリーが必要」エラー（ツール / MCP / フック / LLM リクエスト準備）で
  // recoveryBlocked になった場合でも、ワークスペースのマウント（ストレージへの接続権）だけは releaseMount で返却し、
  // ランタイム全体の release は呼ばないことを確認する（#13800）。
  // マウントを握ったままだと同じストレージを使う後続のツールターンがすべて詰まる。一方でランタイム自体は
  // リカバリー処理のために READY のまま残しておく必要がある。
  it.each([
    ['Tool', () => new HostedToolRecoveryRequiredError(new Error('x'))],
    ['MCP', () => new HostedMcpRecoveryRequiredError()],
    ['Hook', () => new HostedHookRecoveryRequiredError()],
    ['LLM preparation', () => new LlmRequestPreparationError(new Error('x'))],
  ] as const)(
    'returns the Workspace mount when a tool turn goes recovery blocked through a %s error',
    async (_label, blockError) => {
      vi.spyOn(HostedWorkspaceBroker.prototype, 'warm').mockResolvedValue();
      vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire').mockImplementation(
        async function (this: HostedWorkspaceBroker) {
          this.runtime = {
            bindingId: 'binding',
            generation: '1',
            workspaceGeneration: '1',
          };
        },
      );
      vi.spyOn(HostedWorkspaceBroker.prototype, 'prepare').mockResolvedValue(
        '55555555-5555-4555-8555-555555555555',
      );
      vi.spyOn(HostedWorkspaceBroker.prototype, 'execute').mockResolvedValue({
        executionStatus: 'success',
        responseParts: [{ text: 'original result' }],
      });
      vi.spyOn(
        HostedWorkspaceBroker.prototype,
        'fileHistory',
      ).mockResolvedValue({
        ownerSessionId: SESSION_ID,
        snapshots: [],
        files: {},
      });
      vi.spyOn(
        HostedWorkspaceBroker.prototype,
        'workspaceContext',
      ).mockResolvedValue([]);
      const release = vi
        .spyOn(HostedWorkspaceBroker.prototype, 'release')
        .mockResolvedValue();
      const releaseMount = vi
        .spyOn(HostedWorkspaceBroker.prototype, 'releaseMount')
        .mockResolvedValue();
      // 【補足】mountClaim はこのターンのマウント取得を識別する「クレーム」。返却がこのターンのものかを絞り込むのに使う。
      vi.spyOn(HostedWorkspaceBroker.prototype, 'mountClaim').mockReturnValue(
        'route-claim',
      );
      state.model.mockImplementationOnce(async ({ toolTurn, signal }) => {
        const call = {
          name: 'read_file',
          callId: 'blocked-tool',
          args: { file_path: 'gone.txt' },
          isClientInitiated: false,
          prompt_id: PROMPT_ID,
        };
        await toolTurn!.execute(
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
          signal,
        );
        throw blockError();
      });
      const server = await app(true);
      const created = await headers(supertest(server).post('/session')).send({
        sessionId: SESSION_ID,
        sessionScope: 'thread',
        managedSessionStore: store(),
        toolProfile: 'hosted-workspace-shell/1',
      });
      expect(created.status).toBe(200);
      const clientId = created.body.clientId as string;
      const prompt = [{ type: 'text', text: 'read gone' }];
      const payloadDigest = `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`;
      await headers(supertest(server).post(`/session/${SESSION_ID}/prompt`))
        .set('X-Qwen-Client-Id', clientId)
        .send({ prompt, promptId: PROMPT_ID, payloadDigest })
        .expect(202);
      await vi.waitFor(
        async () => {
          const status = await headers(
            supertest(server).get(`/session/${SESSION_ID}/status`),
          ).set('X-Qwen-Client-Id', clientId);
          expect(status.body.hasActivePrompt).toBe(false);
          expect(status.body.recoveryBlocked).toBe(true);
        },
        { timeout: settleTimeoutMs() },
      );
      // #13800: the blocked turn's mount lease must go back — a leaked
      // lease wedged every later tool turn on the same storage — while the
      // Runtime Session stays READY for the recovery fleet: exactly one
      // handback under this turn's claim (another test's owed chain may
      // still reach the prototype under its own), the RELEASED-forever
      // full release never.
      //
      // 日本語
      // #13800: ブロックされたターンのマウントのリースは返却されなければならない — リースが漏れると、同じストレージ上の
      // 後続のツールターンがすべて固まった — 一方でランタイムセッションはリカバリー用フリートのために READY のまま残す:
      // このターンのクレームの下でちょうど 1 回だけ返却し（別テストで積まれた負債の連鎖が、自身のクレームで
      // プロトタイプに届くことはありうる）、二度と戻らない RELEASED にする完全な release は決して呼ばない。
      expect(
        releaseMount.mock.calls.filter(([claim]) => claim === 'route-claim'),
      ).toHaveLength(1);
      expect(release).not.toHaveBeenCalled();
      await headers(supertest(server).delete(`/session/${SESSION_ID}`)).set(
        'X-Qwen-Client-Id',
        clientId,
      );
    },
  );

  // 【補足】ターン自体は決着したが、後始末負債として残った完全な release が失敗し（503 runtime_unavailable）
  // セッションがパーク（recoveryBlocked）された場合でも、マウントは返却されることを確認する。
  it('returns the Workspace mount when a settled turn parks with its cleanup still owed (#13800)', async () => {
    // The warm answer names the Runtime, so the turn owes its release to
    // the cleanup debt rather than to finish().
    //
    // 日本語
    // warm の応答がランタイムを名指しするので、ターンは release を finish() ではなく後始末負債として負う。
    // 【補足】named は this.runtime を設定する関数。warm と acquire の両方にこの実装を使う。
    // function 式を使うのは、アロー関数だと this がモック対象のインスタンスに束縛されないため。
    const named = async function (this: HostedWorkspaceBroker) {
      this.runtime = {
        bindingId: 'binding',
        generation: '1',
        workspaceGeneration: '1',
      };
    };
    vi.spyOn(HostedWorkspaceBroker.prototype, 'warm').mockImplementation(named);
    vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire').mockImplementation(
      named,
    );
    vi.spyOn(HostedWorkspaceBroker.prototype, 'prepare').mockResolvedValue(
      '55555555-5555-4555-8555-555555555555',
    );
    vi.spyOn(HostedWorkspaceBroker.prototype, 'execute').mockResolvedValue({
      executionStatus: 'success',
      responseParts: [{ text: 'original result' }],
    });
    vi.spyOn(HostedWorkspaceBroker.prototype, 'fileHistory').mockResolvedValue({
      ownerSessionId: SESSION_ID,
      snapshots: [],
      files: {},
    });
    vi.spyOn(
      HostedWorkspaceBroker.prototype,
      'workspaceContext',
    ).mockResolvedValue([]);
    // The turn settles, but its owed full release cannot land.
    // ターンは決着するが、負っている完全な release は成功しない。
    vi.spyOn(HostedWorkspaceBroker.prototype, 'release').mockRejectedValue(
      new HostedWorkspaceBrokerRejection(503, 'runtime_unavailable'),
    );
    const releaseMount = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'releaseMount')
      .mockResolvedValue();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'mountClaim').mockReturnValue(
      'cleanup-claim',
    );
    state.model.mockImplementationOnce(async ({ toolTurn, signal }) => {
      const call = {
        name: 'read_file',
        callId: 'read',
        args: { file_path: 'a.txt' },
        isClientInitiated: false,
        prompt_id: PROMPT_ID,
      };
      await toolTurn!.execute(
        [call],
        [
          {
            functionCall: { id: call.callId, name: call.name, args: call.args },
          },
        ],
        'test-model',
        signal,
      );
      await toolTurn!.consumeResults();
      return { text: 'done', model: 'test-model' };
    });
    const server = await app(true);
    const created = await headers(supertest(server).post('/session')).send({
      sessionId: SESSION_ID,
      sessionScope: 'thread',
      managedSessionStore: store(),
      toolProfile: 'hosted-workspace-files/1',
    });
    expect(created.status).toBe(200);
    const clientId = created.body.clientId as string;
    const prompt = [{ type: 'text', text: 'read a' }];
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
        expect(status.body.hasActivePrompt).toBe(false);
        expect(status.body.recoveryBlocked).toBe(true);
      },
      { timeout: settleTimeoutMs() },
    );
    // The cleanup keeps owing its full release; the mount is not held
    // hostage to it.
    //
    // 日本語
    // 後始末は完全な release を負い続けるが、マウントはそれの人質にはならない。
    expect(
      releaseMount.mock.calls.filter(([claim]) => claim === 'cleanup-claim'),
    ).toHaveLength(1);
  });

  // 【補足】後始末負債を負ったターンが、終端レコード（turn_result）をジャーナルに書けなかった場合も、
  // マウントは返却され、完全な release は呼ばれない（永続的な終端の後ろで負債のまま残る）ことを確認する。
  // ManagedSessionRecordSink.write を包み、turn_result システムレコードの書き込みだけを失敗させている。
  it('returns the Workspace mount when a turn owing its cleanup cannot write its terminal record (#13800)', async () => {
    // The warm answer names the Runtime, so the turn owes its release to
    // the cleanup debt; a terminal write that never lands skips that
    // cleanup and parks the Session blocked.
    //
    // 日本語
    // warm の応答がランタイムを名指しするので、ターンは release を後始末負債として負う。
    // 終端の書き込みが成功しなければその後始末は飛ばされ、セッションは blocked としてパークされる。
    const named = async function (this: HostedWorkspaceBroker) {
      this.runtime = {
        bindingId: 'binding',
        generation: '1',
        workspaceGeneration: '1',
      };
    };
    vi.spyOn(HostedWorkspaceBroker.prototype, 'warm').mockImplementation(named);
    vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire').mockImplementation(
      named,
    );
    vi.spyOn(HostedWorkspaceBroker.prototype, 'prepare').mockResolvedValue(
      '55555555-5555-4555-8555-555555555555',
    );
    vi.spyOn(HostedWorkspaceBroker.prototype, 'execute').mockResolvedValue({
      executionStatus: 'success',
      responseParts: [{ text: 'original result' }],
    });
    vi.spyOn(HostedWorkspaceBroker.prototype, 'fileHistory').mockResolvedValue({
      ownerSessionId: SESSION_ID,
      snapshots: [],
      files: {},
    });
    vi.spyOn(
      HostedWorkspaceBroker.prototype,
      'workspaceContext',
    ).mockResolvedValue([]);
    const release = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'release')
      .mockResolvedValue();
    const releaseMount = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'releaseMount')
      .mockResolvedValue();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'mountClaim').mockReturnValue(
      'terminal-claim',
    );
    const originalWrite = ManagedSessionRecordSink.prototype.write;
    vi.spyOn(ManagedSessionRecordSink.prototype, 'write').mockImplementation(
      function (this: ManagedSessionRecordSink, record) {
        if (record.type === 'system' && record.subtype === 'turn_result')
          return Promise.reject(new Error('terminal write lost'));
        return originalWrite.call(this, record);
      },
    );
    state.model.mockImplementationOnce(async ({ toolTurn, signal }) => {
      const call = {
        name: 'read_file',
        callId: 'read',
        args: { file_path: 'a.txt' },
        isClientInitiated: false,
        prompt_id: PROMPT_ID,
      };
      await toolTurn!.execute(
        [call],
        [
          {
            functionCall: { id: call.callId, name: call.name, args: call.args },
          },
        ],
        'test-model',
        signal,
      );
      await toolTurn!.consumeResults();
      return { text: 'done', model: 'test-model' };
    });
    const server = await app(true);
    const created = await headers(supertest(server).post('/session')).send({
      sessionId: SESSION_ID,
      sessionScope: 'thread',
      managedSessionStore: store(),
      toolProfile: 'hosted-workspace-files/1',
    });
    expect(created.status).toBe(200);
    const clientId = created.body.clientId as string;
    const prompt = [{ type: 'text', text: 'read a' }];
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
        expect(status.body.hasActivePrompt).toBe(false);
        expect(status.body.recoveryBlocked).toBe(true);
      },
      { timeout: settleTimeoutMs() },
    );
    // The full release stays owed behind the durable terminal; only the
    // mount goes back.
    //
    // 日本語
    // 完全な release は永続的な終端の後ろで負債のまま残る。返却されるのはマウントだけ。
    expect(release).not.toHaveBeenCalled();
    expect(
      releaseMount.mock.calls.filter(([claim]) => claim === 'terminal-claim'),
    ).toHaveLength(1);
  });

  // 【補足】ターンの通常の release が 409 runtime_session_held（ランタイムがタスクを保持中）で拒否される
  // 「設計上の保持（hold）」の場合、ターンは正常に決着し（recoveryBlocked にならない）、
  // セッションの close 時に drain 付き release（{ drain: true }）でランタイムを返すことを確認する（#13856）。
  // release.mock.calls は呼び出しごとの引数配列。1 回目は引数なし、2 回目は { drain: true }。
  it('drains a turn-held Runtime at close through the drain arm (#13856)', async () => {
    // The designed hold: the turn's routine release is refused
    // `runtime_session_held`, the turn settles clean (no recovery park),
    // and the Session's close owes the Runtime's drain release.
    //
    // 日本語
    // 設計上の保持: ターンの通常の release は `runtime_session_held` で拒否され、ターンはきれいに決着し
    // （リカバリーのパークなし）、セッションの close がランタイムの drain release を負う。
    vi.spyOn(HostedWorkspaceBroker.prototype, 'warm').mockResolvedValue();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire').mockResolvedValue();
    vi.spyOn(
      HostedWorkspaceBroker.prototype,
      'activeHoldRuntimeSessionIds',
    ).mockResolvedValue([]);
    vi.spyOn(HostedWorkspaceBroker.prototype, 'prepare').mockResolvedValue(
      randomUUID(),
    );
    vi.spyOn(HostedWorkspaceBroker.prototype, 'execute').mockResolvedValue({
      executionStatus: 'not_started',
      responseParts: [],
      capture: null,
      error: { message: 'not run' },
    });
    const release = vi.spyOn(HostedWorkspaceBroker.prototype, 'release');
    // 【補足】mockRejectedValueOnce で 1 回目だけ拒否、以降は mockResolvedValue で成功させる。
    release.mockRejectedValueOnce(
      new HostedWorkspaceBrokerRejection(409, 'runtime_session_held'),
    );
    release.mockResolvedValue();
    vi.spyOn(
      HostedWorkspaceBroker.prototype,
      'registerPublisher',
    ).mockResolvedValue('1');
    const server = await app(true);
    const created = await headers(supertest(server).post('/session'))
      .send({
        sessionId: SESSION_ID,
        sessionScope: 'thread',
        managedSessionStore: store(),
        toolProfile: 'hosted-workspace-shell/1',
      })
      .expect(200);
    const clientId = created.body.clientId as string;
    state.model.mockImplementationOnce(async ({ toolTurn, signal }) => {
      const call = {
        name: 'run_shell_command',
        callId: 'shell',
        args: { command: 'printf hello' },
        isClientInitiated: false,
        prompt_id: PROMPT_ID,
      };
      await toolTurn!.execute(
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
        signal,
      );
      await toolTurn!.consumeResults();
      return { text: 'done', model: 'test-model' };
    });
    const prompt = [{ type: 'text', text: 'run command' }];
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
        expect(status.body.hasActivePrompt).toBe(false);
        // The designed hold is not a wedge: the Session stays healthy.
        // 設計上の保持は固着（wedge）ではない: セッションは健全なままである。
        expect(status.body.recoveryBlocked).toBe(false);
      },
      { timeout: settleTimeoutMs() },
    );
    expect(release).toHaveBeenCalledTimes(1);
    expect(release.mock.calls[0]).toEqual([]);
    expect(
      (
        await headers(supertest(server).delete(`/session/${SESSION_ID}`)).set(
          'X-Qwen-Client-Id',
          clientId,
        )
      ).status,
    ).toBe(204);
    // The close handed the held Runtime back through the drain arm.
    // close は保持していたランタイムを drain の経路で返却した。
    expect(release).toHaveBeenCalledTimes(2);
    expect(release.mock.calls[1]).toEqual([{ drain: true }]);
  });

  // 【補足】close 時の drain release が 404 runtime_session_not_found（ランタイムが既に消えている）を返した場合、
  // 止めるべきものは何も残っていないので close は 204 で成功することを確認する（#13856 R1-1）。
  it('closes a Session whose held Runtime is already gone (#13856 R1-1)', async () => {
    // The held turn's Runtime is already gone by the close: the drain's 404
    // names nothing left to stop, so the close tolerates it and answers 204
    // rather than wedging on a 503 over a Session that can never close.
    //
    // 日本語
    // 保持していたターンのランタイムは close の時点で既に消えている: drain の 404 は止めるべきものが何も残って
    // いないことを示すので、close はそれを許容して 204 を返す。決して閉じられないセッションに対して 503 で
    // 固着することはしない。
    vi.spyOn(HostedWorkspaceBroker.prototype, 'warm').mockResolvedValue();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire').mockResolvedValue();
    vi.spyOn(
      HostedWorkspaceBroker.prototype,
      'activeHoldRuntimeSessionIds',
    ).mockResolvedValue([]);
    vi.spyOn(HostedWorkspaceBroker.prototype, 'prepare').mockResolvedValue(
      randomUUID(),
    );
    vi.spyOn(HostedWorkspaceBroker.prototype, 'execute').mockResolvedValue({
      executionStatus: 'not_started',
      responseParts: [],
      capture: null,
      error: { message: 'not run' },
    });
    const release = vi.spyOn(HostedWorkspaceBroker.prototype, 'release');
    release.mockRejectedValueOnce(
      new HostedWorkspaceBrokerRejection(409, 'runtime_session_held'),
    );
    release.mockRejectedValueOnce(
      new HostedWorkspaceBrokerRejection(404, 'runtime_session_not_found'),
    );
    vi.spyOn(
      HostedWorkspaceBroker.prototype,
      'registerPublisher',
    ).mockResolvedValue('1');
    const server = await app(true);
    const created = await headers(supertest(server).post('/session'))
      .send({
        sessionId: SESSION_ID,
        sessionScope: 'thread',
        managedSessionStore: store(),
        toolProfile: 'hosted-workspace-shell/1',
      })
      .expect(200);
    const clientId = created.body.clientId as string;
    state.model.mockImplementationOnce(async ({ toolTurn, signal }) => {
      const call = {
        name: 'run_shell_command',
        callId: 'shell',
        args: { command: 'printf hello' },
        isClientInitiated: false,
        prompt_id: PROMPT_ID,
      };
      await toolTurn!.execute(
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
        signal,
      );
      await toolTurn!.consumeResults();
      return { text: 'done', model: 'test-model' };
    });
    const prompt = [{ type: 'text', text: 'run command' }];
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
        expect(status.body.hasActivePrompt).toBe(false);
        expect(status.body.recoveryBlocked).toBe(false);
      },
      { timeout: settleTimeoutMs() },
    );
    expect(
      (
        await headers(supertest(server).delete(`/session/${SESSION_ID}`)).set(
          'X-Qwen-Client-Id',
          clientId,
        )
      ).status,
    ).toBe(204);
    expect(release).toHaveBeenCalledTimes(2);
    expect(release.mock.calls[1]).toEqual([{ drain: true }]);
  });

  // 【補足】プロセス再起動後の置き換え load で、ランタイムの drain 義務が復元されることを確認する（#13930 R1-2）。
  // prewriteShellProfileSession()（このファイル末尾付近で定義）で、前のプロセスが作ったセッションのジャーナルを用意し、
  // Broker の activeHoldRuntimeSessionIds() が保持中のランタイムセッション ID を 2 つ返すようにする。
  // load 時には release を呼ばず（義務の追加のみ）、close 時に両方へ { drain: true } で release することを、
  // release.mock.contexts（各呼び出し時の this = Broker インスタンス）の runtimeSessionId で検証する。
  it('restores the held-Runtime drain obligation on a replacement load (#13930 R1-2)', async () => {
    // A restart empties the in-memory held set; the close's drain
    // obligation survives only when the load restores it from the Broker's
    // durable hold rows. The prewritten Session below belongs to a process
    // that died before any close could drain; the Broker still lists the
    // held Runtime Session, so the load must restore the obligation and
    // this process's close must hand the Runtime back through the drain
    // arm. Without the load-time restore the final assertions are red:
    // the fresh process's set is empty and its close drains nothing. The
    // second id is digest-shaped: alongside the cardinality pin (every
    // restored entry drains, not just the first) it carries the close's
    // hostedRuntimeSessionId mapping end-to-end — an already path-safe
    // answer must come back verbatim (#13986 R1-1).
    //
    // 日本語
    // 再起動するとメモリー上の held（保持中）集合は空になる。close の drain 義務が生き残るのは、load が Broker の
    // 永続的な hold 行からそれを復元したときだけである。下で事前に書き込むセッションは、close が drain する前に
    // 死んだプロセスのもの。Broker はまだ保持中のランタイムセッションを列挙するので、load は義務を復元し、
    // このプロセスの close は drain の経路でランタイムを返却しなければならない。load 時の復元がなければ最後の
    // アサーションは失敗する: 新しいプロセスの集合は空で、その close は何も drain しない。2 つ目の ID は digest 形式:
    // 件数の固定（最初の 1 件だけでなく復元したすべての項目が drain される）に加えて、close での
    // hostedRuntimeSessionId の対応付けを端から端まで通す — 既にパスとして安全な値はそのまま返ってこなければならない
    // （#13986 R1-1）。
    await prewriteShellProfileSession();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'warm').mockResolvedValue();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire').mockImplementation(
      async function (this: HostedWorkspaceBroker) {
        this.runtime = {
          bindingId: 'binding-1',
          generation: '1',
          workspaceGeneration: '1',
        };
      },
    );
    const release = vi.spyOn(HostedWorkspaceBroker.prototype, 'release');
    release.mockResolvedValue();
    const restored = [PROMPT_ID, `wake-${'a'.repeat(64)}`];
    const activeHolds = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'activeHoldRuntimeSessionIds')
      .mockResolvedValue(restored);
    const server = await app(true);
    const loaded = await headers(
      supertest(server).post(`/session/${SESSION_ID}/load`),
    )
      .send({ managedSessionStore: store() })
      .expect(200);
    expect(activeHolds).toHaveBeenCalledTimes(1);
    // The load is additive: it restores the obligation and never discharges
    // it — only the close drains (#13986 R1-2).
    //
    // 日本語
    // load は追加のみ: 義務を復元するが決して清算しない — drain するのは close だけ（#13986 R1-2）。
    expect(release).not.toHaveBeenCalled();
    expect(
      (
        await headers(supertest(server).delete(`/session/${SESSION_ID}`)).set(
          'X-Qwen-Client-Id',
          loaded.body.clientId as string,
        )
      ).status,
    ).toBe(204);
    expect(release).toHaveBeenCalledTimes(2);
    expect(release.mock.calls).toEqual([[{ drain: true }], [{ drain: true }]]);
    expect(
      // 【補足】mock.contexts は TypeScript 上 unknown[] 扱いなので、as でBroker 配列に型付けしている。
      (release.mock.contexts as HostedWorkspaceBroker[])
        .map((broker) => broker.runtimeSessionId)
        .sort(),
    ).toEqual([...restored].sort());
  });

  // 【補足】ID の形（プレフィックス）だけで「設定スコープのオーナー（config-scoped owner）」とみなして drain 対象から
  // 除外してはいけない、ということを確認する（R1-2）。拡張バンドルを持たないセッションにはそもそもオーナーが居ないので、
  // extensions-components- で始まる ID も通常のターンの義務として drain される。
  // 【補足】close は lifecycle ルートの settle_resources フェーズ（ライフサイクルプロトコル 2）で行っている。
  it('drains a prefix-shaped turn id when the Session owns no config-scoped owner (R1-2)', async () => {
    // A channel inputId is client-chosen and only length-bounded, so a turn
    // can carry the owner prefix without being an owner. This Session has no
    // extension bundle and therefore no config-scoped owner at all: both
    // restored ids are ordinary obligations and both must drain. Exempting by
    // id shape would strand the first one for the rest of its life. The
    // ownership-positive case lives beside the R13-1 fixture, where an active
    // bundle really constructs the id.
    //
    // 日本語
    // チャネルの inputId はクライアントが選ぶ値で、長さしか制限されていない。そのためオーナーでなくても
    // オーナーのプレフィックスを持つターンがありうる。このセッションには拡張バンドルが無く、したがって
    // 設定スコープのオーナーは一切居ない: 復元した 2 つの ID はどちらも通常の義務で、両方 drain されなければならない。
    // ID の形で除外すると、1 つ目は以後ずっと取り残される。オーナーである側のケースは、有効なバンドルが実際に
    // その ID を組み立てる R13-1 のフィクスチャの隣にある。
    await prewriteShellProfileSession();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'warm').mockResolvedValue();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire').mockImplementation(
      async function (this: HostedWorkspaceBroker) {
        this.runtime = {
          bindingId: 'binding-1',
          generation: '1',
          workspaceGeneration: '1',
        };
      },
    );
    const release = vi.spyOn(HostedWorkspaceBroker.prototype, 'release');
    release.mockResolvedValue();
    const prefixShaped = `extensions-components-${'e'.repeat(64)}`;
    const activeHolds = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'activeHoldRuntimeSessionIds')
      .mockResolvedValue([prefixShaped, PROMPT_ID]);
    const server = await app(true);
    const loaded = await headers(
      supertest(server).post(`/session/${SESSION_ID}/load`),
    )
      .send({ managedSessionStore: store() })
      .expect(200);
    expect(activeHolds).toHaveBeenCalledTimes(1);
    const resident = capturedWakeSession();
    // The premise, asserted: no bundle, so nothing here is an owner.
    // 前提をアサートする: バンドルが無いので、ここには何のオーナーも居ない。
    expect(resident.hooks).toBeUndefined();
    expect(resident.heldRuntimeTurns.has(prefixShaped)).toBe(true);
    await headers(supertest(server).post(`/session/${SESSION_ID}/lifecycle`))
      .set('X-Qwen-Client-Id', loaded.body.clientId as string)
      .send({
        protocolVersion: 2,
        phase: 'settle_resources',
        kind: 'close',
        toolProfile: 'hosted-workspace-shell/1',
        sessionKey: resident.managed.authority.sessionHeader.sessionKey,
        authority: {
          operationId: 'close-prefix-shaped-turn',
          claimGeneration: 1,
        },
      })
      .expect(200);
    const releasedIds = (release.mock.contexts as HostedWorkspaceBroker[]).map(
      (broker) => broker.runtimeSessionId,
    );
    expect(releasedIds).toContain(PROMPT_ID);
    expect(releasedIds).toContain(prefixShaped);
  });

  // 【補足】ワーカー再起動後、新しい Broker が復元された hold を drain できず 503 runtime_reconciliation_required
  // （再試行可能と宣言された応答）を返した場合でも、close はそれを許容してセッションをレジストリから外すことを確認する
  // （#13986 R2-1）。2 回目の DELETE が 404 になることで、レジストリから消えたことを確かめる。
  it('closes a Session whose restored hold the restarted Broker cannot drain (#13986 R2-1)', async () => {
    // A worker restart takes the Harness and the Broker down together. The
    // replacement Broker no longer holds the Runtime Session in memory and
    // cannot prove its release, so the drain of a restored hold answers the
    // declared-retryable 503 runtime_reconciliation_required — the
    // Workspace-level cascade owns the Runtime from there. The close must
    // tolerate that answer and retire the Session: before the tolerance the
    // same DELETE rethrew ahead of sessions.delete, answered 503 on every
    // retry, and the reload re-seeded the id — the Session could never
    // leave the registry. The unproven drain still parks the monitor-loop
    // settle on runtime_lost rather than stop_requested.
    //
    // 日本語
    // ワーカーの再起動では、ハーネスと Broker が一緒に落ちる。置き換わった Broker はもはやランタイムセッションを
    // メモリー上に保持しておらず、その解放を証明できない。そのため復元された hold の drain は、再試行可能と
    // 宣言された 503 runtime_reconciliation_required を返す — そこから先はワークスペース単位のカスケードが
    // ランタイムを所有する。close はその応答を許容してセッションを退役させなければならない: この許容が入る前は、
    // 同じ DELETE が sessions.delete より前に例外を再送出し、リトライのたびに 503 を返し、再 load が ID を
    // 再投入していた — セッションは決してレジストリから抜けられなかった。証明されない drain は、依然として
    // 監視ループの決着を stop_requested ではなく runtime_lost にパークする。
    await prewriteShellProfileSession();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'warm').mockResolvedValue();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire').mockImplementation(
      async function (this: HostedWorkspaceBroker) {
        this.runtime = {
          bindingId: 'binding-1',
          generation: '1',
          workspaceGeneration: '1',
        };
      },
    );
    const release = vi.spyOn(HostedWorkspaceBroker.prototype, 'release');
    release.mockRejectedValue(
      new HostedWorkspaceBrokerRejection(
        503,
        'runtime_reconciliation_required',
      ),
    );
    vi.spyOn(
      HostedWorkspaceBroker.prototype,
      'activeHoldRuntimeSessionIds',
    ).mockResolvedValue([PROMPT_ID]);
    const server = await app(true);
    const loaded = await headers(
      supertest(server).post(`/session/${SESSION_ID}/load`),
    )
      .send({ managedSessionStore: store() })
      .expect(200);
    await headers(supertest(server).delete(`/session/${SESSION_ID}`))
      .set('X-Qwen-Client-Id', loaded.body.clientId as string)
      .expect(204);
    // The Session left the registry: a second close finds nothing to close.
    // セッションはレジストリから外れた: 2 回目の close は閉じる対象を見つけられない。
    await headers(supertest(server).delete(`/session/${SESSION_ID}`))
      .set('X-Qwen-Client-Id', loaded.body.clientId as string)
      .expect(404);
  });

  // 【補足】hold の一覧照会（activeHoldRuntimeSessionIds）自体が失敗した場合は、ログを出して義務なしで load を
  // 成功させる（load を失敗させない）、という宣言済みの劣化動作（degrade）を確認する（#13930 R1-2）。
  // close は何も drain しない。
  it('loads without the drain obligation when the restore query fails (#13930 R1-2)', async () => {
    // The declared degrade: a failed active-holds query logs and loads
    // without the obligation — never a failed load in the restart window
    // this slice serves. The close then drains nothing.
    //
    // 日本語
    // 宣言済みの劣化動作: active-holds の照会が失敗したらログを出し、義務なしで load する — このスライスが扱う
    // 再起動の時間帯で load を失敗させることは決してしない。その後の close は何も drain しない。
    await prewriteShellProfileSession();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'warm').mockResolvedValue();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire').mockImplementation(
      async function (this: HostedWorkspaceBroker) {
        this.runtime = {
          bindingId: 'binding-1',
          generation: '1',
          workspaceGeneration: '1',
        };
      },
    );
    const release = vi.spyOn(HostedWorkspaceBroker.prototype, 'release');
    release.mockResolvedValue();
    const activeHolds = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'activeHoldRuntimeSessionIds')
      .mockRejectedValue(new Error('broker unreachable'));
    const server = await app(true);
    const loaded = await headers(
      supertest(server).post(`/session/${SESSION_ID}/load`),
    )
      .send({ managedSessionStore: store() })
      .expect(200);
    expect(activeHolds).toHaveBeenCalledTimes(1);
    expect(
      (
        await headers(supertest(server).delete(`/session/${SESSION_ID}`)).set(
          'X-Qwen-Client-Id',
          loaded.body.clientId as string,
        )
      ).status,
    ).toBe(204);
    // No obligation was restored, so the close drains nothing.
    // 義務は復元されなかったので、close は何も drain しない。
    expect(release).not.toHaveBeenCalled();
  });

  // 【補足】新規作成（create）されたセッションには hold 行が存在しないので、保持中ランタイムの一覧照会は
  // 行わない（load 専用）ことを確認する（#13930 R1-2）。
  it('never queries the held-Runtime inventory on a fresh create (#13930 R1-2)', async () => {
    // A created Session has no hold rows: the restore read is load-only.
    // 新規作成されたセッションには hold 行が無い: 復元のための読み取りは load のときだけ行う。
    const activeHolds = vi.spyOn(
      HostedWorkspaceBroker.prototype,
      'activeHoldRuntimeSessionIds',
    );
    const server = await app(true);
    const created = await headers(supertest(server).post('/session'))
      .send({
        sessionId: SESSION_ID,
        sessionScope: 'thread',
        managedSessionStore: store(),
        toolProfile: 'hosted-workspace-shell/1',
      })
      .expect(200);
    expect(activeHolds).not.toHaveBeenCalled();
    await headers(supertest(server).delete(`/session/${SESSION_ID}`))
      .set('X-Qwen-Client-Id', created.body.clientId as string)
      .expect(204);
    expect(activeHolds).not.toHaveBeenCalled();
  });

  // 【補足】ライフサイクルプロトコル v2 の load では保持中ランタイムの一覧照会をしないことを確認する（#13986 R1-3）。
  it('never queries the held-Runtime inventory on a lifecycle-v2 load (#13986 R1-3)', async () => {
    // The set's only reader is the close's drain loop, which sits in the
    // v1-only close block: a v2 Session would restore an obligation its
    // close never drains — a dead Broker round trip on every load plus
    // in-memory state that reads as an armed drain and is not.
    //
    // 日本語
    // この集合を読むのは close の drain ループだけで、それは v1 専用の close ブロックにある: v2 のセッションが義務を
    // 復元しても、その close は決して drain しない — load のたびに無駄な Broker 往復が発生し、さらに「drain の準備が
    // 整っている」ように見えて実はそうでないメモリー上の状態が残るだけになる。
    await prewriteShellProfileSession();
    const activeHolds = vi.spyOn(
      HostedWorkspaceBroker.prototype,
      'activeHoldRuntimeSessionIds',
    );
    const server = await app(true);
    await headers(supertest(server).post(`/session/${SESSION_ID}/load`))
      .send({
        managedSessionStore: store(),
        toolProfile: 'hosted-workspace-shell/1',
        lifecycleProtocolVersion: 2,
        lifecycleAuthority: { operationId: 'v2-load', claimGeneration: 1 },
      })
      .expect(200);
    expect(activeHolds).not.toHaveBeenCalled();
  });

  // 【補足】MCP プロファイルのセッションの load でも保持中ランタイムの一覧照会をしないことを確認する（#13986 R3-1）。
  it('never queries the held-Runtime inventory for an MCP-profile load (#13986 R3-1)', async () => {
    // The 409 gate admits hosted-workspace-mcp/1 beside the workspace
    // profiles whenever brokerOptions is present, but an MCP-profile
    // Session has no tool turn and can never hold a background Runtime:
    // the restore read would be a dead Broker round trip on every load,
    // and a misleading could-not-restore line whenever the Broker is down.
    //
    // 日本語
    // 409 ゲートは brokerOptions があれば workspace 系プロファイルと並んで hosted-workspace-mcp/1 も受け入れるが、
    // MCP プロファイルのセッションにはツールターンが無く、バックグラウンドのランタイムを保持することもありえない:
    // 復元のための読み取りは load のたびの無駄な Broker 往復になり、Broker が落ちているときには「復元できなかった」
    // という紛らわしいログ行を出すことになる。
    await prewriteShellProfileSession('hosted-workspace-mcp/1');
    const activeHolds = vi.spyOn(
      HostedWorkspaceBroker.prototype,
      'activeHoldRuntimeSessionIds',
    );
    const server = await app(true);
    await headers(supertest(server).post(`/session/${SESSION_ID}/load`))
      .send({
        managedSessionStore: store(),
        toolProfile: 'hosted-workspace-mcp/1',
        mcpServers: [
          {
            serverId: 'demo',
            serverRevision: 1,
            definitionDigest: 'a'.repeat(64),
          },
        ],
      })
      .expect(200);
    expect(activeHolds).not.toHaveBeenCalled();
  });

  /** A Session whose process died before any close could drain: the
   * durable definition exists and the writer is free again. */
  // （上の JSDoc の訳）close で drain する前にプロセスが死んだセッション: 永続的な定義は存在し、書き手（writer）は再び空いている。
  // 【補足】openManagedSession() でジャーナルとリソース（定義・ルートスナップショット）を直接作り、すぐ閉じる。
  // これで「前のプロセスが残したセッション」を再現し、テスト側は app() で作った新しいサーバーから load する。
  // toolProfile が MCP の場合は、定義に MCP サーバー pin も含める。
  async function prewriteShellProfileSession(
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
              ...(toolProfile === 'hosted-workspace-mcp/1'
                ? {
                    mcpServers: [
                      {
                        serverId: 'demo',
                        serverRevision: 1,
                        definitionDigest: 'a'.repeat(64),
                      },
                    ],
                  }
                : {}),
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
    // The open above only mints the durable definition; closing here frees
    // the writer so the replacement process may open the Session — the
    // death itself is that no close ever drained.
    //
    // 日本語
    // 上の open は永続的な定義を作るだけ。ここで閉じると書き手が解放され、置き換わったプロセスがセッションを
    // 開けるようになる — 「死んだ」というのは、どの close も drain しなかったという事実そのものである。
    await managed.close();
  }

  // 【補足】後始末負債（hosted.cleanup = owed）を負ったセッションを close する際、drain 付き release が
  // 409 runtime_session_held で拒否されたら close は 503 で失敗し、負債は owed のまま・書き手も封印（sealed）されない。
  // 再度 close して drain が成功したときに初めて confirmed になり、close が成功することを確認する。
  // DELETE（v1）とライフサイクル v2 の settle_resources の両方の経路で確認する。
  // 手順: recoveryFileSession でセッション作成 → submit / idle で 1 ターン完了 → monitorWake を閉じて
  // 起床処理の干渉を止める → owe() で負債を記録 → close を 2 回試す。
  it.each(['DELETE', 'lifecycle'] as const)(
    'keeps terminal cleanup owed until %s drain really releases its owner',
    async (exit) => {
      const toolProfile =
        exit === 'lifecycle'
          ? 'hosted-workspace-shell/1'
          : 'hosted-workspace-files/1';
      const f = await recoveryFileSession(toolProfile);
      await f.submit();
      await f.idle();
      f.resident.monitorWake?.close();
      await f.owe();
      // 【補足】ジャーナルから hosted.cleanup イベントの state（owed / confirmed）を時系列で取り出すヘルパー。
      const cleanupStates = () =>
        f.resident.managed.authority
          .eventsInSequenceRange(
            1,
            f.resident.managed.authority.committedSequence,
          )
          .filter((event) => event.kind === 'hosted.cleanup')
          .map((event) => event.payload['state']);
      const release = vi.mocked(HostedWorkspaceBroker.prototype.release);
      release.mockClear();
      release.mockRejectedValueOnce(
        new HostedWorkspaceBrokerRejection(409, 'runtime_session_held'),
      );
      const authority = { operationId: 'close-drain', claimGeneration: 1 };
      const close = () =>
        exit === 'DELETE'
          ? f.authorize(supertest(f.server).delete(`/session/${SESSION_ID}`))
          : f
              .authorize(
                supertest(f.server).post(`/session/${SESSION_ID}/lifecycle`),
              )
              .send({
                protocolVersion: 2,
                phase: 'settle_resources',
                kind: 'close',
                toolProfile,
                sessionKey:
                  f.resident.managed.authority.sessionHeader.sessionKey,
                authority,
              });
      await close().expect(503);
      expect(release).toHaveBeenCalledExactlyOnceWith({
        bindingId: 'binding',
        generation: '1',
        drain: true,
      });
      expect(cleanupStates()).toEqual(['owed']);
      expect(f.resident.managed.authority.writerSealed).toBe(false);

      await close().expect(exit === 'DELETE' ? 204 : 200);
      expect(release).toHaveBeenCalledTimes(2);
      expect(release).toHaveBeenLastCalledWith({
        bindingId: 'binding',
        generation: '1',
        drain: true,
      });
      expect(cleanupStates()).toEqual(['owed', 'confirmed']);
      if (exit === 'lifecycle')
        await f
          .authorize(supertest(f.server).post(`/session/${SESSION_ID}/detach`))
          .send({ authority })
          .expect(204);
    },
  );

  // 【補足】v2 close では、後始末負債の drain（バックグラウンドの Shell を止める）が、フック（Hook）の
  // 共有オーナーの終端 release（hooks.close）より先に行われることを確認する。順序が逆だと、まだ動いている
  // バックグラウンドの Shell を抱えたままオーナーを解放してしまう。order 配列に呼び出し順を記録して検証する。
  // 【補足】HostedHookSession を手動で作ってセッションに差し込み、mountHeld を true に偽装している。
  it('drains a held Runtime before terminal Hook owner release on a v2 close', async () => {
    const toolProfile = 'hosted-workspace-shell/1';
    const f = await recoveryFileSession(toolProfile);
    await f.submit();
    await f.idle();
    f.resident.monitorWake?.close();
    await f.owe();
    // A Hook-configured turn leaves a background Shell on its shared owner.
    // Cleanup debt must drain before the public lifecycle releases that owner.
    //
    // 日本語
    // フックが設定されたターンは、共有オーナー上にバックグラウンドの Shell を残す。
    // 公開のライフサイクルがそのオーナーを解放する前に、後始末負債を drain しなければならない。
    let backgroundLive = true;
    const order: string[] = [];
    vi.mocked(HostedWorkspaceBroker.prototype.release).mockImplementation(
      async (opts) => {
        order.push('drain');
        // Only the cleanup-debt drain names the owed turn's Runtime and so
        // proves its background Shell stopped; the lease drain carries no
        // descriptor and stops nothing this guard waits on.
        //
        // 日本語
        // 負債となっているターンのランタイムを名指しし、そのバックグラウンド Shell が止まったことを証明するのは、
        // 後始末負債の drain だけである。リース（lease）の drain は記述子（descriptor）を持たず、このガードが
        // 待っているものを何も止めない。
        // 【補足】'bindingId' in opts は「opts にそのプロパティがあるか」を調べる in 演算子で、TypeScript の型ガードとしても働く。
        if (opts?.drain && 'bindingId' in opts) backgroundLive = false;
      },
    );
    vi.spyOn(HostedWorkspaceBroker.prototype, 'mountClaim').mockReturnValue(
      'det-claim',
    );
    vi.spyOn(
      HostedWorkspaceBroker.prototype,
      'releaseMount',
    ).mockImplementation(async () => {
      order.push('handback');
      if (backgroundLive)
        throw new HostedWorkspaceBrokerRejection(409, 'runtime_session_busy');
    });
    const hooks = new HostedHookSession(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      f.resident.managed,
      hookPin,
      undefined,
      () => false,
      `extensions-components-${'e'.repeat(64)}`,
    );
    vi.spyOn(hooks, 'mountHeld', 'get').mockReturnValue(true);
    // 【補足】bind(hooks) で this を固定した元の close を保存しておき、スパイの中から本物の処理を呼ぶ。
    const originalClose = hooks.close.bind(hooks);
    const closeHook = vi
      .spyOn(hooks, 'close')
      .mockImplementation(async (opts) => {
        expect(backgroundLive).toBe(false);
        order.push('owner-close');
        await originalClose(opts);
      });
    f.resident.hooks = hooks;
    await f
      .authorize(supertest(f.server).post(`/session/${SESSION_ID}/lifecycle`))
      .send({
        protocolVersion: 2,
        phase: 'settle_resources',
        kind: 'close',
        toolProfile,
        sessionKey: f.resident.managed.authority.sessionHeader.sessionKey,
        authority: { operationId: 'close-drain-order', claimGeneration: 1 },
      })
      .expect(200);
    expect(closeHook).toHaveBeenCalledExactlyOnceWith({ terminal: true });
    expect(order.indexOf('drain')).toBeLessThan(order.indexOf('owner-close'));
    expect(order).not.toContain('handback');
  });

  // 【補足】後始末負債が無くても、heldRuntimeTurns（保持中ランタイムの集合）に登録されたターンのランタイムは
  // v2 close で drain されることを確認する（R24-1）。drained 配列に drain された runtimeSessionId を記録する。
  it('drains a registered held Runtime with no cleanup debt on a v2 close (R24-1)', async () => {
    const toolProfile = 'hosted-workspace-shell/1';
    const f = await recoveryFileSession(toolProfile);
    await f.submit();
    await f.idle();
    f.resident.monitorWake?.close();
    // The obligation is seeded, not produced by a turn: the producers that
    // register one without a cleanup descriptor are a wake turn's held
    // aftermath and a cleanup hold. A Hook-configured turn registers nothing
    // (pinned by 'never registers a held Runtime for a Hook-configured turn'),
    // so this case deliberately does NOT claim to cover the Hook shape — it
    // pins the drain for the shapes that do reach it.
    //
    // 日本語
    // 義務はターンが生み出したのではなく、ここで直接仕込んでいる: 後始末記述子なしで義務を登録する生産元は、
    // ウェイク（起床）ターンの保持された後処理と、後始末の hold である。フックが設定されたターンは何も登録しない
    // （'never registers a held Runtime for a Hook-configured turn' のテストで固定済み）ので、このケースは
    // 意図的にフックの形をカバーするとは主張しない — drain に実際に到達する形について drain を固定するものである。
    expect(hasHostedCleanupDebt(f.resident.managed)).toBe(false);
    f.resident.heldRuntimeTurns.add(PROMPT_ID);
    let backgroundLive = true;
    const drained: string[] = [];
    vi.mocked(HostedWorkspaceBroker.prototype.release).mockImplementation(
      async function (this: HostedWorkspaceBroker, opts) {
        // Key the guard to the held turn's own Runtime: the lease drain also
        // carries {drain:true} with no descriptor, so an opts-only check would
        // let that unrelated call clear the flag and pass a broken build.
        //
        // 日本語
        // ガードは保持されたターン自身のランタイムに結び付ける: リースの drain も記述子なしの {drain:true} を持つので、
        // opts だけを見るチェックでは、無関係なその呼び出しがフラグを下ろしてしまい、壊れたビルドでもテストが通ってしまう。
        if (opts?.drain) {
          drained.push(this.runtimeSessionId);
          if (this.runtimeSessionId === hostedRuntimeSessionId(PROMPT_ID))
            backgroundLive = false;
        }
      },
    );
    vi.spyOn(HostedWorkspaceBroker.prototype, 'mountClaim').mockReturnValue(
      'det-claim',
    );
    vi.spyOn(
      HostedWorkspaceBroker.prototype,
      'releaseMount',
    ).mockImplementation(async () => {
      if (backgroundLive)
        throw new HostedWorkspaceBrokerRejection(409, 'runtime_session_busy');
    });
    const hooks = new HostedHookSession(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      f.resident.managed,
      hookPin,
      undefined,
      () => false,
      `extensions-components-${'e'.repeat(64)}`,
    );
    vi.spyOn(hooks, 'mountHeld', 'get').mockReturnValue(true);
    f.resident.hooks = hooks;
    await f
      .authorize(supertest(f.server).post(`/session/${SESSION_ID}/lifecycle`))
      .send({
        protocolVersion: 2,
        phase: 'settle_resources',
        kind: 'close',
        toolProfile,
        sessionKey: f.resident.managed.authority.sessionHeader.sessionKey,
        authority: { operationId: 'close-held-drain', claimGeneration: 1 },
      })
      .expect(200);
    expect(drained).toContain(hostedRuntimeSessionId(PROMPT_ID));
  });

  // 【補足】再起動した Broker が保持中ランタイムの解放を証明できない（503 runtime_reconciliation_required）場合でも、
  // v2 close は 200 で完了し、heldRuntimeTurns からは除かれ（再投入されない）、監視ループは runtime_lost で
  // 止められることを確認する（R25-1）。
  it('closes a v2 Session whose held Runtime the restarted Broker cannot prove (R25-1)', async () => {
    const toolProfile = 'hosted-workspace-shell/1';
    const f = await recoveryFileSession(toolProfile);
    await f.submit();
    await f.idle();
    f.resident.monitorWake?.close();
    expect(hasHostedCleanupDebt(f.resident.managed)).toBe(false);
    f.resident.heldRuntimeTurns.add(PROMPT_ID);
    // A Broker that restarted beside the Harness holds no resident Session and
    // cannot prove the release. Throwing here would skip hooks.close, the lease
    // release, both loop stops and both publisher closes on every retry, and
    // the reloaded id is re-seeded each time — the Session could never close.
    //
    // 日本語
    // ハーネスと一緒に再起動した Broker は常駐セッションを持たず、release を証明できない。ここで例外を投げると、
    // リトライのたびに hooks.close・リースの release・2 つのループ停止・2 つのパブリッシャー close がすべて飛ばされ、
    // 再 load された ID も毎回再投入される — セッションは決して閉じられなくなる。
    vi.mocked(HostedWorkspaceBroker.prototype.release).mockImplementation(
      async function (this: HostedWorkspaceBroker, opts) {
        if (
          opts?.drain &&
          this.runtimeSessionId === hostedRuntimeSessionId(PROMPT_ID)
        )
          throw new HostedWorkspaceBrokerRejection(
            503,
            'runtime_reconciliation_required',
          );
      },
    );
    // The drain proved nothing, so the loop must not settle as a confirmed
    // stop. Inject a loop and assert it actually ran, so a failed injection
    // fails the test instead of passing vacuously.
    //
    // 日本語
    // drain は何も証明していないので、ループは確認済みの停止として決着してはならない。ループを注入し、
    // それが実際に実行されたことをアサートする。そうすれば注入に失敗したときに、テストが空虚に通るのではなく失敗する。
    const stop = vi.fn(
      async (_settle?: 'stop_requested' | 'runtime_lost') => {},
    );
    // 【補足】??= は「左辺が null/undefined のときだけ代入する」演算子。shell 状態が無ければ空オブジェクトを作る。
    const shell = (f.resident.shell ??= {});
    shell.monitorLoops = new Map([
      ['m1', { prepareLifecycle: () => {}, stop }],
    ]);
    await f
      .authorize(supertest(f.server).post(`/session/${SESSION_ID}/lifecycle`))
      .send({
        protocolVersion: 2,
        phase: 'settle_resources',
        kind: 'close',
        toolProfile,
        sessionKey: f.resident.managed.authority.sessionHeader.sessionKey,
        authority: { operationId: 'close-unproven-drain', claimGeneration: 1 },
      })
      .expect(200);
    // Tolerated, not re-seeded: a retry must not attempt the same stop again.
    // 許容したが再投入はしない: リトライで同じ停止を再び試みてはならない。
    expect(f.resident.heldRuntimeTurns.has(PROMPT_ID)).toBe(false);
    expect(stop).toHaveBeenCalledWith('runtime_lost');
  });

  // 【補足】保持中ランタイムが無く drain は自明に証明済みでも、セッション自身の決着が既に失敗している（blocked）なら、
  // v2 close は監視ループを runtime_lost で止めることを確認する（R26-1）。
  it('settles a blocked v2 Session on the runtime_lost line when the drain proved nothing owed (R26-1)', async () => {
    const toolProfile = 'hosted-workspace-shell/1';
    const f = await recoveryFileSession(toolProfile);
    await f.submit();
    await f.idle();
    f.resident.monitorWake?.close();
    // No held Runtime, so the drain is trivially proven and heldDrainUnproven
    // stays false. The Session's own settlement already failed, which is the
    // other reason v1 refuses to certify a stop: nothing proved to the Runtime
    // that the writer stopped, and only the runtime_lost line keeps
    // rebuildFromRuntimeLost able to recover the record.
    //
    // 日本語
    // 保持中のランタイムが無いので、drain は自明に証明され heldDrainUnproven は false のまま。セッション自身の決着は
    // 既に失敗しており、それが v1 が停止を認定しないもう一つの理由である: 書き手が止まったことはランタイムに対して
    // 何も証明されておらず、rebuildFromRuntimeLost がレコードを回復できる状態を保てるのは runtime_lost の経路だけである。
    expect(f.resident.heldRuntimeTurns.size).toBe(0);
    f.resident.blocked = true;
    const stop = vi.fn(
      async (_settle?: 'stop_requested' | 'runtime_lost') => {},
    );
    const shell = (f.resident.shell ??= {});
    shell.monitorLoops = new Map([
      ['m1', { prepareLifecycle: () => {}, stop }],
    ]);
    await f
      .authorize(supertest(f.server).post(`/session/${SESSION_ID}/lifecycle`))
      .send({
        protocolVersion: 2,
        phase: 'settle_resources',
        kind: 'close',
        toolProfile,
        sessionKey: f.resident.managed.authority.sessionHeader.sessionKey,
        authority: { operationId: 'close-blocked-settle', claimGeneration: 1 },
      })
      .expect(200);
    expect(stop).toHaveBeenCalledWith('runtime_lost');
  });

  // 【補足】フック（Hook）の「再ロードしても変わらないオーナー（reload-stable owner）」のランタイムは、
  // 決着したプロンプトや recovery/recheck の経路でランタイムリースを返却するときに、一緒に release してはいけない
  // ことを確認する（R4-2）。リースはターンの義務なので清算される（runtimeLeaseHeld が undefined になる）が、
  // オーナー自体を終端的に解放できるのはオーナー自身の close だけ。
  // hostedConfigScopedOwnerId() で設定スコープのオーナー ID を作り、フックセッションを最小限のスタブで差し込んでいる。
  it.each(['settled prompt', 'recovery recheck'] as const)(
    'leaves a reload-stable owner owed on the %s handback (R4-2)',
    async (driver) => {
      const f = await recoveryFileSession();
      const owner = hostedConfigScopedOwnerId(
        f.resident.managed.authority.sessionHeader.sessionKey,
        1,
      );
      //
      // 日本語
      // この 2 つのルートは、どちらの drain も通らずに releaseHeldRuntime に到達するので、close 側のテストでは
      // 固定できない。どちらもフックが設定されたセッションを拒否しない。managed-runtime の再実行（replay）ルートは
      // 拒否する（hosted_hook_recovery_required）ので、このテストではこの 2 つを駆動している。
      // 【補足】as unknown as HostedHookSession は、必要なプロパティだけのオブジェクトを型検査を迂回して渡すための二段キャスト。
      // These two routes reach releaseHeldRuntime without passing either
      // drain, so the close arms cannot pin them. Neither refuses a
      // Hook-configured Session; the managed-runtime replay routes do
      // (hosted_hook_recovery_required), which is why this arm drives these.
      f.resident.hooks = {
        broker: { runtimeSessionId: owner },
        hasPendingOperations: false,
        ensureReady: async () => {},
      } as unknown as HostedHookSession;
      const release = vi.mocked(HostedWorkspaceBroker.prototype.release);
      // 【補足】adopt(): ランタイムリースをオーナー名義で保持中にし、終端ルートが返却を負っている状態を作る。
      const adopt = () => {
        f.resident.runtimeLeaseHeld = {
          promptId: PROMPT_ID,
          runtimeSessionId: owner,
        };
        f.resident.runtimeLeaseOwedByTerminalRoute = true;
        release.mockClear();
      };
      if (driver === 'settled prompt') {
        adopt();
        await f.submit();
        await f.idle();
      } else {
        await f.submit();
        await f.idle();
        f.resident.blocked = true;
        f.resident.cleanupBlocked = true;
        adopt();
        await f
          .authorize(
            supertest(f.server).post(`/session/${SESSION_ID}/recovery/recheck`),
          )
          .send({ promptId: PROMPT_ID })
          .expect(202);
      }
      // The lease is a Turn obligation and is discharged; the owner it names
      // is not, and only its own close may release it terminally.
      //
      // 日本語
      // リースはターンの義務なので清算される。一方、そのリースが名指すオーナーはそうではなく、
      // それを終端的に解放してよいのはオーナー自身の close だけである。
      await vi.waitFor(
        () => expect(f.resident.runtimeLeaseHeld).toBeUndefined(),
        { timeout: settleTimeoutMs() },
      );
      expect(f.resident.runtimeLeaseOwedByTerminalRoute).toBe(false);
      expect(
        release.mock.contexts.map(
          (broker) => (broker as HostedWorkspaceBroker).runtimeSessionId,
        ),
      ).not.toContain(owner);
    },
  );

  // 【補足】受動リカバリー（passiveManagedRuntimeRecovery）の load で後始末（release）の再試行がキューに積まれている間に、
  // 新しいプロンプトが受け付けられた場合、キューの後始末を実行する前に再確認（recheck）し、アクティブなターンを
  // 壊さないことを確認する。
  // 1. 1 回目の load の release を releaseBarrier で止める（最終的には失敗させる）。
  // 2. 2 回目の load で新しい再試行（cleanupRetry）がキューに積まれる。
  // 3. その間にプロンプトを送り、モデルが実行中（2 回目の呼び出し）になる。
  // 4. release を解放すると両 load は 200 で返るが、release は 1 回だけ。プロンプトはまだアクティブで、
  //    cleanupBlocked は true のまま、キューの再試行は破棄される（実行中ターンのランタイムを解放しない）。
  it('rechecks an admitted prompt before running queued cleanup', async () => {
    // 【補足】モニターの起床（kick）を無効化し、ウェイク処理がテストの順序制御に割り込まないようにする。
    vi.spyOn(HostedMonitorWakeScheduler.prototype, 'kick').mockImplementation(
      () => undefined,
    );
    const f = await recoveryFileSession();
    await f.submit();
    await f.idle();
    await f.owe();
    const releases = vi.mocked(HostedWorkspaceBroker.prototype.release);
    releases.mockClear();
    let finishRelease!: () => void;
    const releaseBarrier = new Promise<void>((resolve) => {
      finishRelease = resolve;
    });
    releases.mockImplementationOnce(async () => {
      await releaseBarrier;
      throw new Error('release unavailable');
    });
    const load = () =>
      headers(supertest(f.server).post(`/session/${SESSION_ID}/load`))
        .send({
          managedSessionStore: store(),
          passiveManagedRuntimeRecovery: true,
        })
        .then((response) => response);
    const first = load();
    let second: ReturnType<typeof load> | undefined;
    let finishPrompt: (() => void) | undefined;
    try {
      await vi.waitFor(() => expect(releases).toHaveBeenCalledOnce(), {
        timeout: settleTimeoutMs(),
      });
      const firstRetry = f.resident.cleanupRetry;
      expect(firstRetry).toBeDefined();
      second = load();
      await vi.waitFor(
        () => {
          expect(f.resident.cleanupRetry).toBeDefined();
          expect(f.resident.cleanupRetry).not.toBe(firstRetry);
        },
        { timeout: settleTimeoutMs() },
      );
      state.model.mockImplementationOnce(
        // 【補足】AbortSignal の abort イベントで完了する、終わらないモデル呼び出しのモック。後片付け時に止められる。
        ({ signal }) =>
          new Promise((resolve) => {
            finishPrompt = () =>
              resolve({ text: 'later', model: 'test-model' });
            signal.addEventListener('abort', finishPrompt, { once: true });
          }),
      );
      const prompt = [{ type: 'text', text: 'later active turn' }];
      await f
        .authorize(supertest(f.server).post(`/session/${SESSION_ID}/prompt`))
        .send({
          prompt,
          promptId: randomUUID(),
          payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
        })
        .expect(202);
      await vi.waitFor(() => expect(state.model).toHaveBeenCalledTimes(2), {
        timeout: settleTimeoutMs(),
      });
      finishRelease();
      expect((await first).status).toBe(200);
      expect((await second).status).toBe(200);
      expect(releases).toHaveBeenCalledOnce();
      expect((await f.status()).body.hasActivePrompt).toBe(true);
      expect(f.resident.cleanupBlocked).toBe(true);
      expect(f.resident.cleanupRetry).toBeUndefined();
    } finally {
      finishRelease();
      finishPrompt?.();
      await Promise.all([first, second]);
      await f.idle();
      await f
        .authorize(supertest(f.server).delete(`/session/${SESSION_ID}`))
        .expect(204);
    }
  });

  // 【補足】キューに積まれた後始末の再試行は、最後の呼び出し元が決着するまで所有され続けることを確認する。
  // 3 回の load（first / second / third）が重なっても、release は 2 回だけ実行され（1 回目は失敗、2 回目は成功）、
  // cleanupRetry は最新の呼び出し元に引き継がれ、すべて 200 で返った後に undefined となり、recoveryBlocked も解除される。
  it('keeps a queued cleanup retry owned until the last caller settles', async () => {
    vi.spyOn(HostedMonitorWakeScheduler.prototype, 'kick').mockImplementation(
      () => undefined,
    );
    const f = await recoveryFileSession();
    await f.submit();
    await f.idle();
    await f.owe();
    const releases = vi.mocked(HostedWorkspaceBroker.prototype.release);
    releases.mockClear();
    let finishFirst!: () => void;
    let finishSecond!: () => void;
    const firstBarrier = new Promise<void>((resolve) => {
      finishFirst = resolve;
    });
    const secondBarrier = new Promise<void>((resolve) => {
      finishSecond = resolve;
    });
    releases.mockImplementationOnce(async () => {
      await firstBarrier;
      throw new Error('release unavailable');
    });
    releases.mockImplementationOnce(async () => {
      await secondBarrier;
    });
    const load = () =>
      headers(supertest(f.server).post(`/session/${SESSION_ID}/load`))
        .send({
          managedSessionStore: store(),
          passiveManagedRuntimeRecovery: true,
        })
        .then((response) => response);
    const first = load();
    let second: ReturnType<typeof load> | undefined;
    let third: ReturnType<typeof load> | undefined;
    try {
      await vi.waitFor(() => expect(releases).toHaveBeenCalledOnce(), {
        timeout: settleTimeoutMs(),
      });
      const firstRetry = f.resident.cleanupRetry;
      expect(firstRetry).toBeDefined();
      second = load();
      await vi.waitFor(
        () => {
          expect(f.resident.cleanupRetry).toBeDefined();
          expect(f.resident.cleanupRetry).not.toBe(firstRetry);
        },
        { timeout: settleTimeoutMs() },
      );
      const secondRetry = f.resident.cleanupRetry;
      finishFirst();
      await vi.waitFor(() => expect(releases).toHaveBeenCalledTimes(2), {
        timeout: settleTimeoutMs(),
      });
      expect(f.resident.cleanupRetry).toBe(secondRetry);
      third = load();
      await vi.waitFor(
        () => {
          expect(f.resident.cleanupRetry).toBeDefined();
          expect(f.resident.cleanupRetry).not.toBe(secondRetry);
        },
        { timeout: settleTimeoutMs() },
      );
      finishSecond();
      for (const response of await Promise.all([first, second, third])) {
        expect(response.status).toBe(200);
      }
      expect(releases).toHaveBeenCalledTimes(2);
      expect(f.resident.cleanupRetry).toBeUndefined();
      expect((await f.status()).body.recoveryBlocked).toBe(false);
    } finally {
      finishFirst();
      finishSecond();
      await Promise.all([first, second, third]);
      await f
        .authorize(supertest(f.server).delete(`/session/${SESSION_ID}`))
        .expect(204);
    }
  });

  // 【補足】/status?promptId=... で元の入力に関するリカバリー情報（証拠）を照会でき、recovery/recheck は終端の
  // 後始末（release）だけを再確認することを確認する。
  // - 負債がある間は state: cleanup_pending / nextTurnAllowed: false。照会しても release は呼ばれない。
  // - recheck を並行で 2 回呼んでも release は 1 回だけで、state: ready / nextTurnAllowed: true になる。
  // - 再度 blocked にしても、負債は清算済みなので recheck で release は増えない。モデルも再実行されない。
  it('inspects original recovery evidence and rechecks only terminal cleanup', async () => {
    const f = await recoveryFileSession();
    await f.submit();
    await f.idle();
    await f.owe();
    f.resident.blocked = true;
    f.resident.cleanupBlocked = true;
    const releases = vi.mocked(HostedWorkspaceBroker.prototype.release);
    releases.mockClear();
    const read = () =>
      f
        .authorize(
          supertest(f.server).get(
            `/session/${SESSION_ID}/status?promptId=${PROMPT_ID}`,
          ),
        )
        .expect(200);
    expect((await read()).body.recovery).toMatchObject({
      state: 'cleanup_pending',
      promptId: PROMPT_ID,
      inputSettled: true,
      continuationReady: true,
      nextTurnAllowed: false,
    });
    expect(releases).not.toHaveBeenCalled();
    const recheck = () =>
      f
        .authorize(
          supertest(f.server).post(`/session/${SESSION_ID}/recovery/recheck`),
        )
        .send({ promptId: PROMPT_ID })
        .expect(202);
    await Promise.all([recheck(), recheck()]);
    expect((await read()).body.recovery).toMatchObject({
      state: 'ready',
      nextTurnAllowed: true,
    });
    await recheck();
    expect(releases).toHaveBeenCalledOnce();
    f.resident.blocked = true;
    f.resident.cleanupBlocked = true;
    expect((await read()).body.recovery.state).toBe('cleanup_pending');
    await recheck();
    expect((await read()).body.recovery.nextTurnAllowed).toBe(true);
    expect(releases).toHaveBeenCalledOnce();
    expect(releases).toHaveBeenCalledWith({
      bindingId: 'binding',
      generation: '1',
    });
    expect(state.model).toHaveBeenCalledOnce();
  });

  // 【補足】元の入力とは別の promptId でリカバリーを照会・再確認すると、operator_required（オペレーターの介入が必要）
  // となり、recheck は 409 で拒否され、release もモデル実行も行われないことを確認する。
  // 関係ない入力 ID で後始末を進めてしまうと、別のターンの資源を誤って解放しうるため。
  it('refuses recovery cleanup for a different original input', async () => {
    const f = await recoveryFileSession();
    await f.submit();
    await f.idle();
    await f.owe();
    const releases = vi.mocked(HostedWorkspaceBroker.prototype.release);
    releases.mockClear();
    const other = randomUUID();
    const status = await f
      .authorize(
        supertest(f.server).get(
          `/session/${SESSION_ID}/status?promptId=${other}`,
        ),
      )
      .expect(200);
    expect(status.body.recovery).toMatchObject({
      state: 'operator_required',
      inputSettled: false,
      nextTurnAllowed: false,
    });
    await f
      .authorize(
        supertest(f.server).post(`/session/${SESSION_ID}/recovery/recheck`),
      )
      .send({ promptId: other })
      .expect(409);
    expect(releases).not.toHaveBeenCalled();
    expect(state.model).toHaveBeenCalledOnce();
  });

  // 【補足】古い入力（PROMPT_ID）について recheck しても、より新しいターン（later）が持つ終端後始末のラッチ
  // （cleanupBlocked / blocked）は解除されず、新しいターンの promptId で recheck したときだけ解除されることを確認する。
  it('keeps a later terminal cleanup latch when rechecking an older input', async () => {
    const f = await recoveryFileSession();
    await f.submit();
    await f.idle();
    const prompt = [{ type: 'text', text: 'later' }];
    const later = randomUUID();
    await f
      .authorize(supertest(f.server).post(`/session/${SESSION_ID}/prompt`))
      .send({
        prompt,
        promptId: later,
        payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
      })
      .expect(202);
    await f.idle();
    f.resident.blocked = true;
    f.resident.cleanupBlocked = true;
    const recheck = (promptId: string) =>
      f
        .authorize(
          supertest(f.server).post(`/session/${SESSION_ID}/recovery/recheck`),
        )
        .send({ promptId })
        .expect(202);
    await recheck(PROMPT_ID);
    expect(f.resident.cleanupBlocked).toBe(true);
    expect(f.resident.blocked).toBe(true);
    await recheck(later);
    expect(f.resident.cleanupBlocked).toBe(false);
    expect(f.resident.blocked).toBe(false);
    expect(state.model).toHaveBeenCalledTimes(2);
  });

  // 【補足】プロセス再起動（managed.close() 後に別の load）をまたいで、元のターンの終端後始末だけが再開されることを確認する。
  // releasedBeforeRestart=true は「再起動前に release 自体は Broker に届いていた（観測済み）」ケース。
  // commitHostedFileHistory でファイル履歴に pendingTurn を記録し、未完了のターンがある状態を作っている。
  it.each([false, true])(
    'reopens only original terminal cleanup across restart (release already observed: %s)',
    async (releasedBeforeRestart) => {
      const f = await recoveryFileSession();
      await f.submit();
      await f.idle();
      await commitHostedFileHistory(f.resident.managed, {
        schemaVersion: 1,
        state: { ownerSessionId: SESSION_ID, snapshots: [], files: {} },
        pendingTurn: PROMPT_ID,
        pendingUndo: null,
      });
      await f.owe();
      const releases = vi.mocked(HostedWorkspaceBroker.prototype.release);
      if (releasedBeforeRestart)
        await new HostedWorkspaceBroker(
          { baseUrl: 'http://127.0.0.1:1', token: 'test' },
          f.resident.managed.authority.sessionHeader.sessionKey,
          hostedRuntimeSessionId(PROMPT_ID),
        ).release({ bindingId: 'binding', generation: '1' });
      f.resident.monitorWake?.close();
      await f.resident.managed.close();
      releases.mockClear();
      vi.mocked(HostedWorkspaceBroker.prototype.acquire).mockClear();
      vi.mocked(HostedWorkspaceBroker.prototype.warm).mockClear();
      neverStartedReconcile.fn.mockClear();
      const previousWake = wakeDeps.last;
      const kick = vi.spyOn(HostedMonitorWakeScheduler.prototype, 'kick');
      kick.mockClear();
      // 【補足】recoveryCleanupPromptId 付きの load は「後始末専用（cleanup-only）」のアタッチ。元ターンの終端後始末
      // （release）だけを 1 回行い、acquire / warm / 未開始ターンの照合（neverStartedReconcile）/ ウェイクの kick /
      // モデル実行はいずれも行わない。ファイル履歴の pendingTurn も解消される。
      const replacement = await app(true);
      const loaded = await headers(
        supertest(replacement).post(`/session/${SESSION_ID}/load`),
      )
        .send({
          managedSessionStore: store(),
          recoveryCleanupPromptId: PROMPT_ID,
        })
        .expect(200);
      expect(loaded.body.recoveryCleanupOnly).toBe(true);
      const authorize = (request: supertest.Test) =>
        headers(request).set('X-Qwen-Client-Id', loaded.body.clientId);
      const status = await authorize(
        supertest(replacement).get(
          `/session/${SESSION_ID}/status?promptId=${PROMPT_ID}`,
        ),
      ).expect(200);
      expect(status.body.recovery).toMatchObject({
        state: 'ready',
        promptId: PROMPT_ID,
        inputSettled: true,
        continuationReady: true,
        nextTurnAllowed: true,
      });
      const history = await authorize(
        supertest(replacement).get(`/session/${SESSION_ID}/files/history`),
      ).expect(200);
      expect(history.body.history.pendingTurn).toBeNull();
      expect(releases).toHaveBeenCalledExactlyOnceWith({
        bindingId: 'binding',
        generation: '1',
      });
      expect(HostedWorkspaceBroker.prototype.acquire).not.toHaveBeenCalled();
      expect(HostedWorkspaceBroker.prototype.warm).not.toHaveBeenCalled();
      expect(neverStartedReconcile.fn).not.toHaveBeenCalled();
      expect(kick).not.toHaveBeenCalled();
      expect(wakeDeps.last).toBe(previousWake);
      expect(state.model).toHaveBeenCalledOnce();
      // 【補足】後始末専用の状態に対し、ツールプロファイルが食い違う受動リカバリー load は 409。一致する受動 load は
      // 同じ clientId のまま後始末専用を維持する。後始末専用の間は新しいプロンプトも 409 で受け付けない。
      await headers(supertest(replacement).post(`/session/${SESSION_ID}/load`))
        .send({
          managedSessionStore: store(),
          passiveManagedRuntimeRecovery: true,
          toolProfile: 'hosted-workspace-files/2',
        })
        .expect(409);
      const passive = await headers(
        supertest(replacement).post(`/session/${SESSION_ID}/load`),
      )
        .send({
          managedSessionStore: store(),
          passiveManagedRuntimeRecovery: true,
          toolProfile: 'hosted-workspace-files/1',
        })
        .expect(200);
      expect(passive.body.recoveryCleanupOnly).toBe(true);
      expect(passive.body.clientId).toBe(loaded.body.clientId);
      expect(kick).not.toHaveBeenCalled();
      expect(wakeDeps.last).toBe(previousWake);
      expect(neverStartedReconcile.fn).not.toHaveBeenCalled();
      expect(HostedWorkspaceBroker.prototype.acquire).not.toHaveBeenCalled();
      expect(releases).toHaveBeenCalledOnce();
      expect(state.model).toHaveBeenCalledOnce();
      const prompt = [{ type: 'text', text: 'next turn' }];
      const next = {
        prompt,
        promptId: randomUUID(),
        payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(prompt)).digest('hex')}`,
      };
      await authorize(
        supertest(replacement).post(`/session/${SESSION_ID}/prompt`),
      )
        .send(next)
        .expect(409);
      expect(state.model).toHaveBeenCalledOnce();
      // 【補足】driveRuntimeRecovery で通常のアタッチに格上げ（upgrade）すると、新しい clientId が発行され、
      // 次のプロンプトが受け付けられてモデルが 2 回目に呼ばれる。
      const upgraded = await headers(
        supertest(replacement).post(`/session/${SESSION_ID}/load`),
      )
        .send({ managedSessionStore: store(), driveRuntimeRecovery: true })
        .expect(200);
      expect(upgraded.body.recoveryCleanupOnly).not.toBe(true);
      expect(upgraded.body.clientId).not.toBe(loaded.body.clientId);
      const ordinary = (request: supertest.Test) =>
        headers(request).set('X-Qwen-Client-Id', upgraded.body.clientId);
      await ordinary(
        supertest(replacement).post(`/session/${SESSION_ID}/prompt`),
      )
        .send(next)
        .expect(202);
      await vi.waitFor(
        async () => {
          const current = await ordinary(
            supertest(replacement).get(
              `/session/${SESSION_ID}/status?promptId=${next.promptId}`,
            ),
          ).expect(200);
          expect(current.body.recovery.nextTurnAllowed).toBe(true);
        },
        { timeout: settleTimeoutMs() },
      );
      expect(state.model).toHaveBeenCalledTimes(2);
      await ordinary(
        supertest(replacement).post(`/session/${SESSION_ID}/detach`),
      ).expect(204);
    },
  );

  // 【補足】後始末専用（cleanup-only）でアタッチされたセッションでは、MCP 管理ルート（GET / 操作照会 / POST）や
  // mcpManagementOnly の load はすべて 409 hosted_mcp_session_load_required で拒否され、ジャーナル・acquire・
  // Broker の control / mcpDefinitions に一切触れないことを確認する。通常の load に格上げした後は管理ルートが 200 になる。
  it('requires an ordinary load before managing MCP on a cleanup-only Session', async () => {
    const f = await recoveryFileSession('hosted-workspace-shell/1');
    await f.submit();
    await f.idle();
    f.resident.monitorWake?.close();
    await f.resident.managed.close();
    const replacement = await app(true);
    const loaded = await headers(
      supertest(replacement).post(`/session/${SESSION_ID}/load`),
    )
      .send({
        managedSessionStore: store(),
        recoveryCleanupPromptId: PROMPT_ID,
      })
      .expect(200);
    expect(loaded.body.recoveryCleanupOnly).toBe(true);
    const authorize = (request: supertest.Test) =>
      headers(request).set('X-Qwen-Client-Id', loaded.body.clientId);
    const journal = () =>
      LocalJsonlManagedSessionJournalStore.read({
        transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
        runtimeBaseDir: state.root,
        sessionKey: {
          tenantId: 'tenant',
          workspaceId: 'workspace',
          sessionId: SESSION_ID,
        },
      });
    const before = await journal();
    const acquire = vi.mocked(HostedWorkspaceBroker.prototype.acquire);
    acquire.mockClear();
    const control = vi.spyOn(HostedWorkspaceBroker.prototype, 'control');
    const definitions = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'mcpDefinitions')
      .mockResolvedValue([]);
    const route = `/session/${SESSION_ID}/mcp/management`;
    // 【補足】4 種類のリクエストを配列にまとめ、for...of で順に await して同じ拒否コードを検証している。
    for (const request of [
      authorize(supertest(replacement).get(route)),
      authorize(
        supertest(replacement).get(`${route}/operations/${randomUUID()}`),
      ),
      authorize(supertest(replacement).post(route)).send({
        operationId: randomUUID(),
        actorKey: 'c'.repeat(64),
        action: 'add',
        serverId: 'demo',
        expectedRevision: 0,
        server: {
          serverId: 'demo',
          serverRevision: 1,
          definitionDigest: 'a'.repeat(64),
        },
      }),
      headers(supertest(replacement).post(`/session/${SESSION_ID}/load`)).send({
        managedSessionStore: store(),
        toolProfile: 'hosted-workspace-shell/1',
        mcpManagementOnly: true,
      }),
    ]) {
      const refused = await request.expect(409);
      expect(refused.body.code).toBe('hosted_mcp_session_load_required');
    }
    expect(await journal()).toEqual(before);
    expect(acquire).not.toHaveBeenCalled();
    expect(control).not.toHaveBeenCalled();
    expect(definitions).not.toHaveBeenCalled();
    expect(state.model).toHaveBeenCalledOnce();
    const upgraded = await headers(
      supertest(replacement).post(`/session/${SESSION_ID}/load`),
    )
      .send({ managedSessionStore: store(), driveRuntimeRecovery: true })
      .expect(200);
    expect(upgraded.body.recoveryCleanupOnly).not.toBe(true);
    await headers(supertest(replacement).get(route))
      .set('X-Qwen-Client-Id', upgraded.body.clientId)
      .expect(200);
    await headers(supertest(replacement).post(`/session/${SESSION_ID}/detach`))
      .set('X-Qwen-Client-Id', upgraded.body.clientId)
      .expect(204);
  });

  // 【補足】元の入力がジャーナル上で確定的に決着していない（モデル準備エラーでパークされた）場合、
  // コールドの後始末専用 load は 409 で拒否され、release・acquire・照合・ウェイクのいずれも起きないことを確認する。
  // 決着前に資源を解放すると、まだ再開しうるターンの実行環境を失うため。
  it('refuses cold cleanup before the original input is durably settled', async () => {
    const f = await recoveryFileSession();
    state.model.mockRejectedValueOnce(new LlmRequestPreparationError('parked'));
    await f.submit();
    await f.idle();
    await f.owe();
    f.resident.monitorWake?.close();
    await f.resident.managed.close();
    const releases = vi.mocked(HostedWorkspaceBroker.prototype.release);
    releases.mockClear();
    vi.mocked(HostedWorkspaceBroker.prototype.acquire).mockClear();
    neverStartedReconcile.fn.mockClear();
    const previousWake = wakeDeps.last;
    const replacement = await app(true);
    await headers(supertest(replacement).post(`/session/${SESSION_ID}/load`))
      .send({
        managedSessionStore: store(),
        recoveryCleanupPromptId: PROMPT_ID,
      })
      .expect(409);
    expect(releases).not.toHaveBeenCalled();
    expect(HostedWorkspaceBroker.prototype.acquire).not.toHaveBeenCalled();
    expect(neverStartedReconcile.fn).not.toHaveBeenCalled();
    expect(wakeDeps.last).toBe(previousWake);
    expect(state.model).toHaveBeenCalledOnce();
  });

  // 【補足】後始末（HostedWorkspaceToolTurn.cleanup）が失敗して cleanupBlocked になったセッションで、
  // managed-runtime/continue が元のオーナー（ランタイムリースの保持者）を確認すると、後始末が confirmed になり
  // ブロックが解除されることを確認する（R3-14）。continue 自体は 409 を返すが、その過程でリースが清算される。
  // その後の受動リカバリー load では recoveryRequired にならず、recoveryBlocked / cleanupBlocked も false。
  it('clears a cleanup-only block when continue confirms the original owner (R3-14)', async () => {
    const f = await recoveryFileSession();
    f.resident.runtimeLeaseHeld = {
      promptId: PROMPT_ID,
      runtimeSessionId: hostedRuntimeSessionId(PROMPT_ID),
    };
    state.model.mockImplementationOnce(async () => {
      await f.owe();
      return { text: 'completed', model: 'test-model' };
    });
    vi.spyOn(
      HostedWorkspaceToolTurn.prototype,
      'cleanup',
    ).mockRejectedValueOnce(new Error('release unavailable'));
    await f.submit();
    await f.idle();
    expect(f.resident.cleanupBlocked).toBe(true);
    // 【補足】harnessRunAuthorization() は現在のチェックポイントから実行可能かどうかの判定。runnable 以外ならフィクスチャの不備。
    const authorization =
      await f.resident.managed.authority.harnessRunAuthorization();
    if (authorization.status !== 'runnable')
      throw new Error('fixture checkpoint is not runnable');
    await f
      .authorize(
        supertest(f.server).post(
          `/session/${SESSION_ID}/managed-runtime/continue`,
        ),
      )
      .send({
        promptId: PROMPT_ID,
        checkpointId: authorization.checkpoint.identity.checkpointId,
        activationId: f.resident.managed.activation.activationId,
      })
      .expect(409);
    await vi.waitFor(() => {
      expect(f.resident.runtimeLeaseHeld).toBeUndefined();
      expect(
        f.resident.managed.authority
          .eventsInSequenceRange(
            1,
            f.resident.managed.authority.committedSequence,
          )
          .some(
            (event) =>
              event.kind === 'hosted.cleanup' &&
              event.payload['state'] === 'confirmed',
          ),
      ).toBe(true);
    });
    const loaded = await headers(
      supertest(f.server).post(`/session/${SESSION_ID}/load`),
    )
      .send({
        managedSessionStore: store(),
        passiveManagedRuntimeRecovery: true,
      })
      .expect(200);
    expect(loaded.body.recoveryRequired).not.toBe(true);
    expect((await f.status()).body.recoveryBlocked).toBe(false);
    expect(f.resident.cleanupBlocked).toBe(false);
    await f
      .authorize(supertest(f.server).delete(`/session/${SESSION_ID}`))
      .expect(204);
  });

  // 【補足】ライフサイクルの close が「リカバリーが必要」として 503 で失敗した場合でも、パークされたオーナーは
  // 操作可能なまま残る（lifecycle authority を設定しない、managed-runtime/cancel が closing 扱いで拒否されない、
  // 最終的に DELETE で閉じられる）ことを確認する（R3-5）。close の失敗でセッションが「閉じかけ」の状態に
  // 固まると、リカバリーも close もできなくなるため。
  it('leaves a parked owner operable after lifecycle close requires recovery (R3-5)', async () => {
    const f = await recoveryFileSession();
    state.model.mockImplementationOnce(async () => {
      await f.owe();
      throw new LlmRequestPreparationError('parked request');
    });
    await f.submit();
    await f.idle();
    state.setLifecycleAuthority.mockClear();
    await f
      .authorize(supertest(f.server).post(`/session/${SESSION_ID}/lifecycle`))
      .send({
        kind: 'close',
        sessionKey: f.resident.managed.authority.sessionHeader.sessionKey,
        authority: { operationId: 'close-parked', claimGeneration: 1 },
      })
      .expect(503);
    expect(state.setLifecycleAuthority).not.toHaveBeenCalled();
    const cancel = await f
      .authorize(
        supertest(f.server).post(
          `/session/${SESSION_ID}/managed-runtime/cancel`,
        ),
      )
      .send({
        promptId: PROMPT_ID,
        checkpointId: 'checkpoint',
        activationId: f.resident.managed.activation.activationId,
      });
    expect(cancel.body.code).not.toBe('hosted_session_closing');
    expect(cancel.body.code).not.toBe('hosted_lifecycle_operation_active');
    await f
      .authorize(supertest(f.server).delete(`/session/${SESSION_ID}`))
      .expect(204);
  });

  // 【補足】ジャーナルに記録済みのキャンセル（cancel.requested）は、リカバリー時点で元の締め切り（deadline）を
  // 過ぎていても有効であり、ターンは cancelled として決着することを確認する（R3-2）。
  // 1. 締め切り 10 秒のプロンプトでモデルのメイン試行を開始（リクエストを公開・記録）し、abort を待つ状態にする。
  // 2. 締め切り前に /cancel を送り、cancel.requested がジャーナルに記録されたことを確認する。
  // 3. Date.now をスパイして「締め切り + 1ms 以降」に時計を進め、driveRuntimeRecovery で load する。
  // 4. turn.settled が 1 件だけ、outcome / stopReason ともに cancelled であること（期限切れ扱いにならない）。
  it('keeps a journaled cancellation after the recovered request deadline passes (R3-2)', async () => {
    const f = await recoveryFileSession();
    let modelWaiting = false;
    state.model.mockImplementationOnce(async ({ modelScope, signal }) => {
      const prepared: LlmPreparedRequest = {
        request: {
          model: 'fixture',
          contents: [{ role: 'user', parts: [{ text: 'original' }] }],
          config: { temperature: 0.3 },
        },
        history: [{ role: 'user', parts: [{ text: 'original' }] }],
        completedToolCallIds: [],
        routeSelector: 'openai:fixture',
        providerPin: 'a'.repeat(64),
        promptTokensForClamp: 12,
      };
      // 【補足】createHostedModelRequest / publishHostedModelRequest（hosted-model-recovery.ts）で、リカバリーに使える
      // モデルリクエストの記録を作り、beginMainAttempt に渡してジャーナル上に「モデル呼び出し中」を残す。
      const request = modelRecovery.createHostedModelRequest(
        f.resident.managed,
        PROMPT_ID,
        prepared,
        0,
        false,
        undefined,
        { bootId: BOOT_ID, eventEpoch: 'source-epoch' },
      );
      await modelScope!.beginMainAttempt(
        'fixture',
        await modelRecovery.publishHostedModelRequest(
          f.resident.managed,
          request,
        ),
      );
      return new Promise<never>((_resolve, reject) => {
        signal.addEventListener('abort', () =>
          reject(
            new LlmRequestPreparationError('park cancellation before terminal'),
          ),
        );
        modelWaiting = true;
      });
    });
    await f.submit(10_000);
    // Bounded by the submitted deadline: a later model entry would put /cancel
    // past the deadline the ordering assertion below pins.
    //
    // 日本語
    // 提出した締め切りで上限を設ける: モデルへの到達がそれより遅いと、/cancel が下の順序アサーションで固定している
    // 締め切りを過ぎてしまう。
    await vi.waitFor(() => expect(modelWaiting).toBe(true), {
      timeout: 10_000,
    });
    await f
      .authorize(supertest(f.server).post(`/session/${SESSION_ID}/cancel`))
      .expect(204);
    await f.idle();
    const events = () =>
      f.resident.managed.authority.eventsInSequenceRange(
        1,
        f.resident.managed.authority.committedSequence,
      );
    const deadline = events().find((event) => event.kind === 'input.accepted')!
      .payload['deadline'] as number;
    const cancellation = events().find(
      (event) => event.kind === 'cancel.requested',
    )!;
    expect(cancellation.occurredAt).toBeLessThan(deadline);
    // 【補足】本物の Date.now を退避し、経過時間は保ったまま基準だけを deadline + 1 にずらす偽の時計を作る。
    const now = Date.now.bind(Date);
    const elapsedStart = now();
    const clock = vi
      .spyOn(Date, 'now')
      .mockImplementation(() => deadline + 1 + now() - elapsedStart);
    try {
      state.model.mockImplementationOnce(async ({ signal }) => {
        signal.throwIfAborted();
        return { text: 'unexpected', model: 'fixture' };
      });
      await headers(supertest(f.server).post(`/session/${SESSION_ID}/load`))
        .send({
          managedSessionStore: store(),
          toolProfile: 'hosted-workspace-files/1',
          driveRuntimeRecovery: true,
        })
        .expect(200);
      await vi.waitFor(
        () =>
          expect(
            events().filter((event) => event.kind === 'turn.settled'),
          ).toHaveLength(1),
        { timeout: settleTimeoutMs() },
      );
      expect(
        events().find((event) => event.kind === 'turn.settled')!.payload,
      ).toMatchObject({ outcome: 'cancelled', stopReason: 'cancelled' });
    } finally {
      clock.mockRestore();
    }
    await f.idle();
    await f
      .authorize(supertest(f.server).delete(`/session/${SESSION_ID}`))
      .expect(204);
  });

  // 【補足】常駐セッションでのリカバリー load と、同時に来た close の整合性を確認する（R3-8）。
  // 1. 終端結果（managed-turn-result）の公開を失敗させてターンをリカバリー待ちにする（モデル出力自体はコミット済み）。
  // 2. driveRuntimeRecovery の load を開始し、コミット済みモデル出力の読み取り（findHostedCommittedModelOutput）で止める。
  // 3. その間、mcpClosing 中の load は 409 hosted_session_closing、通常の重複 load も 409。
  // 4. DELETE を送ってから load を再開させる。close が勝った（204）なら load は 404/409 でセッションは消えている。
  //    load が勝ったなら close は 409 hosted_turn_active、load は 200 で、その後に close できる。
  // どちらの順序になっても、半端な状態（閉じたのにリカバリーが走る等）が残らないことが要点。
  it('keeps resident recovery and concurrent close consistent (R3-8)', async () => {
    const f = await recoveryFileSession();
    const publish = LocalManagedSessionResourceStore.prototype.publish;
    const refuse = vi
      .spyOn(LocalManagedSessionResourceStore.prototype, 'publish')
      .mockImplementation(function (
        this: LocalManagedSessionResourceStore,
        kind,
        bytes,
      ) {
        return kind === 'managed-turn-result'
          ? Promise.reject(new Error('terminal unavailable'))
          : publish.call(this, kind, bytes);
      });
    state.model.mockImplementationOnce(async ({ modelScope }) => {
      const finish = await modelScope!.beginMainAttempt('fixture');
      await finish(true, {});
      return { text: 'committed answer', model: 'fixture' };
    });
    await f.submit();
    await f.idle();
    refuse.mockRestore();
    const find = modelRecovery.findHostedCommittedModelOutput;
    let release!: () => void;
    let reading = false;
    const gate = new Promise<void>((resolve) => (release = resolve));
    vi.spyOn(
      modelRecovery,
      'findHostedCommittedModelOutput',
    ).mockImplementationOnce(async (...args) => {
      const committed = await find(...args);
      expect(committed).toBeDefined();
      reading = true;
      await gate;
      return committed;
    });
    const loading = headers(
      supertest(f.server).post(`/session/${SESSION_ID}/load`),
    )
      .send({
        managedSessionStore: store(),
        toolProfile: 'hosted-workspace-files/1',
        driveRuntimeRecovery: true,
      })
      .then((response) => response);
    try {
      await vi.waitFor(() => expect(reading).toBe(true), {
        timeout: settleTimeoutMs(),
      });
      f.resident.mcpClosing = true;
      const closingRefusal = await headers(
        supertest(f.server).post(`/session/${SESSION_ID}/load`),
      ).send({
        managedSessionStore: store(),
        toolProfile: 'hosted-workspace-files/1',
        driveRuntimeRecovery: true,
      });
      expect(closingRefusal.status).toBe(409);
      expect(closingRefusal.body.code).toBe('hosted_session_closing');
      f.resident.mcpClosing = false;
      await headers(supertest(f.server).post(`/session/${SESSION_ID}/load`))
        .send({
          managedSessionStore: store(),
          toolProfile: 'hosted-workspace-files/1',
          driveRuntimeRecovery: true,
        })
        .expect(409);
      const closed = await f.authorize(
        supertest(f.server).delete(`/session/${SESSION_ID}`),
      );
      release();
      const loaded = await loading;
      if (closed.status === 204) {
        expect([404, 409]).toContain(loaded.status);
        await f
          .authorize(supertest(f.server).get(`/session/${SESSION_ID}/status`))
          .expect(404);
      } else {
        expect(closed.status).toBe(409);
        expect(closed.body.code).toBe('hosted_turn_active');
        expect(loaded.status).toBe(200);
        await f.status();
        await f.idle();
        await f
          .authorize(supertest(f.server).delete(`/session/${SESSION_ID}`))
          .expect(204);
      }
    } finally {
      f.resident.mcpClosing = false;
      release();
      await loading;
    }
  });

  // 【補足】ネイティブなファイル書き込みツール（write_file）を実行して完了したターンの後始末（release）が
  // 503 runtime_unavailable で失敗し続けるとき、本物のスケジューラーの間隔（cadence）で再試行されることを確認する。
  // 通常のプロンプト（ordinary）と、ジャーナルへ直接 submitInput してウェイクスケジューラーで起動した
  // ターン（wake）の両方で確認する。
  // - 失敗した release がちょうど 4 回（3 回目と 4 回目の間隔は 400ms 以上 = バックオフ）、その間 blocked。
  // - 回復後は成功が 1 回で blocked / cleanupBlocked が解除され、すべて元ターンのランタイムが対象。
  // - モデル・prepare・execute は各 1 回だけ（ツールを再実行しない）。turn.settled は 1 件、hosted.cleanup は confirmed。
  it.each(['ordinary', 'wake'])(
    'retries completed native-file cleanup on the real scheduler cadence (%s)',
    async (source) => {
      const f = await recoveryFileSession();
      vi.mocked(HostedWorkspaceBroker.prototype.warm).mockImplementation(
        async function (this: HostedWorkspaceBroker) {
          this.runtime = {
            bindingId: 'binding',
            generation: '1',
            workspaceGeneration: '1',
          };
        },
      );
      const prepare = vi
        .spyOn(HostedWorkspaceBroker.prototype, 'prepare')
        .mockImplementation(async () => randomUUID());
      const execute = vi
        .spyOn(HostedWorkspaceBroker.prototype, 'execute')
        .mockResolvedValue({
          executionStatus: 'success',
          responseParts: [{ text: 'written' }],
        });
      let unavailable = true;
      // 【補足】各 release 呼び出しの対象オーナー・引数・失敗したか・時刻を記録し、再試行の回数と間隔を検証する。
      const releases: Array<{
        owner: string;
        options: unknown;
        failed: boolean;
        at: number;
      }> = [];
      vi.mocked(HostedWorkspaceBroker.prototype.release).mockImplementation(
        async function (this: HostedWorkspaceBroker, options) {
          releases.push({
            owner: this.runtimeSessionId,
            options,
            failed: unavailable,
            at: Date.now(),
          });
          if (unavailable)
            throw new HostedWorkspaceBrokerRejection(
              503,
              'runtime_unavailable',
            );
        },
      );
      state.model.mockImplementationOnce(async ({ toolTurn, signal }) => {
        const call = {
          name: 'write_file',
          callId: 'call-1',
          args: { file_path: 'a.txt', content: 'x' },
          isClientInitiated: false,
          prompt_id: PROMPT_ID,
        };
        await toolTurn!.execute(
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
          signal,
        );
        return { text: 'done', model: 'test-model' };
      });
      try {
        if (source === 'ordinary') await f.submit();
        else {
          // 【補足】wake の場合: プロンプト API を通さず、source: 'monitor' の入力をジャーナルへ直接投入し、
          // ウェイクスケジューラーの kick() でターンを起動する。
          const managed = f.resident.managed;
          const content = Buffer.from(JSON.stringify({ text: 'write a.txt' }));
          await managed.authority.submitInput(
            {
              operation: 'submitInput',
              commandId: PROMPT_ID,
              sessionKey: managed.authority.sessionHeader.sessionKey,
              contentDigest: createHash('sha256').update(content).digest('hex'),
            },
            {
              inputId: PROMPT_ID,
              turnId: PROMPT_ID,
              source: 'monitor',
              contentRef: await managed.resources.publish(
                'managed-input',
                content,
              ),
              admissionRef: await managed.resources.publish(
                'managed-admission',
                Buffer.from('{}'),
              ),
              deadline: null,
              wakeReason: 'input',
            },
          );
          (
            f.resident as unknown as { monitorWake: HostedMonitorWakeScheduler }
          ).monitorWake.kick();
        }
        await vi.waitFor(
          () => {
            expect(f.resident.cleanupBlocked).toBe(true);
            expect(releases.length).toBeGreaterThan(0);
          },
          { timeout: settleTimeoutMs() },
        );
        await vi.waitFor(
          () => expect(releases.filter((item) => item.failed)).toHaveLength(4),
          { timeout: settleTimeoutMs() },
        );
        expect(releases[3].at - releases[2].at).toBeGreaterThanOrEqual(400);
        expect(releases).toHaveLength(4);
        expect(f.resident.blocked).toBe(true);
        unavailable = false;
        await vi.waitFor(
          () => {
            expect(f.resident.blocked).toBe(false);
            expect(f.resident.cleanupBlocked).toBe(false);
          },
          { timeout: settleTimeoutMs() },
        );
        expect(releases.filter((item) => !item.failed)).toHaveLength(1);
        expect(
          releases.every(
            (item) => item.owner === hostedRuntimeSessionId(PROMPT_ID),
          ),
        ).toBe(true);
        expect(releases.at(-1)!.options).toEqual({
          bindingId: 'binding',
          generation: '1',
        });
        expect(state.model).toHaveBeenCalledOnce();
        expect(prepare).toHaveBeenCalledOnce();
        expect(execute).toHaveBeenCalledOnce();
        const events = f.resident.managed.authority.eventsInSequenceRange(
          1,
          f.resident.managed.authority.committedSequence,
        );
        expect(
          events.filter(
            (event) =>
              event.kind === 'turn.settled' &&
              event.payload['turnId'] === PROMPT_ID,
          ),
        ).toHaveLength(1);
        expect(
          events.filter((event) => event.kind === 'hosted.cleanup').at(-1)!
            .payload['state'],
        ).toBe('confirmed');
      } finally {
        unavailable = false;
        await f
          .authorize(supertest(f.server).delete(`/session/${SESSION_ID}`))
          .expect(204);
      }
    },
  );
});
