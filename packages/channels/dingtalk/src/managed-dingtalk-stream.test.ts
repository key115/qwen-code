/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./managed-dingtalk-deps.ts の createManagedDingtalkDeps() が返す
// createStreamClient()（DingTalk Stream モードの WebSocket 接続ラッパー）の振る舞いを検証するテスト。
// 本物の SDK（dingtalk-stream-sdk-nodejs）の DWClient を vi.mock で偽物に差し替え、次の点を確認する:
// - 初回接続の失敗は呼び出し元へ伝える（ただし appsecret を含む SDK のエラーオブジェクトは漏らさない）
// - 再接続の失敗は飲み込み、リトライタイマーで再試行し続ける（永久に「聞こえない」状態にしない）
// - 受信フレームの ACK（SUCCESS / LATER）、壊れたフレームで落ちないこと、生フレームをログに出さないこと
// - disconnect 後に遅れて開いたソケット（ゾンビ）を確実に閉じること
// テスト名の (R1-9) や (#17173 R12) は、元のレビュー指摘（Issue/PR の review round 番号）への参照。
// 実際の呼び出し元は ./managed-dingtalk-adapter.ts（this.deps.createStreamClient(...)）。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// 【補足】vi.hoisted() は vi.mock() のファクトリより先に評価される値を作るための仕組み。
// vi.mock はファイル先頭へ巻き上げ（hoist）られるため、通常の const はファクトリから参照できない。
// このオブジェクトを偽 SDK とテスト本体の両方から読み書きし、「SDK の挙動の切り替え」と
// 「呼ばれた回数などの記録」を共有する（Java でいう static なテスト用フィールドに近い）。
// - behavior: connect() を成功させるか失敗させるか / calls: connect() の呼び出し回数
// - disconnects: disconnect() 回数 / connectGate: 外から解放するまで connect() を待たせるゲート
// - registered: ラッパーが登録したコールバック / acks: SDK の send() で返した ACK の記録
const mockState = vi.hoisted(() => ({
  behavior: 'ok' as 'ok' | 'fail',
  calls: 0,
  disconnects: 0,
  connectGate: null as null | { promise: Promise<void>; resolve: () => void },
  instance: null as unknown as { onDownStream: (data: unknown) => void },
  registered: null as null | { topic: unknown; cb: (m: unknown) => void },
  acks: [] as Array<{ id: string; payload: { status: string } }>,
  // The options the deps wrapper passed to the SDK constructor (R12).
  // （訳）deps ラッパーが SDK のコンストラクタに渡したオプション（R12）。
  constructorOptions: null as unknown,
  // Mirror the SDK getEndpoint() credential log when armed (R12).
  // （訳）有効化されている場合、SDK の getEndpoint() が出す認証情報入りログを再現する（R12）。
  logEndpoint: false,
  getEndpointCalls: 0,
  // Whether the constructed socket ever emits 'open'. The real SDK resolves
  // connect() on construction; the deps wrapper must wait for 'open' (R10-1).
  // （訳）生成したソケットが 'open' を発火するかどうか。本物の SDK は生成した時点で connect() を
  // 解決してしまうので、deps ラッパー側で 'open' を待たなければならない（R10-1）。
  socketOpen: true,
  // When the socket never opens, emit this event instead (R12).
  // （訳）ソケットが開かない場合、代わりにこのイベントを発火する（R12）。
  socketFailEvent: null as null | 'error' | 'close',
  socket: null as null | {
    readyState: number;
    on: (e: string, cb: (...a: unknown[]) => void) => void;
    off: (e: string, cb: (...a: unknown[]) => void) => void;
    emit: (e: string, ...a: unknown[]) => void;
  },
}));

// 【補足】dingtalk-stream-sdk-nodejs を丸ごと偽物に置き換える。本物と同じ形（config / getEndpoint /
// onDownStream / registerCallbackListener / send / connect / disconnect）を持たせ、
// ラッパーが SDK のどの部分に依存しているかをテストで固定（pin）する。
vi.mock('dingtalk-stream-sdk-nodejs', () => {
  class DWClient {
    config: {
      clientId?: string;
      clientSecret?: string;
      autoReconnect: boolean;
      subscriptions: Array<{ type: string; topic: string }>;
    };
    debug = false;
    socket: unknown = null;
    constructor(options?: unknown) {
      mockState.constructorOptions = options;
      const opts = options as
        | { clientId?: string; clientSecret?: string }
        | undefined;
      this.config = {
        clientId: opts?.clientId,
        clientSecret: opts?.clientSecret,
        autoReconnect: true,
        subscriptions: [],
      };
      mockState.instance = this as unknown as typeof mockState.instance;
    }
    // Mirror the real SDK's structure: connect() awaits getEndpoint(), and the
    // credential log lives in getEndpoint(), not in connect(). The wrapper
    // replaces getEndpoint with its own silent discovery (#17173 R11), so this
    // log is what must never run.
    // 日本語
    // 本物の SDK と同じ構造にしている: connect() は getEndpoint() を await し、認証情報のログは
    // connect() ではなく getEndpoint() の中にある。ラッパーは getEndpoint を独自の「ログを出さない」
    // エンドポイント探索に置き換えている（#17173 R11）ので、このログは決して実行されてはならない。
    async getEndpoint(): Promise<this> {
      mockState.getEndpointCalls += 1;
      if (mockState.logEndpoint) {
        // eslint-disable-next-line no-console -- mirrors the real SDK credential log
        console.log('getEndpoint config', {
          clientSecret: this.config.clientSecret,
        });
      }
      return this;
    }
    // Simulate the SDK dispatch: it console.log()s every raw frame (ungated by
    // its debug flag) and JSON.parse + routes with NO error boundary — the deps
    // wrapper must suppress the log (R3-4) and provide the boundary (R3-1).
    // 日本語
    // SDK の受信処理を再現: 生フレームを毎回 console.log() し（debug フラグに関係なく）、
    // JSON.parse してルーティングするが、エラー境界（try/catch）が無い。deps ラッパーは
    // このログを抑止し（R3-4）、エラー境界を提供しなければならない（R3-1）。
    onDownStream(data: unknown): void {
      // eslint-disable-next-line no-console -- mirrors the real SDK's raw-frame log
      console.log(data);
      const msg = JSON.parse(data as string) as {
        type?: string;
        headers?: { messageId?: string };
      };
      if (msg.type === 'CALLBACK' && mockState.registered) {
        mockState.registered.cb(msg);
      }
    }
    registerCallbackListener(topic: unknown, cb: (m: unknown) => void): void {
      mockState.registered = { topic, cb };
    }
    send(id: string, payload: { status: string }): void {
      mockState.acks.push({ id, payload });
    }
    async connect(): Promise<void> {
      mockState.calls += 1;
      await this.getEndpoint();
      if (mockState.connectGate) {
        await mockState.connectGate.promise;
      }
      if (mockState.behavior === 'fail') {
        // Mirror an AxiosError: config is an own enumerable property and
        // toJSON() includes config.url, which carries the gettoken appsecret.
        // 日本語
        // AxiosError を再現: config は列挙可能な自身のプロパティで、toJSON() には config.url が含まれ、
        // その URL には gettoken の appsecret（アプリの秘密鍵）が入っている。
        // 【補足】つまりエラーを JSON.stringify したりログに出したりすると秘密鍵が漏れる。
        const error = new Error('getEndpoint failed') as Error & {
          config: { url: string };
          toJSON: () => unknown;
        };
        error.config = {
          url: 'https://oapi.dingtalk.com/gettoken?appkey=AK&appsecret=SUPERSECRET',
        };
        error.toJSON = () => ({ message: error.message, config: error.config });
        throw error;
      }
      // Mirror the SDK: construct the socket and resolve on construction; the
      // 'open' event (emitted async) is what actually makes the stream live.
      // 日本語
      // SDK を再現: ソケットを生成した時点で解決する。ストリームが実際に使える状態になるのは、
      // 非同期に発火する 'open' イベントの後。
      // 【補足】setImmediate で 'open'（または error/close）を次のイベントループ周回で発火させ、
      // 実際の WebSocket の非同期な接続完了を模している。
      const listeners = new Map<string, Set<(...a: unknown[]) => void>>();
      const socket = {
        readyState: 0,
        on: (e: string, cb: (...a: unknown[]) => void) => {
          if (!listeners.has(e)) listeners.set(e, new Set());
          listeners.get(e)!.add(cb);
        },
        off: (e: string, cb: (...a: unknown[]) => void) => {
          listeners.get(e)?.delete(cb);
        },
        emit: (e: string, ...a: unknown[]) => {
          listeners.get(e)?.forEach((cb) => cb(...a));
        },
      };
      this.socket = socket;
      mockState.socket = socket;
      if (mockState.socketOpen) {
        setImmediate(() => {
          socket.readyState = 1;
          socket.emit('open');
        });
      } else if (mockState.socketFailEvent) {
        const event = mockState.socketFailEvent;
        setImmediate(() => {
          socket.emit(event);
        });
      }
    }
    disconnect(): void {
      mockState.disconnects += 1;
    }
  }
  return {
    DWClient,
    TOPIC_ROBOT: 'robot',
    EventAck: { SUCCESS: 'SUCCESS', LATER: 'LATER' },
  };
});

import { createManagedDingtalkDeps } from './managed-dingtalk-deps.js';

// 【補足】テスト用設定。pollInterval はこのファイルの検証対象では直接使わない。
const SETTINGS = {
  clientId: 'robot-app',
  clientSecret: 'secret',
  pollInterval: 2_000,
};

// 【補足】DingTalk Stream が送ってくる「ロボット宛てメッセージ」の生フレーム（JSON 文字列）を作る。
// headers.messageId が ACK の宛先 ID になる。
function robotFrame(messageId: string): string {
  return JSON.stringify({
    type: 'CALLBACK',
    headers: { messageId, topic: 'robot' },
    data: '{"msgId":"m1"}',
  });
}

// 【補足】各テストの前に共有モック状態を初期値へ戻し、テスト間で状態が漏れないようにする。
beforeEach(() => {
  mockState.behavior = 'ok';
  mockState.calls = 0;
  mockState.disconnects = 0;
  mockState.connectGate = null;
  mockState.registered = null;
  mockState.acks = [];
  mockState.constructorOptions = null;
  mockState.logEndpoint = false;
  mockState.getEndpointCalls = 0;
  mockState.socketOpen = true;
  mockState.socketFailEvent = null;
  mockState.socket = null;
  // The wrapper's own endpoint discovery uses fetch (#17173 R11).
  // （訳）ラッパー独自のエンドポイント探索は fetch を使う（#17173 R11）。
  // 【補足】gettoken（アクセストークン取得）と接続先エンドポイント取得の 2 種類の HTTP 呼び出しを、
  // URL で見分けて成功応答を返すスタブ。
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => ({
      ok: true,
      json: async () =>
        String(url).includes('gettoken')
          ? { access_token: 'token' }
          : { endpoint: 'wss://fake.invalid', ticket: 'tk' },
    })),
  );
});

// 【補足】偽タイマー・グローバルスタブ・spy を毎回元に戻す。
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// 【補足】初回接続まわり。「初回の失敗は呼び出し元へ例外として伝える」「一度つながった後の再接続失敗は
// 飲み込んで自動リトライする」という非対称な方針を検証する。初回失敗を握りつぶすと、
// 設定ミス（認証情報の誤り等）なのに「起動成功」に見えてしまうため。
describe('managed DingTalk stream connect (R1-9)', () => {
  it('the first connect failure propagates — no healthy start on a dead stream', async () => {
    mockState.behavior = 'fail';
    const { createStreamClient } = createManagedDingtalkDeps();
    const stream = createStreamClient(SETTINGS, () => true);
    // The failure must surface, but the SDK error object (which serializes the
    // gettoken appsecret) must not escape — redact the payload, not the failure.
    // 日本語
    // 失敗は表に出さなければならないが、SDK のエラーオブジェクト（シリアライズすると gettoken の
    // appsecret が含まれる）は外へ漏らしてはならない。失敗自体ではなく、中身を伏せる（redact）。
    const rejection = await stream.connect().then(
      () => undefined,
      (error) => error,
    );
    expect(rejection).toBeInstanceOf(Error);
    expect(String(rejection.message)).toContain('connect failed');
    expect(JSON.stringify(rejection)).not.toContain('SUPERSECRET');
  });

  // 【補足】ソケットが永遠に開かない（wss のアップグレードがプロキシ等でブロックされた）ケース。
  // 偽タイマーで約 20 秒の接続タイムアウトを経過させ、connect() が reject されることを確認する。
  it('a socket that never opens rejects the first connect, not a deaf start (R10-1)', async () => {
    vi.useFakeTimers();
    // The SDK resolves connect() on construction; a blocked wss: upgrade means
    // 'open' never fires. The wrapper must reject, not report a healthy start.
    // 日本語
    // SDK は生成時点で connect() を解決する。wss: のアップグレードがブロックされると 'open' は
    // 発火しない。ラッパーは「正常に起動した」と報告せず reject しなければならない。
    mockState.socketOpen = false;
    const { createStreamClient } = createManagedDingtalkDeps();
    const stream = createStreamClient(SETTINGS, () => true);
    const connecting = stream.connect();
    const assertion = expect(connecting).rejects.toThrow('connect failed');
    await vi.advanceTimersByTimeAsync(21_000);
    await assertion;
    // The timeout must also close the socket the abandoned attempt opened, so
    // no zombie keeps the heartbeat armed (R11 deps).
    // 日本語
    // タイムアウト時には、放棄した接続試行が開いたソケットも閉じなければならない。
    // そうしないとゾンビ接続がハートビートを動かし続けてしまう（R11 deps）。
    expect(mockState.disconnects).toBeGreaterThanOrEqual(1);
    stream.disconnect();
  });

  // 【補足】失敗→リトライタイマー設定→次の手動 connect 成功、の順に起きたとき、古いリトライタイマーが
  // 残って 4 回目の余計な接続を始めないことを確認する。
  it('a successful connect clears a stale retry timer (R11 deps)', async () => {
    // Keep setImmediate real so the mock socket's async 'open' fires.
    // （訳）setImmediate は本物のままにして、モックソケットの非同期な 'open' が発火するようにする。
    // 【補足】toFake で偽物にするタイマー API を限定している（setImmediate まで偽物にすると 'open' が来ない）。
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    });
    const { createStreamClient } = createManagedDingtalkDeps();
    const stream = createStreamClient(SETTINGS, () => true);
    await stream.connect(); // call 1 succeeds, everConnected = true （1 回目は成功し everConnected が立つ）
    mockState.behavior = 'fail';
    await stream.connect(); // call 2 fails, arms the retry （2 回目は失敗しリトライを予約）
    expect(mockState.calls).toBe(2);
    mockState.behavior = 'ok';
    await stream.connect(); // call 3 succeeds, must clear the stale retry （3 回目は成功し、古いリトライを解除しなければならない）
    expect(mockState.calls).toBe(3);
    // Past the retry interval: the cleared timer must not fire a fourth connect.
    // （訳）リトライ間隔を過ぎても、解除済みのタイマーが 4 回目の connect を起こしてはならない。
    await vi.advanceTimersByTimeAsync(6_000);
    expect(mockState.calls).toBe(3);
    stream.disconnect();
  });

  // 【補足】一度接続に成功した後（everConnected）の失敗は例外にせず resolve する。
  it('a reconnect failure after a successful connect is swallowed', async () => {
    const { createStreamClient } = createManagedDingtalkDeps();
    const stream = createStreamClient(SETTINGS, () => true);
    await stream.connect(); // success arms everConnected （成功により everConnected が立つ）
    mockState.behavior = 'fail';
    await expect(stream.connect()).resolves.toBeUndefined();
    stream.disconnect();
  });

  // 【補足】再接続失敗後にリトライが再予約され、5 秒後に実際に再試行されることを確認する。
  // これが無いと一時的なネットワーク障害の後、二度とメッセージを受信できなくなる。
  it('a failed reconnect re-arms a retry instead of going permanently deaf', async () => {
    // Keep setImmediate real so the mock socket's async 'open' fires; only the
    // retry timer needs to be fake.
    // 日本語
    // setImmediate は本物のままにしてモックソケットの非同期な 'open' を発火させる。偽物にする必要が
    // あるのはリトライタイマーだけ。
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    });
    const { createStreamClient } = createManagedDingtalkDeps();
    const stream = createStreamClient(SETTINGS, () => true);
    await stream.connect(); // call 1 succeeds （1 回目は成功）
    mockState.behavior = 'fail';
    await stream.connect(); // call 2 (reconnect) fails, re-arms the retry （2 回目（再接続）は失敗しリトライを再予約）
    expect(mockState.calls).toBe(2);
    await vi.advanceTimersByTimeAsync(5_000); // the re-armed retry fires （再予約したリトライが発火）
    expect(mockState.calls).toBeGreaterThanOrEqual(3);
    stream.disconnect();
  });

  // 【補足】disconnect() 済みなら、その後の connect() は何もしない（SDK の connect は呼ばれない）。
  // シャットダウン中に遅れて来た再接続要求でソケットを開き直してしまう事故を防ぐ。
  it('after disconnect a pending connect no-ops instead of reopening a socket', async () => {
    const { createStreamClient } = createManagedDingtalkDeps();
    const stream = createStreamClient(SETTINGS, () => true);
    stream.disconnect();
    await stream.connect();
    expect(mockState.calls).toBe(0);
  });
});

// 【補足】受信フレームの処理経路。ラッパーが SDK の onDownStream に「エラー境界」と「ログ抑止」を
// 付け、onMessage（第 2 引数のコールバック）の戻り値で ACK の種類を決めることを検証する。
describe('managed DingTalk stream frame path (R3-1 / R3-3 / R3-4)', () => {
  // 【補足】onMessage が true（受信キューに積めた）を返したら SUCCESS で ACK し、データを渡す。
  // 生フレームには利用者のメッセージ本文が含まれるため、console.log されないことも確認する。
  it('a queued robot frame is acked SUCCESS and dispatched without logging', () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const received: Array<{ id: string; data: string }> = [];
    const { createStreamClient } = createManagedDingtalkDeps();
    createStreamClient(SETTINGS, (id, data) => {
      received.push({ id, data });
      return true;
    });
    mockState.instance.onDownStream(robotFrame('msg-1'));
    expect(received).toEqual([{ id: 'msg-1', data: '{"msgId":"m1"}' }]);
    expect(mockState.acks.map((ack) => [ack.id, ack.payload.status])).toEqual([
      ['msg-1', 'SUCCESS'],
    ]);
    expect(logSpy).not.toHaveBeenCalled();
  });

  // 【補足】onMessage が false（受信箱が満杯・未起動）なら LATER で ACK し、DingTalk 側に後で再配信させる。
  // SUCCESS を返してしまうとメッセージが失われる。
  it('an unqueued frame is acked LATER so the provider redelivers it (R3-3)', () => {
    const { createStreamClient } = createManagedDingtalkDeps();
    createStreamClient(SETTINGS, () => false); // inbox full / not running （受信箱が満杯 / 動作していない）
    mockState.instance.onDownStream(robotFrame('msg-full'));
    expect(mockState.acks.map((ack) => [ack.id, ack.payload.status])).toEqual([
      ['msg-full', 'LATER'],
    ]);
  });

  // 【補足】'null' や壊れた JSON を受けても例外をソケットのハンドラーへ投げない（投げるとプロセスごと
  // 落ちたり接続が切れたりし得る）。配信も ACK もしない。
  it('a malformed frame is swallowed, not thrown through the socket handler (R3-1)', () => {
    const received: string[] = [];
    const { createStreamClient } = createManagedDingtalkDeps();
    createStreamClient(SETTINGS, (id) => {
      received.push(id);
      return true;
    });
    expect(() => mockState.instance.onDownStream('null')).not.toThrow();
    expect(() => mockState.instance.onDownStream('{oops')).not.toThrow();
    expect(received).toEqual([]);
    expect(mockState.acks).toEqual([]);
  });

  // 【補足】messageId が無い CALLBACK フレームは ACK の宛先が無いので、配信も ACK もせず捨てる。
  it('a CALLBACK frame without a messageId is dropped without acking (R3-1)', () => {
    const received: string[] = [];
    const { createStreamClient } = createManagedDingtalkDeps();
    createStreamClient(SETTINGS, (id) => {
      received.push(id);
      return true;
    });
    const noMessageId = JSON.stringify({
      type: 'CALLBACK',
      headers: { topic: 'robot' },
      data: '{}',
    });
    expect(() => mockState.instance.onDownStream(noMessageId)).not.toThrow();
    expect(received).toEqual([]);
    expect(mockState.acks).toEqual([]);
  });
});

// 【補足】再接続ライフサイクル。disconnect と進行中の connect の競合（レースコンディション）と、
// 失敗ログの出し方（ログが無限に溢れないこと）を検証する。
describe('managed DingTalk stream reconnect lifecycle (R4-2 / R4-3)', () => {
  // 【補足】connectGate で SDK の connect() を途中で止め、その間に disconnect() を呼ぶ。その後ゲートを
  // 開けて connect を完了させたとき、ラッパーが開いたばかりのソケットを閉じることを確認する。
  it('closes a socket opened by an in-flight connect that resolves after disconnect (R4-2)', async () => {
    let resolveConnect!: () => void;
    mockState.connectGate = {
      promise: new Promise<void>((resolve) => {
        resolveConnect = resolve;
      }),
      resolve: () => resolveConnect(),
    };
    const { createStreamClient } = createManagedDingtalkDeps();
    const stream = createStreamClient(SETTINGS, () => true);
    const connecting = stream.connect(); // in flight, gated （進行中、ゲートで停止中）
    stream.disconnect(); // lands while the attempt is in flight （試行の進行中に割り込む）
    const disconnectsBeforeResolve = mockState.disconnects;
    mockState.connectGate.resolve();
    await connecting;
    // The resolve handler must close the socket the attempt opened, so no
    // zombie socket / heartbeat survives the disconnect.
    // 日本語
    // resolve 時のハンドラーが、その試行で開いたソケットを閉じなければならない。そうすれば
    // disconnect 後にゾンビソケットやハートビートが生き残らない。
    expect(mockState.disconnects).toBeGreaterThan(disconnectsBeforeResolve);
  });

  // 【補足】再接続が失敗し続けても、stderr への「reconnect failed」ログは状態が変わった時（成功→失敗）の
  // 1 回だけ出す。リトライのたびにログを出すと、障害中にログが溢れるため。
  it('logs a permanently failing reconnect only on the transition (R4-3)', async () => {
    // Keep setImmediate real so the mock socket's async 'open' fires; only the
    // retry timer needs to be fake.
    // 日本語
    // setImmediate は本物のままにしてモックソケットの非同期な 'open' を発火させる。偽物にする必要が
    // あるのはリトライタイマーだけ。
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    });
    // 【補足】process.stderr.write を spy に差し替え、出力内容を記録しつつ実際の出力は抑止する。
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const { createStreamClient } = createManagedDingtalkDeps();
    const stream = createStreamClient(SETTINGS, () => true);
    await stream.connect(); // call 1 succeeds, everConnected = true （1 回目は成功し everConnected が立つ）
    mockState.behavior = 'fail';
    await stream.connect(); // call 2 fails: logs once, re-arms the retry （2 回目は失敗: 1 回だけログを出しリトライを再予約）
    await vi.advanceTimersByTimeAsync(5_000); // call 3 fails: must not re-log （3 回目も失敗: 再度ログを出してはならない）
    const reconnectLines = stderrSpy.mock.calls.filter((call) =>
      String(call[0]).includes('reconnect failed'),
    ).length;
    expect(reconnectLines).toBe(1);
    stream.disconnect();
  });
});

// 【補足】ラッパーが SDK をどう配線しているかの固定（pin）テスト。SDK 側の仕様に依存する前提
// （オプション名・autoReconnect・getEndpoint の置き換え）が崩れたら、ここで検出する。
describe('managed DingTalk stream SDK wiring pins (#17173 R12)', () => {
  it('passes clientId, clientSecret and keepAlive, and turns SDK autoReconnect off', () => {
    const { createStreamClient } = createManagedDingtalkDeps();
    createStreamClient(SETTINGS, () => true);
    expect(mockState.constructorOptions).toEqual({
      clientId: 'robot-app',
      clientSecret: 'secret',
      keepAlive: true,
    });
    // Reconnect is owned by the wrapper; the SDK's own close-triggered
    // reconnect would run a second chain alongside it (#17173 R11). The
    // constructor's options type omits the field, so it is assigned on the
    // instance, whose config type carries it.
    // 日本語
    // 再接続はラッパーが担当する。SDK 自身の「close を契機にした再接続」が動くと、ラッパーの再接続と
    // 並行して 2 本目の再接続処理が走ってしまう（#17173 R11）。コンストラクタのオプション型には
    // このフィールドが無いため、config の型にこのフィールドを持つインスタンス側に代入している。
    expect(
      (mockState.instance as unknown as { config: { autoReconnect: boolean } })
        .config.autoReconnect,
    ).toBe(false);
  });

  it('never runs the SDK credential log, because discovery is replaced', async () => {
    mockState.logEndpoint = true;
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { createStreamClient } = createManagedDingtalkDeps();
    const stream = createStreamClient(SETTINGS, () => true);
    await stream.connect();
    // The double logs the clientSecret inside its own getEndpoint, as the real
    // SDK does. The wrapper replaces that method with silent discovery, so the
    // log must never run — not be muted after the fact (#17173 R11).
    // 日本語
    // この偽物（double）は本物の SDK と同様、自身の getEndpoint 内で clientSecret をログに出す。
    // ラッパーはこのメソッドを「何もログしない探索処理」に置き換えるので、ログは決して実行されては
    // ならない。「実行後に黙らせる（mute）」のでは不十分（#17173 R11）。
    expect(logSpy).not.toHaveBeenCalled();
    // A mute would also leave the spy uncalled, so pin the replacement itself:
    // the SDK's own discovery must not have run at all.
    // 日本語
    // mute した場合も spy は呼ばれないままになるので、置き換えそのものを固定する:
    // SDK 自身のエンドポイント探索は一度も実行されていてはならない。
    expect(mockState.getEndpointCalls).toBe(0);
    // Logging is untouched throughout: it works again afterwards.
    // （訳）console のログ機能自体は最初から最後まで触られていない: 接続後も普通に使える。
    // eslint-disable-next-line no-console -- probing the restored console
    console.log('after connect');
    expect(logSpy).toHaveBeenCalledTimes(1);
    stream.disconnect();
  });

  // 【補足】'open' の前にソケットが error / close を出したら、20 秒のタイムアウトを待たずに即座に
  // 初回 connect を reject する（it.each で error と close の 2 パターンを実行）。
  it.each(['error', 'close'] as const)(
    'a socket %s before open rejects the first connect',
    async (event) => {
      // Keep setImmediate real so the mock socket's async event fires.
      // （訳）setImmediate は本物のままにしてモックソケットの非同期イベントを発火させる。
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
      });
      mockState.socketOpen = false;
      mockState.socketFailEvent = event;
      const { createStreamClient } = createManagedDingtalkDeps();
      const stream = createStreamClient(SETTINGS, () => true);
      // The rejection must come from the fail event, not the 20s attempt
      // timeout: no fake time is advanced here. The first-connect message is
      // the redacted generic one (the internal reason never escapes).
      // 日本語
      // reject は 20 秒の試行タイムアウトではなく fail イベントから来なければならない（ここでは偽時間を
      // 進めていない）。初回接続のメッセージは伏せ字化された汎用のもの（内部の理由は外へ漏れない）。
      await expect(stream.connect()).rejects.toThrow('connect failed');
      stream.disconnect();
    },
  );

  // 【補足】タイムアウトで放棄した接続試行のソケットが、後から遅れて 'open' した場合もラッパーが閉じる。
  it('closes a socket that opens after the attempt timed out', async () => {
    vi.useFakeTimers();
    mockState.socketOpen = false;
    const { createStreamClient } = createManagedDingtalkDeps();
    const stream = createStreamClient(SETTINGS, () => true);
    const connecting = stream.connect();
    const assertion = expect(connecting).rejects.toThrow('connect failed');
    await vi.advanceTimersByTimeAsync(21_000);
    await assertion;
    const disconnectsBeforeLateOpen = mockState.disconnects;
    // The abandoned attempt's socket opens late; the wrapper must close it so
    // no zombie keeps the heartbeat armed.
    // 日本語
    // 放棄した試行のソケットが遅れて開く。ゾンビがハートビートを動かし続けないよう、ラッパーは
    // それを閉じなければならない。
    mockState.socket!.readyState = 1;
    mockState.socket!.emit('open');
    await vi.advanceTimersByTimeAsync(0);
    expect(mockState.disconnects).toBeGreaterThan(disconnectsBeforeLateOpen);
    stream.disconnect();
  });

  // 【補足】「失敗ログは状態遷移時に 1 回」というラッチ（latch: 一度立つと保持されるフラグ）が、
  // 再接続成功でリセットされることを確認する。次の障害（episode 2）でも再びログが出る必要がある。
  it('a successful reconnect re-arms the failure log latch', async () => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    });
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    const { createStreamClient } = createManagedDingtalkDeps();
    const stream = createStreamClient(SETTINGS, () => true);
    await stream.connect(); // success （接続に成功）
    mockState.behavior = 'fail';
    await stream.connect(); // episode 1: logs once （障害 1 回目: 1 回ログを出す）
    mockState.behavior = 'ok';
    await stream.connect(); // recovery must reset the latch （回復でラッチをリセットしなければならない）
    mockState.behavior = 'fail';
    await stream.connect(); // episode 2: must log again （障害 2 回目: もう一度ログを出さなければならない）
    const reconnectLines = stderrSpy.mock.calls.filter((call) =>
      String(call[0]).includes('reconnect failed'),
    ).length;
    expect(reconnectLines).toBe(2);
    stream.disconnect();
  });

  // 【補足】disconnect() が予約済みのリトライタイマーを clearTimeout で実際に解除することを確認する。
  // vi.getTimerCount() で残っている偽タイマーの数を数えている。
  it('disconnect clears an armed reconnect retry timer', async () => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    });
    const { createStreamClient } = createManagedDingtalkDeps();
    const stream = createStreamClient(SETTINGS, () => true);
    await stream.connect(); // success （接続に成功）
    mockState.behavior = 'fail';
    await stream.connect(); // failure arms the retry （失敗によりリトライが予約される）
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    stream.disconnect();
    // The armed timer must be gone, not merely defused by the stopped flag:
    // a lingering timer would keep the process alive after shutdown.
    // 日本語
    // 予約済みタイマーは、停止フラグで無害化されるだけでなく、実際に消えていなければならない。
    // タイマーが残っていると、シャットダウン後も Node.js のプロセスが終了しなくなる。
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(mockState.calls).toBe(2);
  });
});
