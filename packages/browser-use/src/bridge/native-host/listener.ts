/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { lstat, unlink } from 'node:fs/promises';
import { connect, type Server } from 'node:net';
// 【補足】このファイルの役割: Native Host のソケット待ち受け（listen）と、残骸ソケットの安全な掃除。
// UNIX ソケットはプロセスが異常終了するとファイルが残り、次回の listen が EADDRINUSE で失敗する。
// そのとき「誰も accept していない」「本人所有」「途中で置き換えられていない」ことを確かめてから
// だけ削除し、再 listen する。呼び出し元は native-host/index.ts の start() と shutdown()。

// 【補足】ソケットファイルの同一性（デバイス番号 dev + inode 番号 ino）。パスが同じでも別物に
// 置き換わったかどうかを判別するのに使う。
export interface SocketIdentity {
  dev: number;
  ino: number;
}
function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
// 【補足】コールバック形式の server.listen() を Promise 化する。listen 失敗は 'error' イベントで
// 届くので、一時的に error リスナーを付けて reject に繋ぐ。
export async function listen(
  server: Server,
  socketPath: string,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => reject(error);
    server.once('error', onError);
    server.listen(socketPath, () => {
      server.off('error', onError);
      resolve();
    });
  });
}

export function isAddressInUse(error: unknown): boolean {
  return hasErrorCode(error, 'EADDRINUSE');
}

function hasErrorCode(error: unknown, code: string): boolean {
  return isObject(error) && error.code === code;
}

// 【補足】残骸ソケットを除去できたときだけ再 listen して true を返す。除去できなければ false
// （呼び出し側は元の EADDRINUSE エラーを投げる）。
export async function recoverStaleSocketAndListen(
  server: Server,
  socketPath: string,
): Promise<boolean> {
  if (!(await removeStaleSocket(socketPath))) return false;
  await listen(server, socketPath);
  return true;
}

/** Remove only an owned Unix socket that no process is accepting connections on. （自分が所有し、かつどのプロセスも接続を受け付けていない UNIX ソケットだけを削除する） */
// 【補足】手順: lstat → ソケットか・本人所有か確認 → 接続を試して誰も応答しないか確認 →
// もう一度 lstat して dev/ino が変わっていない（確認中に他者が新しいソケットを作っていない）ことを
// 確認 → unlink。TOCTOU（確認と使用の間の競合）を狭めるための二重確認。
async function removeStaleSocket(socketPath: string): Promise<boolean> {
  if (process.platform === 'win32') return false;
  const info = await lstat(socketPath).catch((error: unknown) => {
    if (hasErrorCode(error, 'ENOENT')) return undefined;
    throw error;
  });
  if (info === undefined) return true;
  if (!info.isSocket()) return false;
  if (typeof process.getuid === 'function' && info.uid !== process.getuid())
    return false;
  if (await socketAcceptsConnections(socketPath)) return false;
  const current = await lstat(socketPath).catch((error: unknown) => {
    if (hasErrorCode(error, 'ENOENT')) return undefined;
    throw error;
  });
  if (current === undefined) return true;
  if (
    !current.isSocket() ||
    current.dev !== info.dev ||
    current.ino !== info.ino
  )
    return false;
  await unlink(socketPath).catch((error: unknown) => {
    if (!hasErrorCode(error, 'ENOENT')) throw error;
  });
  return true;
}

// 【補足】listen 直後に自分のソケットの dev/ino を記録しておくためのもの。
export async function currentSocketIdentity(
  socketPath: string,
): Promise<SocketIdentity | undefined> {
  if (process.platform === 'win32') return undefined;
  const info = await lstat(socketPath).catch(() => undefined);
  if (info === undefined || !info.isSocket()) return undefined;
  return { dev: info.dev, ino: info.ino };
}

// 【補足】終了時、パスのソケットが「自分が作ったもの（dev/ino 一致）」のときだけ削除する。
// 新しい Host が同じパスで listen し直していた場合に、それを誤って消さないため。
export async function unlinkOwnedSocket(
  socketPath: string,
  identity: SocketIdentity | undefined,
): Promise<void> {
  if (process.platform === 'win32' || identity === undefined) return;
  const current = await currentSocketIdentity(socketPath);
  if (
    current === undefined ||
    current.dev !== identity.dev ||
    current.ino !== identity.ino
  )
    return;
  await unlink(socketPath).catch((error: unknown) => {
    if (!hasErrorCode(error, 'ENOENT')) throw error;
  });
}

// 【補足】接続を試し、ECONNREFUSED / ENOENT なら「誰も受け付けていない」と判定する。
// それ以外のエラーや 500ms のタイムアウトは安全側に倒して「受け付けている（使用中）」とみなす。
// settled フラグで resolve が 1 回だけ行われるようにしている。
async function socketAcceptsConnections(socketPath: string): Promise<boolean> {
  return await new Promise<boolean>((resolve) => {
    const candidate = connect(socketPath);
    let settled = false;
    const finish = (active: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      candidate.destroy();
      resolve(active);
    };
    const timer = setTimeout(() => finish(true), 500);
    candidate.once('connect', () => finish(true));
    candidate.once('error', (error: Error) => {
      finish(
        !hasErrorCode(error, 'ECONNREFUSED') && !hasErrorCode(error, 'ENOENT'),
      );
    });
  });
}
