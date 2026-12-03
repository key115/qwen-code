/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * The facts a session record uses to prove which process wrote it.
 *
 * A PID alone proves nothing: PIDs are recycled within a boot, repeat
 * across PID namespaces, and repeat across machines that share one home
 * directory. A record therefore carries three things — the PID, a start
 * token that changes when the PID is recycled, and the PID namespace it
 * was written from — and a reader believes a record only when all three
 * still describe a running process as the reader sees it.
 *
 * Linux exposes all three cheaply. Everywhere else the token and the
 * namespace are `null`, and liveness degrades to "is the PID running".
 *
 * 日本語
 * セッションレコードが「どのプロセスが書いたか」を証明するために使う情報。
 *
 * PID だけでは何も証明できない。PID は同じ起動（boot）中にも再利用されるし、PID 名前空間
 * （PID namespace、コンテナなど）をまたぐと重複し、ホームディレクトリを共有する別マシン間でも重複する。
 * そこでレコードには 3 つの情報を持たせる — PID、PID が再利用されると変わる開始トークン（start token）、
 * そして書き込み元の PID 名前空間。読み手は、この 3 つすべてが「読み手から見て今も動いているプロセス」
 * を指しているときだけ、そのレコードを信じる。
 *
 * Linux ではこの 3 つを安価に取得できる。それ以外の OS ではトークンと名前空間は `null` になり、
 * 生存判定は「その PID が動いているか」だけに格下げされる。
 *
 * 【補足】このファイルの役割: registry.ts の readLiveSessionRecords()（生きているセッションだけを列挙）
 * と writeOwnRecord()（自分のレコードを書く）から使われる、プロセス同一性判定の部品。
 * これがないと、クラッシュしたセッションの古いレコードが、同じ PID を偶然得た無関係なプロセスを
 * 「生きているセッション」と誤認させ、メッセージを誤送信する恐れがある。
 * /proc/<pid>/stat や /proc/sys/kernel/random/boot_id は Linux の procfs の仮想ファイル。
 */

import * as fs from 'node:fs';

/**
 * True when `pid` belongs to a running process.
 *
 * `EPERM` means the process exists but belongs to another user: that is
 * still alive. A zombie answers the signal too, but it has exited and will
 * never act again, so it counts as dead.
 *
 * 日本語
 * `pid` が動作中のプロセスのものなら true。
 *
 * `EPERM` は「プロセスは存在するが別ユーザーのもの」を意味するので、生存とみなす。
 * ゾンビプロセスもシグナルには応答するが、既に終了していて二度と動かないので死亡とみなす。
 * 【補足】process.kill(pid, 0) はシグナル 0（実際には何も送らない）で存在確認だけを行う Unix の定番手法。
 * 存在しなければ ESRCH 例外が投げられる。
 */
export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return !isZombie(pid);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return (code === 'EPERM' || code === 'EACCES') && !isZombie(pid);
  }
}

/** Fields after the parenthesized command name of `/proc/<pid>/stat`. （`/proc/<pid>/stat` のうち、括弧で囲まれたコマンド名より後ろのフィールド列） */
function statFieldsAfterComm(pid: number): string[] | null {
  let raw: string;
  try {
    raw = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
  } catch {
    return null;
  }
  // The command name may itself contain spaces and ')', so anchor on the
  // last one: field 3 (state) is the first token after it.
  // コマンド名自体に空白や ')' が含まれ得るので、最後の ')' を基準にする。
  // その直後の最初のトークンがフィールド 3（state: プロセス状態）になる。
  const commEnd = raw.lastIndexOf(')');
  if (commEnd === -1) return null;
  return raw
    .slice(commEnd + 1)
    .trim()
    .split(/\s+/);
}

// 【補足】state が 'Z'（zombie: 終了済みだが親が回収していない）かを判定する。Linux 以外では常に false。
function isZombie(pid: number): boolean {
  if (process.platform !== 'linux') return false;
  return statFieldsAfterComm(pid)?.[0] === 'Z';
}

let cachedBootId: string | undefined;

/**
 * The kernel's per-boot id, or null when it cannot be read.
 *
 * A success is cached, since it cannot change while this process lives. A
 * failure is not: the first read tends to land at a moment of descriptor
 * pressure, and caching that would disable reuse protection for good.
 *
 * 日本語
 * カーネルの起動ごとの ID（boot id）。読めなければ null。
 *
 * 成功した値はキャッシュする（このプロセスが生きている間は変わらないため）。失敗はキャッシュしない。
 * 最初の読み込みはファイルディスクリプタが逼迫しているタイミングに当たりがちで、
 * 失敗をキャッシュすると PID 再利用対策が永久に無効になってしまうため。
 */
export function readLocalBootId(): string | null {
  if (cachedBootId !== undefined) return cachedBootId;
  if (process.platform !== 'linux') return null;
  try {
    const value = fs
      .readFileSync('/proc/sys/kernel/random/boot_id', 'utf8')
      .trim();
    if (/^[0-9a-f-]+$/i.test(value)) {
      cachedBootId = value;
      return value;
    }
  } catch {
    // Retried on the next call.
    // 次回の呼び出しで再試行する。
  }
  return null;
}

/**
 * `<boot id>:<start ticks>` for `pid` on Linux, or null.
 *
 * Start ticks separate two processes that shared a PID within one boot; the
 * boot id separates boots, and with them machines. Without the boot id this
 * returns null rather than bare ticks, so one machine never writes two
 * token shapes that a reader could mistake for a mismatch.
 *
 * 日本語
 * Linux 上での `pid` の `<boot id>:<start ticks>`。取得できなければ null。
 *
 * start ticks（起動時刻のクロックティック数）は、同じ起動中に同じ PID を使った 2 つのプロセスを区別する。
 * boot id は起動（＝ひいてはマシン）を区別する。boot id が取れないときは ticks だけを返さず null を返す。
 * そうしないと、1 台のマシンが 2 種類の形式のトークンを書いてしまい、読み手が不一致と誤判定しかねない。
 * 【補足】例: "1b2c...-...:123456"。registry.ts で record.procStart として保存・比較される。
 */
export function readProcStartToken(pid: number): string | null {
  if (process.platform !== 'linux') return null;
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const bootId = readLocalBootId();
  if (bootId === null) return null;
  // Field 22 (starttime) is the 20th token after the command name.
  // フィールド 22（starttime）はコマンド名の後ろの 20 番目のトークン（0 始まりで添字 19）。
  const startTime = statFieldsAfterComm(pid)?.[19];
  return startTime !== undefined && /^\d+$/.test(startTime)
    ? `${bootId}:${startTime}`
    : null;
}

/** The inode of this process's PID namespace on Linux, or null. （Linux 上でこのプロセスの PID 名前空間の inode 番号。取れなければ null） */
export function readPidNamespaceId(): number | null {
  if (process.platform !== 'linux') return null;
  try {
    return fs.statSync('/proc/self/ns/pid').ino;
  } catch {
    return null;
  }
}

/** The boot id inside a start token, or null for a token without one. （開始トークンに含まれる boot id。含まれなければ null） */
export function bootIdOf(procStart: string): string | null {
  const separator = procStart.indexOf(':');
  return separator === -1 ? null : procStart.slice(0, separator);
}

/**
 * True when `pid` is alive and is the process that recorded `procStart`.
 *
 * A missing token on either side degrades to plain liveness: declaring a
 * live session dead is the worse mistake.
 *
 * 日本語
 * `pid` が生きていて、かつ `procStart` を記録したプロセスそのものであれば true。
 *
 * どちらか一方にトークンがなければ、単純な生存判定に格下げする。
 * 生きているセッションを死んでいると判定する方が、より悪い誤りだから。
 * 【補足】`procStart == null` は `==`（緩い等価）なので null と undefined の両方に一致する。
 */
export function isSameProcess(
  pid: number,
  procStart: string | null | undefined,
): boolean {
  if (!isPidAlive(pid)) return false;
  if (procStart == null) return true;
  const current = readProcStartToken(pid);
  if (current === null) return true;
  return current === procStart;
}
