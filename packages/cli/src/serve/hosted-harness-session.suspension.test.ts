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
  headers,
  mcpApp,
  settleTimeoutMs,
  setupHostedTextSession,
  state,
  store,
} from './hosted-harness-session.test-helper.js';
import {
  sleep,
  statsOf,
  statusOf,
} from './hosted-harness-session-suspension.test-helper.js';
import { createHash, randomUUID } from 'node:crypto';
import { type Server } from 'node:http';
import supertest from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import { HostedMcpSession } from './hosted-mcp-session.js';
import { HostedWorkspaceBroker } from './hosted-workspace-broker.js';
import { HostedToolRecoveryRequiredError } from './hosted-workspace-tool-turn.js';
import { HostedContextCompression } from './hosted-context-compression.js';

// Phase 1 of the stateless Hosted Harness design: an idle Session drains
// its non-terminal owners and seals its writer, and the next load cold-opens
// it. The gate refuses work while a teardown converges and keeps refusing
// after an uncertain one, until operator recovery.
//
// 日本語
// ステートレスな Hosted Harness 設計のフェーズ 1: アイドル状態のセッションは、終了状態にない所有物
// （non-terminal owners、MCP 接続や Runtime 束縛など）を片付け（drain）、ジャーナルの書き込み権限
// （writer）を封印（seal）する。次の load はそれを cold open（ディスクから開き直し）する。
// teardown（後片付け）が収束するまでの間ゲートは処理を拒否し、結果が不確定（uncertain）だった場合は
// 運用者による回復まで拒否し続ける。
// 【補足】このファイルの役割: hosted-harness-session.ts のアイドル停止（idle suspension）機能を
// HTTP 越しに検証する。app() の suspensionOptions で idleSuspendMs（無操作でこの時間経つと停止）や
// 再試行回数・調停待ち時間・cold open 同時数上限などを短く設定し、次を確かめる:
//   1. 停止時のウェイクスタンプ（wakeStamps）と、プール配置（pooled placement）の解放順序
//   2. 何が「活動中」とみなされて停止を防ぐか（変更系リクエスト、SSE ストリーム、保留中の MCP 操作 等）
//   3. teardown 途中・失敗時のゲート応答（409 hosted_session_closing / hosted_session_teardown_blocked）
//   4. cold open の同時数上限と空きスロット（freeClaimSlots）の計算
// 停止状態の判定は status ルートが 404 を返すこと（セッションがメモリ上に居ない）で行う。
// 補助関数 sleep / statsOf / statusOf は hosted-harness-session-suspension.test-helper.ts にある。
describe('idle suspension', () => {
  beforeEach(setupHostedTextSession);

  // 【補足】最小構成のセッションを作成し、以後のリクエストに付けるクライアント ID を返す。
  async function createIdleSession(server: Server): Promise<string> {
    const created = await headers(supertest(server).post('/session')).send({
      sessionId: SESSION_ID,
      sessionScope: 'thread',
      managedSessionStore: store(),
    });
    expect(created.status).toBe(200);
    return created.body.clientId as string;
  }

  // 【補足】プール管理インスタンス（instanceId='pod-a'）上に配置されたセッションを作成する。
  // harnessPlacement は「どのインスタンス・どのブート・何世代目の配置か」を表し、所有権の解放時の照合に使われる。
  // writerToken はジャーナル書き込み権限を示すトークン。
  async function createPooledIdleSession(server: Server): Promise<string> {
    const created = await headers(supertest(server).post('/session'))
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
      .expect(200);
    return created.body.clientId as string;
  }

  // 【補足】status が 404 になる（= 停止してメモリから降ろされた）まで最大 5 秒待つ。
  async function expectSuspended(server: Server, clientId: string) {
    await vi.waitFor(
      async () => {
        expect((await statusOf(server, clientId)).status).toBe(404);
      },
      { timeout: 5000 },
    );
  }

  const loadSession = (server: Server) =>
    headers(supertest(server).post(`/session/${SESSION_ID}/load`)).send({
      managedSessionStore: store(),
    });

  // 【補足】ジャーナルに追記されるレコード群の中に「activation.changed（phase=released）」、つまり
  // teardown の最終段階で書き込み権限を手放す（seal する）レコードが含まれるかを判定する。
  // state.appendFault（ジャーナル追記への故障注入フック）の中で、この追記だけを遅延・失敗させるのに使う。
  const isActivationRelease = (records: readonly unknown[]) =>
    (
      records as Array<{
        managedSession?: { kind?: string; payload?: { phase?: string } };
      }>
    ).some(
      (record) =>
        record.managedSession?.kind === 'activation.changed' &&
        record.managedSession?.payload?.phase === 'released',
    );

  // 【補足】コントロールプレーンが起床を代行する環境（wakeDispatch=true）では、保留中の起床が何もない
  // 正常停止のときに { pending: false, dueAt: 0 } のスタンプが 1 件記録されることを確認する。
  // コントロールプレーンはこのスタンプを見て「次にいつセッションを起こすべきか」を判断する。
  it('stamps a clean suspension with nothing pending where the control plane dispatches wakes', async () => {
    state.wakeDispatch = true;
    state.wakeStamps.length = 0;
    try {
      const server = await app(false, undefined, true, { idleSuspendMs: 150 });
      const clientId = await createIdleSession(server);
      await vi.waitFor(
        async () => {
          expect((await statusOf(server, clientId)).status).toBe(404);
        },
        { timeout: 5000 },
      );
      expect(state.wakeStamps).toEqual([{ pending: false, dueAt: 0 }]);
    } finally {
      state.wakeDispatch = false;
    }
  });

  // 【補足】ストアが配置解放（suspensionPlacementRelease）に対応している場合、プール配置のセッションは
  // quiesce（静止）→ seal（封印、ウェイクスタンプ記録）→ release（配置解放）の順に遷移し、解放要求に
  // 配置情報（instanceId / bootId / placementEpoch）と operationId が含まれることを確認する。
  // 封印前に解放すると、別インスタンスが開いたセッションと古い書き込みが競合しうるため順序が重要。
  it('releases a pooled placement only after the clean wake seal', async () => {
    state.wakeDispatch = true;
    state.suspensionPlacementRelease = true;
    try {
      const server = await app(false, 'pod-a', true, { idleSuspendMs: 150 });
      const clientId = await createPooledIdleSession(server);
      await expectSuspended(server, clientId);

      expect(state.ownershipTransitions).toEqual([
        'quiesce',
        'seal',
        'release',
      ]);
      expect(state.ownershipQuiesces).toHaveLength(1);
      expect(state.wakeStamps).toEqual([{ pending: false, dueAt: 0 }]);
      expect(state.ownershipReleases).toHaveLength(1);
      expect(state.ownershipReleases[0]).toMatchObject({
        instanceId: 'pod-a',
        bootId: BOOT_ID,
        placementEpoch: 1,
        operationId: expect.any(String),
      });
    } finally {
      state.wakeDispatch = false;
    }
  });

  // 【補足】ストアが配置解放の機能を持たない場合は、停止しても quiesce も release も行わない（配置を保持する）。
  it('keeps a pooled placement when the Store lacks the release capability', async () => {
    state.wakeDispatch = true;
    try {
      const server = await app(false, 'pod-a', true, { idleSuspendMs: 150 });
      const clientId = await createPooledIdleSession(server);
      await expectSuspended(server, clientId);

      expect(state.ownershipQuiesces).toHaveLength(0);
      expect(state.ownershipReleases).toHaveLength(0);
    } finally {
      state.wakeDispatch = false;
    }
  });

  // 【補足】配置解放の 1 回目が失敗（応答喪失を模擬）した場合、再試行されるのは release だけで、
  // quiesce・ウェイクスタンプ・activation の解放記録はそれぞれ 1 回のままであり、2 回目の release 要求は
  // 1 回目と完全に同一（同じ operationId と証明）であることを確認する。同一要求で再試行することで、
  // 実は 1 回目がサーバー側で成功していた場合でも冪等に扱える。
  // appendFault は追記を横取りして activation 解放の回数を数え、本物の追記（append）も実行して true を返す。
  it('retries only placement release with the identical operation and proof', async () => {
    state.wakeDispatch = true;
    state.suspensionPlacementRelease = true;
    state.ownershipReleaseFault = async (_request, attempt) => {
      if (attempt === 1) throw new Error('lost release acknowledgement');
    };
    let activationReleases = 0;
    state.appendFault = async (_journal, records, append) => {
      if (isActivationRelease(records)) activationReleases += 1;
      await append(records);
      return true;
    };
    try {
      const server = await app(false, 'pod-a', true, {
        idleSuspendMs: 100,
        suspendRetryBaseMs: 5,
        suspendRetryCap: 2,
      });
      const clientId = await createPooledIdleSession(server);
      await expectSuspended(server, clientId);

      expect(state.ownershipQuiesces).toHaveLength(1);
      expect(state.wakeStamps).toHaveLength(1);
      expect(activationReleases).toBe(1);
      expect(state.ownershipReleases).toHaveLength(2);
      expect(state.ownershipReleases[1]).toEqual(state.ownershipReleases[0]);
      expect(state.ownershipTransitions).toEqual([
        'quiesce',
        'seal',
        'release',
        'release',
      ]);
    } finally {
      state.wakeDispatch = false;
    }
  });

  // 【補足】基本の正常系: 150ms 無操作で停止（status 404）し、次の load で cold open されて
  // 新しいクライアント ID で status 200 に戻り、正常停止カウンタ cleanSuspensions が 1 になる。
  it('suspends an idle session and cold-opens it on the next load', async () => {
    const server = await app(false, undefined, true, { idleSuspendMs: 150 });
    const clientId = await createIdleSession(server);
    await vi.waitFor(
      async () => {
        expect((await statusOf(server, clientId)).status).toBe(404);
      },
      { timeout: 5000 },
    );
    const load = await loadSession(server);
    expect(load.status).toBe(200);
    expect((await statusOf(server, load.body.clientId)).status).toBe(200);
    expect(statsOf(server).cleanSuspensions).toBe(1);
  });

  // 【補足】停止の統計がインスタンスの内部メトリクスルート（/internal/hosted-harness/v1/metrics）に出ることを確認する。
  it('reports its suspension counts on the instance metrics route', async () => {
    const server = await app(false, 'pod-a', true, { idleSuspendMs: 150 });
    const created = await headers(supertest(server).post('/session'))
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
      .expect(200);
    await vi.waitFor(
      async () => {
        expect(
          (await statusOf(server, created.body.clientId as string)).status,
        ).toBe(404);
      },
      { timeout: 5000 },
    );
    const metrics = await headers(
      supertest(server).get('/internal/hosted-harness/v1/metrics'),
    ).expect(200);
    expect(metrics.body.suspension).toMatchObject({ cleanSuspensions: 1 });
  });

  it.each([
    ['parks the MCP owner when the Broker advertises parking', true],
    ['drains the MCP owner when the Broker does not', false],
  ])('%s', async (_name, parkable) => {
    // 【補足】MCP サーバー接続（MCP owner）の停止時の扱いを 2 通り検証する:
    //   - parkable=true（Broker が「駐車（parking）」に対応）: 接続を解放せず残し（mcp-release もマウント解放もしない）、
    //     再ロード後の MCP 操作でも再設定（mcp-configure）が不要
    //   - parkable=false: 停止時に mcp-release とマウント解放を 1 回ずつ行い、再ロード後は再設定が必要
    // どちらの場合も Broker 全体の release（Runtime 束縛の解放）は呼ばない。
    // mcpApp は MCP 用の app を立てるテストヘルパー。acquire のモックを包んで mcpParkable を設定している。
    const { server, authorize, requests } = await mcpApp(
      false,
      ['demo'],
      'hosted-workspace-mcp/1',
      {},
      { idleSuspendMs: 2000 },
    );
    const acquire = vi.mocked(HostedWorkspaceBroker.prototype.acquire);
    const original = acquire.getMockImplementation()!;
    acquire.mockImplementation(async function (this: HostedWorkspaceBroker) {
      await original.call(this);
      this.mcpParkable = parkable;
    });
    vi.spyOn(HostedWorkspaceBroker.prototype, 'mountClaim').mockReturnValue(
      'idle-claim',
    );
    const releaseMount = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'releaseMount')
      .mockResolvedValue();
    const operation = () => ({
      operationId: randomUUID(),
      serverId: 'demo',
      request: { kind: 'resource_read', uri: 'memory://note' },
    });
    await authorize(
      supertest(server).post(`/session/${SESSION_ID}/mcp/operations`),
    )
      .send(operation())
      .expect(202);
    await vi.waitFor(() =>
      expect(requests.some((request) => request.kind === 'mcp-configure')).toBe(
        true,
      ),
    );
    // The first configure belongs to this Session's posted operation; its
    // control context names the owner broker. A prior test's lingering idle
    // timer can drain an already-drained owner during this window, calling
    // releaseMount without an mcp-release, so scope the mount/release counts
    // to this owner rather than the prototype-wide spies.
    //
    // 日本語
    // 最初の configure はこのセッションが投げた操作のもので、その control 呼び出しのコンテキスト（this）が
    // 所有者の Broker を指す。この間に、前のテストで残ったアイドルタイマーが既に片付け済みの所有者を再度
    // 片付け、mcp-release を伴わない releaseMount を呼ぶことがある。そのため、プロトタイプ全体のスパイの
    // 回数ではなく、この所有者に限定してマウント・解放の回数を数える。
    // 【補足】mock.contexts はモック呼び出し時の this の一覧。インスタンスを特定するのに使っている。
    const control = vi.mocked(HostedWorkspaceBroker.prototype.control);
    const configureCall = control.mock.calls.findIndex(
      ([operation]) => operation.kind === 'mcp-configure',
    );
    const owner = control.mock.contexts[configureCall] as HostedWorkspaceBroker;
    await vi.waitFor(() => expect(statsOf(server).cleanSuspensions).toBe(1), {
      timeout: 10_000,
    });
    const released = requests.filter((r) => r.kind === 'mcp-release');
    expect(released).toHaveLength(parkable ? 0 : 1);
    expect(
      releaseMount.mock.contexts.filter((context) => context === owner),
    ).toHaveLength(parkable ? 0 : 1);
    expect(
      vi
        .mocked(HostedWorkspaceBroker.prototype.release)
        .mock.contexts.filter((context) => context === owner),
    ).toHaveLength(0);

    requests.length = 0;
    const load = await headers(
      supertest(server).post(`/session/${SESSION_ID}/load`),
    ).send({
      managedSessionStore: store(),
      toolProfile: 'hosted-workspace-mcp/1',
      mcpServers: [
        {
          serverId: 'demo',
          serverRevision: 1,
          definitionDigest: 'a'.repeat(64),
        },
      ],
    });
    expect(load.status).toBe(200);
    await headers(
      supertest(server).post(`/session/${SESSION_ID}/mcp/operations`),
    )
      .set('X-Qwen-Client-Id', load.body.clientId as string)
      .send(operation())
      .expect(202);
    expect(requests.some((r) => r.kind === 'mcp-configure')).toBe(!parkable);
    // Do not leak this second idle teardown into the next test's mock scope.
    // 2 回目のアイドル teardown が次のテストのモックの有効範囲に漏れ出さないよう、完了を待つ。
    await vi.waitFor(() => expect(statsOf(server).cleanSuspensions).toBe(2), {
      timeout: 10_000,
    });
  });

  // 【補足】受理された変更系リクエスト（ここではタイトル変更）がアイドルタイマーをリセットすることを確認する。
  // 実時間の sleep を使うため、タイマーのジッター（最大 +10%）を考慮して待ち時間を設計している。
  it('an admitted mutation resets the idle timer', async () => {
    const server = await app(false, undefined, true, { idleSuspendMs: 4000 });
    const clientId = await createIdleSession(server);
    await sleep(2400);
    await headers(supertest(server).post(`/session/${SESSION_ID}/title`))
      .set('X-Qwen-Client-Id', clientId)
      .send({ title: 'still here' })
      .expect(200);
    // Past the original deadline (4000ms + ≤10% jitter = ≤4400ms) and before
    // the one the title re-armed (≥6400ms from the create). Each sleep(2400)
    // has 1600ms of overrun tolerance before its own bound, but the residency
    // check itself clears the worst-case original fire by only ~400ms, so the
    // two sleeps must total more than idleMs * 1.1 (#18053).
    //
    // 日本語
    // 元の期限（4000ms + 最大 10% のジッター = 最大 4400ms）は過ぎ、タイトル変更で張り直された期限
    // （作成から 6400ms 以上）にはまだ達していない時点。各 sleep(2400) は自分の上限まで 1600ms の超過余裕が
    // あるが、常駐確認そのものは最悪ケースの元の発火時刻を約 400ms しか上回らないので、2 回の sleep の
    // 合計は idleMs * 1.1 を超えていなければならない（#18053）。
    await sleep(2400);
    expect((await statusOf(server, clientId)).status).toBe(200);
    await vi.waitFor(
      async () => {
        expect((await statusOf(server, clientId)).status).toBe(404);
      },
      { timeout: 5000 },
    );
  });

  // 【補足】常駐中のセッションに対する load（同じクライアント ID を再利用する応答）もアイドル時計をリセットすることを確認する。
  it('a resident-reuse load resets the idle clock', async () => {
    const server = await app(false, undefined, true, { idleSuspendMs: 300 });
    const clientId = await createIdleSession(server);
    await sleep(200);
    // The load route is registered before the session middleware, so a
    // resident-reuse reply never reaches the middleware's noteActivity;
    // sendAttachment must reset the clock itself (qqqys R1-2).
    // load ルートはセッション用ミドルウェアより前に登録されているため、常駐再利用の応答はミドルウェアの
    // noteActivity（活動記録）を通らない。よって sendAttachment 自身が時計をリセットしなければならない
    // （レビュー指摘 qqqys R1-2）。
    const reuse = await headers(
      supertest(server).post(`/session/${SESSION_ID}/load`),
    )
      .set('X-Qwen-Client-Id', clientId)
      .send({
        managedSessionStore: store(),
        passiveManagedRuntimeRecovery: true,
      });
    expect(reuse.status).toBe(200);
    expect(reuse.body.clientId).toBe(clientId);
    // Past the original deadline (~300ms from create) but before the
    // re-armed one (~200 + 300ms): the reuse reset the clock, so the
    // Session is still resident.
    // 元の期限（作成から約 300ms）は過ぎたが、張り直された期限（約 200 + 300ms）より前の時点。
    // 再利用で時計がリセットされたので、セッションはまだ常駐している。
    await sleep(200);
    expect((await statusOf(server, clientId)).status).toBe(200);
    await vi.waitFor(
      async () => {
        expect((await statusOf(server, clientId)).status).toBe(404);
      },
      { timeout: 5000 },
    );
  });

  // 【補足】イベントストリーム（/events、SSE = Server-Sent Events）を開いている間は停止しないことを確認する。
  // supertest ではなく fetch を使うのは、ストリームを開いたまま保持し、AbortController で任意の時点に
  // 切断するため。切断後は停止して status が 404 になる。
  it('an open event stream keeps the session resident', async () => {
    const server = await app(false, undefined, true, { idleSuspendMs: 150 });
    const clientId = await createIdleSession(server);
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No port');
    const stream = new AbortController();
    try {
      const opened = await fetch(
        `http://127.0.0.1:${address.port}/session/${SESSION_ID}/events`,
        {
          headers: {
            'X-Qwen-Harness-Protocol-Version': '1',
            'X-Qwen-Harness-Boot-Id': BOOT_ID,
            'X-Qwen-Client-Id': clientId,
          },
          signal: stream.signal,
        },
      );
      expect(opened.status).toBe(200);
      // An open stream is a reader the teardown would cut, so the predicate
      // refuses it across several idle periods.
      // 開いているストリームは teardown が切断してしまう読み手なので、停止可否の判定（predicate）は
      // 何度アイドル期間が来ても停止を拒否する（eligibilityFailures が増える）。
      await sleep(500);
      expect((await statusOf(server, clientId)).status).toBe(200);
      expect(statsOf(server).cleanSuspensions).toBe(0);
      expect(statsOf(server).eligibilityFailures).toBeGreaterThanOrEqual(1);
      stream.abort();
      await vi.waitFor(
        async () => {
          expect((await statusOf(server, clientId)).status).toBe(404);
        },
        { timeout: 5000 },
      );
    } finally {
      stream.abort();
      server.closeAllConnections();
    }
  });

  // 【補足】クライアントが途中で切断した変更系リクエストでも、サーバー側の非同期処理（async tail）が
  // 終わるまでは「受理済み作業」として数え続け、その間に teardown を完了させないことを確認する。
  // 手順: 認可処理の中で Promise（stall）を使って処理を止める → クライアント側で abort → 700ms 待つ →
  // ゲートは閉じかけ（409 hosted_session_closing）だが停止は完了していない → release() で処理を再開 →
  // ようやく停止して 404 になる。`let release!: () => void` の `!` は「後で必ず代入される」と型検査に伝える記法。
  it('a disconnected mutation keeps its own async tail counted', async () => {
    const server = await app(false, undefined, true, { idleSuspendMs: 200 });
    const clientId = await createIdleSession(server);
    let release!: () => void;
    const stall = new Promise<void>((resolve) => {
      release = resolve;
    });
    let stalled = false;
    // Stall the admitted request inside its own authorization await: the
    // work holds no busy flag and has not entered the authority's serial
    // queue yet, so only the admitted-work count keeps teardown off it.
    // 受理済みリクエストを、それ自身の認可 await の中で止める: この時点の作業は busy フラグを持たず、
    // authority の直列キューにもまだ入っていないので、teardown を防げるのは受理済み作業のカウントだけである。
    state.authorizeOrdinary.mockImplementation(async () => {
      if (!stalled) {
        stalled = true;
        await stall;
      }
    });
    const request = headers(
      supertest(server).post(`/session/${SESSION_ID}/title`),
    )
      .set('X-Qwen-Client-Id', clientId)
      .send({ title: 'disconnected caller' });
    const settled = request.then(
      () => undefined,
      () => undefined,
    );
    await vi.waitFor(
      async () => {
        expect(stalled).toBe(true);
      },
      { timeout: 5000 },
    );
    // The socket closes while the commit is still in flight. Releasing the
    // admitted unit here would let teardown start under live work.
    // コミットがまだ進行中の間にソケットが閉じる。ここで受理済み作業の単位を解放してしまうと、
    // 生きている作業の下で teardown が始まってしまう。
    request.abort();
    await settled;
    await sleep(700);
    // The attempt raised its gate and is still waiting for the admitted unit,
    // so routes answer the reversible closing refusal — never a completed
    // suspension, which is what releasing on the socket's 'close' produced.
    // 停止の試みはゲートを上げたうえで、受理済み作業の完了をまだ待っている。そのためルートは取り消し可能な
    // 「closing」拒否を返す。停止完了（404）にはならない。ソケットの 'close' イベントで解放していた
    // 以前の実装では、停止完了になってしまっていた。
    const gated = await statusOf(server, clientId);
    expect(gated.status).toBe(409);
    expect(gated.body.code).toBe('hosted_session_closing');
    expect(statsOf(server).cleanSuspensions).toBe(0);
    release();
    await vi.waitFor(
      async () => {
        expect((await statusOf(server, clientId)).status).toBe(404);
      },
      { timeout: 5000 },
    );
  });

  // 【補足】ジャーナル上に保留中の MCP 操作の記録が残っている間は、停止せず常駐し続け（eligibilityFailures が増える）、
  // かつ teardown を試みて失敗した「blocked」状態にもならない（blockedTeardowns=0）ことを確認する。
  // hasPendingOperations をモックで true にして保留記録を模擬し、モックを戻すと停止する。
  it('a pending MCP operation keeps the session resident, not blocked', async () => {
    const server = await app(true, undefined, true, { idleSuspendMs: 150 });
    const created = await headers(supertest(server).post('/session')).send({
      sessionId: SESSION_ID,
      sessionScope: 'thread',
      toolProfile: 'hosted-workspace-mcp/1',
      mcpServers: [
        {
          serverId: 'demo',
          serverRevision: 1,
          definitionDigest: 'a'.repeat(64),
        },
      ],
      managedSessionStore: store(),
    });
    expect(created.status).toBe(200);
    const clientId = created.body.clientId as string;
    // The durable record an abandoned dispatch leaves behind: the route's
    // finally already cleared mcpBusy, so only the record holds the Session.
    // The owner close in teardown step 3 refuses while it is pending.
    // 放棄されたディスパッチが残す永続記録: ルートの finally で mcpBusy は既にクリアされているので、
    // セッションを引き留めているのはこの記録だけである。teardown 手順 3 の所有者 close は、
    // これが保留中の間は拒否する。
    const pending = vi
      .spyOn(HostedMcpSession.prototype, 'hasPendingOperations')
      .mockReturnValue(true);
    try {
      await sleep(600);
      expect((await statusOf(server, clientId)).status).toBe(200);
      expect(statsOf(server).cleanSuspensions).toBe(0);
      // The defect this pins: without the durable term the attempt spends its
      // retries and hands the Session a blocked gate every idle period.
      // このテストが固定する不具合: 永続記録を停止可否の条件に含めないと、停止の試みが再試行を使い切り、
      // アイドル期間のたびにセッションへ blocked ゲートを与えてしまう。
      expect(statsOf(server).blockedTeardowns).toBe(0);
      expect(statsOf(server).eligibilityFailures).toBeGreaterThanOrEqual(1);
    } finally {
      pending.mockRestore();
    }
    await vi.waitFor(
      async () => {
        expect((await statusOf(server, clientId)).status).toBe(404);
      },
      { timeout: 5000 },
    );
  });

  // 【補足】activation 解放の追記が常に失敗し、teardown が再試行上限（suspendRetryCap=2）に達して blocked に
  // なった場合でも、書き込みリース（writer lease）の更新タイマーが停止されることを確認する。
  // 更新が続くとリースが失効せず、別の書き込み者による封鎖（fence）が永遠にできなくなる。
  it('a capped teardown ends the writer lease renewal', async () => {
    const server = await app(false, undefined, true, {
      idleSuspendMs: 150,
      suspendRetryBaseMs: 5,
      suspendRetryCap: 2,
      suspendReconcileMs: 400,
    });
    await createIdleSession(server);
    state.appendFault = async (_journal, records, _append) => {
      if (isActivationRelease(records)) throw new Error('store gone');
      return false;
    };
    await vi.waitFor(
      async () => {
        expect(statsOf(server).blockedTeardowns).toBe(1);
      },
      { timeout: 5000 },
    );
    // The bounded reconciliation only fences the old writer once the lease
    // lapses. The removed resident's Store client must not keep renewing it:
    // stopLocal() is never reached on this path, so the timer needs its own
    // stop (the activation renewal alone does not carry the writer lease).
    //
    // 日本語
    // 期限付きの調停（reconciliation）が古い書き込み者を封鎖できるのは、リースが失効してからである。
    // 取り除かれた常駐セッションのストアクライアントがリースを更新し続けてはならない。この経路では
    // stopLocal() に到達しないので、タイマーには専用の停止処理が必要である（activation の更新だけでは
    // writer リースは維持されない）。
    expect(state.writerRenewalStops).toBeGreaterThanOrEqual(1);
  });

  // 【補足】ツール回復が必要なエラー（HostedToolRecoveryRequiredError）でターンが回復待ち（recoveryBlocked）に
  // なり入力が保留（parked）されている間は、停止の試みが取り消され（revertedAttempts）、セッションは常駐し続ける。
  // 回復待ちの状態をメモリから降ろすと、回復操作を受けるセッションが失われるため。
  it('a parked input keeps the session resident', async () => {
    const server = await app(true, undefined, true, { idleSuspendMs: 150 });
    const clientId = await createIdleSession(server);
    state.model.mockRejectedValueOnce(
      new HostedToolRecoveryRequiredError(new Error('store gone')),
    );
    const prompt = [{ type: 'text', text: 'hello' }];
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
        const status = await statusOf(server, clientId);
        expect(status.body.recoveryBlocked).toBe(true);
      },
      { timeout: settleTimeoutMs() },
    );
    await sleep(400);
    const status = await statusOf(server, clientId);
    expect(status.status).toBe(200);
    expect(status.body.recoveryBlocked).toBe(true);
    expect(statsOf(server).revertedAttempts).toBeGreaterThanOrEqual(1);
    expect(statsOf(server).eligibilityFailures).toBeGreaterThanOrEqual(1);
    expect(statsOf(server).cleanSuspensions).toBe(0);
    await headers(supertest(server).delete(`/session/${SESSION_ID}`)).set(
      'X-Qwen-Client-Id',
      clientId,
    );
  });

  // 【補足】teardown が進行中（activation 解放の追記を stall で止めている間）は、通常ルート（タイトル変更）も
  // load も同じく 409 hosted_session_closing で拒否され、release() で再開すると停止が完了することを確認する。
  // appendFault が false を返すと、本来の追記処理がそのまま続行される。
  it('a converging teardown answers closing to routes and loads alike', async () => {
    const server = await app(false, undefined, true, {
      idleSuspendMs: 150,
      suspendRetryBaseMs: 10,
      suspendRetryCap: 2,
    });
    const clientId = await createIdleSession(server);
    let release!: () => void;
    const stall = new Promise<void>((resolve) => {
      release = resolve;
    });
    let stalled = false;
    state.appendFault = async (_journal, records, _append) => {
      if (isActivationRelease(records) && !stalled) {
        stalled = true;
        await stall;
      }
      return false;
    };
    await vi.waitFor(
      async () => {
        expect(stalled).toBe(true);
      },
      { timeout: 5000 },
    );
    const refused = await headers(
      supertest(server).post(`/session/${SESSION_ID}/title`),
    )
      .set('X-Qwen-Client-Id', clientId)
      .send({ title: 'too late' });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('hosted_session_closing');
    const loadRefused = await loadSession(server);
    expect(loadRefused.status).toBe(409);
    expect(loadRefused.body.code).toBe('hosted_session_closing');
    release();
    await vi.waitFor(
      async () => {
        expect((await statusOf(server, clientId)).status).toBe(404);
      },
      { timeout: 5000 },
    );
  });

  // 【補足】teardown の結果が不確定になった（activation 解放の追記が上限 2 回とも失敗した）場合の流れ:
  //   1. 調停待ち（suspendReconcileMs=400ms）の間、load も status も 409 hosted_session_teardown_blocked
  //   2. 期限後、ゲートは運用者の介入なしに自動解除される（reconciledGates=1）
  //   3. 以後の load はゲートによっては拒否されない
  it('an uncertain teardown blocks loads during reconciliation then auto-clears', async () => {
    const server = await app(false, undefined, true, {
      idleSuspendMs: 150,
      suspendRetryBaseMs: 5,
      suspendRetryCap: 2,
      suspendReconcileMs: 400,
    });
    const clientId = await createIdleSession(server);
    let releaseFailures = 0;
    state.appendFault = async (_journal, records, _append) => {
      // Fail the teardown's release attempts (cap 2), then recover: the
      // Store comes back, so the reconciled cold open succeeds.
      // teardown の解放の試み（上限 2 回）を失敗させ、その後は回復させる: ストアが戻ってくるので、
      // 調停後の cold open は成功する。
      if (isActivationRelease(records) && releaseFailures < 2) {
        releaseFailures += 1;
        throw new Error('store gone');
      }
      return false;
    };
    // During the bounded reconciliation wait the gate stays blocked: loads
    // and reads meet the refusal, never a silent 404 that would let an
    // ordinary load re-open the Session before the old seal is fenced.
    // 期限付きの調停待ちの間、ゲートは blocked のままである: load も読み取りも拒否を受け取り、決して
    // 黙った 404 にはならない。404 だと、古い封印が封鎖される前に通常の load がセッションを開き直してしまう。
    await vi.waitFor(
      async () => {
        const load = await loadSession(server);
        expect(load.status).toBe(409);
        expect(load.body.code).toBe('hosted_session_teardown_blocked');
      },
      { timeout: 5000 },
    );
    const status = await statusOf(server, clientId);
    expect(status.status).toBe(409);
    expect(status.body.code).toBe('hosted_session_teardown_blocked');
    expect(statsOf(server).blockedTeardowns).toBe(1);
    // After the bound (writer lease expired + the capped attempt's in-flight
    // seal timed out), any acquire bumps the generation and fences the old
    // seal, so the gate auto-clears and the next load cold-opens without an
    // operator (design open question 8).
    // 期限（writer リースの失効 + 上限に達した試みの進行中の封印のタイムアウト）を過ぎると、どの acquire も
    // 世代番号（generation）を進めて古い封印を封鎖する。そのためゲートは自動解除され、次の load は
    // 運用者なしで cold open できる（設計上の未解決事項 8）。
    await vi.waitFor(
      async () => {
        expect(statsOf(server).reconciledGates).toBe(1);
      },
      { timeout: 5000 },
    );
    // The gate auto-cleared without an operator: a subsequent load is no
    // longer gate-refused. (Whether it then succeeds depends on the Store's
    // acquire semantics; the local JSONL fixture can wedge the writer after
    // an uncertain teardown, so assert the gate is open, not the load result.
    // The clean suspend→cold-open path is covered by the happy-path test.)
    //
    // 日本語
    // ゲートは運用者なしで自動解除された: 以降の load はもうゲートで拒否されない（その後 load が成功するか
    // どうかはストアの acquire の意味論次第である。ローカル JSONL のフィクスチャは不確定な teardown の後に
    // 書き込み者を詰まらせることがあるので、load の結果ではなくゲートが開いたことを検証する。正常な
    // 停止→cold open の経路は正常系のテストで検証済み）。
    const load = await loadSession(server);
    expect(
      load.status === 409 &&
        load.body.code === 'hosted_session_teardown_blocked',
    ).toBe(false);
    expect(statsOf(server).cleanSuspensions).toBe(0);
  });

  // 【補足】ストア障害が続いている場合、ゲートが自動解除された後の load はゲート拒否ではなく、
  // 一時的なストアエラー（503）として失敗することを確認する（障害の原因を正しく呼び出し側へ伝える）。
  it('a reconciled gate still surfaces a persistent Store outage as a load failure', async () => {
    const server = await app(false, undefined, true, {
      idleSuspendMs: 150,
      suspendRetryBaseMs: 5,
      suspendRetryCap: 2,
      suspendReconcileMs: 400,
    });
    await createIdleSession(server);
    state.appendFault = async (_journal, records, _append) => {
      if (isActivationRelease(records)) throw new Error('store gone');
      return false;
    };
    await vi.waitFor(
      async () => {
        expect(statsOf(server).reconciledGates).toBe(1);
      },
      { timeout: 5000 },
    );
    // The gate auto-cleared (no operator), but the Store is still down: the
    // cold open fails with a transient Store error, not the gate refusal.
    // ゲートは（運用者なしで）自動解除されたが、ストアはまだ落ちている: cold open はゲート拒否ではなく
    // 一時的なストアエラーで失敗する。
    const load = await loadSession(server);
    expect(load.status).toBe(503);
    expect(load.body.code).not.toBe('hosted_session_teardown_blocked');
  });

  // The instance caps concurrent cold opens; the excess is refused with
  // the transient code the control plane classifies as a budget-exempt
  // wait, and the slot frees when the in-flight open completes.
  //
  // 日本語
  // インスタンスは同時に行う cold open の数に上限を持つ。超過分は、コントロールプレーンが「予算を消費しない
  // 待機」と分類する一時的なコード（hosted_session_open_busy）で拒否され、進行中の open が完了すると枠が空く。
  // 【補足】手順: 上限 1 にして、1 件目の作成をジャーナル追記で止める → 2 件目は 409 で拒否・空き枠 0 →
  // 1 件目を再開すると枠が 1 に戻り、2 件目の再試行が成功する。
  it('refuses cold opens past the instance cap until a slot frees', async () => {
    const server = await app(false, undefined, true, { coldOpenLimit: 1 });
    // The work poll reports this count as its free slots.
    // 作業ポーリング（work poll）は、この数を自分の空き枠として報告する。
    // 【補足】freeClaimSlots は app() が Server に付けた harnessRegistration から読む（交差型 `Server & {...}` でキャスト）。
    const freeSlots = () =>
      (
        server as Server & {
          harnessRegistration: { freeClaimSlots: () => number };
        }
      ).harnessRegistration.freeClaimSlots();
    expect(freeSlots()).toBe(1);
    let release!: () => void;
    const stall = new Promise<void>((resolve) => {
      release = resolve;
    });
    let stalled = false;
    state.appendFault = async (_journal, _records, _append) => {
      if (!stalled) {
        stalled = true;
        await stall;
      }
      return false;
    };
    const creating = headers(supertest(server).post('/session'))
      .send({
        sessionId: SESSION_ID,
        sessionScope: 'thread',
        managedSessionStore: store(),
      })
      .then((response) => response);
    await vi.waitFor(
      async () => {
        expect(stalled).toBe(true);
      },
      { timeout: 5000 },
    );
    const refused = await headers(supertest(server).post('/session')).send({
      sessionId: '44444444-4444-4444-8444-444444444444',
      sessionScope: 'thread',
      managedSessionStore: store(),
    });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('hosted_session_open_busy');
    expect(statsOf(server).openBusyRefusals).toBe(1);
    expect(freeSlots()).toBe(0);
    release();
    expect((await creating).status).toBe(200);
    expect(freeSlots()).toBe(1);
    const retried = await headers(supertest(server).post('/session')).send({
      sessionId: '44444444-4444-4444-8444-444444444444',
      sessionScope: 'thread',
      managedSessionStore: store(),
    });
    expect(retried.status).toBe(200);
    expect(statsOf(server).coldOpens).toBeGreaterThanOrEqual(2);
    expect(statsOf(server).coldOpenStoreMs).toBeGreaterThanOrEqual(0);
  });

  // 【補足】インスタンスが drain（新規受付を止めて退避する状態）に入ると、空き枠は 0 と報告される
  // （コントロールプレーンが新しいセッションをこのインスタンスに割り当てないようにするため）。
  it('reports no free cold-open slots once the instance drains', async () => {
    const server = await app(false, 'pod-a', true, { coldOpenLimit: 1 });
    const freeSlots = () =>
      (
        server as Server & {
          harnessRegistration: { freeClaimSlots: () => number };
        }
      ).harnessRegistration.freeClaimSlots();
    expect(freeSlots()).toBe(1);
    await headers(
      supertest(server).post('/internal/hosted-harness/v1/instance:drain'),
    )
      .send({ operationId: randomUUID(), expectedBootId: BOOT_ID })
      .expect(202);
    expect(freeSlots()).toBe(0);
  });

  // 【補足】常駐上限（maxSessions=1）について、開いている途中のセッションも常駐中のセッションも空き枠
  // （claim 用）の計算に含まれる一方、上限は claim（作業ポーリングでの引き受け）にだけ効き、直接の作成要求
  // （push）は上限を超えても受理されることを確認する。
  it('counts opening and resident Sessions against the resident limit for claims only', async () => {
    const server = await app(false, undefined, true, { maxSessions: 1 });
    const freeSlots = () =>
      (
        server as Server & {
          harnessRegistration: { freeClaimSlots: () => number };
        }
      ).harnessRegistration.freeClaimSlots();
    expect(freeSlots()).toBe(1);
    let release!: () => void;
    const stall = new Promise<void>((resolve) => {
      release = resolve;
    });
    let stalled = false;
    state.appendFault = async (_journal, _records, _append) => {
      if (!stalled) {
        stalled = true;
        await stall;
      }
      return false;
    };
    const creating = headers(supertest(server).post('/session'))
      .send({
        sessionId: SESSION_ID,
        sessionScope: 'thread',
        managedSessionStore: store(),
      })
      .then((response) => response);
    await vi.waitFor(
      async () => {
        expect(stalled).toBe(true);
      },
      { timeout: 5000 },
    );
    expect(freeSlots()).toBe(0);
    release();
    expect((await creating).status).toBe(200);
    expect(freeSlots()).toBe(0);
    const pushed = await headers(supertest(server).post('/session')).send({
      sessionId: '44444444-4444-4444-8444-444444444444',
      sessionScope: 'thread',
      managedSessionStore: store(),
    });
    expect(pushed.status).toBe(200);
    expect(freeSlots()).toBe(0);
  });

  // 【補足】open の最終段階（HostedContextCompression.resume が呼ばれる時点）でも、そのセッションが
  // 「開いている途中」と「常駐中」で二重に数えられず、空き枠が 1（= 2 - 1）であることを確認する。
  it('counts a Session only once while its open finishes', async () => {
    const server = await app(false, undefined, true, { maxSessions: 2 });
    const freeSlots = () =>
      (
        server as Server & {
          harnessRegistration: { freeClaimSlots: () => number };
        }
      ).harnessRegistration.freeClaimSlots();
    const original = HostedContextCompression.prototype.resume;
    let duringOpen: number | undefined;
    const resume = vi
      .spyOn(HostedContextCompression.prototype, 'resume')
      .mockImplementation(function (this: HostedContextCompression) {
        duringOpen = freeSlots();
        original.call(this);
      });
    try {
      await createIdleSession(server);
      expect(duringOpen).toBe(1);
    } finally {
      resume.mockRestore();
    }
    expect(freeSlots()).toBe(1);
  });

  // 【補足】cold open 上限で拒否された作成要求が、リソースを 1 つも publish せず、opening カウンタ
  // （openingSessions）に借り（debt）を残さないことを確認する。最後に drain の応答のカウンタで 0 を検証する。
  it('a cap-refused create publishes nothing and leaves no opening debt', async () => {
    const server = await app(false, 'pod-a', true, { coldOpenLimit: 1 });
    let release!: () => void;
    const stall = new Promise<void>((resolve) => {
      release = resolve;
    });
    let stalled = false;
    state.appendFault = async (_journal, _records, _append) => {
      if (!stalled) {
        stalled = true;
        await stall;
      }
      return false;
    };
    const placement = {
      instanceId: 'pod-a',
      bootId: BOOT_ID,
      placementEpoch: 1,
    };
    const creating = headers(supertest(server).post('/session'))
      .send({
        sessionId: SESSION_ID,
        sessionScope: 'thread',
        managedSessionStore: { ...store(), writerToken: 'a'.repeat(32) },
        harnessPlacement: placement,
      })
      .then((response) => response);
    await vi.waitFor(
      async () => {
        expect(stalled).toBe(true);
      },
      { timeout: 5000 },
    );
    const publish = vi.spyOn(
      LocalManagedSessionResourceStore.prototype,
      'publish',
    );
    publish.mockClear();
    const refused = await headers(supertest(server).post('/session')).send({
      sessionId: '44444444-4444-4444-8444-444444444444',
      sessionScope: 'thread',
      managedSessionStore: { ...store(), writerToken: 'a'.repeat(32) },
      harnessPlacement: placement,
    });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('hosted_session_open_busy');
    // The refusal precedes the resource publication and the opening
    // registration, so the control plane's transient retry neither leaks
    // unreferenced resources nor inflates openingSessions until attach.
    // 拒否はリソースの publish と opening 登録より前に行われるので、コントロールプレーンの一時的な再試行が
    // 参照されないリソースを漏らすことも、attach まで openingSessions を水増しすることもない。
    expect(publish).not.toHaveBeenCalled();
    release();
    expect((await creating).status).toBe(200);
    // The refused Session never attaches, so any opening debt it left
    // would survive the admitted create's attach and show up here.
    // 拒否されたセッションは attach されないので、もし opening の借りを残していれば、受理された作成の
    // attach 後も残り、ここに現れる。
    const drained = await headers(
      supertest(server).post('/internal/hosted-harness/v1/instance:drain'),
    ).send({ operationId: randomUUID(), expectedBootId: BOOT_ID });
    expect(drained.body.counters.openingSessions).toBe(0);
  });

  // Drain and suspension mark in synchronous sections: a Session whose
  // suspension teardown is converging refuses the drain's ownership
  // release instead of letting both close it at once.
  //
  // 日本語
  // drain と停止は、それぞれ同期的な区間で印を付ける: 停止の teardown が収束中のセッションは、
  // drain による所有権解放（ownership:release）を拒否し（409 hosted_ownership_release_busy）、
  // 両方が同時にセッションを閉じることを防ぐ。
  // 【補足】同期区間で印を付けるのは、Node.js のイベントループでは await を挟まない処理が他の処理に
  // 割り込まれないため（チェックと設定の間に競合が入らない）。
  it('a converging suspension refuses the drain ownership release', async () => {
    const server = await app(false, 'pod-a', true, {
      idleSuspendMs: 150,
      suspendRetryBaseMs: 10,
      suspendRetryCap: 2,
    });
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
    const clientId = created.body.clientId as string;
    let release!: () => void;
    const stall = new Promise<void>((resolve) => {
      release = resolve;
    });
    let stalled = false;
    state.appendFault = async (_journal, records, _append) => {
      const isRelease = (
        records as Array<{
          managedSession?: { kind?: string; payload?: { phase?: string } };
        }>
      ).some(
        (record) =>
          record.managedSession?.kind === 'activation.changed' &&
          record.managedSession?.payload?.phase === 'released',
      );
      if (isRelease && !stalled) {
        stalled = true;
        await stall;
      }
      return false;
    };
    await vi.waitFor(
      async () => {
        // Probe with a read: a mutation probe would itself reset the idle
        // timer and the gate would never close.
        // 読み取りで状態を確かめる: 変更系の確認要求だとそれ自体がアイドルタイマーをリセットし、ゲートが閉じなくなる。
        const probe = await statusOf(server, clientId);
        expect(probe.body.code).toBe('hosted_session_closing');
      },
      { timeout: 5000 },
    );
    const drained = await headers(
      supertest(server).post('/internal/hosted-harness/v1/instance:drain'),
    ).send({ operationId: randomUUID(), expectedBootId: BOOT_ID });
    expect(drained.body.state).toBe('QUIESCING');
    const busy = await headers(
      supertest(server).post(`/session/${SESSION_ID}/ownership:release`),
    )
      .set('X-Qwen-Client-Id', clientId)
      .send({ operationId: randomUUID(), placementEpoch: 1 });
    expect(busy.status).toBe(409);
    expect(busy.body.code).toBe('hosted_ownership_release_busy');
    release();
  });
});
