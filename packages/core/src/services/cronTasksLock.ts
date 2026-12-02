/**
 * Per-project lock for the durable cron scheduler. Ensures only one
 * session fires file-backed tasks when multiple sessions share a project.
 *
 * Lock file: `~/.qwen/tmp/<project-hash>/scheduled_tasks.lock` (per-machine
 * runtime state — kept out of the working tree, next to the tasks file).
 * Content: `{ "pid": <number>, "sessionId": "<string>", "lockId": "<string>" }`
 *
 * `lockId` distinguishes lock holders that share a pid and sessionId —
 * e.g. a session reload creates a fresh scheduler for the same session
 * while the old scheduler's release is still in flight. Without it the
 * new holder would adopt the old lock file moments before its unlink
 * lands, and believe it owns a lock that no longer exists.
 *
 * Acquisition: exclusive create (`wx`). An existing lock is honored while
 * its PID is alive; a dead or malformed lock is atomically renamed aside
 * before re-creating. The renamed file is then verified to really be the
 * stale lock that was inspected — a racing contender may already have
 * cleared it and created a fresh lock at the same path, which must be
 * restored, not discarded.
 * Release: delete the file (best-effort on exit).
 *
 * 日本語
 * 永続 cron スケジューラーのためのプロジェクト単位のロック。複数セッションが
 * 同じプロジェクトを共有しているとき、ファイルに保存されたタスクを発火させるのが
 * 1 セッションだけになるよう保証する。
 *
 * ロックファイル: `~/.qwen/tmp/<project-hash>/scheduled_tasks.lock`（マシンごとの
 * 実行時状態なので、作業ツリーの外、タスクファイルの隣に置く）。
 * 内容: `{ "pid": <number>, "sessionId": "<string>", "lockId": "<string>" }`
 *
 * `lockId` は pid と sessionId が同じロック保持者同士を区別する。例えば
 * セッションのリロードでは、古いスケジューラーの解放処理がまだ進行中のうちに、
 * 同じセッション用の新しいスケジューラーが作られる。lockId が無いと、新しい保持者は
 * 古いロックファイルが削除される直前にそれを自分のものとして採用してしまい、
 * もう存在しないロックを所有していると思い込んでしまう。
 *
 * 取得: 排他的作成（`wx` フラグ）。既存ロックは、その PID が生存している間は尊重する。
 * 死んだ／壊れたロックは、作り直す前にアトミックに rename して脇へ退避する。
 * 退避したファイルが本当に調べた古いロックであるかを、その後で検証する
 * ―― 競合する別の取得者が先にそれを片付けて同じパスに新しいロックを作っている
 * 可能性があり、その場合は破棄せず元に戻さなければならない。
 * 解放: ファイルを削除する（終了時のベストエフォート）。
 */

// 【補足】このファイルの役割（追加説明）: packages/core/src/services/cronScheduler.ts が
// tryAcquireLock()/releaseLock() を使い、ロックを取れたセッションだけがファイル保存された
// （durable な）定期タスクを発火させる。ロックを取れなかったセッションは定期的に再取得を試みる
// （cronScheduler.ts 側のプローブ）。OS のファイルロック（flock）ではなく、
// 「排他作成（O_EXCL 相当）+ PID 生存確認」という移植性の高い方式で実装している。

import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import { getProjectHash } from '../utils/paths.js';
import { Storage } from '../config/storage.js';

const LOCK_FILENAME = 'scheduled_tasks.lock';

// Distinguishes the rename-aside targets of concurrent takeover attempts
// within this process; cross-process uniqueness comes from the PID.
//
// 日本語
// このプロセス内で同時に行われる乗っ取り（takeover）試行の退避先ファイル名を区別するための連番。
// プロセス間での一意性は PID によって確保される。
let staleSeq = 0;

interface LockContent {
  pid: number;
  sessionId: string;
  lockId?: string;
}

export function getLockFilePath(projectRoot: string): string {
  // Co-located with the tasks file under the user runtime dir, keyed by a
  // hash of the project root — the lock is per-machine state and must not
  // live in (or be committed from) the working tree.
  //
  // 日本語
  // ユーザーの実行時ディレクトリ配下でタスクファイルと同じ場所に置き、プロジェクトルートの
  // ハッシュをキーにする ―― ロックはマシンごとの状態なので、作業ツリー内に置いたり
  // （そこからコミットされたり）してはならない。
  return path.join(
    Storage.getGlobalTempDir(),
    getProjectHash(projectRoot),
    LOCK_FILENAME,
  );
}

// 【補足】シグナル 0 を送る（実際には何も送らず、存在確認と権限チェックだけ行う）Unix の定番手法で
// PID の生存を判定する。PID は再利用されうるため、無関係なプロセスを「生存」と誤判定する可能性は残る。
function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM = process exists but we can't signal it (still alive)
    // ESRCH = no such process (dead)
    // EPERM = プロセスは存在するがシグナルを送る権限がない（生存している）
    // ESRCH = そのようなプロセスは存在しない（死んでいる）
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Try to acquire the scheduler lock. Returns true if this session now
 * owns it. Safe to call repeatedly — re-acquiring an already-held lock
 * is a no-op that returns true.
 *
 * 日本語
 * スケジューラーのロック取得を試みる。このセッションがロックを所有した状態になれば true を返す。
 * 繰り返し呼んでも安全 ―― 既に保持しているロックの再取得は何もせず true を返す。
 *
 * 【補足】処理手順（最大 2 回試行）:
 *   1. `wx`（存在すれば失敗する排他作成）でロックファイルを書く。成功すれば取得完了。
 *   2. 既存ロックを読み、自分のもの（pid・sessionId・lockId が一致）なら true。
 *   3. 保持者の PID が生きていれば false（譲らない）。
 *   4. 死んでいる／壊れているなら rename で退避し、退避したファイルを再検証する。
 *      実は生きている保持者の新しいロックだったら link() で元に戻して false。
 *   5. 古いロックだったと確認できたら削除し、次の試行で 1. からやり直す。
 * 呼び出し元: cronScheduler.ts（起動時と、ロック非保持時の定期プローブ）。
 */
export async function tryAcquireLock(
  projectRoot: string,
  sessionId: string,
  lockId?: string,
): Promise<boolean> {
  const lockPath = getLockFilePath(projectRoot);
  const content: LockContent = { pid: process.pid, sessionId, lockId };
  await fs.mkdir(path.dirname(lockPath), { recursive: true });

  // Two attempts: one against the current state, one after clearing a
  // stale lock. If the lock is still contended after that, give up —
  // the caller's probe will retry.
  //
  // 日本語
  // 試行は 2 回: 1 回目は現在の状態に対して、2 回目は古いロックを片付けた後に。
  // それでも競合しているなら諦める ―― 呼び出し元のプローブが再試行する。
  for (let attempt = 0; attempt < 2; attempt++) {
    // Exclusive create — only one racing session can succeed.
    // 排他的作成 ―― 競合するセッションのうち成功するのは 1 つだけ。
    try {
      await fs.writeFile(lockPath, JSON.stringify(content), {
        encoding: 'utf-8',
        flag: 'wx',
      });
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }

    // Lock exists — inspect it.
    // ロックが存在する ―― 中身を調べる。
    let existing: LockContent | null = null;
    try {
      existing = JSON.parse(await fs.readFile(lockPath, 'utf-8'));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        continue; // vanished between create and read — retry the create （作成と読み込みの間に消えた ―― 作成をやり直す）
      }
      if (!(err instanceof SyntaxError)) {
        throw err;
      }
      // Malformed lock file — treat as stale, fall through to clear it
      // 壊れたロックファイル ―― 古いものとして扱い、そのまま下の片付け処理へ進む
    }

    if (existing) {
      // We already own it
      // 既に自分が所有している
      if (
        existing.pid === process.pid &&
        existing.sessionId === sessionId &&
        existing.lockId === lockId
      ) {
        return true;
      }
      // Owner is still alive — we can't take over
      // 所有者がまだ生存している ―― 乗っ取れない
      if (isProcessAlive(existing.pid)) {
        return false;
      }
    }

    // Stale (dead owner) or malformed. Move it aside before re-creating —
    // rename is atomic, so each contender grabs a distinct file. But the
    // lock at this path may no longer be the one we inspected: another
    // contender can have cleared it and created a fresh lock in the
    // meantime. Verify what was actually moved before discarding it.
    //
    // 日本語
    // 古い（所有者が死んでいる）か壊れている。作り直す前に脇へ退避する ――
    // rename はアトミックなので、競合者はそれぞれ別のファイルを掴むことになる。ただし、
    // このパスにあるロックはもう自分が調べたものではないかもしれない: その間に別の競合者が
    // 片付けて新しいロックを作っている可能性がある。破棄する前に、実際に移動したものを検証する。
    const stalePath = `${lockPath}.stale.${process.pid}.${staleSeq++}`;
    try {
      await fs.rename(lockPath, stalePath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        return false;
      }
      continue; // another contender cleared it — retry the create （別の競合者が片付けた ―― 作成をやり直す）
    }

    // The moved file is private to this attempt, so this read is race-free.
    // 移動したファイルはこの試行専用なので、この読み込みには競合がない。
    let movedIsLive = false;
    try {
      const moved: LockContent = JSON.parse(
        await fs.readFile(stalePath, 'utf-8'),
      );
      movedIsLive = isProcessAlive(moved.pid);
    } catch (err) {
      // Malformed is safe to discard — live sessions write valid JSON.
      // Anything else is unverifiable; assume live to be safe.
      // 壊れたものは破棄して安全 ―― 生存セッションは正しい JSON を書くため。
      // それ以外（読み込みエラー等）は検証できないので、安全側に倒して生存とみなす。
      movedIsLive = !(err instanceof SyntaxError);
    }

    if (movedIsLive) {
      // We yanked a live owner's fresh lock. Put it back with link(),
      // which fails on EEXIST instead of clobbering an even newer lock.
      // 生きている所有者の新しいロックを引き抜いてしまった。link() で元に戻す。
      // link() はさらに新しいロックを上書きせず、EEXIST で失敗してくれる（rename だと上書きしてしまう）。
      await fs.link(stalePath, lockPath).catch(() => {});
      await fs.unlink(stalePath).catch(() => {});
      return false;
    }

    await fs.unlink(stalePath).catch(() => {});
  }

  return false;
}

/**
 * Release the lock. Only deletes if we own it. Best-effort — errors
 * are swallowed since this is typically called on shutdown.
 *
 * 日本語
 * ロックを解放する。自分が所有している場合にだけ削除する。ベストエフォート ――
 * 通常はシャットダウン時に呼ばれるため、エラーは握りつぶす。
 */
export async function releaseLock(
  projectRoot: string,
  sessionId: string,
  lockId?: string,
): Promise<void> {
  const lockPath = getLockFilePath(projectRoot);
  try {
    const raw = await fs.readFile(lockPath, 'utf-8');
    const existing: LockContent = JSON.parse(raw);
    if (
      existing.pid === process.pid &&
      existing.sessionId === sessionId &&
      existing.lockId === lockId
    ) {
      await fs.unlink(lockPath);
    }
  } catch {
    // Best-effort cleanup
    // ベストエフォートの後始末
  }
}
