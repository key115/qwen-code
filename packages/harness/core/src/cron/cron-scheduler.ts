/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Non-React scheduler core for .qwen/scheduled_tasks.json.
 *
 * Lifecycle: load tasks + watch the file + start a 1s check timer →
 * on fire, call onFire(prompt) (or onFireTask(task) when provided).
 * stop() tears everything down.
 *
 * 日本語
 * .qwen/scheduled_tasks.json 用の、React に依存しないスケジューラ本体。
 *
 * ライフサイクル: タスクを読み込む ＋ ファイルを監視する ＋ 1 秒ごとのチェックタイマーを開始する →
 * 発火したら onFire(prompt) を呼ぶ（onFireTask(task) が渡されていればそちら）。
 * stop() ですべてを片付ける。
 *
 * 【補足】このファイルの役割: 「いつ、どのタスクを発火させるか」を決めるだけのエンジン。
 * プロンプトを実際にエージェントへ投入する処理は呼び出し側（cronManager.ts の CronManager が
 * createCronScheduler() に渡すコールバック）が担う。主な仕組み:
 *   1. 永続タスク（ファイル）は chokidar（ファイル監視ライブラリ）で変更を検知して再読み込み。
 *   2. セッション専用タスク（メモリ上）は tick ごとに SessionCronTaskStore から読み直す。
 *   3. setInterval で 1 秒ごとに check() を呼び、次回発火時刻を過ぎたタスクを発火する。
 *   4. 発火後、繰り返しタスクは次回時刻を再計算、1 回限りのタスクは削除する。
 * 起動していなかった間に時刻を過ぎた 1 回限りのタスク（missed task）は、初回読み込み時に
 * ユーザーへ確認する通知として扱う。
 */

import type { FSWatcher } from 'chokidar';

import { CONFIG_DIR } from '../utils/paths.js';
import { cronToHuman } from './cron-parser.js';
import {
  type CronBudgetVerdict,
  type CronJitterConfig,
  type CronTask,
  type SessionCronTaskStore,
  checkCronBudget,
  DEFAULT_CRON_JITTER_CONFIG,
  findMissedTasks,
  getCronFilePath,
  hasCronTasksSync,
  jitteredNextCronRunMs,
  markCronTasksFired,
  oneShotJitteredNextCronRunMs,
  readCronTasks,
  removeCronTasks,
} from './cron-tasks.js';
import type { CronFireSink } from './cron-fire-registry.js';

/** Check for cron fires every 1 second (1000 ms). （1 秒ごとに発火チェックを行う） */
const CHECK_INTERVAL_MS = 1000;
/** File must be stable (not changing) for 300ms before reading. Prevents partial writes. （読み込む前にファイルが 300ms 変化していないことを待つ。書き込み途中の内容を読むのを防ぐ） */
const FILE_STABILITY_MS = 300;

/**
 * True when a recurring task has expired and should be deleted on its next fire.
 * Priority: permanent (never) > expiresAt (per-task) > maxAgeMs (global default).
 *
 * 日本語
 * 繰り返しタスクが期限切れで、次回発火時に削除すべきなら true。
 * 優先順位: permanent（無期限）> expiresAt（タスク個別）> maxAgeMs（全体のデフォルト）。
 * 【補足】1 回限りのタスクは常に false（発火すれば削除されるので「期限」の概念が不要）。
 */
export function isRecurringTaskAged(
  t: CronTask,
  nowMs: number,
  maxAgeMs: number,
): boolean {
  if (!t.recurring) return false;
  if (t.permanent) return false;
  // Per-task expiry takes precedence over global default
  // タスク個別の有効期限は、全体のデフォルトより優先される
  if (t.expiresAt !== undefined) return nowMs >= t.expiresAt;
  // Global default (0 = unlimited)
  // 全体のデフォルト（0 = 無制限）
  if (maxAgeMs === 0) return false;
  return nowMs - t.createdAt >= maxAgeMs;
}

// 【補足】createCronScheduler() に渡すオプション。onFire と isLoading は必須、それ以外は `?`
// 付きの任意項目。関数型のプロパティは Java でいうコールバック用インターフェースの代わり。
export type CronSchedulerOptions = {
  /** Called when a task fires (regular or missed-on-startup). （タスクが発火したときに呼ばれる。通常の発火と、起動時の実行し損ねの両方） */
  onFire: (prompt: string) => void;
  /** While true, firing is deferred to the next tick. （true の間は発火を次の tick に延期する） */
  isLoading: () => boolean;
  /**
   * When provided, receives the full CronTask on normal fires (and onFire is
   * NOT called for that fire). Lets callers see the task id/cron/etc instead
   * of just the prompt string.
   *
   * 日本語
   * 指定された場合、通常の発火時に CronTask 全体を受け取る（その発火では onFire は呼ばれない）。
   * 呼び出し側はプロンプト文字列だけでなく、タスク ID や cron 式なども見られる。
   */
  onFireTask?: (task: CronTask) => void;
  /**
   * When provided, receives the missed one-shot tasks on initial load (and
   * onFire is NOT called with the pre-formatted notification). Caller decides
   * how to surface them.
   *
   * 日本語
   * 指定された場合、初回読み込み時に実行し損ねた 1 回限りのタスクを受け取る（整形済み通知を
   * 渡す onFire は呼ばれない）。どう見せるかは呼び出し側が決める。
   */
  onMissed?: (tasks: CronTask[]) => void;
  /**
   * Directory containing .qwen/scheduled_tasks.json. Defaults to cwd.
   * （日本語）.qwen/scheduled_tasks.json を含むディレクトリ。デフォルトはカレントディレクトリ（cwd）。
   */
  dir?: string;
  /**
   * The owning session's in-memory store of non-durable tasks. Omit it and the
   * scheduler runs file-backed tasks only, which is what a caller that points
   * `dir` at somebody else's workspace wants.
   *
   * Passed in rather than read from a module global: a process can host several
   * sessions, and a shared store would let one session's scheduler fire and
   * delete another session's tasks.
   *
   * 日本語
   * 所有者セッションの、永続化しない（non-durable）タスクのメモリ上ストア。省略すると
   * スケジューラはファイルに保存されたタスクだけを扱う。`dir` を他人のワークスペースに向ける
   * 呼び出し側はまさにそれを望む。
   *
   * モジュールのグローバル変数から読むのではなく引数で渡している: 1 プロセスが複数セッションを
   * 持つことがあり、共有ストアにすると、あるセッションのスケジューラが別セッションのタスクを
   * 発火・削除できてしまうため。
   */
  sessionTasks?: SessionCronTaskStore;
  /**
   * Returns the cron jitter config to use for this tick. Called once per
   * check() cycle. When omitted, DEFAULT_CRON_JITTER_CONFIG is used.
   *
   * 日本語
   * この tick で使う cron ジッター設定を返す。check() 1 周につき 1 回呼ばれる。
   * 省略時は DEFAULT_CRON_JITTER_CONFIG を使う。
   * 【補足】ジッター（jitter）は、多数のタスクが同じ時刻（例: 毎時 0 分）に一斉発火しないよう、
   * 発火時刻をタスク ID ごとに少しずらす仕組み。詳細は cron-tasks.ts。
   */
  getJitterConfig?: () => CronJitterConfig;
  /**
   * Killswitch: polled once per check() tick. When true, check() bails
   * before firing anything — existing crons stop dead mid-session.
   *
   * 日本語
   * キルスイッチ（緊急停止）: check() の tick ごとに 1 回確認される。true なら check() は
   * 何も発火させずに抜ける — 既存の cron はセッション途中でも即座に止まる。
   */
  isKilled?: () => boolean;
  /**
   * Per-task gate applied before any side effect. Tasks returning false are
   * invisible to this scheduler: never fired, never stamped, never deleted.
   *
   * `isSession` is true for in-memory session-only tasks and false for
   * file-backed ones — the two need different ownership rules, and the
   * runtime `durable` flag is not available here (writeCronTasks strips it
   * and readCronTasks never restores it).
   *
   * 日本語
   * 副作用を起こす前に適用される、タスク単位のフィルター。false を返したタスクはこの
   * スケジューラからは見えない: 発火も、発火時刻の記録も、削除もされない。
   *
   * `isSession` はメモリ上のセッション専用タスクなら true、ファイル保存のタスクなら false —
   * 両者は所有権のルールが異なり、しかもここでは実行時の `durable` フラグが使えない
   * （writeCronTasks がそれを取り除き、readCronTasks は復元しない）。
   * 【補足】CronManager はこれを使って「自分のセッションが作ったファイルタスクだけ」を扱う。
   */
  filter?: (t: CronTask, isSession: boolean) => boolean;
  /**
   * Called when a task is retired for spending its turn or credit allowance,
   * instead of firing. The scheduler has already removed the task by then; the
   * callback exists to tell somebody, which is not the scheduler's job.
   *
   * 日本語
   * タスクがターン数またはクレジットの予算を使い切って、発火ではなく退役（retire）させられた
   * ときに呼ばれる。その時点でスケジューラはすでにタスクを削除している。このコールバックは
   * 誰かに知らせるためのもので、それはスケジューラの仕事ではない。
   */
  onBudgetExhausted?: (t: CronTask, verdict: CronBudgetVerdict) => void;
  /**
   * The owning session's parked-fire registry. Injected rather than reached
   * through a module global: the registry belongs to one session, and a shared
   * one would hand its fires to whichever session's agent loop happened to
   * dequeue the prompt.
   *
   * Omitted only by callers that drive a scheduler without a manager, which get
   * no parking — so their fires are never charged back to a task. Production
   * always supplies it.
   *
   * 日本語
   * 所有者セッションの「保留中の発火」レジストリ。モジュールのグローバル変数経由ではなく注入
   * する: レジストリは 1 セッションに属し、共有にすると、たまたまそのプロンプトをキューから
   * 取り出したセッションのエージェントループに発火を渡してしまうため。
   *
   * 省略するのは、マネージャー無しでスケジューラを動かす呼び出し側だけで、その場合は保留が
   * 行われない — つまりその発火がタスクに計上されることはない。本番では常に渡される。
   */
  fireContext?: CronFireSink;
};

// 【補足】createCronScheduler() が返すオブジェクトの型（Java でいえばインターフェース）。
export type CronScheduler = {
  start: () => void;
  stop: () => void;
  /**
   * Epoch ms of the soonest scheduled fire across all loaded tasks, or null
   * if nothing is scheduled (no tasks, or all tasks already in-flight).
   *
   * 日本語
   * 読み込まれた全タスクのうち最も早い発火予定時刻（epoch ミリ秒）。何も予定が無ければ
   * （タスクが無い、またはすべて処理中）null。
   */
  getNextFireTime: () => number | null;
};

/**
 * Create a cron scheduler for managing .qwen/scheduled_tasks.json.
 *
 * @param options - Configuration including callbacks, directory path, and jitter settings
 * @returns A scheduler object with start/stop/getNextFireTime methods
 *
 * 日本語
 * .qwen/scheduled_tasks.json を管理する cron スケジューラを作成する。
 * 【補足】@param options はコールバック・ディレクトリ・ジッター設定などの構成、
 * @returns は start/stop/getNextFireTime を持つスケジューラオブジェクト。
 * クラスではなくクロージャ（関数内のローカル変数を内部関数が捕まえる仕組み）で状態を
 * 保持するファクトリ関数。tasks や nextFireAt などは返したオブジェクトからしか触れない
 * private フィールドのように振る舞う。主な呼び出し元は cronManager.ts。
 */
export function createCronScheduler(
  options: CronSchedulerOptions,
): CronScheduler {
  const {
    onFire,
    isLoading,
    onFireTask,
    onMissed,
    dir,
    sessionTasks,
    getJitterConfig,
    isKilled,
    filter,
    onBudgetExhausted,
    fireContext,
  } = options;

  // A scheduler is created per CronManager, so a context handed in is already
  // per-session. Without one there is no agent loop to claim the fire and no
  // manager to charge it to, so nothing is parked.
  // 日本語
  // スケジューラは CronManager ごとに作られるので、渡されるコンテキストはすでにセッション単位。
  // コンテキストが無ければ、発火を受け取るエージェントループも計上先のマネージャーも無いので、
  // 何も保留しない。

  // File-backed tasks only. Session tasks are read fresh per tick.
  // ファイル保存のタスクのみ。セッションタスクは tick ごとに新しく読み直す。
  let tasks: CronTask[] = [];
  // Per-task next-fire times (epoch ms).
  // タスクごとの次回発火時刻（epoch ミリ秒）。
  const nextFireAt = new Map<string, number>();
  // Ids we've already enqueued a "missed task" prompt for.
  // 「実行し損ねたタスク」のプロンプトをすでにキューに入れたタスクの ID。
  const missedAsked = new Set<string>();
  // Tasks currently enqueued but not yet removed from the file.
  // キューに入れたが、まだファイルから削除されていないタスク（処理中）。
  // 【補足】非同期のファイル削除が終わる前の tick で二重発火しないためのガード。
  const inFlight = new Set<string>();

  let checkTimer: ReturnType<typeof setInterval> | null = null;
  let watcher: FSWatcher | null = null;
  let stopped = false;

  // 【補足】ファイルからタスクを読み込む。initial=true は起動直後の初回読み込みで、このときだけ
  // missed task（停止中に予定時刻を過ぎた 1 回限りのタスク）を検出してユーザーに知らせる。
  // await の後で stopped を確認するのは、読み込み中に stop() された場合に状態を書き換えないため。
  async function load(initial: boolean) {
    const next = await readCronTasks(dir);
    if (stopped) return;
    tasks = next;

    // Only surface missed tasks on initial load.
    // 実行し損ねたタスクを知らせるのは初回読み込み時だけ。
    if (!initial) return;

    const now = Date.now();
    const missed = findMissedTasks(next, now).filter(
      t => !t.recurring && !missedAsked.has(t.id) && (!filter || filter(t, false)),
    );
    if (missed.length > 0) {
      for (const t of missed) {
        missedAsked.add(t.id);
        // Prevent check() from re-firing while removeCronTasks resolves.
        // removeCronTasks が完了するまでの間に check() が再発火しないようにする。
        // 【補足】次回時刻を Infinity にすると `now < next` が常に真になり発火しない。
        nextFireAt.set(t.id, Infinity);
      }
      if (onMissed) {
        onMissed(missed);
      } else {
        onFire(buildMissedTaskNotification(missed));
      }
      void removeCronTasks(
        missed.map(t => t.id),
        dir,
      ).catch(() => {
        // Surfacing failures here would conflict with the missed-task UX —
        // the user already saw the prompts.
        // 日本語: ここで失敗を表に出すと、missed task の UX と食い違ってしまう —
        // ユーザーはすでにプロンプトを見ているため。
      });
    }
  }

  // 【補足】1 秒ごとに呼ばれるメインループ。手順:
  //   1. キルスイッチやロード中なら何もしない。
  //   2. ファイルタスク → セッションタスクの順に process() で発火判定する。
  //   3. ファイルの繰り返しタスクの lastFiredAt をまとめて 1 回で書き込む。
  //   4. 今回見かけなかったタスクの予定を nextFireAt から削除する。
  function check() {
    if (isKilled?.()) return;
    if (isLoading()) return;
    const now = Date.now();
    const seen = new Set<string>();
    // File-backed recurring tasks that fired this tick. Batched so N fires
    // in one tick = one persistence write.
    // この tick で発火した、ファイル保存の繰り返しタスク。N 件発火しても永続化の書き込みが
    // 1 回で済むようにまとめる。
    const firedFileRecurring: string[] = [];
    const jitterCfg = getJitterConfig?.() ?? DEFAULT_CRON_JITTER_CONFIG;

    // 【補足】1 タスク分の発火判定と後処理。関数内関数で、外側の now / seen / jitterCfg などを参照する。
    // 名前の process は Node.js のグローバル `process` を、この関数内でだけ覆い隠している点に注意。
    function process(t: CronTask, isSession: boolean) {
      if (filter && !filter(t, isSession)) return;
      seen.add(t.id);
      if (inFlight.has(t.id)) return;

      let next = nextFireAt.get(t.id);
      if (next === undefined) {
        // First sight — anchor from lastFiredAt (recurring) or createdAt.
        // 初めて見たタスク — 起点を lastFiredAt（繰り返し）または createdAt にする。
        // 【補足】`?? Infinity` は、次回時刻が計算できない（null）場合に「発火しない」扱いにする。
        next = t.recurring
          ? (jitteredNextCronRunMs(
              t.cron,
              t.lastFiredAt ?? t.createdAt,
              t.id,
              jitterCfg,
            ) ?? Infinity)
          : (oneShotJitteredNextCronRunMs(
              t.cron,
              t.createdAt,
              t.id,
              jitterCfg,
            ) ?? Infinity);
        nextFireAt.set(t.id, next);
      }

      if (now < next) return;

      // Budget gate, checked before the fire rather than after. Firing first and
      // retiring afterwards would give a task with maxTurns=3 a fourth run, and
      // the fourth is the one that costs money the user asked us not to spend.
      // 予算チェック。発火の後ではなく前に行う。先に発火して後から退役させると、maxTurns=3 の
      // タスクに 4 回目の実行を許してしまい、その 4 回目こそユーザーが使わないでと頼んだお金を
      // 使ってしまう。
      const verdict = checkCronBudget(t);
      if (verdict) {
        onBudgetExhausted?.(t, verdict);
        if (isSession) {
          sessionTasks?.remove([t.id]);
          nextFireAt.delete(t.id);
        } else {
          inFlight.add(t.id);
          void removeCronTasks([t.id], dir)
            .catch(() => {
              // Suppress — chokidar reload will re-anchor on the next tick.
              // 握りつぶす — 次の tick で chokidar の再読み込みが起点を付け直すので問題ない。
            })
            .finally(() => inFlight.delete(t.id));
          nextFireAt.delete(t.id);
        }
        return;
      }

      // Parked before the fire callback so the pending entry exists by the time
      // a synchronous consumer starts the turn: that turn is what the claimed
      // task gets charged for.
      // 発火コールバックより前に保留する。同期的な利用側がターンを開始する時点で保留エントリが
      // 存在しているようにするため: そのターンが、claim されたタスクに計上される実行になる。
      fireContext?.registerFire({ taskId: t.id, isWakeup: false });

      if (onFireTask) {
        onFireTask(t);
      } else {
        onFire(t.prompt);
      }

      // Aged-out recurring tasks fall through to the one-shot delete paths.
      // 期限切れになった繰り返しタスクは、下の 1 回限りタスク用の削除経路に流れる。
      const aged = isRecurringTaskAged(t, now, jitterCfg.recurringMaxAgeMs);

      if (t.recurring && !aged) {
        // Recurring: reschedule from now (not from next) to avoid rapid
        // catch-up if the session was blocked.
        // 繰り返し: 次回は next からではなく now から再計算する。セッションがブロックされていた
        // 場合に、溜まった分を立て続けに発火（catch-up）しないようにするため。
        const newNext =
          jitteredNextCronRunMs(t.cron, now, t.id, jitterCfg) ?? Infinity;
        nextFireAt.set(t.id, newNext);
        if (isSession) {
          // Stamp in place. A session task is the same object /crontab renders,
          // so there is nothing to write and nothing to batch; without this the
          // panel would show what a session task cost but not how often it ran.
          // その場で記録する。セッションタスクは /crontab が表示するのと同じオブジェクトなので、
          // 書き込むものもまとめるものも無い。これが無いと、パネルにはセッションタスクのコストは
          // 表示されても、何回実行されたかが表示されない。
          t.lastFiredAt = now;
          t.fireCount = (t.fireCount ?? 0) + 1;
        } else {
          firedFileRecurring.push(t.id);
        }
      } else if (isSession) {
        // One-shot (or aged-out recurring) session task: synchronous removal.
        // 1 回限り（または期限切れの繰り返し）のセッションタスク: 同期的に削除する。
        sessionTasks?.remove([t.id]);
        nextFireAt.delete(t.id);
      } else {
        // One-shot file task: delete from disk. inFlight guards against
        // double-fire during the async removeCronTasks + chokidar reload.
        // 1 回限りのファイルタスク: ディスクから削除する。inFlight は、非同期の removeCronTasks と
        // chokidar による再読み込みの間に二重発火するのを防ぐ。
        inFlight.add(t.id);
        void removeCronTasks([t.id], dir)
          .catch(() => {
            // Suppress — chokidar reload will re-anchor on next tick.
            // 握りつぶす — 次の tick で chokidar の再読み込みが起点を付け直すので問題ない。
          })
          .finally(() => inFlight.delete(t.id));
        nextFireAt.delete(t.id);
      }
    }

    // File-backed tasks. Per-task ownership is enforced by the filter
    // (createdBySessionId match): every session drives its own durable tasks
    // directly, and there is no cross-process scheduler lock to arbitrate.
    // ファイル保存のタスク。タスクごとの所有権は filter（createdBySessionId の一致）で強制される:
    // 各セッションが自分の永続タスクを直接動かし、プロセス間で調停するスケジューラのロックは無い。
    for (const t of tasks) process(t, false);
    // Batched lastFiredAt write.
    // lastFiredAt をまとめて書き込む。
    if (firedFileRecurring.length > 0) {
      for (const id of firedFileRecurring) inFlight.add(id);
      void markCronTasksFired(firedFileRecurring, now, dir)
        .catch(() => {
          // Suppress — next reload will re-seed nextFireAt idempotently.
          // 握りつぶす — 次の再読み込みで nextFireAt が冪等（idempotent）に再設定される。
        })
        .finally(() => {
          for (const id of firedFileRecurring) inFlight.delete(id);
        });
    }
    // Session-only tasks: private to the session that owns this scheduler.
    // セッション専用タスク: このスケジューラを所有するセッションだけのもの。
    if (sessionTasks) {
      for (const t of sessionTasks.getAll()) process(t, true);
    }

    if (seen.size === 0) {
      // No live tasks this tick — clear schedule so getNextFireTime() returns null.
      // この tick に生きているタスクが無い — getNextFireTime() が null を返すよう予定を消す。
      nextFireAt.clear();
      return;
    }
    // Evict schedule entries for tasks no longer present.
    // もう存在しないタスクの予定エントリを取り除く。
    for (const id of nextFireAt.keys()) {
      if (!seen.has(id)) nextFireAt.delete(id);
    }
  }

  // 【補足】スケジューラを有効化する。chokidar は動的 import（`await import()`）で必要になって
  // から読み込む（起動時間を節約するため【推測】）。await の各後で stopped を再確認するのは、
  // 待っている間に stop() が呼ばれていたら何も始めないため。
  async function enable() {
    if (stopped) return;

    const { default: chokidar } = await import('chokidar');
    if (stopped) return;

    void load(true);

    const path = getCronFilePath(dir);
    watcher = chokidar.watch(path, {
      persistent: false,
      ignoreInitial: true,
      awaitWriteFinish: { stabilityThreshold: FILE_STABILITY_MS },
      ignorePermissionErrors: true,
    });
    watcher.on('add', () => void load(false));
    watcher.on('change', () => void load(false));
    watcher.on('unlink', () => {
      if (!stopped) {
        tasks = [];
        nextFireAt.clear();
      }
    });

    checkTimer = setInterval(check, CHECK_INTERVAL_MS);
    // Don't keep the process alive for the scheduler alone.
    // スケジューラのためだけにプロセスを生かし続けない。
    // 【補足】unref() したタイマーは、他にやることが無ければ Node.js プロセスの終了を妨げない。
    checkTimer.unref?.();
  }

  return {
    start() {
      stopped = false;
      // Pure SDK: no scheduledTasksEnabled flag/poll. Auto-enable always.
      // 純粋な SDK: scheduledTasksEnabled フラグのポーリングは無い。常に自動で有効化する。
      void enable();
    },
    stop() {
      stopped = true;
      if (checkTimer) {
        clearInterval(checkTimer);
        checkTimer = null;
      }
      void watcher?.close();
      watcher = null;
    },
    getNextFireTime() {
      // nextFireAt uses Infinity for "never". Filter those out.
      // nextFireAt は「発火しない」を Infinity で表す。それらは除外する。
      let min = Infinity;
      for (const t of nextFireAt.values()) {
        if (t < min) min = t;
      }
      return min === Infinity ? null : min;
    },
  };
}

/** Re-exported for callers that want to gate their own start() on file presence. （ファイルの有無で自分の start() を制御したい呼び出し側向けの再エクスポート） */
export { hasCronTasksSync };

/**
 * Build the missed-task notification text. Guidance precedes the task list
 * and the list is wrapped in a code fence so a multi-line imperative prompt
 * is not interpreted as immediate instructions.
 *
 * 日本語
 * 実行し損ねたタスクを知らせる通知テキストを組み立てる。案内文をタスク一覧より前に置き、
 * 一覧はコードフェンス（```）で囲む。そうすることで、複数行の命令口調のプロンプトが
 * 「今すぐ実行せよ」という指示として解釈されないようにする。
 * 【補足】この文字列はモデル（LLM）への入力になる。「実行する前にユーザーに確認せよ」と
 * 明示し、停止中に過ぎた予定を勝手に実行させないための安全策。
 */
export function buildMissedTaskNotification(missed: CronTask[]): string {
  const plural = missed.length > 1;
  const header =
    `The following one-shot scheduled task${plural ? 's were' : ' was'} missed while the CLI was not running. ` +
    `${plural ? 'They have' : 'It has'} already been removed from ${CONFIG_DIR}/scheduled_tasks.json.\n\n` +
    `Do NOT execute ${plural ? 'these prompts' : 'this prompt'} yet. ` +
    `First ask the user whether to run ${plural ? 'each one' : 'it'} now. ` +
    `Only execute if the user confirms.`;

  const blocks = missed.map(t => {
    const meta = `[${cronToHuman(t.cron)}, created ${new Date(t.createdAt).toLocaleString()}]`;
    // Use a fence one longer than any backtick run in the prompt so a
    // prompt containing ``` cannot close the fence early.
    // プロンプト中のどのバッククォートの連続よりも 1 つ長いフェンスを使い、``` を含む
    // プロンプトがフェンスを途中で閉じられないようにする。
    const longestRun = (t.prompt.match(/`+/g) ?? ([] as string[])).reduce(
      (max: number, run: string) => Math.max(max, run.length),
      0,
    );
    const fence = '`'.repeat(Math.max(3, longestRun + 1));
    return `${meta}\n${fence}\n${t.prompt}\n${fence}`;
  });

  return `${header}\n\n${blocks.join('\n\n')}`;
}
