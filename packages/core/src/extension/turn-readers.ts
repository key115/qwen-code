/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import { statfsSync, type Dirent } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { isNodeError } from '../utils/errors.js';

// 【補足】このファイルの役割: 拡張機能ストア（Extension Store）を「今まさに使っているターン（turn）」が
// あるかどうかを、プロセス間で検出するための仕組み（ターン読み取りリース）。
// 仕組みの概要:
//   1. ターン開始時、createExtensionTurnReader() がストア内 `.turn-readers/<UUID>` に UNIX ドメインソケットを
//      listen する。ソケットが生きている＝そのプロセスがストアを読んでいる、という目印になる。
//   2. ストアを書き換える側は assertNoExtensionTurnReaders() で各ソケットへ接続を試み、
//      接続できた（=まだ生きている）なら ExtensionStoreInUseError を投げて書き換えを拒否する。
//   3. ECONNREFUSED / ENOENT なら持ち主のプロセスは終了済みなので、残骸のソケットファイルを削除する。
// プロセスが SIGKILL で落ちてもカーネルが listen を閉じるため、PID の再利用やハートビートに頼らずに済む。
// 主な呼び出し元: packages/core/src/extension/extension-store.ts（リース作成・書き込み前チェック）、
// packages/cli/src/serve/server.ts（supportsLocalExtensionTurnStore による対応可否の事前確認）。

// 【補足】ストアが使用中で書き換えできないことを表すエラー。`code` で機械的に判別できる。
export class ExtensionStoreInUseError extends Error {
  readonly code = 'extension_store_in_use';

  constructor() {
    super('extension_store_in_use: an active turn holds the extension store');
    this.name = 'ExtensionStoreInUseError';
  }
}

// Pathname sockets are meaningful only on a local filesystem. A remote kernel
// could otherwise report ECONNREFUSED for a live reader on another machine.
//
// 日本語
// パス名を持つソケットは、ローカルファイルシステム上でしか意味を持たない。そうでないと（NFS 等）、
// 別マシン上で生きている読み取り側に対して、リモートのカーネルが ECONNREFUSED を返してしまう可能性がある。
// 【補足】数値は statfs が返すファイルシステム種別のマジックナンバー。Linux では ext4(0xef53)、
// XFS(0x58465342)、btrfs(0x9123683e)、tmpfs(0x01021994) などのローカル FS を許可リスト化している。
// macOS では apfs/hfs 相当の種別番号。その他の OS（Windows 等）は空集合＝非対応。
const localTypes =
  process.platform === 'linux'
    ? new Set([
        0xef53, 0x58465342, 0x9123683e, 0x01021994, 0x794c7630, 0x2fc12fc1,
        0x858458f6,
      ])
    : process.platform === 'darwin'
      ? new Set([17, 26])
      : new Set<number>();

/** Capability probe before the Store exists. Actual admission rechecks the live mount. （ストアがまだ存在しない段階での対応可否の事前確認。実際の利用開始時には、その時点のマウントを再確認する） */
// 【補足】storeDir がまだ無い場合は ENOENT になるので、存在する親ディレクトリまで遡って statfs する。
// `>>> 0` は符号なし 32bit 整数に変換するイディオム（マジックナンバーが負数で返る環境への対策）。
export function supportsLocalExtensionTurnStore(storeDir: string): boolean {
  let candidate = path.resolve(storeDir);
  for (;;) {
    try {
      return localTypes.has(statfsSync(candidate).type >>> 0);
    } catch (error) {
      const parent = path.dirname(candidate);
      if (
        !isNodeError(error) ||
        error.code !== 'ENOENT' ||
        parent === candidate
      )
        return false;
      candidate = parent;
    }
  }
}

// AF_UNIX has a small address limit. Bind through a private short alias; the
// socket inode itself lives in the Store, including when QWEN_HOME is long.
//
// 日本語
// AF_UNIX（UNIX ドメインソケット）はアドレス長の上限が小さい（約 104〜108 バイト）。そこで短い私的なエイリアス
// （シンボリックリンク）経由で bind する。ソケットの inode 自体はストア内に作られるので、QWEN_HOME が長いパスでも動く。
// 【補足】一時ディレクトリにシンボリックリンク `r` → directory を作り、probe(alias) 終了後に必ず削除する（finally）。
async function withSocketDirectory<T>(
  directory: string,
  probe: (alias: string) => Promise<T>,
): Promise<T> {
  const prefix = path.join(tmpdir(), 'qwen-er-');
  // Leave space for mkdtemp's suffix, the alias, the UUID and the terminating NUL.
  // mkdtemp の接尾辞、エイリアス名、UUID、終端 NUL の分の長さを見込んでおく。
  // 【補足】TMPDIR が長くて 104 バイトを超えそうなら、短い '/tmp/qwen-er-' にフォールバックする。
  const socketPath = path.join(prefix + 'XXXXXX', 'r', '0'.repeat(36));
  const temp = await fs.mkdtemp(
    Buffer.byteLength(socketPath) < 104 ? prefix : '/tmp/qwen-er-',
  );
  try {
    const alias = path.join(temp, 'r');
    await fs.symlink(directory, alias);
    return await probe(alias);
  } finally {
    await fs.rm(temp, { recursive: true, force: true });
  }
}

async function unlinkIfPresent(file: string): Promise<void> {
  try {
    await fs.unlink(file);
  } catch (error) {
    if (!isNodeError(error) || error.code !== 'ENOENT') throw error;
  }
}

// 【補足】ターン読み取りリースを作成する。戻り値は「リースを解放する非同期関数」。
// 手順: ローカル FS か確認 → `.turn-readers` を 0o700 で作成 → UUID 名のソケットで listen。
// 接続してきた相手は即 destroy する（接続できること自体が生存の証拠なので、会話は不要）。
// server.unref() により、このソケットだけが理由で Node プロセスが終了できなくなることを防ぐ。
// 解放関数は二重呼び出しに備え closed フラグで close を 1 回に制限し、ソケットファイルも削除する。
// 呼び出し元: extension-store.ts（ターン開始時）。
export async function createExtensionTurnReader(
  storeDir: string,
): Promise<() => Promise<void>> {
  const directory = path.join(storeDir, '.turn-readers');
  if (!localTypes.has((await fs.statfs(storeDir)).type >>> 0)) {
    throw new Error(
      'Extension turn leases require a supported local filesystem',
    );
  }
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const name = randomUUID();
  const server = net.createServer((peer) => peer.destroy());
  await withSocketDirectory(directory, async (alias) => {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(path.join(alias, name), () => {
        server.off('error', reject);
        server.unref();
        resolve();
      });
    });
  });
  let closed = false;
  return async () => {
    if (!closed) {
      closed = true;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    await unlinkIfPresent(path.join(directory, name));
  };
}

// Called under the Store lock. A successful connection establishes liveness
// without asking a process to answer. On exit (including SIGKILL), the kernel
// closes the listener; PID reuse and wall clock/heartbeat delays do not matter.
//
// 日本語
// ストアのロックを保持した状態で呼ばれる。接続に成功すれば、相手プロセスに応答を求めずとも生存が確定する。
// プロセス終了時（SIGKILL を含む）はカーネルが listen を閉じるので、PID の再利用や
// 時計/ハートビートの遅延は問題にならない。
// 【補足】判定ルール:
//   - 接続成功 → 生存中 → ExtensionStoreInUseError を投げる。
//   - ECONNREFUSED / ENOENT → 持ち主は終了済み → 残骸のソケットファイルを削除して次へ。
//   - それ以外のエラーや 1 秒のタイムアウト → 安全側に倒して「使用中」とみなす。
//   - UUID 形式でない名前のエントリがあれば想定外なので、これも「使用中」として扱う。
// 呼び出し元: extension-store.ts の書き込み処理（拡張機能のインストール/更新前）。
export async function assertNoExtensionTurnReaders(
  storeDir: string,
): Promise<void> {
  const directory = path.join(storeDir, '.turn-readers');
  let entries: Dirent[];
  try {
    entries = (await fs.readdir(directory, { withFileTypes: true })).filter(
      (entry) => !(entry.isFile() && entry.name.startsWith('.')),
    );
  } catch (error) {
    if (isNodeError(error) && error.code === 'ENOENT') return;
    throw error;
  }
  if (!entries.length) return;
  if (!localTypes.has((await fs.statfs(storeDir)).type >>> 0))
    throw new ExtensionStoreInUseError();
  await withSocketDirectory(directory, async (alias) => {
    for (const { name } of entries) {
      if (!/^[0-9a-f-]{36}$/.test(name)) throw new ExtensionStoreInUseError();
      const held = await new Promise<boolean>((resolve) => {
        const socket = net.createConnection(path.join(alias, name));
        const finish = (live: boolean) => {
          socket.destroy();
          resolve(live);
        };
        socket.once('connect', () => finish(true));
        socket.once('error', (error) =>
          finish(
            !isNodeError(error) ||
              (error.code !== 'ECONNREFUSED' && error.code !== 'ENOENT'),
          ),
        );
        socket.setTimeout(1000, () => finish(true));
      });
      if (held) throw new ExtensionStoreInUseError();
      await unlinkIfPresent(path.join(directory, name));
    }
  });
}
