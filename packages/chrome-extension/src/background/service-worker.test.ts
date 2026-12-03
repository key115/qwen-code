/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 *
 * Pins the persisted-backoff gates in `service-worker.ts` (#13966): a cold
 * `start()` and the keepalive alarm must both consult `isBackingOff` before
 * opening the `/acp` socket. Dropping either gate keeps the rest of the suite
 * green while the reconnect spam returns in full.
 */

// 【補足】このファイルの役割: Chrome 拡張機能のバックグラウンド（MV3 サービスワーカー）
// `service-worker.ts` が、デーモン（qwen の常駐サーバー）の `/acp` WebSocket へ再接続する際に
// 永続化されたバックオフ（reconnect-backoff.ts）を正しく尊重するかを検証するテスト。
// （ヘッダー英語説明の訳）`service-worker.ts` の永続化バックオフの関門（#13966）を固定する:
// コールドスタート時の `start()` とキープアライブアラームの両方が、`/acp` ソケットを開く前に
// `isBackingOff` を確認しなければならない。どちらかの関門を消しても他のテストは緑のままなのに、
// 再接続スパム（大量の再接続ログ）は完全に復活してしまう。
// 【補足】テストの仕組み:
//   1. config / discovery / reconnect-backoff をモック化し、戻り値をテストごとに切り替える。
//   2. WebSocket を MockWebSocket に差し替え、生成されたソケットを `sockets` 配列に記録する。
//   3. `globalThis.chrome` に alarms / sidePanel だけを持つ最小の偽 API を入れる。
//   4. service-worker.ts はインポート時にトップレベルで `void start()` を実行するので、
//      テストごとに vi.resetModules() + 動的 import で「ワーカーの新規起動」を再現する。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonConfig } from '../daemon/config.js';

// 【補足】テスト用のデーモン接続先。WS_URL は service-worker.ts の toWebSocketUrl() が
// BASE_URL から組み立てるはずの URL（http→ws、末尾に /acp）。
const BASE_URL = 'http://127.0.0.1:4170';
const WS_URL = 'ws://127.0.0.1:4170/acp';
const CONFIG: DaemonConfig = { baseUrl: BASE_URL };
const KEEPALIVE_ALARM = 'cdp-tunnel-keepalive';

// Shared mock fns live outside the factories so `vi.resetModules()` (used to
// re-run the module top level per test) keeps these references stable.
//
// 日本語
// 共有のモック関数はファクトリーの外に置く。こうすると、テストごとにモジュールのトップレベルを
// 再実行するための `vi.resetModules()` を呼んでも、これらの参照が変わらない。
// 【補足】vi.hoisted() の中身は vi.mock() より先（ファイルの先頭相当）に評価されるため、
// vi.mock のファクトリーから安全に参照できる（Java の static 初期化子に近いイメージ）。
const mocks = vi.hoisted(() => ({
  getDaemonConfig: vi.fn(),
  checkDaemonHealth: vi.fn(),
  isBackingOff: vi.fn(),
  recordFailure: vi.fn(),
  // Regression sentinel for the removed ack-time reset.
  // （削除済みの「ACK 受信時のリセット」が復活していないかを見張る回帰検知用モック）
  clearReconnectState: vi.fn(),
}));

vi.mock('../daemon/config.js', () => ({
  getDaemonConfig: mocks.getDaemonConfig,
}));
vi.mock('../daemon/discovery.js', () => ({
  checkDaemonHealth: mocks.checkDaemonHealth,
}));
vi.mock('../daemon/reconnect-backoff.js', () => ({
  isBackingOff: mocks.isBackingOff,
  recordFailure: mocks.recordFailure,
  clearReconnectState: mocks.clearReconnectState,
}));
// The browser-use bridge registers listeners and starts a native-messaging
// restore at import time; it has its own test files.
//
// 日本語
// browser-use ブリッジはインポート時にリスナー登録とネイティブメッセージング（native messaging）の
// 復元を始めてしまう。専用のテストファイルがあるので、ここでは空モジュールに置き換える。
vi.mock('./browser-use-bridge.js', () => ({}));

// 【補足】ブラウザの WebSocket の代用品。実際の通信はせず、service-worker.ts が設定する
// onopen / onmessage / onclose ハンドラーをテスト側から直接呼んで、接続イベントを擬似的に起こす。
// コンストラクタで自分を `sockets` に追加するので、「何本ソケットを開こうとしたか」を数えられる。
class MockWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  readyState = MockWebSocket.CONNECTING;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;
  send = vi.fn();
  close = vi.fn(() => {
    this.readyState = MockWebSocket.CLOSED;
  });

  constructor(
    readonly url: string,
    readonly protocols?: string | string[],
  ) {
    sockets.push(this);
  }
}

let sockets: MockWebSocket[];

// 【補足】テストから操作する偽 chrome API のハンドル。createAlarm で登録内容を確認し、
// fireAlarm で任意の名前のアラームを発火させる（実 Chrome では 30 秒ごとに発火する）。
interface ServiceWorkerChrome {
  createAlarm: ReturnType<typeof vi.fn>;
  fireAlarm(name: string): void;
}

function installChromeHarness(): ServiceWorkerChrome {
  const alarmListeners: Array<(alarm: { name: string }) => void> = [];
  const createAlarm = vi.fn();
  globalThis.chrome = {
    alarms: {
      create: createAlarm,
      onAlarm: {
        addListener: vi.fn((listener: (alarm: { name: string }) => void) =>
          alarmListeners.push(listener),
        ),
      },
    },
    sidePanel: {
      setPanelBehavior: vi.fn().mockResolvedValue(undefined),
    },
  } as unknown as typeof chrome;
  return {
    createAlarm,
    fireAlarm(name: string) {
      for (const listener of alarmListeners) listener({ name });
    },
  };
}

/** Re-import the module so its top level (`void start()`) runs per test. （モジュールを再インポートし、トップレベルの `void start()` をテストごとに実行させる） */
// 【補足】これが「Chrome が新しいサービスワーカーを起動した」状態の再現になる。
async function loadServiceWorker(): Promise<void> {
  vi.resetModules();
  await import('./service-worker.js');
}

/** Drop the active socket the way the module's own `onclose` would see it. （モジュール自身の `onclose` が受け取るのと同じ形で、使用中のソケットを切断させる） */
// 【補足】1011 は WebSocket の「サーバー内部エラー」クローズコード。デーモン再起動を模擬している。
function dropSocket(socket: MockWebSocket): void {
  socket.onclose?.({ code: 1011, reason: 'daemon restart' });
}

// 【補足】再接続バックオフの「関門（gate）」が各経路で効いているかを検証するテスト群。
// 経路は (a) コールドスタートの start()、(b) キープアライブアラーム、(c) 生きたワーカー内の
// 再接続タイマー の 3 つ。加えて、どの時点で段階（ladder = 連続失敗回数）をリセットしてよいかも確認する。
describe('service worker reconnect-backoff gates (#13966)', () => {
  // 【補足】偽タイマーで時間を制御し、ログ出力を黙らせ、モックの既定値を「バックオフ中でない・
  // デーモンは健全」にそろえる。各テストは必要なものだけ上書きする。
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    sockets = [];
    vi.stubGlobal('WebSocket', MockWebSocket);
    mocks.getDaemonConfig.mockResolvedValue(CONFIG);
    mocks.checkDaemonHealth.mockResolvedValue({
      reachable: true,
      status: 'ok',
    });
    mocks.isBackingOff.mockResolvedValue(false);
    mocks.recordFailure.mockResolvedValue(1_000);
    mocks.clearReconnectState.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  // 【補足】永続化された nextRetryAt がまだ先なら、新規起動したワーカーは何もしないこと。
  // これが無いと、Chrome がワーカーを殺して起こすたびに即再接続 → 拒否 → ログ、のループになる。
  it('cold start with a pending nextRetryAt stays idle and opens no socket', async () => {
    mocks.isBackingOff.mockResolvedValue(true);
    installChromeHarness();

    await loadServiceWorker();

    await vi.waitFor(() =>
      expect(mocks.isBackingOff).toHaveBeenCalledWith(BASE_URL),
    );
    // The gate returns before the health probe, and nothing ever connects.
    // （関門はヘルスチェックより前に return するので、何も接続されない）
    expect(mocks.checkDaemonHealth).not.toHaveBeenCalled();
    expect(sockets).toHaveLength(0);
  });

  // 【補足】キープアライブアラーム経路でも永続バックオフを確認すること。また、無関係な名前の
  // アラームでは何もしない（バックオフ確認すらしない）ことも確かめる。
  it('keepalive alarm on a fresh worker consults the persisted backoff', async () => {
    mocks.isBackingOff.mockResolvedValue(true);
    const harness = installChromeHarness();
    await loadServiceWorker();
    await vi.waitFor(() => expect(mocks.isBackingOff).toHaveBeenCalledTimes(1));
    expect(harness.createAlarm).toHaveBeenCalledWith(KEEPALIVE_ALARM, {
      periodInMinutes: 0.5,
    });

    // Unrelated alarms are filtered by name before any backoff consult.
    // （無関係なアラームは、バックオフを確認する前に名前で除外される）
    harness.fireAlarm('some-other-alarm');
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.isBackingOff).toHaveBeenCalledTimes(1);

    harness.fireAlarm(KEEPALIVE_ALARM);
    await vi.waitFor(() => expect(mocks.isBackingOff).toHaveBeenCalledTimes(2));
    expect(sockets).toHaveLength(0);
  });

  // 【補足】一度接続できたワーカーでソケットが切れ、バックオフ待ち中にアラームが来ても
  // 再接続しないこと（再接続は scheduleReconnect() のタイマーに任せる）。
  it('keepalive alarm on a live worker does not reconnect during a pending backoff', async () => {
    const harness = installChromeHarness();
    await loadServiceWorker();
    await vi.waitFor(() => expect(sockets).toHaveLength(1));

    // The tunnel drops and the ladder says the next retry is still pending.
    // （トンネルが切断され、段階（ladder）上は次の再試行がまだ先、という状況）
    dropSocket(sockets[0]);
    await vi.waitFor(() =>
      expect(mocks.recordFailure).toHaveBeenCalledWith(BASE_URL),
    );
    mocks.isBackingOff.mockResolvedValue(true);

    harness.fireAlarm(KEEPALIVE_ALARM);
    // Give the alarm handler room to (wrongly) reach `connect()`.
    // （アラームハンドラーが（誤って）`connect()` まで到達できるだけの猶予を与える）
    // 【補足】advanceTimersByTimeAsync(0) は保留中の Promise（マイクロタスク）を消化させる目的。
    // 2 回呼ぶのは await が多段に連なっているため。
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(0);
    expect(sockets).toHaveLength(1);
  });

  // 【補足】正常系: バックオフ中でなければヘルスチェック後にソケットを開くこと（関門が厳しすぎないことの確認）。
  it('cold start with no pending backoff probes health and opens the socket', async () => {
    installChromeHarness();

    await loadServiceWorker();

    await vi.waitFor(() => expect(sockets).toHaveLength(1));
    expect(mocks.checkDaemonHealth).toHaveBeenCalledWith(CONFIG);
    expect(sockets[0]?.url).toBe(WS_URL);
    // No token configured, so the handshake carries no subprotocol list.
    // （トークン未設定なので、ハンドシェイクにサブプロトコル一覧は付かない）
    // 【補足】トークンがある場合は bearerSubprotocol() でサブプロトコルに埋め込んで認証に使う。
    expect(sockets[0]?.protocols).toBeUndefined();
  });

  // 【補足】バックオフ期間が過ぎていれば（isBackingOff=false）、アラームで切断済みソケットを張り直すこと。
  it('keepalive alarm reconnects a dropped socket once the backoff expires', async () => {
    const harness = installChromeHarness();
    await loadServiceWorker();
    await vi.waitFor(() => expect(sockets).toHaveLength(1));

    dropSocket(sockets[0]);
    await vi.waitFor(() =>
      expect(mocks.recordFailure).toHaveBeenCalledWith(BASE_URL),
    );

    harness.fireAlarm(KEEPALIVE_ALARM);
    await vi.waitFor(() => expect(sockets).toHaveLength(2));
    expect(sockets[1]?.url).toBe(WS_URL);
  });

  // 【補足】ワーカー内の再接続タイマーが、recordFailure() の返した（永続化済みの）待ち時間で
  // setTimeout されること。固定値や古いメモリ上の値を使っていないことの確認。
  it('arms the live reconnect timer with the persisted delay', async () => {
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    mocks.recordFailure.mockResolvedValue(16_000);
    installChromeHarness();
    await loadServiceWorker();
    await vi.waitFor(() => expect(sockets).toHaveLength(1));

    dropSocket(sockets[0]);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(0);

    expect(setTimeoutSpy).toHaveBeenCalledWith(expect.any(Function), 16_000);
  });

  // 【補足】以下 3 つは「段階（連続失敗回数）をいつリセットしてよいか」の検証。
  // 接続（onopen）や ACP 初期化の ACK だけでは安定とみなさず、リセットしない。
  // 例: デーモンが接続数上限（1013 Too many connections）で即切断するケースで毎回リセットすると、
  // 待ち時間が 1 秒から伸びず再接続スパムが再発する。
  it('preserves the ladder when the daemon closes before the ACP init ack', async () => {
    installChromeHarness();
    await loadServiceWorker();
    await vi.waitFor(() => expect(sockets).toHaveLength(1));
    const ws = sockets[0];
    ws.readyState = MockWebSocket.OPEN;

    ws.onopen?.();
    expect(mocks.clearReconnectState).not.toHaveBeenCalled();

    ws.onclose?.({ code: 1013, reason: 'Too many connections' });
    await vi.waitFor(() =>
      expect(mocks.recordFailure).toHaveBeenCalledWith(BASE_URL),
    );
    expect(mocks.clearReconnectState).not.toHaveBeenCalled();
  });

  // 【補足】ACP（Agent Client Protocol、JSON-RPC 2.0）の initialize 応答がエラーなら
  // ソケットを閉じ、段階は保持したまま失敗として記録すること。
  it('preserves the ladder when ACP initialization returns an error', async () => {
    installChromeHarness();
    await loadServiceWorker();
    await vi.waitFor(() => expect(sockets).toHaveLength(1));
    const ws = sockets[0];
    ws.readyState = MockWebSocket.OPEN;
    ws.onopen?.();

    ws.onmessage?.({
      data: JSON.stringify({
        jsonrpc: '2.0',
        id: 'browser-tools-acp-init',
        error: { code: -32000, message: 'Too many connections' },
      }),
    });
    expect(ws.close).toHaveBeenCalledTimes(1);
    expect(mocks.clearReconnectState).not.toHaveBeenCalled();

    dropSocket(ws);
    await vi.waitFor(() =>
      expect(mocks.recordFailure).toHaveBeenCalledWith(BASE_URL),
    );
    expect(mocks.clearReconnectState).not.toHaveBeenCalled();
  });

  // 【補足】成功 ACK の直後に切断された場合も、まだ安定とはいえないので段階を保持すること。
  it('keeps the ladder when a successful ACP ack is followed by a close', async () => {
    installChromeHarness();
    await loadServiceWorker();
    await vi.waitFor(() => expect(sockets).toHaveLength(1));
    const ws = sockets[0];
    ws.readyState = MockWebSocket.OPEN;
    ws.onopen?.();

    ws.onmessage?.({
      data: JSON.stringify({
        jsonrpc: '2.0',
        id: 'browser-tools-acp-init',
        result: {},
      }),
    });
    expect(mocks.clearReconnectState).not.toHaveBeenCalled();

    dropSocket(ws);
    await vi.waitFor(() =>
      expect(mocks.recordFailure).toHaveBeenCalledWith(BASE_URL),
    );
    expect(mocks.clearReconnectState).not.toHaveBeenCalled();
  });

  // 【補足】ACK 後に安定期間（CONNECTION_STABLE_MS = 30 秒）以上接続が続いた後の切断なら、
  // recordFailure(baseUrl, { reset: true }) で段階をリセットして記録すること。
  // 長く安定していた接続の一時的な切断で、いきなり長い待ち時間にならないようにするため。
  it('resets the ladder when a connection stays healthy past the stability window', async () => {
    installChromeHarness();
    await loadServiceWorker();
    await vi.waitFor(() => expect(sockets).toHaveLength(1));
    const ws = sockets[0];
    ws.readyState = MockWebSocket.OPEN;
    ws.onopen?.();
    ws.onmessage?.({
      data: JSON.stringify({
        jsonrpc: '2.0',
        id: 'browser-tools-acp-init',
        result: {},
      }),
    });

    await vi.advanceTimersByTimeAsync(30_000);
    dropSocket(ws);

    await vi.waitFor(() =>
      expect(mocks.recordFailure).toHaveBeenCalledWith(BASE_URL, {
        reset: true,
      }),
    );
  });
});
