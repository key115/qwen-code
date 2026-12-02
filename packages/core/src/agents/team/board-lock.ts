/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Two-tier locking for board item files.
 *
 * An in-process `Mutex` per path serializes local writers so they don't
 * stampede the OS lock (the cause of Windows `ELOCKED` flakiness), wrapping a
 * `proper-lockfile` cross-process lock that guards writers in other agent
 * processes, over `atomicWriteJSON`.
 *
 * The same discipline already exists in `tasks.ts` and `mailbox.ts`. This
 * implementation stays local to Agent Board so this feature does not also
 * rewrite those established paths.
 *
 * 日本語
 * ボード項目のファイルを二段階でロックします。
 * パスごとのプロセス内 Mutex がローカルの書き込みを順に処理し、OS のロックへの要求が集中して Windows で ELOCKED が断続的に発生するのを防ぎます。その内側では、別のエージェントプロセスからの書き込みを proper-lockfile のプロセス間ロックで直列化し、atomicWriteJSON で書き込みます。
 * tasks.ts と mailbox.ts にも同じ仕組みがあります。既存経路の変更を伴わないよう、この実装は Agent Board 内に置きます。
 */

import { randomUUID } from 'node:crypto';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import lockfile from 'proper-lockfile';
import { Mutex } from 'async-mutex';
import { Storage } from '../../config/storage.js';
import { isNodeError } from '../../utils/errors.js';
import { createDebugLogger } from '../../utils/debugLogger.js';

// 【補足】このファイルの役割: Agent Board（複数エージェントが共有する ~/.qwen/boards/ 配下の
// タスク・質問（ask）などの JSON ファイル群）の、パス生成・名前検証・レコード新規作成・排他ロック・古い項目の掃除を提供する。
// 主な利用元: ./asks.ts と ./board-tasks.ts（createBoardRecord で新規作成、withItemLock 内で
// atomicWriteJSON による更新、pruneCollection で完了済み項目の削除）。packages/core/src/board.ts は assertSafeName を再エクスポート。
// ロックの構造: 外側 = プロセス内 Mutex（async-mutex）、内側 = プロセス間ロック（proper-lockfile。
// `<file>.lock` ディレクトリを作って排他する方式）。
const debug = createDebugLogger('BOARD_LOCK');

/** Root for all boards: `~/.qwen/boards/`. （全てのボードのルートは ~/.qwen/boards/ です。） */
export const BOARDS_DIR = 'boards';

export function getBoardsRootDir(): string {
  return path.join(Storage.getGlobalQwenDir(), BOARDS_DIR);
}

/**
 * Board names become directory names, and filesystems disagree about case:
 * APFS and NTFS fold it, ext4 does not. Without folding here, `Sprint` and
 * `sprint` are one board on macOS/Windows and two on Linux, so the same name
 * does not mean the same board across the runtimes a board is shared between.
 * `SAFE_NAME` is ASCII-only, so a plain `toLowerCase()` is the whole rule.
 *
 * 日本語
 * ボード名はディレクトリ名になります。APFS と NTFS は大文字小文字を区別せず、ext4 は区別します。ここで小文字に統一しなければ、Sprint と sprint は macOS や Windows では同じボード、Linux では別のボードになり、共有するランタイムによって同じ名前の意味が変わります。SAFE_NAME は ASCII のみに限定しているため、toLowerCase() で統一できます。
 */
function boardDirName(board: string): string {
  return board.toLowerCase();
}

/** `~/.qwen/boards/{board}/` （ボード 1 つ分のディレクトリです。名前は小文字に統一します。） */
export function getBoardDir(board: string): string {
  return path.join(getBoardsRootDir(), boardDirName(board));
}

/** `~/.qwen/boards/{board}/{collection}/` （ボード内のコレクション（tasks や asks など）のディレクトリです。） */
export function getCollectionDir(board: string, collection: string): string {
  return path.join(getBoardDir(board), collection);
}

/**
 * Board and collection names reach the filesystem directly, so reject anything
 * that could escape the root. Deliberately stricter than "no slashes": a name
 * that survives this is also safe to print, to type into a command, and to use
 * as a JSON key.
 *
 * 日本語
 * ボード名とコレクション名はファイルシステムで直接使うため、ルートの外を参照できる値は拒否します。スラッシュの禁止だけより意図的に厳しくし、許可した名前を表示やコマンド入力、JSON キーでも安全に使えるようにします。
 */
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const WINDOWS_DEVICE_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

// 【補足】名前を検証し、不正なら例外を投げる。拒否するもの: SAFE_NAME に合わない名前、'.'/'..'
// （パストラバーサル対策）、末尾が '.'（Windows では末尾ドットが無視され別名になる）、
// CON/NUL/COM1 などの Windows 予約デバイス名。kind はエラーメッセージ用の種別名（'board name' など）。
export function assertSafeName(kind: string, name: string): void {
  if (
    !SAFE_NAME.test(name) ||
    name === '.' ||
    name === '..' ||
    name.endsWith('.') ||
    WINDOWS_DEVICE_NAME.test(name)
  ) {
    throw new Error(
      `Invalid ${kind} "${name}". Use 1-64 characters: letters, digits, ` +
        `dot, dash or underscore, starting with a letter or digit.`,
    );
  }
}

// 【補足】項目 ID の形式: 接頭辞（a = ask / t = task）+ '-' + UUID v4（randomUUID() の出力）。
// ID はファイル名になるため、外部から来た ID は assertItemId() で検証してからパスに使う。
const ITEM_ID =
  /^[at]-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function assertItemId(
  kind: string,
  id: string,
  prefix?: 'a' | 't',
): void {
  if (!ITEM_ID.test(id) || (prefix && !id.startsWith(`${prefix}-`))) {
    throw new Error(`Invalid ${kind} "${id}".`);
  }
}

// 【補足】所有者だけが読み書きできる（0o700）ディレクトリを用意する。mkdir の mode は既存ディレクトリや
// umask の影響で反映されないことがあるため、chmod で明示的に設定し直す。
async function ensurePrivateDir(dir: string): Promise<void> {
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  await fsp.chmod(dir, 0o700);
}

// 【補足】新しいボード項目を作成するジェネリック関数（T はレコードの型。Java のジェネリックメソッドと同様）。
// 手順: 名前検証 → ディレクトリを 0o700 で用意 → ID を生成して build(id) でレコードを作り、
// flag 'wx'（既に存在すれば EEXIST で失敗）・権限 0o600 で書き込む。新規ファイルなので他者との競合は
// 'wx' だけで防げ、ロックは不要。UUID の衝突は事実上起きないが、念のため最大 3 回まで再試行する。
export async function createBoardRecord<T>(
  board: string,
  collection: string,
  prefix: 'a' | 't',
  build: (id: string) => T,
): Promise<T> {
  assertSafeName('board name', board);
  assertSafeName('collection name', collection);
  const root = getBoardsRootDir();
  const boardDir = getBoardDir(board);
  const collectionDir = getCollectionDir(board, collection);
  await ensurePrivateDir(root);
  await ensurePrivateDir(boardDir);
  await ensurePrivateDir(collectionDir);

  for (let attempt = 0; attempt < 3; attempt++) {
    const id = `${prefix}-${randomUUID()}`;
    const record = build(id);
    try {
      await fsp.writeFile(
        path.join(collectionDir, `${id}.json`),
        JSON.stringify(record, null, 2),
        { flag: 'wx', mode: 0o600, flush: true },
      );
      return record;
    } catch (err) {
      if (isNodeError(err) && err.code === 'EEXIST') continue;
      throw err;
    }
  }
  throw new Error(`Could not allocate a ${collection} id.`);
}

// 【補足】proper-lockfile の設定。取得失敗時は最大 30 回、5ms〜100ms の指数バックオフ（exponential backoff、
// ランダム揺らぎあり）で再試行する。stale: 5000 は「5 秒以上更新されないロックはクラッシュしたプロセスの
// 残骸とみなして奪ってよい」の意味。ロックが他者に奪われた（compromised）場合は警告ログのみ。
const lockOptions: lockfile.LockOptions = {
  retries: {
    retries: 30,
    minTimeout: 5,
    maxTimeout: 100,
    factor: 2,
    randomize: true,
  },
  stale: 5000,
  onCompromised: (err) => debug.warn('board item lock compromised:', err),
};

// 【補足】ファイルパス → プロセス内 Mutex の対応表。使い終わった Mutex は withItemLock の finally で削除し、
// Map が際限なく大きくならないようにしている。
const fileLocks = new Map<string, Mutex>();

// 【補足】filePath に対する排他区間で fn を実行する（Java の synchronized ブロック＋ファイルロックに相当）。
// 1. パスごとの Mutex を取得（無ければ作成）し、runExclusive で同一プロセス内の呼び出しを 1 つずつ実行。
// 2. その中で proper-lockfile の lock() により他プロセスとも排他する。
// 3. ファイルが存在しない（ENOENT）場合、onMissing が渡されていればその戻り値を返す（「削除済み」を正常系として扱う）。
// 4. fn の成否にかかわらず finally でプロセス間ロックを解放し、解放失敗は警告ログのみ。
export function withItemLock<T>(
  filePath: string,
  fn: () => Promise<T>,
  onMissing?: () => T,
): Promise<T> {
  let lock = fileLocks.get(filePath);
  if (!lock) {
    lock = new Mutex();
    fileLocks.set(filePath, lock);
  }
  return lock
    .runExclusive(async () => {
      let release: (() => Promise<void>) | undefined;
      try {
        release = await lockfile.lock(filePath, lockOptions);
      } catch (err) {
        if (isNodeError(err) && err.code === 'ENOENT' && onMissing) {
          return onMissing();
        }
        throw err;
      }
      try {
        return await fn();
      } catch (err) {
        if (isNodeError(err) && err.code === 'ENOENT' && onMissing) {
          return onMissing();
        }
        throw err;
      } finally {
        try {
          await release?.();
        } catch (err) {
          debug.warn('failed to release lock:', err);
        }
      }
    })
    .finally(() => {
      // runExclusive releases before this callback; keep the mutex while a
      // queued caller has already acquired it.
      //
      // 日本語
      // runExclusive はこのコールバックより前にロックを解放します。
      // キュー内の次の呼び出しがすでに取得している場合は、そのミューテックスを保持します。
      const held = fileLocks.get(filePath);
      if (held && !held.isLocked()) fileLocks.delete(filePath);
    });
}

// 【補足】コレクション内で「決着（完了・回答済みなど）から olderThanMs 以上経過した」項目ファイルを削除し、
// 削除した項目 ID の配列を返す。filenamePattern で対象ファイルを絞り、settledAt(record) が決着時刻
// （未決着なら null）を返す。各ファイルは withItemLock 内で読み直すので、同時に更新中の項目を誤って消さない。
// 壊れた JSON は警告して読み飛ばし、途中で消えたファイルは onMissing（() => {}）で無視する。
// 呼び出し元: ./asks.ts / ./board-tasks.ts の掃除処理。
export async function pruneCollection(
  board: string,
  collection: string,
  filenamePattern: RegExp,
  settledAt: (record: unknown) => number | null,
  olderThanMs: number,
  now: number = Date.now(),
): Promise<string[]> {
  assertSafeName('board name', board);
  assertSafeName('collection name', collection);
  if (!Number.isFinite(olderThanMs) || olderThanMs < 0) {
    throw new Error('olderThanMs must be a non-negative finite number.');
  }
  if (!Number.isFinite(now)) throw new Error('now must be a finite number.');
  const dir = getCollectionDir(board, collection);
  let files: string[];
  try {
    files = await fsp.readdir(dir);
  } catch (err) {
    if (isNodeError(err) && err.code === 'ENOENT') return [];
    throw err;
  }

  const removed: string[] = [];
  for (const file of files) {
    if (!filenamePattern.test(file)) continue;
    const full = path.join(dir, file);
    await withItemLock(
      full,
      async () => {
        const raw = await fsp.readFile(full, 'utf8');
        let timestamp: number | null;
        try {
          timestamp = settledAt(JSON.parse(raw));
        } catch (err) {
          debug.warn(`skipping invalid ${file}:`, err);
          return;
        }
        if (
          timestamp === null ||
          !Number.isFinite(timestamp) ||
          now - timestamp < olderThanMs
        ) {
          return;
        }
        await fsp.unlink(full);
        // Report the item id, so callers can reconcile against the ids the
        // rest of the board surface reports.
        //
        // 日本語
        // ボードのほかの操作が返す ID と照合できるよう、
        // 項目の ID を報告します。
        removed.push(path.basename(file, '.json'));
      },
      () => {},
    );
  }
  return removed;
}
