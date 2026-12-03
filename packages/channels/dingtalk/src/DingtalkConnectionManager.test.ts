// 【補足】このファイルの役割: DingtalkConnectionManager.ts（DingTalk Stream の WebSocket 接続を
// 監視し、切断・無応答時に新しいクライアントへ張り替える接続マネージャー）の単体テスト。
// - 実際の SDK（dingtalk-stream の DWClient）や WebSocket は使わず、FakeClient / FakeSocket で
//   「connected フラグ」「readyState」「ping/pong/close/error イベント」を手動で操作する。
// - タイマー（ハートビート 20 秒、ヘルスチェック 60 秒、接続タイムアウト 10 秒、再接続バックオフ
//   1 秒〜30 秒）は vi.useFakeTimers() と vi.advanceTimersByTimeAsync() で仮想的に進めて検証する。
// - 本体は DingtalkAdapter.ts の DingtalkChannel から start()/stop()/noteActivity()/
//   requestReconnect() が呼ばれるため、ここではそれらの公開 API だけを通して振る舞いを確認する。
import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DingtalkConnectionManager,
  type DingtalkConnectionManagerOptions,
} from './DingtalkConnectionManager.js';

// 【補足】FakeSocket: ws の WebSocket の代役。EventEmitter を継承しているので emit('close') 等で
// イベントを発火でき、readyState（1 = OPEN）と ping（呼び出し回数を数えるモック関数）を持つ。
// DingtalkManagedSocket インターフェースと構造が一致するため、TypeScript の構造的型付けにより
// implements 宣言なしでそのまま渡せる。
class FakeSocket extends EventEmitter {
  readyState = 1;
  ping = vi.fn();
}

// 【補足】FakeClient: DWClient の代役。既定では「接続済み・ソケット OPEN」の健全な状態で、
// connect() は即座に解決する。テストごとに connect / disconnect を差し替えて失敗や遅延を再現する。
// registered は DingTalk の REGISTERED フレーム受信を模したフラグだが、マネージャー本体は参照しない。
// 「REGISTERED が来なくても接続済みとみなす」ことを確認するテストで false にして使う。
class FakeClient {
  connected = true;
  registered = true;
  socket = new FakeSocket();
  connect = vi.fn(async () => undefined);
  disconnect = vi.fn();
}

// 【補足】deferredPromise: 外部から resolve できる Promise を作るヘルパー。
// connect() を「いつまでも終わらない」状態にしておき、テストの好きなタイミングで完了させるために使う。
// `let resolve!:` の `!` は確定代入アサーション（Promise コンストラクター内で同期的に代入されることを
// コンパイラーに伝える）。
function deferredPromise<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

// 【補足】createManager: テスト用のマネージャーを作る。既定では createClient が毎回新しい
// FakeClient を返し、onClientChanged / log は何もしない。overrides で必要なものだけ差し替える
// （Partial<...> は全プロパティを省略可能にした型、`...overrides` のスプレッドで後勝ち上書き）。
function createManager(
  initialClient: FakeClient,
  overrides: Partial<DingtalkConnectionManagerOptions<FakeClient>> = {},
): DingtalkConnectionManager<FakeClient> {
  return new DingtalkConnectionManager({
    initialClient,
    createClient: () => new FakeClient(),
    getSocket: (client) => client.socket,
    onClientChanged: () => undefined,
    log: () => undefined,
    ...overrides,
  });
}

describe('DingtalkConnectionManager', () => {
  // 【補足】一部のテストだけが偽タイマーを使うため、後続テストに影響しないよう毎回実タイマーへ戻す。
  afterEach(() => {
    vi.useRealTimers();
  });

  // 【補足】基本動作: start() で initialClient を接続し onClientChanged で 1 回だけ通知すること、
  // stop() を 2 回呼んでも切断は 1 回だけ（冪等: idempotent）であることを確認する。
  it('connects the initial client and stops it idempotently', async () => {
    const initialClient = new FakeClient();
    const onClientChanged = vi.fn();
    const manager = createManager(initialClient, { onClientChanged });

    await manager.start();
    manager.stop();
    manager.stop();

    expect(initialClient.connect).toHaveBeenCalledOnce();
    expect(onClientChanged).toHaveBeenCalledOnce();
    expect(onClientChanged).toHaveBeenCalledWith(initialClient);
    expect(initialClient.disconnect).toHaveBeenCalledOnce();
  });

  // 【補足】connect() が解決しても、connected=false / readyState=0（CONNECTING）の間は
  // onClientChanged を呼ばないこと（waitUntilReady の 100ms ポーリング）を検証する。
  // 未準備のクライアントを呼び出し元へ渡すと送信が失敗するため、この待機が必要。
  // 状態を OPEN にしてタイマーを 100ms 進めると、ポーリングが準備完了を検知して通知される。
  it('does not publish a client before its socket is open', async () => {
    vi.useFakeTimers();
    const initialClient = new FakeClient();
    initialClient.connected = false;
    initialClient.socket.readyState = 0;
    const onClientChanged = vi.fn();
    const manager = createManager(initialClient, { onClientChanged });

    const start = manager.start();
    await Promise.resolve();

    expect(onClientChanged).not.toHaveBeenCalled();

    initialClient.connected = true;
    initialClient.socket.readyState = 1;
    await vi.advanceTimersByTimeAsync(100);
    await start;

    expect(onClientChanged).toHaveBeenCalledWith(initialClient);
    manager.stop();
  });

  // 【補足】REGISTERED フレームを受け取っていなくても、connected かつソケット OPEN なら
  // 接続成功とみなすこと（10 秒のタイムアウトまで進めても reject されない）を確認する。
  it('accepts an open connected socket without a REGISTERED frame', async () => {
    vi.useFakeTimers();
    const initialClient = new FakeClient();
    initialClient.registered = false;
    const onClientChanged = vi.fn();
    const manager = createManager(initialClient, { onClientChanged });

    const start = manager.start();
    await vi.advanceTimersByTimeAsync(10_000);

    await expect(start).resolves.toBeUndefined();
    expect(onClientChanged).toHaveBeenCalledWith(initialClient);
    manager.stop();
  });

  // 【補足】初回 start() の接続失敗後に再度 start() すると、失敗したクライアントを使い回さず
  // createClient() で新しいクライアントを作ること、失敗したクライアントは切断されることを確認する。
  // （SDK のクライアントは内部状態を持つため、一度失敗したものを再利用すると不整合になりうる。）
  it('uses a fresh client when startup is retried after a failure', async () => {
    const initialClient = new FakeClient();
    initialClient.connect = vi
      .fn()
      .mockRejectedValue(new Error('invalid endpoint'));
    const retryClient = new FakeClient();
    const createClient = vi.fn(() => retryClient);
    const manager = createManager(initialClient, { createClient });

    await expect(manager.start()).rejects.toThrow('invalid endpoint');
    await manager.start();

    expect(initialClient.connect).toHaveBeenCalledOnce();
    expect(retryClient.connect).toHaveBeenCalledOnce();
    expect(createClient).toHaveBeenCalledOnce();
    expect(initialClient.disconnect).toHaveBeenCalledOnce();
    manager.stop();
  });

  // 【補足】接続中に stop() された後で connect() が遅れて成功した場合に、接続が漏れないことを検証する。
  // disconnect は 2 回呼ばれる: (1) stop() による activeClient の切断、
  // (2) connectClient() が中断後に遅れて解決した connect を検知して行う「late connection client」の切断。
  // start() 自体は「connection manager stopped」エラーで reject される。
  it('disconnects an initial client that opens after stop', async () => {
    const pendingConnect = deferredPromise<void>();
    const initialClient = new FakeClient();
    let open = false;
    initialClient.connect = vi.fn(async () => {
      await pendingConnect.promise;
      open = true;
    });
    initialClient.disconnect = vi.fn(() => {
      open = false;
    });
    const manager = createManager(initialClient);

    const start = manager.start();
    manager.stop();
    pendingConnect.resolve();
    await expect(start).rejects.toThrow('connection manager stopped');

    expect(open).toBe(false);
    expect(initialClient.disconnect).toHaveBeenCalledTimes(2);
  });

  // 【補足】正常に start → stop した後の再 start でも、停止済みの initialClient ではなく
  // createClient() の新しいクライアントで接続し、それを onClientChanged で通知することを確認する。
  it('uses a fresh client when restarted after stop', async () => {
    const initialClient = new FakeClient();
    const restartedClient = new FakeClient();
    const createClient = vi.fn(() => restartedClient);
    const onClientChanged = vi.fn();
    const manager = createManager(initialClient, {
      createClient,
      onClientChanged,
    });

    await manager.start();
    manager.stop();
    await manager.start();

    expect(createClient).toHaveBeenCalledOnce();
    expect(restartedClient.connect).toHaveBeenCalledOnce();
    expect(onClientChanged).toHaveBeenLastCalledWith(restartedClient);
    manager.stop();
  });

  // 【補足】ハートビート（20 秒間隔）で pong 等の受信が 2 回続けて無いと再接続することを検証する。
  // 時系列: 20s 時点は start 直後の活動扱いでリセットして ping 1 回目 → 40s で未応答 1 回目・ping 2 回目
  // （まだ再接続しない）→ 60s で未応答 2 回目に達し createClient() が呼ばれる。
  it('replaces the client after two consecutive missed heartbeats', async () => {
    vi.useFakeTimers();
    const initialClient = new FakeClient();
    const replacement = new FakeClient();
    const createClient = vi.fn(() => replacement);
    const manager = createManager(initialClient, { createClient });
    await manager.start();

    await vi.advanceTimersByTimeAsync(40_000);

    expect(initialClient.socket.ping).toHaveBeenCalledTimes(2);
    expect(createClient).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(20_000);

    expect(createClient).toHaveBeenCalledOnce();
    manager.stop();
  });

  // 【補足】毎回の ping に pong（socket.emit('pong')）で応答する健全な接続は張り替えないことを確認する。
  // 'pong' イベントは startMonitoring() が登録したリスナー経由で noteActivity() を呼ぶ。
  it('keeps a connection that responds to every heartbeat', async () => {
    vi.useFakeTimers();
    const initialClient = new FakeClient();
    const createClient = vi.fn(() => new FakeClient());
    const manager = createManager(initialClient, { createClient });
    await manager.start();

    for (let tick = 0; tick < 3; tick++) {
      await vi.advanceTimersByTimeAsync(20_000);
      initialClient.socket.emit('pong');
    }

    expect(initialClient.socket.ping).toHaveBeenCalledTimes(3);
    expect(createClient).not.toHaveBeenCalled();
    manager.stop();
  });

  // 【補足】socket.ping() が例外を投げても、タイマーコールバックから例外を漏らさず（プロセスを
  // 落とさず）再接続要求に変換することを検証する。
  it('reconnects instead of propagating a socket ping failure', async () => {
    vi.useFakeTimers();
    const initialClient = new FakeClient();
    initialClient.socket.ping.mockImplementation(() => {
      throw new Error('WebSocket is not open');
    });
    const createClient = vi.fn(() => new FakeClient());
    const manager = createManager(initialClient, { createClient });
    await manager.start();

    await vi.advanceTimersByTimeAsync(20_000);

    expect(createClient).toHaveBeenCalledOnce();
    manager.stop();
  });

  // 【補足】ソケット close で再接続が始まり、1 つ目の置き換えクライアントの接続が失敗したら
  // ちょうど 1 秒（初期バックオフ）後に 2 つ目を作ることを検証する（999ms ではまだ 1 回、1000ms で 2 回）。
  // 失敗した置き換えクライアントは切断され、最終的に成功すると元のクライアントも切断される。
  it('retries a failed replacement after one second', async () => {
    vi.useFakeTimers();
    const initialClient = new FakeClient();
    const failedReplacement = new FakeClient();
    failedReplacement.connect = vi.fn().mockRejectedValue(new Error('offline'));
    const recoveredClient = new FakeClient();
    const createClient = vi
      .fn()
      .mockReturnValueOnce(failedReplacement)
      .mockReturnValueOnce(recoveredClient);
    const manager = createManager(initialClient, { createClient });
    await manager.start();

    initialClient.socket.emit('close');
    await vi.advanceTimersByTimeAsync(999);
    expect(createClient).toHaveBeenCalledOnce();

    await vi.advanceTimersByTimeAsync(1);
    expect(createClient).toHaveBeenCalledTimes(2);
    expect(failedReplacement.disconnect).toHaveBeenCalledOnce();
    expect(initialClient.disconnect).toHaveBeenCalledOnce();
    manager.stop();
  });

  // 【補足】createClient() 自体が例外を投げる（クライアント生成に失敗する）場合も、
  // 再接続ループを抜けずに 1 秒後に再試行することを確認する。
  it('retries when creating a replacement client throws', async () => {
    vi.useFakeTimers();
    const initialClient = new FakeClient();
    const recoveredClient = new FakeClient();
    const createClient = vi
      .fn()
      .mockImplementationOnce(() => {
        throw new Error('client construction failed');
      })
      .mockReturnValueOnce(recoveredClient);
    const manager = createManager(initialClient, { createClient });
    await manager.start();

    initialClient.socket.emit('close');
    await vi.advanceTimersByTimeAsync(999);
    expect(createClient).toHaveBeenCalledOnce();

    await vi.advanceTimersByTimeAsync(1);
    expect(createClient).toHaveBeenCalledTimes(2);
    manager.stop();
  });

  // 【補足】再接続が失敗し続けたときのバックオフ上限 30 秒を検証する。
  // 試行時刻: 0s, 1s, 3s, 7s, 15s, 31s（待機 1→2→4→8→16 秒）、次は 32 秒ではなく上限 30 秒待って 61s。
  // よって 61 秒経過時点で 7 回。上限が無ければ 7 回目は 63s になり 6 回で止まる。
  it('caps reconnect backoff at thirty seconds', async () => {
    vi.useFakeTimers();
    const initialClient = new FakeClient();
    const createClient = vi.fn(() => {
      const client = new FakeClient();
      client.connect = vi.fn().mockRejectedValue(new Error('offline'));
      return client;
    });
    const manager = createManager(initialClient, { createClient });
    await manager.start();

    initialClient.socket.emit('close');
    await vi.advanceTimersByTimeAsync(61_000);

    expect(createClient).toHaveBeenCalledTimes(7);
    manager.stop();
  });

  // 【補足】close・error・明示的な requestReconnect()（SYSTEM disconnect フレーム相当）が同時に来ても、
  // 同じ世代で実行中の再接続タスクがあれば合流（coalesce）させ、置き換えクライアントは 1 つしか作らないこと。
  // 最後に stop() と resolve で保留中の connect を片付け、後続テストへ影響を残さない。
  it('coalesces simultaneous reconnect signals', async () => {
    vi.useFakeTimers();
    const initialClient = new FakeClient();
    const pendingConnect = deferredPromise<void>();
    const createClient = vi.fn(() => {
      const client = new FakeClient();
      client.connect = vi.fn(() => pendingConnect.promise);
      return client;
    });
    const manager = createManager(initialClient, { createClient });
    await manager.start();

    initialClient.socket.emit('close');
    initialClient.socket.emit('error', new Error('closed'));
    manager.requestReconnect(initialClient, 'SYSTEM disconnect');

    expect(createClient).toHaveBeenCalledOnce();
    manager.stop();
    pendingConnect.resolve();
    await vi.advanceTimersByTimeAsync(0);
  });

  // 【補足】connect() が永遠に返らない場合、10 秒で「Timed out connecting to DingTalk Stream.」として
  // start() が reject されることを検証する（SDK の connect がハングしても起動処理が止まらないため）。
  // `void ...catch(...)` で reject を受け止めておき、未処理拒否（unhandled rejection）にならないようにしている。
  it('times out the complete connection attempt', async () => {
    vi.useFakeTimers();
    const pendingConnect = deferredPromise<void>();
    const initialClient = new FakeClient();
    initialClient.connect = vi.fn(() => pendingConnect.promise);
    const manager = createManager(initialClient);
    let startupError: unknown;

    void manager.start().catch((error: unknown) => {
      startupError = error;
    });
    await vi.advanceTimersByTimeAsync(10_000);

    expect(startupError).toEqual(
      new Error('Timed out connecting to DingTalk Stream.'),
    );
    pendingConnect.resolve();
    await vi.advanceTimersByTimeAsync(0);
  });

  // 【補足】再接続中の置き換えクライアントが接続でハングした場合: 10 秒でタイムアウト → 1 秒待機 →
  // 11 秒時点で次のクライアントを作ることを検証する（10,999ms ではまだ 1 回）。
  it('retries after a replacement connection attempt times out', async () => {
    vi.useFakeTimers();
    const initialClient = new FakeClient();
    const pendingConnect = deferredPromise<void>();
    const stalledClient = new FakeClient();
    stalledClient.connect = vi.fn(() => pendingConnect.promise);
    const recoveredClient = new FakeClient();
    const createClient = vi
      .fn()
      .mockReturnValueOnce(stalledClient)
      .mockReturnValueOnce(recoveredClient);
    const manager = createManager(initialClient, { createClient });
    await manager.start();

    initialClient.socket.emit('close');
    await vi.advanceTimersByTimeAsync(10_999);
    expect(createClient).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);

    expect(createClient).toHaveBeenCalledTimes(2);
    pendingConnect.resolve();
    await vi.advanceTimersByTimeAsync(0);
    manager.stop();
  });

  // 【補足】初回 start() の接続待ち（startingGeneration が設定中）に requestReconnect() が来ても、
  // 並行して置き換えクライアントを作らないことを確認する（起動処理と再接続の二重接続を防ぐ）。
  it('does not start a parallel replacement while startup is opening', async () => {
    vi.useFakeTimers();
    const initialClient = new FakeClient();
    initialClient.connected = false;
    initialClient.socket.readyState = 0;
    const createClient = vi.fn(() => new FakeClient());
    const manager = createManager(initialClient, { createClient });

    const start = manager.start();
    await Promise.resolve();
    manager.requestReconnect(initialClient, 'SYSTEM disconnect');

    expect(createClient).not.toHaveBeenCalled();
    initialClient.connected = true;
    initialClient.socket.readyState = 1;
    await vi.advanceTimersByTimeAsync(100);
    await start;
    manager.stop();
  });

  // 【補足】世代（generation）管理の検証。古い世代の再接続タスク（oldReplacement の接続が保留中）が
  // 残っていても、stop → start で新しい世代になれば、新しいクライアントの close で再接続を始められること。
  // createClient の呼び出し順: 1) 旧世代の置き換え、2) 再 start 用、3) 新世代の置き換え → 計 3 回。
  it('allows a new generation to reconnect while an old task is pending', async () => {
    vi.useFakeTimers();
    const initialClient = new FakeClient();
    const pendingConnect = deferredPromise<void>();
    const oldReplacement = new FakeClient();
    oldReplacement.connect = vi.fn(() => pendingConnect.promise);
    const restartedClient = new FakeClient();
    const newReplacement = new FakeClient();
    const createClient = vi
      .fn()
      .mockReturnValueOnce(oldReplacement)
      .mockReturnValueOnce(restartedClient)
      .mockReturnValueOnce(newReplacement);
    const manager = createManager(initialClient, { createClient });
    await manager.start();

    initialClient.socket.emit('close');
    manager.stop();
    await manager.start();
    restartedClient.socket.emit('close');
    await vi.advanceTimersByTimeAsync(0);

    expect(createClient).toHaveBeenCalledTimes(3);
    pendingConnect.resolve();
    await vi.advanceTimersByTimeAsync(0);
    manager.stop();
  });

  // 【補足】ソケットの 'error' イベントでは、ハートビートを待たず即座に再接続を始めることを確認する。
  it('replaces the client immediately after a socket error', async () => {
    vi.useFakeTimers();
    const initialClient = new FakeClient();
    const createClient = vi.fn(() => new FakeClient());
    const manager = createManager(initialClient, { createClient });
    await manager.start();

    initialClient.socket.emit('error', new Error('network failure'));
    await vi.advanceTimersByTimeAsync(0);

    expect(createClient).toHaveBeenCalledOnce();
    manager.stop();
  });

  // 【補足】置き換え済みの古いクライアントから遅れて届いた再接続要求（late close）は、
  // client !== activeClient の判定で無視されることを確認する（不要な張り替えの連鎖を防ぐ）。
  it('ignores reconnect signals from a replaced client', async () => {
    vi.useFakeTimers();
    const initialClient = new FakeClient();
    const replacement = new FakeClient();
    const createClient = vi.fn(() => replacement);
    const manager = createManager(initialClient, { createClient });
    await manager.start();

    initialClient.socket.emit('close');
    await vi.advanceTimersByTimeAsync(0);
    expect(createClient).toHaveBeenCalledOnce();
    expect(initialClient.disconnect).toHaveBeenCalledOnce();

    manager.requestReconnect(initialClient, 'late close');
    expect(createClient).toHaveBeenCalledOnce();
    manager.stop();
  });

  // 【補足】置き換え成功後、古いクライアントの disconnect() が例外を投げても、新しいクライアントは
  // 有効なまま（切断されず、onClientChanged で通知済み）で、エラーはログに記録されるだけであること。
  it('keeps a healthy replacement when old-client cleanup fails', async () => {
    vi.useFakeTimers();
    const initialClient = new FakeClient();
    initialClient.disconnect.mockImplementation(() => {
      throw new Error('cleanup failed');
    });
    const replacement = new FakeClient();
    const onClientChanged = vi.fn();
    const log = vi.fn();
    const manager = createManager(initialClient, {
      createClient: () => replacement,
      onClientChanged,
      log,
    });
    await manager.start();

    initialClient.socket.emit('close');
    await vi.advanceTimersByTimeAsync(0);

    expect(onClientChanged).toHaveBeenLastCalledWith(replacement);
    expect(replacement.disconnect).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith(expect.stringContaining('cleanup failed'));
    manager.stop();
  });

  // 【補足】stop() 中の disconnect() 例外は呼び出し元（DingtalkChannel.disconnect()）へ伝播させず、
  // ログに出すだけであること（safeDisconnect の動作）を確認する。
  it('does not propagate disconnect failures during stop', async () => {
    const initialClient = new FakeClient();
    initialClient.disconnect.mockImplementation(() => {
      throw new Error('disconnect failed');
    });
    const log = vi.fn();
    const manager = createManager(initialClient, { log });
    await manager.start();

    expect(() => manager.stop()).not.toThrow();
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining('disconnect failed'),
    );
  });

  // 【補足】接続に失敗した置き換えクライアントの後始末（disconnect）まで例外を投げても、
  // 再接続ループが止まらず 1 秒後に次の試行へ進むことを確認する。
  it('retries when failed-client cleanup throws', async () => {
    vi.useFakeTimers();
    const initialClient = new FakeClient();
    const failedReplacement = new FakeClient();
    failedReplacement.connect = vi.fn().mockRejectedValue(new Error('offline'));
    failedReplacement.disconnect.mockImplementation(() => {
      throw new Error('disconnect failed');
    });
    const recoveredClient = new FakeClient();
    const createClient = vi
      .fn()
      .mockReturnValueOnce(failedReplacement)
      .mockReturnValueOnce(recoveredClient);
    const manager = createManager(initialClient, { createClient });
    await manager.start();

    initialClient.socket.emit('close');
    await vi.advanceTimersByTimeAsync(1_000);

    expect(createClient).toHaveBeenCalledTimes(2);
    manager.stop();
  });

  // 【補足】ヘルスチェック（60 秒間隔）の検証。noteActivity() でハートビート側は健全に保ちつつ
  // connected=false にすると、60s で失敗 1 回目、120s で 2 回目に達して再接続する（20s×6 = 120s）。
  // 受信はあるのに SDK 上は未接続という「半死に」状態を検出するための仕組み。
  it('replaces a client after two unhealthy state checks', async () => {
    vi.useFakeTimers();
    const initialClient = new FakeClient();
    const createClient = vi.fn(() => new FakeClient());
    const manager = createManager(initialClient, { createClient });
    await manager.start();
    initialClient.connected = false;

    for (let tick = 0; tick < 6; tick++) {
      manager.noteActivity(initialClient);
      await vi.advanceTimersByTimeAsync(20_000);
    }

    expect(createClient).toHaveBeenCalledOnce();
    manager.stop();
  });

  // 【補足】接続後に registered=false になっても、connected かつ OPEN ならヘルスチェックで
  // 不健全扱いせず張り替えないことを確認する（REGISTERED フレームは健全性の判定に使わない）。
  it('keeps an open connected client without a REGISTERED frame', async () => {
    vi.useFakeTimers();
    const initialClient = new FakeClient();
    const createClient = vi.fn(() => new FakeClient());
    const manager = createManager(initialClient, { createClient });
    await manager.start();
    initialClient.registered = false;

    for (let tick = 0; tick < 6; tick++) {
      manager.noteActivity(initialClient);
      await vi.advanceTimersByTimeAsync(20_000);
    }

    expect(createClient).not.toHaveBeenCalled();
    manager.stop();
  });

  // 【補足】再試行の待機中（バックオフのタイマーが残っている状態）に stop() すると、
  // 監視タイマーも含めて全タイマーが解除され（getTimerCount() が 0）、以後再試行されないこと。
  // タイマーが残るとプロセス終了を妨げたり、停止後に接続が復活したりするため重要。
  it('cancels a pending retry when stopped', async () => {
    vi.useFakeTimers();
    const initialClient = new FakeClient();
    const failedReplacement = new FakeClient();
    failedReplacement.connect = vi.fn().mockRejectedValue(new Error('offline'));
    const createClient = vi.fn(() => failedReplacement);
    const manager = createManager(initialClient, { createClient });
    await manager.start();

    initialClient.socket.emit('close');
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBeGreaterThan(0);

    manager.stop();

    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(createClient).toHaveBeenCalledOnce();
  });

  // 【補足】一度張り替えに成功した後の次の切断では、バックオフが 1 秒から再スタートすることを検証する
  // （retryDelay は reconnect() 呼び出しごとのローカル変数）。2 回目の切断後も 1 秒（999ms では未実行）で
  // 4 回目の createClient が呼ばれる。前回の 2 秒等が引き継がれていないことの確認。
  it('resets reconnect backoff after a successful replacement', async () => {
    vi.useFakeTimers();
    const initialClient = new FakeClient();
    const firstFailure = new FakeClient();
    firstFailure.connect = vi.fn().mockRejectedValue(new Error('offline'));
    const firstRecovery = new FakeClient();
    const secondFailure = new FakeClient();
    secondFailure.connect = vi.fn().mockRejectedValue(new Error('offline'));
    const secondRecovery = new FakeClient();
    const createClient = vi
      .fn()
      .mockReturnValueOnce(firstFailure)
      .mockReturnValueOnce(firstRecovery)
      .mockReturnValueOnce(secondFailure)
      .mockReturnValueOnce(secondRecovery);
    const manager = createManager(initialClient, { createClient });
    await manager.start();

    initialClient.socket.emit('close');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(createClient).toHaveBeenCalledTimes(2);

    firstRecovery.socket.emit('close');
    await vi.advanceTimersByTimeAsync(999);
    expect(createClient).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(createClient).toHaveBeenCalledTimes(4);
    manager.stop();
  });
});
