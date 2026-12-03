/**
 * Shared IndexedDB plumbing for the Web Shell.
 *
 * Every operation opens a fresh connection and resolves only on transaction
 * commit: a write acknowledged before `oncomplete` can still be lost if the
 * page goes away. A `blocked` open is not terminal — a success can still
 * follow — so a success that arrives after the rejection closes that fresh
 * connection instead of leaking one that would block future upgrades.
 *
 * 日本語
 * Web Shell で共有する IndexedDB（ブラウザ内蔵のキーバリュー型データベース）の基盤処理。
 *
 * 各操作は毎回新しい接続を開き、トランザクションのコミット完了時にだけ resolve する。
 * `oncomplete` より前に「書き込み完了」と返してしまうと、ページが閉じられた場合にその書き込みが
 * 失われる可能性があるためである。`blocked`（他の接続がバージョン更新を妨げている）状態の open は
 * 最終結果ではなく、その後に success が来ることもある。そこで reject した後に success が届いた場合は、
 * その新しい接続を閉じる。閉じずに放置すると、将来のバージョン更新（upgrade）をブロックする
 * 接続が漏れてしまう。
 * 【補足】主な呼び出し元: components/managed/managed-pending-storage.ts、
 * hooks/composer-draft-attachments.ts（下書きの添付ファイル保存）、local-files/directory-handle-store.ts。
 * IndexedDB の API はコールバック（onsuccess 等）ベースなので、ここで Promise に包んで
 * async/await で扱えるようにしている。
 */

// 【補足】DB 名・バージョン・オブジェクトストア（テーブルに相当）名・blocked 時のエラーメッセージ。

export interface IndexedDbSchema {
  name: string;
  version: number;
  store: string;
  blockedMessage?: string;
}

// 【補足】DB を開く。初回またはバージョンが上がったときは onupgradeneeded でストアを作成する。
// discarded フラグ: blocked で reject 済みなら、後から来た success の接続は即 close する。
export function openIndexedDatabase(
  idb: IDBFactory,
  schema: IndexedDbSchema,
): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = idb.open(schema.name, schema.version);
    let discarded = false;
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(schema.store)) {
        db.createObjectStore(schema.store);
      }
    };
    request.onsuccess = () => {
      if (discarded) {
        request.result.close();
        return;
      }
      resolve(request.result);
    };
    request.onerror = () =>
      reject(request.error ?? new Error('IndexedDB open failed'));
    request.onblocked = () => {
      discarded = true;
      reject(
        new Error(
          schema.blockedMessage ??
            'IndexedDB open blocked by another connection',
        ),
      );
    };
  });
}

// 【補足】1 回のリクエスト（get / put / delete など）を 1 トランザクションで実行する。
// issue コールバックがストアに対して実際のリクエストを発行する（例: store => store.get(key)）。
// request.onsuccess では値を控えるだけで、resolve はトランザクション完了（tx.oncomplete）まで待つ。
// 成否にかかわらず finally で接続を閉じる。
export async function runIndexedDbRequest<T>(
  idb: IDBFactory,
  schema: IndexedDbSchema,
  mode: IDBTransactionMode,
  issue: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const db = await openIndexedDatabase(idb, schema);
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(schema.store, mode);
      const request = issue(tx.objectStore(schema.store));
      let value: T | undefined;
      request.onsuccess = () => {
        value = request.result;
      };
      request.onerror = () =>
        reject(request.error ?? new Error('IndexedDB request failed'));
      tx.oncomplete = () => resolve(value as T);
      tx.onabort = () =>
        reject(tx.error ?? new Error('IndexedDB transaction aborted'));
      tx.onerror = () =>
        reject(tx.error ?? new Error('IndexedDB transaction failed'));
    });
  } finally {
    db.close();
  }
}
