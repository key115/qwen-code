/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { lstat, mkdir, realpath, stat } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

// 【補足】このファイルの役割: ブリッジ用 UNIX ソケットを置くディレクトリの安全性を検証する。
// 同じマシンの他ユーザーがソケットを差し替えたり盗み見たりできないよう、
// ディレクトリが「本人所有・0700 相当」で、祖先ディレクトリも他人に置換されないことを確かめる。
// 呼び出し元: native-host/index.ts の start()（listen 前）、discovery.ts、
// chrome-extension-transport.ts（接続前に verifySocketPeerPath）。Windows では何もしない
// （名前付きパイプを使うため）。

// 【補足】ソケットの親ディレクトリを 0700 で作成（既存なら EEXIST を無視）し、検証する。
export async function prepareSocketDirectory(
  socketPath: string,
): Promise<void> {
  if (process.platform === 'win32') return;
  await mkdir(dirname(socketPath), { mode: 0o700 }).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  });
  await verifySocketDirectory(socketPath);
}

// 【補足】lstat（シンボリックリンクを辿らない stat）で、親ディレクトリが本物のディレクトリ・
// 本人所有・group/other 権限なし、であることを確認する。
// `process.getuid!()` の `!` は「undefined ではない」と TypeScript に伝える非 null アサーション
// （win32 以外では getuid が必ず存在する）。
async function verifySocketDirectory(socketPath: string): Promise<void> {
  if (process.platform === 'win32') return;
  const directory = dirname(socketPath);
  const info = await lstat(directory);
  if (
    !info.isDirectory() ||
    info.uid !== process.getuid!() ||
    (info.mode & 0o077) !== 0
  ) {
    throw new Error(
      `Chrome bridge requires a private user-owned directory: ${directory}`,
    );
  }
  // Ancestors must not let another user replace the private directory. Root's
  // sticky /tmp is safe; canonicalization also handles macOS /var and /tmp.
  //
  // 日本語
  // 祖先ディレクトリが、他のユーザーにこの専用ディレクトリを置き換えさせてはならない。
  // root 所有でスティッキービット付きの /tmp は安全。正規化（realpath）により macOS の
  // /var や /tmp（実体は /private 配下へのシンボリックリンク）も扱える。
  // 【補足】解決前のパスと realpath 後のパスの両方について、ルートまで遡って各祖先が
  // 「root か本人の所有」かつ「group/other 書き込み不可（ただし root 所有のスティッキーは可）」かを検査する。
  // 0o1000 がスティッキービット（他人のファイルを削除・改名できなくする）。
  for (const start of [resolve(directory), await realpath(directory)]) {
    let ancestor = dirname(start);
    for (;;) {
      const entry = await lstat(ancestor);
      const parent = await stat(ancestor);
      if (
        (entry.uid !== 0 && entry.uid !== process.getuid!()) ||
        (parent.uid !== 0 && parent.uid !== process.getuid!()) ||
        ((parent.mode & 0o022) !== 0 &&
          !(parent.uid === 0 && (parent.mode & 0o1000) !== 0))
      ) {
        throw new Error(
          `Chrome bridge socket has an unsafe ancestor: ${ancestor}`,
        );
      }
      const next = dirname(ancestor);
      if (next === ancestor) break;
      ancestor = next;
    }
  }
}

// 【補足】接続先（相手側）のソケットが安全なディレクトリ内にあり、本人所有のソケットであることを
// 確認する。他人が置いた偽ソケットへ接続してしまうことを防ぐ。
export async function verifySocketPeerPath(socketPath: string): Promise<void> {
  if (process.platform === 'win32') return;
  await verifySocketDirectory(socketPath);
  const info = await lstat(socketPath);
  if (!info.isSocket() || info.uid !== process.getuid!()) {
    throw new Error(
      `Chrome bridge requires a user-owned socket: ${socketPath}`,
    );
  }
}
