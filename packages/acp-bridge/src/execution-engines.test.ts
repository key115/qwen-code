/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 「ペア（paired）Bridge」= BridgeOptions.executionEngines で
// legacy / managed の 2 種類の実行エンジン（それぞれ別の ACP 子プロセス＝チャネル）を持つ
// AcpSessionBridge（bridge.ts / session-control-plane.ts）の振る舞いを検証するテスト。
// 主な検証対象:
//   1. select() によるエンジン選択と、選んだエンジンのチャネルへのルーティング（spawn/load/resume）
//   2. 子が返す実行エンジンの受領印（receipt, `_meta[SESSION_EXECUTION_ENGINE_META_KEY]`）の検証と、
//      拒否したセッションの後始末（cleanup）中の ID・容量（admission）の予約保持
//   3. 後始末に失敗したチャネルの隔離（quarantine）: 新規作業を拒否し、既存作業の決着を待って排出（drain）し、
//      期限（quarantineDrainTimeoutMs）で終了させる一連の流れ（describe 'paired quarantine recovery'）
//   4. エンジンごとの操作（ユーザー言語の配信など、describe 'paired per-engine operations'）
//   5. ワークスペース変更の両エンジンへの伝播と確認応答（describe 'workspace change propagation'）
// 偽の ACP 子プロセスは internal/testUtils.ts の makeChannel()/makeBridge() で作る。
// Java の JUnit + Mockito に相当するのが vitest（describe/it/expect と vi.fn/vi.spyOn）。

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PROTOCOL_VERSION,
  RequestError,
  type NewSessionResponse,
  type PromptResponse,
} from '@agentclientprotocol/sdk';
import type {
  BridgeExecutionEngine,
  BridgeOptions,
  BridgeTelemetry,
} from './bridgeOptions.js';
import { SESSION_EXECUTION_ENGINE_META_KEY } from './bridgeOptions.js';
import {
  ACTIVE_WORK_CLOSE_TIMEOUT_MS,
  ACTIVE_WORK_CLOSE_IF_UNHELD_PARAM,
  ACTIVE_WORK_HEARTBEAT_INTERVAL_MS,
  ACTIVE_WORK_HEARTBEAT_META_KEY,
  ACTIVE_WORK_HEARTBEAT_VERSION,
  ACTIVE_WORK_HOLD_CATEGORIES,
  ACTIVE_WORK_NOTIFICATION_METHOD,
  MID_TURN_QUEUE_DRAIN_METHOD,
  PROMPT_CANCEL_REASON_META_KEY,
  REQUESTED_SESSION_ID_META_KEY,
  type AcpSessionBridge,
  type BridgeRuntimeStopRequest,
} from './bridgeTypes.js';
import {
  makeBridge,
  makeChannel,
  WS_A,
  type FakeAgentOpts,
} from './internal/testUtils.js';
import {
  ManagedSessionBranchUnsupportedError,
  RequestedSessionIdRejectedError,
  RestoreInProgressError,
  SessionLimitExceededError,
  SessionNotFoundError,
  WorkspaceChangePartiallyAppliedError,
  WorkspaceDrainingError,
} from './bridgeErrors.js';
import {
  BridgeTimeoutError,
  SERVE_CONTROL_EXT_METHODS,
  SERVE_STATUS_EXT_METHODS,
} from './status.js';
import { SessionAttachmentStore } from './sessionAttachments.js';

// 【補足】外から resolve/reject できる Promise（Deferred パターン。Java の CompletableFuture に近い）。
// 偽エージェントの応答をテスト側の好きなタイミングで返し、「処理が途中で止まっている状態」を作るのに使う。
// `let resolve!:` の `!` は確定代入アサーション（コンストラクタのコールバック内で必ず代入されると TS に伝える）。
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

// 【補足】子が session/new・load・resume の応答に付ける「実行エンジンの受領印（receipt）」を作る。
// ブリッジは選んだエンジンとこの値が一致しない応答を拒否する（下の各テストで検証）。
const receipt = (engine: BridgeExecutionEngine) => ({
  _meta: { [SESSION_EXECUTION_ENGINE_META_KEY]: engine },
});

// 【補足】指定エンジン用の偽チャネル（偽 ACP 子プロセス）を作る。既定の振る舞い:
// - session/new: 要求に REQUESTED_SESSION_ID_META_KEY があればその ID、無ければ `<engine>-<呼び出し回数>`
//   （例: 'managed-1'）を返し、正しい受領印を付ける
// - load/resume: 正しい受領印だけを返す
// - 拡張メソッド: sessionClose には { closed: true }、それ以外は {} を返す
// opts で個々の振る舞いを上書きできる（スプレッド `...opts` が後に来るので上書きが優先）。
function engineChannel(
  engine: BridgeExecutionEngine,
  opts: FakeAgentOpts = {},
) {
  return makeChannel({
    newSessionImpl: (request, agent) => ({
      sessionId:
        typeof request._meta?.[REQUESTED_SESSION_ID_META_KEY] === 'string'
          ? request._meta[REQUESTED_SESSION_ID_META_KEY]
          : `${engine}-${agent.newSessionCalls.length}`,
      ...receipt(engine),
    }),
    loadSessionImpl: () => receipt(engine),
    resumeSessionImpl: () => receipt(engine),
    extMethodImpl: (method) =>
      method === SERVE_CONTROL_EXT_METHODS.sessionClose ? { closed: true } : {},
    ...opts,
  });
}

/** The error a call throws synchronously, if any. （呼び出しが同期的に投げたエラー。投げなければ undefined。） */
function refusal(call: () => unknown): unknown {
  try {
    call();
  } catch (error) {
    return error;
  }
  return undefined;
}

/** The synchronous admission refusal of a new prompt, if any. （新しいプロンプトの受け付けが同期的に拒否された場合、そのエラー。） */
// 【補足】sendPrompt は「受け付け可否」を同期的に判定して throw し、受け付けた後の失敗は
// Promise の reject で返す。ここでは前者だけを取り出したいので、後者は .catch で握りつぶしている。
function promptRefusal(
  bridge: AcpSessionBridge,
  sessionId: string,
  text: string,
): unknown {
  try {
    void bridge
      .sendPrompt(sessionId, {
        sessionId,
        prompt: [{ type: 'text', text }],
      })
      .catch(() => undefined);
  } catch (error) {
    return error;
  }
  return undefined;
}

// 【補足】各テストで作った Bridge を記録し、afterEach で必ず shutdown する（子プロセスやタイマーの後片付け）。
const bridges: AcpSessionBridge[] = [];
// 【補足】legacy / managed の 2 チャネルを持つペア Bridge を作る基本ヘルパー。
// - 各エンジンのファクトリは常に同じ偽チャネルを返す（何回呼ばれたかは legacyFactory/managedFactory で確認）
// - select は vi.fn なので呼び出し回数・引数の検証や mockImplementation での差し替えができる
// - choose(engine) で次に select が返すエンジンを切り替える（既定は 'managed'）
function paired(
  options: Partial<BridgeOptions> = {},
  legacy = engineChannel('legacy'),
  managed = engineChannel('managed'),
) {
  let selected: BridgeExecutionEngine = 'managed';
  const legacyFactory = vi.fn(async () => legacy.channel);
  const managedFactory = vi.fn(async () => managed.channel);
  const select = vi.fn<
    NonNullable<BridgeOptions['executionEngines']>['select']
  >(() => selected);
  const bridge = makeBridge({
    sessionScope: 'thread',
    channelIdleTimeoutMs: 60_000,
    executionEngines: {
      legacy: legacyFactory,
      managed: managedFactory,
      select,
    },
    ...options,
  });
  bridges.push(bridge);
  return {
    bridge,
    legacy,
    managed,
    select,
    legacyFactory,
    managedFactory,
    choose: (engine: BridgeExecutionEngine) => {
      selected = engine;
    },
  };
}

// Every start gets a new child whose registry release follows its exit.
// 起動のたびに新しい子プロセスを作り、そのプロセスレジストリからの解放（registry release）は子の終了に続いて起きる。
// 【補足】paired() と違い、チャネルが終了した後にエンジンを再度使うと新しい子が起動される構成。
// 隔離されたチャネルが退役（retire）した後に同じエンジンで新しいチャネルが立ち上がるかを検証するのに使う。
// channels[engine] に起動順に偽チャネルが積まれる。
function restartable(
  options: Partial<BridgeOptions> = {},
  agents: Partial<Record<BridgeExecutionEngine, FakeAgentOpts>> = {},
) {
  let selected: BridgeExecutionEngine = 'managed';
  const channels: Record<
    BridgeExecutionEngine,
    Array<ReturnType<typeof engineChannel>>
  > = { legacy: [], managed: [] };
  const start = (engine: BridgeExecutionEngine) => async () => {
    const handle = engineChannel(engine, agents[engine]);
    handle.channel.registryReleased = handle.channel.exited.then(
      () => undefined,
    );
    channels[engine].push(handle);
    return handle.channel;
  };
  const bridge = makeBridge({
    sessionScope: 'thread',
    channelIdleTimeoutMs: 60_000,
    executionEngines: {
      legacy: start('legacy'),
      managed: start('managed'),
      select: () => selected,
    },
    ...options,
  });
  bridges.push(bridge);
  return {
    bridge,
    channels,
    choose: (engine: BridgeExecutionEngine) => {
      selected = engine;
    },
  };
}

// 【補足】ランタイム停止要求（runtime stop）に必要な確認情報を、現在のスナップショットから組み立てる。
// 停止は「確認した時点のチャネル/エポック/トークン/セッション一覧」と一致する場合だけ実行される
// 楽観的な確認方式で、作業中セッションの中断にも明示的な同意（confirmInterruptions）を要求する。
function stopConfirmation(bridge: AcpSessionBridge): BridgeRuntimeStopRequest {
  const snapshot = bridge.getRuntimeStopSnapshot!();
  return {
    confirmInterruptions: true,
    expectedChannelId: snapshot.channelId!,
    expectedRuntimeEpoch: snapshot.runtimeEpoch,
    expectedStopToken: snapshot.stopToken,
    expectedSessionIds: snapshot.sessions.map((s) => s.sessionId),
  };
}

// 【補足】各テスト後: 作った Bridge をすべて停止し、モックと偽タイマー（vi.useFakeTimers）を元に戻す。
afterEach(async () => {
  await Promise.all(bridges.splice(0).map((bridge) => bridge.shutdown()));
  vi.restoreAllMocks();
  vi.useRealTimers();
});

// 【補足】エンジン選択・受領印検証・ID/容量予約など、ペア Bridge の基本動作をまとめた describe。
describe('ACP Bridge execution engines', () => {
  // 【補足】select をメソッドとして呼ぶとき this（レシーバー）が保たれるかを検証する。
  // JS では `const f = obj.select; f()` のように取り出すと this が失われるため、ブリッジが
  // `executionEngines.select(...)` の形で呼んでいることを、クラス（prototype メソッド・private フィールド #engine）と
  // 状態を持つ普通のオブジェクトの両方で確かめる。
  it.each(['prototype', 'stateful object'] as const)(
    'preserves the receiver of a %s selector',
    async (kind) => {
      const legacy = engineChannel('legacy');
      const managed = engineChannel('managed');
      class Router {
        legacy = vi.fn(async () => legacy.channel);
        managed = vi.fn(async () => managed.channel);
        calls = 0;
        #engine = 'managed' as const;
        select() {
          this.calls++;
          return this.#engine;
        }
      }
      const router =
        kind === 'prototype'
          ? new Router()
          : {
              legacy: vi.fn(async () => legacy.channel),
              managed: vi.fn(async () => managed.channel),
              calls: 0,
              select() {
                this.calls++;
                return 'managed' as const;
              },
            };
      const p = paired({ executionEngines: router });
      await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await p.bridge.loadSession({
        workspaceCwd: WS_A,
        sessionId: 'persisted',
      });
      expect(router.calls).toBe(2);
      expect(managed.agent.newSessionCalls).toHaveLength(1);
      expect(managed.agent.loadSessionCalls).toHaveLength(1);
      expect(router.legacy).not.toHaveBeenCalled();
    },
  );

  // 【補足】空文字・末尾空白・制御文字・長すぎる（513 文字）要求セッション ID を、子へ送る前に
  // JSON-RPC の Invalid params（-32602）として拒否すること、既存セッションや後続の採番に影響しないことを検証する。
  it.each(['', 'trailing ', 'control\u0001id', 'x'.repeat(513)])(
    'rejects an unaddressable requested ID before dispatch: %j',
    async (sessionId) => {
      const p = paired();
      const live = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const error = await p.bridge
        .spawnOrAttach({ workspaceCwd: WS_A, sessionId })
        .catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(RequestedSessionIdRejectedError);
      expect(error).toBeInstanceOf(RequestError);
      expect(error).toMatchObject({
        code: -32602,
        errorKind: 'invalid_session_id',
        sessionId: undefined,
        message: 'Invalid params: Requested session ID is invalid',
      });
      expect((error as RequestError).data).toEqual({
        errorKind: 'invalid_session_id',
      });
      expect(p.managed.agent.newSessionCalls).toHaveLength(1);
      expect(p.managed.agent.extMethodCalls).toHaveLength(0);
      await expect(
        p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
      ).resolves.toMatchObject({ sessionId: 'managed-2' });
      expect(p.bridge.getSessionSummary(live.sessionId)).toBeDefined();
    },
  );

  // 【補足】すでに legacy で稼働中の ID を指定して spawn すると、select（2 回目）や managed の起動より前に
  // session_id_conflict で拒否されることを検証する（別エンジンに同じ ID のセッションが二重に作られるのを防ぐ）。
  it('rejects an already live requested ID before selecting another engine', async () => {
    const p = paired();
    p.choose('legacy');
    const source = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    p.choose('managed');
    const conflict = p.bridge.spawnOrAttach({
      workspaceCwd: WS_A,
      sessionId: source.sessionId,
    });
    await expect(conflict).rejects.toBeInstanceOf(
      RequestedSessionIdRejectedError,
    );
    await expect(conflict).rejects.toMatchObject({
      code: -32602,
      errorKind: 'session_id_conflict',
      sessionId: source.sessionId,
      data: { errorKind: 'session_id_conflict', sessionId: source.sessionId },
    });
    expect(p.select).toHaveBeenCalledTimes(1);
    expect(p.managedFactory).not.toHaveBeenCalled();
    expect(p.legacy.agent.extMethodCalls).toHaveLength(0);
    expect(p.bridge.sessionCount).toBe(1);
  });

  // 【補足】legacy のセッションを分岐（branch）している最中に、分岐先 ID を managed で load してしまった場合、
  // 分岐は「実行エンジンが元セッションと異なる」として失敗し、分岐側から余計なアタッチが残らないことを検証する。
  // hot: load 完了後に分岐が続きを処理する / coalesced: 分岐と load が同時進行して合流する、の 2 つのタイミング。
  it.each(['hot', 'coalesced'] as const)(
    'rejects a branch restored by another engine through %s attach',
    async (mode) => {
      const root = await mkdtemp(path.join(os.tmpdir(), 'qwen-branch-engine-'));
      const copying = deferred<void>();
      const copied = deferred<Record<string, unknown>>();
      const loaded = deferred<ReturnType<typeof receipt>>();
      const legacy = engineChannel('legacy', {
        extMethodImpl: (method) => {
          if (method === SERVE_CONTROL_EXT_METHODS.sessionBranch)
            return { newSessionId: 'legacy-branch' };
          if (method === 'qwen/session/sources/copy') {
            copying.resolve();
            return copied.promise;
          }
          return { closed: true };
        },
      });
      const managed = engineChannel('managed', {
        loadSessionImpl: () => loaded.promise,
      });
      const p = paired({ sessionAttachmentsRoot: root }, legacy, managed);
      try {
        p.choose('legacy');
        const source = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
        p.choose('managed');
        const branch = Promise.allSettled([
          p.bridge.branchSession(source.sessionId, {}),
        ]);
        await copying.promise;
        const load = p.bridge.loadSession({
          workspaceCwd: WS_A,
          sessionId: 'legacy-branch',
        });
        await vi.waitFor(() =>
          expect(managed.agent.loadSessionCalls).toHaveLength(1),
        );
        if (mode === 'hot') {
          loaded.resolve(receipt('managed'));
          await load;
        }
        copied.resolve({ warnings: [] });
        if (mode === 'coalesced') {
          await new Promise<void>((resolve) => setImmediate(resolve));
          loaded.resolve(receipt('managed'));
        }
        await load;
        expect(await branch).toMatchObject([
          {
            status: 'rejected',
            reason: {
              message:
                'Branched session execution engine differs from its source',
            },
          },
        ]);
        expect(
          p.bridge
            .getDaemonStatusSnapshot()
            .sessions.find((entry) => entry.sessionId === 'legacy-branch')
            ?.attachCount,
        ).toBe(0);
        expect(managed.agent.extMethodCalls).toHaveLength(0);
        expect(legacy.agent.loadSessionCalls).toHaveLength(0);
      } finally {
        copied.resolve({});
        loaded.resolve(receipt('managed'));
        await p.bridge.shutdown();
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  // 【補足】select が遅い（非同期で待たされる）間に legacy チャネルが空になっても、アイドルタイマーで
  // 殺されないこと（これから使う可能性があるため保護される）、spawn 完了後に再び空になれば回収されることを検証する。
  // vi.useFakeTimers() で時間を擬似的に進める（vi.advanceTimersByTimeAsync）。
  it.each([0, 100])(
    'protects a spawn during slow selection with idle %i',
    async (channelIdleTimeoutMs) => {
      vi.useFakeTimers();
      const p = paired({ channelIdleTimeoutMs });
      p.choose('legacy');
      const first = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const selection = deferred<BridgeExecutionEngine>();
      p.select.mockImplementation(() => selection.promise);
      const spawn = p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await p.bridge.closeSession(first.sessionId);
      await vi.advanceTimersByTimeAsync(150);
      expect(p.legacy.killed).toBe(false);
      selection.resolve('legacy');
      await expect(spawn).resolves.toMatchObject({ sessionId: 'legacy-2' });
      expect(p.legacyFactory).toHaveBeenCalledTimes(1);
      await p.bridge.closeSession('legacy-2');
      await vi.advanceTimersByTimeAsync(100);
      expect(p.legacy.killed).toBe(true);
    },
  );

  // 【補足】選択待ちの間に期限を迎えた（消費された）アイドルタイマーが、選択の終了（成功・失敗・タイムアウト）後に
  // 再設定され、空の legacy チャネルが最終的に回収されることを検証する。失敗時は遅れて選択が解決しても
  // managed が起動されないことも確認する。
  it.each(['success', 'rejection', 'timeout'] as const)(
    'rearms consumed idle timers after spawn selection ends in %s',
    async (outcome) => {
      vi.useFakeTimers();
      const p = paired({ channelIdleTimeoutMs: 100, initializeTimeoutMs: 200 });
      p.choose('legacy');
      const session = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await p.bridge.closeSession(session.sessionId);
      const selection = deferred<BridgeExecutionEngine>();
      p.select.mockImplementation(() => selection.promise);
      const spawn = Promise.allSettled([
        p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
      ]);
      await vi.advanceTimersByTimeAsync(150);
      expect(p.legacy.killed).toBe(false);
      if (outcome === 'success') selection.resolve('managed');
      else if (outcome === 'rejection')
        selection.reject(new Error('selection failed'));
      else await vi.advanceTimersByTimeAsync(50);
      expect(await spawn).toMatchObject([
        { status: outcome === 'success' ? 'fulfilled' : 'rejected' },
      ]);
      await vi.advanceTimersByTimeAsync(100);
      expect(p.legacy.killed).toBe(true);
      if (outcome !== 'success') {
        selection.resolve('managed');
        await vi.advanceTimersByTimeAsync(0);
        expect(p.managedFactory).not.toHaveBeenCalled();
      }
    },
  );

  // 【補足】load/resume の失敗後のアイドル回収を検証する describe。
  // 失敗したコールドチャネル（復元のために起動した legacy）が、別の選択待ちの間は保護され、
  // その選択が managed に決まって保護が外れた後にアイドルタイマーで回収されることを確認する。
  describe.each(['load', 'resume'] as const)(
    '%s failure idle settlement',
    (operation) => {
      it.each(['missing', 'failure'] as const)(
        'reclaims a failed cold channel after another selector releases it: %s',
        async (outcome) => {
          vi.useFakeTimers();
          const selection = deferred<BridgeExecutionEngine>();
          const failed = deferred<ReturnType<typeof receipt>>();
          const legacy = engineChannel('legacy', {
            loadSessionImpl: () => failed.promise,
            resumeSessionImpl: () => failed.promise,
          });
          const p = paired({ channelIdleTimeoutMs: 100 }, legacy);
          p.choose('legacy');
          const request = { workspaceCwd: WS_A, sessionId: 'failed' };
          const restore = Promise.allSettled([
            operation === 'load'
              ? p.bridge.loadSession(request)
              : p.bridge.resumeSession(request),
          ]);
          await vi.advanceTimersByTimeAsync(0);
          p.select.mockImplementation(() => selection.promise);
          const other = p.bridge.loadSession({
            workspaceCwd: WS_A,
            sessionId: 'managed',
          });
          failed.reject(
            outcome === 'missing'
              ? RequestError.resourceNotFound('session:failed')
              : new Error('restore failed'),
          );
          expect(await restore).toMatchObject([{ status: 'rejected' }]);
          await vi.advanceTimersByTimeAsync(150);
          expect(legacy.killed).toBe(false);
          selection.resolve('managed');
          await other;
          await vi.advanceTimersByTimeAsync(100);
          expect(legacy.killed).toBe(true);
          expect(p.managed.killed).toBe(false);
        },
      );
    },
  );

  // 【補足】preheat()（事前起動）で用意したセッション無しの legacy チャネルが、managed 側の復元や
  // 受領印不正で拒否された作成の最中・後にも殺されず、後で legacy を選んだときに再利用される
  // （ファクトリが 1 回しか呼ばれない）ことを検証する。
  it.each(['restore', 'rejected create'] as const)(
    'preserves bare Legacy preheat during a Managed %s',
    async (operation) => {
      const response = deferred<ReturnType<typeof receipt>>();
      const managed = engineChannel('managed', {
        loadSessionImpl: () => response.promise,
        ...(operation === 'rejected create'
          ? { newSessionImpl: () => ({ sessionId: 'rejected' }) }
          : {}),
      });
      const p = paired(
        { channelIdleTimeoutMs: 0 },
        engineChannel('legacy'),
        managed,
      );
      await p.bridge.preheat();
      if (operation === 'restore') {
        const restore = p.bridge.loadSession({
          workspaceCwd: WS_A,
          sessionId: 'restored',
        });
        await vi.waitFor(() =>
          expect(managed.agent.loadSessionCalls).toHaveLength(1),
        );
        expect(p.legacy.killed).toBe(false);
        response.resolve(receipt('managed'));
        await restore;
      } else {
        await expect(
          p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
        ).rejects.toThrow('receipt');
        await vi.waitFor(() => expect(managed.killed).toBe(true));
      }
      expect(p.legacy.killed).toBe(false);
      p.choose('legacy');
      await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
      expect(p.legacyFactory).toHaveBeenCalledTimes(1);
    },
  );

  describe.each([
    {
      label: 'late success without an ID',
      result: receipt('managed'),
      late: true,
    },
    { label: 'late null success', result: null, late: true },
    { label: 'null success', result: null, late: false },
  ])('$label', ({ result, late }) => {
    // 【補足】session/new が ID 無し・null を返した（遅れて or 即座に）ため後始末できない作成について、
    // 1. その作成の受け付け枠（admission）が保持され続けること
    // 2. チャネルが new_session_cleanup_failed として隔離され、新規作成・新規プロンプトが拒否されること
    // 3. 実行中のターンは続行でき、それが決着するとチャネルが終了し、枠が解放されること
    // を、上限 2（すぐ上限超過になる）と 3（3 回目の作成が予約→解放できる）で検証する。
    it.each([2, 3])(
      'retains admission with capacity %i',
      async (maxSessions) => {
        vi.useFakeTimers();
        const response = deferred<NewSessionResponse>();
        const running = deferred<PromptResponse>();
        const released = vi.fn();
        const managed = engineChannel('managed', {
          newSessionImpl: (_request, agent) =>
            agent.newSessionCalls.length === 2
              ? response.promise
              : {
                  sessionId: `managed-${agent.newSessionCalls.length}`,
                  ...receipt('managed'),
                },
          promptImpl: () => running.promise,
        });
        const p = paired(
          {
            maxSessions,
            initializeTimeoutMs: 30,
            freshSessionAdmission: () => ({ release: released }),
          },
          engineChannel('legacy'),
          managed,
        );
        await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
        expect(released).toHaveBeenCalledTimes(1);
        // A running turn keeps the live session, and so the quarantined
        // channel, in place until it settles.
        //
        // 日本語
        // 実行中のターンは、それが決着するまで稼働中のセッションを、ひいては隔離されたチャネルをその場に留める。
        const turn = p.bridge.sendPrompt('managed-1', {
          sessionId: 'managed-1',
          prompt: [{ type: 'text', text: 'still live' }],
        });
        await vi.advanceTimersByTimeAsync(0);
        expect(managed.agent.promptCalls).toHaveLength(1);
        const spawn = Promise.allSettled([
          p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
        ]);
        if (late) {
          await vi.advanceTimersByTimeAsync(30);
          expect(await spawn).toMatchObject([
            { status: 'rejected', reason: { name: 'BridgeTimeoutError' } },
          ]);
        }
        response.resolve(result as unknown as NewSessionResponse);
        await vi.advanceTimersByTimeAsync(0);
        await expect(
          p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
        ).rejects.toMatchObject(
          maxSessions === 2
            ? { name: 'SessionLimitExceededError' }
            : { reason: 'new_session_cleanup_failed' },
        );
        if (!late) {
          expect(await spawn).toMatchObject([
            {
              status: 'rejected',
              reason: {
                message:
                  'ACP returned an invalid or already reserved session ID',
              },
            },
          ]);
        }
        expect(managed.agent.newSessionCalls).toHaveLength(2);
        expect(managed.killed).toBe(false);
        expect(managed.agent.extMethodCalls).toHaveLength(0);
        expect(promptRefusal(p.bridge, 'managed-1', 'refused')).toMatchObject({
          reason: 'new_session_cleanup_failed',
        });
        expect(managed.agent.promptCalls).toHaveLength(1);
        // A rejected third attempt can reserve and release at capacity 3.
        // 上限 3 なら、拒否された 3 回目の試行も枠を予約し、そして解放できる。
        expect(released).toHaveBeenCalledTimes(maxSessions === 2 ? 1 : 2);
        running.resolve({ stopReason: 'end_turn' });
        await expect(turn).resolves.toMatchObject({ stopReason: 'end_turn' });
        await flushWithoutTime();
        expect(managed.killed).toBe(true);
        expect(released).toHaveBeenCalledTimes(maxSessions === 2 ? 2 : 3);
      },
    );
  });

  // 【補足】executionEngines を使わない従来の単一ファクトリ（channelFactory）構成では、session/new が null を
  // 返したとき、他に稼働セッションが無ければチャネルを殺し、あれば殺さずに次の作成を続けられる、という
  // 従来の振る舞いが変わっていないこと（ペア構成の隔離ルールが漏れていないこと）を検証する。
  it.each([false, true])(
    'preserves single-factory null-response cleanup with a live sibling: %s',
    async (sibling) => {
      const legacy = engineChannel('legacy', {
        newSessionImpl: (_request, agent) =>
          agent.newSessionCalls.length === (sibling ? 2 : 1)
            ? (null as unknown as NewSessionResponse)
            : { sessionId: `legacy-${agent.newSessionCalls.length}` },
      });
      const bridge = makeBridge({
        channelFactory: async () => legacy.channel,
        sessionScope: 'thread',
      });
      bridges.push(bridge);
      if (sibling) await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await expect(
        bridge.spawnOrAttach({ workspaceCwd: WS_A }),
      ).rejects.toThrow();
      expect(legacy.killed).toBe(!sibling);
      if (sibling) {
        await expect(
          bridge.spawnOrAttach({ workspaceCwd: WS_A }),
        ).resolves.toMatchObject({ sessionId: 'legacy-3' });
      }
    },
  );

  // 【補足】channelFactory と executionEngines の同時指定は曖昧なので、構築時点で例外になり、どのファクトリも呼ばれないこと。
  it('rejects ambiguous construction before starting a channel', () => {
    const factory = vi.fn();
    expect(() =>
      makeBridge({
        channelFactory: factory,
        executionEngines: {
          legacy: factory,
          managed: factory,
          select: () => 'legacy',
        },
      }),
    ).toThrow('mutually exclusive');
    expect(factory).not.toHaveBeenCalled();
  });

  // 【補足】startupConfig（モデル・推論強度の初期設定）が、新規作成したセッションのエンジン側にだけ
  // setSessionConfigOption として送られ、もう一方のエンジンや既存セッションには送られないことを検証する。
  it.each(['legacy', 'managed'] as const)(
    'applies startup configuration only to a fresh session on %s',
    async (engine) => {
      const p = paired({ sessionScope: 'single' });
      p.choose(engine === 'legacy' ? 'managed' : 'legacy');
      const existing = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const startupConfig = {
        modelServiceId: 'configured-model',
        reasoningEffort: 'high' as const,
      };
      const setters = {
        legacy: vi.spyOn(p.legacy.agent, 'setSessionConfigOption'),
        managed: vi.spyOn(p.managed.agent, 'setSessionConfigOption'),
      };
      setters[engine].mockResolvedValue({
        configOptions: [
          {
            id: 'model',
            name: 'Model',
            type: 'select',
            currentValue: startupConfig.modelServiceId,
            options: [{ value: 'configured-model', name: 'Configured' }],
          },
          {
            id: 'reasoning_effort',
            name: 'Reasoning',
            type: 'select',
            currentValue: 'high',
            options: [{ value: 'high', name: 'High' }],
          },
        ],
      });
      p.choose(engine);
      const session = await p.bridge.spawnOrAttach({
        workspaceCwd: WS_A,
        startupConfig,
      });
      expect(session).toMatchObject({
        sessionId: `${engine}-1`,
        attached: false,
        startupConfigApplied: {
          ...startupConfig,
          effectiveReasoning: { state: 'enabled', effort: 'high' },
        },
      });
      expect(setters[engine].mock.calls.map(([request]) => request)).toEqual([
        {
          sessionId: session.sessionId,
          configId: 'model',
          value: startupConfig.modelServiceId,
        },
        {
          sessionId: session.sessionId,
          configId: 'reasoning_effort',
          value: 'high',
        },
      ]);
      expect(
        setters[engine === 'legacy' ? 'managed' : 'legacy'],
      ).not.toHaveBeenCalled();
      expect(p.bridge.getSessionSummary(existing.sessionId)).toBeDefined();
    },
  );

  // 【補足】同時の spawn はエンジンごとに 1 つのチャネル起動に合流（coalesce）し、各セッションのプロンプトは
  // そのセッションが作られたエンジンのチャネルへ送られること、shutdown で両方の子が終了することを検証する。
  it('coalesces each engine independently and routes prompts through the bound channel', async () => {
    const p = paired();
    const managed = await Promise.all([
      p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
      p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
    ]);
    p.choose('legacy');
    const legacy = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    for (const session of [...managed, legacy]) {
      await p.bridge.sendPrompt(session.sessionId, {
        sessionId: session.sessionId,
        prompt: [{ type: 'text', text: 'hello' }],
      });
    }
    expect(p.managedFactory).toHaveBeenCalledTimes(1);
    expect(p.legacyFactory).toHaveBeenCalledTimes(1);
    expect(p.managed.agent.promptCalls.map((call) => call.sessionId)).toEqual(
      managed.map((s) => s.sessionId),
    );
    expect(p.legacy.agent.promptCalls.map((call) => call.sessionId)).toEqual([
      legacy.sessionId,
    ]);
    expect(p.bridge.sessionCount).toBe(3);
    await p.bridge.shutdown();
    expect(p.legacy.killed).toBe(true);
    expect(p.managed.killed).toBe(true);
  });

  // 【補足】稼働中セッションへのアタッチ（hot attach）や同 ID の load は select を呼ばず、既存の所有エンジンに
  // 留まること（選択結果が後から変わってもセッションが別エンジンへ移らないこと）を検証する。
  it('keeps hot attach on its existing owner after the selector changes', async () => {
    const p = paired({ sessionScope: 'single' });
    const first = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    p.choose('legacy');
    const attached = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const restored = await p.bridge.loadSession({
      workspaceCwd: WS_A,
      sessionId: first.sessionId,
    });
    expect(attached.sessionId).toBe(first.sessionId);
    expect(restored.attached).toBe(true);
    expect(p.select).toHaveBeenCalledTimes(1);
    expect(p.legacyFactory).not.toHaveBeenCalled();
  });

  // 【補足】稼働していないセッションの load/resume（コールド復元）では、select に operation と要求が渡され、
  // サーバーが選んだ（永続化された所有情報に基づく）エンジンで復元されることを検証する。
  it.each(['load', 'resume'] as const)(
    'uses the server-selected durable owner for cold %s',
    async (operation) => {
      const p = paired();
      const request = { workspaceCwd: WS_A, sessionId: 'persisted-managed' };
      const session =
        operation === 'load'
          ? await p.bridge.loadSession(request)
          : await p.bridge.resumeSession(request);
      expect(p.select).toHaveBeenCalledWith({
        operation,
        request,
        daemonOwnedStandalone: false,
      });
      expect(session.sessionId).toBe(request.sessionId);
      expect(
        p.managed.agent[
          operation === 'load' ? 'loadSessionCalls' : 'resumeSessionCalls'
        ],
      ).toHaveLength(1);
      expect(p.legacyFactory).not.toHaveBeenCalled();
    },
  );

  // 【補足】select が 'legacy' / 'managed' 以外（undefined や大文字違いの 'Managed'）を返したら、
  // どちらのエンジンも起動せずにエラーにすること（実行時の値検証。TS の型だけでは防げないため）。
  it.each([undefined, 'Managed'])(
    'rejects invalid selector result %j without starting either engine',
    async (selected) => {
      const p = paired();
      p.select.mockReturnValue(selected as BridgeExecutionEngine);
      await expect(
        p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
      ).rejects.toThrow('Invalid execution engine selection');
      expect(p.legacyFactory).not.toHaveBeenCalled();
      expect(p.managedFactory).not.toHaveBeenCalled();
    },
  );

  // 【補足】復元中（load/resume の応答待ち）に届く履歴の再生（replay）通知のうち、所有エンジン（managed）からの
  // ものだけがセッションのイベントとして記録され、同じ ID を名乗る別エンジン（legacy）からの通知は無視されることを検証する。
  it.each(['load', 'resume'] as const)(
    'isolates pending %s replay from the other engine',
    async (operation) => {
      const restored = deferred<ReturnType<typeof receipt>>();
      const managed = engineChannel('managed', {
        loadSessionImpl: () => restored.promise,
        resumeSessionImpl: () => restored.promise,
      });
      const p = paired({}, engineChannel('legacy'), managed);
      p.choose('legacy');
      await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
      p.choose('managed');
      const sessionId = 'persisted-managed';
      const loading =
        operation === 'load'
          ? p.bridge.loadSession({ workspaceCwd: WS_A, sessionId })
          : p.bridge.resumeSession({ workspaceCwd: WS_A, sessionId });
      await vi.waitFor(() =>
        expect(
          managed.agent[
            operation === 'load' ? 'loadSessionCalls' : 'resumeSessionCalls'
          ],
        ).toHaveLength(1),
      );
      try {
        for (const [channel, text] of [
          [p.legacy, 'foreign replay'],
          [managed, 'owner replay'],
        ] as const) {
          await channel.agentConnection.sessionUpdate({
            sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text },
            },
          });
        }
      } finally {
        restored.resolve(receipt('managed'));
      }
      await loading;
      const iterator = p.bridge
        .subscribeEvents(sessionId, { lastEventId: 0 })
        [Symbol.asyncIterator]();
      try {
        expect((await iterator.next()).value).toMatchObject({
          type: 'session_update',
          data: { update: { content: { text: 'owner replay' } } },
        });
        expect(p.bridge.getSessionLastEventId(sessionId)).toBe(1);
      } finally {
        await iterator.return?.();
      }
    },
  );

  // 【補足】セッションに紐づく生成（generateSessionContent / BTW = 本題と別のサイド質問のストリーム）で、
  // 所有チャネルにだけ sessionGenerationStart が送られ、生成イベント通知も所有チャネルからのものだけが
  // ストリームに流れる（別チャネルからの同じ requestId の通知は無視される）ことを検証する。
  it.each(['generateSessionContent', 'generateSessionBtwStream'] as const)(
    '%s ignores generation events from a foreign connection',
    async (method) => {
      const completion = deferred<Record<string, unknown>>();
      const managed = engineChannel('managed', {
        extMethodImpl: () => completion.promise,
      });
      const p = paired({}, engineChannel('legacy'), managed);
      const session = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
      p.choose('legacy');
      await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const stream = p.bridge[method]!(
        session.sessionId,
        'generate',
        new AbortController().signal,
      );
      await vi.waitFor(() =>
        expect(managed.agent.extMethodCalls).toHaveLength(1),
      );
      const requestId = managed.agent.extMethodCalls[0].params['requestId'];
      expect(managed.agent.extMethodCalls[0]).toEqual({
        method: SERVE_CONTROL_EXT_METHODS.sessionGenerationStart,
        params: {
          sessionId: session.sessionId,
          requestId,
          prompt: 'generate',
          ...(method === 'generateSessionBtwStream' ? { purpose: 'btw' } : {}),
        },
      });
      try {
        for (const [channel, model] of [
          [p.legacy, 'foreign model'],
          [managed, 'owner model'],
        ] as const) {
          await channel.agentConnection.extNotification(
            'qwen/notify/session/generation/event',
            {
              v: 1,
              sessionId: session.sessionId,
              requestId,
              event: { type: 'started', model, modelSource: 'main' },
            },
          );
        }
      } finally {
        completion.resolve({ model: 'owner model', modelSource: 'main' });
      }
      const events = [];
      for await (const event of stream) events.push(event);
      expect(events).toEqual([
        {
          type: 'started',
          requestId,
          model: 'owner model',
          modelSource: 'main',
        },
        { type: 'done', requestId, model: 'owner model', modelSource: 'main' },
      ]);
    },
  );

  // 【補足】BTW ストリームは、未登録のクライアント ID や存在しないセッションに対しては子へ送る前に同期的に拒否されること（認可の確認）。
  it('authorizes the BTW stream before dispatching to the session owner', async () => {
    const p = paired();
    const session = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });

    expect(() =>
      p.bridge.generateSessionBtwStream!(
        session.sessionId,
        'question',
        new AbortController().signal,
        { clientId: 'foreign-client' },
      ),
    ).toThrow('is not registered');
    expect(() =>
      p.bridge.generateSessionBtwStream!(
        'unknown-session',
        'question',
        new AbortController().signal,
      ),
    ).toThrow(SessionNotFoundError);
    expect(p.managed.agent.extMethodCalls).toHaveLength(0);
  });

  it.each([
    'generateSessionContent',
    'generateSessionBtwStream',
    'generateSessionBtw',
  ] as const)(
    // 【補足】生成（サイド質問含む）の実行中は、activeWorkState が 'active' になり、requireIdle の close は
    // SessionBusyError で拒否され、クライアントが切断（detach）してもアイドル回収されないこと、
    // 生成が決着した後に onlyIfUnheld 付きの close が 1 回だけ送られてセッションが閉じることを検証する。
    '%s prevents idle close until generation settles after detach',
    async (method) => {
      vi.useFakeTimers();
      const completion = deferred<Record<string, unknown>>();
      const managed = engineChannel('managed', {
        initializeImpl: () => activeWorkInitialize(),
        extMethodImpl: (extMethod) =>
          extMethod === SERVE_CONTROL_EXT_METHODS.sessionGenerationStart ||
          extMethod === SERVE_CONTROL_EXT_METHODS.sessionBtw
            ? completion.promise
            : { closed: true, holds: [] },
      });
      const p = paired(
        { sessionReapIntervalMs: 10, sessionIdleTimeoutMs: 10 },
        engineChannel('legacy'),
        managed,
      );
      const session = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await reportActiveWork(managed, 1, [
        { sessionId: session.sessionId, holds: [] },
      ]);
      expect(
        p.bridge.getSessionSummary(session.sessionId).activeWorkState,
      ).toBe('idle');
      const pending = p.bridge[method]!(
        session.sessionId,
        'question',
        new AbortController().signal,
      );
      const consuming = (async () => {
        if ('then' in pending)
          expect(await pending).toMatchObject({ answer: 'side answer' });
        else for await (const event of pending) expect(event.type).toBe('done');
      })();
      try {
        await vi.advanceTimersByTimeAsync(0);
        expect(
          p.bridge.getSessionSummary(session.sessionId).activeWorkState,
        ).toBe('active');
        await expect(
          p.bridge.closeSession(session.sessionId, undefined, {
            requireIdle: true,
          }),
        ).rejects.toMatchObject({ name: 'SessionBusyError' });
        await p.bridge.detachClient(session.sessionId, session.clientId);
        await vi.advanceTimersByTimeAsync(40);
        expect(p.bridge.sessionCount).toBe(1);
        expect(
          managed.agent.extMethodCalls.filter(
            (call) => call.method === SERVE_CONTROL_EXT_METHODS.sessionClose,
          ),
        ).toHaveLength(0);
      } finally {
        completion.resolve({
          model: 'main',
          modelSource: 'main',
          sessionId: session.sessionId,
          answer: 'side answer',
        });
        await consuming;
      }
      await flushWithoutTime();
      expect(p.bridge.sessionCount).toBe(0);
      expect(
        managed.agent.extMethodCalls.filter(
          (call) =>
            call.method === SERVE_CONTROL_EXT_METHODS.sessionClose &&
            call.params[ACTIVE_WORK_CLOSE_IF_UNHELD_PARAM] === true,
        ),
      ).toHaveLength(1);
    },
  );

  // 【補足】BTW ストリームを AbortController で中断すると、その requestId の生成だけを
  // sessionGenerationCancel で取り消し（セッション本体のターンは cancel しない）、中断後に届いた出力は捨てることを検証する。
  it('cancels only its BTW generation and drops subsequent output', async () => {
    const completion = deferred<Record<string, unknown>>();
    const managed = engineChannel('managed', {
      extMethodImpl: (method) =>
        method === SERVE_CONTROL_EXT_METHODS.sessionGenerationStart
          ? completion.promise
          : {},
    });
    const p = paired({}, engineChannel('legacy'), managed);
    const session = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const controller = new AbortController();
    const stream = p.bridge.generateSessionBtwStream!(
      session.sessionId,
      'question',
      controller.signal,
      { clientId: session.clientId },
    );
    await vi.waitFor(() =>
      expect(managed.agent.extMethodCalls).toHaveLength(1),
    );
    const requestId = managed.agent.extMethodCalls[0].params['requestId'];
    controller.abort();
    await vi.waitFor(() =>
      expect(managed.agent.extMethodCalls).toHaveLength(2),
    );
    expect(managed.agent.extMethodCalls[1]).toEqual({
      method: SERVE_CONTROL_EXT_METHODS.sessionGenerationCancel,
      params: { sessionId: session.sessionId, requestId },
    });
    await managed.agentConnection.extNotification(
      'qwen/notify/session/generation/event',
      {
        v: 1,
        sessionId: session.sessionId,
        requestId,
        event: { type: 'delta', seq: 0, text: 'stale answer' },
      },
    );
    completion.resolve({ model: 'test', modelSource: 'main' });
    const events = [];
    for await (const event of stream) events.push(event);
    expect(events).toEqual([]);
    expect(managed.agent.cancelCalls).toEqual([]);
  });

  it.each([
    ['generateSessionContent', 65_000],
    ['generateSessionBtwStream', 310_000],
  ] as const)('%s retains its own bridge deadline', async (method, timeout) => {
    // 【補足】各生成メソッドがそれぞれ固有のブリッジ側期限（65 秒 / 310 秒）を持ち、ちょうどその時刻に
    // BridgeTimeoutError になること、BTW ストリームだけはタイムアウト時に生成のキャンセルを子へ送ることを検証する。
    const completion = deferred<Record<string, unknown>>();
    const managed = engineChannel('managed', {
      extMethodImpl: () => completion.promise,
    });
    const p = paired({}, engineChannel('legacy'), managed);
    const session = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    vi.useFakeTimers();
    const stream = p.bridge[method]!(
      session.sessionId,
      'question',
      new AbortController().signal,
    );
    const result = stream[Symbol.asyncIterator]()
      .next()
      .catch((error: unknown) => error);
    let settled = false;
    void result.then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(timeout - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toMatchObject({
      name: 'BridgeTimeoutError',
      timeoutMs: timeout,
    });
    const starts = managed.agent.extMethodCalls.filter(
      (call) =>
        call.method === SERVE_CONTROL_EXT_METHODS.sessionGenerationStart,
    );
    const cancels = managed.agent.extMethodCalls.filter(
      (call) =>
        call.method === SERVE_CONTROL_EXT_METHODS.sessionGenerationCancel,
    );
    if (method === 'generateSessionBtwStream') {
      expect(cancels).toEqual([
        {
          method: SERVE_CONTROL_EXT_METHODS.sessionGenerationCancel,
          params: {
            sessionId: session.sessionId,
            requestId: starts[0].params['requestId'],
          },
        },
      ]);
      expect(managed.agent.cancelCalls).toEqual([]);
    } else expect(cancels).toEqual([]);
    completion.resolve({ model: 'test', modelSource: 'main' });
  });

  // 【補足】受領印が無いため拒否した作成の ID（子が採番した 'generated-rejected'）は、その後始末（close）が終わるまで
  // 予約されたままで、同じ ID を別エンジンで要求すると awaiting_abandoned_cleanup で拒否されることを検証する。
  it('reserves a generated ID while a rejected receipt is being cleaned up', async () => {
    const closed = deferred<Record<string, unknown>>();
    const managed = engineChannel('managed', {
      newSessionImpl: () => ({ sessionId: 'generated-rejected' }),
      extMethodImpl: () => closed.promise,
    });
    const p = paired({}, engineChannel('legacy'), managed);
    try {
      await expect(
        p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
      ).rejects.toThrow('receipt');
      p.choose('legacy');
      await expect(
        p.bridge.spawnOrAttach({
          workspaceCwd: WS_A,
          sessionId: 'generated-rejected',
        }),
      ).rejects.toMatchObject({
        reason: 'awaiting_abandoned_cleanup',
        message: expect.not.stringContaining('timed out'),
      });
      expect(p.legacyFactory).not.toHaveBeenCalled();
    } finally {
      closed.resolve({ closed: true });
    }
  });

  // 【補足】select を await する前に、セッション上限の枠と要求 ID が予約されること（選択待ち中の
  // 同 ID の load や上限を超える spawn が拒否されること）を検証する。await の隙間での競合を防ぐため。
  it('reserves shared capacity and IDs before awaiting selection', async () => {
    const selection = deferred<BridgeExecutionEngine>();
    const managed = engineChannel('managed');
    const legacy = vi.fn();
    const bridge = makeBridge({
      maxSessions: 1,
      sessionScope: 'thread',
      executionEngines: {
        managed: async () => managed.channel,
        legacy,
        select: () => selection.promise,
      },
    });
    bridges.push(bridge);
    const first = bridge.spawnOrAttach({
      workspaceCwd: WS_A,
      sessionId: 'reserved',
    });
    await expect(
      bridge.loadSession({ workspaceCwd: WS_A, sessionId: 'reserved' }),
    ).rejects.toMatchObject({ activeAction: 'spawn' });
    await expect(
      bridge.spawnOrAttach({ workspaceCwd: WS_A }),
    ).rejects.toBeInstanceOf(SessionLimitExceededError);
    expect(managed.agent.newSessionCalls).toHaveLength(0);
    selection.resolve('managed');
    expect((await first).sessionId).toBe('reserved');
    expect(legacy).not.toHaveBeenCalled();
  });

  // 【補足】select の中から再入的に spawn を呼んでも枠の予約が効いて上限超過になること、選択待ちの間に
  // shutdown されたら選択が解決してもファクトリが起動されず spawn が失敗することを検証する。
  it('tracks reentrant selector calls and shutdown before any factory starts', async () => {
    const selection = deferred<BridgeExecutionEngine>();
    const factory = vi.fn();
    let reentrant: Promise<Array<PromiseSettledResult<unknown>>> | undefined;
    const bridge = makeBridge({
      maxSessions: 1,
      sessionScope: 'thread',
      executionEngines: {
        managed: factory,
        legacy: factory,
        select: () => {
          // Settled here and asserted below: a failed expectation thrown
          // inside the selector would only reject the outer spawn.
          //
          // 日本語
          // ここでは決着（settle）だけさせ、検証は下で行う: セレクター内で投げた expect の失敗は
          // 外側の spawn を reject させるだけで、テストの失敗として表に出ないため。
          // 【補足】`??=` は左辺が null/undefined のときだけ代入する（最初の 1 回だけ再入 spawn を行う）。
          reentrant ??= Promise.allSettled([
            bridge.spawnOrAttach({ workspaceCwd: WS_A }),
          ]);
          return selection.promise;
        },
      },
    });
    bridges.push(bridge);
    const spawn = bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const result = Promise.allSettled([spawn]);
    await vi.waitFor(() => expect(reentrant).toBeDefined());
    expect(await reentrant).toEqual([
      {
        status: 'rejected',
        reason: expect.any(SessionLimitExceededError),
      },
    ]);
    const shutdown = bridge.shutdown();
    selection.resolve('managed');
    expect((await result)[0].status).toBe('rejected');
    await shutdown;
    expect(factory).not.toHaveBeenCalled();
  });

  // 【補足】select に渡す要求は呼び出し時点のスナップショット（凍結済み・入れ子もコピー済み）であり、
  // 呼び出し元が後から要求オブジェクトを書き換えても選択に影響しないことを検証する。
  it('passes an immutable request snapshot to selection', async () => {
    const p = paired();
    const request = {
      workspaceCwd: WS_A,
      sessionId: 'original',
      worktree: { path: WS_A, slug: 'original', branch: 'original' },
    };
    const spawn = p.bridge.spawnOrAttach(request);
    request.sessionId = 'mutated';
    request.worktree.slug = 'mutated';
    await spawn;
    const selected = p.select.mock.calls[0] as unknown as [
      { request: typeof request },
    ];
    expect(selected[0].request.sessionId).toBe('original');
    expect(selected[0].request.worktree.slug).toBe('original');
    expect(Object.isFrozen(selected[0].request)).toBe(true);
  });

  // 【補足】managed の初期化（initialize）が失敗しても legacy へ自動フォールバックせず、エラーを返して managed の子を終了させること。
  it('does not fall back when Managed initialization fails', async () => {
    const p = paired(
      {},
      engineChannel('legacy'),
      engineChannel('managed', {
        initializeThrows: new Error('managed unavailable'),
      }),
    );
    await expect(
      p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
    ).rejects.toThrow('Internal error');
    expect(p.legacyFactory).not.toHaveBeenCalled();
    expect(p.managed.killed).toBe(true);
  });

  it.each(['spawn', 'load', 'resume'] as const)(
    // 【補足】select 自体が例外を投げたら、spawn/load/resume のいずれでもエンジンを起動せずに失敗する
    // （fail closed: 所有者が不明なときに推測で起動しない）ことを検証する。
    'fails closed before starting either engine when %s selection fails',
    async (operation) => {
      const factory = vi.fn();
      const bridge = makeBridge({
        executionEngines: {
          legacy: factory,
          managed: factory,
          select: () => {
            throw new Error('owner unavailable');
          },
        },
      });
      bridges.push(bridge);
      const request = { workspaceCwd: WS_A, sessionId: 'unknown-owner' };
      await expect(
        operation === 'spawn'
          ? bridge.spawnOrAttach(request)
          : operation === 'load'
            ? bridge.loadSession(request)
            : bridge.resumeSession(request),
      ).rejects.toThrow('owner unavailable');
      expect(factory).not.toHaveBeenCalled();
      expect(bridge.sessionCount).toBe(0);
    },
  );

  it.each([undefined, 'legacy', 'invalid'])(
    // 【補足】managed の作成応答の受領印が無い・別エンジン・不正値のとき、作成を拒否し、
    // 子側に作られてしまった未登録のセッションだけを sessionClose で閉じることを検証する。
    'rejects a Managed creation receipt %s and closes only its unregistered state',
    async (engine) => {
      const managed = engineChannel('managed', {
        newSessionImpl: () => ({
          sessionId: 'rejected',
          ...(engine
            ? { _meta: { [SESSION_EXECUTION_ENGINE_META_KEY]: engine } }
            : {}),
        }),
      });
      const p = paired({}, engineChannel('legacy'), managed);
      await expect(
        p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
      ).rejects.toThrow('execution engine receipt');
      await vi.waitFor(() =>
        expect(managed.agent.extMethodCalls).toContainEqual({
          method: SERVE_CONTROL_EXT_METHODS.sessionClose,
          params: expect.objectContaining({ sessionId: 'rejected' }),
        }),
      );
      expect(p.bridge.sessionCount).toBe(0);
      expect(p.legacyFactory).not.toHaveBeenCalled();
    },
  );

  // 【補足】拒否したセッションの後始末は、子が close を確認応答するまで受け付け枠（freshSessionAdmission）を
  // 解放しないこと（その間は別エンジンでも上限超過）、確認応答後に枠が解放され次の作成ができることを検証する。
  it('holds admission until rejected-session cleanup acknowledges physical close', async () => {
    const closed = deferred<Record<string, unknown>>();
    const release = vi.fn();
    const managed = engineChannel('managed', {
      newSessionImpl: () => ({ sessionId: 'rejected' }),
      extMethodImpl: () => closed.promise,
    });
    const p = paired(
      { maxSessions: 1, freshSessionAdmission: () => ({ release }) },
      engineChannel('legacy'),
      managed,
    );
    await expect(
      p.bridge.spawnOrAttach({ workspaceCwd: WS_A, sessionId: 'rejected' }),
    ).rejects.toThrow('receipt');
    await vi.waitFor(() =>
      expect(managed.agent.extMethodCalls).toHaveLength(1),
    );
    expect(release).not.toHaveBeenCalled();
    p.choose('legacy');
    await expect(
      p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
    ).rejects.toBeInstanceOf(SessionLimitExceededError);
    closed.resolve({ closed: true });
    await vi.waitFor(() => expect(release).toHaveBeenCalledTimes(1));
    await expect(
      p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
    ).resolves.toMatchObject({ sessionId: 'legacy-1' });
  });

  it.each(['load', 'resume'] as const)(
    // 【補足】load/resume の応答に受領印が無い場合も拒否して後始末し、後始末が終わるまでその ID を予約したまま
    // （同 ID の spawn は awaiting_abandoned_cleanup）であることを検証する。
    'cleans a rejected %s receipt without releasing its ID early',
    async (operation) => {
      const closed = deferred<Record<string, unknown>>();
      const managed = engineChannel('managed', {
        loadSessionImpl: () => ({}),
        resumeSessionImpl: () => ({}),
        extMethodImpl: () => closed.promise,
      });
      const p = paired({}, engineChannel('legacy'), managed);
      const request = { workspaceCwd: WS_A, sessionId: 'restore-rejected' };
      await expect(
        operation === 'load'
          ? p.bridge.loadSession(request)
          : p.bridge.resumeSession(request),
      ).rejects.toThrow('receipt');
      await expect(p.bridge.spawnOrAttach(request)).rejects.toMatchObject({
        reason: 'awaiting_abandoned_cleanup',
      });
      closed.resolve({ closed: true });
      await vi.waitFor(() =>
        expect(managed.agent.extMethodCalls).toHaveLength(1),
      );
      expect(p.bridge.sessionCount).toBe(0);
      expect(p.legacyFactory).not.toHaveBeenCalled();
    },
  );

  // 【補足】managed の子が、legacy で稼働中の ID（'legacy-1'）を返してきた場合、その作成を拒否して managed 側だけを
  // 後始末し、本来の所有者（legacy のセッション）は閉じられずプロンプトも引き続き legacy に届くことを検証する。
  it('preserves the real owner when another channel returns the same ID', async () => {
    const p = paired(
      {},
      engineChannel('legacy'),
      engineChannel('managed', {
        newSessionImpl: () => ({
          sessionId: 'legacy-1',
          ...receipt('managed'),
        }),
      }),
    );
    p.choose('legacy');
    const original = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    p.choose('managed');
    await expect(
      p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
    ).rejects.toThrow('reserved session ID');
    await vi.waitFor(() =>
      expect(p.managed.agent.extMethodCalls).toHaveLength(1),
    );
    expect(p.legacy.agent.extMethodCalls).toHaveLength(0);
    expect(p.bridge.sessionCount).toBe(1);
    await p.bridge.sendPrompt(original.sessionId, {
      sessionId: original.sessionId,
      prompt: [{ type: 'text', text: 'still here' }],
    });
    expect(p.legacy.agent.promptCalls).toHaveLength(1);
  });

  it.each([false, true])(
    // 【補足】重複 ID（'shared-id'）の作成を拒否して後始末している間に、本来の所有者（legacy）がその ID を閉じても、
    // 後始末が終わるまで ID が解放されない（フェンスされる）ことを、即時応答と遅延（タイムアウト後）応答の両方で検証する。
    'fences duplicate-ID cleanup after the other engine owner closes (late=%s)',
    async (isLate) => {
      vi.useFakeTimers();
      const late = deferred<NewSessionResponse>();
      const closed = deferred<Record<string, unknown>>();
      const managed = engineChannel('managed', {
        newSessionImpl: (_request, agent) =>
          isLate && agent.newSessionCalls.length === 1
            ? { sessionId: 'managed-sibling', ...receipt('managed') }
            : isLate && agent.newSessionCalls.length === 2
              ? late.promise
              : { sessionId: 'shared-id', ...receipt('managed') },
        extMethodImpl: () => closed.promise,
      });
      const p = paired(
        { initializeTimeoutMs: 30 },
        engineChannel('legacy'),
        managed,
      );
      p.choose('legacy');
      const original = await p.bridge.spawnOrAttach({
        workspaceCwd: WS_A,
        sessionId: 'shared-id',
      });
      p.choose('managed');
      try {
        if (isLate) {
          await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
          await Promise.all([
            expect(
              p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
            ).rejects.toThrow('timed out'),
            vi.advanceTimersByTimeAsync(30),
          ]);
          late.resolve({ sessionId: 'shared-id', ...receipt('managed') });
        } else {
          await expect(
            p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
          ).rejects.toThrow('reserved session ID');
        }
        await vi.advanceTimersByTimeAsync(0);
        expect(managed.agent.extMethodCalls).toContainEqual({
          method: SERVE_CONTROL_EXT_METHODS.sessionClose,
          params: expect.objectContaining({ sessionId: 'shared-id' }),
        });
        await p.bridge.closeSession(original.sessionId);
        const createsBeforeRetry = managed.agent.newSessionCalls.length;
        await expect(
          p.bridge.spawnOrAttach({
            workspaceCwd: WS_A,
            sessionId: 'shared-id',
          }),
        ).rejects.toMatchObject({ reason: 'awaiting_abandoned_cleanup' });
        expect(managed.agent.newSessionCalls).toHaveLength(createsBeforeRetry);
      } finally {
        closed.resolve({ closed: true });
        await vi.advanceTimersByTimeAsync(0);
      }
    },
  );

  // 【補足】実行中のターンがある managed チャネルで、受領印の無い load を拒否し、その後始末にも失敗する
  // （close が closed:false）と、チャネルは隔離され、その復元の予約（ID と受け付け枠）は隔離されたチャネルが
  // 終了するまで保持されることを検証する。ターンが決着すると稼働セッションも閉じられ、チャネルが退役して枠が解放される。
  it('retains a rejected restore reservation until its quarantined channel exits', async () => {
    const release = vi.fn();
    const running = deferred<PromptResponse>();
    const managed = engineChannel('managed', {
      loadSessionImpl: () => ({}),
      extMethodImpl: (method, params) => ({
        closed:
          method === SERVE_CONTROL_EXT_METHODS.sessionClose &&
          params['sessionId'] === 'managed-1',
      }),
      promptImpl: () => running.promise,
    });
    const p = paired(
      { freshSessionAdmission: () => ({ release }) },
      engineChannel('legacy'),
      managed,
    );
    const live = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const turn = p.bridge.sendPrompt(live.sessionId, {
      sessionId: live.sessionId,
      prompt: [{ type: 'text', text: 'keep the channel busy' }],
    });
    await vi.waitFor(() => expect(managed.agent.promptCalls).toHaveLength(1));
    release.mockClear();
    const request = { workspaceCwd: WS_A, sessionId: 'rejected-restore' };
    await expect(p.bridge.loadSession(request)).rejects.toThrow('receipt');
    await vi.waitFor(() =>
      expect(managed.agent.extMethodCalls).toHaveLength(1),
    );
    expect(release).not.toHaveBeenCalled();
    await expect(p.bridge.spawnOrAttach(request)).rejects.toMatchObject({
      reason: 'awaiting_abandoned_cleanup',
    });
    p.choose('legacy');
    await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    expect(release).toHaveBeenCalledTimes(1);
    expect(managed.killed).toBe(false);
    // The settled session is closed and the drained channel retires.
    // 決着したセッションは閉じられ、排出（drain）を終えたチャネルは退役（retire）する。
    running.resolve({ stopReason: 'end_turn' });
    await turn;
    await vi.waitFor(() => expect(release).toHaveBeenCalledTimes(2));
    expect(managed.killed).toBe(true);
    expect(() => p.bridge.getSessionSummary(live.sessionId)).toThrow(
      'No session',
    );
    expect(p.legacy.killed).toBe(false);
  });

  // 【補足】session/new が「成功したが ID が空（宛先にできない）」応答を返した場合、閉じる手段が無いので
  // チャネルを隔離するが、同じチャネルの別の稼働セッション（実行中ターン）は閉じず、決着後にチャネルを終了させる。
  // その間も legacy では新規作成ができることを検証する。
  it('quarantines an unaddressable success without closing another live session', async () => {
    const running = deferred<PromptResponse>();
    const managed = engineChannel('managed', {
      newSessionImpl: (_request, agent) => ({
        sessionId: agent.newSessionCalls.length === 1 ? 'valid' : '',
        ...receipt('managed'),
      }),
      promptImpl: () => running.promise,
    });
    const p = paired({}, engineChannel('legacy'), managed);
    const valid = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const turn = p.bridge.sendPrompt(valid.sessionId, {
      sessionId: valid.sessionId,
      prompt: [{ type: 'text', text: 'running' }],
    });
    await vi.waitFor(() => expect(managed.agent.promptCalls).toHaveLength(1));
    await expect(
      p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
    ).rejects.toThrow('invalid');
    expect(managed.killed).toBe(false);
    expect(managed.agent.extMethodCalls).toHaveLength(0);
    p.choose('legacy');
    await expect(
      p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
    ).resolves.toMatchObject({ sessionId: 'legacy-1' });
    running.resolve({ stopReason: 'end_turn' });
    await turn;
    await vi.waitFor(() => expect(managed.killed).toBe(true));
    expect(p.legacy.killed).toBe(false);
  });

  // 【補足】セキュリティ: legacy チャネルが managed 所有のセッション ID を騙って権限要求（requestPermission）を
  // 送ってきても、ユーザーへの承認要求（vote）を作らず 'cancelled' で拒否することを検証する。
  it('rejects foreign-channel permission requests without creating a vote', async () => {
    const p = paired();
    const managed = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    p.choose('legacy');
    await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const response = await p.legacy.agentConnection.requestPermission({
      sessionId: managed.sessionId,
      toolCall: { toolCallId: 'forged', title: 'forged' },
      options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }],
    });
    expect(response.outcome.outcome).toBe('cancelled');
    expect(p.bridge.pendingPermissionCount).toBe(0);
  });

  // 【補足】「いずれかのチャネルが生きているか（runtimeLive / isChannelLive）」と「ワークスペース制御（legacy
  // チャネルが担う、スキル一覧などワークスペース単位の処理）が生きているか」を別々に報告することを検証する。
  // workspaceControl は cold → starting → live と遷移し、legacy がクラッシュすると cold に戻る。
  it('reports aggregate liveness and workspace control separately', async () => {
    const ready = deferred<void>();
    const p = paired(
      {},
      engineChannel('legacy', {
        initializeImpl: async () => {
          await ready.promise;
          return {
            protocolVersion: PROTOCOL_VERSION,
            agentCapabilities: {},
            authMethods: [],
          };
        },
      }),
    );
    const lifecycle = () => p.bridge.getWorkspaceRuntimeLifecycleSnapshot!();
    await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    expect(p.bridge.isChannelLive()).toBe(true);
    expect(p.bridge.getDaemonStatusSnapshot().channelLive).toBe(true);
    expect(p.bridge.isWorkspaceControlLive!()).toBe(false);
    expect(lifecycle()).toMatchObject({
      state: 'active',
      runtimeLive: true,
      workspaceControl: 'cold',
    });

    const preheat = p.bridge.preheat();
    await vi.waitFor(() =>
      expect(p.legacy.agent.initializeCalls).toHaveLength(1),
    );
    expect(lifecycle().workspaceControl).toBe('starting');
    ready.resolve();
    await preheat;
    expect(p.bridge.isWorkspaceControlLive!()).toBe(true);
    expect(lifecycle().workspaceControl).toBe('live');

    p.legacy.crash();
    await vi.waitFor(() => expect(lifecycle().workspaceControl).toBe('cold'));
    expect(p.bridge.isWorkspaceControlLive!()).toBe(false);
    expect(lifecycle().runtimeLive).toBe(true);
  });

  // 【補足】ランタイムエポック（チャネル起動ごとに増える世代番号）について、ワークスペース制御のエポックは
  // legacy チャネルのものであり、managed チャネルが起動・クラッシュ・再起動しても変わらないこと、
  // legacy が作り直されたときだけ新しい（より大きい）エポックになることを検証する。
  it('keeps the workspace-control epoch while Managed channels come and go', async () => {
    const p = restartable(
      {},
      {
        legacy: {
          extMethodImpl: (method) =>
            method === SERVE_STATUS_EXT_METHODS.workspaceSkills
              ? { v: 1, workspaceCwd: WS_A, initialized: true, skills: [] }
              : {},
        },
      },
    );
    const lifecycle = () => p.bridge.getWorkspaceRuntimeLifecycleSnapshot!();
    const skillsEpoch = async () =>
      (
        await p.bridge.queryWorkspaceStatus<{ runtimeEpoch?: number }>(
          SERVE_STATUS_EXT_METHODS.workspaceSkills,
          () => ({}),
        )
      ).runtimeEpoch;
    await p.bridge.preheat();
    const legacyEpoch = lifecycle().runtimeEpoch;
    expect(await skillsEpoch()).toBe(legacyEpoch);

    await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const stop = p.bridge.getRuntimeStopSnapshot!();
    expect(stop.channels.map((c) => c.executionEngine)).toEqual([
      'legacy',
      'managed',
    ]);
    expect(stop.channels[0].runtimeEpoch).toBe(legacyEpoch);
    expect(stop.runtimeEpoch).toBe(stop.channels[1].runtimeEpoch);
    expect(stop.runtimeEpoch).toBeGreaterThan(legacyEpoch);
    expect(lifecycle()).toMatchObject({
      runtimeEpoch: legacyEpoch,
      workspaceControl: 'live',
    });
    expect(await skillsEpoch()).toBe(legacyEpoch);

    p.channels.managed[0].crash();
    await vi.waitFor(() => expect(p.bridge.sessionCount).toBe(0));
    await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    expect(p.channels.managed).toHaveLength(2);
    expect(lifecycle().runtimeEpoch).toBe(legacyEpoch);
    expect(await skillsEpoch()).toBe(legacyEpoch);

    p.channels.legacy[0].crash();
    await vi.waitFor(() => expect(lifecycle().workspaceControl).toBe('cold'));
    expect(lifecycle().runtimeLive).toBe(true);
    await p.bridge.preheat();
    const nextLegacyEpoch = lifecycle().runtimeEpoch;
    expect(nextLegacyEpoch).toBeGreaterThan(
      p.bridge.getRuntimeStopSnapshot!().channels[1].runtimeEpoch,
    );
    expect(await skillsEpoch()).toBe(nextLegacyEpoch);
  });

  // 【補足】アイドル回収候補（getIdleChannelCandidate）には、そのチャネル自身のエポックが付き、
  // reclaimIdleChannel でそのチャネル（ここでは空の legacy）だけが終了されることを検証する。
  it('stamps an idle candidate with its own channel epoch', async () => {
    const p = restartable();
    await p.bridge.preheat();
    const legacyEpoch =
      p.bridge.getWorkspaceRuntimeLifecycleSnapshot!().runtimeEpoch;
    const managed = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await p.bridge.closeSession(managed.sessionId);
    const candidate = p.bridge.getIdleChannelCandidate!();
    expect(candidate).toMatchObject({ runtimeEpoch: legacyEpoch });
    expect(await p.bridge.reclaimIdleChannel!(candidate!)).toBe(true);
    expect(p.channels.legacy[0].killed).toBe(true);
    expect(p.channels.managed[0].killed).toBe(false);
  });

  // 【補足】ワークスペースのランタイム停止（stopWorkspaceRuntime）は 1 回の確認で両エンジンの全チャネルを止め、
  // 各セッションを sessionClose で閉じてから子を終了させること、同じ要求の再送は同じ結果を返す（冪等）ことを検証する。
  it('stops every live channel with one confirmation', async () => {
    const p = restartable();
    p.choose('legacy');
    const legacy = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    p.choose('managed');
    const managed = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const snapshot = p.bridge.getRuntimeStopSnapshot!();
    expect(snapshot.blockedReasons).toEqual([]);
    expect(snapshot.channels).toEqual([
      {
        channelId: snapshot.channelId,
        runtimeEpoch: expect.any(Number),
        executionEngine: 'legacy',
      },
      {
        channelId: expect.any(String),
        runtimeEpoch: snapshot.runtimeEpoch,
        executionEngine: 'managed',
      },
    ]);
    const request = stopConfirmation(p.bridge);
    const result = await p.bridge.stopWorkspaceRuntime!(request);
    expect(result).toMatchObject({
      state: 'stopped',
      stopped: true,
      released: true,
      channelId: snapshot.channelId,
      runtimeEpoch: snapshot.runtimeEpoch,
      channels: snapshot.channels,
      closedSessionIds: [legacy.sessionId, managed.sessionId].sort(),
      remainingSessionIds: [],
    });
    for (const [engine, sessionId] of [
      ['legacy', legacy.sessionId],
      ['managed', managed.sessionId],
    ] as const) {
      const [handle] = p.channels[engine];
      expect(handle.killed).toBe(true);
      expect(handle.agent.extMethodCalls).toContainEqual({
        method: SERVE_CONTROL_EXT_METHODS.sessionClose,
        params: expect.objectContaining({ sessionId }),
      });
    }
    expect(await p.bridge.stopWorkspaceRuntime!(request)).toEqual(result);
    expect(p.bridge.getWorkspaceRuntimeLifecycleSnapshot!()).toMatchObject({
      runtimeLive: false,
      workspaceControl: 'cold',
    });
  });

  // 【補足】停止の確認（プレビュー）後に新しいチャネルが起動していたら、その確認は古い（stale）とみなされ
  // 'changed' エラーで拒否され、何も止めないことを検証する（ユーザーが見ていないものを止めないため）。
  it('stales a stop confirmation when a channel starts after the preview', async () => {
    const p = restartable();
    p.choose('legacy');
    await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const request = stopConfirmation(p.bridge);
    p.choose('managed');
    const managed = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await p.bridge.closeSession(managed.sessionId);
    expect(p.bridge.getRuntimeStopSnapshot!().sessions).toHaveLength(1);
    expect(() => p.bridge.stopWorkspaceRuntime!(request)).toThrow('changed');
    expect(p.channels.legacy[0].killed).toBe(false);
    expect(p.channels.managed[0].killed).toBe(false);
  });

  // 【補足】逆に、確認後にセッションを持たない古いチャネルが終了しただけなら、確認は有効なままで停止できることを検証する。
  it('keeps a confirmation after an older channel without sessions exits', async () => {
    const p = restartable();
    const managed = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await p.bridge.closeSession(managed.sessionId);
    p.choose('legacy');
    const legacy = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const request = stopConfirmation(p.bridge);
    p.channels.managed[0].crash();
    await vi.waitFor(() =>
      expect(p.bridge.getRuntimeStopSnapshot!().channels).toHaveLength(1),
    );
    await expect(
      p.bridge.stopWorkspaceRuntime!(request),
    ).resolves.toMatchObject({
      state: 'stopped',
      closedSessionIds: [legacy.sessionId],
      channels: [{ executionEngine: 'legacy' }],
    });
  });

  // 【補足】停止中に managed の子が close の途中で終了（クラッシュ）した場合、結果は 'incomplete' となり、
  // そのチャネルのセッションだけが interrupted（中断）として報告され、legacy のセッションは残る（remaining）ことを検証する。
  // `const p: ReturnType<typeof restartable> = ...` の型注釈は、初期化式の中のコールバックが p 自身を参照するために必要。
  it('reports only the sessions of an exited channel as interrupted', async () => {
    const p: ReturnType<typeof restartable> = restartable(
      {},
      {
        managed: {
          extMethodImpl: async (method) => {
            if (method !== SERVE_CONTROL_EXT_METHODS.sessionClose) return {};
            p.channels.managed[0].crash();
            await new Promise((resolve) => setTimeout(resolve, 0));
            throw new RequestError(-32603, 'child exited');
          },
        },
      },
    );
    const managed = await p.bridge.spawnOrAttach({
      workspaceCwd: WS_A,
      sessionId: 'a-managed',
    });
    p.choose('legacy');
    const legacy = await p.bridge.spawnOrAttach({
      workspaceCwd: WS_A,
      sessionId: 'z-legacy',
    });
    const managedEvents = p.bridge.subscribeEvents(managed.sessionId);
    const result = await p.bridge.stopWorkspaceRuntime!(
      stopConfirmation(p.bridge),
    );
    expect(result).toMatchObject({
      state: 'incomplete',
      stopped: false,
      closedSessionIds: [],
      interruptedSessionIds: [managed.sessionId],
      remainingSessionIds: [legacy.sessionId],
    });
    expect(p.channels.legacy[0].killed).toBe(false);
    expect(p.bridge.getSessionSummary(legacy.sessionId)).toBeDefined();
    const events = [];
    for await (const event of managedEvents) events.push(event);
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'session_closed',
        data: expect.objectContaining({ cause: 'workspace_runtime_stop' }),
      }),
    );
  });

  // 【補足】終了したチャネルのプロセスツリー解放（registryReleased）を待っている間に、別チャネル（legacy）も
  // クラッシュして失われたセッションも interrupted として数えられることを検証する。
  it('counts sessions lost while an exited channel releases as interrupted', async () => {
    const release = deferred<void>();
    const p: ReturnType<typeof restartable> = restartable(
      {},
      {
        managed: {
          extMethodImpl: async (method) => {
            if (method !== SERVE_CONTROL_EXT_METHODS.sessionClose) return {};
            p.channels.managed[0].crash();
            await new Promise((resolve) => setTimeout(resolve, 0));
            throw new RequestError(-32603, 'child exited');
          },
        },
      },
    );
    const managed = await p.bridge.spawnOrAttach({
      workspaceCwd: WS_A,
      sessionId: 'a-managed',
    });
    p.choose('legacy');
    const legacy = await p.bridge.spawnOrAttach({
      workspaceCwd: WS_A,
      sessionId: 'z-legacy',
    });
    p.channels.managed[0].channel.registryReleased = release.promise;
    const stop = p.bridge.stopWorkspaceRuntime!(stopConfirmation(p.bridge));
    await vi.waitFor(() =>
      expect(p.bridge.getRuntimeStopSnapshot!().lastStop?.error).toBeDefined(),
    );
    p.channels.legacy[0].crash();
    await vi.waitFor(() => expect(p.bridge.sessionCount).toBe(0));
    release.resolve();
    await expect(stop).resolves.toMatchObject({
      state: 'incomplete',
      closedSessionIds: [],
      interruptedSessionIds: [managed.sessionId, legacy.sessionId],
      remainingSessionIds: [],
    });
  });

  // 【補足】ペア構成の停止は、全ての子のプロセスツリーが解放されて初めて released:true / 'stopped' になり、
  // それまでは 'stopping' と報告されることを検証する。
  it('reports a paired stop released only after every child is released', async () => {
    const p = restartable();
    p.choose('legacy');
    await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    p.choose('managed');
    await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const release = deferred<void>();
    p.channels.managed[0].channel.registryReleased = release.promise;
    const stop = p.bridge.stopWorkspaceRuntime!(stopConfirmation(p.bridge));
    await vi.waitFor(() => {
      expect(p.channels.legacy[0].killed).toBe(true);
      expect(p.channels.managed[0].killed).toBe(true);
    });
    expect(p.bridge.getRuntimeStopSnapshot!().lastStop).toMatchObject({
      state: 'stopping',
      released: false,
    });
    expect(p.bridge.getWorkspaceRuntimeLifecycleSnapshot!()).toMatchObject({
      state: 'stopping',
      workspaceControl: 'stopping',
    });
    release.resolve();
    await expect(stop).resolves.toMatchObject({
      state: 'stopped',
      released: true,
    });
  });

  // 【補足】停止が不完全に終わった（legacy の close が失敗した）場合、空になったチャネル（managed）は通常の
  // アイドル回収ポリシーに戻されて終了し、セッションが残る legacy は生き続けることを検証する。
  it('returns channels an incomplete stop left running to the idle policy', async () => {
    const p = restartable(
      { channelIdleTimeoutMs: 100 },
      {
        legacy: {
          extMethodImpl: async (method) => {
            if (method === SERVE_CONTROL_EXT_METHODS.sessionClose) {
              throw new RequestError(-32603, 'flush refused');
            }
            return {};
          },
        },
      },
    );
    const managed = await p.bridge.spawnOrAttach({
      workspaceCwd: WS_A,
      sessionId: 'a-managed',
    });
    p.choose('legacy');
    const legacy = await p.bridge.spawnOrAttach({
      workspaceCwd: WS_A,
      sessionId: 'z-legacy',
    });
    await expect(
      p.bridge.stopWorkspaceRuntime!(stopConfirmation(p.bridge)),
    ).resolves.toMatchObject({
      state: 'incomplete',
      closedSessionIds: [managed.sessionId],
      remainingSessionIds: [legacy.sessionId],
    });
    await vi.waitFor(() => expect(p.channels.managed[0].killed).toBe(true));
    expect(p.channels.legacy[0].killed).toBe(false);
  });

  // 【補足】終了処理中（kill は返ったが子はまだ終了していない）の legacy チャネルは、ワークスペース制御を
  // 'stopping' と報告し、子が実際に終了してから 'cold' になることを検証する。
  it('reports a dying Legacy channel as stopping workspace control', async () => {
    const p = restartable({ channelIdleTimeoutMs: 0 });
    p.choose('legacy');
    const legacy = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const [legacyChannel] = p.channels.legacy;
    // Terminate returns while the child has not exited yet.
    // 終了処理（terminate）は、子がまだ終了していないうちに返る。
    legacyChannel.channel.kill = async () => {
      legacyChannel.killed = true;
    };
    p.choose('managed');
    await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await p.bridge.closeSession(legacy.sessionId);
    expect(legacyChannel.killed).toBe(true);
    expect(p.bridge.getWorkspaceRuntimeLifecycleSnapshot!()).toMatchObject({
      runtimeLive: true,
      workspaceControl: 'stopping',
    });
    legacyChannel.crash();
    await vi.waitFor(() =>
      expect(
        p.bridge.getWorkspaceRuntimeLifecycleSnapshot!().workspaceControl,
      ).toBe('cold'),
    );
  });

  // 【補足】ワークスペース単位の生成（generateWorkspaceContent）は legacy が担当し、その生成イベント通知も
  // legacy からのものだけを受け付け、managed からの同じ requestId の通知は無視することを検証する。
  it('ignores workspace generation events from a foreign connection', async () => {
    const completion = deferred<Record<string, unknown>>();
    const legacy = engineChannel('legacy', {
      extMethodImpl: (method) =>
        method === SERVE_CONTROL_EXT_METHODS.workspaceGenerationStart
          ? completion.promise
          : {},
    });
    const p = paired({}, legacy);
    await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const stream = p.bridge.generateWorkspaceContent!(
      'generate',
      new AbortController().signal,
      undefined,
    );
    await vi.waitFor(() => expect(legacy.agent.extMethodCalls).toHaveLength(1));
    const requestId = legacy.agent.extMethodCalls[0].params['requestId'];
    try {
      for (const [channel, text] of [
        [p.managed, 'FOREIGN'],
        [legacy, 'OWNER'],
      ] as const) {
        await channel.agentConnection.extNotification(
          'qwen/notify/workspace/generation/event',
          { v: 1, requestId, event: { type: 'delta', seq: 0, text } },
        );
      }
    } finally {
      completion.resolve({ model: 'owner model', modelSource: 'main' });
    }
    const events = [];
    for await (const event of stream) events.push(event);
    expect(events).toEqual([
      { type: 'delta', requestId, seq: 0, text: 'OWNER' },
      { type: 'done', requestId, model: 'owner model', modelSource: 'main' },
    ]);
  });

  // 【補足】起動中（initialize のハンドシェイク未完了）の managed チャネルは live と報告せず、
  // ライフサイクルは 'starting'（作業中扱い）になることを検証する。
  it('does not report a tracked Managed channel live before its handshake completes', async () => {
    const ready = deferred<void>();
    const p = paired(
      {},
      engineChannel('legacy'),
      engineChannel('managed', {
        initializeImpl: async () => {
          await ready.promise;
          return {
            protocolVersion: PROTOCOL_VERSION,
            agentCapabilities: {},
            authMethods: [],
          };
        },
      }),
    );
    const starting = p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    try {
      await vi.waitFor(() =>
        expect(p.managed.agent.initializeCalls).toHaveLength(1),
      );
      expect(p.bridge.isChannelLive()).toBe(false);
      expect(p.bridge.getWorkspaceRuntimeLifecycleSnapshot!()).toMatchObject({
        state: 'starting',
        runtimeLive: false,
        activeWork: true,
      });
    } finally {
      ready.resolve();
      await starting;
    }
    expect(p.bridge.isChannelLive()).toBe(true);
  });

  it.each([
    ['branch', {}],
    ['side task', { sourceType: 'side_task' }],
  ] as const)(
    // 【補足】managed エンジンは分岐（branch）・サイドタスクを未サポートのため、履歴を変更する前に
    // ManagedSessionBranchUnsupportedError で拒否し、子へは何も送らないことを検証する。
    'rejects a Managed %s with a typed error before mutating history',
    async (_kind, request) => {
      const p = paired();
      const session = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const branch = p.bridge.branchSession(session.sessionId, request);
      await expect(branch).rejects.toBeInstanceOf(
        ManagedSessionBranchUnsupportedError,
      );
      await expect(branch).rejects.toMatchObject({
        sessionId: session.sessionId,
      });
      expect(p.managed.agent.extMethodCalls).toHaveLength(0);
      expect(p.legacyFactory).not.toHaveBeenCalled();
    },
  );

  // 【補足】隔離された legacy チャネル上のセッションの分岐は、子へ sessionBranch を送る前に
  // new_session_cleanup_failed で拒否されることを検証する（分岐は新しいセッションを作る「新規作業」のため）。
  it('rejects branching on a quarantined Legacy channel before mutating history', async () => {
    const delivered = deferred<Record<string, unknown>>();
    const legacy = engineChannel('legacy', {
      newSessionImpl: (_request, agent) => ({
        sessionId: agent.newSessionCalls.length === 1 ? 'legacy-source' : '',
        ...receipt('legacy'),
      }),
      extMethodImpl: (method) =>
        method === SERVE_CONTROL_EXT_METHODS.sessionBranch
          ? { newSessionId: 'legacy-branch' }
          : method === SERVE_CONTROL_EXT_METHODS.sessionBackgroundNotification
            ? delivered.promise
            : { closed: true },
    });
    const p = paired({}, legacy);
    p.choose('legacy');
    const source = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    // A notification still being delivered keeps the source out of the
    // quarantine drain without making it a running turn.
    //
    // 日本語
    // 配信途中の通知があると、ソースセッションは隔離の排出（drain）で閉じられずに残るが、
    // それによって実行中のターン扱いになるわけではない。
    const notification = p.bridge.enqueueBackgroundNotification(
      source.sessionId,
      {
        displayText: 'Worker completed.',
        modelText: '<task-notification />',
        taskId: 'worker-1',
        status: 'completed',
        kind: 'agent',
      },
    );
    await vi.waitFor(() => expect(legacy.agent.extMethodCalls).toHaveLength(1));
    await expect(
      p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
    ).rejects.toThrow('invalid');
    await expect(
      p.bridge.branchSession(source.sessionId, {}),
    ).rejects.toMatchObject({
      reason: 'new_session_cleanup_failed',
    });
    expect(legacy.agent.extMethodCalls.map((call) => call.method)).toEqual([
      SERVE_CONTROL_EXT_METHODS.sessionBackgroundNotification,
    ]);
    expect(p.managedFactory).not.toHaveBeenCalled();
    delivered.resolve({ sessionId: source.sessionId, accepted: true });
    await notification;
  });

  // 【補足】legacy セッションの分岐先を、現在の選択（managed）で復元しようとすると、元セッションとエンジンが
  // 異なるとして拒否され、managed は起動されないことを検証する（分岐は元のエンジンに留まる必要がある）。
  it('refuses to restore a Legacy branch through the Managed engine', async () => {
    const legacy = engineChannel('legacy', {
      extMethodImpl: (method) =>
        method === SERVE_CONTROL_EXT_METHODS.sessionBranch
          ? { newSessionId: 'legacy-branch' }
          : { closed: true },
    });
    const p = paired({}, legacy);
    p.choose('legacy');
    const session = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    p.choose('managed');
    await expect(p.bridge.branchSession(session.sessionId, {})).rejects.toThrow(
      'execution engine differs from its source',
    );
    expect(p.managedFactory).not.toHaveBeenCalled();
    expect(legacy.agent.loadSessionCalls).toHaveLength(0);
    expect(p.bridge.sessionCount).toBe(1);
  });

  it.each(['legacy', 'managed'] as const)(
    // 【補足】稼働中セッションのトランスクリプト・ターン索引の読み取りと flush（末尾 1 件を逆方向に読む）が、
    // 現在の選択に関係なくそのセッションの所有エンジンへ送られることを検証する。
    'reads and flushes live replay on its %s owner',
    async (engine) => {
      const p = paired();
      p.choose(engine);
      const session = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
      p.choose(engine === 'legacy' ? 'managed' : 'legacy');
      await p.bridge.getSessionTranscriptPage({ sessionId: session.sessionId });
      await p.bridge.getSessionTurnIndexPage({ sessionId: session.sessionId });
      await p.bridge.flushSessionTranscript!(session.sessionId);
      expect(p[engine].agent.extMethodCalls).toEqual([
        {
          method: SERVE_STATUS_EXT_METHODS.sessionTranscript,
          params: { sessionId: session.sessionId, cwd: WS_A },
        },
        {
          method: SERVE_STATUS_EXT_METHODS.sessionTurnIndex,
          params: { sessionId: session.sessionId, cwd: WS_A },
        },
        {
          method: SERVE_STATUS_EXT_METHODS.sessionTranscript,
          params: {
            sessionId: session.sessionId,
            cwd: WS_A,
            direction: 'backward',
            limit: 1,
          },
        },
      ]);
      expect(
        engine === 'managed' ? p.legacyFactory : p.managedFactory,
      ).not.toHaveBeenCalled();
    },
  );

  it.each(['getSessionTranscriptPage', 'getSessionTurnIndexPage'] as const)(
    // 【補足】所有者（managed）での読み取りが失敗したら、そのエラーをそのまま返し、legacy へフォールバックしないこと。
    'propagates a Managed owner failure from %s without falling back',
    async (method) => {
      const managed = engineChannel('managed', {
        extMethodImpl: () => {
          throw new RequestError(-32603, 'owner read failed');
        },
      });
      const p = paired({}, engineChannel('legacy'), managed);
      const session = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await expect(
        p.bridge[method]({ sessionId: session.sessionId }),
      ).rejects.toThrow('owner read failed');
      expect(managed.agent.extMethodCalls).toHaveLength(1);
      expect(p.legacyFactory).not.toHaveBeenCalled();
    },
  );

  // 【補足】稼働していない（永続化済みの）セッションの履歴読み取りは、select を呼ばずに legacy で行うことを検証する。
  it('keeps cold persisted replay reads on Legacy without selecting an engine', async () => {
    const p = paired();
    await p.bridge.getSessionTranscriptPage({ sessionId: 'cold' });
    await p.bridge.getSessionTurnIndexPage({ sessionId: 'cold' });
    expect(p.legacy.agent.extMethodCalls.map((call) => call.method)).toEqual([
      SERVE_STATUS_EXT_METHODS.sessionTranscript,
      SERVE_STATUS_EXT_METHODS.sessionTurnIndex,
    ]);
    expect(p.select).not.toHaveBeenCalled();
    expect(p.managedFactory).not.toHaveBeenCalled();
  });

  it.each(['legacy', 'managed'] as const)(
    // 【補足】一方のエンジンが長い処理（legacy ならワークスペース生成、managed なら cwd 変更）を保持している間に、
    // もう一方のエンジンで作成がタイムアウトしたとき、空になったそのチャネルだけが作り直され（新しいファクトリ呼び出し）、
    // 処理中のチャネルは殺されないことを検証する。
    'recycles an empty timed-out channel while %s holds a runtime operation',
    async (busyEngine) => {
      vi.useFakeTimers();
      const completion = deferred<Record<string, unknown>>();
      const pendingNew = deferred<NewSessionResponse>();
      const busy = engineChannel(busyEngine, {
        extMethodImpl: (method) =>
          method === SERVE_CONTROL_EXT_METHODS.workspaceGenerationStart ||
          method === SERVE_CONTROL_EXT_METHODS.sessionCd
            ? completion.promise
            : { closed: true },
      });
      const idleEngine = busyEngine === 'legacy' ? 'managed' : 'legacy';
      const idle = engineChannel(idleEngine, {
        newSessionImpl: () => pendingNew.promise,
      });
      const replacement = engineChannel(idleEngine);
      const p = paired(
        { initializeTimeoutMs: 200 },
        busyEngine === 'legacy' ? busy : idle,
        busyEngine === 'managed' ? busy : idle,
      );
      const idleFactory =
        idleEngine === 'managed' ? p.managedFactory : p.legacyFactory;
      idleFactory
        .mockResolvedValueOnce(idle.channel)
        .mockResolvedValue(replacement.channel);
      let operation: Promise<unknown> | undefined;
      try {
        if (busyEngine === 'legacy') {
          const stream = p.bridge.generateWorkspaceContent!(
            'held generation',
            new AbortController().signal,
            undefined,
          );
          operation = (async () => {
            const events = [];
            for await (const event of stream) events.push(event);
            return events;
          })();
        } else {
          const session = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
          operation = p.bridge.changeSessionCwd(session.sessionId, {
            path: WS_A,
          });
        }
        await vi.advanceTimersByTimeAsync(0);
        expect(busy.agent.extMethodCalls).toHaveLength(1);
        p.choose(idleEngine);
        const spawn = Promise.allSettled([
          p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
        ]);
        await vi.advanceTimersByTimeAsync(200);
        expect(await spawn).toMatchObject([
          { status: 'rejected', reason: { name: 'BridgeTimeoutError' } },
        ]);
        await vi.advanceTimersByTimeAsync(200);
        expect(idle.killed).toBe(true);
        expect(busy.killed).toBe(false);
        await expect(
          p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
        ).resolves.toMatchObject({
          sessionId: `${idleEngine}-1`,
        });
        expect(idleFactory).toHaveBeenCalledTimes(2);
        expect(
          p.bridge.getWorkspaceRuntimeLifecycleSnapshot!().activeWork,
        ).toBe(true);
      } finally {
        completion.resolve(
          busyEngine === 'legacy'
            ? { model: 'test', modelSource: 'main' }
            : { previousCwd: WS_A, newCwd: WS_A, warnings: [] },
        );
        await operation;
      }
    },
  );

  it.each([0, undefined])(
    // 【補足】legacy の事前起動（preheat）がまだ終わっていなくても、空になった managed チャネルは
    // アイドルタイムアウト 0（即時）/ 未指定の設定どおり回収され、preheat 中の legacy は保持されることを検証する。
    'reaps Managed while bare Legacy preheat is pending with idle timeout %s',
    async (channelIdleTimeoutMs) => {
      const startup = deferred<ReturnType<typeof engineChannel>['channel']>();
      const p = paired({ channelIdleTimeoutMs });
      const session = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
      p.legacyFactory.mockImplementation(() => startup.promise);
      const preheat = p.bridge.preheat();
      try {
        await p.bridge.closeSession(session.sessionId);
        expect(p.managed.killed).toBe(true);
        expect(
          p.bridge.getWorkspaceRuntimeLifecycleSnapshot!().activeWork,
        ).toBe(true);
      } finally {
        startup.resolve(p.legacy.channel);
        await preheat;
      }
      expect(p.legacy.killed).toBe(false);
    },
  );

  // 【補足】アイドルタイマーはエンジン（チャネル）ごとに独立しており、2 つ目のエンジンが空になっても
  // 1 つ目のタイマーが上書き・リセットされないこと（それぞれ 100ms 後に回収される）を検証する。
  it('keeps both idle timers when the second engine becomes idle', async () => {
    vi.useFakeTimers();
    const p = paired({ channelIdleTimeoutMs: 100 });
    const managed = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    p.choose('legacy');
    const legacy = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await p.bridge.closeSession(managed.sessionId);
    await vi.advanceTimersByTimeAsync(50);
    await p.bridge.closeSession(legacy.sessionId);
    await vi.advanceTimersByTimeAsync(50);
    expect(p.managed.killed).toBe(true);
    expect(p.legacy.killed).toBe(false);
    await vi.advanceTimersByTimeAsync(50);
    expect(p.legacy.killed).toBe(true);
  });

  it.each(['load', 'resume'] as const)(
    // 【補足】managed での復元が、すでに動いている legacy のアイドル期限を延長しないこと（期限どおり回収される）を検証する。
    'preserves the existing Legacy idle deadline during Managed %s',
    async (operation) => {
      vi.useFakeTimers();
      const p = paired({ channelIdleTimeoutMs: 100 });
      p.choose('legacy');
      const legacy = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await p.bridge.closeSession(legacy.sessionId);
      await vi.advanceTimersByTimeAsync(50);
      p.choose('managed');
      const request = { workspaceCwd: WS_A, sessionId: 'restored' };
      if (operation === 'load') await p.bridge.loadSession(request);
      else await p.bridge.resumeSession(request);
      await vi.advanceTimersByTimeAsync(50);
      expect(p.legacy.killed).toBe(true);
      expect(p.managed.killed).toBe(false);
    },
  );

  it.each(['load', 'resume'] as const)(
    // 【補足】選択待ちの間は legacy が保護されるが、選択が managed に決まった後は、managed の復元応答を
    // 待っている途中でも legacy の保護が外れて回収されることを検証する。
    'reclaims Legacy while the selected Managed %s response is still pending',
    async (operation) => {
      vi.useFakeTimers();
      const selection = deferred<BridgeExecutionEngine>();
      const response = deferred<ReturnType<typeof receipt>>();
      const managed = engineChannel('managed', {
        loadSessionImpl: () => response.promise,
        resumeSessionImpl: () => response.promise,
      });
      const p = paired(
        { channelIdleTimeoutMs: 100 },
        engineChannel('legacy'),
        managed,
      );
      p.choose('legacy');
      const legacy = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await p.bridge.closeSession(legacy.sessionId);
      p.select.mockImplementation(() => selection.promise);
      const restore =
        operation === 'load'
          ? p.bridge.loadSession({ workspaceCwd: WS_A, sessionId: 'pending' })
          : p.bridge.resumeSession({
              workspaceCwd: WS_A,
              sessionId: 'pending',
            });
      try {
        await vi.advanceTimersByTimeAsync(150);
        expect(p.legacy.killed).toBe(false);
        selection.resolve('managed');
        await vi.advanceTimersByTimeAsync(0);
        expect(
          managed.agent[
            operation === 'load' ? 'loadSessionCalls' : 'resumeSessionCalls'
          ],
        ).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(100);
        expect(p.legacy.killed).toBe(true);
        expect(managed.killed).toBe(false);
      } finally {
        selection.resolve('managed');
        response.resolve(receipt('managed'));
        await restore;
      }
    },
  );

  // 【補足】復元（load/resume）の遅い選択が成功・失敗・タイムアウトのいずれで終わっても、空の legacy の
  // アイドル回収が再設定されることを検証する describe。失敗時は遅れて解決した選択で managed が起動されないことも確認する。
  describe.each(['load', 'resume'] as const)(
    '%s idle settlement',
    (operation) => {
      it.each(['success', 'rejection', 'timeout'] as const)(
        'rearms Legacy idle cleanup after slow selection ends in %s',
        async (outcome) => {
          vi.useFakeTimers();
          const selection = deferred<BridgeExecutionEngine>();
          const p = paired({
            channelIdleTimeoutMs: 100,
            initializeTimeoutMs: 200,
          });
          p.choose('legacy');
          const legacy = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
          await p.bridge.closeSession(legacy.sessionId);
          p.select.mockImplementation(() => selection.promise);
          const restore =
            operation === 'load'
              ? p.bridge.loadSession({ workspaceCwd: WS_A, sessionId: 'cold' })
              : p.bridge.resumeSession({
                  workspaceCwd: WS_A,
                  sessionId: 'cold',
                });
          const result = Promise.allSettled([restore]);
          await vi.advanceTimersByTimeAsync(150);
          expect(p.legacy.killed).toBe(false);
          if (outcome === 'success') selection.resolve('managed');
          else if (outcome === 'rejection')
            selection.reject(new Error('selection failed'));
          else await vi.advanceTimersByTimeAsync(50);
          const [settled] = await result;
          expect(settled).toMatchObject(
            outcome === 'success'
              ? { status: 'fulfilled', value: { sessionId: 'cold' } }
              : {
                  status: 'rejected',
                  reason: expect.objectContaining({
                    message: expect.stringContaining(
                      outcome === 'rejection'
                        ? 'selection failed'
                        : 'timed out',
                    ),
                  }),
                },
          );
          await vi.advanceTimersByTimeAsync(100);
          expect(p.legacy.killed).toBe(true);
          if (outcome === 'success') {
            expect(p.managed.killed).toBe(false);
            await p.bridge.closeSession('cold');
            await vi.advanceTimersByTimeAsync(100);
            expect(p.managed.killed).toBe(true);
          } else {
            expect(p.managedFactory).not.toHaveBeenCalled();
            selection.resolve('managed');
            await vi.advanceTimersByTimeAsync(0);
            expect(p.managedFactory).not.toHaveBeenCalled();
          }
          expect(p.bridge.sessionCount).toBe(0);
        },
      );
    },
  );

  // 【補足】managed しか起動していない状態でも、空の managed チャネルがアイドル回収の候補になり回収できること。
  it('reclaims a Managed-only idle channel', async () => {
    const p = paired();
    const managed = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await p.bridge.closeSession(managed.sessionId);
    const candidate = p.bridge.getIdleChannelCandidate!();
    expect(candidate).toBeDefined();
    expect(await p.bridge.reclaimIdleChannel!(candidate!)).toBe(true);
    expect(p.managed.killed).toBe(true);
    expect(p.legacyFactory).not.toHaveBeenCalled();
  });

  // 【補足】shutdown 中に 2 つのエンジンの起動が並行していた場合、先に終わった起動（managed）を片付けた後も
  // shutdown は完了せず、2 つ目の起動（legacy の preheat）の決着を待ってその子も終了させることを検証する（子プロセスの取りこぼし防止）。
  it('awaits a second engine preheat during shutdown after the first startup settles', async () => {
    const legacy = engineChannel('legacy');
    const managed = engineChannel('managed');
    const first = deferred<typeof managed.channel>();
    const second = deferred<typeof legacy.channel>();
    const managedFactory = vi.fn(() => first.promise);
    const legacyFactory = vi.fn(() => second.promise);
    const bridge = makeBridge({
      sessionScope: 'thread',
      executionEngines: {
        legacy: legacyFactory,
        managed: managedFactory,
        select: () => 'managed',
      },
    });
    bridges.push(bridge);
    const spawn = Promise.allSettled([
      bridge.spawnOrAttach({ workspaceCwd: WS_A }),
    ]);
    await vi.waitFor(() => expect(managedFactory).toHaveBeenCalledOnce());
    const preheat = Promise.allSettled([bridge.preheat()]);
    await vi.waitFor(() => expect(legacyFactory).toHaveBeenCalledOnce());
    let shutdownSettled = false;
    const shutdown = bridge.shutdown().then(() => {
      shutdownSettled = true;
    });
    try {
      first.resolve(managed.channel);
      expect((await spawn)[0].status).toBe('rejected');
      expect(managed.killed).toBe(true);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(shutdownSettled).toBe(false);
      expect(legacy.killed).toBe(false);
    } finally {
      second.resolve(legacy.channel);
      expect((await preheat)[0].status).toBe('rejected');
      await shutdown;
    }
    expect(legacy.killed).toBe(true);
  });

  it.each([2, 3])(
    // 【補足】タイムアウトした作成に、後から RPC エラー（＝子側にセッションは作られていない）が返った場合は、
    // 後始末不要として予約を解放し、隔離もしない（同じチャネルで次の作成ができる）ことを検証する。
    'releases a timed-out create after a late RPC failure with capacity %i',
    async (maxSessions) => {
      vi.useFakeTimers();
      const late = deferred<NewSessionResponse>();
      const managed = engineChannel('managed', {
        newSessionImpl: (_request, agent) =>
          agent.newSessionCalls.length === 2
            ? late.promise
            : {
                sessionId: `managed-${agent.newSessionCalls.length}`,
                ...receipt('managed'),
              },
      });
      const p = paired(
        { maxSessions, initializeTimeoutMs: 30 },
        engineChannel('legacy'),
        managed,
      );
      await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await Promise.all([
        expect(p.bridge.spawnOrAttach({ workspaceCwd: WS_A })).rejects.toThrow(
          'timed out',
        ),
        vi.advanceTimersByTimeAsync(30),
      ]);
      late.reject(new Error('agent rejected newSession'));
      await vi.advanceTimersByTimeAsync(0);
      await expect(
        p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
      ).resolves.toMatchObject({ sessionId: 'managed-3' });
      expect(p.managedFactory).toHaveBeenCalledTimes(1);
      expect(p.legacyFactory).not.toHaveBeenCalled();
      expect(managed.agent.extMethodCalls).toHaveLength(0);
      expect(managed.killed).toBe(false);
    },
  );

  // 【補足】タイムアウト後に遅れて届いた正常な作成応答（'late-managed'）は sessionClose で後始末され、
  // チャネルや他のセッション（legacy・managed）は影響を受けないことを検証する。
  it('cleans a late Managed response while a Legacy session remains live', async () => {
    const late = deferred<NewSessionResponse>();
    const managed = engineChannel('managed', {
      newSessionImpl: (_request, agent) =>
        agent.newSessionCalls.length === 1
          ? { sessionId: 'managed-live', ...receipt('managed') }
          : late.promise,
    });
    const p = paired(
      { initializeTimeoutMs: 30 },
      engineChannel('legacy'),
      managed,
    );
    p.choose('legacy');
    await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    p.choose('managed');
    await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await expect(
      p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
    ).rejects.toThrow('timed out');
    expect(managed.killed).toBe(false);
    late.resolve({ sessionId: 'late-managed', ...receipt('managed') });
    await vi.waitFor(() =>
      expect(managed.agent.extMethodCalls).toContainEqual({
        method: SERVE_CONTROL_EXT_METHODS.sessionClose,
        params: expect.objectContaining({ sessionId: 'late-managed' }),
      }),
    );
    expect(managed.killed).toBe(false);
    expect(p.legacy.killed).toBe(false);
    expect(p.bridge.sessionCount).toBe(2);
  });

  // 【補足】ペア構成では session/new・load・resume の要求の `_meta` に選んだエンジン名を入れ、
  // 子に「このエンジンとして所有せよ」と伝えることを検証する（子はそれを受領印として返す）。
  it('asks the selected engine to own every creation and cold restore', async () => {
    const p = paired();
    await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await p.bridge.loadSession({
      workspaceCwd: WS_A,
      sessionId: 'persisted-managed',
    });
    p.choose('legacy');
    await p.bridge.resumeSession({
      workspaceCwd: WS_A,
      sessionId: 'persisted-legacy',
    });
    expect(p.managed.agent.newSessionCalls[0]!._meta).toMatchObject({
      [SESSION_EXECUTION_ENGINE_META_KEY]: 'managed',
    });
    expect(p.managed.agent.loadSessionCalls[0]!._meta).toMatchObject({
      [SESSION_EXECUTION_ENGINE_META_KEY]: 'managed',
    });
    expect(p.legacy.agent.resumeSessionCalls[0]!._meta).toMatchObject({
      [SESSION_EXECUTION_ENGINE_META_KEY]: 'legacy',
    });
  });

  // 【補足】逆に、従来の単一ファクトリ構成では `_meta` にエンジン名を入れない（後方互換）ことを検証する。
  it('does not ask a single-factory channel for an execution engine owner', async () => {
    const single = engineChannel('legacy');
    const bridge = makeBridge({
      sessionScope: 'thread',
      channelFactory: async () => single.channel,
    });
    bridges.push(bridge);
    await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await bridge.loadSession({ workspaceCwd: WS_A, sessionId: 'persisted' });
    await bridge.resumeSession({ workspaceCwd: WS_A, sessionId: 'resumed' });
    for (const request of [
      single.agent.newSessionCalls[0],
      single.agent.loadSessionCalls[0],
      single.agent.resumeSessionCalls[0],
    ]) {
      expect(request?._meta).not.toHaveProperty(
        SESSION_EXECUTION_ENGINE_META_KEY,
      );
    }
  });

  it.each(['spawn', 'load', 'resume'] as const)(
    // 【補足】select が失敗したら、先に予約した受け付け枠と要求 ID を解放し、同じ ID で再試行できることを検証する。
    'releases admission and the requested ID after %s selection fails',
    async (operation) => {
      const release = vi.fn();
      const p = paired({
        maxSessions: 1,
        freshSessionAdmission: () => ({ release }),
      });
      p.select.mockImplementationOnce(() => {
        throw new Error('owner unavailable');
      });
      const request = { workspaceCwd: WS_A, sessionId: 'retried' };
      await expect(
        operation === 'spawn'
          ? p.bridge.spawnOrAttach(request)
          : operation === 'load'
            ? p.bridge.loadSession(request)
            : p.bridge.resumeSession(request),
      ).rejects.toThrow('owner unavailable');
      expect(release).toHaveBeenCalledTimes(1);
      await expect(p.bridge.spawnOrAttach(request)).resolves.toMatchObject({
        sessionId: 'retried',
      });
      expect(p.managed.agent.newSessionCalls).toHaveLength(1);
      expect(p.legacyFactory).not.toHaveBeenCalled();
    },
  );

  // 【補足】要求した ID（'wanted'）と違う ID（'unexpected'）を子が返したら、作成を拒否してその違う ID を
  // 子側で閉じ、後始末後に要求 ID が解放されて再作成できることを検証する。
  it('closes a mismatched returned ID on its channel and frees the requested ID', async () => {
    const managed = engineChannel('managed', {
      newSessionImpl: (request, agent) => ({
        sessionId:
          agent.newSessionCalls.length === 1
            ? 'unexpected'
            : String(request._meta?.[REQUESTED_SESSION_ID_META_KEY]),
        ...receipt('managed'),
      }),
    });
    const p = paired({}, engineChannel('legacy'), managed);
    await expect(
      p.bridge.spawnOrAttach({ workspaceCwd: WS_A, sessionId: 'wanted' }),
    ).rejects.toThrow('invalid or already reserved session ID');
    await vi.waitFor(() =>
      expect(managed.agent.extMethodCalls).toEqual([
        {
          method: SERVE_CONTROL_EXT_METHODS.sessionClose,
          params: expect.objectContaining({ sessionId: 'unexpected' }),
        },
      ]),
    );
    await vi.waitFor(async () => {
      await expect(
        p.bridge.spawnOrAttach({ workspaceCwd: WS_A, sessionId: 'wanted' }),
      ).resolves.toMatchObject({ sessionId: 'wanted' });
    });
    expect(managed.agent.newSessionCalls).toHaveLength(2);
    expect(managed.killed).toBe(false);
    expect(p.bridge.sessionCount).toBe(1);
    expect(p.legacyFactory).not.toHaveBeenCalled();
  });

  // 【補足】受領印の無い作成を拒否した後、その要求 ID は後始末の close が確認応答されるまで予約され、
  // その間の同 ID の要求は RestoreInProgressError（awaiting_abandoned_cleanup）になることを検証する。
  it('keeps a rejected requested ID reserved until cleanup acknowledges its close', async () => {
    const closed = deferred<Record<string, unknown>>();
    const managed = engineChannel('managed', {
      newSessionImpl: () => ({ sessionId: 'rejected' }),
      extMethodImpl: () => closed.promise,
    });
    const p = paired({}, engineChannel('legacy'), managed);
    await expect(
      p.bridge.spawnOrAttach({ workspaceCwd: WS_A, sessionId: 'rejected' }),
    ).rejects.toThrow('receipt');
    await vi.waitFor(() =>
      expect(managed.agent.extMethodCalls).toHaveLength(1),
    );
    p.choose('legacy');
    const blocked = p.bridge.spawnOrAttach({
      workspaceCwd: WS_A,
      sessionId: 'rejected',
    });
    await expect(blocked).rejects.toBeInstanceOf(RestoreInProgressError);
    await expect(blocked).rejects.toMatchObject({
      reason: 'awaiting_abandoned_cleanup',
    });
    expect(p.legacyFactory).not.toHaveBeenCalled();
    closed.resolve({ closed: true });
    await vi.waitFor(async () => {
      await expect(
        p.bridge.spawnOrAttach({ workspaceCwd: WS_A, sessionId: 'rejected' }),
      ).resolves.toMatchObject({ sessionId: 'rejected' });
    });
    expect(p.legacy.agent.newSessionCalls).toHaveLength(1);
  });

  // 【補足】タイムアウト後に遅れて届いた応答の ID が制御文字入り（宛先にできない）なら後始末できないため
  // managed チャネルを隔離（BridgeChannelQuarantinedError）するが、legacy は使い続けられ、
  // managed の実行中ターンが決着した後に managed チャネルが終了することを検証する。
  it('quarantines a late unaddressable Managed response while Legacy stays usable', async () => {
    const late = deferred<NewSessionResponse>();
    const running = deferred<PromptResponse>();
    const managed = engineChannel('managed', {
      newSessionImpl: (_request, agent) =>
        agent.newSessionCalls.length === 1
          ? { sessionId: 'managed-live', ...receipt('managed') }
          : late.promise,
      promptImpl: () => running.promise,
    });
    const p = paired(
      { initializeTimeoutMs: 30 },
      engineChannel('legacy'),
      managed,
    );
    p.choose('legacy');
    const legacy = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    p.choose('managed');
    const managedLive = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const turn = p.bridge.sendPrompt(managedLive.sessionId, {
      sessionId: managedLive.sessionId,
      prompt: [{ type: 'text', text: 'still owned' }],
    });
    await expect(
      p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
    ).rejects.toThrow('timed out');
    late.resolve({ sessionId: 'late\u0001id', ...receipt('managed') });
    await new Promise<void>((resolve) => setImmediate(resolve));
    await expect(
      p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
    ).rejects.toMatchObject({
      name: 'BridgeChannelQuarantinedError',
      reason: 'new_session_cleanup_failed',
    });
    expect(managed.agent.newSessionCalls).toHaveLength(2);
    expect(managed.agent.extMethodCalls).toHaveLength(0);
    expect(managed.agent.promptCalls).toHaveLength(1);
    p.choose('legacy');
    await expect(
      p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
    ).resolves.toMatchObject({ sessionId: 'legacy-2' });
    running.resolve({ stopReason: 'end_turn' });
    await turn;
    await vi.waitFor(() => expect(managed.killed).toBe(true));
    expect(p.legacy.killed).toBe(false);
    expect(p.bridge.getSessionSummary(legacy.sessionId)).toBeDefined();
  });

  it.each(['load', 'resume'] as const)(
    // 【補足】legacy で復元したセッションは、その後既定の選択が managed に変わっても、プロンプトが legacy に届くことを検証する。
    'restores a cold Legacy %s on Legacy after the default changes',
    async (operation) => {
      const p = paired();
      await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
      p.choose('legacy');
      const request = { workspaceCwd: WS_A, sessionId: 'persisted-legacy' };
      const restored =
        operation === 'load'
          ? await p.bridge.loadSession(request)
          : await p.bridge.resumeSession(request);
      p.choose('managed');
      await p.bridge.sendPrompt(restored.sessionId, {
        sessionId: restored.sessionId,
        prompt: [{ type: 'text', text: 'hello' }],
      });
      expect(
        p.legacy.agent[
          operation === 'load' ? 'loadSessionCalls' : 'resumeSessionCalls'
        ],
      ).toEqual([
        expect.objectContaining({
          sessionId: 'persisted-legacy',
          _meta: expect.objectContaining({
            [SESSION_EXECUTION_ENGINE_META_KEY]: 'legacy',
          }),
        }),
      ]);
      expect(p.legacy.agent.promptCalls.map((call) => call.sessionId)).toEqual([
        'persisted-legacy',
      ]);
      expect(p.managed.agent.promptCalls).toHaveLength(0);
    },
  );

  // 【補足】legacy での分岐が成功すると、分岐先 ID を select に渡して legacy で復元（load/resume）し、
  // セッションが 2 つになることを検証する（managed は起動されない）。
  it('restores a successful Legacy branch on its source engine', async () => {
    const legacy = engineChannel('legacy', {
      extMethodImpl: (method) =>
        method === SERVE_CONTROL_EXT_METHODS.sessionBranch
          ? { newSessionId: 'legacy-branch' }
          : { closed: true },
    });
    const p = paired({}, legacy);
    p.choose('legacy');
    const source = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const branch = await p.bridge.branchSession(source.sessionId, {});
    expect(branch.sessionId).toBe('legacy-branch');
    expect(p.select).toHaveBeenLastCalledWith(
      expect.objectContaining({
        request: expect.objectContaining({ sessionId: 'legacy-branch' }),
      }),
    );
    expect([
      ...legacy.agent.loadSessionCalls,
      ...legacy.agent.resumeSessionCalls,
    ]).toEqual([
      expect.objectContaining({
        sessionId: 'legacy-branch',
        _meta: expect.objectContaining({
          [SESSION_EXECUTION_ENGINE_META_KEY]: 'legacy',
        }),
      }),
    ]);
    expect(p.bridge.sessionCount).toBe(2);
    expect(p.managedFactory).not.toHaveBeenCalled();
  });
});

// 【補足】隔離関連のテレメトリーイベント（名前が `channel.quarantine.` で始まるもの）だけを記録する偽の
// BridgeTelemetry を作る。named('started') などで特定イベントの属性一覧を取り出して検証に使う。
// それ以外のメソッド（スパン・コンテキスト）は渡された関数をそのまま実行するだけのダミー。
function recordQuarantineEvents(): {
  telemetry: BridgeTelemetry;
  named: (suffix: string) => Array<Record<string, unknown>>;
} {
  const events: Array<{ name: string; attributes: Record<string, unknown> }> =
    [];
  return {
    named: (suffix) =>
      events
        .filter((event) => event.name === `channel.quarantine.${suffix}`)
        .map((event) => event.attributes),
    telemetry: {
      captureContext: () => undefined,
      runWithContext: async (_captured, fn) => await fn(),
      withSpan: async (_operation, _attributes, fn) => await fn(),
      event: (name, attributes) => {
        if (name.startsWith('channel.quarantine.')) {
          events.push({ name, attributes: { ...attributes } });
        }
      },
      injectPromptContext: (request) => request,
    },
  };
}

/**
 * Let pending work run without moving fake time; `vi.waitFor` would advance
 * it and could reach an idle timeout that hides a missing retirement.
 *
 * 日本語
 * 偽の時刻を進めずに、保留中の処理を走らせる。`vi.waitFor` だと時刻が進み、アイドルタイムアウトに
 * 達してしまうことがあり、それが「退役（retirement）が起きていない」というバグを隠してしまう。
 * 【補足】advanceTimersByTimeAsync(0) を 20 回繰り返し、Promise のマイクロタスクを十分に消化させる。
 */
async function flushWithoutTime(): Promise<void> {
  for (let i = 0; i < 20; i++) await vi.advanceTimersByTimeAsync(0);
}

/** A child that reports active work, as a real `qwen --acp` child does. （実際の `qwen --acp` の子と同じく、作業状況（active work）を報告する子の initialize 応答。） */
// 【補足】initialize 応答の `_meta` でハートビート（作業保持の定期報告）対応を宣言する。これがあると
// ブリッジはセッションの activeWorkState を子の報告に基づいて判断し、close に onlyIfUnheld を付ける。
const activeWorkInitialize = () => ({
  protocolVersion: PROTOCOL_VERSION,
  agentInfo: { name: 'active-work-agent', version: '0' },
  authMethods: [],
  agentCapabilities: {},
  _meta: {
    [ACTIVE_WORK_HEARTBEAT_META_KEY]: {
      v: ACTIVE_WORK_HEARTBEAT_VERSION,
      intervalMs: ACTIVE_WORK_HEARTBEAT_INTERVAL_MS,
      categories: [...ACTIVE_WORK_HOLD_CATEGORIES],
    },
  },
});

// 【補足】子から作業状況のハートビート通知を送る（seq は単調増加の通番）。sessions[].holds が空なら
// そのセッションは何も保持していない（決着済み）、hasRunningBackgroundTasks はバックグラウンドジョブ実行中を表す。
async function reportActiveWork(
  handle: ReturnType<typeof engineChannel>,
  seq: number,
  sessions: Array<{
    sessionId: string;
    holds: Array<{ category: string; id: string }>;
    hasRunningBackgroundTasks?: boolean;
  }>,
): Promise<void> {
  await handle.agentConnection.extNotification(
    ACTIVE_WORK_NOTIFICATION_METHOD,
    { v: ACTIVE_WORK_HEARTBEAT_VERSION, seq, sessions },
  );
}

/** Lets pending work run on real timers. （実時間タイマーの下で、保留中の処理を走らせる。） */
async function settleRealTime(): Promise<void> {
  for (let i = 0; i < 5; i++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

/** Times out the next creation and lets it outlive its settlement grace. （次の作成をタイムアウトさせ、さらに決着の猶予期間も過ぎさせる。） */
// 【補足】これで作成は「放棄されたが決着していない」状態になり、チャネルは new_session_settlement_overdue として
// 隔離される。偽タイマー（vi.useFakeTimers）使用中に呼ぶ前提。
async function abandonCreationPastGrace(
  bridge: AcpSessionBridge,
  initializeTimeoutMs: number,
): Promise<void> {
  await Promise.all([
    expect(bridge.spawnOrAttach({ workspaceCwd: WS_A })).rejects.toThrow(
      'timed out',
    ),
    vi.advanceTimersByTimeAsync(initializeTimeoutMs),
  ]);
  await vi.advanceTimersByTimeAsync(initializeTimeoutMs);
}

// 【補足】sendPrompt に渡すテキスト 1 件のプロンプト要求を作る短縮ヘルパー。
const prompt = (sessionId: string, text: string) => ({
  sessionId,
  prompt: [{ type: 'text' as const, text }],
});

// 【補足】隔離（quarantine）からの回復を検証する describe。隔離の流れ:
//   1. 作成/復元の後始末失敗・決着遅延などで、チャネルが新規作業（新セッション・新ターン・サイド要求）を拒否し始める
//   2. 決着済み（何も保持していない）セッションはすぐ閉じ、実行中の作業はそのまま決着を待つ（排出 = drain）
//   3. 全セッションが閉じれば期限前でもチャネルを退役させる。期限（quarantineDrainTimeoutMs）に達したら
//      実行中のターンを cancel して子を終了させる
//   4. 子のプロセスツリーの解放が確認できるまで、そのエンジンは新規セッションを受け付けない
describe('paired quarantine recovery', () => {
  // 【補足】作成が決着遅延（new_session_settlement_overdue）で隔離されると、新しいプロンプト・他セッションからの
  // メッセージによるターン開始・新規作成が拒否される一方、実行中のターンとサイド質問は決着まで続けられること、
  // 隔離前にキューに入っていたプロンプトも開始されず拒否されること、全部決着したらチャネルが終了することを検証する。
  it('refuses new turns on a quarantined channel while its running turn settles', async () => {
    vi.useFakeTimers();
    const abandoned = deferred<NewSessionResponse>();
    const running = deferred<PromptResponse>();
    const answer = deferred<Record<string, unknown>>();
    const managed = engineChannel('managed', {
      newSessionImpl: (_request, agent) =>
        agent.newSessionCalls.length === 3
          ? abandoned.promise
          : {
              sessionId: `managed-${agent.newSessionCalls.length}`,
              ...receipt('managed'),
            },
      promptImpl: () => running.promise,
      extMethodImpl: (method) =>
        method === SERVE_CONTROL_EXT_METHODS.sessionBtw
          ? answer.promise
          : method === SERVE_CONTROL_EXT_METHODS.sessionClose
            ? { closed: true }
            : {},
    });
    const quarantine = recordQuarantineEvents();
    const p = paired(
      { initializeTimeoutMs: 30, telemetry: quarantine.telemetry },
      engineChannel('legacy'),
      managed,
    );
    const waiting = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const busy = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    // Answering a side question, so not settled, but not running a turn.
    // サイド質問に回答中なので決着してはいないが、ターンを実行しているわけでもない。
    const side = p.bridge.generateSessionBtw(waiting.sessionId, 'side');
    const turn = p.bridge.sendPrompt(
      busy.sessionId,
      prompt(busy.sessionId, 'running'),
    );
    const queued = p.bridge
      .sendPrompt(busy.sessionId, prompt(busy.sessionId, 'queued'))
      .catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(0);
    expect(managed.agent.promptCalls).toHaveLength(1);

    await abandonCreationPastGrace(p.bridge, 30);

    expect(quarantine.named('started')).toEqual([
      expect.objectContaining({
        'qwen-code.daemon.acp_channel.execution_engine': 'managed',
        'qwen-code.daemon.acp_channel.quarantine_reason':
          'new_session_settlement_overdue',
      }),
    ]);
    expect(promptRefusal(p.bridge, waiting.sessionId, 'refused')).toMatchObject(
      {
        name: 'BridgeChannelQuarantinedError',
        reason: 'new_session_settlement_overdue',
        message: expect.stringContaining('new prompts'),
      },
    );
    // A message from another session is new input, not work settling.
    // 他セッションからのメッセージは新しい入力であり、作業の決着ではない（だから受け付けない）。
    await expect(
      managed.agentConnection.extMethod('_qwencode/start_turn', {
        sessionId: waiting.sessionId,
        source: 'background_notification',
        turnId: 'peer-1',
        taskId: 'message-1',
        kind: 'peer',
        startedAt: 1000,
      }),
    ).resolves.toEqual({ accepted: false });
    await expect(
      p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
    ).rejects.toMatchObject({ reason: 'new_session_settlement_overdue' });
    p.choose('legacy');
    const legacy = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await expect(
      p.bridge.sendPrompt(legacy.sessionId, prompt(legacy.sessionId, 'hi')),
    ).resolves.toMatchObject({ stopReason: 'end_turn' });

    running.resolve({ stopReason: 'end_turn' });
    await expect(turn).resolves.toMatchObject({ stopReason: 'end_turn' });
    // Queued before the quarantine, but still a new turn when it comes up.
    // 隔離前にキューに入っていても、順番が来たときには新しいターンになるので拒否される。
    expect(await queued).toMatchObject({
      reason: 'new_session_settlement_overdue',
    });
    expect(managed.agent.promptCalls).toHaveLength(1);
    // Once settled the session is closed; the other one waits for its side
    // question, and the channel retires when both are gone.
    //
    // 日本語
    // 決着したセッションは閉じられる。もう一方はサイド質問の回答を待ち、両方が無くなったらチャネルは退役する。
    await flushWithoutTime();
    expect(() => p.bridge.getSessionSummary(busy.sessionId)).toThrow(
      SessionNotFoundError,
    );
    expect(p.bridge.getSessionSummary(waiting.sessionId)).toBeDefined();
    expect(managed.killed).toBe(false);
    answer.resolve({ sessionId: waiting.sessionId, answer: 'done' });
    await expect(side).resolves.toMatchObject({ answer: 'done' });
    await flushWithoutTime();
    expect(managed.killed).toBe(true);
    expect(p.legacy.killed).toBe(false);
  });

  it.each([true, false])(
    'retires the channel for an overdue settlement even after it clears (close answered: %s)',
    async (answersClose) => {
      // 【補足】復元の決着遅延（restore_settlement_overdue）で隔離されたチャネルは、遅れていた復元が後で決着しても
      // 隔離が解除されず（解除できるのはワークスペース変更の確認応答だけ）、最後のセッションが決着したら退役すること、
      // 子が close に応答しない場合も close のタイムアウト（ACTIVE_WORK_CLOSE_TIMEOUT_MS）内に退役することを検証する。
      vi.useFakeTimers();
      const lateRestore = deferred<ReturnType<typeof receipt>>();
      const running = deferred<PromptResponse>();
      // Without an answer to the drain's close of the busy session, only the
      // bounded close can retire the channel.
      //
      // 日本語
      // 排出（drain）が送る busy セッションの close に応答が無い場合、チャネルを退役させられるのは
      // 時間制限付きの close（のタイムアウト）だけになる。
      const managed = engineChannel('managed', {
        loadSessionImpl: () => lateRestore.promise,
        promptImpl: () => running.promise,
        extMethodImpl: (method, params) =>
          !answersClose &&
          method === SERVE_CONTROL_EXT_METHODS.sessionClose &&
          params['sessionId'] === 'managed-2'
            ? new Promise(() => {})
            : { closed: true },
      });
      const replacement = engineChannel('managed');
      const quarantine = recordQuarantineEvents();
      const p = paired(
        {
          sessionRestoreTimeoutMs: 40,
          quarantineDrainTimeoutMs: 60_000,
          telemetry: quarantine.telemetry,
        },
        engineChannel('legacy'),
        managed,
      );
      p.managedFactory
        .mockResolvedValueOnce(managed.channel)
        .mockResolvedValue(replacement.channel);
      const idle = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const busy = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const turn = p.bridge.sendPrompt(
        busy.sessionId,
        prompt(busy.sessionId, 'running'),
      );
      await vi.advanceTimersByTimeAsync(0);
      const restore = p.bridge
        .loadSession({ workspaceCwd: WS_A, sessionId: 'slow' })
        .catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(40);
      expect(await restore).toMatchObject({
        name: 'SessionRestoreTimeoutError',
      });
      await vi.advanceTimersByTimeAsync(40);
      await flushWithoutTime();

      expect(quarantine.named('started')).toEqual([
        expect.objectContaining({
          'qwen-code.daemon.acp_channel.quarantine_reason':
            'restore_settlement_overdue',
        }),
      ]);
      // Only an acknowledged workspace change (B2b) may end a quarantine early,
      // so the idle session is closed at once...
      //
      // 日本語
      // 隔離を早期に終わらせられるのは確認応答されたワークスペース変更（B2b）だけなので、
      // アイドルのセッションは即座に閉じられる……
      expect(() => p.bridge.getSessionSummary(idle.sessionId)).toThrow(
        SessionNotFoundError,
      );
      // ...and when the late restore settles and is cleaned up, the channel
      // stays quarantined.
      // ……そして遅れていた復元が決着して後始末されても、チャネルは隔離されたままになる。
      lateRestore.resolve(receipt('managed'));
      await flushWithoutTime();
      expect(managed.agent.extMethodCalls).toContainEqual({
        method: SERVE_CONTROL_EXT_METHODS.sessionClose,
        params: expect.objectContaining({ sessionId: 'slow' }),
      });
      expect(promptRefusal(p.bridge, busy.sessionId, 'more')).toMatchObject({
        reason: 'restore_settlement_overdue',
        message: expect.stringContaining('did not settle in time'),
      });
      expect(managed.killed).toBe(false);
      // A workspace runtime stop waits for the retiring channel.
      // ワークスペースのランタイム停止は、退役中のチャネルを待つ（blockedReasons に 'stopping'）。
      expect(p.bridge.getRuntimeStopSnapshot!().blockedReasons).toContain(
        'stopping',
      );

      // Once the last session settles, the drained channel retires at once;
      // its close is still bounded, so a child that never answers it is
      // retired within the close budget rather than at the deadline.
      //
      // 日本語
      // 最後のセッションが決着すると、排出を終えたチャネルは即座に退役する。その close にも時間制限が
      // あるので、応答しない子でも排出期限ではなく close の予算時間内に退役させられる。
      running.resolve({ stopReason: 'end_turn' });
      await turn;
      await flushWithoutTime();
      if (!answersClose) {
        expect(managed.killed).toBe(false);
        await vi.advanceTimersByTimeAsync(ACTIVE_WORK_CLOSE_TIMEOUT_MS);
        await flushWithoutTime();
      }
      expect(managed.killed).toBe(true);
      expect(quarantine.named('deadline')).toEqual([]);
      expect(quarantine.named('ended')).toHaveLength(1);
      await expect(
        p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
      ).resolves.toMatchObject({ sessionId: 'managed-1' });
      expect(p.managedFactory).toHaveBeenCalledTimes(2);
    },
  );

  it.each(['legacy', 'managed'] as const)(
    'closes settled %s sessions and retires the drained channel before its deadline',
    async (engine) => {
      // 【補足】隔離されたチャネルで、決着済みセッションはクライアントが接続していても 'channel_quarantined' 理由で閉じられ、
      // 実行中のセッションは決着を待つこと、閉じたセッションはチャネルが生きている間は復元できず、もう一方のエンジンは
      // 使い続けられること、プロセスツリーが解放されて初めてエンジンが再び開き、新しいチャネルで復元できることを検証する。
      const other = engine === 'legacy' ? 'managed' : 'legacy';
      const running = deferred<PromptResponse>();
      const released = deferred<void>();
      const quarantined = engineChannel(engine, {
        newSessionImpl: (_request, agent) => ({
          sessionId:
            agent.newSessionCalls.length === 3
              ? ''
              : `${engine}-${agent.newSessionCalls.length}`,
          ...receipt(engine),
        }),
        promptImpl: () => running.promise,
      });
      const replacement = engineChannel(engine);
      const p =
        engine === 'legacy'
          ? paired({}, quarantined, engineChannel('managed'))
          : paired({}, engineChannel('legacy'), quarantined);
      const factory = engine === 'legacy' ? p.legacyFactory : p.managedFactory;
      factory
        .mockResolvedValueOnce({
          ...quarantined.channel,
          registryReleased: released.promise,
        })
        .mockResolvedValue(replacement.channel);
      p.choose(engine);
      const idle = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const busy = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const abort = new AbortController();
      const idleEvents: string[] = [];
      const collecting = (async () => {
        for await (const event of p.bridge.subscribeEvents(idle.sessionId, {
          signal: abort.signal,
        })) {
          if (event.type === 'session_closed') {
            idleEvents.push((event.data as { reason: string }).reason);
          }
        }
      })();
      const turn = p.bridge.sendPrompt(
        busy.sessionId,
        prompt(busy.sessionId, 'running'),
      );
      await vi.waitFor(() =>
        expect(quarantined.agent.promptCalls).toHaveLength(1),
      );

      await expect(
        p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
      ).rejects.toThrow('invalid');

      // The settled session closes although a client is attached; the
      // running one is left to settle.
      // 決着済みのセッションはクライアントが接続中でも閉じられ、実行中のものは決着するまで残される。
      await vi.waitFor(() =>
        expect(idleEvents).toEqual(['channel_quarantined']),
      );
      expect(() => p.bridge.getSessionSummary(idle.sessionId)).toThrow(
        SessionNotFoundError,
      );
      expect(p.bridge.getSessionSummary(busy.sessionId)).toBeDefined();
      expect(quarantined.killed).toBe(false);
      // The closed session cannot come back while its channel still runs,
      // and the other engine keeps working.
      // 閉じたセッションは、そのチャネルがまだ動いている間は戻って来られず、もう一方のエンジンは動き続ける。
      await expect(
        p.bridge.loadSession({ workspaceCwd: WS_A, sessionId: idle.sessionId }),
      ).rejects.toMatchObject({ reason: 'new_session_cleanup_failed' });
      p.choose(other);
      await expect(
        p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
      ).resolves.toMatchObject({ sessionId: `${other}-1` });
      p.choose(engine);

      running.resolve({ stopReason: 'end_turn' });
      await expect(turn).resolves.toMatchObject({ stopReason: 'end_turn' });
      await vi.waitFor(() => expect(quarantined.killed).toBe(true));
      await vi.waitFor(() =>
        expect(() => p.bridge.getSessionSummary(busy.sessionId)).toThrow(
          SessionNotFoundError,
        ),
      );
      abort.abort();
      await collecting;
      // The root exited, but the engine opens only once the process tree is
      // released, and a runtime stop waits for it too.
      // ルートプロセスは終了したが、エンジンが再び開くのはプロセスツリーが解放されてからで、ランタイム停止もそれを待つ。
      await expect(
        p.bridge.loadSession({ workspaceCwd: WS_A, sessionId: idle.sessionId }),
      ).rejects.toMatchObject({ reason: 'new_session_cleanup_failed' });
      expect(factory).toHaveBeenCalledTimes(1);
      expect(p.bridge.getRuntimeStopSnapshot!().blockedReasons).toContain(
        'stopping',
      );

      released.resolve();
      await vi.waitFor(async () =>
        expect(
          await p.bridge.loadSession({
            workspaceCwd: WS_A,
            sessionId: idle.sessionId,
          }),
        ).toMatchObject({ sessionId: idle.sessionId }),
      );
      expect(p.select).toHaveBeenLastCalledWith(
        expect.objectContaining({ operation: 'load' }),
      );
      expect(factory).toHaveBeenCalledTimes(2);
      expect(replacement.agent.loadSessionCalls).toEqual([
        expect.objectContaining({ sessionId: idle.sessionId }),
      ]);
    },
  );

  // 【補足】排出期限（1 秒）に達すると実行中ターンを cancel して子を終了（kill → killSync）させるが、
  // 期限は「終了」ではないので、子が実際に終了するまでセッション・ID・受け付け枠・エンジンは保持されること、
  // 終了処理開始から 15 秒（QUARANTINE_EXIT_CHECK_FLOOR_MS）経っても消えなければ channel_exit_unverified になること、
  // ルートの終了でセッションが消え、プロセスツリー解放でエンジンが再び開くことを検証する。
  it('terminates at the deadline and holds the engine until the process is gone', async () => {
    vi.useFakeTimers();
    const running = deferred<PromptResponse>();
    const managed = engineChannel('managed', {
      newSessionImpl: (_request, agent) => ({
        sessionId:
          agent.newSessionCalls.length === 2
            ? ''
            : `managed-${agent.newSessionCalls.length}`,
        ...receipt('managed'),
      }),
      promptImpl: () => running.promise,
    });
    // A child that survives both termination steps; only `crash()` ends it,
    // and its process tree is released later still.
    //
    // 日本語
    // 2 段階の終了処理（kill と killSync）のどちらでも死なない子。終わらせられるのは `crash()` だけで、
    // そのプロセスツリーの解放はさらに後になる。
    const kill = vi.fn(() => new Promise<void>(() => {}));
    const killSync = vi.fn();
    const released = deferred<void>();
    const replacement = engineChannel('managed');
    const quarantine = recordQuarantineEvents();
    // One release per admitted creation; the creation whose cleanup failed
    // keeps its admission until its channel is gone.
    //
    // 日本語
    // 受け付けた作成ごとに解放関数を 1 つ用意する。後始末に失敗した作成は、チャネルが無くなるまで受け付け枠を保持し続ける。
    const reservations: Array<ReturnType<typeof vi.fn>> = [];
    const removed: string[] = [];
    const p = paired(
      {
        initializeTimeoutMs: 100,
        quarantineDrainTimeoutMs: 1_000,
        telemetry: quarantine.telemetry,
        freshSessionAdmission: () => {
          const release = vi.fn();
          reservations.push(release);
          return { release };
        },
        sessionLifecycle: (event) => {
          if (event.type === 'removed') removed.push(event.sessionId);
        },
      },
      engineChannel('legacy'),
      managed,
    );
    p.managedFactory
      .mockResolvedValueOnce({
        ...managed.channel,
        kill,
        killSync,
        registryReleased: released.promise,
      })
      .mockResolvedValue(replacement.channel);
    try {
      const busy = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const turn = p.bridge
        .sendPrompt(busy.sessionId, prompt(busy.sessionId, 'long'))
        .then(
          () => 'settled',
          () => 'failed',
        );
      await vi.advanceTimersByTimeAsync(0);
      await expect(
        p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
      ).rejects.toThrow('invalid');
      expect(reservations).toHaveLength(2);
      const cleanupAdmission = reservations[1]!;

      // Activity on the channel does not move the deadline.
      // チャネル上で活動があっても期限は動かない（延長されない）。
      await vi.advanceTimersByTimeAsync(900);
      await managed.agentConnection.sessionUpdate({
        sessionId: busy.sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'still working' },
        },
      });
      expect(promptRefusal(p.bridge, busy.sessionId, 'more')).toMatchObject({
        reason: 'new_session_cleanup_failed',
      });
      expect(kill).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(100);

      expect(quarantine.named('deadline')).toEqual([
        expect.objectContaining({
          'qwen-code.daemon.acp_channel.unsettled_session_count': 1,
        }),
      ]);
      expect(managed.agent.cancelCalls).toContainEqual(
        expect.objectContaining({ sessionId: busy.sessionId }),
      );
      expect(kill).toHaveBeenCalledTimes(1);
      // The deadline is not an exit: the session, its ID and the engine stay
      // held, and nothing is released.
      // 期限到達は終了ではない: セッション・その ID・エンジンは保持されたままで、何も解放されない。
      expect(p.bridge.getSessionSummary(busy.sessionId)).toBeDefined();
      expect(cleanupAdmission).not.toHaveBeenCalled();
      expect(removed).toEqual([]);
      await expect(
        p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
      ).rejects.toMatchObject({ reason: 'new_session_cleanup_failed' });
      await vi.advanceTimersByTimeAsync(100);
      expect(killSync).toHaveBeenCalled();
      // Counted from the start of termination, and not before the registry
      // had its own termination window, however short the initialize budget.
      //
      // 日本語
      // （消滅確認の期限は）終了処理の開始から数え、initialize の予算がどれほど短くても、
      // プロセスレジストリ自身の終了猶予が過ぎる前には判定しない。
      // 【補足】100ms（終了開始〜killSync）+ 14,800ms + 100ms ≒ 15 秒の下限で exit_unverified になる。
      await vi.advanceTimersByTimeAsync(14_800);
      expect(quarantine.named('exit_unverified')).toEqual([]);
      await vi.advanceTimersByTimeAsync(100);

      expect(quarantine.named('exit_unverified')).toHaveLength(1);
      await expect(
        p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
      ).rejects.toMatchObject({
        reason: 'channel_exit_unverified',
        message: expect.stringContaining('operator action may be required'),
      });
      expect(p.managedFactory).toHaveBeenCalledTimes(1);
      expect(p.bridge.getSessionSummary(busy.sessionId)).toBeDefined();
      expect(cleanupAdmission).not.toHaveBeenCalled();
      expect(removed).toEqual([]);
      p.choose('legacy');
      await expect(
        p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
      ).resolves.toMatchObject({ sessionId: 'legacy-1' });
      p.choose('managed');

      // The root's exit ends the channel and its sessions...
      // ルートプロセスの終了で、チャネルとそのセッションは終わる……
      managed.crash();
      await vi.advanceTimersByTimeAsync(0);
      expect(await turn).toBe('failed');
      expect(() => p.bridge.getSessionSummary(busy.sessionId)).toThrow(
        SessionNotFoundError,
      );
      expect(cleanupAdmission).toHaveBeenCalledTimes(1);
      expect(removed).toEqual([busy.sessionId]);
      // ...but only the released process tree frees the engine.
      // ……だがエンジンを解放するのは、プロセスツリーの解放だけである。
      await expect(
        p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
      ).rejects.toMatchObject({ reason: 'channel_exit_unverified' });
      expect(quarantine.named('ended')).toEqual([]);
      released.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(quarantine.named('ended')).toEqual([
        expect.objectContaining({
          'qwen-code.daemon.acp_channel.quarantine_exit_unverified': true,
        }),
      ]);
      await expect(
        p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
      ).resolves.toMatchObject({ sessionId: 'managed-1' });
      expect(p.managedFactory).toHaveBeenCalledTimes(2);
    } finally {
      managed.crash();
      released.resolve();
    }
  });

  // 【補足】隔離中はターン途中のメッセージ（enqueueMidTurnMessage）を同期的に拒否し、隔離前に入っていた
  // メッセージは実行できないので、黙って捨てずに 'pending_prompt_completed'（state: removed）イベントで
  // キュー表示から取り除くことを検証する。
  it('refuses mid-turn input on a quarantined channel and clears what can no longer run', async () => {
    const running = deferred<PromptResponse>();
    const managed = engineChannel('managed', {
      newSessionImpl: (_request, agent) => ({
        sessionId:
          agent.newSessionCalls.length === 2
            ? ''
            : `managed-${agent.newSessionCalls.length}`,
        ...receipt('managed'),
      }),
      promptImpl: () => running.promise,
    });
    const p = paired({}, engineChannel('legacy'), managed);
    const busy = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const abort = new AbortController();
    const removedFromQueue: string[] = [];
    const collecting = (async () => {
      for await (const event of p.bridge.subscribeEvents(busy.sessionId, {
        signal: abort.signal,
      })) {
        const data = event.data as { promptId?: string; state?: string };
        if (event.type === 'pending_prompt_completed' && data.promptId) {
          removedFromQueue.push(`${data.promptId}:${data.state}`);
        }
      }
    })();
    const turn = p.bridge.sendPrompt(
      busy.sessionId,
      prompt(busy.sessionId, 'running'),
    );
    await vi.waitFor(() => expect(managed.agent.promptCalls).toHaveLength(1));
    // Queued before the quarantine; the running turn never drains it.
    // 隔離前にキューに入ったもの。実行中のターンはこれを取り込まない。
    expect(
      p.bridge.enqueueMidTurnMessage(
        busy.sessionId,
        'follow up',
        { clientId: busy.clientId },
        'queued-early',
      ),
    ).toEqual({ accepted: true, messageId: 'queued-early' });

    await expect(
      p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
    ).rejects.toThrow('invalid');

    expect(
      refusal(() =>
        p.bridge.enqueueMidTurnMessage(busy.sessionId, 'more', {
          clientId: busy.clientId,
        }),
      ),
    ).toMatchObject({
      name: 'BridgeChannelQuarantinedError',
      reason: 'new_session_cleanup_failed',
    });
    running.resolve({ stopReason: 'end_turn' });
    await turn;
    // The undrained message cannot start a turn, so it leaves the queue view
    // instead of being dropped silently.
    // 取り込まれなかったメッセージはターンを開始できないので、黙って捨てられる代わりにキュー表示から外される。
    await vi.waitFor(() =>
      expect(removedFromQueue).toEqual(['queued-early:removed']),
    );
    expect(managed.agent.promptCalls).toHaveLength(1);
    await vi.waitFor(() => expect(managed.killed).toBe(true));
    abort.abort();
    await collecting;
  });

  // 【補足】隔離中は、進行中のサイド質問（BTW）が終わるまでセッションを閉じずに待つ一方、新しいサイド要求
  // （要約 recap・BTW・生成・フォーク・ワークフローの再実行・ゴールの作成/再開）はすべて拒否すること、
  // 作業を止める操作（一時停止 pause）は許可されることを検証する。
  it('waits for side requests before closing a session and refuses new ones', async () => {
    const answer = deferred<Record<string, unknown>>();
    const managed = engineChannel('managed', {
      newSessionImpl: (_request, agent) => ({
        sessionId:
          agent.newSessionCalls.length === 2
            ? ''
            : `managed-${agent.newSessionCalls.length}`,
        ...receipt('managed'),
      }),
      extMethodImpl: (method) =>
        method === SERVE_CONTROL_EXT_METHODS.sessionBtw
          ? answer.promise
          : method === SERVE_CONTROL_EXT_METHODS.sessionClose
            ? { closed: true }
            : {},
    });
    const p = paired({}, engineChannel('legacy'), managed);
    const session = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const btw = p.bridge.generateSessionBtw(session.sessionId, 'side question');
    await vi.waitFor(() =>
      expect(managed.agent.extMethodCalls.map((call) => call.method)).toEqual([
        SERVE_CONTROL_EXT_METHODS.sessionBtw,
      ]),
    );

    await expect(
      p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
    ).rejects.toThrow('invalid');

    const refused = { reason: 'new_session_cleanup_failed' };
    await expect(
      p.bridge.generateSessionRecap(session.sessionId),
    ).rejects.toMatchObject(refused);
    await expect(
      p.bridge.generateSessionBtw(session.sessionId, 'another'),
    ).rejects.toMatchObject(refused);
    expect(
      refusal(() =>
        p.bridge.generateSessionContent!(
          session.sessionId,
          'generate',
          new AbortController().signal,
        ),
      ),
    ).toMatchObject(refused);
    await expect(
      p.bridge.launchSessionForkAgent(session.sessionId, 'fork'),
    ).rejects.toMatchObject(refused);
    for (const action of ['rerun', 'run-saved'] as const) {
      await expect(
        p.bridge.controlSessionWorkflowTask(session.sessionId, 'wf-1', action),
      ).rejects.toMatchObject(refused);
    }
    await expect(
      p.bridge.controlSessionGoal(session.sessionId, {
        action: 'create',
        objective: 'more work',
      }),
    ).rejects.toMatchObject(refused);
    await expect(
      p.bridge.controlSessionGoal(session.sessionId, {
        action: 'resume',
        expectedGoalId: 'goal-1',
        expectedRevision: 1,
      }),
    ).rejects.toMatchObject(refused);
    // Stopping work is still allowed.
    // 作業を止める操作は引き続き許可される。
    await expect(
      p.bridge.controlSessionWorkflowTask(session.sessionId, 'wf-1', 'pause'),
    ).resolves.toBeDefined();
    await expect(
      p.bridge.controlSessionGoal(session.sessionId, {
        action: 'pause',
        expectedGoalId: 'goal-1',
        expectedRevision: 1,
      }),
    ).resolves.toBeDefined();
    expect(managed.agent.extMethodCalls.map((call) => call.method)).toEqual([
      SERVE_CONTROL_EXT_METHODS.sessionBtw,
      SERVE_CONTROL_EXT_METHODS.sessionWorkflowTaskAction,
      SERVE_CONTROL_EXT_METHODS.sessionGoalControl,
    ]);
    expect(p.bridge.getSessionSummary(session.sessionId)).toBeDefined();
    expect(managed.killed).toBe(false);
    answer.resolve({ sessionId: session.sessionId, answer: 'yes' });
    await expect(btw).resolves.toMatchObject({ answer: 'yes' });
    await vi.waitFor(() => expect(managed.killed).toBe(true));
  });

  it.each(['generateSessionContent', 'generateSessionBtwStream'] as const)(
    'keeps a session while %s runs',
    async (method) => {
      // 【補足】隔離前から走っている生成ストリームは、完了するまでセッションを閉じずに残し、完了後にチャネルが終了することを検証する。
      const generated = deferred<Record<string, unknown>>();
      const managed = engineChannel('managed', {
        newSessionImpl: (_request, agent) => ({
          sessionId:
            agent.newSessionCalls.length === 2
              ? ''
              : `managed-${agent.newSessionCalls.length}`,
          ...receipt('managed'),
        }),
        extMethodImpl: (method) =>
          method === SERVE_CONTROL_EXT_METHODS.sessionGenerationStart
            ? generated.promise
            : method === SERVE_CONTROL_EXT_METHODS.sessionClose
              ? { closed: true }
              : {},
      });
      const p = paired({}, engineChannel('legacy'), managed);
      const session = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const stream = p.bridge[method]!(
        session.sessionId,
        'generate',
        new AbortController().signal,
      );
      await vi.waitFor(() =>
        expect(managed.agent.extMethodCalls).toHaveLength(1),
      );
      await expect(
        p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
      ).rejects.toThrow('invalid');
      expect(p.bridge.getSessionSummary(session.sessionId)).toBeDefined();

      generated.resolve({ model: 'test', modelSource: 'main' });
      const events: string[] = [];
      for await (const event of stream) events.push(event.type);
      expect(events).toEqual(['done']);
      await vi.waitFor(() => expect(managed.killed).toBe(true));
    },
  );

  // 【補足】隔離中でも、バックグラウンドジョブの完了報告ターン（background_notification）は受け付けて作業を
  // 決着させる（拒否すると子の中に溜まり続けるだけなので）。ただしそれでチャネルが再び開くことはなく、
  // 子が何も保持しなくなったら（ハートビートの holds が空）セッションを閉じて期限前に退役することを検証する。
  it('lets background jobs that finish during a quarantine settle', async () => {
    const managed = engineChannel('managed', {
      initializeImpl: () => activeWorkInitialize(),
      newSessionImpl: (_request, agent) => ({
        sessionId:
          agent.newSessionCalls.length === 2
            ? ''
            : `managed-${agent.newSessionCalls.length}`,
        ...receipt('managed'),
      }),
    });
    const p = paired({}, engineChannel('legacy'), managed);
    const session = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const sessionId = session.sessionId;
    const report = (turnId: string, fields: Record<string, unknown>) =>
      managed.agentConnection.extMethod('_qwencode/start_turn', {
        sessionId,
        source: 'background_notification',
        turnId,
        startedAt: Date.now(),
        ...fields,
      });
    const endReport = (turnId: string) =>
      managed.agentConnection.extNotification('_qwencode/end_turn', {
        sessionId,
        reason: 'end_turn',
        source: 'background_notification',
        turnId,
      });
    await p.bridge.sendPrompt(
      sessionId,
      prompt(sessionId, 'start a job'),
      undefined,
      { promptId: 'user-1' },
    );
    // The turn left a background shell running.
    // ターンはバックグラウンドのシェルを実行したまま終わった。
    await reportActiveWork(managed, 1, [
      {
        sessionId,
        holds: [{ category: 'shell', id: 'background-shells' }],
        hasRunningBackgroundTasks: true,
      },
    ]);
    await expect(
      p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
    ).rejects.toThrow('invalid');
    await settleRealTime();
    expect(p.bridge.getSessionSummary(sessionId)).toBeDefined();

    // The job finishes and its report is admitted, so the work can settle.
    // ジョブが終わり、その報告は受け付けられるので、作業は決着できる。
    await expect(
      report('notification-1', {
        taskId: 'shell-1',
        kind: 'shell',
        sourceTurnId: 'user-1',
      }),
    ).resolves.toEqual({ accepted: true });
    // That turn started more work.
    // そのターンはさらに作業を始めた。
    await reportActiveWork(managed, 2, [
      {
        sessionId,
        holds: [{ category: 'agent', id: 'agent-1' }],
        hasRunningBackgroundTasks: true,
      },
    ]);
    await endReport('notification-1');
    // An admitted report does not reopen the channel.
    // 報告を受け付けても、チャネルが再び開くわけではない。
    await expect(
      p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
    ).rejects.toMatchObject({ reason: 'new_session_cleanup_failed' });
    expect(promptRefusal(p.bridge, sessionId, 'more')).toMatchObject({
      reason: 'new_session_cleanup_failed',
    });

    // Refusing a report would only keep it queued and held in the child, so
    // reports of work an admitted turn started, or that name no turn, are
    // admitted too; the drain deadline bounds them.
    //
    // 日本語
    // 報告を拒否しても、それが子の中でキューに残り保持され続けるだけなので、受け付けたターンが始めた作業の報告や、
    // どのターンも名乗らない報告も受け付ける。それらに上限を与えるのは排出期限である。
    for (const [turnId, fields] of [
      [
        'notification-2',
        { taskId: 'agent-1', kind: 'agent', sourceTurnId: 'notification-1' },
      ],
      ['notification-3', { taskId: 'monitor-1', kind: 'monitor' }],
      ['notification-4', { taskId: 'agent-2', kind: 'agent' }],
    ] as const) {
      await expect(report(turnId, fields)).resolves.toEqual({
        accepted: true,
      });
      await endReport(turnId);
    }
    await settleRealTime();
    expect(managed.killed).toBe(false);

    // Once the child holds nothing, the session closes and the channel
    // retires long before its deadline.
    // 子が何も保持しなくなれば、セッションは閉じられ、チャネルは期限よりずっと前に退役する。
    await reportActiveWork(managed, 3, [
      { sessionId, holds: [], hasRunningBackgroundTasks: false },
    ]);
    await vi.waitFor(() => expect(managed.killed).toBe(true));
  });

  // 【補足】隔離されたチャネルの終了処理が始まった（期限到達で kill が呼ばれた）後は、バックグラウンド通知ターンも
  // 受け付けない（accepted:false）ことを検証する。
  it('admits no background turn once a quarantined channel starts terminating', async () => {
    vi.useFakeTimers();
    const managed = engineChannel('managed', {
      newSessionImpl: (_request, agent) => ({
        sessionId:
          agent.newSessionCalls.length === 2
            ? ''
            : `managed-${agent.newSessionCalls.length}`,
        ...receipt('managed'),
      }),
      // The child refuses to close the settled session, so it stays.
      // 子は決着済みセッションの close を拒否するので、セッションは残り続ける。
      extMethodImpl: (method) => {
        if (method === SERVE_CONTROL_EXT_METHODS.sessionClose) {
          throw new RequestError(-32600, 'close refused');
        }
        return {};
      },
    });
    // The kill never returns, so the channel stays alive while it terminates.
    // kill が返らないので、チャネルは終了処理中のまま生き続ける。
    const kill = vi.fn(() => new Promise<void>(() => {}));
    const p = paired(
      { initializeTimeoutMs: 100, quarantineDrainTimeoutMs: 1_000 },
      engineChannel('legacy'),
      managed,
    );
    p.managedFactory.mockResolvedValueOnce({
      ...managed.channel,
      kill,
      killSync: vi.fn(),
    });
    try {
      const { sessionId } = await p.bridge.spawnOrAttach({
        workspaceCwd: WS_A,
      });
      await expect(
        p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
      ).rejects.toThrow('invalid');
      await flushWithoutTime();
      expect(p.bridge.getSessionSummary(sessionId)).toBeDefined();

      await vi.advanceTimersByTimeAsync(1_000);
      expect(kill).toHaveBeenCalledTimes(1);
      await expect(
        managed.agentConnection.extMethod('_qwencode/start_turn', {
          sessionId,
          source: 'background_notification',
          turnId: 'notification-1',
          taskId: 'shell-1',
          kind: 'shell',
          startedAt: Date.now(),
        }),
      ).resolves.toEqual({ accepted: false });
      expect(p.bridge.getSessionSummary(sessionId)).toBeDefined();
    } finally {
      managed.crash();
    }
  });

  // 【補足】隔離中のチャネルの通信路（transport: 標準入出力のパイプなど）が壊れたら、排出期限を待たずに
  // その時点から消滅確認（15 秒）を開始し、子が終了しなければ exit_unverified を報告することを検証する。
  it('starts the exit check when a quarantined channel loses its transport', async () => {
    vi.useFakeTimers();
    const managed = engineChannel('managed', {
      newSessionImpl: (_request, agent) => ({
        sessionId:
          agent.newSessionCalls.length === 2
            ? ''
            : `managed-${agent.newSessionCalls.length}`,
        ...receipt('managed'),
      }),
      promptImpl: () => new Promise(() => {}),
    });
    const transportFailed = deferred<unknown>();
    const quarantine = recordQuarantineEvents();
    const p = paired(
      { quarantineDrainTimeoutMs: 60_000, telemetry: quarantine.telemetry },
      engineChannel('legacy'),
      managed,
    );
    p.managedFactory.mockResolvedValueOnce({
      ...managed.channel,
      transportFailed: transportFailed.promise,
    });
    try {
      const busy = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
      void p.bridge
        .sendPrompt(busy.sessionId, prompt(busy.sessionId, 'running'))
        .catch(() => undefined);
      await flushWithoutTime();
      await expect(
        p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
      ).rejects.toThrow('invalid');
      // The transport fails but the child never exits.
      // 通信路は失敗するが、子は決して終了しない。
      transportFailed.resolve(new Error('pipe closed'));
      await flushWithoutTime();
      await vi.advanceTimersByTimeAsync(15_000);
      expect(quarantine.named('exit_unverified')).toHaveLength(1);
      expect(quarantine.named('deadline')).toEqual([]);
    } finally {
      managed.crash();
    }
  });

  // 【補足】期限前に排出が終わって（セッションが無くなって）終了処理が始まった場合も、その時点から
  // 消滅確認（15 秒）を開始し、終了しなければ channel_exit_unverified でエンジンを閉じたままにすることを検証する。
  it('starts the exit check when an early-drained channel starts terminating', async () => {
    vi.useFakeTimers();
    const managed = engineChannel('managed', {
      newSessionImpl: (_request, agent) => ({
        sessionId:
          agent.newSessionCalls.length === 2
            ? ''
            : `managed-${agent.newSessionCalls.length}`,
        ...receipt('managed'),
      }),
    });
    const kill = vi.fn(() => new Promise<void>(() => {}));
    const killSync = vi.fn();
    const quarantine = recordQuarantineEvents();
    const p = paired(
      {
        initializeTimeoutMs: 100,
        quarantineDrainTimeoutMs: 60_000,
        telemetry: quarantine.telemetry,
      },
      engineChannel('legacy'),
      managed,
    );
    p.managedFactory.mockResolvedValueOnce({
      ...managed.channel,
      kill,
      killSync,
    });
    try {
      await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await expect(
        p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
      ).rejects.toThrow('invalid');
      // The idle session is closed and the empty channel's reap begins.
      // アイドルのセッションは閉じられ、空になったチャネルの回収（reap）が始まる。
      await flushWithoutTime();
      expect(kill).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(14_900);
      expect(quarantine.named('exit_unverified')).toEqual([]);
      await vi.advanceTimersByTimeAsync(100);
      expect(quarantine.named('exit_unverified')).toHaveLength(1);
      expect(quarantine.named('deadline')).toEqual([]);
      await expect(
        p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
      ).rejects.toMatchObject({ reason: 'channel_exit_unverified' });
    } finally {
      managed.crash();
    }
  });

  // 【補足】受け付け時点では隔離前だったフォーク（launchSessionForkAgent）も、プロンプトキューで待っている間に
  // 隔離が始まれば、子へ送る直前の再確認で拒否されることを検証する（受け付け時の判定だけでは不十分なため）。
  it('refuses a fork whose queue wait outlasts the start of a quarantine', async () => {
    vi.useFakeTimers();
    const abandoned = deferred<NewSessionResponse>();
    const managed = engineChannel('managed', {
      newSessionImpl: (_request, agent) =>
        agent.newSessionCalls.length === 2
          ? abandoned.promise
          : {
              sessionId: `managed-${agent.newSessionCalls.length}`,
              ...receipt('managed'),
            },
    });
    const p = paired(
      { initializeTimeoutMs: 30 },
      engineChannel('legacy'),
      managed,
    );
    const session = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await Promise.all([
      expect(p.bridge.spawnOrAttach({ workspaceCwd: WS_A })).rejects.toThrow(
        'timed out',
      ),
      vi.advanceTimersByTimeAsync(30),
    ]);
    // Admitted just before the abandoned creation's grace runs out; the
    // quarantine starts before the fork leaves the prompt queue.
    //
    // 日本語
    // 放棄された作成の猶予が切れる直前に受け付けられる。フォークがプロンプトキューを出る前に隔離が始まる。
    const fork = p.bridge
      .launchSessionForkAgent(session.sessionId, 'fork')
      .catch((error: unknown) => error);
    vi.advanceTimersByTime(30);
    expect(await fork).toMatchObject({
      reason: 'new_session_settlement_overdue',
    });
    expect(
      managed.agent.extMethodCalls.map((call) => call.method),
    ).not.toContain(SERVE_CONTROL_EXT_METHODS.sessionForkAgent);
  });

  // 【補足】選択時点ではエンジンが開いていた作成も、チャネル待ち（telemetry の 'channel.wait' スパンを
  // 意図的に止めて再現）の間に隔離が始まれば、session/new を送る前に拒否されることを検証する。
  it('refuses a creation whose channel wait outlasts the start of a quarantine', async () => {
    vi.useFakeTimers();
    const abandoned = deferred<NewSessionResponse>();
    let channelWait: Promise<void> | undefined;
    const telemetry: BridgeTelemetry = {
      captureContext: () => undefined,
      runWithContext: async (_captured, fn) => await fn(),
      withSpan: async (operation, _attributes, fn) => {
        if (operation === 'channel.wait' && channelWait) await channelWait;
        return await fn();
      },
      event: () => undefined,
      injectPromptContext: (request) => request,
    };
    const managed = engineChannel('managed', {
      newSessionImpl: (_request, agent) =>
        agent.newSessionCalls.length === 2
          ? abandoned.promise
          : {
              sessionId: `managed-${agent.newSessionCalls.length}`,
              ...receipt('managed'),
            },
    });
    const p = paired(
      { initializeTimeoutMs: 30, telemetry },
      engineChannel('legacy'),
      managed,
    );
    await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await Promise.all([
      expect(p.bridge.spawnOrAttach({ workspaceCwd: WS_A })).rejects.toThrow(
        'timed out',
      ),
      vi.advanceTimersByTimeAsync(30),
    ]);
    // Selection checks the engine, then the creation waits for its channel
    // while the abandoned creation's grace runs out.
    // 選択がエンジンを確認した後、作成がチャネルを待っている間に、放棄された作成の猶予が切れる。
    const release = deferred<void>();
    channelWait = release.promise;
    const creation = p.bridge
      .spawnOrAttach({ workspaceCwd: WS_A })
      .catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(0);
    channelWait = undefined;
    await vi.advanceTimersByTimeAsync(30);
    release.resolve();
    expect(await creation).toMatchObject({
      reason: 'new_session_settlement_overdue',
    });
    expect(managed.agent.newSessionCalls).toHaveLength(2);
  });

  // 【補足】子が自発的に始めたゴール（goal）ターンが走っている間はセッションを閉じず、ターン終了後にチャネルが終了することを検証する。
  it('keeps a session while its goal turn runs', async () => {
    const managed = engineChannel('managed', {
      newSessionImpl: (_request, agent) => ({
        sessionId:
          agent.newSessionCalls.length === 2
            ? ''
            : `managed-${agent.newSessionCalls.length}`,
        ...receipt('managed'),
      }),
    });
    const p = paired({}, engineChannel('legacy'), managed);
    const session = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await managed.agentConnection.extNotification('_qwencode/start_turn', {
      sessionId: session.sessionId,
      source: 'goal',
    });
    await expect(
      p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
    ).rejects.toThrow('invalid');
    await settleRealTime();
    expect(managed.agent.extMethodCalls).toEqual([]);
    expect(managed.killed).toBe(false);

    await managed.agentConnection.extNotification('_qwencode/end_turn', {
      sessionId: session.sessionId,
      reason: 'end_turn',
      source: 'goal',
      promptId: 'goal-1',
    });
    await vi.waitFor(() => expect(managed.killed).toBe(true));
  });

  // 【補足】復元応答で hasRunningBackgroundTasks:true と報告されたセッションは、隔離の排出で閉じられず残ることを検証する。
  it('keeps a restored session while it reports running background tasks', async () => {
    const managed = engineChannel('managed', {
      newSessionImpl: () => ({ sessionId: '', ...receipt('managed') }),
      loadSessionImpl: () => ({
        _meta: {
          ...receipt('managed')._meta,
          hasRunningBackgroundTasks: true,
        },
      }),
    });
    const p = paired({}, engineChannel('legacy'), managed);
    await p.bridge.loadSession({ workspaceCwd: WS_A, sessionId: 'restored' });
    await expect(
      p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
    ).rejects.toThrow('invalid');
    await settleRealTime();
    // Nothing would ever settle it but the deadline, which is the point: a
    // running task is not interrupted by the drain.
    //
    // 日本語
    // これを決着させるものは期限以外に無いが、それが狙い: 実行中のタスクは排出によって中断されない。
    expect(p.bridge.getSessionSummary('restored')).toBeDefined();
    expect(managed.agent.extMethodCalls).toEqual([]);
    expect(managed.killed).toBe(false);
  });

  // 【補足】隔離前に開始した作成が隔離中に完了した場合、そのセッションは呼び出し元に返されるが、
  // 何も実行していないので直ちに排出（閉じられ）、チャネルが終了することを検証する。
  it('drains a session whose creation lands during the quarantine', async () => {
    const created = deferred<NewSessionResponse>();
    const managed = engineChannel('managed', {
      newSessionImpl: (_request, agent) =>
        agent.newSessionCalls.length === 1
          ? created.promise
          : { sessionId: '', ...receipt('managed') },
    });
    const p = paired({}, engineChannel('legacy'), managed);
    const spawn = p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await vi.waitFor(() =>
      expect(managed.agent.newSessionCalls).toHaveLength(1),
    );
    await expect(
      p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
    ).rejects.toThrow('invalid');
    expect(managed.killed).toBe(false);

    created.resolve({ sessionId: 'managed-late', ...receipt('managed') });
    await expect(spawn).resolves.toMatchObject({ sessionId: 'managed-late' });
    await vi.waitFor(() => expect(managed.killed).toBe(true));
    expect(p.bridge.sessionCount).toBe(0);
  });

  // 【補足】ワークツリーのリセット待ち（setSessionResetPending）のセッションは、別の処理（移譲）がワークツリーを
  // 所有しているため排出しないこと、待ちが解除（clearSessionResetPending）されたら排出することを検証する。
  it('drains a session once its worktree reset barrier is cleared', async () => {
    const managed = engineChannel('managed', {
      newSessionImpl: (_request, agent) => ({
        sessionId:
          agent.newSessionCalls.length === 2
            ? ''
            : `managed-${agent.newSessionCalls.length}`,
        ...receipt('managed'),
      }),
    });
    const p = paired({}, engineChannel('legacy'), managed);
    const session = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    p.bridge.setSessionResetPending!(session.sessionId);
    await expect(
      p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
    ).rejects.toThrow('invalid');
    // A transfer owns the session's worktree, so the drain leaves it alone.
    // 移譲（transfer）処理がセッションのワークツリーを所有しているので、排出はそれに手を出さない。
    expect(p.bridge.getSessionSummary(session.sessionId)).toBeDefined();
    expect(managed.killed).toBe(false);

    p.bridge.clearSessionResetPending!(session.sessionId);
    await vi.waitFor(() => expect(managed.killed).toBe(true));
    expect(p.bridge.sessionCount).toBe(0);
  });

  // 【補足】隔離中に完了した復元（load）も、呼び出し元には成功を返しつつ、直ちに排出されてチャネルが終了することを検証する。
  it('drains a session whose restore lands during the quarantine', async () => {
    const loaded = deferred<ReturnType<typeof receipt>>();
    const managed = engineChannel('managed', {
      newSessionImpl: () => ({ sessionId: '', ...receipt('managed') }),
      loadSessionImpl: () => loaded.promise,
    });
    const p = paired({}, engineChannel('legacy'), managed);
    const restore = p.bridge.loadSession({
      workspaceCwd: WS_A,
      sessionId: 'persisted',
    });
    await vi.waitFor(() =>
      expect(managed.agent.loadSessionCalls).toHaveLength(1),
    );
    await expect(
      p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
    ).rejects.toThrow('invalid');
    expect(managed.killed).toBe(false);

    loaded.resolve(receipt('managed'));
    await expect(restore).resolves.toMatchObject({ sessionId: 'persisted' });
    await vi.waitFor(() => expect(managed.killed).toBe(true));
    expect(p.bridge.sessionCount).toBe(0);
  });

  // 【補足】従来の単一ファクトリ構成では、後始末失敗で新規作成は拒否するが、ペア構成のような排出・期限・終了は行わず、
  // 既存セッションはプロンプトを送り続けられることを検証する（quarantineDrainTimeoutMs は検証されるだけで使われない）。
  it('keeps single-factory quarantine without a drain deadline', async () => {
    vi.useFakeTimers();
    const late = deferred<NewSessionResponse>();
    const channel = makeChannel({
      newSessionImpl: (_request, agent) =>
        agent.newSessionCalls.length === 2
          ? late.promise
          : { sessionId: `legacy-${agent.newSessionCalls.length}` },
      // The late session's cleanup is refused, which requires retirement.
      // 遅れて届いたセッションの後始末は拒否されるので、（本来なら）チャネルの退役が必要になる。
      extMethodImpl: (method, params) => ({
        closed:
          method === SERVE_CONTROL_EXT_METHODS.sessionClose &&
          params['sessionId'] !== 'late',
      }),
    });
    const bridge = makeBridge({
      channelFactory: async () => channel.channel,
      sessionScope: 'thread',
      initializeTimeoutMs: 30,
      quarantineDrainTimeoutMs: 1_000,
    });
    bridges.push(bridge);
    const idle = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await Promise.all([
      expect(bridge.spawnOrAttach({ workspaceCwd: WS_A })).rejects.toThrow(
        'timed out',
      ),
      vi.advanceTimersByTimeAsync(30),
    ]);
    late.resolve({ sessionId: 'late' });
    await vi.advanceTimersByTimeAsync(0);
    await expect(
      bridge.spawnOrAttach({ workspaceCwd: WS_A }),
    ).rejects.toMatchObject({ reason: 'new_session_cleanup_failed' });
    // Existing sessions keep prompting and are neither closed nor terminated.
    // 既存のセッションはプロンプトを送り続けられ、閉じられることも終了させられることもない。
    await expect(
      bridge.sendPrompt(idle.sessionId, prompt(idle.sessionId, 'still here')),
    ).resolves.toMatchObject({ stopReason: 'end_turn' });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(bridge.getSessionSummary(idle.sessionId)).toBeDefined();
    expect(channel.killed).toBe(false);
    expect(channel.agent.cancelCalls).toHaveLength(0);
  });

  // 【補足】quarantineDrainTimeoutMs の不正値（0・負数・小数・setTimeout の上限 2^31 以上・NaN）は構築時に例外になること。
  it('rejects an invalid drain deadline', () => {
    for (const quarantineDrainTimeoutMs of [0, -1, 1.5, 2 ** 31, NaN]) {
      expect(() => paired({ quarantineDrainTimeoutMs })).toThrow(
        'quarantineDrainTimeoutMs',
      );
    }
  });
});

// 【補足】両エンジンに対して行う操作（子プロセスのリソース計測、事前起動とキープアライブ、ユーザー言語の配信）を検証する describe。
describe('paired per-engine operations', () => {
  // 【補足】子が報告するヒープ統計のダミー値を作る（peak から各値を機械的に導出）。
  const heap = (peak: number, names: string[]) => ({
    peakOldGenerationBytes: peak,
    peakLiveSetBytes: peak / 2,
    peakTotalHeapBytes: peak * 2,
    majorGcCount: peak / 100,
    majorGcMs: peak / 10,
    unclassifiedSpaceNames: names,
  });
  // 【補足】workspaceResource（リソース計測）の拡張メソッドに report() の結果を返す偽チャネルを作る。
  // bothEngines は managed → legacy の順に 1 セッションずつ作り、両エンジンのチャネルを起動しておくヘルパー。
  const reporting = (
    engine: BridgeExecutionEngine,
    report: () => Record<string, unknown> | Promise<Record<string, unknown>>,
  ) =>
    engineChannel(engine, {
      extMethodImpl: (method) =>
        method === SERVE_STATUS_EXT_METHODS.workspaceResource
          ? report()
          : method === SERVE_CONTROL_EXT_METHODS.sessionClose
            ? { closed: true }
            : {},
    });
  async function bothEngines(p: ReturnType<typeof paired>) {
    const managed = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    p.choose('legacy');
    const legacy = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    p.choose('managed');
    return { managed, legacy };
  }

  // 【補足】子プロセスのリソーススナップショットが両エンジンの値を合算すること（RSS は和、CPU は和だが 100% で頭打ち、
  // ヒープはピークの大きい方を採用し、未分類領域名は和集合）を検証する。
  it('combines the readings of both engines in the child resource snapshot', async () => {
    const legacyReport = {
      rssBytes: 100,
      cpuPercent: 30,
      heap: heap(1_000, ['code_space']),
    };
    let managedReport: Record<string, unknown> = {
      rssBytes: 50,
      cpuPercent: 80,
    };
    const p = paired(
      {},
      reporting('legacy', () => legacyReport),
      reporting('managed', () => managedReport),
    );
    await bothEngines(p);
    expect(p.bridge.liveChannelCount).toBe(2);

    await p.bridge.refreshChildResource!();
    expect(p.bridge.getChildResourceSnapshot!()).toMatchObject({
      rssBytes: 150,
      // Each child's share of the machine adds up, within the machine.
      // 各子のマシン使用率は合算されるが、マシン全体（100%）を超えない。
      cpuPercent: 100,
      children: 2,
      heapReported: 1,
      heap: heap(1_000, ['code_space']),
    });

    managedReport = {
      rssBytes: 70,
      cpuPercent: 5,
      heap: heap(2_000, ['shared_space']),
    };
    await p.bridge.refreshChildResource!();
    expect(p.bridge.getChildResourceSnapshot!()).toMatchObject({
      rssBytes: 170,
      cpuPercent: 35,
      children: 2,
      heapReported: 2,
      heap: {
        ...heap(2_000, []),
        unclassifiedSpaceNames: expect.arrayContaining([
          'code_space',
          'shared_space',
        ]),
      },
    });
    expect(
      p.bridge.getChildResourceSnapshot!()!.heap!.unclassifiedSpaceNames,
    ).toHaveLength(2);
  });

  // 【補足】一方の計測が失敗して古い値を使い続けている場合、合算値の古さ（ageMs）は最も古い子の値に合わせることを検証する。
  it('ages the combined reading by its oldest child', async () => {
    vi.useFakeTimers();
    let managedFails = false;
    const p = paired(
      {},
      reporting('legacy', () => ({ rssBytes: 100, cpuPercent: 1 })),
      reporting('managed', () => {
        if (managedFails) throw new RequestError(-32000, 'wedged');
        return { rssBytes: 50, cpuPercent: 1 };
      }),
    );
    await bothEngines(p);
    await p.bridge.refreshChildResource!();
    await vi.advanceTimersByTimeAsync(10_000);
    // Only Legacy refreshes; Managed keeps its reading from 10 s earlier.
    // 更新されるのは Legacy だけで、Managed は 10 秒前の計測値のまま。
    managedFails = true;
    await p.bridge.refreshChildResource!();
    expect(p.bridge.getChildResourceSnapshot!()).toMatchObject({
      rssBytes: 150,
      children: 2,
      ageMs: 10_000,
    });
  });

  // 【補足】一方の子が応答しない（wedged）間も、もう一方の計測は続けられ、応答待ちの子へは計測要求を重ねて送らないことを検証する。
  it('keeps sampling one engine while the other child is wedged', async () => {
    const wedged = deferred<Record<string, unknown>>();
    const p = paired(
      {},
      reporting('legacy', () => ({ rssBytes: 100, cpuPercent: 1 })),
      reporting('managed', () => wedged.promise),
    );
    await bothEngines(p);
    const first = p.bridge.refreshChildResource!();
    await vi.waitFor(() =>
      expect(
        p.managed.agent.extMethodCalls.filter(
          (call) => call.method === SERVE_STATUS_EXT_METHODS.workspaceResource,
        ),
      ).toHaveLength(1),
    );
    await p.bridge.refreshChildResource!();
    expect(
      p.legacy.agent.extMethodCalls.filter(
        (call) => call.method === SERVE_STATUS_EXT_METHODS.workspaceResource,
      ),
    ).toHaveLength(2);
    expect(
      p.managed.agent.extMethodCalls.filter(
        (call) => call.method === SERVE_STATUS_EXT_METHODS.workspaceResource,
      ),
    ).toHaveLength(1);
    expect(p.bridge.getChildResourceSnapshot!()).toMatchObject({
      rssBytes: 100,
      children: 1,
    });
    wedged.resolve({ rssBytes: 1, cpuPercent: 1 });
    await first;
  });

  // 【補足】リソース計測の要求は「活動」とみなされず、空の managed チャネルのアイドル期限を延長しないことを検証する。
  it('does not keep an idle Managed channel alive by sampling it', async () => {
    vi.useFakeTimers();
    const p = paired(
      { channelIdleTimeoutMs: 100 },
      reporting('legacy', () => ({ rssBytes: 1, cpuPercent: 1 })),
      reporting('managed', () => ({ rssBytes: 1, cpuPercent: 1 })),
    );
    await p.bridge.preheat({ keepAliveMs: 10_000 });
    const session = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await p.bridge.closeSession(session.sessionId);
    await vi.advanceTimersByTimeAsync(60);
    await p.bridge.refreshChildResource!();
    expect(
      p.managed.agent.extMethodCalls.filter(
        (call) => call.method === SERVE_STATUS_EXT_METHODS.workspaceResource,
      ),
    ).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(40);
    expect(p.managed.killed).toBe(true);
    expect(p.legacy.killed).toBe(false);
  });

  // 【補足】preheat とそのキープアライブ（keepAliveMs）は legacy にだけ適用され、managed は通常のアイドルタイムアウトに
  // 従うこと、managed の作業が legacy のキープアライブを延長しないことを検証する。
  it('keeps preheat and keepalive on Legacy while Managed follows its idle timeout', async () => {
    vi.useFakeTimers();
    const p = paired({ channelIdleTimeoutMs: 100 });
    await p.bridge.preheat({ keepAliveMs: 1_000 });
    expect(p.legacyFactory).toHaveBeenCalledTimes(1);
    expect(p.managedFactory).not.toHaveBeenCalled();
    const first = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await p.bridge.closeSession(first.sessionId);
    await vi.advanceTimersByTimeAsync(100);
    expect(p.managed.killed).toBe(true);
    expect(p.legacy.killed).toBe(false);
    // Managed work does not stretch the Legacy keepalive either.
    // Managed の作業も、Legacy のキープアライブを延ばさない。
    const second = engineChannel('managed');
    p.managedFactory.mockResolvedValue(second.channel);
    await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await vi.advanceTimersByTimeAsync(900);
    expect(p.legacy.killed).toBe(true);
    expect(second.killed).toBe(false);
  });

  // 【補足】ユーザー言語（UI/出力言語）の変更 setUserLanguage を両エンジンへ配信する仕組みの検証。
  // まだ起動していない（cold）エンジンには変更を記憶しておき、そのエンジンで最初のセッションを作る前に再送する。
  describe('user language', () => {
    // 【補足】answering: 呼ばれた操作を log 配列に `<engine>:<操作>` 形式で記録し、userLanguage には answer() を返す偽チャネル。
    // refreshed(n): 「n セッションを更新、失敗 0」の応答を作る。
    const answering = (
      engine: BridgeExecutionEngine,
      log: string[],
      answer: (params: Record<string, unknown>) => Record<string, unknown>,
    ) =>
      engineChannel(engine, {
        newSessionImpl: (_request, agent) => {
          log.push(`${engine}:newSession`);
          return {
            sessionId: `${engine}-${agent.newSessionCalls.length}`,
            ...receipt(engine),
          };
        },
        loadSessionImpl: (request) => {
          log.push(`${engine}:loadSession:${request.sessionId}`);
          return receipt(engine);
        },
        extMethodImpl: (method, params) => {
          if (method !== SERVE_CONTROL_EXT_METHODS.userLanguage) {
            return method === SERVE_CONTROL_EXT_METHODS.sessionClose
              ? { closed: true }
              : {};
          }
          log.push(`${engine}:userLanguage:${String(params['language'])}`);
          return answer(params);
        },
      });
    const refreshed =
      (sessions: number) => (params: Record<string, unknown>) => ({
        language: params['language'],
        sessions,
        failed: 0,
      });
    const request = { language: 'zh', syncOutputLanguage: true };

    // 【補足】言語変更が両エンジンへ送られ、更新セッション数が合算されること。
    it('reaches both engines and adds up their counts', async () => {
      const log: string[] = [];
      const p = paired(
        {},
        answering('legacy', log, refreshed(2)),
        answering('managed', log, refreshed(3)),
      );
      await bothEngines(p);
      await expect(p.bridge.setUserLanguage(request)).resolves.toEqual({
        language: 'zh',
        sessions: 5,
        failed: 0,
      });
      expect(log.filter((line) => line.includes('userLanguage'))).toEqual(
        expect.arrayContaining([
          'legacy:userLanguage:zh',
          'managed:userLanguage:zh',
        ]),
      );
    });

    // 【補足】一方のエンジンが失敗したら failed に 1 加えて部分成功として返し、全エンジンが失敗したときだけ reject すること。
    it('counts a failing engine as one failure and rejects only when every engine fails', async () => {
      const log: string[] = [];
      let legacyFails = false;
      const p = paired(
        {},
        answering('legacy', log, (params) => {
          if (legacyFails) throw new RequestError(-32000, 'legacy unavailable');
          return refreshed(2)(params);
        }),
        answering('managed', log, () => {
          throw new RequestError(-32000, 'managed unavailable');
        }),
      );
      await bothEngines(p);
      await expect(p.bridge.setUserLanguage(request)).resolves.toEqual({
        language: 'zh',
        sessions: 2,
        failed: 1,
      });
      legacyFails = true;
      await expect(p.bridge.setUserLanguage(request)).rejects.toThrow(
        'unavailable',
      );
    });

    it.each([undefined, 'workspace'] as const)(
      'sends the remembered language and scope (%s) before the first Managed session',
      async (scope) => {
        // 【補足】どのチャネルも無いときの言語変更は SessionNotFoundError になるが記憶はされ、preheat 後の変更は
        // 稼働中の legacy に送られ、managed には最初のセッション作成の前に 1 回だけ（scope 付きで）送られることを検証する。
        // その後の変更は、変更時点で生きていたチャネルには二重送信されない。
        const log: string[] = [];
        const managedLanguage = vi.fn(refreshed(0));
        const languageRequest = scope
          ? { ...request, syncOutputLanguage: false, scope }
          : request;
        const p = paired(
          {},
          answering('legacy', log, refreshed(0)),
          answering('managed', log, managedLanguage),
        );
        await expect(
          p.bridge.setUserLanguage(languageRequest),
        ).rejects.toBeInstanceOf(SessionNotFoundError);
        await p.bridge.preheat();
        await expect(
          p.bridge.setUserLanguage(languageRequest),
        ).resolves.toMatchObject({ sessions: 0 });
        await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
        await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
        expect(log).toEqual([
          'legacy:userLanguage:zh',
          'managed:userLanguage:zh',
          'managed:newSession',
          'managed:newSession',
        ]);
        expect(managedLanguage).toHaveBeenCalledExactlyOnceWith(
          languageRequest,
        );
        // A channel that was live for the change is not sent it twice.
        // 変更時に生きていたチャネルには、その変更を二度送らない。
        await p.bridge.setUserLanguage({
          language: 'en',
          syncOutputLanguage: false,
        });
        await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
        expect(log.slice(4)).toEqual([
          expect.stringMatching(/^(legacy|managed):userLanguage:en$/),
          expect.stringMatching(/^(legacy|managed):userLanguage:en$/),
          'managed:newSession',
        ]);
      },
    );

    it.each([false, true])(
      'keeps a cold workspace locale across user updates with output sync %s',
      async (syncOutputLanguage) => {
        // 【補足】ワークスペース単位（scope: 'workspace'）で記憶した言語は、その後のユーザー単位の変更（en, ru）より優先され、
        // managed の復元前に最後に送られるのはワークスペースの 'zh' であること、出力言語の同期指定は保持されることを検証する。
        const log: string[] = [];
        const managedLanguage = vi.fn(refreshed(0));
        const p = paired(
          {},
          answering('legacy', log, refreshed(0)),
          answering('managed', log, managedLanguage),
        );
        await expect(
          p.bridge.setUserLanguage({
            language: 'zh',
            syncOutputLanguage: false,
            scope: 'workspace',
          }),
        ).rejects.toBeInstanceOf(SessionNotFoundError);
        for (const language of ['en', 'ru']) {
          await expect(
            p.bridge.setUserLanguage({ language, syncOutputLanguage }),
          ).rejects.toBeInstanceOf(SessionNotFoundError);
        }
        await p.bridge.loadSession({
          workspaceCwd: WS_A,
          sessionId: 'persisted',
        });

        expect(managedLanguage.mock.calls.at(-1)?.[0]).toMatchObject({
          language: 'zh',
          scope: 'workspace',
        });
        expect(
          managedLanguage.mock.calls.some(
            ([params]) => params['syncOutputLanguage'] === true,
          ),
        ).toBe(syncOutputLanguage);
        expect(log.at(-1)).toBe('managed:loadSession:persisted');
      },
    );

    // 【補足】ワークスペース単位の上書きが無ければ、cold 中の最後のユーザー言語（'ru'）だけが 1 回再送されること。
    it('replays the latest cold user locale when no workspace override exists', async () => {
      const managedLanguage = vi.fn(refreshed(0));
      const p = paired(
        {},
        engineChannel('legacy'),
        answering('managed', [], managedLanguage),
      );
      for (const language of ['en', 'ru']) {
        await expect(
          p.bridge.setUserLanguage({
            language,
            syncOutputLanguage: true,
          }),
        ).rejects.toBeInstanceOf(SessionNotFoundError);
      }
      await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
      expect(managedLanguage).toHaveBeenCalledExactlyOnceWith({
        language: 'ru',
        syncOutputLanguage: true,
      });
    });

    // 【補足】記憶した言語は managed の復元（load）より先に送られ、その応答が遅くても復元のタイムアウト
    // （sessionRestoreTimeoutMs）の計測は言語送信の完了後から始まる（言語の待ち時間が復元の期限を食わない）ことを検証する。
    it('sends the remembered language before a Managed restore and its deadline', async () => {
      vi.useFakeTimers();
      const log: string[] = [];
      const language = deferred<Record<string, unknown>>();
      const managed = engineChannel('managed', {
        extMethodImpl: async (method, params) => {
          if (method !== SERVE_CONTROL_EXT_METHODS.userLanguage) return {};
          log.push(`managed:userLanguage:${String(params['language'])}`);
          await language.promise;
          return refreshed(0)(params);
        },
        loadSessionImpl: async (restore) => {
          log.push(`managed:loadSession:${restore.sessionId}`);
          await new Promise((resolve) => setTimeout(resolve, 200));
          return receipt('managed');
        },
      });
      const p = paired(
        { initializeTimeoutMs: 1_000, sessionRestoreTimeoutMs: 1_000 },
        engineChannel('legacy'),
        managed,
      );
      await expect(p.bridge.setUserLanguage(request)).rejects.toBeInstanceOf(
        SessionNotFoundError,
      );
      const restore = p.bridge.loadSession({
        workspaceCwd: WS_A,
        sessionId: 'persisted',
      });
      await vi.advanceTimersByTimeAsync(900);
      expect(log).toEqual(['managed:userLanguage:zh']);
      language.resolve({});
      // The slow language answer does not eat into the restore deadline.
      // 言語の応答が遅くても、復元の期限は削られない。
      await vi.advanceTimersByTimeAsync(200);
      await expect(restore).resolves.toMatchObject({ sessionId: 'persisted' });
      expect(log).toEqual([
        'managed:userLanguage:zh',
        'managed:loadSession:persisted',
      ]);
    });

    // 【補足】記憶した言語の再送が失敗しても、managed のセッション作成はブロックされずに成功すること。
    it('does not block a Managed session when the remembered language fails', async () => {
      const log: string[] = [];
      const p = paired(
        {},
        answering('legacy', log, refreshed(0)),
        answering('managed', log, () => {
          throw new Error('language unsupported');
        }),
      );
      await p.bridge.preheat();
      await p.bridge.setUserLanguage(request);
      await expect(
        p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
      ).resolves.toMatchObject({ sessionId: 'managed-1' });
      expect(log).toEqual([
        'legacy:userLanguage:zh',
        'managed:userLanguage:zh',
        'managed:newSession',
      ]);
    });
  });
});

// 【補足】ワークスペース単位の変更（スキル再読み込み、設定・権限ルールの変更など）を、セッションの所有エンジンへ
// 振り分けたり両エンジンへ伝播したりする処理と、伝播の確認応答（acknowledgement）が欠けた場合の隔離を検証する describe。
describe('workspace change propagation', () => {
  // 【補足】ランタイムが起動していない（cold）ときのスキル再読み込みは、子を起動せずに件数 0 を返すこと。
  it('returns zero skill refresh counts without starting a cold runtime', async () => {
    const p = paired();

    await expect(
      p.bridge.invokeWorkspaceCommand(
        SERVE_CONTROL_EXT_METHODS.workspaceSkillsRefresh,
        { reason: 'all' },
      ),
    ).resolves.toEqual({
      sessionsRefreshed: 0,
      sessionsFailed: 0,
      configsRefreshed: 0,
      configsFailed: 0,
      reason: 'all',
    });
    expect(p.legacyFactory).not.toHaveBeenCalled();
    expect(p.managedFactory).not.toHaveBeenCalled();
  });

  // 【補足】セッションを指定したスキル再読み込みで、閉じている途中のセッションは失敗（sessionsFailed）として除外し、
  // 残りの正常なセッションは重複を除いて所有エンジンへ 1 回のバッチ要求でまとめて送ることを検証する。
  it('excludes closing skill sessions while batching healthy selections on their owner', async () => {
    const closeStarted = deferred<void>();
    const closeReply = deferred<Record<string, unknown>>();
    const live = new Set<string>();
    const p = paired(
      {},
      engineChannel('legacy'),
      engineChannel('managed', {
        newSessionImpl: (_request, agent) => {
          const sessionId = `managed-${agent.newSessionCalls.length}`;
          live.add(sessionId);
          return { sessionId, ...receipt('managed') };
        },
        extMethodImpl: (method, params) => {
          if (method === SERVE_CONTROL_EXT_METHODS.sessionClose) {
            live.delete(params['sessionId'] as string);
            closeStarted.resolve();
            return closeReply.promise;
          }
          const ids = params['sessionIds'] as string[];
          if (ids.some((id) => !live.has(id))) {
            throw RequestError.invalidParams(undefined, 'Session not found');
          }
          return {
            sessionsRefreshed: ids.length,
            sessionsFailed: 0,
            configsRefreshed: 1,
            configsFailed: 0,
          };
        },
      }),
    );
    const closing = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const first = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const second = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const close = p.bridge.closeSession(closing.sessionId);
    await closeStarted.promise;
    const method = SERVE_CONTROL_EXT_METHODS.workspaceSkillsRefresh;
    try {
      await expect(
        p.bridge.invokeWorkspaceCommand(method, {
          sessionIds: [
            closing.sessionId,
            second.sessionId,
            first.sessionId,
            second.sessionId,
          ],
        }),
      ).resolves.toEqual({
        sessionsRefreshed: 2,
        sessionsFailed: 1,
        configsRefreshed: 1,
        configsFailed: 0,
        reason: 'all',
      });
      expect(
        p.managed.agent.extMethodCalls.filter((call) => call.method === method),
      ).toEqual([
        { method, params: { sessionIds: [second.sessionId, first.sessionId] } },
      ]);
      expect(p.legacyFactory).not.toHaveBeenCalled();
    } finally {
      closeReply.resolve({ closed: true });
      await close;
    }
  });

  // 【補足】指定セッションのスキル再読み込みは、それぞれの所有チャネルにだけ該当 ID を送り、指定されなかった
  // セッションには送らず、各エンジンの件数を合算して返すことを検証する。
  it('routes selected skill refreshes only to their owner channels and merges counts', async () => {
    const refresh = (method: string, params: Record<string, unknown>) =>
      method === SERVE_CONTROL_EXT_METHODS.workspaceSkillsRefresh
        ? {
            sessionsRefreshed: (params['sessionIds'] as string[]).length,
            sessionsFailed: 0,
            configsRefreshed: 1,
            configsFailed: 0,
          }
        : {};
    const p = paired(
      {},
      engineChannel('legacy', { extMethodImpl: refresh }),
      engineChannel('managed', { extMethodImpl: refresh }),
    );
    const managed = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const omittedManaged = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    p.choose('legacy');
    const legacy = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const method = SERVE_CONTROL_EXT_METHODS.workspaceSkillsRefresh;
    await expect(
      p.bridge.invokeWorkspaceCommand(method, {
        cwd: WS_A,
        reason: 'content',
        sessionIds: [legacy.sessionId, managed.sessionId, managed.sessionId],
      }),
    ).resolves.toEqual({
      sessionsRefreshed: 2,
      sessionsFailed: 0,
      configsRefreshed: 2,
      configsFailed: 0,
      reason: 'content',
    });
    expect(p.legacy.agent.extMethodCalls).toEqual([
      {
        method,
        params: {
          cwd: WS_A,
          reason: 'content',
          sessionIds: [legacy.sessionId],
        },
      },
    ]);
    expect(p.managed.agent.extMethodCalls).toEqual([
      {
        method,
        params: {
          cwd: WS_A,
          reason: 'content',
          sessionIds: [managed.sessionId],
        },
      },
    ]);
    expect(
      p.managed.agent.extMethodCalls[0]?.params['sessionIds'],
    ).not.toContain(omittedManaged.sessionId);
  });

  // 【補足】空の指定は件数 0、存在しない ID を含む指定は SessionNotFoundError、形式が不正な指定は RequestError となり、
  // いずれの場合も子へは何も送らないことを検証する。
  it('does no selected skill work for an empty, malformed, or unknown selection', async () => {
    const p = paired();
    const session = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const method = SERVE_CONTROL_EXT_METHODS.workspaceSkillsRefresh;
    await expect(
      p.bridge.invokeWorkspaceCommand(method, { sessionIds: [] }),
    ).resolves.toEqual({
      sessionsRefreshed: 0,
      sessionsFailed: 0,
      configsRefreshed: 0,
      configsFailed: 0,
      reason: 'all',
    });
    await expect(
      p.bridge.invokeWorkspaceCommand(method, {
        sessionIds: [session.sessionId, 'missing'],
      }),
    ).rejects.toBeInstanceOf(SessionNotFoundError);
    for (const sessionIds of [null, 'all', [1], [' ']]) {
      await expect(
        p.bridge.invokeWorkspaceCommand(method, { sessionIds }),
      ).rejects.toBeInstanceOf(RequestError);
    }
    expect(p.legacy.agent.extMethodCalls).toEqual([]);
    expect(p.managed.agent.extMethodCalls).toEqual([]);
    expect(p.legacy.agent.newSessionCalls).toEqual([]);
  });

  // 【補足】所有チャネルへの再読み込み要求自体が失敗したら、そのチャネルに送った指定セッション数（2）を失敗として数えること。
  it('counts the selected sessions of a failing skill owner channel', async () => {
    const p = paired(
      {},
      engineChannel('legacy', {
        extMethodImpl: () => ({ sessionsRefreshed: 1, sessionsFailed: 0 }),
      }),
      engineChannel('managed', {
        extMethodImpl: () => {
          throw new Error('refresh failed');
        },
      }),
    );
    const first = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const second = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    p.choose('legacy');
    const legacy = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await expect(
      p.bridge.invokeWorkspaceCommand(
        SERVE_CONTROL_EXT_METHODS.workspaceSkillsRefresh,
        { sessionIds: [first.sessionId, second.sessionId, legacy.sessionId] },
      ),
    ).resolves.toEqual({
      sessionsRefreshed: 1,
      sessionsFailed: 2,
      configsRefreshed: 0,
      configsFailed: 0,
      reason: 'all',
    });
  });

  // 【補足】ワークスペース制御の処理（スキル再読み込み）が進行中の間は、ランタイム停止が 'workspace_control_pending' で
  // ブロックされ、対象セッションを閉じても所有チャネルは終了されない（処理完了まで保持される）ことを検証する。
  it('holds the selected skill owner channel until workspace control completes', async () => {
    const gate = deferred<Record<string, unknown>>();
    const p = paired(
      {},
      engineChannel('legacy'),
      engineChannel('managed', {
        extMethodImpl: (method) =>
          method === SERVE_CONTROL_EXT_METHODS.workspaceSkillsRefresh
            ? gate.promise
            : { closed: true },
      }),
    );
    const session = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const refresh = p.bridge.invokeWorkspaceCommand(
      SERVE_CONTROL_EXT_METHODS.workspaceSkillsRefresh,
      { sessionIds: [session.sessionId] },
    );
    try {
      await vi.waitFor(() =>
        expect(p.managed.agent.extMethodCalls).toHaveLength(1),
      );
      expect(p.bridge.getRuntimeStopSnapshot!().blockedReasons).toContain(
        'workspace_control_pending',
      );
      await p.bridge.closeSession(session.sessionId);
      expect(p.managed.killed).toBe(false);
      expect(p.legacyFactory).not.toHaveBeenCalled();
    } finally {
      gate.resolve({ sessionsRefreshed: 1, sessionsFailed: 0 });
      await refresh;
    }
    expect(p.bridge.getRuntimeStopSnapshot!().blockedReasons).not.toContain(
      'workspace_control_pending',
    );
  });

  // 【補足】ランタイム停止中は、スキル再読み込みを WorkspaceDrainingError で拒否し、子へも送らず legacy も起動しないこと。
  it('refuses selected skill refresh while its runtime is stopping', async () => {
    const closeGate = deferred<Record<string, unknown>>();
    const p = restartable(
      {},
      {
        managed: {
          extMethodImpl: (method) =>
            method === SERVE_CONTROL_EXT_METHODS.sessionClose
              ? closeGate.promise
              : {},
        },
      },
    );
    const session = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const stop = p.bridge.stopWorkspaceRuntime!(stopConfirmation(p.bridge));
    try {
      await expect(
        p.bridge.invokeWorkspaceCommand(
          SERVE_CONTROL_EXT_METHODS.workspaceSkillsRefresh,
          { sessionIds: [session.sessionId] },
        ),
      ).rejects.toBeInstanceOf(WorkspaceDrainingError);
      expect(
        p.channels.managed[0].agent.extMethodCalls.some(
          (call) =>
            call.method === SERVE_CONTROL_EXT_METHODS.workspaceSkillsRefresh,
        ),
      ).toBe(false);
      expect(p.channels.legacy).toEqual([]);
    } finally {
      closeGate.resolve({ closed: true });
      await stop;
    }
  });

  // 【補足】以下はワークスペース変更の伝播テスト用ヘルパー:
  // - acknowledge: workspaceChange に同じ revision で acknowledged:true を返す（変更を適用できた子）
  // - refuse: workspaceChange をエラーにする（変更を適用できなかった子）
  // - legacySavingRules: 権限ルール設定（qwen/permissions/setRules）を受け付ける legacy（ワークスペース制御側）
  // - denyRule: Bash を禁止するワークスペース単位の権限ルール（権限を厳しくする = tightening な変更）
  // - changes: 子に届いた workspaceChange の kind 一覧を取り出す / collect: イベントストリームを最後まで集める
  const acknowledge = (
    method: string,
    params: Record<string, unknown>,
  ): Record<string, unknown> =>
    method === SERVE_CONTROL_EXT_METHODS.workspaceChange
      ? { v: 1, revision: params['revision'], acknowledged: true }
      : method === SERVE_CONTROL_EXT_METHODS.sessionClose
        ? { closed: true }
        : {};
  const refuse = (method: string): Record<string, unknown> => {
    if (method === SERVE_CONTROL_EXT_METHODS.workspaceChange) {
      throw new RequestError(-32603, 'not applied');
    }
    return method === SERVE_CONTROL_EXT_METHODS.sessionClose
      ? { closed: true }
      : {};
  };
  const legacySavingRules = () =>
    engineChannel('legacy', {
      extMethodImpl: (method) =>
        method === 'qwen/permissions/setRules'
          ? { deny: ['Bash'] }
          : method === SERVE_CONTROL_EXT_METHODS.sessionClose
            ? { closed: true }
            : {},
    });
  const denyRule = {
    cwd: WS_A,
    scope: 'workspace',
    ruleType: 'deny',
    rules: ['Bash'],
  };
  const changes = (handle: ReturnType<typeof engineChannel>) =>
    handle.agent.extMethodCalls
      .filter(
        (call) => call.method === SERVE_CONTROL_EXT_METHODS.workspaceChange,
      )
      .map((call) => call.params['kind']);
  const collect = async (events: AsyncIterable<{ type: string }>) => {
    const seen: Array<Record<string, unknown>> = [];
    for await (const event of events) {
      seen.push(event as unknown as Record<string, unknown>);
    }
    return seen;
  };

  // 【補足】権限ルールの変更は、まずワークスペース制御（legacy）で適用し、その後に他の稼働中エンジン（managed）へ
  // revision 付きの workspaceChange として伝える順序であること、確認応答があればチャネルは普通に使い続けられることを検証する。
  it('delivers a permission change to every other live engine after workspace control', async () => {
    const calls: string[] = [];
    const p = paired(
      {},
      engineChannel('legacy', {
        extMethodImpl: (method) => {
          calls.push(`legacy ${method}`);
          return method === 'qwen/permissions/setRules'
            ? { deny: ['Bash'] }
            : {};
        },
      }),
      engineChannel('managed', {
        extMethodImpl: (method, params) => {
          calls.push(`managed ${method}`);
          return acknowledge(method, params);
        },
      }),
    );
    const managed = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await p.bridge.preheat();
    calls.length = 0;
    await expect(
      p.bridge.invokeWorkspaceCommand('qwen/permissions/setRules', denyRule),
    ).resolves.toEqual({ deny: ['Bash'] });
    expect(calls).toEqual([
      'legacy qwen/permissions/setRules',
      `managed ${SERVE_CONTROL_EXT_METHODS.workspaceChange}`,
    ]);
    expect(p.managed.agent.extMethodCalls.at(-1)?.params).toEqual({
      v: 1,
      revision: 1,
      kind: 'permissions',
      tightening: true,
      scope: 'workspace',
      cwd: WS_A,
    });
    await p.bridge.sendPrompt(
      managed.sessionId,
      prompt(managed.sessionId, 'hi'),
    );
    await expect(
      p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
    ).resolves.toMatchObject({ sessionId: 'managed-2' });
  });

  it.each(['sessionsFailed', 'configsFailed'] as const)(
    'keeps a channel usable after a partial User skill refresh (%s)',
    async (failure) => {
      // 【補足】ユーザー設定のスキル再読み込みが一部のセッション/設定で失敗しても、それは「部分適用」エラーではなく
      // 通常のエラーとして返し、チャネルを隔離しないこと、再試行では新しい revision で再送されることを検証する。
      let failed = true;
      const quarantine = recordQuarantineEvents();
      const p = paired(
        { telemetry: quarantine.telemetry },
        engineChannel('legacy', {
          extMethodImpl: () => ({ sessionsFailed: 0, configsFailed: 0 }),
        }),
        engineChannel('managed', {
          extMethodImpl: (method, params) => ({
            ...acknowledge(method, params),
            [failure]: failed ? 1 : 0,
          }),
        }),
      );
      const session = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await p.bridge.preheat();
      const refresh = () =>
        p.bridge.invokeWorkspaceCommand(
          SERVE_CONTROL_EXT_METHODS.workspaceSkillsRefresh,
          { includeUserSettings: true },
        );

      const error = await refresh().catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(WorkspaceChangePartiallyAppliedError);
      expect(error).toMatchObject({
        message: 'User Skill settings did not reach every session',
      });
      expect(quarantine.named('started')).toEqual([]);
      expect(p.managed.killed).toBe(false);
      await p.bridge.sendPrompt(
        session.sessionId,
        prompt(session.sessionId, 'still usable'),
      );

      failed = false;
      await expect(refresh()).resolves.toMatchObject({
        sessionsFailed: 0,
        configsFailed: 0,
      });
      expect(
        p.managed.agent.extMethodCalls
          .filter(
            (call) => call.method === SERVE_CONTROL_EXT_METHODS.workspaceChange,
          )
          .map((call) => ({
            revision: call.params['revision'],
            includeUserSettings: call.params['includeUserSettings'],
          })),
      ).toEqual([
        { revision: 1, includeUserSettings: true },
        { revision: 2, includeUserSettings: true },
      ]);
      expect(quarantine.named('started')).toEqual([]);
      expect(p.managed.killed).toBe(false);
    },
  );

  // 【補足】セキュリティ上重要: 権限を厳しくする変更を managed が確認応答しなかった場合、WorkspaceChangePartiallyAppliedError を
  // 返して managed チャネルを隔離（workspace_change_unacknowledged）し、古い権限のまま走るターンは決着を待たず cancel し、
  // キュー中のプロンプトも開始しないことを検証する。legacy は引き続き使える。
  it('quarantines an engine that does not acknowledge a permission change and cancels its turn', async () => {
    const running = deferred<void>();
    const quarantine = recordQuarantineEvents();
    const p = paired(
      { telemetry: quarantine.telemetry },
      legacySavingRules(),
      engineChannel('managed', {
        extMethodImpl: (method) => refuse(method),
        promptImpl: async () => {
          await running.promise;
          return { stopReason: 'cancelled' };
        },
        cancelImpl: () => running.resolve(),
      }),
    );
    const managed = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    p.choose('legacy');
    const legacy = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const events = collect(p.bridge.subscribeEvents(managed.sessionId));
    const first = p.bridge.sendPrompt(
      managed.sessionId,
      prompt(managed.sessionId, 'first'),
    );
    const queued = p.bridge
      .sendPrompt(
        managed.sessionId,
        prompt(managed.sessionId, 'queued'),
        undefined,
        { promptId: 'queued-1' },
      )
      .catch((error: unknown) => error);
    await vi.waitFor(() => expect(p.managed.agent.promptCalls).toHaveLength(1));

    const error = await p.bridge
      .invokeWorkspaceCommand('qwen/permissions/setRules', denyRule)
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(WorkspaceChangePartiallyAppliedError);
    expect(error).toMatchObject({
      revision: 1,
      kind: 'permissions',
      result: { deny: ['Bash'] },
      unacknowledgedChannelIds: [expect.any(String)],
    });
    expect(quarantine.named('started')).toEqual([
      expect.objectContaining({
        'qwen-code.daemon.acp_channel.execution_engine': 'managed',
        'qwen-code.daemon.acp_channel.quarantine_reason':
          'workspace_change_unacknowledged',
      }),
    ]);

    // The running turn is cancelled rather than left to settle.
    // 実行中のターンは決着を待たずに cancel される。
    await expect(first).resolves.toMatchObject({ stopReason: 'cancelled' });
    expect(p.managed.agent.cancelCalls).toHaveLength(1);
    expect(await queued).toMatchObject({
      reason: 'workspace_change_unacknowledged',
    });
    expect(p.managed.agent.promptCalls).toHaveLength(1);
    p.choose('managed');
    await expect(
      p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
    ).rejects.toMatchObject({ reason: 'workspace_change_unacknowledged' });

    // The settled session is closed, and the queued prompt never started.
    // 決着したセッションは閉じられ、キュー中のプロンプトは一度も開始されなかった。
    const seen = await events;
    expect(seen).toContainEqual(
      expect.objectContaining({
        type: 'session_closed',
        data: expect.objectContaining({ reason: 'channel_quarantined' }),
      }),
    );
    expect(
      seen.filter(
        (event) =>
          event['type'] === 'pending_prompt_started' &&
          event['promptId'] === 'queued-1',
      ),
    ).toEqual([]);
    await vi.waitFor(() => expect(p.managed.killed).toBe(true));

    await p.bridge.sendPrompt(legacy.sessionId, prompt(legacy.sessionId, 'hi'));
    p.choose('legacy');
    await expect(
      p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
    ).resolves.toMatchObject({ sessionId: 'legacy-2' });
  });

  // 【補足】フェンス（変更を取りこぼしたエンジンへの遮断）された後も cancel を無視して走り続けるターンには、
  // 権限要求をすべて 'cancelled' で拒否し、ターン途中のメッセージも渡さない（キューの取り出しを空で返す）ことを検証する。
  it('refuses a fenced turn that ignores its cancel any permission or mid-turn input', async () => {
    const running = deferred<void>();
    const p = paired(
      {},
      legacySavingRules(),
      engineChannel('managed', {
        extMethodImpl: (method) => refuse(method),
        promptImpl: async () => {
          await running.promise;
          return { stopReason: 'end_turn' };
        },
        // This engine ignores the cancel and keeps its turn running.
        // このエンジンは cancel を無視してターンを走らせ続ける。
        cancelImpl: () => undefined,
      }),
    );
    const managed = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await p.bridge.preheat();
    const turn = p.bridge
      .sendPrompt(managed.sessionId, prompt(managed.sessionId, 'running'))
      .catch(() => undefined);
    await vi.waitFor(() => expect(p.managed.agent.promptCalls).toHaveLength(1));
    expect(
      p.bridge.enqueueMidTurnMessage(managed.sessionId, 'also this'),
    ).toMatchObject({ accepted: true });

    await expect(
      p.bridge.invokeWorkspaceCommand('qwen/permissions/setRules', denyRule),
    ).rejects.toBeInstanceOf(WorkspaceChangePartiallyAppliedError);
    try {
      await vi.waitFor(() =>
        expect(p.managed.agent.cancelCalls).toHaveLength(1),
      );
      await expect(
        p.managed.agentConnection.requestPermission({
          sessionId: managed.sessionId,
          toolCall: { toolCallId: 'tool-1', title: 'run' },
          options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
        }),
      ).resolves.toEqual({ outcome: { outcome: 'cancelled' } });
      await expect(
        p.managed.agentConnection.extMethod(MID_TURN_QUEUE_DRAIN_METHOD, {
          sessionId: managed.sessionId,
        }),
      ).resolves.toMatchObject({ messages: [], items: [] });
    } finally {
      running.resolve();
      await turn;
    }
  });

  // 【補足】フェンスされたセッションで子が自発的に始めたゴールターンは、「中断（interrupted）」理由付きで cancel されること、
  // フェンスされていない legacy のゴールターンは cancel されないことを検証する。
  it('cancels a Goal turn the child starts on a fenced session', async () => {
    const answer = deferred<Record<string, unknown>>();
    const p = paired(
      {},
      legacySavingRules(),
      engineChannel('managed', {
        extMethodImpl: (method) =>
          method === SERVE_CONTROL_EXT_METHODS.sessionBtw
            ? answer.promise
            : refuse(method),
      }),
    );
    const managed = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    p.choose('legacy');
    const legacy = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    // Answering a side question, so not settled and kept by the drain.
    // サイド質問に回答中なので決着しておらず、排出（drain）でも残される。
    const side = p.bridge.generateSessionBtw(managed.sessionId, 'first');
    await expect(
      p.bridge.invokeWorkspaceCommand('qwen/permissions/setRules', denyRule),
    ).rejects.toBeInstanceOf(WorkspaceChangePartiallyAppliedError);
    expect(p.managed.agent.cancelCalls).toEqual([]);

    for (const [channel, sessionId] of [
      [p.legacy, legacy.sessionId],
      [p.managed, managed.sessionId],
    ] as const) {
      await channel.agentConnection.extNotification('_qwencode/start_turn', {
        sessionId,
        source: 'goal',
      });
    }
    await vi.waitFor(() =>
      expect(p.managed.agent.cancelCalls).toEqual([
        {
          sessionId: managed.sessionId,
          // A fence-triggered cancel is an interruption, not user intent: the
          // child must not stamp the turn as user-cancelled, or the stopped
          // turn is durably excluded from recovery.
          //
          // 日本語
          // フェンスによる cancel はユーザーの意思ではなく中断である: 子がそのターンを「ユーザーが cancel した」と
          // 記録してはならない。そうすると止められたターンが恒久的に復旧（recovery）の対象外になってしまう。
          _meta: { [PROMPT_CANCEL_REASON_META_KEY]: 'interrupted' },
        },
      ]),
    );
    expect(p.legacy.agent.cancelCalls).toEqual([]);
    answer.resolve({ sessionId: managed.sessionId, answer: 'done' });
    await side;
  });

  it.each([
    ['refuses', 'tightens permissions', 'qwen/permissions/setRules', denyRule],
    [
      'admits',
      'does not',
      SERVE_CONTROL_EXT_METHODS.workspaceSkillsRefresh,
      { cwd: WS_A, reason: 'content' },
    ],
  ] as const)(
    '%s the report of an earlier background job when the missed change %s',
    async (verdict, _change, method, params) => {
      // 【補足】変更を取りこぼしたエンジンで、以前から動いていたバックグラウンドジョブの完了報告ターンを、
      // 取りこぼした変更が権限を厳しくするものなら拒否し（古い権限でモデルのターンを走らせないため）、
      // そうでない変更（スキル再読み込み）なら受け付けることを検証する。
      const p = paired(
        {},
        legacySavingRules(),
        engineChannel('managed', {
          initializeImpl: () => activeWorkInitialize(),
          extMethodImpl: (extMethod) => refuse(extMethod),
        }),
      );
      const { sessionId } = await p.bridge.spawnOrAttach({
        workspaceCwd: WS_A,
      });
      await p.bridge.preheat();
      await p.bridge.sendPrompt(
        sessionId,
        prompt(sessionId, 'start a job'),
        undefined,
        { promptId: 'user-1' },
      );
      // The turn left a background shell running.
      // ターンはバックグラウンドのシェルを実行したまま終わった。
      await reportActiveWork(p.managed, 1, [
        {
          sessionId,
          holds: [{ category: 'shell', id: 'background-shells' }],
          hasRunningBackgroundTasks: true,
        },
      ]);
      await expect(
        p.bridge.invokeWorkspaceCommand(method, params),
      ).rejects.toBeInstanceOf(WorkspaceChangePartiallyAppliedError);

      // A quarantine admits the report of work already under way, but no
      // model turn runs under the permissions the engine missed.
      //
      // 日本語
      // 隔離はすでに進行中の作業の報告を受け付けるが、エンジンが取りこぼした権限のもとでモデルのターンは一切走らせない。
      await expect(
        p.managed.agentConnection.extMethod('_qwencode/start_turn', {
          sessionId,
          source: 'background_notification',
          turnId: 'notification-1',
          taskId: 'shell-1',
          kind: 'shell',
          sourceTurnId: 'user-1',
          startedAt: Date.now(),
        }),
      ).resolves.toEqual({ accepted: verdict === 'admits' });
    },
  );

  it.each([
    ['fences', 'tightens permissions', 'qwen/permissions/setRules', denyRule],
    [
      'does not fence',
      'does not',
      SERVE_CONTROL_EXT_METHODS.workspaceSkillsRefresh,
      { cwd: WS_A, reason: 'content' },
    ],
  ] as const)(
    '%s a session restored after its engine missed a change that %s',
    async (verdict, _change, method, params) => {
      // 【補足】変更の後に復元が完了した（変更を取りこぼした）セッションについて、取りこぼした変更が権限の厳格化なら
      // フェンス（ゴールターンを cancel）し、そうでなければフェンスしないことを検証する。
      const loaded = deferred<Record<string, unknown>>();
      const p = paired(
        {},
        legacySavingRules(),
        engineChannel('managed', {
          loadSessionImpl: () => loaded.promise,
          extMethodImpl: (extMethod) => refuse(extMethod),
        }),
      );
      await p.bridge.preheat();
      const restore = p.bridge.loadSession({
        workspaceCwd: WS_A,
        sessionId: 'persisted',
      });
      await vi.waitFor(() =>
        expect(p.managed.agent.loadSessionCalls).toHaveLength(1),
      );
      await expect(
        p.bridge.invokeWorkspaceCommand(method, params),
      ).rejects.toBeInstanceOf(WorkspaceChangePartiallyAppliedError);

      // The restore lands after the change and reports a running job, so the
      // drain keeps the session.
      // 復元は変更の後に完了し、実行中のジョブを報告するので、排出（drain）はそのセッションを残す。
      loaded.resolve({
        _meta: { ...receipt('managed')._meta, hasRunningBackgroundTasks: true },
      });
      await expect(restore).resolves.toMatchObject({ sessionId: 'persisted' });
      await expect(
        p.managed.agentConnection.extMethod('_qwencode/start_turn', {
          sessionId: 'persisted',
          source: 'background_notification',
          turnId: 'notification-1',
          taskId: 'shell-1',
          kind: 'shell',
          sourceTurnId: 'user-1',
          startedAt: Date.now(),
        }),
      ).resolves.toEqual({ accepted: verdict === 'does not fence' });
      await p.managed.agentConnection.extNotification('_qwencode/end_turn', {
        sessionId: 'persisted',
        reason: 'end_turn',
        source: 'background_notification',
        turnId: 'notification-1',
      });

      // A Goal turn the child starts there is cancelled only under the fence.
      // 子がそこで始めたゴールターンは、フェンス下にある場合だけ cancel される。
      await p.managed.agentConnection.extNotification('_qwencode/start_turn', {
        sessionId: 'persisted',
        source: 'goal',
      });
      if (verdict === 'fences') {
        await vi.waitFor(() =>
          expect(p.managed.agent.cancelCalls).toEqual([
            {
              sessionId: 'persisted',
              _meta: { [PROMPT_CANCEL_REASON_META_KEY]: 'interrupted' },
            },
          ]),
        );
      } else {
        await new Promise((resolve) => setTimeout(resolve, 10));
        expect(p.managed.agent.cancelCalls).toEqual([]);
      }
    },
  );

  // 【補足】サブスクリプションからのログアウトを伴うモデルプロバイダー再読み込みは、managed へ「厳格化（tightening）」の
  // modelProviders 変更として伝播されることを検証する（ログアウト後に旧認証で動き続けないため）。
  it('propagates subscription logout to managed channels as a tightening change', async () => {
    const p = paired(
      {},
      engineChannel('legacy'),
      engineChannel('managed', {
        extMethodImpl: (method, params) =>
          method === SERVE_CONTROL_EXT_METHODS.workspaceChange
            ? { v: 1, revision: params['revision'], acknowledged: true }
            : {},
      }),
    );
    await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await p.bridge.preheat();
    await p.bridge.invokeWorkspaceCommand(
      SERVE_CONTROL_EXT_METHODS.workspaceModelProvidersReload,
      { cwd: WS_A, subscriptionSignedOut: true },
    );
    expect(p.managed.agent.extMethodCalls).toEqual(
      expect.arrayContaining([
        {
          method: SERVE_CONTROL_EXT_METHODS.workspaceChange,
          params: expect.objectContaining({
            kind: 'modelProviders',
            tightening: true,
            subscriptionSignedOut: true,
            cwd: WS_A,
          }),
        },
      ]),
    );
  });

  // 【補足】プロンプトの添付ファイル解決（SessionAttachmentStore.resolveContent をスパイで止める）の最中に隔離が始まったら、
  // 子へ送る前に再確認して拒否することを検証する（受け付け後の非同期処理の隙間で隔離を追い越されないため）。
  it('refuses a prompt the quarantine overtakes while its attachments resolve', async () => {
    const resolving = deferred<void>();
    const p = paired(
      {},
      legacySavingRules(),
      engineChannel('managed', { extMethodImpl: (method) => refuse(method) }),
    );
    const managed = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await p.bridge.preheat();
    const resolveContent = SessionAttachmentStore.prototype.resolveContent;
    const spy = vi
      .spyOn(SessionAttachmentStore.prototype, 'resolveContent')
      .mockImplementation(async function (
        this: SessionAttachmentStore,
        content,
        memo,
      ) {
        await resolving.promise;
        return resolveContent.call(this, content, memo);
      });
    const pending = p.bridge.sendPrompt(
      managed.sessionId,
      prompt(managed.sessionId, 'hi'),
    );
    await vi.waitFor(() => expect(spy).toHaveBeenCalled());

    await expect(
      p.bridge.invokeWorkspaceCommand('qwen/permissions/setRules', denyRule),
    ).rejects.toBeInstanceOf(WorkspaceChangePartiallyAppliedError);
    resolving.resolve();

    await expect(pending).rejects.toMatchObject({
      reason: 'workspace_change_unacknowledged',
    });
    expect(p.managed.agent.promptCalls).toEqual([]);
  });

  // 【補足】隔離されたセッションで作業を始めるあらゆる経路（プロンプト・サイド質問・要約・継続・生成・フォーク・
  // シェルコマンド・ターン途中メッセージ・ゴール再開・ワークフロー実行）がすべて workspace_change_unacknowledged で
  // 拒否され、作業を止める操作（pause）だけは子へ届くことを網羅的に検証する。
  it('refuses every other way to start work on a quarantined session', async () => {
    const answer = deferred<Record<string, unknown>>();
    const p = paired(
      { sessionShellCommandEnabled: true },
      engineChannel('legacy'),
      engineChannel('managed', {
        extMethodImpl: (method) =>
          method === SERVE_CONTROL_EXT_METHODS.sessionBtw
            ? answer.promise
            : refuse(method),
      }),
    );
    const managed = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const { sessionId } = managed;
    const context = { clientId: managed.clientId };
    await p.bridge.preheat();
    // Answering a side question, so not settled and kept by the drain.
    // サイド質問に回答中なので決着しておらず、排出（drain）でも残される。
    const side = p.bridge.generateSessionBtw(
      sessionId,
      'first',
      undefined,
      context,
    );
    await expect(
      p.bridge.invokeWorkspaceCommand(
        SERVE_CONTROL_EXT_METHODS.workspaceModelProvidersReload,
        { cwd: WS_A },
      ),
    ).rejects.toBeInstanceOf(WorkspaceChangePartiallyAppliedError);

    const goal = { expectedGoalId: 'goal-1', expectedRevision: 1 };
    const starts: Array<[string, () => unknown]> = [
      ['prompt', () => p.bridge.sendPrompt(sessionId, prompt(sessionId, 'x'))],
      [
        'side question',
        () =>
          p.bridge.generateSessionBtw(sessionId, 'why?', undefined, context),
      ],
      ['recap', () => p.bridge.generateSessionRecap(sessionId, context)],
      ['continue', () => p.bridge.continueSession(sessionId, context)],
      [
        'generation',
        () =>
          p.bridge.generateSessionContent!(
            sessionId,
            'summarize',
            new AbortController().signal,
            context,
          ),
      ],
      [
        'streamed side question',
        () =>
          p.bridge.generateSessionBtwStream!(
            sessionId,
            'why?',
            new AbortController().signal,
            context,
          ),
      ],
      [
        'fork agent',
        () =>
          p.bridge.launchSessionForkAgent(sessionId, 'look around', context),
      ],
      [
        'shell command',
        () => p.bridge.executeShellCommand(sessionId, 'ls', undefined, context),
      ],
      [
        'mid-turn message',
        () => p.bridge.enqueueMidTurnMessage(sessionId, 'also this', context),
      ],
      [
        'Goal resume',
        () =>
          p.bridge.controlSessionGoal(
            sessionId,
            { action: 'resume', ...goal },
            context,
          ),
      ],
      [
        'workflow run',
        () =>
          p.bridge.controlSessionWorkflowTask(
            sessionId,
            'saved-flow',
            'run-saved',
            context,
          ),
      ],
    ];
    const refusals: Record<string, unknown> = {};
    for (const [name, start] of starts) {
      refusals[name] = await (async () => start())().then(
        () => 'started',
        (error: unknown) =>
          (error as { reason?: unknown }).reason ?? String(error),
      );
    }
    expect(refusals).toEqual(
      Object.fromEntries(
        starts.map(([name]) => [name, 'workspace_change_unacknowledged']),
      ),
    );

    // Stopping work still reaches the engine.
    // 作業を止める操作は引き続きエンジンに届く。
    await p.bridge.controlSessionGoal(
      sessionId,
      { action: 'pause', ...goal },
      context,
    );
    await p.bridge.controlSessionWorkflowTask(
      sessionId,
      'saved-flow',
      'pause',
      context,
    );
    const workMethods: string[] = [
      SERVE_CONTROL_EXT_METHODS.sessionBtw,
      SERVE_CONTROL_EXT_METHODS.sessionRecap,
      SERVE_CONTROL_EXT_METHODS.sessionContinue,
      SERVE_CONTROL_EXT_METHODS.sessionGenerationStart,
      SERVE_CONTROL_EXT_METHODS.sessionForkAgent,
      SERVE_CONTROL_EXT_METHODS.sessionGoalControl,
      SERVE_CONTROL_EXT_METHODS.sessionWorkflowTaskAction,
    ];
    expect(
      p.managed.agent.extMethodCalls
        .map((call) => call.method)
        .filter((method) => workMethods.includes(method)),
    ).toEqual([
      SERVE_CONTROL_EXT_METHODS.sessionBtw,
      SERVE_CONTROL_EXT_METHODS.sessionGoalControl,
      SERVE_CONTROL_EXT_METHODS.sessionWorkflowTaskAction,
    ]);
    expect(p.managed.agent.promptCalls).toEqual([]);
    answer.resolve({ sessionId, answer: 'done' });
    await expect(side).resolves.toMatchObject({ answer: 'done' });
  });

  it.each([false, true])(
    'lets a running turn settle when a change that keeps permissions is not acknowledged (user=%s)',
    async (includeUserSettings) => {
      // 【補足】権限を厳しくしない変更（スキル再読み込み、tightening:false）が確認応答されなかった場合、チャネルは隔離されて
      // 新しいプロンプトは拒否されるが、実行中のターンは cancel されず決着まで走れることを検証する。
      // 偽の子は revision を 1 ずらした応答を返す（＝確認応答とみなされない）。
      const running = deferred<void>();
      const p = paired(
        {},
        engineChannel('legacy'),
        engineChannel('managed', {
          extMethodImpl: (method, params) =>
            method === SERVE_CONTROL_EXT_METHODS.workspaceChange
              ? {
                  v: 1,
                  revision: Number(params['revision']) + 1,
                  acknowledged: true,
                }
              : acknowledge(method, params),
          promptImpl: async () => {
            await running.promise;
            return { stopReason: 'end_turn' };
          },
        }),
      );
      const managed = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await p.bridge.preheat();
      const turn = p.bridge.sendPrompt(
        managed.sessionId,
        prompt(managed.sessionId, 'running'),
      );
      await vi.waitFor(() =>
        expect(p.managed.agent.promptCalls).toHaveLength(1),
      );

      // An answer carrying another revision is not an acknowledgement.
      // 別の revision を載せた応答は確認応答ではない。
      await expect(
        p.bridge.invokeWorkspaceCommand(
          SERVE_CONTROL_EXT_METHODS.workspaceSkillsRefresh,
          {
            cwd: WS_A,
            reason: includeUserSettings ? 'all' : 'content',
            ...(includeUserSettings ? { includeUserSettings } : {}),
          },
        ),
      ).rejects.toMatchObject({ kind: 'skills', revision: 1 });
      expect(p.managed.agent.extMethodCalls.at(-1)?.params).toMatchObject({
        kind: 'skills',
        tightening: false,
        reason: includeUserSettings ? 'all' : 'content',
        ...(includeUserSettings ? { includeUserSettings } : {}),
      });
      expect(promptRefusal(p.bridge, managed.sessionId, 'x')).toMatchObject({
        reason: 'workspace_change_unacknowledged',
      });
      expect(p.managed.agent.cancelCalls).toEqual([]);
      running.resolve();
      await expect(turn).resolves.toMatchObject({ stopReason: 'end_turn' });
    },
  );

  it.each([
    [true, 'cancels'],
    [false, 'keeps'],
  ])(
    'treats a Session Workflow gate of %s as a change that %s running turns',
    async (enabled) => {
      // 【補足】セッションワークフロー機能の有効化（enabled:true）は厳格化扱いで、未確認応答なら実行中ターンを cancel し、
      // 無効化（false）は厳格化ではないので実行中ターンを残すことを検証する。
      const running = deferred<void>();
      const p = paired(
        {},
        engineChannel('legacy'),
        engineChannel('managed', {
          extMethodImpl: (method) => refuse(method),
          promptImpl: async () => {
            await running.promise;
            return { stopReason: 'end_turn' };
          },
          cancelImpl: () => running.resolve(),
        }),
      );
      const managed = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await p.bridge.preheat();
      const turn = p.bridge.sendPrompt(
        managed.sessionId,
        prompt(managed.sessionId, 'running'),
      );
      await vi.waitFor(() =>
        expect(p.managed.agent.promptCalls).toHaveLength(1),
      );
      await expect(
        p.bridge.invokeWorkspaceCommand(
          SERVE_CONTROL_EXT_METHODS.workspaceSessionWorkflow,
          { enabled },
        ),
      ).rejects.toMatchObject({ kind: 'sessionWorkflow' });
      expect(
        p.managed.agent.extMethodCalls.find(
          (call) => call.method === SERVE_CONTROL_EXT_METHODS.workspaceChange,
        )?.params,
      ).toMatchObject({
        kind: 'sessionWorkflow',
        tightening: enabled,
        enabled,
      });
      expect(p.managed.agent.cancelCalls).toHaveLength(enabled ? 1 : 0);
      running.resolve();
      await turn;
    },
  );

  // 【補足】隔離を早期に終わらせるには「欠けている変更すべて」の確認応答が必要であることを検証する。
  // 2 つの変更（revision 1, 2）のうち revision 1 だけが応答されても隔離は続き、2 つ目の要求への応答が
  // revision 1 を名乗っていても数えられない（'cleared' イベントが出ない）ことを確認する。
  // 【注意: 実装との差異】タイトルは「全部応答されたら早期終了する」だが、このテストが実際に確かめているのは
  // 「一部だけでは終了しない」側のみ（全部揃って終了する側は次のテストが単一変更で確認している）。
  it('ends the quarantine early when every missing change is acknowledged late', async () => {
    const answers: Array<(value: Record<string, unknown>) => void> = [];
    const running = deferred<void>();
    const quarantine = recordQuarantineEvents();
    const p = paired(
      { telemetry: quarantine.telemetry },
      engineChannel('legacy'),
      engineChannel('managed', {
        extMethodImpl: (method) =>
          method === SERVE_CONTROL_EXT_METHODS.workspaceChange
            ? new Promise<Record<string, unknown>>((resolve) =>
                answers.push(resolve),
              )
            : method === SERVE_CONTROL_EXT_METHODS.sessionClose
              ? { closed: true }
              : {},
        promptImpl: async () => {
          await running.promise;
          return { stopReason: 'end_turn' };
        },
      }),
    );
    const managed = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await p.bridge.preheat();
    // A running turn keeps the channel from draining meanwhile.
    // その間、実行中のターンがチャネルの排出完了（退役）を防ぐ。
    const turn = p.bridge.sendPrompt(
      managed.sessionId,
      prompt(managed.sessionId, 'running'),
    );
    await vi.waitFor(() => expect(p.managed.agent.promptCalls).toHaveLength(1));
    for (const reason of ['content', 'settings']) {
      await expect(
        p.bridge.invokeWorkspaceCommand(
          SERVE_CONTROL_EXT_METHODS.workspaceSkillsRefresh,
          { cwd: WS_A, reason },
          { timeoutMs: 20 },
        ),
      ).rejects.toBeInstanceOf(WorkspaceChangePartiallyAppliedError);
    }
    expect(answers).toHaveLength(2);

    // Revision 1 alone still leaves revision 2 missing.
    // revision 1 だけでは、まだ revision 2 が欠けている。
    answers[0]({ v: 1, revision: 1, acknowledged: true });
    await new Promise((resolve) => setTimeout(resolve, 0));
    await expect(
      p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
    ).rejects.toMatchObject({ reason: 'workspace_change_unacknowledged' });

    // An answer for another revision does not count.
    // 別の revision に対する応答は数えない。
    answers[1]({ v: 1, revision: 1, acknowledged: true });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(quarantine.named('cleared')).toEqual([]);
    expect(promptRefusal(p.bridge, managed.sessionId, 'x')).toMatchObject({
      reason: 'workspace_change_unacknowledged',
    });
    running.resolve();
    await turn;
  });

  // 【補足】欠けている変更が 1 つだけなら、その遅れた確認応答で隔離が解除（'cleared'）され、同じチャネルで
  // 次のプロンプトや新規作成ができる（チャネルは作り直されない）ことを検証する。
  it('clears the quarantine when the only missing change is acknowledged late', async () => {
    let answer!: (value: Record<string, unknown>) => void;
    const running = deferred<void>();
    const quarantine = recordQuarantineEvents();
    const p = paired(
      { telemetry: quarantine.telemetry },
      engineChannel('legacy'),
      engineChannel('managed', {
        extMethodImpl: (method) =>
          method === SERVE_CONTROL_EXT_METHODS.workspaceChange
            ? new Promise<Record<string, unknown>>((resolve) => {
                answer = resolve;
              })
            : method === SERVE_CONTROL_EXT_METHODS.sessionClose
              ? { closed: true }
              : {},
        promptImpl: async () => {
          await running.promise;
          return { stopReason: 'end_turn' };
        },
      }),
    );
    const managed = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await p.bridge.preheat();
    const turn = p.bridge.sendPrompt(
      managed.sessionId,
      prompt(managed.sessionId, 'running'),
    );
    await vi.waitFor(() => expect(p.managed.agent.promptCalls).toHaveLength(1));
    await expect(
      p.bridge.invokeWorkspaceCommand(
        SERVE_CONTROL_EXT_METHODS.workspaceSkillsRefresh,
        { cwd: WS_A, reason: 'content' },
        { timeoutMs: 20 },
      ),
    ).rejects.toBeInstanceOf(WorkspaceChangePartiallyAppliedError);
    await expect(
      p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
    ).rejects.toMatchObject({ reason: 'workspace_change_unacknowledged' });

    answer({ v: 1, revision: 1, acknowledged: true });
    await vi.waitFor(() =>
      expect(quarantine.named('cleared')).toEqual([
        expect.objectContaining({
          'qwen-code.daemon.acp_channel.quarantine_reason':
            'workspace_change_unacknowledged',
        }),
      ]),
    );
    running.resolve();
    await expect(turn).resolves.toMatchObject({ stopReason: 'end_turn' });
    await expect(
      p.bridge.sendPrompt(managed.sessionId, prompt(managed.sessionId, 'next')),
    ).resolves.toMatchObject({ stopReason: 'end_turn' });
    await expect(
      p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
    ).resolves.toMatchObject({ sessionId: 'managed-2' });
    expect(p.managedFactory).toHaveBeenCalledTimes(1);
  });

  // 【補足】権限変更の隔離が早期解除されたら、権限フェンスも外れ、既存セッション・解除後に作ったセッションの
  // どちらでもゴールターンが cancel されないことを検証する。
  it('lifts the permission fence when the quarantine ends early', async () => {
    const side = deferred<Record<string, unknown>>();
    let answer!: (value: Record<string, unknown>) => void;
    const quarantine = recordQuarantineEvents();
    const p = paired(
      { telemetry: quarantine.telemetry },
      legacySavingRules(),
      engineChannel('managed', {
        extMethodImpl: (method) =>
          method === SERVE_CONTROL_EXT_METHODS.workspaceChange
            ? new Promise<Record<string, unknown>>((resolve) => {
                answer = resolve;
              })
            : method === SERVE_CONTROL_EXT_METHODS.sessionBtw
              ? side.promise
              : method === SERVE_CONTROL_EXT_METHODS.sessionClose
                ? { closed: true }
                : {},
      }),
    );
    const managed = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await p.bridge.preheat();
    // Answering a side question, so not settled and kept by the drain.
    // サイド質問に回答中なので決着しておらず、排出（drain）でも残される。
    const question = p.bridge.generateSessionBtw(managed.sessionId, 'first');
    await expect(
      p.bridge.invokeWorkspaceCommand('qwen/permissions/setRules', denyRule, {
        timeoutMs: 20,
      }),
    ).rejects.toBeInstanceOf(WorkspaceChangePartiallyAppliedError);
    answer({ v: 1, revision: 1, acknowledged: true });
    await vi.waitFor(() => expect(quarantine.named('cleared')).toHaveLength(1));
    // A session created on the channel afterwards is not fenced either.
    // その後チャネル上で作られたセッションもフェンスされない。
    const fresh = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });

    for (const sessionId of [managed.sessionId, fresh.sessionId]) {
      await p.managed.agentConnection.extNotification('_qwencode/start_turn', {
        sessionId,
        source: 'goal',
      });
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(p.managed.agent.cancelCalls).toEqual([]);
    side.resolve({ sessionId: managed.sessionId, answer: 'done' });
    await question;
  });

  // 【補足】別の原因（作成の決着遅延）で始まった隔離は、その後のワークスペース変更の確認応答では解除されないことを検証する。
  it('never ends a quarantine that began for another cause', async () => {
    vi.useFakeTimers();
    const abandoned = deferred<NewSessionResponse>();
    const running = deferred<void>();
    let answer!: (value: Record<string, unknown>) => void;
    const quarantine = recordQuarantineEvents();
    const p = paired(
      { initializeTimeoutMs: 30, telemetry: quarantine.telemetry },
      engineChannel('legacy'),
      engineChannel('managed', {
        newSessionImpl: (_request, agent) =>
          agent.newSessionCalls.length === 2
            ? abandoned.promise
            : {
                sessionId: `managed-${agent.newSessionCalls.length}`,
                ...receipt('managed'),
              },
        promptImpl: async () => {
          await running.promise;
          return { stopReason: 'end_turn' };
        },
        extMethodImpl: (method) =>
          method === SERVE_CONTROL_EXT_METHODS.workspaceChange
            ? new Promise<Record<string, unknown>>((resolve) => {
                answer = resolve;
              })
            : method === SERVE_CONTROL_EXT_METHODS.sessionClose
              ? { closed: true }
              : {},
      }),
    );
    const busy = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const turn = p.bridge.sendPrompt(
      busy.sessionId,
      prompt(busy.sessionId, 'running'),
    );
    await vi.advanceTimersByTimeAsync(0);
    await abandonCreationPastGrace(p.bridge, 30);
    // The late creation settles, so only the episode still holds the channel.
    // 遅れていた作成は決着するので、チャネルを隔離に留めているのは隔離エピソード（一度始まった隔離）だけになる。
    abandoned.resolve({ sessionId: 'managed-late', ...receipt('managed') });
    await flushWithoutTime();

    const change = p.bridge
      .invokeWorkspaceCommand(
        SERVE_CONTROL_EXT_METHODS.workspaceSkillsRefresh,
        { cwd: WS_A, reason: 'content' },
        { timeoutMs: 20 },
      )
      .catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(20);
    expect(await change).toBeInstanceOf(WorkspaceChangePartiallyAppliedError);
    answer({ v: 1, revision: 1, acknowledged: true });
    await flushWithoutTime();

    expect(quarantine.named('cleared')).toEqual([]);
    expect(promptRefusal(p.bridge, busy.sessionId, 'x')).toMatchObject({
      reason: 'new_session_settlement_overdue',
    });
    running.resolve();
    await turn;
  });

  // 【補足】後始末失敗と権限変更の未確認応答の両方で隔離されている場合、権限変更が遅れて確認応答されれば
  // 権限フェンスは外れる（バックグラウンド報告が受け付けられるようになる）が、後始末失敗という別の原因が残るので
  // 隔離自体は解除されないことを検証する。
  it('lifts the permission fence when another cause keeps the quarantine', async () => {
    let answer!: (value: Record<string, unknown>) => void;
    const quarantine = recordQuarantineEvents();
    const p = paired(
      { telemetry: quarantine.telemetry },
      legacySavingRules(),
      engineChannel('managed', {
        initializeImpl: () => activeWorkInitialize(),
        newSessionImpl: (_request, agent) => ({
          sessionId:
            agent.newSessionCalls.length === 2
              ? ''
              : `managed-${agent.newSessionCalls.length}`,
          ...receipt('managed'),
        }),
        extMethodImpl: (method) =>
          method === SERVE_CONTROL_EXT_METHODS.workspaceChange
            ? new Promise<Record<string, unknown>>((resolve) => {
                answer = resolve;
              })
            : method === SERVE_CONTROL_EXT_METHODS.sessionClose
              ? { closed: true }
              : {},
      }),
    );
    const { sessionId } = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await p.bridge.preheat();
    // A running background shell keeps the session from settling.
    // 実行中のバックグラウンドシェルが、セッションの決着を妨げる。
    await reportActiveWork(p.managed, 1, [
      {
        sessionId,
        holds: [{ category: 'shell', id: 'background-shells' }],
        hasRunningBackgroundTasks: true,
      },
    ]);
    await expect(
      p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
    ).rejects.toThrow('invalid');
    await expect(
      p.bridge.invokeWorkspaceCommand('qwen/permissions/setRules', denyRule, {
        timeoutMs: 20,
      }),
    ).rejects.toBeInstanceOf(WorkspaceChangePartiallyAppliedError);
    const report = (turnId: string) =>
      p.managed.agentConnection.extMethod('_qwencode/start_turn', {
        sessionId,
        source: 'background_notification',
        turnId,
        taskId: 'shell-1',
        kind: 'shell',
        startedAt: Date.now(),
      });
    await expect(report('notification-1')).resolves.toEqual({
      accepted: false,
    });

    // The engine applies the rule late: its report may settle, while the
    // failed cleanup still holds the channel.
    //
    // 日本語
    // エンジンが遅れてルールを適用する: その報告は決着してよくなるが、失敗した後始末がまだチャネルを隔離に留める。
    answer({ v: 1, revision: 1, acknowledged: true });
    await settleRealTime();
    await expect(report('notification-2')).resolves.toEqual({
      accepted: true,
    });
    expect(quarantine.named('cleared')).toEqual([]);
    await expect(
      p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
    ).rejects.toMatchObject({ reason: 'new_session_cleanup_failed' });
    expect(promptRefusal(p.bridge, sessionId, 'more')).toMatchObject({
      reason: 'new_session_cleanup_failed',
    });
  });

  // 【補足】排出期限に達して終了処理が始まったチャネルは、その後に確認応答が届いても隔離を解除しない（終了を取り消さない）ことを検証する。
  it('never ends the quarantine of a channel that is already terminating', async () => {
    const running = deferred<void>();
    const exiting = deferred<void>();
    let answer!: (value: Record<string, unknown>) => void;
    const quarantine = recordQuarantineEvents();
    const managed = engineChannel('managed', {
      promptImpl: async () => {
        await running.promise;
        return { stopReason: 'end_turn' };
      },
      extMethodImpl: (method) =>
        method === SERVE_CONTROL_EXT_METHODS.workspaceChange
          ? new Promise<Record<string, unknown>>((resolve) => {
              answer = resolve;
            })
          : method === SERVE_CONTROL_EXT_METHODS.sessionClose
            ? { closed: true }
            : {},
    });
    const kill = managed.channel.kill;
    managed.channel.kill = async () => {
      await exiting.promise;
      await kill();
    };
    const p = paired(
      { quarantineDrainTimeoutMs: 50, telemetry: quarantine.telemetry },
      engineChannel('legacy'),
      managed,
    );
    const busy = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const turn = p.bridge
      .sendPrompt(busy.sessionId, prompt(busy.sessionId, 'running'))
      .catch(() => undefined);
    await vi.waitFor(() => expect(managed.agent.promptCalls).toHaveLength(1));
    try {
      await expect(
        p.bridge.invokeWorkspaceCommand(
          SERVE_CONTROL_EXT_METHODS.workspaceSkillsRefresh,
          { cwd: WS_A, reason: 'content' },
          { timeoutMs: 20 },
        ),
      ).rejects.toBeInstanceOf(WorkspaceChangePartiallyAppliedError);
      // The deadline starts termination; the child is slow to exit.
      // 期限で終了処理が始まるが、子はなかなか終了しない。
      await vi.waitFor(() =>
        expect(quarantine.named('deadline')).toHaveLength(1),
      );
      answer({ v: 1, revision: 1, acknowledged: true });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(quarantine.named('cleared')).toEqual([]);
    } finally {
      exiting.resolve();
      running.resolve();
      await turn;
    }
  });

  // 【補足】ワークスペース再読み込み（workspaceReload）が legacy でタイムアウトし、legacy が作り直された場合、
  // 変更は新しい legacy（ワークスペース制御の後継で、起動時にディスクから最新設定を読む）には送らず、
  // managed にだけ 'settings' 変更として送ること、managed が確認応答したので結果は元の BridgeTimeoutError のままであることを検証する。
  it('never sends the change to a Legacy channel that replaced workspace control', async () => {
    const hung = deferred<void>();
    const exiting = deferred<void>();
    const p = restartable(
      {},
      {
        legacy: {
          extMethodImpl: async (method) => {
            if (method === SERVE_CONTROL_EXT_METHODS.workspaceReload) {
              await hung.promise;
            }
            return {};
          },
        },
        managed: { extMethodImpl: acknowledge },
      },
    );
    await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await p.bridge.preheat();
    const first = p.channels.legacy[0];
    const kill = first.channel.kill;
    first.channel.kill = async () => {
      await exiting.promise;
      await kill();
    };
    try {
      const reload = p.bridge
        .invokeWorkspaceCommand(
          SERVE_CONTROL_EXT_METHODS.workspaceReload,
          { cwd: WS_A },
          { timeoutMs: 20 },
        )
        .catch((error: unknown) => error);
      // The timed-out Legacy child is exiting; a replacement starts meanwhile.
      // タイムアウトした Legacy の子は終了中で、その間に代わりの子が起動する。
      await vi.waitFor(() =>
        expect(p.bridge.isWorkspaceControlLive?.()).toBe(false),
      );
      await p.bridge.preheat();
      exiting.resolve();

      // Managed acknowledged, so the Legacy timeout comes back unchanged.
      // Managed は確認応答したので、Legacy のタイムアウトがそのまま返る（部分適用エラーには変わらない）。
      expect(await reload).toBeInstanceOf(BridgeTimeoutError);
      expect(p.channels.legacy).toHaveLength(2);
      expect(changes(p.channels.legacy[1])).toEqual([]);
      expect(changes(p.channels.managed[0])).toEqual(['settings']);
      p.choose('legacy');
      await expect(
        p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
      ).resolves.toBeDefined();
    } finally {
      hung.resolve();
      exiting.resolve();
    }
  });

  // 【補足】変更の配信中にエンジンの子が終了（クラッシュ）した場合は、未確認応答ではなく「決着済み」と数え
  // （終了した子に古い設定のセッションは残らないため）、次の作成では新しい子が起動されることを検証する。
  it('counts an engine that exits during delivery as settled', async () => {
    const p: ReturnType<typeof restartable> = restartable(
      {},
      {
        managed: {
          extMethodImpl: async (method) => {
            if (method === SERVE_CONTROL_EXT_METHODS.workspaceChange) {
              p.channels.managed[0].crash();
              return new Promise<Record<string, unknown>>(() => {});
            }
            return method === SERVE_CONTROL_EXT_METHODS.sessionClose
              ? { closed: true }
              : {};
          },
        },
      },
    );
    await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await p.bridge.preheat();
    await expect(
      p.bridge.invokeWorkspaceCommand(
        SERVE_CONTROL_EXT_METHODS.workspaceSkillsRefresh,
        { cwd: WS_A, reason: 'content' },
      ),
    ).resolves.toEqual({});
    await expect(
      p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
    ).resolves.toBeDefined();
    expect(p.channels.managed).toHaveLength(2);
  });

  // 【補足】変更を確認応答しなかったチャネルは、セッションが決着していれば即座に閉じて退役し、
  // その後の作成では新しい managed の子が起動される（新しい子は最新設定で起動する）ことを検証する。
  it('retires an unacknowledged channel once its sessions settle', async () => {
    const p = restartable(
      {},
      { managed: { extMethodImpl: (method) => refuse(method) } },
    );
    const managed = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await p.bridge.preheat();
    await expect(
      p.bridge.invokeWorkspaceCommand(
        SERVE_CONTROL_EXT_METHODS.workspaceModelProvidersReload,
        { cwd: WS_A },
      ),
    ).rejects.toBeInstanceOf(WorkspaceChangePartiallyAppliedError);
    await vi.waitFor(() => expect(p.channels.managed[0].killed).toBe(true));
    expect(() => p.bridge.getSessionSummary(managed.sessionId)).toThrow(
      SessionNotFoundError,
    );
    await vi.waitFor(() =>
      expect(
        p.bridge.spawnOrAttach({ workspaceCwd: WS_A }),
      ).resolves.toBeDefined(),
    );
    expect(p.channels.managed).toHaveLength(2);
  });

  // 【補足】ワークスペース制御（legacy）が起動していないとき、ワークスペースコマンド自体は SessionNotFoundError になり
  // legacy を起動しないが、すでにディスク上にある変更として managed へは 'settings' 変更を送ること、
  // その際セッションの承認モードのガード（captureSessionApprovalModeGuard）が無効化されることを検証する。
  it('sends a change already on disk to other engines when workspace control is not live', async () => {
    const p = paired(
      {},
      engineChannel('legacy'),
      engineChannel('managed', { extMethodImpl: acknowledge }),
    );
    const { sessionId } = await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const guard = p.bridge.captureSessionApprovalModeGuard(sessionId);
    await expect(
      p.bridge.invokeWorkspaceCommand(
        SERVE_CONTROL_EXT_METHODS.workspaceReload,
        {
          cwd: WS_A,
        },
      ),
    ).rejects.toBeInstanceOf(SessionNotFoundError);
    expect(guard).toThrow(
      'The session approval mode changed during delegation',
    );
    expect(() =>
      p.bridge.captureSessionApprovalModeGuard(sessionId),
    ).not.toThrow();
    await expect(
      p.bridge.invokeWorkspaceCommand('qwen/permissions/setRules', denyRule),
    ).rejects.toBeInstanceOf(SessionNotFoundError);
    expect(changes(p.managed)).toEqual(['settings']);
    expect(p.legacyFactory).not.toHaveBeenCalled();
  });

  // 【補足】ワークスペース停止の進行中は、変更コマンドを WorkspaceDrainingError で拒否し、どのエンジンにも
  // 変更や cancel を送らない（停止処理と競合させない）ことを検証する。
  it('leaves every engine alone when a workspace stop is in progress', async () => {
    const closing = deferred<void>();
    const p = restartable(
      {},
      {
        managed: {
          extMethodImpl: async (method) => {
            if (method === SERVE_CONTROL_EXT_METHODS.sessionClose) {
              await closing.promise;
            }
            return refuse(method);
          },
        },
      },
    );
    await p.bridge.preheat();
    await p.bridge.spawnOrAttach({ workspaceCwd: WS_A });
    const managed = p.channels.managed[0];
    const stop = p.bridge.stopWorkspaceRuntime!(stopConfirmation(p.bridge));
    await vi.waitFor(() =>
      expect(managed.agent.extMethodCalls.at(-1)?.method).toBe(
        SERVE_CONTROL_EXT_METHODS.sessionClose,
      ),
    );
    try {
      await expect(
        p.bridge.invokeWorkspaceCommand('qwen/permissions/setRules', denyRule),
      ).rejects.toBeInstanceOf(WorkspaceDrainingError);
      expect(changes(managed)).toEqual([]);
      expect(managed.agent.cancelCalls).toEqual([]);
    } finally {
      closing.resolve();
      await stop;
    }
  });
});
