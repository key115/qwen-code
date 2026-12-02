// 【補足】このファイルの役割: 送信途中（pending）の新規セッション作成リクエストなどを、
// リロード後も復元できるようブラウザに一時保存する。ManagedSessionsPage.tsx と
// WorkspaceBindingCreator.tsx から使われる。
// 保存方式は 2 段構え:
//   - 128 KiB 以下: sessionStorage に JSON をそのまま保存。
//   - それより大きい（画像添付など）: IndexedDB に本体を置き、sessionStorage には
//     `{ storage: 'indexeddb', pendingId }` という参照だけを保存する（sessionStorage は容量が小さいため）。
import { randomUUID } from '../../utils/random-uuid.js';
import {
  runIndexedDbRequest,
  type IndexedDbSchema,
} from '../../utils/indexeddb';

const DATABASE = 'qwen-managed-pending';
const STORE = 'requests';
const INLINE_BYTES = 128 * 1024;

// 【補足】utils/indexeddb.ts の共通ヘルパーに渡す DB 定義（DB 名・版・オブジェクトストア名）。
const SCHEMA: IndexedDbSchema = {
  name: DATABASE,
  version: 1,
  store: STORE,
  blockedMessage: 'Pending request database is blocked.',
};

// 【補足】IndexedDB への 1 リクエストを Promise 化して実行する薄いラッパー。
function request<T>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  return runIndexedDbRequest(indexedDB, SCHEMA, mode, run);
}

// 【補足】sessionStorage の値が IndexedDB への参照形式なら、その pendingId を返す。
function reference(value: unknown): string | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const item = value as Record<string, unknown>;
  return item['storage'] === 'indexeddb' &&
    typeof item['pendingId'] === 'string'
    ? item['pendingId']
    : undefined;
}

// 【補足】IndexedDB のレコードを削除する。ただし保存時のキーが一致する場合だけ
// （同じ ID を別クライアントが使っていた場合に他人のデータを消さないため）。
async function remove(id: string, key: string): Promise<void> {
  const stored: unknown = await request('readonly', (store) => store.get(id));
  if (
    stored &&
    typeof stored === 'object' &&
    (stored as Record<string, unknown>)['key'] === key
  )
    await request('readwrite', (store) => store.delete(id));
}

// 【補足】保存値を読み出す。参照形式なら IndexedDB から本体を取り出し、キーの一致を確認する。
// 戻り値は unknown なので、呼び出し側で型検証（isManagedInput 等）してから使う。
export async function readManagedPending(key: string): Promise<unknown> {
  const stored: unknown = JSON.parse(sessionStorage.getItem(key) ?? 'null');
  const id = reference(stored);
  if (!id) return stored;
  const saved: unknown = await request('readonly', (store) => store.get(id));
  if (!saved || typeof saved !== 'object')
    throw new Error('The pending request could not be restored.');
  const item = saved as Record<string, unknown>;
  if (item['key'] !== key)
    throw new Error('The pending request belongs to another client.');
  return item['value'];
}

// 【補足】保存（value 指定時）または削除（value 省略時）を行い、成功なら true を返す。
// 手順: 既存値の参照 ID を控える → 新しい値をサイズに応じて sessionStorage / IndexedDB へ保存 →
// 古い IndexedDB レコードを削除。途中で失敗したら、今回作った IndexedDB レコードを掃除して false を返す。
// 既存値が壊れた JSON の場合、保存しようとしているなら安全のため失敗扱い、削除なら続行する。
export async function saveManagedPending(
  key: string,
  value?: unknown,
): Promise<boolean> {
  let id: string | undefined;
  try {
    const stored = sessionStorage.getItem(key);
    let previous: string | undefined;
    try {
      previous = reference(JSON.parse(stored ?? 'null'));
    } catch {
      if (value !== undefined) return false;
    }
    if (value === undefined) sessionStorage.removeItem(key);
    else {
      const encoded = JSON.stringify(value);
      if (new TextEncoder().encode(encoded).byteLength <= INLINE_BYTES) {
        sessionStorage.setItem(key, encoded);
      } else {
        id = randomUUID();
        await request('readwrite', (store) => store.put({ key, value }, id));
        sessionStorage.setItem(
          key,
          JSON.stringify({ storage: 'indexeddb', pendingId: id }),
        );
      }
    }
    if (previous) await remove(previous, key).catch(() => undefined);
    return true;
  } catch {
    const failed = id;
    if (failed) await remove(failed, key).catch(() => undefined);
    return false;
  }
}
