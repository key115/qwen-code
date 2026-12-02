/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ハウスキーピング（古いログ・一時ファイルの掃除など）のタスクを、
// 「マシン全体で一定間隔に 1 回だけ」実行するためのユーティリティ runThrottledOnce() を提供する。
// - マーカーファイルの mtime で「前回実行からの経過時間」を判定する（間隔制御）。
// - O_EXCL（open の 'wx' フラグ）で作るロックファイルで、同時起動した複数の qwen プロセス間の排他を取る。
// 主な呼び出し元: packages/cli/src/services/housekeeping/scheduler.ts（OpenAI ログ掃除などの各パス）。
// Java でいえば、ファイルロック（FileChannel.tryLock）＋最終実行時刻ファイルによる簡易な分散スロットリングに近い。
import { mkdir, open, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { createDebugLogger } from '@qwen-code/qwen-code-core';

const debugLogger = createDebugLogger('HOUSEKEEPING');

const ONE_DAY_MS = 24 * 60 * 60 * 1000;
const STALE_LOCK_MS = 60 * 60 * 1000;
// 【補足】ONE_DAY_MS は既定の実行間隔（24 時間）、STALE_LOCK_MS はクラッシュ等で残ったロックを
// 「古い」とみなして奪い取るまでの時間（1 時間）。

export interface ThrottledOnceOptions {
  // mtime-bearing file: if its mtime is within minIntervalMs, skip.
  //
  // 日本語
  // mtime を持つファイル。この mtime が直近 minIntervalMs 以内ならスキップする。
  markerPath: string;
  // O_EXCL lock file (typically markerPath + '.lock').
  //
  // 日本語
  // O_EXCL で作るロックファイル。通常は markerPath + '.lock'。
  lockPath: string;
  // Skip if marker was touched in the last this many ms. Default 24h.
  //
  // 日本語
  // マーカーの更新から指定ミリ秒が経過していなければスキップする。既定は 24 時間。
  minIntervalMs?: number;
  // Take over a lockfile older than this. Default 1h.
  //
  // 日本語
  // 指定時間より古いロックファイルは引き継ぐ。既定は 1 時間。
  staleLockMs?: number;
  // Tag for debug logs.
  //
  // 日本語
  // デバッグログ用のタグ。
  name: string;
}

// 【補足】runThrottledOnce() の戻り値。TypeScript の判別可能なユニオン型（discriminated union）で、
// status の値によって他のプロパティの有無が決まる（Java の sealed interface + record に近い）。
// - completed: タスクを実行し正常完了した（マーカー更新済み）
// - fresh: 前回実行から minIntervalMs 経っていないのでスキップ。retryAfterMs 後なら再実行可能
// - locked: 他プロセスがロックを保持中なのでスキップ
// - incomplete: タスクを実行したが false を返した（未完了扱い。マーカーは更新しない）
export type ThrottledOnceResult =
  | { status: 'completed' }
  | { status: 'fresh'; retryAfterMs: number }
  | { status: 'locked' }
  | { status: 'incomplete' };

// Run task at most once per minIntervalMs per machine across concurrent
// processes. Cooperative: no waiting, no retries — losers return immediately.
// Returns why the task completed or skipped so persistent schedulers can
// retry at the right cadence without guessing from one boolean.
//
// 日本語
// 同じマシン上で複数のプロセスが実行しても、タスクは minIntervalMs ごとに最大 1 回だけ実行する。
// 協調的（cooperative）な方式で、待機や再試行は行わず、ロックを取れなかったプロセスはすぐに戻る。
// 実行またはスキップした理由を返す。これにより、継続的に動き続けるスケジューラーが
// 1 つの真偽値から推測することなく、適切な間隔で再試行できる。
export async function runThrottledOnce(
  opts: ThrottledOnceOptions,
  task: () => Promise<void | false>,
): Promise<ThrottledOnceResult> {
  // 【補足】処理の流れ:
  // 1. ロックファイルの親ディレクトリを作成（非再帰）
  // 2. マーカーが新しければ 'fresh' で即終了
  // 3. ロック取得を試み、失敗したら古いロックの奪取を 1 回だけ試す。それでもダメなら 'locked'
  // 4. ロック取得後にマーカーを再確認（TOCTOU 対策）
  // 5. タスク実行 → 成功ならマーカー書き込み → finally でロック削除
  // `??` は null/undefined のときだけ右辺を使う演算子（Java の Objects.requireNonNullElse に相当）。
  const minIntervalMs = opts.minIntervalMs ?? ONE_DAY_MS;
  const staleLockMs = opts.staleLockMs ?? STALE_LOCK_MS;

  // First-ever housekeeping pass may run before ~/.qwen/ exists. mode 0o700
  // matches the rest of the codebase's convention for ~/.qwen/ subdirs
  // (e.g., file-token-storage.ts, sharedTokenManager.ts) so a slow main-app
  // initialization doesn't get races us into creating a world-readable dir.
  //
  // Deliberately NOT recursive. On a bind mount whose source directory was
  // deleted underneath us, the mountpoint still stats as a directory while
  // creating entries inside it fails with ENOENT. Node's recursive mkdir reads
  // that ENOENT as "parent is missing", creates the parent (EEXIST), confirms
  // it is a directory, retries the leaf, gets ENOENT again — forever. The
  // returned promise never settles, so the `.catch` below never runs and this
  // `await` wedges the whole housekeeping chain for the life of the process.
  // CI hit exactly that: orphaned e2e sandbox containers whose workspace had
  // already been cleaned up each burned a core on ~2.5k failing mkdir/s.
  //
  // One level is all this needs: every caller puts lockPath directly in the
  // global qwen dir, whose own parent is $HOME.
  //
  // 日本語
  // 初回の掃除は ~/.qwen/ ができる前に始まる可能性がある。
  // モード 0o700 は、ほかの ~/.qwen/ のサブディレクトリの規約と同じ。
  // file-token-storage.ts や sharedTokenManager.ts とそろえ、アプリ本体の初期化が遅くても、
  // 競合によって誰でも読み取れるディレクトリを作らないようにする。
  //
  // 意図的に再帰作成しない。処理中にバインドマウント元のディレクトリが削除されると、
  // stat ではマウントポイントがディレクトリに見えても、
  // その中への新規作成は ENOENT になる。Node.js の再帰 mkdir は
  // この ENOENT を親の不在とみなし、親の作成（EEXIST）とディレクトリであることの確認を行い、
  // 子を再度作ろうとして ENOENT になり、この処理を繰り返す。
  // 返された Promise が確定しないため、下の `.catch` が実行されず、
  // この `await` で掃除の処理全体がプロセス終了まで止まる。
  // CI で実際に発生した。ワークスペースが片付けられた後に残った e2e の
  // サンドボックスコンテナは、1 秒に約 2500 回 mkdir に失敗し、各コンテナが CPU コアを 1 つ占有した。
  //
  // 必要なのは 1 階層だけ。どの呼び出し元も lockPath を
  // グローバルの Qwen ディレクトリ直下に置き、その親は $HOME にあたる。
  await mkdir(dirname(opts.lockPath), { mode: 0o700 }).catch(() => {});

  const firstFreshForMs = await markerFreshForMs(
    opts.markerPath,
    minIntervalMs,
    opts.name,
  );
  if (firstFreshForMs !== undefined) {
    return { status: 'fresh', retryAfterMs: firstFreshForMs };
  }

  let acquired = await tryAcquire(opts.lockPath);
  if (!acquired) {
    // Possibly stale from crashed process — check age and take over.
    // There is a tiny race between `unlink` and the second `tryAcquire`
    // where another process can grab the lock; this is intentional
    // best-effort semantics — losers just skip and retry next cycle.
    //
    // 日本語
    // クラッシュしたプロセスが残した古いロックかもしれない。経過時間を確認して引き継ぐ。
    // `unlink` と 2 回目の `tryAcquire` のわずかな間に、
    // 別のプロセスがロックを取得する可能性がある。これは意図した動作で、
    // 取得できなかった場合は処理を飛ばし、次回また試す。
    try {
      const s = await stat(opts.lockPath);
      if (Date.now() - s.mtimeMs > staleLockMs) {
        await unlink(opts.lockPath).catch(() => {});
        acquired = await tryAcquire(opts.lockPath);
      }
    } catch {
      // Lock vanished between checks — try once more.
      //
      // 日本語
      // 確認と確認の間にロックが消えたので、もう一度だけ試す。
      acquired = await tryAcquire(opts.lockPath);
    }
    if (!acquired) {
      debugLogger.debug(`${opts.name}: skipping, lock held`);
      return { status: 'locked' };
    }
  }

  try {
    // Re-check marker AFTER acquiring the lock. Closes the TOCTOU window
    // where another process completed the work between our initial mtime
    // check and our lock acquisition. One extra `stat` per run; cheap.
    //
    // 日本語
    // ロック取得後にマーカーを再確認する。最初の mtime の確認から
    // ロックの取得までの間に別のプロセスが作業を完了する可能性があり、
    // この再確認で TOCTOU の競合を防ぐ。追加の `stat` は実行 1 回につき 1 回だけ。
    const secondFreshForMs = await markerFreshForMs(
      opts.markerPath,
      minIntervalMs,
      opts.name,
    );
    if (secondFreshForMs !== undefined) {
      return { status: 'fresh', retryAfterMs: secondFreshForMs };
    }

    let taskCompleted = false;
    try {
      taskCompleted = (await task()) !== false;
    } finally {
      // Persist the marker only after successful task completion. Marker
      // write failure is treated as benign: cleanup already ran, and the
      // worst outcome of a missing marker is that the next process re-runs
      // the (idempotent) task. Logging at debug level keeps it from
      // masquerading as a task failure in scheduler.ts's runPass log.
      //
      // 日本語
      // タスクが正常に完了してからマーカーを永続化する。マーカーを書けなくても、
      // 掃除自体は完了しているので処理は成功として扱う。
      // マーカーがない場合も、次のプロセスが
      // 冪等なタスクをもう一度実行するだけ。デバッグレベルで記録し、
      // scheduler.ts の runPass ログでタスク自体が失敗したように見えないようにする。
      if (taskCompleted) {
        try {
          await writeFile(opts.markerPath, new Date().toISOString());
        } catch (err) {
          debugLogger.debug(
            `${opts.name}: marker write failed (cleanup succeeded)`,
            err,
          );
        }
      }
    }
    return { status: taskCompleted ? 'completed' : 'incomplete' };
  } finally {
    await unlink(opts.lockPath).catch(() => {
      debugLogger.debug(`${opts.name}: lock unlink failed (harmless)`);
    });
  }
}

// 【補足】マーカーファイルの mtime（最終更新時刻）が minIntervalMs 以内なら「残り待ち時間（ms）」を返し、
// 古い・存在しない場合は undefined を返す。undefined が「実行してよい」の意味になる。
async function markerFreshForMs(
  markerPath: string,
  minIntervalMs: number,
  name: string,
): Promise<number | undefined> {
  try {
    const s = await stat(markerPath);
    const age = Date.now() - s.mtimeMs;
    if (age < minIntervalMs) {
      debugLogger.debug(`${name}: skipping, ran ${age}ms ago`);
      return minIntervalMs - age;
    }
  } catch {
    // marker missing — treat as not fresh.
    //
    // 日本語
    // マーカーがなければ、直近には更新されていないとみなす。
  }
  return undefined;
}

// 【補足】open(path, 'wx') は「ファイルが既に存在すれば EEXIST で失敗する」排他的作成（O_CREAT|O_EXCL）。
// ファイル作成の原子性を利用したロック取得で、成功すれば true、既に存在すれば false を返す。
// EEXIST 以外のエラー（権限不足など）は呼び出し元へそのまま投げる。
async function tryAcquire(lockPath: string): Promise<boolean> {
  try {
    const fh = await open(lockPath, 'wx');
    await fh.close();
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === 'EEXIST') {
      return false;
    }
    throw e;
  }
}
