/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: managed-dingtalk-deps.ts の createStreamClient()（DingTalk Stream の
// WebSocket クライアントのラッパー）が「再接続を 1 本のタイマー・同時 1 試行に一元管理できているか」を
// 検証するテスト。SDK（dingtalk-stream-sdk-nodejs）と本番ラッパーは本物を動かし、ネットワーク境界
// （ws の WebSocket と global fetch）だけを偽物に差し替える。
// 検証の目印は「保留中タイマーの数（vi.getTimerCount）」と「作られたソケットの数」。
// 関連: managed-dingtalk-heartbeat.test.ts（ハートビート）、managed-dingtalk-discovery.test.ts（エンドポイント探索）。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// #17173 R11: the SDK arms setTimeout(this.connect, 1000) from EVERY socket's
// close event without reading its own `reconnecting` flag, and before this
// change `this.connect` was this wrapper's guardedConnect, which arms its own
// retry on failure. One drop whose replacement also fails therefore left TWO
// independent reconnect chains, compounding on every further close. Reconnect
// is centralized in the wrapper with SDK autoReconnect off. Only the network
// boundary (ws, axios) is fake; the SDK and the production wrapper run for
// real, and the witnesses count ACTIVE TIMERS and sockets, not socket state
// alone.
//
// 日本語
// #17173 R11: SDK は「すべての」ソケットの close イベントで、自分の `reconnecting` フラグを見ずに
// setTimeout(this.connect, 1000) を仕掛ける。この変更前は `this.connect` がこのラッパーの guardedConnect
// で、それ自身も失敗時に再試行を仕掛けていた。そのため 1 回の切断で置き換え接続も失敗すると、独立した
// 再接続チェーンが「2 本」残り、以降 close のたびに増えていった。現在は SDK の autoReconnect を切り、
// 再接続をラッパーに一元化している。偽物にするのはネットワーク境界（ws, axios）だけで、SDK と本番の
// ラッパーは本物を動かす。検証の目印はソケットの状態だけでなく「動いているタイマー数」とソケット数。

// 【補足】vi.hoisted() は vi.mock() のファクトリーより先に評価される値を作る仕組み。vi.mock は
// ファイル先頭へ巻き上げ（hoist）られるため、通常の const はファクトリー内から参照できない。
// instances には偽 WebSocket が生成順に積まれ、latest()/sockets() で参照する。
const wsState = vi.hoisted(() => ({ instances: [] as unknown[] }));

// 【補足】'ws' パッケージを偽の WebSocket に差し替える。readyState は ws の定数に合わせ
// 0=CONNECTING, 1=OPEN, 3=CLOSED。open()/emit('close') をテストから呼んで接続成功・切断を再現する。
vi.mock('ws', () => {
  class FakeWebSocket {
    readyState = 0;
    listeners = new Map<string, Set<(...args: unknown[]) => void>>();
    ping = vi.fn();
    terminate = vi.fn();
    close = vi.fn(() => {
      // ws ignores close() on an already-closed socket; emitting a second
      // close here would hand the wrapper a reconnect trigger it never gets.
      // ws は既に閉じたソケットへの close() を無視する。ここで 2 回目の close を発火すると、本物では
      // 起こらない再接続のきっかけをラッパーに与えてしまう。
      if (this.readyState === 3) return;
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
      if (event === 'close') this.readyState = 3;
      this.listeners.get(event)?.forEach((cb) => cb(...args));
    }
    open(): void {
      this.readyState = 1;
      this.emit('open');
    }
  }
  return { default: FakeWebSocket };
});

// Endpoint discovery is the wrapper's own bounded fetch, not the SDK's axios
// (#17173 R11), so fetch is the network boundary to fake here.
// エンドポイント探索は SDK の axios ではなくラッパー自身の時間制限付き fetch で行う（#17173 R11）。
// なのでここで偽物にするネットワーク境界は fetch。
// 【補足】hangNext を true にすると、次の fetch 1 回だけが永遠に resolve しない Promise を返す
// （探索が詰まった状況の再現）。
const fetchState = vi.hoisted(() => ({ hangNext: false }));

import { createManagedDingtalkDeps } from './managed-dingtalk-deps.js';

type FakeSocket = {
  readyState: number;
  open: () => void;
  emit: (event: string, ...args: unknown[]) => void;
};

const SETTINGS = {
  clientId: 'robot-app',
  clientSecret: 'secret',
  pollInterval: 2_000,
};

// The wrapper's own reconnect interval (RECONNECT_RETRY_MS). The SDK's 1s
// reconnectInterval is deliberately no longer in play: autoReconnect is off.
// ラッパー自身の再接続間隔（RECONNECT_RETRY_MS）。SDK の 1 秒の reconnectInterval は、autoReconnect
// を切っているので意図的にもう関係しない。
const RETRY_MS = 5_000;
// The wrapper's per-attempt budget (CONNECT_TIMEOUT_MS). With the SDK's own
// reconnect off it is the only exit from an attempt that never opens.
// ラッパーの 1 試行あたりの期限（CONNECT_TIMEOUT_MS）。SDK 自身の再接続が無い今、開かないまま
// 終わらない試行から抜ける唯一の出口。
const CONNECT_TIMEOUT_MS = 20_000;

const latest = (): FakeSocket =>
  wsState.instances[wsState.instances.length - 1] as FakeSocket;
const sockets = (): number => wsState.instances.length;

// 【補足】正常に接続済みの状態を作るヘルパー。connect() → タイマーを 0ms 進めて探索（偽 fetch）を
// 解決させソケットを作らせる → そのソケットで open を発火 → connect() の完了を待つ、の順。
const startOpen = async () => {
  const { createStreamClient } = createManagedDingtalkDeps();
  const stream = createStreamClient(SETTINGS, () => true);
  const connecting = stream.connect();
  await vi.advanceTimersByTimeAsync(0);
  latest().open();
  await connecting;
  return stream;
};

beforeEach(() => {
  wsState.instances.length = 0;
  fetchState.hangNext = false;
  // 【補足】global fetch を差し替える。URL に gettoken を含めばアクセストークン、それ以外（ゲートウェイ
  // API）なら WebSocket のエンドポイントとチケットを返す。偽タイマー（useFakeTimers）で setTimeout を
  // テスト側から進められるようにし、console 出力は抑制する。
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (fetchState.hangNext) {
        fetchState.hangNext = false;
        return new Promise(() => {});
      }
      return {
        ok: true,
        json: async () =>
          String(url).includes('gettoken')
            ? { access_token: 'token' }
            : { endpoint: 'wss://fake.invalid', ticket: 'tk' },
      };
    }),
  );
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

// 【補足】再接続の調停（arbitration）＝「同時に複数の再接続が走らない／増殖しない」ことの検証群。
describe('managed DingTalk reconnect arbitration (#17173 R11)', () => {
  // 【補足】修正前の不具合そのものの再現: 切断 → 置き換えも失敗、を繰り返してもタイマーが 1 本のままか。
  it('a drop whose replacement also fails leaves one pending reconnect, not two', async () => {
    const stream = await startOpen();
    expect(vi.getTimerCount()).toBe(1); // the open socket's heartbeat （開いているソケットのハートビート）

    latest().emit('close');
    // Heartbeat retired, one reconnect armed. With SDK autoReconnect on this
    // was already the SDK's timer; the wrapper's own retry then doubled it.
    // ハートビートは停止され、再接続が 1 本仕掛けられた。SDK の autoReconnect が有効だった頃はこれが既に
    // SDK のタイマーで、ラッパー自身の再試行がそれを 2 倍にしていた。
    expect(vi.getTimerCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(RETRY_MS);
    await vi.advanceTimersByTimeAsync(0);
    expect(sockets()).toBe(2);
    latest().emit('close'); // the replacement closes before it opens （置き換えソケットが open 前に閉じる）
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(1);

    // Every further drop must stay on the same single chain. Before the fix
    // the pending count climbed 2 → 3 → 4 → 5 across these rounds.
    // その後の切断もすべて同じ 1 本のチェーンに留まらなければならない。修正前はこのラウンドの間に
    // 保留数が 2 → 3 → 4 → 5 と増えていった。
    for (let round = 0; round < 4; round++) {
      await vi.advanceTimersByTimeAsync(RETRY_MS);
      await vi.advanceTimersByTimeAsync(0);
      latest().emit('close');
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(1);
    }

    stream.disconnect();
    expect(vi.getTimerCount()).toBe(0);
  });

  // 【補足】SDK の自動再接続を切った副作用で「健全なソケットの切断から回復しなくなる」退行が無いことの確認。
  it('a healthy socket dropping still reconnects, now that the SDK does not', async () => {
    const stream = await startOpen();
    latest().emit('close');
    expect(sockets()).toBe(1);

    // Recovery is the wrapper's alone now, so nothing may reconnect before its
    // interval elapses. Without this bound the case also passes on the SDK's
    // own faster chain, which is the behaviour being replaced.
    // 回復は今やラッパーだけの責任なので、その間隔が経つ前に再接続してはならない。この下限が無いと、
    // 置き換え対象である SDK 自身の速い（1 秒の）チェーンでもこのケースが通ってしまう。
    await vi.advanceTimersByTimeAsync(RETRY_MS - 1);
    expect(sockets()).toBe(1);

    await vi.advanceTimersByTimeAsync(1);
    expect(sockets()).toBe(2);
    latest().open();
    await vi.advanceTimersByTimeAsync(0);
    // Connected again: the heartbeat is back and no reconnect is pending.
    // 再接続済み: ハートビートが戻り、保留中の再接続は無い。
    expect(vi.getTimerCount()).toBe(1);
    expect(latest().readyState).toBe(1);

    stream.disconnect();
    expect(vi.getTimerCount()).toBe(0);
  });

  // 【補足】試行中に再試行タイマーが発火しても 2 本目のソケットを作らず、タイマーを仕掛け直すことの確認
  // （deps 側 scheduleReconnect の `pending !== undefined` 分岐）。
  it('a retry firing while an attempt is in flight re-arms instead of opening a second socket', async () => {
    const stream = await startOpen();
    latest().emit('close'); // arms the single retry （唯一の再試行を仕掛ける）
    expect(vi.getTimerCount()).toBe(1);

    // A connect arriving through the same entry the adapter uses, before that
    // retry fires, builds its socket but never opens it — the attempt stays
    // genuinely unresolved while the retry comes due.
    // アダプターと同じ入口（connect）から、その再試行が発火する前に接続要求が来ると、ソケットは作られるが
    // 開かない — 再試行の期限が来る時点で、試行は本当に未完了のまま。
    const connecting = stream.connect();
    await vi.advanceTimersByTimeAsync(0);
    expect(sockets()).toBe(2);

    await vi.advanceTimersByTimeAsync(RETRY_MS);
    // The running attempt owns the socket: no third one, and the reconnect is
    // re-armed rather than dropped on the floor — two timers, the in-flight
    // attempt's connect timeout and the re-armed retry.
    // 実行中の試行がソケットを所有している: 3 本目は作られず、再接続は捨てられずに仕掛け直される —
    // タイマーは 2 本（実行中の試行の接続タイムアウトと、仕掛け直した再試行）。
    expect(sockets()).toBe(2);
    expect(vi.getTimerCount()).toBe(2);

    latest().open();
    await connecting;
    // The successful attempt clears the re-armed retry; only its heartbeat runs.
    // 成功した試行は仕掛け直された再試行を解除する。動くのはハートビートだけ。
    expect(sockets()).toBe(2);
    expect(vi.getTimerCount()).toBe(1);

    stream.disconnect();
    expect(vi.getTimerCount()).toBe(0);
  });

  // 【補足】開かないまま止まった再接続試行が、CONNECT_TIMEOUT_MS で reject → 再試行の再設定、という
  // エラー経路で回復できることの確認（close イベントが来ない状況で「耳が聞こえなくなる」のを防ぐ）。
  it('a reconnect attempt that never opens times out and re-arms instead of going deaf', async () => {
    const stream = await startOpen();
    latest().emit('close');

    // Hang the next attempt inside getEndpoint, before it builds any socket:
    // no close event can then re-arm the retry, so the attempt budget's error
    // path is the only thing that can. A blocked upgrade would close a socket
    // and mask that path.
    // 次の試行を、ソケットを作る前の getEndpoint の中で止める: すると close イベントで再試行を仕掛け直す
    // ことはできず、試行期限のエラー経路だけがそれをできる。アップグレードを詰まらせる方法だとソケットが
    // close してしまい、その経路を覆い隠してしまう。
    fetchState.hangNext = true;

    await vi.advanceTimersByTimeAsync(RETRY_MS);
    await vi.advanceTimersByTimeAsync(0);
    expect(sockets()).toBe(1); // the attempt is stuck before the socket exists （試行はソケットができる前で止まっている）

    await vi.advanceTimersByTimeAsync(CONNECT_TIMEOUT_MS);
    expect(vi.getTimerCount()).toBe(1); // one retry re-armed by the error path （エラー経路が再試行を 1 本仕掛け直した）

    await vi.advanceTimersByTimeAsync(RETRY_MS);
    await vi.advanceTimersByTimeAsync(0);
    expect(sockets()).toBe(2); // recovery continues on the same single chain （回復は同じ 1 本のチェーンで続く）

    latest().emit('close');
    await vi.advanceTimersByTimeAsync(0); // let that attempt settle （その試行を確定させる）
    stream.disconnect();
    expect(vi.getTimerCount()).toBe(0);
  });

  // 【補足】接続中に 2 回目の connect() が来た場合、早まって成功を返さず、実行中の試行の結果（ここでは失敗）を
  // 共有することの確認。settled フラグで「まだ確定していない」ことを観測する。
  it('a concurrent connect joins the running attempt instead of reporting a fake success', async () => {
    const { createStreamClient } = createManagedDingtalkDeps();
    const stream = createStreamClient(SETTINGS, () => true);
    const first = stream.connect();
    await vi.advanceTimersByTimeAsync(0);
    expect(sockets()).toBe(1); // built, never opened （作られたが、開いていない）

    let settled = false;
    const second = stream.connect().then(
      () => {
        settled = true;
        return 'resolved';
      },
      () => {
        settled = true;
        return 'rejected';
      },
    );
    await vi.advanceTimersByTimeAsync(0);
    // The only socket is still opening: the second caller must not be told
    // "connected", and must not open a socket of its own.
    // 唯一のソケットはまだ開いている途中: 2 番目の呼び出し元に「接続済み」と伝えてはならず、
    // 自分用のソケットを開いてもならない。
    expect(settled).toBe(false);
    expect(sockets()).toBe(1);

    latest().emit('close'); // the attempt fails before the socket opens （ソケットが開く前に試行が失敗する）
    await expect(first).rejects.toThrow(
      /check the clientId\/clientSecret and network/,
    );
    // Joining means sharing the outcome, not just the socket count.
    // 合流とは、ソケット数だけでなく結果も共有すること。
    await expect(second).resolves.toBe('rejected');
    expect(sockets()).toBe(1);

    stream.disconnect();
    expect(vi.getTimerCount()).toBe(0);
  });

  // 【補足】初回接続の失敗は例外として呼び出し元（アダプター起動処理）へ伝え、再試行は仕掛けないことの確認。
  // 資格情報（clientId/clientSecret）の誤りを黙って再試行し続けると運用者が気付けないため。
  it('a first connect that never opens surfaces and arms no retry', async () => {
    const { createStreamClient } = createManagedDingtalkDeps();
    const stream = createStreamClient(SETTINGS, () => true);
    const connecting = stream.connect();
    await vi.advanceTimersByTimeAsync(0);
    latest().emit('close'); // closes before it ever opens （一度も開かないうちに閉じる）
    await expect(connecting).rejects.toThrow(
      /check the clientId\/clientSecret and network/,
    );
    // A silent retry loop here would hide a bad credential from the operator.
    // ここで無言の再試行ループになると、不正な資格情報が運用者から隠れてしまう。
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(RETRY_MS * 3);
    expect(sockets()).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
    stream.disconnect();
  });
});
