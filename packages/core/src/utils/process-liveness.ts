/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Process liveness helpers shared by anything that records a PID on disk
 * and later has to decide whether that record still describes a running
 * process.
 *
 * A bare PID is not enough on its own: PIDs are recycled, so a record
 * written by a process that has since exited can be "confirmed alive" by
 * an unrelated process that happens to inherit the number. Pair
 * {@link isPidAlive} with {@link readProcStartToken} to close that gap
 * wherever the platform provides a start-time token.
 *
 * 日本語
 * ディスクに PID を記録し、後でその記録がまだ実行中のプロセスを指しているかを判定する必要がある
 * あらゆる箇所で共有される、プロセス生存確認ヘルパー。
 *
 * 素の PID だけでは不十分である: PID は再利用されるので、既に終了したプロセスが書いた記録が、
 * たまたまその番号を引き継いだ無関係なプロセスによって「生存確認」されてしまうことがある。
 * プラットフォームが開始時刻トークンを提供する場合は、{@link isPidAlive} と {@link readProcStartToken} を
 * 組み合わせてその穴を塞ぐこと。
 */

// 【補足】このファイルの役割: 上記のとおり。主な利用元は packages/core/src/services/session-registry.ts
// （セッション一覧から死んだセッションの記録を掃除する）、services/session-writer-lease.ts、
// ipc/uds-inbox.ts、agents/team/teamHelpers.ts など。多くの関数は Linux の /proc に依存し、
// それ以外の OS では保守的（「生きている」寄り）な結果に縮退する。

import * as fs from 'node:fs';
import { isNodeError } from './errors.js';

/**
 * True when the given PID belongs to a live process.
 *
 * `EPERM` (and Windows' `EACCES`) means the process exists but is owned
 * by another user — that is still alive, and reporting it as dead would
 * let one user's session sweep another's record out of a shared registry
 * directory. The zombie exclusion still applies on that path: the kernel
 * permission-checks signal 0 regardless of the target's state, so a
 * cross-user zombie reaches the catch too.
 *
 * 日本語
 * 指定した PID が生きているプロセスのものであれば true。
 *
 * `EPERM`（Windows では `EACCES`）は、プロセスは存在するが別ユーザーが所有していることを意味する —
 * それはやはり生存しており、死亡と報告すると、あるユーザーのセッションが共有レジストリディレクトリから
 * 別ユーザーの記録を掃除してしまう。その経路でもゾンビ除外は適用される: カーネルは対象の状態に関係なく
 * シグナル 0 の権限チェックを行うので、別ユーザーのゾンビも catch に到達するからである。
 */
export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    // 【補足】シグナル 0 は実際には何も送らず、「プロセスが存在し、シグナルを送れるか」だけを確認する
    // POSIX の定番手法。存在しなければ ESRCH で例外になる。
    process.kill(pid, 0);
    // A zombie answers kill(pid, 0) — the PID still exists — but the
    // process has already exited and only waits for its parent to reap
    // it. It will never act again, so for registry purposes it is dead;
    // without this, a spawn-but-never-wait parent keeps the record
    // listed for its entire lifetime.
    // ゾンビは kill(pid, 0) に応答する（PID はまだ存在する）が、プロセスは既に終了しており、
    // 親による回収（reap）を待っているだけである。二度と動作しないので、レジストリの目的上は死亡とみなす。
    // これが無いと、子を spawn したが wait しない親がいる場合、その親の生存期間中ずっと記録が一覧に残り続ける。
    return !isZombie(pid);
  } catch (err) {
    // `/proc/<pid>/stat` is world-readable by default, so the zombie
    // check works here as well; where it is not readable (hidepid),
    // `isZombie` degrades to false and behavior is unchanged.
    // `/proc/<pid>/stat` は既定で誰でも読めるので、ここでもゾンビ判定が機能する。読めない環境
    // （hidepid 設定）では `isZombie` は false に縮退し、挙動は変わらない。
    return (
      isNodeError(err) &&
      (err.code === 'EPERM' || err.code === 'EACCES') &&
      !isZombie(pid)
    );
  }
}

/**
 * True when `pid` is a zombie: exited but not yet reaped. Field 3
 * (state) of the same `/proc/<pid>/stat` line the token parser reads
 * carries it; `Z` is the one state that means "no longer running".
 * Unreadable `/proc` degrades to "not a zombie" — the conservative
 * direction, since the sweep only ever acts on a positive answer.
 *
 * Exported for callers that cannot use {@link isPidAlive} because they owe
 * their own caller a third answer: `isPidAlive` folds "could not tell" into
 * "dead", and for a runtime-status probe that would report a live session as
 * gone. Such a caller keeps its own `unknown` branch and asks only this one
 * question on the paths where `kill(pid, 0)` established that the pid exists.
 *
 * 日本語
 * `pid` がゾンビ（終了したがまだ回収されていない）なら true。トークン解析が読むのと同じ
 * `/proc/<pid>/stat` 行のフィールド 3（state）がそれを示し、`Z` が「もう実行されていない」を意味する唯一の状態である。
 * `/proc` が読めない場合は「ゾンビではない」に縮退する — 掃除処理は肯定の答えにしか反応しないので、
 * これが保守的な方向である。
 *
 * {@link isPidAlive} を使えない呼び出し元のために export している。そうした呼び出し元は自分の呼び出し元に
 * 3 つ目の答えを返す必要がある: `isPidAlive` は「判定できない」を「死亡」に含めてしまうので、実行時ステータスの
 * 問い合わせでは生きているセッションを消えたと報告してしまう。そうした呼び出し元は独自の `unknown` 分岐を持ち、
 * `kill(pid, 0)` で pid の存在が確認できた経路でのみこの問いだけを使う。
 */
export function isZombie(pid: number): boolean {
  if (process.platform !== 'linux') return false;
  let raw: string;
  try {
    raw = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
  } catch {
    return false;
  }
  // The state is the first token after the parenthesized `comm`, which
  // may itself contain spaces and ')' — anchor on the LAST ')'.
  // 状態は括弧で囲まれた `comm`（コマンド名）の直後の最初のトークン。comm 自体が空白や ')' を
  // 含み得るため、最後の ')' を基準にする。
  const commEnd = raw.lastIndexOf(')');
  if (commEnd === -1) return false;
  return raw
    .slice(commEnd + 1)
    .trimStart()
    .startsWith('Z');
}

/**
 * An opaque token that changes when a PID is recycled, or `null` when the
 * platform does not expose one cheaply.
 *
 * Backed by `boot_id` plus the `starttime` field of `/proc/<pid>/stat`
 * on Linux — the process start time in clock ticks since boot. Two processes
 * sharing a PID within one boot will not share `starttime`; across a
 * reboot they can, and a registry record outlives a reboot whenever the
 * machine crashes or loses power, so the boot id is what makes every
 * pre-reboot token provably foreign.
 *
 * `session-writer-lease.ts`'s `readProcessStartIdentity` builds the same
 * Linux identity, and is deliberately left alone: its token is a
 * persisted on-disk format with takeover semantics, so unifying them is a
 * change to that file's contract rather than a refactor. If a third
 * caller ever needs this, it imports from here — two is already the
 * limit.
 *
 * When the boot id is unreadable this returns `null` rather than a bare
 * tick count: emitting two token shapes on one machine would let a reader
 * that has the boot id "mismatch" a live session recorded without it and
 * sweep its record. A `null` degrades to a plain liveness check instead.
 *
 * Returns `null` on every non-Linux platform rather than shelling out to
 * `ps`: callers must already tolerate a missing token (the registry falls
 * back to a plain liveness check), and a subprocess per record would make
 * enumeration far more expensive than the problem it solves.
 *
 * 日本語
 * PID が再利用されると変化する不透明なトークン。プラットフォームが安価に提供しない場合は `null`。
 *
 * Linux では `boot_id` と `/proc/<pid>/stat` の `starttime` フィールド（起動以降のクロックティック単位の
 * プロセス開始時刻）を組み合わせて作る。1 回の起動中に同じ PID を共有する 2 つのプロセスが同じ `starttime` を
 * 持つことはないが、再起動をまたぐと一致し得る。マシンのクラッシュや電源断のたびにレジストリの記録は
 * 再起動より長く残るので、boot id があることで再起動前のトークンはすべて確実に別物と判定できる。
 *
 * `session-writer-lease.ts` の `readProcessStartIdentity` も同じ Linux 上の識別子を組み立てているが、
 * 意図的にそのままにしている: そのトークンは引き継ぎ（takeover）の意味論を持つディスク上の永続フォーマットなので、
 * 統合はリファクタリングではなくそのファイルの契約変更になる。3 つ目の呼び出し元が必要になったら
 * ここから import すること — 2 つが既に上限である。
 *
 * boot id が読めない場合は、素のティック数ではなく `null` を返す: 1 台のマシンで 2 種類の形のトークンを
 * 出すと、boot id を持つ読み手が、boot id 無しで記録された生きたセッションを「不一致」と判断して
 * 記録を掃除してしまう。`null` なら代わりに単純な生存確認に縮退する。
 *
 * Linux 以外のプラットフォームでは `ps` を呼び出さず、常に `null` を返す: 呼び出し元はトークン欠落に
 * 既に耐える必要があり（レジストリは単純な生存確認にフォールバックする）、記録ごとにサブプロセスを
 * 起動すると、列挙が解決したい問題よりはるかに高コストになる。
 */
export function readProcStartToken(pid: number): string | null {
  if (process.platform !== 'linux') return null;
  if (!Number.isInteger(pid) || pid <= 0) return null;

  const bootId = readLocalBootId();
  if (bootId === null) return null;

  let raw: string;
  try {
    raw = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
  } catch {
    return null;
  }

  // Field 2 (`comm`) is parenthesized and may itself contain spaces and
  // ')' — a process named "my ) proc" is legal. Splitting the whole line
  // on whitespace therefore misaligns every later field, so anchor on the
  // LAST ')' and count from there.
  // フィールド 2（`comm`）は括弧で囲まれ、それ自体が空白や ')' を含み得る — "my ) proc" という名前の
  // プロセスも合法である。そのため行全体を空白で分割すると後続のフィールドがすべてずれる。
  // 最後の ')' を基準にし、そこから数える。
  const commEnd = raw.lastIndexOf(')');
  if (commEnd === -1) return null;

  // After "<pid> (<comm>) " the next token is field 3 (state), so field N
  // lands at index N - 3. `starttime` is field 22.
  // "<pid> (<comm>) " の次のトークンがフィールド 3（state）なので、フィールド N は添字 N - 3 に来る。
  // `starttime` はフィールド 22（よって添字 19）。
  const fields = raw
    .slice(commEnd + 1)
    .trim()
    .split(/\s+/);
  const startTime = fields[19];
  return startTime !== undefined && /^\d+$/.test(startTime)
    ? `${bootId}:${startTime}`
    : null;
}

/**
 * The kernel's per-boot UUID, or `null` when it cannot be read. Successes
 * are cached — the value cannot change while this process lives, and
 * enumeration reads a token per record — but failures are not: both
 * first-read moments (startup registration, first concurrent sweep) are
 * fd-pressure moments, and pinning the cache to a transient EMFILE would
 * silently disable PID-reuse protection for the whole process lifetime.
 *
 * Exported for the session registry: two machines sharing one home can
 * collide on PID number and even on PID-namespace inode (the initial
 * namespace inode is a kernel constant), so a record's boot-id prefix
 * is the only identity that proves which machine wrote it.
 *
 * 日本語
 * カーネルの起動ごとの UUID。読めない場合は `null`。成功時の値はキャッシュする — このプロセスが
 * 生きている間に値は変わらず、列挙では記録ごとにトークンを読むからである — が、失敗はキャッシュしない:
 * 初回読み取りのタイミング（起動時の登録、最初の同時掃除）はいずれもファイル記述子が逼迫しやすい瞬間であり、
 * 一時的な EMFILE（ファイルを開きすぎ）をキャッシュに固定すると、プロセスの生存期間中ずっと
 * PID 再利用対策が黙って無効になってしまう。
 *
 * セッションレジストリのために export している: 1 つのホームディレクトリを共有する 2 台のマシンは、
 * PID 番号どころか PID 名前空間の inode（初期名前空間の inode はカーネル定数）まで衝突し得るので、
 * 記録の boot-id 接頭辞だけが、どのマシンが書いたかを証明できる唯一の識別子である。
 */
// 【補足】モジュールスコープの変数はモジュール（ファイル）が一度だけ評価されるため、Java の static フィールドに相当する。
let cachedBootId: string | undefined;

export function readLocalBootId(): string | null {
  if (cachedBootId !== undefined) return cachedBootId;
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
    // 次回の呼び出しで再試行される（失敗はキャッシュしない）。
  }
  return null;
}

/**
 * The identity of the PID namespace this process lives in (the inode of
 * `/proc/self/ns/pid`), or `null` where the platform does not expose it.
 *
 * PID numbers and start-time tokens are only meaningful within the
 * namespace that assigned them: two sessions in separate namespaces can
 * share one `~/.qwen` (host + devcontainer with a mounted home, sibling
 * CI containers, NFS homes), and each side's sweep would otherwise judge
 * the other's records by PIDs that resolve to nothing — or worse, to a
 * different process — on its own side. Records carry this identity so a
 * reader can tell its own namespace's records from a foreign one's.
 *
 * 日本語
 * このプロセスが属する PID 名前空間の識別子（`/proc/self/ns/pid` の inode）。プラットフォームが
 * 提供しない場合は `null`。
 *
 * PID 番号や開始時刻トークンは、それを割り当てた名前空間の中でのみ意味を持つ: 別々の名前空間にある
 * 2 つのセッションが 1 つの `~/.qwen` を共有することがあり（ホームをマウントしたホスト + devcontainer、
 * 兄弟関係の CI コンテナ、NFS ホームなど）、そうでなければ各側の掃除処理は、自分の側では何も指さない
 * — さらに悪いと別のプロセスを指す — PID で相手の記録を判定してしまう。記録にこの識別子を持たせることで、
 * 読み手は自分の名前空間の記録と他の名前空間の記録を区別できる。
 */
export function readPidNamespaceId(): number | null {
  if (process.platform !== 'linux') return null;
  try {
    return fs.statSync('/proc/self/ns/pid').ino;
  } catch {
    return null;
  }
}

/**
 * True when `pid` is alive AND is the same process that recorded
 * `procStart`.
 *
 * A `null` recorded token (written on a platform without one) or a `null`
 * current token (the process died between the two reads, or `/proc` is not
 * readable) degrades to a plain liveness check rather than declaring the
 * record stale — deleting a live session's record is the worse failure.
 *
 * 日本語
 * `pid` が生きており、かつ `procStart` を記録したのと同じプロセスである場合に true。
 *
 * 記録されたトークンが `null`（トークンの無いプラットフォームで書かれた）または現在のトークンが `null`
 * （2 回の読み取りの間にプロセスが死んだ、または `/proc` が読めない）の場合は、記録を古いと宣言せず
 * 単純な生存確認に縮退する — 生きているセッションの記録を削除する方がより悪い失敗だからである。
 */
export function isSameProcess(
  pid: number,
  procStart: string | null | undefined,
): boolean {
  if (!isPidAlive(pid)) return false;
  // 【補足】`== null` は null と undefined の両方に一致する（TypeScript/JavaScript の慣用句）。
  if (procStart == null) return true;
  const current = readProcStartToken(pid);
  if (current === null) return true;
  return current === procStart;
}
