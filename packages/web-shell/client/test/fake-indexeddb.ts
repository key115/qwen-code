/**
 * In-memory IndexedDB stand-in for jsdom.
 *
 * jsdom ships no IndexedDB, and the Web Shell's stores only need a single
 * object store with put/get/delete plus the request/transaction event order
 * they rely on (`onsuccess` before `oncomplete`, `onabort` on failure).
 *
 * `deferGets` holds every `get` until `releaseLoads()`, which is how tests
 * create a window where a restore is still reading while other work happens.
 *
 * Known gaps, all in the direction of being *more* forgiving than a browser:
 * values are stored by reference (no structured clone, so aliasing bugs are
 * invisible), a closed database still transacts, an unknown store yields a
 * throwaway map instead of throwing `NotFoundError`, the database name and
 * version and transaction mode are ignored, and requests settle in a microtask
 * rather than a task.
 *
 * 日本語
 * jsdom 用のインメモリ版 IndexedDB 代替実装。
 *
 * jsdom には IndexedDB が無い。Web Shell のストアが必要とするのは、オブジェクトストア 1 つに対する
 * put/get/delete と、それらが前提にしているリクエスト/トランザクションのイベント順序
 * （`onsuccess` が `oncomplete` より先、失敗時は `onabort`）だけである。
 *
 * `deferGets` を指定すると、すべての `get` を `releaseLoads()` が呼ばれるまで保留する。
 * テストはこれを使って「復元（restore）処理がまだ読み込み中の間に別の処理が走る」状況を作る。
 *
 * 既知の差異（いずれもブラウザより「寛容」な方向）:
 * 値は参照のまま保存される（structured clone しないので、別名参照（aliasing）のバグは見えない）、
 * close 済みのデータベースでもトランザクションできる、存在しないストアは `NotFoundError` を投げずに
 * 使い捨ての Map を返す、DB 名・バージョン・トランザクションモードは無視される、
 * リクエストの完了はタスク（task）ではなくマイクロタスク（microtask）で起こる。
 */

// 【補足】このファイルの役割: テスト専用の IndexedDB フェイク（偽実装）を提供する。
// createFakeIndexedDB() が返す `factory` を本物の `indexedDB`（IDBFactory）の代わりに注入して使う。
// 主な利用元: client/components/managed/managed-pending-storage.test.ts、
// client/hooks/useComposerCore.dom.test.tsx など（下書きや保留メッセージを IndexedDB に保存する処理のテスト）。
// failOpen / failRequests / blockedThenSuccess / deferGets のオプションで、
// 「open 失敗」「リクエスト失敗」「blocked イベント」「読み込みの遅延」といった異常系・競合系を再現できる。
// 【補足】TypeScript の `as unknown as IDBFactory` は「型を一度 unknown に落としてから別の型と主張する」
// 二段キャストで、Java のキャストと違い実行時チェックは一切ない（型検査を黙らせるだけ）。

// 【補足】IndexedDB のイベントハンドラ（onsuccess 等）の型。未設定時は null。
type Handler = (() => void) | null;

export interface FakeIndexedDbOptions {
  // 【補足】true なら indexedDB.open() 自体を失敗させる（onerror が呼ばれる）。
  failOpen?: boolean;
  // 【補足】true なら put/get/delete のすべてのリクエストを失敗させる（トランザクションは onabort）。
  failRequests?: boolean;
  /** Fires `blocked` first, then a success that must close its connection. （先に `blocked` を発火し、その後に成功を通知する。成功側はその接続を閉じる必要がある） */
  blockedThenSuccess?: boolean;
  /** Holds every `get` request until `releaseLoads()` is called. （`releaseLoads()` が呼ばれるまで、すべての `get` リクエストを保留する） */
  deferGets?: boolean;
}

// 【補足】createFakeIndexedDB() の戻り値。テストは factory を注入し、db / stores で中身を直接検査・準備する。
export interface FakeIndexedDb {
  factory: IDBFactory;
  db: FakeDatabase;
  // 【補足】ストア名 → (キー → 値) の二重 Map。テストから保存内容を直接確認できる。
  stores: Map<string, Map<string, unknown>>;
  /** Settles every held `get` request, in issue order. （保留中の `get` リクエストを発行順にすべて完了させる） */
  releaseLoads(): void;
}

// 【補足】IDBRequest の偽物。生成時に結果（またはエラー）を持ち、マイクロタスクで onsuccess / onerror を呼ぶ。
// `settle` はトランザクション側へ「成功/失敗」を伝えるコールバックで、これにより oncomplete / onabort が後続する。
// `defer` が true のときは自動完了せず、外部から complete() を呼ぶまで待つ（deferGets 用）。
class FakeRequest<T> {
  result: T | undefined;
  error: Error | null = null;
  onsuccess: Handler = null;
  onerror: Handler = null;
  private settled = false;
  private readonly settle?: (ok: boolean) => void;

  constructor(
    result?: T,
    error?: Error,
    settle?: (ok: boolean) => void,
    defer = false,
  ) {
    this.result = result;
    this.error = error ?? null;
    this.settle = settle;
    // The store attaches its handlers synchronously after issuing the request,
    // and the real IndexedDB never settles before that.
    //
    // 日本語
    // ストア側はリクエストを発行した直後に同期的にハンドラを登録する。本物の IndexedDB も
    // それより前に完了することはない。
    // 【補足】そのため queueMicrotask で「現在の同期処理が終わった後」に完了させる。
    // コンストラクタ内で即座に onsuccess を呼ぶと、まだハンドラが null で通知が失われてしまう。
    if (!defer) queueMicrotask(() => this.complete());
  }

  // 【補足】二重完了を防ぎつつ、エラーなら onerror → settle(false)、成功なら onsuccess → settle(true) の順に呼ぶ。
  // 「リクエストの onsuccess がトランザクションの oncomplete より先」という実ブラウザの順序を再現している。
  complete(): void {
    if (this.settled) return;
    this.settled = true;
    if (this.error) {
      this.onerror?.();
      this.settle?.(false);
      return;
    }
    this.onsuccess?.();
    this.settle?.(true);
  }
}

// 【補足】IDBTransaction の偽物。objectStore() が返す put/get/delete は FakeRequest を返し、
// リクエスト完了後にさらに 1 マイクロタスク遅らせて oncomplete（成功）/ onabort（失敗）を発火する。
// コンストラクタ引数の `private readonly data` は TypeScript の「パラメータプロパティ」で、
// 引数宣言と同時にフィールド定義・代入まで行う（Java ならフィールド宣言 + this.data = data に相当）。
class FakeTransaction {
  oncomplete: Handler = null;
  onabort: Handler = null;
  onerror: Handler = null;
  error: Error | null = null;

  constructor(
    private readonly data: Map<string, unknown>,
    private readonly failRequests: boolean,
    private readonly deferGets: boolean,
    private readonly pendingGets: Array<() => void>,
  ) {}

  objectStore(): {
    put(value: unknown, key: unknown): FakeRequest<undefined>;
    get(key: unknown): FakeRequest<unknown>;
    delete(key: unknown): FakeRequest<undefined>;
  } {
    const settle = (ok: boolean) => {
      queueMicrotask(() => {
        if (ok) this.oncomplete?.();
        else this.onabort?.();
      });
    };
    const fail = () =>
      new FakeRequest<unknown>(undefined, new Error('request failed'), settle);
    return {
      put: (value, key) => {
        if (this.failRequests) {
          return fail() as FakeRequest<undefined>;
        }
        // Reference, not clone: see the header's fidelity note.
        // 参照のまま保存し、複製はしない（ファイル冒頭の「再現度」に関する注記を参照）。
        this.data.set(String(key), value);
        return new FakeRequest<undefined>(undefined, undefined, settle);
      },
      get: (key) => {
        if (this.failRequests) return fail();
        if (this.deferGets) {
          // 【補足】自動完了しないリクエストを作り、完了関数を pendingGets に積む。
          // テストが releaseLoads() を呼ぶまで、呼び出し側の await は解決しない。
          const request = new FakeRequest<unknown>(
            this.data.get(String(key)),
            undefined,
            settle,
            true,
          );
          this.pendingGets.push(() => request.complete());
          return request;
        }
        return new FakeRequest<unknown>(
          this.data.get(String(key)),
          undefined,
          settle,
        );
      },
      delete: (key) => {
        if (this.failRequests) {
          return fail() as FakeRequest<undefined>;
        }
        this.data.delete(String(key));
        return new FakeRequest<undefined>(undefined, undefined, settle);
      },
    };
  }
}

// 【補足】IDBDatabase の偽物。テストは `closed` を見て「接続が閉じられたか」を検証できる。
export class FakeDatabase {
  closed = false;
  readonly objectStoreNames: { contains(name: string): boolean };

  constructor(
    private readonly stores: Map<string, Map<string, unknown>>,
    private readonly failRequests: boolean,
    private readonly deferGets: boolean,
    private readonly pendingGets: Array<() => void>,
  ) {
    this.objectStoreNames = {
      contains: (name: string) => this.stores.has(name),
    };
  }

  createObjectStore(name: string): void {
    this.stores.set(name, new Map<string, unknown>());
  }

  transaction(name: string): FakeTransaction {
    const data = this.stores.get(name) ?? new Map<string, unknown>();
    return new FakeTransaction(
      data,
      this.failRequests,
      this.deferGets,
      this.pendingGets,
    );
  }

  close(): void {
    this.closed = true;
  }

  /** Puts a record in place without going through a transaction. （トランザクションを介さずにレコードを直接配置する） */
  // 【補足】テストの前提データ（以前のセッションで保存済みの値など）を用意するためのヘルパー。
  seed(storeName: string, key: string, value: unknown): void {
    let store = this.stores.get(storeName);
    if (!store) {
      store = new Map<string, unknown>();
      this.stores.set(storeName, store);
    }
    store.set(key, value);
  }
}

// 【補足】フェイク IndexedDB を生成するエントリポイント。open() は呼ぶたびに新しいリクエストを返し、
// マイクロタスクで次の順にイベントを発火する:
//   1. failOpen なら onerror を呼んで終了
//   2. blockedThenSuccess なら onblocked
//   3. 初回 open のみ onupgradeneeded（ここでストア作成処理が走る）
//   4. onsuccess
export function createFakeIndexedDB(
  options: FakeIndexedDbOptions = {},
): FakeIndexedDb {
  const stores = new Map<string, Map<string, unknown>>();
  const pendingGets: Array<() => void> = [];
  const db = new FakeDatabase(
    stores,
    options.failRequests === true,
    options.deferGets === true,
    pendingGets,
  );
  let started = false;
  const open = () => {
    // A fresh request per open, like the real API: two concurrent opens that
    // shared one object would overwrite each other's handlers and strand the
    // loser's promise.
    //
    // 日本語
    // 本物の API と同じく、open のたびに新しいリクエストを作る。2 つの同時 open が 1 つのオブジェクトを
    // 共有すると、互いのハンドラを上書きし合い、負けた側の Promise が永遠に解決しなくなる。
    const request = {
      result: db as unknown as IDBDatabase,
      error: null as Error | null,
      onsuccess: null as Handler,
      onerror: null as Handler,
      onblocked: null as Handler,
      onupgradeneeded: null as Handler,
    };
    queueMicrotask(() => {
      if (options.failOpen) {
        request.error = new Error('open failed');
        request.onerror?.();
        return;
      }
      if (options.blockedThenSuccess) {
        // `blocked` is not terminal: a success can still follow it.
        // `blocked` は終端イベントではない。その後に success が続くこともある。
        request.onblocked?.();
      }
      // The real IndexedDB fires this only when the version increases; the
      // first open of a fresh database is exactly that case.
      //
      // 日本語
      // 本物の IndexedDB はバージョンが上がったときだけ upgradeneeded を発火する。
      // 新規データベースの最初の open がまさにそのケースにあたる。
      if (!started) {
        started = true;
        request.onupgradeneeded?.();
      }
      request.onsuccess?.();
    });
    return request as unknown as IDBOpenDBRequest;
  };
  return {
    factory: { open } as unknown as IDBFactory,
    db,
    stores,
    releaseLoads() {
      // 【補足】`!` は非 null アサーション（TypeScript 専用、実行時チェックなし）。length > 0 なので shift() は必ず値を返す。
      while (pendingGets.length > 0) pendingGets.shift()!();
    },
  };
}
