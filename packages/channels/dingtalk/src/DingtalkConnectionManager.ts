// 【補足】このファイルの役割: DingTalk Stream（WebSocket）クライアントの接続を監視し、
// 切断・無応答を検知したら新しいクライアントを作って張り直す接続マネージャー。
// SDK（dingtalk-stream の DWClient）組み込みの keepAlive / autoReconnect の代わりに使う。
// - DingtalkAdapter.ts の DingtalkChannel コンストラクターで `useConnectionManager`
//   （既定 true）のときに生成され、connect() で start()、disconnect() で stop() が呼ばれる。
// - 受信フレームのたびに DingtalkChannel から noteActivity()、SYSTEM の disconnect フレームで
//   requestReconnect() が呼ばれる。
// - テスト容易性のため、SDK の型に直接依存せず、下の最小インターフェース
//   （DingtalkManagedSocket / DingtalkManagedClient）とコールバック（options）で抽象化している。
//
// 【補足】DingtalkManagedSocket: 監視に必要な WebSocket（ws ライブラリ）の最小限の形。
// readyState が 1（OPEN）なら送受信可能。ping() で死活確認、'pong' / 'close' / 'error' を購読する。
// TypeScript のインターフェースは構造的型付け（structural typing）なので、Java と違い
// `implements` を宣言しなくても同じ形のオブジェクトなら代入できる。
export interface DingtalkManagedSocket {
  readyState: number;
  ping(): void;
  on(event: string, listener: (...args: unknown[]) => void): void;
  off(event: string, listener: (...args: unknown[]) => void): void;
}

// 【補足】DingtalkManagedClient: 管理対象クライアントの最小限の形（DWClient が満たす）。
export interface DingtalkManagedClient {
  connected: boolean;
  connect(): Promise<void>;
  disconnect(): void;
}

// 【補足】DingtalkConnectionManagerOptions: マネージャーに渡す依存。
// - initialClient: 最初の start() で使うクライアント（2 回目以降の start() は createClient() で作り直す）。
// - createClient: 再接続用の新しいクライアントを作るファクトリ。
// - getSocket: クライアント内部の WebSocket を取り出す（未接続なら undefined）。
// - onClientChanged: 接続に成功したクライアントを呼び出し元へ通知する（ハンドラー登録の付け替え用）。
// - log: 診断ログ出力。
// ジェネリクス `T extends DingtalkManagedClient` は Java の `<T extends X>` と同じ上限境界。
export interface DingtalkConnectionManagerOptions<
  T extends DingtalkManagedClient,
> {
  initialClient: T;
  createClient(): T;
  getSocket(client: T): DingtalkManagedSocket | undefined;
  onClientChanged(client: T): void;
  log(message: string): void;
}

// 【補足】タイミング定数:
// - SOCKET_OPEN: WebSocket.OPEN の値。
// - CONNECT_TIMEOUT_MS / READY_POLL_MS: 接続試行の上限 10 秒と、準備完了確認のポーリング間隔 100ms。
// - HEARTBEAT_*: 20 秒ごとに ping し、その間に受信（pong やフレーム）が 2 回続けて無ければ再接続。
// - HEALTH_*: 60 秒ごとに connected と readyState を確認し、2 回続けて不健全なら再接続。
// - *_RECONNECT_DELAY_MS: 再接続失敗時の指数バックオフ（exponential backoff）の初期値 1 秒・上限 30 秒。
const SOCKET_OPEN = 1;
const CONNECT_TIMEOUT_MS = 10_000;
const READY_POLL_MS = 100;
const HEARTBEAT_INTERVAL_MS = 20_000;
const MAX_HEARTBEAT_MISSES = 2;
const HEALTH_INTERVAL_MS = 60_000;
const MAX_HEALTH_FAILURES = 2;
const INITIAL_RECONNECT_DELAY_MS = 1_000;
const MAX_RECONNECT_DELAY_MS = 30_000;

// 【補足】DingtalkConnectionManager の主要な状態:
// - running: start() 済みで stop() されていないか。
// - generation: start()/stop() のたびに増える世代番号。非同期処理（接続・再接続ループ）は開始時の
//   世代を覚えておき、途中で世代が変わっていたら「古い処理」として結果を捨てる。
//   これにより、stop() 後に遅れて完了した接続が状態を上書きする競合を防ぐ。
// - hasStarted: 一度でも start() したか（再 start 時は initialClient を再利用しない）。
// - startingGeneration: start() の初回接続中の世代。この間の requestReconnect() は無視する。
// - activeClient: 現在使用中のクライアント。
// - reconnectTask / reconnectGeneration: 実行中の再接続処理（同じ世代で二重に走らせないため）。
// - cancelConnectionAttempts: 実行中の connectClient() を stop() から中断するための関数の集合。
// - *Timer / resolve*Delay: 待機中のタイマーと、その待機を即座に終わらせるための resolve 関数。
export class DingtalkConnectionManager<T extends DingtalkManagedClient> {
  private running = false;
  private generation = 0;
  private hasStarted = false;
  private startingGeneration?: number;
  private activeClient: T;
  private readyTimer?: ReturnType<typeof setTimeout>;
  private resolveReadyDelay?: () => void;
  private heartbeatTimer?: ReturnType<typeof setInterval>;
  private heartbeatMisses = 0;
  private activitySinceHeartbeat = false;
  private healthTimer?: ReturnType<typeof setInterval>;
  private healthFailures = 0;
  private reconnectTask?: Promise<void>;
  private reconnectGeneration?: number;
  private socketCleanup?: () => void;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private resolveRetryDelay?: () => void;
  private readonly cancelConnectionAttempts = new Set<() => void>();

  constructor(private readonly options: DingtalkConnectionManagerOptions<T>) {
    this.activeClient = options.initialClient;
  }

  // 【補足】start: 接続を開始する。既に実行中なら何もしない。
  // 1. 初回は initialClient、2 回目以降は createClient() で新規クライアントを用意。
  // 2. 世代を進め、connectClient() で接続し準備完了（connected かつ socket OPEN）まで待つ。
  // 3. 成功したら onClientChanged() で通知し、ハートビート/ヘルスチェックの監視を始める。
  // 4. 失敗時は、まだ同じ世代で動いていれば（途中で stop() されていなければ）後始末して
  //    停止状態に戻し、例外を呼び出し元（DingtalkChannel.connect()）へ投げ直す。
  async start(): Promise<void> {
    if (this.running) {
      return;
    }
    const client = this.hasStarted
      ? this.options.createClient()
      : this.activeClient;
    this.hasStarted = true;
    this.activeClient = client;
    this.running = true;
    const generation = ++this.generation;
    this.startingGeneration = generation;
    try {
      await this.connectClient(client, generation);
      this.options.onClientChanged(client);
      this.startMonitoring(client);
    } catch (error) {
      if (this.running && generation === this.generation) {
        this.safeDisconnect(client, 'startup client');
        this.running = false;
        this.generation++;
        this.stopMonitoring();
        this.cancelReadyDelay();
        this.cancelRetryDelay();
      }
      throw error;
    } finally {
      if (this.startingGeneration === generation) {
        this.startingGeneration = undefined;
      }
    }
  }

  // 【補足】noteActivity: 受信があったことを記録し、ハートビートの未応答カウントをリセットする。
  // 現在のクライアント以外（置き換え済みの古いクライアント）からの通知は無視する。
  noteActivity(client: T): void {
    if (!this.running || client !== this.activeClient) {
      return;
    }
    this.activitySinceHeartbeat = true;
    this.heartbeatMisses = 0;
  }

  // 【補足】requestReconnect: 再接続を要求する（非同期で開始し、完了は待たない）。
  // 停止中・古いクライアント・初回接続中・同世代の再接続が実行中、のいずれかなら無視する（重複防止）。
  // `void task.catch(...).finally(...)` は「Promise を待たずに放置する（fire-and-forget）」ことを
  // 明示する書き方で、未処理の reject（unhandled rejection）にならないよう catch でログに出す。
  requestReconnect(client: T, reason: string): void {
    const generation = this.generation;
    if (
      !this.running ||
      client !== this.activeClient ||
      this.startingGeneration === generation ||
      (this.reconnectTask && this.reconnectGeneration === generation)
    ) {
      return;
    }
    const task = this.reconnect(reason, generation);
    this.reconnectTask = task;
    this.reconnectGeneration = generation;
    void task
      .catch((error: unknown) => {
        this.options.log(`reconnect failed: ${String(error)}`);
      })
      .finally(() => {
        if (this.reconnectTask === task) {
          this.reconnectTask = undefined;
          this.reconnectGeneration = undefined;
        }
      });
  }

  // 【補足】stop: 停止する。世代を進めることで実行中の再接続ループや接続待ちを「古いもの」にし、
  // 監視タイマー・待機タイマーを解除、実行中の接続試行を中断（cancel）し、現在のクライアントを切断する。
  stop(): void {
    if (!this.running) {
      return;
    }
    this.running = false;
    this.generation++;
    this.startingGeneration = undefined;
    this.reconnectTask = undefined;
    this.reconnectGeneration = undefined;
    this.stopMonitoring();
    this.cancelReadyDelay();
    this.cancelRetryDelay();
    for (const cancel of this.cancelConnectionAttempts) {
      cancel();
    }
    this.cancelConnectionAttempts.clear();
    this.safeDisconnect(this.activeClient, 'active client');
  }

  // 【補足】startMonitoring: 指定クライアントの監視を始める。
  // - ソケットの 'pong' で活動を記録し、'close' / 'error' で再接続を要求する（解除用関数を socketCleanup に保存）。
  // - heartbeatTimer: 前回以降に活動が無ければ未応答回数を増やし、上限に達したら再接続。
  //   そうでなければソケットが OPEN かを確認して ping() を送る（相手が pong を返せば活動扱い）。
  // - healthTimer: connected フラグとソケット状態を定期確認し、連続して不健全なら再接続。
  private startMonitoring(client: T): void {
    this.stopMonitoring();
    this.activitySinceHeartbeat = true;
    this.heartbeatMisses = 0;
    this.healthFailures = 0;

    const socket = this.options.getSocket(client);
    if (socket) {
      const onPong = () => this.noteActivity(client);
      const onClose = () => this.requestReconnect(client, 'socket closed');
      const onError = () => this.requestReconnect(client, 'socket error');
      socket.on('pong', onPong);
      socket.on('close', onClose);
      socket.on('error', onError);
      this.socketCleanup = () => {
        socket.off('pong', onPong);
        socket.off('close', onClose);
        socket.off('error', onError);
      };
    }

    this.heartbeatTimer = setInterval(() => {
      if (!this.running || client !== this.activeClient) {
        return;
      }
      if (this.activitySinceHeartbeat) {
        this.activitySinceHeartbeat = false;
        this.heartbeatMisses = 0;
      } else {
        this.heartbeatMisses++;
      }
      if (this.heartbeatMisses >= MAX_HEARTBEAT_MISSES) {
        this.requestReconnect(client, 'heartbeat timeout');
        return;
      }
      const socket = this.options.getSocket(client);
      if (!socket || socket.readyState !== SOCKET_OPEN) {
        this.requestReconnect(client, 'socket is not open');
        return;
      }
      try {
        socket.ping();
      } catch (error) {
        this.requestReconnect(client, `socket ping failed: ${String(error)}`);
      }
    }, HEARTBEAT_INTERVAL_MS);

    this.healthTimer = setInterval(() => {
      if (!this.running || client !== this.activeClient) {
        return;
      }
      if (
        client.connected &&
        this.options.getSocket(client)?.readyState === SOCKET_OPEN
      ) {
        this.healthFailures = 0;
        return;
      }
      this.healthFailures++;
      if (this.healthFailures >= MAX_HEALTH_FAILURES) {
        this.requestReconnect(client, 'unhealthy connection state');
      }
    }, HEALTH_INTERVAL_MS);
  }

  private stopMonitoring(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
    if (this.healthTimer) {
      clearInterval(this.healthTimer);
      this.healthTimer = undefined;
    }
    this.socketCleanup?.();
    this.socketCleanup = undefined;
  }

  // 【補足】reconnect: 新しいクライアントを作って接続できるまで繰り返す再接続ループ。
  // - 成功: activeClient を差し替え、監視を付け替え、onClientChanged() で通知してから古いクライアントを切断。
  //   （新しい接続を確立してから古いものを閉じる「先に繋いでから切る」順序で、受信の空白を減らす。）
  // - 失敗: 作りかけのクライアントを切断し、待機後に再試行。待機時間は 1s→2s→4s… と倍増し最大 30 秒。
  // - 途中で stop() や世代変更があればループを抜ける。
  private async reconnect(reason: string, generation: number): Promise<void> {
    const previousClient = this.activeClient;
    let retryDelay = INITIAL_RECONNECT_DELAY_MS;
    while (this.running && generation === this.generation) {
      let replacement: T | undefined;
      try {
        replacement = this.options.createClient();
        await this.connectClient(replacement, generation);
        if (!this.running || generation !== this.generation) {
          this.safeDisconnect(replacement, 'stale replacement client');
          return;
        }
        this.activeClient = replacement;
        this.stopMonitoring();
        this.options.onClientChanged(replacement);
        this.startMonitoring(replacement);
        this.safeDisconnect(previousClient, 'replaced client');
        return;
      } catch (error) {
        if (replacement) {
          this.safeDisconnect(replacement, 'failed replacement client');
        }
        if (!this.running || generation !== this.generation) {
          return;
        }
        this.options.log(`${reason}: ${String(error)}`);
        await this.waitForRetry(retryDelay);
        retryDelay = Math.min(retryDelay * 2, MAX_RECONNECT_DELAY_MS);
      }
    }
  }

  // 【補足】connectClient: client.connect() にタイムアウトと中断を付けて実行し、その後準備完了を待つ。
  // - attemptEnded は「タイムアウトまたは stop() による中断で reject されるだけ」の Promise（Promise<never>）。
  //   Promise.race で connect と競わせることで、SDK の connect が返ってこなくても 10 秒で諦められる。
  // - `let rejectAttempt!:` の `!` は確定代入アサーション（Promise コンストラクター内で同期的に
  //   代入されることをコンパイラーに伝える）。
  // - 中断/タイムアウト後に connect が遅れて成功した場合は、そのクライアントを切断して接続を漏らさない。
  // - deadline は connect と waitUntilReady の合計で 10 秒になるよう共有している。
  private async connectClient(client: T, generation: number): Promise<void> {
    const deadline = Date.now() + CONNECT_TIMEOUT_MS;
    let abortAttempt = false;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let rejectAttempt!: (error: Error) => void;
    const attemptEnded = new Promise<never>((_resolve, reject) => {
      rejectAttempt = reject;
      timeout = setTimeout(() => {
        abortAttempt = true;
        reject(new Error('Timed out connecting to DingTalk Stream.'));
      }, CONNECT_TIMEOUT_MS);
    });
    const cancel = () => {
      abortAttempt = true;
      if (timeout) {
        clearTimeout(timeout);
        timeout = undefined;
      }
      rejectAttempt(new Error('DingTalk connection manager stopped.'));
    };
    this.cancelConnectionAttempts.add(cancel);

    const connect = client.connect();
    try {
      await Promise.race([connect, attemptEnded]);
    } catch (error) {
      if (abortAttempt) {
        void connect.then(
          () => this.safeDisconnect(client, 'late connection client'),
          () => undefined,
        );
      }
      throw error;
    } finally {
      if (timeout) {
        clearTimeout(timeout);
      }
      this.cancelConnectionAttempts.delete(cancel);
    }

    await this.waitUntilReady(client, generation, deadline);
  }

  // 【補足】safeDisconnect: 切断時の例外を握りつぶしてログだけ出す（後始末処理を中断させないため）。
  private safeDisconnect(client: T, context: string): void {
    try {
      client.disconnect();
    } catch (error) {
      this.options.log(`failed to disconnect ${context}: ${String(error)}`);
    }
  }

  // 【補足】waitForRetry / waitForReadyPoll: setTimeout による待機。resolve 関数をフィールドに保存して
  // おき、stop() 時に cancelRetryDelay() / cancelReadyDelay() から即座に待機を終わらせられるようにする。
  private waitForRetry(delay: number): Promise<void> {
    return new Promise((resolve) => {
      this.resolveRetryDelay = resolve;
      this.retryTimer = setTimeout(() => {
        this.retryTimer = undefined;
        this.resolveRetryDelay = undefined;
        resolve();
      }, delay);
    });
  }

  // 【補足】waitUntilReady: connect() の Promise 解決後も、実際に connected かつソケット OPEN に
  // なるまで 100ms 間隔でポーリングする。期限超過ならタイムアウト、停止/世代変更なら停止エラー。
  private async waitUntilReady(
    client: T,
    generation: number,
    deadline: number,
  ): Promise<void> {
    while (this.running && generation === this.generation) {
      if (
        client.connected &&
        this.options.getSocket(client)?.readyState === SOCKET_OPEN
      ) {
        return;
      }
      if (Date.now() >= deadline) {
        throw new Error('Timed out connecting to DingTalk Stream.');
      }
      await this.waitForReadyPoll();
    }
    throw new Error('DingTalk connection manager stopped.');
  }

  private waitForReadyPoll(): Promise<void> {
    return new Promise((resolve) => {
      this.resolveReadyDelay = resolve;
      this.readyTimer = setTimeout(() => {
        this.readyTimer = undefined;
        this.resolveReadyDelay = undefined;
        resolve();
      }, READY_POLL_MS);
    });
  }

  private cancelReadyDelay(): void {
    if (this.readyTimer) {
      clearTimeout(this.readyTimer);
      this.readyTimer = undefined;
    }
    this.resolveReadyDelay?.();
    this.resolveReadyDelay = undefined;
  }

  private cancelRetryDelay(): void {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }
    this.resolveRetryDelay?.();
    this.resolveRetryDelay = undefined;
  }
}
