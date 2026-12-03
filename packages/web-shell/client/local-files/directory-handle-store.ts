/**
 * Persistence for the granted directory handle.
 *
 * A `FileSystemDirectoryHandle` is structured-cloneable, so IndexedDB keeps the
 * grant across reloads; without it every refresh would force the user back
 * through the native picker. IndexedDB can itself be unavailable (a blocked or
 * partitioned storage context), so every method fails soft — the caller treats
 * a miss as "ask again", never as an error.
 *
 * 日本語
 * 許可（grant）済みディレクトリハンドルの永続化。
 *
 * `FileSystemDirectoryHandle` は構造化複製（structured clone）可能なので、IndexedDB に
 * 保存すればリロードをまたいで許可を保持できる。これが無いと、ページを更新するたびに
 * ユーザーはネイティブのフォルダ選択ダイアログ（ピッカー）を通り直すことになる。
 * IndexedDB 自体が使えない場合（ブロックされた／パーティション化されたストレージ）もあるので、
 * どのメソッドも「穏やかに失敗（fail soft）」する。呼び出し側は取得失敗を
 * エラーではなく「もう一度ユーザーに聞く」として扱う。
 *
 * 【補足】このファイルの役割:
 * useLocalFilesBridge.ts から使われ、ユーザーが選んだフォルダのハンドルを
 * 保存（save）・復元（load）・削除（clear）する。実際の IndexedDB 操作は
 * ../utils/indexeddb.ts の runIndexedDbRequest() に任せている。
 * 例外を投げず boolean / undefined で結果を返すのは、保存できなくても機能自体は
 * 「毎回ピッカーを出す」形で動き続けられるため。
 */

import { runIndexedDbRequest, type IndexedDbSchema } from '../utils/indexeddb';

// 【補足】IndexedDB のデータベース名・バージョン・オブジェクトストア名・保存キー。
// バージョンを上げるとスキーマ移行（onupgradeneeded）が走るので、変更時は注意。
const DB_NAME = 'qwen-local-files';
const DB_VERSION = 1;
const STORE_NAME = 'handles';
const KEY = 'directory';

const SCHEMA: IndexedDbSchema = {
  name: DB_NAME,
  version: DB_VERSION,
  store: STORE_NAME,
};

// 【補足】ストアの公開インターフェース。save/clear は成功可否を boolean で、
// load は見つからなければ undefined を返す（例外は投げない）。
export interface DirectoryHandleStore {
  save(handle: FileSystemDirectoryHandle): Promise<boolean>;
  load(): Promise<FileSystemDirectoryHandle | undefined>;
  clear(): Promise<boolean>;
}

// 【補足】ストアを生成するファクトリ関数。
// - idb: IndexedDB のファクトリ（本番は window.indexedDB、テストでは fake-indexeddb 等を注入）。
// - baseUrl: 接続先デーモンの URL。pageOrigin: Web Shell ページ自身のオリジン。
// デーモンのオリジンがページと同じなら従来のキー 'directory' を使い、別オリジンの
// デーモンに接続している場合は 'directory:<デーモンオリジン>' のようにキーを分ける。
// 【推測】接続先デーモンごとに別フォルダを覚えておくため（デーモン A 用に選んだフォルダが
// デーモン B に勝手に公開されるのを防ぐ）。同一オリジンで旧キーを使い続けるのは既存データとの互換のため。
export function createDirectoryHandleStore(
  idb: IDBFactory,
  baseUrl: string,
  pageOrigin: string,
): DirectoryHandleStore {
  const daemonOrigin = new URL(baseUrl, pageOrigin).origin;
  const key =
    daemonOrigin === new URL(pageOrigin).origin
      ? KEY
      : `${KEY}:${daemonOrigin}`;
  return {
    // 【補足】ハンドルを保存する。put は同じキーがあれば上書き。
    async save(handle) {
      try {
        await runIndexedDbRequest(idb, SCHEMA, 'readwrite', (store) =>
          store.put(handle, key),
        );
        return true;
      } catch {
        return false;
      }
    },
    async load() {
      try {
        const stored = await runIndexedDbRequest(
          idb,
          SCHEMA,
          'readonly',
          (store) => store.get(key),
        );
        // Only a directory handle is a valid stored grant; anything else (a
        // stale value from another feature, a corrupted record) is a miss.
        // 日本語
        // 保存済みの許可として有効なのはディレクトリハンドルだけ。それ以外（別機能が残した古い値、
        // 壊れたレコード）は「見つからなかった」扱いにする。
        return (stored as { kind?: unknown } | undefined)?.kind === 'directory'
          ? (stored as FileSystemDirectoryHandle)
          : undefined;
      } catch {
        return undefined;
      }
    },
    // 【補足】保存済みハンドルを削除する（ユーザーが接続解除したときなど）。
    async clear() {
      try {
        await runIndexedDbRequest(idb, SCHEMA, 'readwrite', (store) =>
          store.delete(key),
        );
        return true;
      } catch {
        return false;
      }
    },
  };
}
