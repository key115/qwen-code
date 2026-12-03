/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import process from 'node:process';
import type { ChildProcess } from 'node:child_process';
import { RequestError, type Client } from '@agentclientprotocol/sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LiveLogger } from '../logger.js';
import {
  ACP_INIT_TIMEOUT_MS,
  ACP_PACKAGE_RUNNER_INIT_TIMEOUT_MS,
  AcpAdaptor,
  type AcpConnectionLike,
} from './acp-adaptor.js';
import type { BackendEvent } from './types.js';

// 【補足】このファイルの役割: acp-adaptor.ts の AcpAdaptor（ACP 対応エージェントを子プロセスとして
// JSON-RPC stdio で操作するバックエンドアダプター）のテスト。
// - 前半は FakeConnection（プロセス内の偽接続）を使い、セッション作成・権限モード選択・プロンプトの
//   受付/キュー/キャンセル・ステアリング（実行中ターンへの追加指示）・子プロセス異常終了時の扱いを検証する。
// - 後半（'real child lifecycle'）は test-fixtures/fake-acp-agent.mjs を本物の子プロセスとして起動し、
//   起動・ハンドシェイク・終了処理を実際のプロセスで検証する。
// 用語: ターン（turn）= 1 回のプロンプトに対するエージェントの処理単位。jobRef = そのターンを識別する参照
// （'turn-1' など）。オーケストレーターは jobRef でイベントとプロンプトを対応付ける。

/**
 * In-process fake connection. The adaptor hands its Client to `connect`;
 * the fake captures it so tests can drive inbound notifications, ext
 * methods, and permission requests exactly like a real child would.
 *
 * 日本語
 * プロセス内で動く偽の接続。アダプターは自分の Client を `connect` に渡すので、この偽物がそれを捕まえておき、
 * テストから受信方向の通知・拡張メソッド（ext method）・権限要求を本物の子プロセスと全く同じように発生させられる。
 * 【補足】2 方向の役割を持つ:
 * - アダプター→エージェント方向（initialize / newSession / prompt / cancel など）: 呼び出しを配列に記録し、
 *   テストが「何が呼ばれたか」を検証できるようにする。
 * - エージェント→アダプター方向（update / drain / speak など）: 捕まえた client のハンドラを呼んで、
 *   エージェントからの通知を模擬する。
 * prompt() は settle() が呼ばれるまで完了しない Promise を返し、「ターン実行中」の状態をテストが自由に作れる。
 */
class FakeConnection implements AcpConnectionLike {
  client!: Client;
  initialized!: Promise<Record<string, unknown>>;
  promptCalls: Array<Record<string, unknown>> = [];
  cancelCalls: Array<Record<string, unknown>> = [];
  extCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
  authCalls: Array<Record<string, unknown>> = [];
  sessionSeq = 0;
  /** Resolve the in-flight prompt; defaults to end_turn. （実行中のプロンプトを完了させる。既定の停止理由は end_turn） */
  settlePrompt: (stopReason?: string, error?: unknown) => void = () => {};
  /** Reject newSession once with this, then succeed. （newSession を一度だけこの値で失敗させ、以降は成功させる） */
  newSessionError: unknown = undefined;
  /** Reject initialize with this non-undefined value. （undefined 以外が入っていれば initialize をこの値で失敗させる） */
  initializeError: unknown = undefined;
  // 【補足】実行中プロンプトの Promise と、その resolve/reject を外から呼べるように保持したもの（settle() が使う）。
  private promptWaiter?: {
    promise: Promise<unknown>;
    resolve: (value: unknown) => void;
    reject: (reason?: unknown) => void;
  };

  constructor(
    private readonly initializeResponse: Record<string, unknown> = {},
  ) {}

  // 【補足】AcpAdaptor の connect オプションに渡す関数を返す。本物なら子プロセスを spawn する場面で、
  // client と onExit（子プロセス終了時のコールバック）を保存し、自分自身を接続として返す。
  // initialize 応答は画像入力対応・認証方式 openai を広告し、コンストラクタ引数で上書きできる。
  connect(): (
    client: Client,
    onExit: (info: { code: number | null; signal: string | null }) => void,
  ) => Promise<AcpConnectionLike> {
    return (client, onExit) => {
      this.client = client;
      this.onExit = onExit;
      this.initialized = Promise.resolve({
        agentInfo: { name: 'fake' },
        agentCapabilities: {
          promptCapabilities: { image: true },
        },
        authMethods: [{ id: 'openai' }],
        ...this.initializeResponse,
      });
      return Promise.resolve(this);
    };
  }

  onExit: (info: { code: number | null; signal: string | null }) => void =
    () => {};

  initialize(): Promise<Record<string, unknown>> {
    if (this.initializeError !== undefined) {
      return Promise.reject(this.initializeError);
    }
    return this.initialized;
  }

  authenticate(params: Record<string, unknown>): Promise<unknown> {
    this.authCalls.push(params);
    return Promise.resolve({});
  }

  // 【補足】セッション ID を 'acp-1', 'acp-2' ... と採番する。モードは 'default' を広告するので、
  // アダプターは「承認を求める」モードとして 'default' を選ぶ。
  newSession(): Promise<Record<string, unknown>> {
    if (this.newSessionError !== undefined) {
      const error = this.newSessionError;
      this.newSessionError = undefined;
      return Promise.reject(error);
    }
    this.sessionSeq += 1;
    return Promise.resolve({
      sessionId: `acp-${this.sessionSeq}`,
      modes: { availableModes: [{ id: 'default', name: 'Default' }] },
    });
  }

  // 【補足】`let resolve!:` で外に resolve/reject を取り出す「Deferred パターン」（Java の CompletableFuture を
  // 外から complete するのに近い）。settle() されるまでこのプロンプトは完了しない。
  prompt(params: Record<string, unknown>): Promise<{ stopReason?: string }> {
    this.promptCalls.push(params);
    let resolve!: (value: unknown) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<unknown>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    this.pendingStopReason = 'end_turn';
    this.promptWaiter = { promise, resolve, reject };
    return promise.then(() => ({ stopReason: this.pendingStopReason }));
  }

  pendingStopReason: string = 'end_turn';

  cancel(params: Record<string, unknown>): Promise<void> {
    this.cancelCalls.push(params);
    return Promise.resolve();
  }

  extMethod(
    method: string,
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    this.extCalls.push({ method, params });
    return Promise.resolve({});
  }

  setSessionMode(params: Record<string, unknown>): Promise<unknown> {
    this.setModeCalls.push(params);
    return Promise.resolve({});
  }

  setModeCalls: Array<Record<string, unknown>> = [];

  // 【補足】実行中のプロンプトを、指定した停止理由（stopReason）で完了させるか、error で失敗させる。
  settle(stopReason = 'end_turn', error?: unknown): void {
    const waiter = this.promptWaiter;
    this.promptWaiter = undefined;
    if (waiter === undefined) return;
    if (error !== undefined) waiter.reject(error);
    else {
      this.pendingStopReason = stopReason;
      waiter.resolve({});
    }
  }

  // Inbound helpers driving the adaptor's client handlers.
  // アダプターの client ハンドラを駆動する、受信方向（エージェント→アダプター）のヘルパー群。
  // 【補足】update=session/update 通知、drain=途中キューの取り出し要求（craft/drainMidTurnQueue）、
  // speak=ユーザーへの読み上げ要求、unknownMethod=未知の拡張メソッド。`as never` は型チェックを意図的に外すため。
  update(sessionId: string, update: Record<string, unknown>): void {
    void this.client.sessionUpdate({ sessionId, update } as never);
  }

  drain(sessionId: string): void {
    void this.client.extMethod?.('craft/drainMidTurnQueue', { sessionId });
  }

  speak(sessionId: string, message: string): void {
    void this.client.extMethod?.('qwen/control/live/speak-to-user', {
      callerSessionId: sessionId,
      message,
    });
  }

  unknownMethod(): void {
    void this.client.extMethod?.('some/other/method', {});
  }
}

// 【補足】ログ出力を抑止するためのダミー logger。`as unknown as LiveLogger` は型を強制変換する二段キャスト。
const logger: LiveLogger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
} as unknown as LiveLogger;

// 【補足】FakeConnection につながった AcpAdaptor を作るヘルパー（command は使われないので 'unused'）。
function makeAdaptor(connection: FakeConnection): AcpAdaptor {
  return new AcpAdaptor({
    name: 'acp',
    command: 'unused',
    defaultCwd: '/ws',
    logger,
    connect: connection.connect(),
  });
}

/** Collects events while subscribed; never resolves on its own. （購読中のイベントを集める。自分からは終了しない） */
// 【補足】adaptor.events() は非同期イテラブル（for await で読むストリーム）。バックグラウンドで読み続けて配列に溜め、
// テストは waitFor で「条件を満たすイベントが届くまで」待つ。session_closed でストリームが終わると ended が解決する。
function eventCollector(adaptor: AcpAdaptor, sessionId: string) {
  const events: BackendEvent[] = [];
  const subscribed = (async () => {
    for await (const event of adaptor.events({
      id: sessionId,
      adaptor: 'acp',
    })) {
      events.push(event);
    }
  })();
  return {
    events,
    /** Resolves once the given predicate holds over the collected events. （集めたイベントが条件を満たした時点で解決する。vi.waitFor で再試行する） */
    waitFor: async (
      predicate: (events: readonly BackendEvent[]) => boolean,
    ): Promise<readonly BackendEvent[]> => {
      await vi.waitFor(() => {
        if (!predicate(events)) throw new Error('events not ready');
      });
      return events;
    },
    /** Resolves when the stream ends (session_closed was consumed). （ストリーム終了時＝session_closed を受け取った時に解決する） */
    ended: subscribed.then(() => events),
  };
}

// 【補足】テストで作ったアダプター。afterEach で全部 close() し、子プロセスや資源の残留を防ぐ。
const adaptors: AcpAdaptor[] = [];

// 【補足】ジョブ単位の正確なキャンセルと、「承認を求める」権限モード選択のテスト群。
describe('AcpAdaptor exact cancellation and asking mode', () => {
  // 【補足】A（実行中）・B・C（キュー待ち）の 3 つを投入し、次を確認する:
  // 1. キュー待ちの B をキャンセル → 'stopped'（即削除）。エージェントへの cancel は送られず A は動き続ける。
  // 2. 同じ B や未知の jobRef をもう一度キャンセル → 'not_found'（古い参照は拒否）。
  // 3. A 完了後、B は turn_error 'cancelled' として報告され、C が次に開始される。
  // 4. 実行中の C をキャンセル → 'stopping'（停止要求中）。2 回目も 'stopping' で、cancel 送信は 1 回だけ。
  // 5. エージェントが cancelled で終わると turn_error になり、busy が解除される。
  it('removes queued B without cancelling active A and rejects stale refs', async () => {
    const connection = new FakeConnection();
    const adaptor = makeAdaptor(connection);
    adaptors.push(adaptor);
    const handle = await adaptor.createSession();
    const events = eventCollector(adaptor, handle.id);
    const first = await adaptor.prompt(handle, [{ type: 'text', text: 'A' }]);
    const second = await adaptor.prompt(handle, [{ type: 'text', text: 'B' }]);
    const third = await adaptor.prompt(handle, [{ type: 'text', text: 'C' }]);
    expect(await adaptor.cancelJob(handle, second.jobRef!)).toBe('stopped');
    expect(await adaptor.cancelJob(handle, second.jobRef!)).toBe('not_found');
    expect(await adaptor.cancelJob(handle, 'unknown')).toBe('not_found');
    expect(adaptor.isBusy(handle)).toBe(true);
    expect(connection.cancelCalls).toEqual([]);
    connection.update(handle.id, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'A result' },
    });
    connection.settle();
    await events.waitFor((items) =>
      items.some(
        (item) => item.type === 'turn_started' && item.jobRef === third.jobRef,
      ),
    );
    expect(events.events).toContainEqual({
      type: 'turn_error',
      jobRef: second.jobRef,
      error: 'cancelled',
    });
    expect(events.events).toContainEqual({
      type: 'turn_complete',
      jobRef: first.jobRef,
      summary: 'A result',
      detail: 'A result',
    });
    expect(await adaptor.cancelJob(handle, first.jobRef!)).toBe('not_found');
    expect(connection.cancelCalls).toEqual([]);
    expect(await adaptor.cancelJob(handle, third.jobRef!)).toBe('stopping');
    expect(await adaptor.cancelJob(handle, third.jobRef!)).toBe('stopping');
    expect(connection.cancelCalls).toEqual([{ sessionId: handle.id }]);
    expect(adaptor.isBusy(handle)).toBe(true);
    connection.settle('cancelled');
    await events.waitFor((items) =>
      items.some(
        (item) => item.type === 'turn_error' && item.jobRef === third.jobRef,
      ),
    );
    expect(adaptor.isBusy(handle)).toBe(false);
  });

  // 【補足】setSessionMode の完了を待ってから createSession() が解決することを確認する。
  // モード切替前にセッションが使われる（プロンプトが送られる）と、自動承認モードで動いてしまう危険があるため。
  it('awaits the advertised asking mode before exposing the new session', async () => {
    const connection = new FakeConnection();
    let finish!: () => void;
    vi.spyOn(connection, 'setSessionMode').mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({});
        }),
    );
    const adaptor = makeAdaptor(connection);
    adaptors.push(adaptor);
    let ready = false;
    const creating = adaptor.createSession().then((handle) => {
      ready = true;
      return handle;
    });
    await vi.waitFor(() =>
      expect(connection.setSessionMode).toHaveBeenCalled(),
    );
    expect(ready).toBe(false);
    expect(connection.promptCalls).toEqual([]);
    finish();
    await creating;
    expect(ready).toBe(true);
  });

  // 【補足】承認モードを設定できない 2 パターン（'unknown' = 対応モードが広告されない、
  // 'rejected' = setSessionMode が失敗）で、警告ログを出すこと、そして代わりに full access（全自動許可）を
  // 選ぶような危険な代替をしないことを確認する。
  it.each(['unknown', 'rejected'])(
    'warns when asking mode negotiation is %s without choosing full access',
    async (mode) => {
      const connection = new FakeConnection();
      if (mode === 'unknown')
        vi.spyOn(connection, 'newSession').mockResolvedValue({
          sessionId: 'unknown',
          modes: {
            availableModes: [
              { id: 'read-only', name: 'Read only' },
              { id: 'agent-full-access', name: 'Full access' },
            ],
          },
        });
      else
        vi.spyOn(connection, 'setSessionMode').mockRejectedValue(
          new Error('unsupported'),
        );
      const warn = vi.fn();
      const adaptor = new AcpAdaptor({
        name: 'mode-test',
        command: 'unused',
        defaultCwd: '/fixture',
        logger: { warn } as unknown as LiveLogger,
        connect: connection.connect(),
      });
      adaptors.push(adaptor);
      await adaptor.createSession();
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('manual approval is not guaranteed'),
      );
      expect(
        connection.setModeCalls.some(
          (call) => call['modeId'] === 'agent-full-access',
        ),
      ).toBe(false);
      if (mode === 'unknown') expect(connection.setModeCalls).toEqual([]);
    },
  );
});

// 【補足】各テスト後に、作成したアダプターを順に close()（子プロセス停止など）する。
afterEach(async () => {
  for (const adaptor of adaptors.splice(0)) await adaptor.close();
});

// 【補足】セッション管理と、prompt() の受領証（receipt: accepted / queued / rejected）に関するテスト群。
describe('AcpAdaptor sessions and receipts', () => {
  // 【補足】preflight()（事前の接続確認）で initialize が行われ、画像入力対応フラグが capabilities に反映されること、
  // 広告された認証方式（openai）で authenticate が試みられることを確認する。
  it('preflight initializes and captures image capability', async () => {
    const connection = new FakeConnection();
    const adaptor = makeAdaptor(connection);
    adaptors.push(adaptor);
    await adaptor.preflight();
    expect(adaptor.capabilities().imageInput).toBe(true);
    // authenticate was attempted (authMethods advertised openai)
    // authenticate が試みられた（authMethods に openai が広告されていたため）
    expect(connection.authCalls).toHaveLength(1);
  });

  // 【補足】偽タイマー（vi.useFakeTimers）で時間を 29 秒進めても、initialize が遅れて成功すれば preflight が成功することを確認する。
  // 以前のタイムアウト 10 秒では起動の遅いエージェントが失敗していたため、それを防ぐ回帰テスト。
  it('completes the handshake when initialize outlasts the old 10s budget', async () => {
    vi.useFakeTimers();
    try {
      const connection = new FakeConnection();
      let resolveInitialize!: (value: Record<string, unknown>) => void;
      connection.initialize = () =>
        new Promise((resolve) => {
          resolveInitialize = resolve;
        });
      const adaptor = makeAdaptor(connection);
      adaptors.push(adaptor);
      const preflight = adaptor.preflight();
      // The old 10s budget would have rejected here; the widened budget
      // still lets a slow handshake finish.
      // 旧来の 10 秒の制限ならここで失敗していた。広げた制限なら遅いハンドシェイクも完了できる。
      await vi.advanceTimersByTimeAsync(29_000);
      resolveInitialize({ agentCapabilities: {}, authMethods: [] });
      await preflight;
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】initialize が永遠に応答しない場合、ちょうど 30 秒（ACP_INIT_TIMEOUT_MS）で失敗することを確認する。
  // 29.999 秒時点では未確定、30 秒で "did not initialize" エラー、という境界値テスト。
  // preflight の結果を then で「エラーなら値として返す」形に変換し、未処理の rejection を避けつつ settled を観測している。
  it('rejects native ACP initialization at the 30 second deadline', async () => {
    vi.useFakeTimers();
    try {
      const connection = new FakeConnection();
      connection.initialize = () => new Promise(() => {});
      const adaptor = makeAdaptor(connection);
      adaptors.push(adaptor);
      expect(ACP_INIT_TIMEOUT_MS).toBe(30_000);
      let settled = false;
      const result = adaptor.preflight().then(
        () => undefined,
        (error: unknown) => error,
      );
      void result.finally(() => {
        settled = true;
      });
      // Let the async connect seam settle and arm the deadline.
      // 非同期の connect 部分を完了させ、期限タイマーを仕掛けさせる。
      await vi.advanceTimersByTimeAsync(0);

      await vi.advanceTimersByTimeAsync(ACP_INIT_TIMEOUT_MS - 1);
      expect(settled).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      await expect(result).resolves.toMatchObject({
        message: "acp backend 'acp' did not initialize",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】command が npx のようなパッケージランナー（package runner）の場合、初回はパッケージのダウンロードで
  // 時間がかかるため、初期化の制限時間が ACP_PACKAGE_RUNNER_INIT_TIMEOUT_MS（5 分）に延びることを確認する。
  it('allows five minutes for a cold package-runner adapter bootstrap', async () => {
    vi.useFakeTimers();
    try {
      const connection = new FakeConnection();
      connection.initialize = () => new Promise(() => {});
      const adaptor = new AcpAdaptor({
        name: 'acp',
        command: '/opt/homebrew/bin/npx',
        defaultCwd: '/ws',
        logger,
        connect: connection.connect(),
      });
      adaptors.push(adaptor);

      let settled = false;
      const result = adaptor.preflight().then(
        () => undefined,
        (error: unknown) => error,
      );
      void result.finally(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(0);

      await vi.advanceTimersByTimeAsync(ACP_PACKAGE_RUNNER_INIT_TIMEOUT_MS - 1);
      expect(settled).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      await expect(result).resolves.toMatchObject({
        message: "acp backend 'acp' did not initialize",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】initialize が Error ではない JSON-RPC エラーオブジェクト（{code, message}）で失敗した場合でも、
  // "[object Object]" ではなく読めるメッセージ（メッセージ + code）に変換されることを確認する。
  it('renders structured initialize rejections as readable errors', async () => {
    const connection = new FakeConnection();
    connection.initializeError = {
      code: -32_602,
      message: 'Unsupported protocol version',
    };
    const adaptor = makeAdaptor(connection);
    adaptors.push(adaptor);

    await expect(adaptor.preflight()).rejects.toThrow(
      "acp backend 'acp' failed to initialize: Unsupported protocol version (code -32602)",
    );
  });

  // 【補足】newSession が認証要求エラー（code -32000 = auth_required）を返したら、authenticate してから
  // newSession を再試行し、セッション作成が成功することを確認する。
  it('authenticates and retries when newSession returns auth_required', async () => {
    const connection = new FakeConnection();
    connection.newSessionError = Object.assign(new Error('auth required'), {
      code: -32000,
    });
    const adaptor = makeAdaptor(connection);
    adaptors.push(adaptor);
    const handle = await adaptor.createSession({ cwd: '/ws' });
    expect(handle.adaptor).toBe('acp');
    expect(connection.authCalls.length).toBeGreaterThanOrEqual(1);
  });

  // 【補足】待機中のセッションへのプロンプトは即 accepted（jobRef 'turn-1'）になり、
  // turn_started → activity（途中のメッセージ）→ turn_complete（要約付き）の順でイベントが出ることを確認する。
  it('accepts an idle prompt and emits turn lifecycle events', async () => {
    const connection = new FakeConnection();
    const adaptor = makeAdaptor(connection);
    adaptors.push(adaptor);
    await adaptor.preflight();
    const handle = await adaptor.createSession({ cwd: '/ws' });

    const collector = eventCollector(adaptor, handle.id);
    const receipt = await adaptor.prompt(handle, [
      { type: 'text', text: 'do it' },
    ]);
    expect(receipt).toEqual({ status: 'accepted', jobRef: 'turn-1' });
    connection.update(handle.id, {
      sessionUpdate: 'agent_message_chunk',
      content: { text: 'working' },
    });
    connection.settle('end_turn');
    const events = await collector.waitFor((collected) =>
      collected.some((event) => event.type === 'turn_complete'),
    );

    expect(events).toEqual([
      { type: 'turn_started', jobRef: 'turn-1' },
      { type: 'activity', jobRef: 'turn-1', kind: 'message', text: 'working' },
      {
        type: 'turn_complete',
        jobRef: 'turn-1',
        summary: 'working',
        detail: 'working',
      },
    ]);
  });

  // 【補足】ターン実行中にエージェントから来た権限要求が、そのターンの jobRef（'turn-1'）に紐づけられることを確認する。
  // オーケストレーターがどのタスクの権限要求かをユーザーに伝えるために必要。
  it('attributes permission requests to the active turn', async () => {
    const connection = new FakeConnection();
    const adaptor = makeAdaptor(connection);
    adaptors.push(adaptor);
    const handle = await adaptor.createSession({ cwd: '/ws' });
    const collector = eventCollector(adaptor, handle.id);

    void adaptor.prompt(handle, [{ type: 'text', text: 'do it' }]);
    const vote = connection.client.requestPermission({
      sessionId: handle.id,
      toolCall: { name: 'Bash', command: 'rm -rf /tmp' },
      options: [{ optionId: 'allow', name: 'Allow once' }],
    } as never);
    const events = await collector.waitFor((collected) =>
      collected.some((event) => event.type === 'permission_request'),
    );

    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'permission_request',
        jobRef: 'turn-1',
        requestId: 'perm-1',
      }),
    );
    await adaptor.respondPermission(handle, 'perm-1', 'allow');
    await vote;
    connection.settle();
  });

  // 【補足】ACP の停止理由（stopReason）が turn_error の error 文字列に変換されることを確認する
  // （'cancelled' はそのまま、'refusal' は「エージェントが継続を拒否した」という説明文）。
  it('maps stopReasons to turn_error semantics', async () => {
    const connection = new FakeConnection();
    const adaptor = makeAdaptor(connection);
    adaptors.push(adaptor);
    const handle = await adaptor.createSession({ cwd: '/ws' });

    const cases: Array<[string, string]> = [
      ['cancelled', 'cancelled'],
      ['refusal', 'the agent declined to continue the task'],
    ];
    for (const [stopReason, expected] of cases) {
      const collector = eventCollector(adaptor, handle.id);
      await adaptor.prompt(handle, [{ type: 'text', text: 'go' }]);
      connection.settle(stopReason);
      const events = await collector.waitFor((collected) =>
        collected.some((event) => event.type === 'turn_error'),
      );
      expect(events[events.length - 1]).toMatchObject({
        type: 'turn_error',
        error: expected,
      });
    }
  });

  // 【補足】ステアリング（実行中ターンへの追加指示）の正直な報告を確認する:
  // - エージェントがまだ一度も drain（途中キューの取り出し）をしていない間は、本当に合流できるか分からないので 'queued'。
  // - drain を観測した後は 'accepted' + joinedActiveTurn=true（実行中の turn-1 に合流）になる。
  it('steers into the drain queue once the agent has drained', async () => {
    const connection = new FakeConnection();
    const adaptor = makeAdaptor(connection);
    adaptors.push(adaptor);
    await adaptor.preflight();
    const handle = await adaptor.createSession({ cwd: '/ws' });
    await adaptor.prompt(handle, [{ type: 'text', text: 'first' }]);
    expect(adaptor.isBusy(handle)).toBe(true);

    // Before any drain: honest 'queued', never a joinedActiveTurn lie.
    // drain 前は正直に 'queued' を返し、joinedActiveTurn という嘘はつかない。
    const before = await adaptor.prompt(
      handle,
      [{ type: 'text', text: 'also this' }],
      { steer: true },
    );
    expect(before).toMatchObject({ status: 'queued' });

    connection.drain(handle.id);
    const after = await adaptor.prompt(
      handle,
      [{ type: 'text', text: 'and that' }],
      { steer: true },
    );
    expect(after).toMatchObject({
      status: 'accepted',
      joinedActiveTurn: true,
      jobRef: 'turn-1',
    });
  });

  // 【補足】実行中に送られたプロンプトは 'queued'（jobRef 'turn-2' を先に発行）となり、
  // 最初のターン完了後に自動で 2 回目の prompt として送られることを確認する。イベント順も検証する。
  it('delivers queued prompts and undrained steers after the turn ends', async () => {
    const connection = new FakeConnection();
    const adaptor = makeAdaptor(connection);
    adaptors.push(adaptor);
    const handle = await adaptor.createSession({ cwd: '/ws' });
    await adaptor.prompt(handle, [{ type: 'text', text: 'first' }]);
    const queued = await adaptor.prompt(handle, [
      { type: 'text', text: 'second task' },
    ]);
    expect(queued).toMatchObject({ status: 'queued', jobRef: 'turn-2' });

    const collector = eventCollector(adaptor, handle.id);
    connection.settle('end_turn');
    await vi.waitFor(() => {
      expect(connection.promptCalls).toHaveLength(2);
    });
    connection.settle('end_turn');
    const events = await collector.waitFor(
      (collected) =>
        collected.filter((event) => event.type === 'turn_complete').length ===
        2,
    );
    // The queued prompt starts under its pre-minted jobRef, not a new one.
    // キューされたプロンプトは、新しい jobRef ではなく事前に発行済みの jobRef で開始する。
    expect(
      events.map(
        (event) => `${event.type}:${'jobRef' in event ? event.jobRef : ''}`,
      ),
    ).toEqual([
      'turn_started:turn-1',
      'turn_complete:turn-1',
      'turn_started:turn-2',
      'turn_complete:turn-2',
    ]);
  });

  // 【補足】実行中ターン + キュー 8 件で満杯になり、9 件目は rejected（note に 'queue is full'）になることを確認する。
  // 無制限に溜めるとメモリや待ち時間が増え続けるため上限を設けている。
  it('rejects when the queue is full', async () => {
    const connection = new FakeConnection();
    const adaptor = makeAdaptor(connection);
    adaptors.push(adaptor);
    const handle = await adaptor.createSession({ cwd: '/ws' });
    await adaptor.prompt(handle, [{ type: 'text', text: 'first' }]);
    for (let index = 0; index < 8; index++) {
      await adaptor.prompt(handle, [{ type: 'text', text: `q${index}` }]);
    }
    const overflow = await adaptor.prompt(handle, [
      { type: 'text', text: 'one too many' },
    ]);
    expect(overflow).toMatchObject({ status: 'rejected' });
    expect(String(overflow.note)).toContain('queue is full');
  });

  // 【補足】子プロセスが異常終了（onExit code 1）したとき:
  // 1. 実行中ターンは turn_error、続いて session_closed がイベントとして通知される。
  // 2. 古いハンドルへのプロンプトは rejected。
  // 3. 次の createSession で子プロセスが新しい世代（generation）として再起動され、正常に使える。
  it('surfaces a crashed child to every session and rejects stale handles', async () => {
    const connection = new FakeConnection();
    const adaptor = makeAdaptor(connection);
    adaptors.push(adaptor);
    const handle = await adaptor.createSession({ cwd: '/ws' });
    await adaptor.prompt(handle, [{ type: 'text', text: 'running' }]);

    const collector = eventCollector(adaptor, handle.id);
    connection.onExit({ code: 1, signal: null });
    const events = await collector.ended;
    // Cascade order: busy turn errored, then closed.
    // 連鎖の順序: 実行中ターンがエラーになり、その後セッションが閉じる。
    expect(events.map((event) => event.type)).toEqual([
      'turn_started',
      'turn_error',
      'session_closed',
    ]);

    const stale = await adaptor.prompt(handle, [
      { type: 'text', text: 'again' },
    ]);
    expect(stale).toMatchObject({ status: 'rejected' });

    // The next createSession respawns a fresh generation and works.
    // 次の createSession は新しい世代の子プロセスを起動し、正常に動作する。
    const fresh = await adaptor.createSession({ cwd: '/ws' });
    expect(fresh.id).toBe('acp-2');
    const freshReceipt = await adaptor.prompt(fresh, [
      { type: 'text', text: 'after respawn' },
    ]);
    expect(freshReceipt).toMatchObject({ status: 'accepted' });
  });

  // 【補足】バックグラウンドタスクの状態通知（_meta.source が background_*）は最終回答（turn_complete の summary）にも
  // activity にも含めないことを確認する。一方バックグラウンドターン自身の返信（qwenDiscreteMessage + backgroundTurn）は
  // 最終回答には混ぜないが、activity としてライブの書き起こしには届ける。
  it('keeps background status out of the main answer', async () => {
    const connection = new FakeConnection();
    const adaptor = makeAdaptor(connection);
    adaptors.push(adaptor);
    const handle = await adaptor.createSession();
    const collector = eventCollector(adaptor, handle.id);
    const receipt = await adaptor.prompt(handle, [
      { type: 'text', text: 'work' },
    ]);
    connection.update(handle.id, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'answer' },
    });
    for (const source of [
      'background_task_completed',
      'background_notification',
      'background_notification_turn_started',
    ]) {
      connection.update(handle.id, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'background status' },
        _meta: { source },
      });
    }
    // The background turn's own reply rides the discrete/backgroundTurn
    // markers rather than a status source: it stays out of the foreground
    // answer but still reaches the live transcript as an activity.
    // バックグラウンドターン自身の返信は、状態通知の source ではなく discrete/backgroundTurn マーカーで運ばれる。
    // 前景の回答には入らないが、activity としてライブの書き起こし（transcript）には届く。
    connection.update(handle.id, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'background reply' },
      _meta: {
        source: 'background_notification_response',
        qwenDiscreteMessage: true,
        backgroundTurn: { turnId: 'bg-1' },
      },
    });
    connection.update(handle.id, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: ' tail' },
    });
    connection.settle();
    const events = await collector.waitFor((items) =>
      items.some((item) => item.type === 'turn_complete'),
    );
    expect(events).toContainEqual({
      type: 'turn_complete',
      jobRef: receipt.jobRef,
      summary: 'answer tail',
      detail: 'answer tail',
    });
    expect(
      events.flatMap((event) =>
        event.type === 'activity' && event.kind === 'message'
          ? [event.text]
          : [],
      ),
    ).toEqual(['answer', 'background reply', ' tail']);
  });

  // 【補足】アダプターが扱わない拡張メソッドには JSON-RPC の method-not-found（-32601）を返すことを確認する。
  // エージェントは -32601 を見て「この機能はクライアントが非対応」と判断できるため、勝手に成功を返してはいけない。
  it.each(['_qwencode/start_turn', '_probe/unknown'])(
    'preserves method-not-found for %s',
    async (method) => {
      const connection = new FakeConnection();
      const adaptor = makeAdaptor(connection);
      adaptors.push(adaptor);
      const handle = await adaptor.createSession();
      const error = await connection.client.extMethod!(method, {
        sessionId: handle.id,
      }).catch((error: unknown) => error);
      expect(error).toBeInstanceOf(RequestError);
      expect(error).toMatchObject({ code: -32601 });
    },
  );

  // 【補足】エージェントからの speak-to-user 拡張メソッドが 'speak' イベント（音声で読み上げる内容）になること、
  // 未知の sessionUpdate 種別は例外にせず無視されることを確認する。
  it('responds to speak-to-user and ignores unknown ext methods', async () => {
    const connection = new FakeConnection();
    const adaptor = makeAdaptor(connection);
    adaptors.push(adaptor);
    const handle = await adaptor.createSession({ cwd: '/ws' });
    const collector = eventCollector(adaptor, handle.id);

    connection.speak(handle.id, 'the tests passed');
    connection.update(handle.id, {
      sessionUpdate: 'something-unknown',
      anything: true,
    });
    // Unknown update kinds never throw; speak lands as a speak event.
    // 未知の update 種別で例外は起きず、speak は speak イベントとして届く。
    const events = await collector.waitFor((collected) =>
      collected.some((event) => event.type === 'speak'),
    );
    expect(events).toContainEqual({ type: 'speak', text: 'the tests passed' });
  });
});

// 【補足】本物の子プロセス（Node.js で test-fixtures/fake-acp-agent.mjs を実行）を使うライフサイクルのテスト群。
// FakeConnection では確認できない、spawn・stdio 上の JSON-RPC・プロセス終了処理を検証する。
describe('AcpAdaptor real child lifecycle', () => {
  const fixturePath = join(
    fileURLToPath(
      new URL('../../test-fixtures/fake-acp-agent.mjs', import.meta.url),
    ),
  );

  // 【補足】現在の Node.js 実行ファイル（process.execPath）でフィクスチャのエージェントを起動するアダプターを作る。
  function spawnedAdaptor(): AcpAdaptor {
    return new AcpAdaptor({
      name: 'acp',
      command: process.execPath,
      args: [fixturePath],
      defaultCwd: '/tmp',
      logger,
    });
  }

  // 【補足】起動 → 初期化 → セッション作成 → プロンプト → エコー応答 → ターン完了、の一連の往復を確認する。
  it('spawns, initializes, runs a prompt round-trip, and closes', async () => {
    const adaptor = spawnedAdaptor();
    adaptors.push(adaptor);
    await adaptor.preflight();
    expect(adaptor.capabilities().imageInput).toBe(true);
    const handle = await adaptor.createSession({ cwd: '/tmp' });

    const collector = eventCollector(adaptor, handle.id);
    const receipt = await adaptor.prompt(handle, [
      { type: 'text', text: 'hello fixture' },
    ]);
    expect(receipt).toMatchObject({ status: 'accepted', jobRef: 'turn-1' });
    const events = await collector.waitFor((collected) =>
      collected.some((event) => event.type === 'turn_complete'),
    );
    expect(events).toEqual([
      { type: 'turn_started', jobRef: 'turn-1' },
      {
        type: 'activity',
        jobRef: 'turn-1',
        kind: 'message',
        text: 'echo: hello fixture',
      },
      {
        type: 'turn_complete',
        jobRef: 'turn-1',
        summary: 'echo: hello fixture',
        detail: 'echo: hello fixture',
      },
    ]);
  });

  // 【補足】close() 中に子プロセスの kill が失敗した場合の扱いを確認する:
  // 1. close() を 2 回呼んでも同じ Promise が返る（二重実行しない）。失敗はそのまま伝わる。
  // 2. 失敗しても child の参照は保持され（孤児プロセスを防ぐため）、閉じかけ状態なので preflight は 'closed' で拒否される。
  // 3. もう一度 close() すると kill が再試行され、子プロセスが確実に終了して参照が消える。
  // private フィールド child には `as unknown as { child: ... }` で型を変えてアクセスしている。
  it('retains a failed child shutdown handle and retries it without allowing new work', async () => {
    const adaptor = spawnedAdaptor();
    adaptors.push(adaptor);
    await adaptor.preflight();
    const owned = adaptor as unknown as { child: ChildProcess | undefined };
    const child = owned.child!;
    const kill = vi.spyOn(child, 'kill').mockImplementationOnce(() => {
      throw new Error('Synthetic signal failure');
    });
    const first = adaptor.close();
    expect(adaptor.close()).toBe(first);
    await expect(first).rejects.toThrow('Synthetic signal failure');
    expect(owned.child).toBe(child);
    await expect(adaptor.preflight()).rejects.toThrow('closed');
    await adaptor.close();
    expect(owned.child).toBeUndefined();
    expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
    expect(kill).toHaveBeenCalledTimes(2);
  });

  // 【補足】初期化直後にクラッシュする子プロセスの場合、30 秒のタイムアウトを待たずに即座（5 秒未満）に失敗することを確認する。
  // プロセス終了を検知して待機を打ち切る仕組みの回帰テスト。
  it('fails preflight in milliseconds when the child crashes at boot', async () => {
    const adaptor = new AcpAdaptor({
      name: 'acp',
      command: process.execPath,
      args: [fixturePath],
      defaultCwd: '/tmp',
      logger,
      env: { FAKE_ACP_MODE: 'crash-after-init' },
    });
    adaptors.push(adaptor);
    const started = Date.now();
    await expect(adaptor.preflight()).rejects.toThrow();
    // The handshake timeout must not be the failure path.
    // ハンドシェイクのタイムアウトによって失敗してはならない（終了検知で失敗すべき）。
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});
