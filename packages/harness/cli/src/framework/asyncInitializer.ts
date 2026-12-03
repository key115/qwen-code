/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 「生成 → 初期化 → 利用 → 破棄」を非同期に管理する汎用の入れ物。
// 各 Framework（sdkAppFramework.ts など）が設定サービス・MCP マネージャー・認証などの
// リソースを `this.x ??= new AsyncInitializer({ create, init, dispose })` の形で保持する。
// コンストラクタの時点で生成と初期化を即座に開始し（eager）、利用側は whenReady() で完了を待つ。
// 初期化途中で dispose されても、生成済みの値は必ず dispose に渡されるのが重要な性質。

/** Owns creation, initialization and disposal of one eagerly started resource.
 * Creation must clean up partial results if it rejects. Once creation succeeds,
 * dispose owns the result even if initialization fails. Initialization must honor
 * its cancellation signal; disposal waits for its actual completion.
 */
// 事前に起動する 1 つのリソースの作成、初期化、破棄を管理する。
// 作成に失敗したら、途中までできたリソースは作成側で片付ける。
// 作成に成功してからは、初期化が失敗しても dispose が破棄を担当する。
// 初期化は中止シグナルに従い、破棄処理は初期化が実際に終わるまで待つ。
export class AsyncInitializer<T> {
  private readonly createPromise: Promise<T>;
  private readonly initPromise: Promise<T>;
  private readonly initController = new AbortController();
  // 【補足】`!:`（definite assignment assertion）は「コンストラクタ内で代入しないが、使う前には必ず
  // 代入される」とコンパイラに伝える指定。initialized が true になるまで get() で読ませない。
  private value!: T;
  private initialized = false;
  private disposed = false;
  private disposePromise?: Promise<void>;

  constructor(
    private readonly options: {
      create: () => T | Promise<T>;
      init?: (value: T, signal: AbortSignal) => void | Promise<void>;
      dispose: (value: T) => void | Promise<void>;
    },
  ) {
    // 【補足】async の即時実行関数で包むことで、create() が同期的に例外を投げても
    // コンストラクタからは例外にならず、拒否された Promise に変換される。
    // init は create の完了後に実行され、その前に dispose されていれば throwIfAborted で中断する。
    this.createPromise = (async () => options.create())();
    this.initPromise = this.createPromise.then(async (value) => {
      if (options.init) {
        this.initController.signal.throwIfAborted();
        await options.init(value, this.initController.signal);
      }
      this.value = value;
      this.initialized = true;
      return value;
    });
    // Starting work without an immediate consumer must not cause an unhandled
    // rejection. Keep the original rejected promise for every eventual waiter.
    // すぐに受け取る側がいない状態で処理を開始しても、未処理の拒否を発生させない。
    // 後から待つすべての呼び出し元が同じ失敗を受け取れるよう、元の拒否された Promise を保持する。
    void this.initPromise.catch(() => {});
  }

  // 【補足】初期化完了後に同期的に値を取り出す。未初期化・破棄後の呼び出しはプログラムの誤りとして例外。
  get(): T {
    if (this.disposed) throw new Error('Resource is disposed');
    if (!this.initialized) throw new Error('Resource not yet initialized');
    return this.value;
  }

  /** Only preparation operations, such as supplying a host, are safe at this stage. */
  // この段階で安全に行えるのは、ホストを渡すなどの準備処理だけ。
  whenCreated(): Promise<T> {
    if (this.disposed) throw new Error('Resource is disposed');
    return this.createPromise;
  }

  whenReady(): Promise<T> {
    if (this.disposed) throw new Error('Resource is disposed');
    return this.initPromise;
  }

  isInitialized(): boolean {
    return this.initialized && !this.disposed;
  }

  dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise;
    this.disposed = true;
    // Publish the promise before invoking user cleanup, including synchronous
    // cleanup that re-enters dispose().
    // 利用側の後片付けを呼ぶ前に Promise を公開する。同期の後片付けが
    // dispose() を再び呼ぶ場合も同様。
    this.disposePromise = this.initPromise
      .catch(() => {})
      .then(() =>
        this.createPromise.then(
          async (value) => {
            try {
              await this.options.dispose(value);
            } finally {
              this.initialized = false;
              this.value = undefined as T;
            }
          },
          () => {
            /* A failed creator owns its partial-result cleanup. */
            // 作成途中で失敗した場合の後片付けは、作成側が担う。
          },
        ),
      );
    void this.disposePromise.catch(() => {});
    // 【補足】進行中の init に中断シグナルを送る。disposePromise は initPromise の終了（成功・失敗とも）を
    // 待ってから、生成に成功していれば options.dispose を呼ぶ。生成自体が失敗していれば何もしない。
    this.initController.abort();
    return this.disposePromise;
  }

  whenDisposed(): Promise<void> {
    return this.disposePromise ?? Promise.resolve();
  }

  isDisposed(): boolean {
    return this.disposed;
  }
}
