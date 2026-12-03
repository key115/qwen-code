/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: managed-dingtalk-deps.ts の createStreamClient() が、DingTalk Stream SDK
// （dingtalk-stream-sdk-nodejs の DWClient）のハートビート用 interval を再接続のたびに確実に止めているかを検証する
// 回帰テスト（#17173 R5）。SDK とラッパーは本物を動かし、ネットワーク境界（ws の WebSocket と fetch）だけを
// 偽物に差し替える。判定は「ソケットの状態」ではなく vi.getTimerCount()（偽タイマー上で動いているタイマーの数）で行う。
// 関連: managed-dingtalk-reconnect.test.ts（再接続の一元管理）、managed-dingtalk-discovery.test.ts（エンドポイント探索）。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// #17173 R5: the REAL SDK's keepAlive creates a heartbeat interval on every
// socket open, never clears it on close, and the next open overwrites the only
// stored handle — the old interval keeps pinging the replacement socket. The
// wrapper must retire it on close. Only the network boundary (ws, axios) is
// fake here; the SDK and the production wrapper run for real, and the witness
// asserts the ACTIVE TIMER COUNT, not socket state.
//
// 日本語
// #17173 R5: 本物の SDK の keepAlive は、ソケットが開くたびにハートビートの interval を作るが、close 時に
// 解除せず、次の open が唯一保存されているハンドルを上書きする — 古い interval は置き換え後のソケットへ
// ping を送り続ける。ラッパーは close 時にそれを止めなければならない。ここで偽物にしているのはネットワーク
// 境界（ws, axios）だけで、SDK と本番のラッパーは本物が動く。検証は、ソケットの状態ではなく
// 「動いているタイマーの数」で行う。

// 【補足】FakeSocket は下の vi.mock('ws') が作る偽 WebSocket の形をテスト側から扱うための型。
type FakeSocket = {
  readyState: number;
  ping: ReturnType<typeof vi.fn>;
  terminate: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  on: (event: string, cb: (...args: unknown[]) => void) => void;
  off: (event: string, cb: (...args: unknown[]) => void) => void;
  emit: (event: string, ...args: unknown[]) => void;
  open: () => void;
};

// 【補足】vi.hoisted() は vi.mock() のファクトリより先に評価される値を作る（vi.mock はファイル先頭へ巻き上げ
// られるため、通常の const はファクトリ実行時にまだ初期化されていない）。生成された偽ソケットをここに記録する。
const wsState = vi.hoisted(() => ({ instances: [] as unknown[] }));

// 【補足】SDK が内部で使う 'ws' パッケージを偽 WebSocket に差し替える。readyState は 0=CONNECTING,
// 1=OPEN, 3=CLOSED。close() は状態を 3 にして 'close' イベントを発火し、open() はテストが手動で呼んで
// 接続完了を再現する（実際の通信は一切発生しない）。
vi.mock('ws', () => {
  class FakeWebSocket {
    readyState = 0;
    listeners = new Map<string, Set<(...args: unknown[]) => void>>();
    ping = vi.fn();
    terminate = vi.fn();
    close = vi.fn(() => {
      this.readyState = 3;
      this.emit('close');
    });
    constructor() {
      wsState.instances.push(this);
    }
    on(event: string, cb: (...args: unknown[]) => void): void {
      if (!this.listeners.has(event)) this.listeners.set(event, new Set());
      this.listeners.get(event)!.add(cb);
    }
    off(event: string, cb: (...args: unknown[]) => void): void {
      this.listeners.get(event)?.delete(cb);
    }
    emit(event: string, ...args: unknown[]): void {
      this.listeners.get(event)?.forEach((cb) => cb(...args));
    }
    open(): void {
      this.readyState = 1;
      this.emit('open');
    }
  }
  return { default: FakeWebSocket };
});

// Endpoint discovery is the wrapper's own bounded fetch (#17173 R11), so the
// network boundary to fake here is fetch rather than the SDK's axios.
// エンドポイント探索はラッパー自身の時間制限付き fetch で行う（#17173 R11）ので、ここで偽物にする
// ネットワーク境界は SDK の axios ではなく fetch である。
// 【補足】gettoken の URL にはアクセストークン、それ以外（ゲートウェイ）には endpoint と ticket を返す。
const stubDiscovery = () =>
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

import { createManagedDingtalkDeps } from './managed-dingtalk-deps.js';

// 【補足】createStreamClient() に渡すチャネル設定（DingtalkSettings）の最小形。
const SETTINGS = {
  clientId: 'robot-app',
  clientSecret: 'secret',
  pollInterval: 2_000,
};

// DWClient.heartbeat_interval (dingtalk-stream-sdk-nodejs 2.0.4,
// dist/client.mjs — a private field); a dependency bump that changes it must
// change this with it (#17462 R2-1). Reconnect is no longer the SDK's: the
// wrapper owns it with autoReconnect off (#17173 R11), so the advance below
// uses the wrapper's RECONNECT_RETRY_MS, not DWClient.reconnectInterval.
//
// 日本語
// DWClient.heartbeat_interval（dingtalk-stream-sdk-nodejs 2.0.4 の dist/client.mjs にある非公開フィールド）。
// 依存の更新でこの値が変わったら、こちらも一緒に変えなければならない（#17462 R2-1）。再接続はもはや SDK の
// ものではない: autoReconnect をオフにしてラッパーが管理する（#17173 R11）ので、下でタイマーを進める量には
// DWClient.reconnectInterval ではなくラッパーの RECONNECT_RETRY_MS を使う。
// 【補足】RECONNECT_RETRY_MS は managed-dingtalk-deps.ts の同名定数（5 秒）と同じ値でなければならない。
const RECONNECT_RETRY_MS = 5_000;
const SDK_HEARTBEAT_MS = 8_000;

const latestSocket = (): FakeSocket =>
  wsState.instances[wsState.instances.length - 1] as FakeSocket;
const socketCount = (): number => wsState.instances.length;

// 【補足】各テストの前に、偽ソケットの記録を空にし、fetch を差し替え、偽タイマーを有効にし、SDK が出す
// console 出力を黙らせる。afterEach で偽タイマー・グローバル差し替え・spy を元に戻す。
beforeEach(() => {
  wsState.instances.length = 0;
  stubDiscovery();
  vi.useFakeTimers();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// 【補足】close のたびに古いハートビート interval が止まり、タイマーが「常に 1 本」に保たれることを検証する。
describe('managed DingTalk heartbeat timer cleanup (#17173 R5)', () => {
  // 【補足】1 回の再接続で古い interval が止まり、置き換え後のソケットに ping がちょうど 1 回だけ送られ、
  // 古い interval による terminate が起きないこと、そして disconnect 後にタイマーが 0 本になることを検証する。
  it('a reconnect retires the old heartbeat interval (timer count stays 1)', async () => {
    const { createStreamClient } = createManagedDingtalkDeps();
    const stream = createStreamClient(SETTINGS, () => true);
    const connecting = stream.connect();
    await vi.advanceTimersByTimeAsync(0); // getEndpoint resolves, socket built （getEndpoint が resolve し、ソケットが構築される）
    latestSocket().open();
    await connecting;
    // Exactly one active timer: the heartbeat interval of the open socket.
    // ちょうど 1 本のタイマーが動いている: 開いているソケットのハートビート interval。
    expect(vi.getTimerCount()).toBe(1);

    // Network drop: the SDK no longer reconnects (autoReconnect is off) but it
    // still does not clear the interval; the wrapper's close listener retires
    // it and arms the single retry.
    // ネットワーク切断: SDK はもう再接続しない（autoReconnect はオフ）が、interval は依然として解除しない。
    // ラッパーの close リスナーがそれを止め、再試行を 1 本だけ仕掛ける。
    latestSocket().emit('close');
    // Only the wrapper's reconnect timeout remains.
    // 残っているのはラッパーの再接続用タイムアウトだけ。
    expect(vi.getTimerCount()).toBe(1);

    // Nothing may reconnect before that timeout: waiting the full interval
    // would also be satisfied by the SDK's own faster chain, so the case would
    // pass with this PR reverted.
    // そのタイムアウトより前に再接続してはならない: 間隔いっぱい待つだけだと、SDK 自身のより速い再接続の
    // 連鎖でも条件を満たしてしまい、この PR を元に戻してもテストが通ってしまう。
    // 【補足】そのため RECONNECT_RETRY_MS - 1 ミリ秒だけ進め、まだ新しいソケットが作られていないことを確かめる。
    await vi.advanceTimersByTimeAsync(RECONNECT_RETRY_MS - 1);
    expect(socketCount()).toBe(1);
    expect(vi.getTimerCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(1); // the reconnect attempt runs （再接続の試行が走る）
    await vi.advanceTimersByTimeAsync(0);
    const replacement = latestSocket();
    replacement.open();
    await vi.advanceTimersByTimeAsync(0);
    // Without the retire, the first interval survives the overwrite and the
    // count is 2 here.
    // 停止処理が無いと、最初の interval が上書き後も生き残り、ここでの数は 2 になる。
    expect(vi.getTimerCount()).toBe(1);

    // One heartbeat period on the replacement socket: exactly one ping, and
    // no stale interval terminates it.
    // 置き換え後のソケットでハートビート 1 周期分: ping はちょうど 1 回で、古い interval がソケットを
    // terminate することもない。
    await vi.advanceTimersByTimeAsync(SDK_HEARTBEAT_MS);
    expect(replacement.ping).toHaveBeenCalledTimes(1);
    expect(replacement.terminate).not.toHaveBeenCalled();

    // 【補足】disconnect() は保留中の再接続タイマーも消すので、最終的にタイマーは 0 本になる。
    stream.disconnect();
    expect(vi.getTimerCount()).toBe(0);
  });

  // 【補足】停止処理が最初のソケットだけでなく、再接続のたびに仕掛け直されることを検証する（A→B→C の 2 回切断）。
  // 最後に disconnect 後さらに時間を進めても、タイマーが復活しない（漏れた interval や再接続が残らない）ことも確かめる。
  it('the retire re-arms on every reconnect, not just the first socket', async () => {
    const { createStreamClient } = createManagedDingtalkDeps();
    const stream = createStreamClient(SETTINGS, () => true);
    const connecting = stream.connect();
    await vi.advanceTimersByTimeAsync(0);
    latestSocket().open();
    await connecting;
    expect(vi.getTimerCount()).toBe(1);

    // First drop: socket B replaces socket A, and only on the wrapper's own
    // schedule — the same bound as the case above.
    // 1 回目の切断: ソケット B がソケット A を置き換える。しかもラッパー自身のスケジュールでのみ —
    // 上のケースと同じ境界。
    latestSocket().emit('close');
    await vi.advanceTimersByTimeAsync(RECONNECT_RETRY_MS - 1);
    expect(socketCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    await vi.advanceTimersByTimeAsync(0);
    const socketB = latestSocket();
    socketB.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(1);

    // Second drop: socket C replaces socket B. An arm-once retire (armed only
    // on the first socket) leaks B's interval into C here — the count would
    // be 2, and the leaked interval would survive disconnect.
    // 2 回目の切断: ソケット C がソケット B を置き換える。「1 回だけ仕掛ける」停止処理（最初のソケットにのみ
    // 仕掛ける）だと、ここで B の interval が C に漏れる — 数は 2 になり、漏れた interval は disconnect 後も生き残る。
    socketB.emit('close');
    await vi.advanceTimersByTimeAsync(RECONNECT_RETRY_MS);
    await vi.advanceTimersByTimeAsync(0);
    const socketC = latestSocket();
    socketC.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(SDK_HEARTBEAT_MS);
    expect(socketC.ping).toHaveBeenCalledTimes(1);
    expect(socketC.terminate).not.toHaveBeenCalled();

    stream.disconnect();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(vi.getTimerCount()).toBe(0);
  });
});
