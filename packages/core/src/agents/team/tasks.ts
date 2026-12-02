/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 *
 * 日本語
 * エージェントチーム向けの分散タスクシステムです。
 * 各タスクは ~/.qwen/tasks/{teamName}/{id}.json の独立したファイルです。mailbox.ts と同じく、同時実行を二段階で調整します。ファイルごとのプロセス内 Mutex で、同一プロセスの書き込みを直列化し、OS のロックに要求が集中するのを防ぎます。proper-lockfile が別プロセスの書き込みを調整し、5～100 ms の無作為なバックオフで 30 回再試行します。
 * 作成、読み取り、更新、削除、タスクの引き受けとブロック、UI 更新用のプロセス内の発行・購読を提供します。
 * @fileoverview Distributed task system for agent teams.
 *
 * Each task is a separate JSON file at
 * `~/.qwen/tasks/{teamName}/{id}.json`.
 * Concurrency is handled in two layers (mirroring `mailbox.ts`): an
 * in-process per-file `Mutex` serializes same-process writers so they
 * don't stampede the OS lock, and `proper-lockfile` (30 retries,
 * 5–100ms jittered backoff) guards against writers in other processes.
 *
 * Provides CRUD operations, task claiming, blocking, and
 * in-process pub/sub for UI updates.
 */

import * as fs from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import * as path from 'node:path';
import lockfile from 'proper-lockfile';
import { Mutex } from 'async-mutex';
import { isNodeError } from '../../utils/errors.js';
import { createDebugLogger } from '../../utils/debugLogger.js';
import { atomicWriteJSON } from '../../utils/atomicFileWrite.js';
import { getTasksDir, sanitizeName } from './teamHelpers.js';
import type { SwarmTask, SwarmTaskStatus } from './types.js';

const debug = createDebugLogger('AGENTS_TEAM_TASKS');

// ─── Size limits ────────────────────────────────────────────
//
// 日本語
// サイズの上限

/**
 * Server-side cap on `metadata` payload size, applied in
 * `createTask` / `updateTask`. JSON Schema can't easily express a
 * byte-size limit on arbitrary objects, and an unbounded metadata
 * field is the easiest OOM vector left in the task model: every
 * `listTasks` reads every task file in parallel.
 *
 * 日本語
 * metadata のペイロードに対するサーバー側の上限です。createTask と updateTask で適用します。任意のオブジェクトのバイト数の上限は JSON Schema で表しにくいため、読み取り時にメモリ使用量が膨らまないよう、ここでサイズを制限します。
 */
const MAX_METADATA_BYTES = 32_768;

/**
 * Cap on concurrent task-file reads in `listTasks`. Every teammate's
 * `task_list` triggers a full-board read; unbounded `Promise.all`
 * over a large board risks EMFILE under fd pressure.
 *
 * 日本語
 * listTasks が同時に読むタスクファイルの件数の上限です。各チームメンバーの task_list はボード全体を読みます。大きなボードで制限のない Promise.all を使うと、ファイル記述子が不足し EMFILE になるおそれがあります。
 */
const MAX_PARALLEL_TASK_READS = 16;

function assertMetadataWithinLimit(
  metadata: Record<string, unknown> | undefined,
): void {
  if (!metadata) return;
  const size = Buffer.byteLength(JSON.stringify(metadata), 'utf-8');
  if (size > MAX_METADATA_BYTES) {
    throw new Error(
      `Task metadata is too large (${size} bytes; max ${MAX_METADATA_BYTES}). ` +
        `Trim the payload or store the bulk content elsewhere.`,
    );
  }
}

// ─── Lock options ───────────────────────────────────────────
//
// 日本語
// ロックの設定

const LOCK_OPTIONS: lockfile.LockOptions = {
  retries: {
    retries: 30,
    minTimeout: 5,
    maxTimeout: 100,
    factor: 2,
    // Jitter the backoff so in-process and cross-process contenders
    // don't retry in lockstep (thundering herd) and starve each other
    // out of the retry budget — mirrors mailbox.ts. The most acute case
    // is scanIdleAgentsForTasks racing up to MAX_TEAMMATES claimants at
    // the same first-pending task file.
    //
    // 日本語
    // バックオフの待ち時間にばらつきを持たせ、同じプロセス内や異なるプロセスの要求が
    // 一斉に再試行し続け、互いに再試行回数を
    // 使い切ることを防ぎます。mailbox.ts でも同じ仕組みを使います。
    // 特に scanIdleAgentsForTasks では、MAX_TEAMMATES 件までの引き受けが、
    // 先頭の同じ未着手タスクのファイルを取り合う場合があります。
    randomize: true,
  },
  stale: 5000,
  onCompromised: (err) => {
    debug.warn('task lock compromised:', err);
  },
};

// ─── In-process serialization ───────────────────────────────
//
// One `Mutex` per task-file path. Same-process writers to the same
// file queue in memory so only one reaches for the `proper-lockfile`
// file lock at a time (the file lock still guards other agent
// processes). Mirrors mailbox.ts's `withInboxLock`. Entries are never
// evicted, but the key space is bounded by the task board size.
//
// 日本語
// プロセス内での直列化
//
// 各タスクファイルのパスに一つの Mutex を使います。同じプロセスで同じファイルへ書く処理は
// メモリ上で順番を待ち、一度に一つだけが proper-lockfile の
// ファイルロックを取りに行きます。ファイルロックは引き続き、別のエージェントプロセスの書き込みも調整します。
// mailbox.ts の withInboxLock と同様です。マップの項目は取り除きませんが、
// キーの数はタスクボードの大きさで制限されます。

const taskFileLocks = new Map<string, Mutex>();

function getTaskFileLock(taskPath: string): Mutex {
  let lock = taskFileLocks.get(taskPath);
  if (!lock) {
    lock = new Mutex();
    taskFileLocks.set(taskPath, lock);
  }
  return lock;
}

/**
 * Run `fn` while holding both the in-process mutex and the
 * cross-process file lock for `taskPath`. The mutex serializes writers
 * in this process so they don't stampede the file lock (the cause of
 * Windows `ELOCKED` flakiness); the file lock runs inside it to still
 * guard writers in other agent processes.
 *
 * `fn` receives nothing and runs with the locks held; release of both
 * is automatic. A missing file at lock time surfaces as the caller's
 * `onMissing` result rather than a raw ENOENT (callers treat a vanished
 * task as "not found").
 *
 * 日本語
 * プロセス内のミューテックスと taskPath のプロセス間ファイルロックを両方保持したまま fn を実行します。ミューテックスは同じプロセスの書き込みを直列化し、ファイルロックへの集中による Windows の断続的な ELOCKED を防ぎます。その内側でファイルロックを取るため、別のエージェントプロセスからの書き込みも調整できます。
 * fn は引数を取らず、両方のロックを保持した状態で実行します。終了時は両方とも自動で解放します。ロック時にファイルがなければ、呼び出し元へ生の ENOENT ではなく onMissing の結果を返します。これにより、消えたタスクを見つからないものとして扱えます。
 */
async function withTaskFileLock<T>(
  taskPath: string,
  fn: () => Promise<T>,
  onMissing: () => T,
): Promise<T> {
  return getTaskFileLock(taskPath).runExclusive(async () => {
    let release: (() => Promise<void>) | undefined;
    try {
      release = await lockfile.lock(taskPath, LOCK_OPTIONS);
    } catch (err) {
      // The file can vanish before we lock it (resetTaskList /
      // quarantine rename run without the lock).
      //
      // 日本語
      // ロックを取る前にファイルが消える場合があります。
      // resetTaskList と隔離のための改名は、このロックを保持せず実行するためです。
      if (isNodeError(err) && err.code === 'ENOENT') return onMissing();
      throw err;
    }
    try {
      return await fn();
    } finally {
      try {
        await release();
      } catch (error) {
        debug.warn('Failed to release task lock:', error);
      }
    }
  });
}

/**
 * Sentinel `callerName` for internal reciprocal edge-mirror writes
 * (task-update.ts mirrors `A.blocks=[B]` into `B.blockedBy=[A]`). These
 * must bypass the ownership guard to keep the dependency graph
 * consistent; passing this sentinel instead of an empty `callerName`
 * makes the intentional bypass greppable in logs. It can never collide
 * with a real teammate identity — agent names are sanitized to
 * `[a-z0-9-]`, so the underscores can't appear in one.
 *
 * 日本語
 * 依存関係の反対側を同期する書き込みは、通常の所有者による更新と区別します。たとえば task-update.ts は、A が B をブロックすることを B 側の依存関係にも反映します。内部処理と通常の更新をログで区別できるよう、内部の同期には専用の識別値を使います。
 */
export const RECIPROCAL_CALLER = '__reciprocal__';

// ─── Per-agent claim serialization ──────────────────────────
//
// One `Mutex` per agentId. Auto-claims for a given agent serialize so
// the `isAgentBusy` check observes the agent's prior claim before the
// next one runs — closing the TOCTOU where scanIdleAgentsForTasks and
// a message flush both claim a different task for the same idle agent.
// Distinct agents never block each other. Bounded by team size.
//
// 日本語
// エージェントごとの引き受けの直列化
//
// 各 agentId に一つの Mutex を使い、同じエージェントへの自動割り当てを順番に行います。
// isAgentBusy が前回確定した引き受けを観測してから、
// 次の引き受けを処理します。
// scanIdleAgentsForTasks とメッセージの送信処理が同じアイドル中のエージェントに別々のタスクを割り当てても、二重に引き受けません。
// 異なるエージェント同士は待ち合わせません。ミューテックスの数はチームの規模で制限されます。

const agentClaimLocks = new Map<string, Mutex>();

function getAgentClaimLock(agentId: string): Mutex {
  let lock = agentClaimLocks.get(agentId);
  if (!lock) {
    lock = new Mutex();
    agentClaimLocks.set(agentId, lock);
  }
  return lock;
}

// ─── Path helpers ───────────────────────────────────────────
//
// 日本語
// パスの補助処理

/**
 * Validate a task ID. Task IDs are auto-generated as positive
 * integers by `createTask`; rejecting anything else prevents
 * model-supplied IDs from escaping the tasks directory via
 * `../` segments or absolute paths.
 *
 * 日本語
 * タスク ID を検証します。createTask は正の整数の ID を自動生成します。それ以外の値を拒否し、モデルが指定したタスク ID でタスク用ディレクトリの外を参照できないようにします。
 */
export function assertValidTaskId(taskId: string): void {
  if (!/^[1-9]\d*$/.test(taskId)) {
    throw new Error(
      `Invalid task ID "${taskId}". Task IDs must be positive integers.`,
    );
  }
}

/**
 * Normalize a model-supplied task-ID reference: trim surrounding
 * whitespace and strip one leading `#` (the rendered display form,
 * e.g. `#1`). Returns `undefined` when nothing remains, so callers
 * can treat blank references as absent instead of forwarding `''`
 * to filters that activate on `!== undefined`. The result must
 * still pass `assertValidTaskId` before use.
 *
 * 日本語
 * モデルが指定したタスク ID の参照を正規化します。前後の空白と、#1 など表示形式の先頭の # 一つを取り除きます。何も残らなければ undefined を返し、!== undefined で動作するフィルターに空文字を渡さず、省略された参照として扱えるようにします。結果を使う前には、引き続き assertValidTaskId を通す必要があります。
 */
export function normalizeTaskId(raw: string): string | undefined {
  const id = raw.trim().replace(/^#/, '');
  return id === '' ? undefined : id;
}

/** Path to a single task file. （一件のタスクファイルへのパスです。） */
export function getTaskPath(teamName: string, taskId: string): string {
  assertValidTaskId(taskId);
  return path.join(getTasksDir(teamName), `${taskId}.json`);
}

// ─── In-process pub/sub ─────────────────────────────────────
//
// 日本語
// プロセス内の発行・購読

type TaskUpdateListener = (teamName: string) => void;
const listeners = new Set<TaskUpdateListener>();

/**
 * Register a listener for task updates (any create/update/delete).
 * Returns an unsubscribe function.
 *
 * 日本語
 * タスクの作成、更新、削除を通知するリスナーを登録します。登録を解除する関数を返します。
 */
export function onTasksUpdated(listener: TaskUpdateListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Notify all listeners that tasks have changed. （タスクの変更を全てのリスナーに通知します。） */
export function notifyTasksUpdated(teamName: string): void {
  for (const listener of listeners) {
    try {
      listener(teamName);
    } catch (err) {
      // One throwing listener must not starve the rest — the
      // TeamManager listener drives auto-claim, so skipping it
      // would silently stall the task board.
      //
      // 日本語
      // 一つのリスナーが例外を投げても、ほかへの通知は続けます。
      // TeamManager のリスナーが自動割り当てを動かすため、
      // これを飛ばすと、タスクボードの処理が通知なしで止まります。
      debug.warn(`task update listener failed: ${err}`);
    }
  }
}

// ─── CRUD ───────────────────────────────────────────────────
//
// 日本語
// 作成、読み取り、更新、削除

/**
 * Create a new task. Auto-increments the ID based on existing
 * task files (high water mark + 1).
 *
 * 日本語
 * 新しいタスクを作ります。既存のタスクファイルの最大 ID に 1 を加えて、自動で ID を付けます。
 */
export async function createTask(
  teamName: string,
  opts: {
    subject: string;
    description: string;
    activeForm?: string;
    owner?: string;
    metadata?: Record<string, unknown>;
  },
): Promise<SwarmTask> {
  assertMetadataWithinLimit(opts.metadata);
  const dir = getTasksDir(teamName);
  await fs.mkdir(dir, { recursive: true });

  // Use O_CREAT|O_EXCL to atomically claim the ID — if two
  // concurrent callers pick the same ID, the later write fails
  // and we retry with the next ID.
  // Must exceed MAX_TEAMMATES (10) since all teammates could
  // race on task_create simultaneously.
  //
  // 日本語
  // O_CREAT|O_EXCL でアトミックに ID を確保します。
  // 同時に処理する二つの呼び出し元が同じ ID を選んだ場合は、後の書き込みが失敗し、
  // 次の ID で試し直します。
  // 全てのチームメンバーが task_create を同時に呼ぶことがあるため、
  // 再試行回数は MAX_TEAMMATES（10）より多くする必要があります。
  const MAX_RETRIES = 15;
  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    const nextId = await getNextTaskId(dir);
    const task: SwarmTask = {
      id: nextId,
      subject: opts.subject,
      description: opts.description,
      activeForm: opts.activeForm,
      owner: opts.owner,
      status: 'pending',
      blocks: [],
      blockedBy: [],
      metadata: opts.metadata,
    };

    const taskPath = path.join(dir, `${nextId}.json`);
    try {
      // Claim the ID with an *empty* placeholder. Writing the content
      // through the same handle would expose a partial-JSON window to
      // concurrent readers — `listTasks` skips empty files but
      // quarantines unparseable ones, so a half-written task would be
      // renamed out from under us and lost. Empty placeholders are the
      // one in-flight state `listTasks` knowingly tolerates.
      //
      // 日本語
      // 空の仮ファイルで ID を確保します。同じハンドルで内容を書き込むと、
      // 同時に読む処理に書きかけの JSON が見える時間が生じます。
      // listTasks は空のファイルを飛ばしますが、解析できないものは隔離します。
      // そのため書きかけのタスクが書き込み中に改名され、
      // 失われます。作成中として listTasks が明示的に許す状態は、
      // 仮ファイルが空の場合だけです。
      const handle = await fs.open(
        taskPath,
        fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL,
      );
      await handle.close();
    } catch (err) {
      if (isNodeError(err) && err.code === 'EEXIST') {
        continue; // ID was taken — retry with next（ID はすでに使われているので、次の ID で試し直します。）
      }
      throw err;
    }

    try {
      // Fill the placeholder via temp-file + rename: readers see either
      // the empty placeholder (skipped) or the full task, never a prefix.
      //
      // 日本語
      // 一時ファイルに書いてから改名し、仮ファイルを置き換えます。
      // 読み取り側から見えるのは、読み飛ばす空の仮ファイルか、完成済みのタスク全体です。
      await atomicWriteJSON(taskPath, task);
    } catch (err) {
      // Release the claimed ID so a transient write failure doesn't
      // strand an empty placeholder that occupies the ID forever.
      //
      // 日本語
      // 一時的な書き込み失敗で空の仮ファイルが残り、ID が永久に使われたままにならないよう、
      // 確保した ID を解放します。
      await fs.unlink(taskPath).catch(() => {});
      throw err;
    }

    notifyTasksUpdated(teamName);
    return task;
  }

  throw new Error(
    `Failed to create task after ${MAX_RETRIES} attempts (ID contention).`,
  );
}

/**
 * Read a single task by ID.
 * Returns undefined if the task doesn't exist.
 *
 * 日本語
 * ID を指定して一件のタスクを読みます。タスクが存在しなければ undefined を返します。
 */
export async function getTask(
  teamName: string,
  taskId: string,
): Promise<SwarmTask | undefined> {
  const taskPath = getTaskPath(teamName, taskId);
  try {
    const raw = await fs.readFile(taskPath, 'utf-8');
    return JSON.parse(raw) as SwarmTask;
  } catch (err) {
    if (isNodeError(err) && err.code === 'ENOENT') return undefined;
    throw err;
  }
}

/**
 * Thrown by `updateTask` when a teammate caller's ownership-restricted
 * update would mutate a task already owned by a different teammate.
 *
 * The check is performed inside the per-task lock so two teammates
 * racing to claim the same pending task can't both succeed: the second
 * write sees the first one's owner and rejects rather than silently
 * overwriting it.
 *
 * 日本語
 * チームメンバーによる、所有者に制限のある更新が、別のメンバーのタスクを変更しようとした場合に updateTask が投げるエラーです。
 * 検査はタスクごとのロックを保持して行います。同じ未着手タスクに二人が同時に手を挙げても、二人目は先の所有者を確認して拒否され、一人目の割り当てを上書きしません。
 */
export class TaskOwnershipError extends Error {
  constructor(
    readonly taskId: string,
    readonly callerName: string,
    readonly actualOwner: string,
  ) {
    super(
      `Task #${taskId} is owned by "${actualOwner}". ` +
        `Only the leader or the owner can change ` +
        `status / owner / subject / description / blocks.`,
    );
    this.name = 'TaskOwnershipError';
  }
}

export class TaskSnapshotChangedError extends Error {
  constructor(
    readonly taskId: string,
    readonly expectedOwner: string | undefined,
    readonly actualOwner: string | undefined,
    readonly expectedStatus: SwarmTaskStatus | undefined,
    readonly actualStatus: SwarmTaskStatus | undefined,
    checksExpectedOwner: boolean,
    checksExpectedStatus: boolean,
  ) {
    const label = (owner: string | undefined) => owner ?? 'unassigned';
    const changes: string[] = [];
    if (checksExpectedOwner && expectedOwner !== actualOwner) {
      changes.push(
        `owner changed from "${label(expectedOwner)}" to "${label(actualOwner)}"`,
      );
    }
    if (checksExpectedStatus && expectedStatus !== actualStatus) {
      changes.push(
        `status changed from "${expectedStatus}" to "${actualStatus}"`,
      );
    }
    super(
      `Task #${taskId} ${changes.join(' and ')} before this update committed. ` +
        `Current state is owner "${label(actualOwner)}", status ` +
        `"${actualStatus}". Re-read the task before retrying.`,
    );
    this.name = 'TaskSnapshotChangedError';
  }
}

/**
 * Update fields on an existing task.
 * Uses file locking for safe concurrent updates.
 * Returns the updated task, or undefined if not found.
 *
 * `opts.callerName`, when set, identifies a teammate caller. The
 * update is then rejected with `TaskOwnershipError` if the task's
 * existing owner is set to a different teammate. The check happens
 * inside the lock — without that, two teammates can both pass a
 * pre-lock guard on an unowned task and have the second writer
 * silently overwrite the first one's claim.
 *
 * `opts.expectedOwner` and `opts.expectedStatus`, when present, add
 * optimistic checks for leader-side assignment. `null` means the caller
 * observed an unowned task. A stale assignment is rejected inside the
 * same lock before any fields are changed.
 *
 * 日本語
 * 既存タスクのフィールドを更新します。同時に安全に更新できるようファイルをロックします。更新後のタスクを返し、見つからなければ undefined です。
 * チームメンバーの識別情報がある場合は、タスクが別のメンバーに割り当てられていないことをロック内で確認します。許可されない更新は TaskOwnershipError で拒否します。
 * リーダーによる割り当てで opts.expectedOwner や opts.expectedStatus があれば、直前に観測した値との一致も検査します。null は観測時に所有者がいなかったことを示します。観測した値が古くなった割り当ては、同じロック内で、フィールドを変更する前に拒否します。
 */
export async function updateTask(
  teamName: string,
  taskId: string,
  updates: {
    status?: SwarmTaskStatus;
    owner?: string | null;
    subject?: string;
    description?: string;
    activeForm?: string | null;
    metadata?: Record<string, unknown>;
    addBlocks?: string[];
    addBlockedBy?: string[];
  },
  opts?: {
    callerName?: string;
    expectedOwner?: string | null;
    expectedStatus?: SwarmTaskStatus;
  },
): Promise<SwarmTask | undefined> {
  const taskPath = getTaskPath(teamName, taskId);

  return withTaskFileLock(
    taskPath,
    async () => {
      let raw: string;
      try {
        raw = await fs.readFile(taskPath, 'utf-8');
      } catch (err) {
        // The file can vanish after lock acquisition: `resetTaskList`
        // and the `listTasks` quarantine rename don't take per-task
        // locks. Mirror deleteTask's in-lock guard and report
        // "not found" instead of leaking a raw ENOENT.
        //
        // 日本語
        // ロックを取得した後でもファイルが消える場合があります。
        // resetTaskList と listTasks が隔離時に行う改名は、タスクごとのロックを取りません。
        // deleteTask と同じく、ロック内でファイルの有無を確認し、
        // 生の ENOENT ではなく「not found」として報告します。
        if (isNodeError(err) && err.code === 'ENOENT') return undefined;
        throw err;
      }
      const task = JSON.parse(raw) as SwarmTask;

      const checksExpectedOwner = opts !== undefined && 'expectedOwner' in opts;
      const checksExpectedStatus = opts?.expectedStatus !== undefined;
      if (checksExpectedOwner || checksExpectedStatus) {
        const expectedOwner = opts.expectedOwner
          ? sanitizeName(opts.expectedOwner)
          : undefined;
        const actualOwner = task.owner ? sanitizeName(task.owner) : undefined;
        if (
          (checksExpectedOwner && expectedOwner !== actualOwner) ||
          (checksExpectedStatus && opts.expectedStatus !== task.status)
        ) {
          throw new TaskSnapshotChangedError(
            taskId,
            expectedOwner,
            actualOwner,
            opts.expectedStatus,
            task.status,
            checksExpectedOwner,
            checksExpectedStatus,
          );
        }
      }

      if (
        opts?.callerName !== undefined &&
        opts.callerName !== RECIPROCAL_CALLER
      ) {
        // WARNING: any new mutating field added to `updates` MUST also be
        // listed here, or non-owner teammates can silently mutate it.
        // `metadata` and `activeForm` are intentionally NOT listed: they
        // are advisory annotations that teammates may set on each other's
        // tasks (e.g. cross-agent progress notes), not coordination state.
        //
        // 日本語
        // updates に状態を変更するフィールドを追加したら、必ずここに追加します。
        // 所有者でないチームメンバーが、管理対象の情報を変更できないようにするためです。
        // metadata と activeForm をここに含めないのは意図的です。
        // チームメンバーが別のメンバーのタスクに進捗メモなどを書けるようにする補助情報で、
        // タスクの調整状態には当たりません。
        const restrictsOwnership =
          updates.status !== undefined ||
          updates.owner !== undefined ||
          updates.subject !== undefined ||
          updates.description !== undefined ||
          (updates.addBlocks?.length ?? 0) > 0 ||
          (updates.addBlockedBy?.length ?? 0) > 0;
        if (
          restrictsOwnership &&
          task.owner &&
          task.owner !== opts.callerName
        ) {
          throw new TaskOwnershipError(taskId, opts.callerName, task.owner);
        }
      }

      // Merge dependency edges first so the completion-unblock below
      // sees the post-update `task.blocks` and clears any dependent that
      // was already recorded as blocked by this task. Note this does NOT
      // cover the freshly-mirrored reciprocal edge for a combined
      //   task_update({taskId:'1', status:'completed', addBlocks:['2']})
      // call: the dependent's `blockedBy` doesn't contain this task yet
      // when unblockDependents runs, so the reciprocal would re-block it.
      // That case is handled in task-update.ts by skipping the addBlocks
      // reciprocal when the same call completes the task.
      //
      // 日本語
      // 依存関係を先に統合し、下の完了処理が更新後の task.blocks を参照できるようにします。
      // このタスクにブロックされていたとすでに記録された依存タスクは、
      // そこでブロックを解除します。まだ反対側に反映していない新しい依存関係は、
      // この処理に含まれません。
      // たとえば task_update({taskId:'1', status:'completed', addBlocks:['2']}) のように、完了と依存の追加を同時に指定する場合です。
      // unblockDependents の実行時には依存タスクの blockedBy にこのタスクがまだないため、
      // 後から反対側を同期すると再びブロックします。
      // このケースでは task-update.ts が、一回の呼び出しでタスクも完了する場合に
      // addBlocks の反対側を同期しないことで処理します。
      if (updates.addBlocks?.length) {
        const blockSet = new Set(task.blocks);
        for (const id of updates.addBlocks) blockSet.add(id);
        task.blocks = Array.from(blockSet);
      }
      if (updates.addBlockedBy?.length) {
        const blockedBySet = new Set(task.blockedBy);
        for (const id of updates.addBlockedBy) blockedBySet.add(id);
        task.blockedBy = Array.from(blockedBySet);
      }

      if (updates.status !== undefined) {
        task.status = updates.status;

        // When a task completes, unblock any tasks that depend on it.
        //
        // 日本語
        // タスクが完了したら、それに依存するタスクのブロックを解除します。
        if (updates.status === 'completed' && task.blocks.length > 0) {
          await unblockDependents(teamName, taskId, task.blocks);
        }
      }
      if (updates.owner !== undefined) {
        // Treat empty string as unassign (per the task_update
        // schema: "Set to empty string to unassign"). The previous
        // `?? undefined` only nullified actual null/undefined and
        // stored "" verbatim, so the model following the schema
        // ended up with `owner: ""` instead of unassigned.
        //
        // 日本語
        // task_update のスキーマが「Set to empty string to unassign」と定めるとおり、
        // 空文字は割り当てを解除する指定として扱います。
        // 以前の ?? undefined は null と undefined にしか適用されず、
        // 空文字をそのまま保存していたため、モデルがスキーマに従っても、
        // 未割り当ての代わりに owner: "" が残りました。
        task.owner = updates.owner ? updates.owner : undefined;
      }
      if (updates.subject !== undefined) {
        task.subject = updates.subject;
      }
      if (updates.description !== undefined) {
        task.description = updates.description;
      }
      if (updates.activeForm !== undefined) {
        task.activeForm = updates.activeForm ?? undefined;
      }
      if (updates.metadata !== undefined) {
        task.metadata = task.metadata ?? {};
        for (const [key, value] of Object.entries(updates.metadata)) {
          // Skip dangerous keys. JSON.parse exposes `__proto__` as
          // an own property, so without this filter a teammate-
          // controlled `metadata: { "__proto__": {x:1} }` would
          // re-parent task.metadata via the __proto__ setter. Bounded
          // (per-task, doesn't survive JSON.stringify) but blocked
          // for hygiene since metadata is teammate-controlled.
          //
          // 日本語
          // 危険なキーは除外します。
          if (
            key === '__proto__' ||
            key === 'constructor' ||
            key === 'prototype'
          ) {
            continue;
          }
          if (value === null) {
            delete task.metadata[key];
          } else {
            task.metadata[key] = value;
          }
        }
        if (Object.keys(task.metadata).length === 0) {
          task.metadata = undefined;
        }
        // Enforce after the merge so the cap reflects the persisted
        // size, not just the incoming delta.
        //
        // 日本語
        // サイズ制限は統合した後で適用します。受け取った差分だけではなく、
        // ディスクに保存する大きさを制限するためです。
        assertMetadataWithinLimit(task.metadata);
      }

      await atomicWriteJSON(taskPath, task);

      notifyTasksUpdated(teamName);
      return task;
    },
    () => undefined,
  );
}

/**
 * Delete a task file.
 *
 * Acquires the same per-task lock that `updateTask` uses, then
 * re-reads and re-checks ownership *inside* the lock before unlinking.
 * Doing the check under the lock closes a TOCTOU hole: a pre-lock read
 * could pass the ownership guard, then a concurrent `claimTask` /
 * `updateTask` reassign the owner before the unlink, and we'd silently
 * destroy a task that now belongs to a different teammate. Holding the
 * lock also stops a concurrent read-modify-write cycle from writing
 * back to a path we just unlinked (which would resurrect the task with
 * stale data). Lock-acquisition / read failures with ENOENT are treated
 * as already-deleted.
 *
 * Reciprocal dependency edges are cleaned up *after* the file is
 * unlinked and this task's lock is released — never holding two
 * per-task locks at once, which would risk deadlock against a
 * concurrent multi-task update that locks in the opposite order — but
 * before the single tasks-updated notification fires, so no listener
 * observes a dependent still blocked by the phantom id. Without this,
 * deleting a task X that appears in another task's `blockedBy` would
 * leave the deleted id in that neighbor, and `tryAutoClaimTask` skips
 * any task with a non-empty `blockedBy`, so a dependent would become
 * unclaimable forever.
 *
 * 日本語
 * タスクファイルを削除します。
 * updateTask と同じタスク単位のロックを取得し、削除前にその状態で最新の内容と所有者を確認します。ロックを保持することで、確認した所有者と削除時の所有者が食い違う場合や、競合する読み取りと書き込みが、削除済みのタスクを古い内容で復元する問題を防ぎます。ロック取得時や読み取り時の ENOENT は、すでに削除済みとして扱います。
 * 依存関係の反対側は、ファイルを削除してタスクのロックを解放した後で片付けます。タスクごとのロックを同時に二つ保持すると、別の処理が逆順にロックした場合にデッドロックするおそれがあるためです。全体で一度の更新通知は、後片付けが終わってから出します。そうしないと、削除したタスクの ID が隣接タスクの blockedBy に残ります。tryAutoClaimTask は blockedBy が空でないものを飛ばすので、依存側のタスクが永久に引き受けられなくなります。
 */
export async function deleteTask(
  teamName: string,
  taskId: string,
  opts?: { callerName?: string },
): Promise<boolean> {
  const taskPath = getTaskPath(teamName, taskId);

  // The locked section returns the dependent-id set to clean up after
  // the unlink, or null when the task was already gone / not deletable.
  // Edge cleanup runs *after* the lock is released (see below).
  //
  // 日本語
  // ロックを保持する区間から、ファイルの削除後に片付ける依存タスクの ID を返します。
  // タスクがすでに消えているか、削除できない場合は null です。
  // 依存関係の後片付けはロックの解放後に行います。下を参照してください。
  const dependentIds = await withTaskFileLock(
    taskPath,
    async (): Promise<Set<string> | null> => {
      let task: SwarmTask;
      try {
        const raw = await fs.readFile(taskPath, 'utf-8');
        task = JSON.parse(raw) as SwarmTask;
      } catch (err) {
        // Already gone (a concurrent delete won the lock first, or the
        // file never existed) — nothing to unlink.
        //
        // 日本語
        // 別の削除が先にロックを取ったか、元からファイルがなく、
        // 削除する対象はありません。
        if (isNodeError(err) && err.code === 'ENOENT') return null;
        throw err;
      }

      // Ownership guard for teammate callers, mirroring `updateTask`, and
      // re-checked inside the lock against the just-read owner. A teammate
      // (callerName set) may only delete its own tasks or unowned ones; the
      // leader (callerName undefined) can delete anything. Without this,
      // `task_update(status:'deleted')` is a hole in the ownership model —
      // the most destructive operation would bypass the guard that every
      // other mutation path enforces.
      //
      // 日本語
      // updateTask と同じく、チームメンバーの所有者を検証します。
      // ロック内で読み直した所有者に照らして検証します。
      // チームメンバーが削除できるのは、自分のタスクか、所有者のいないタスクだけです。
      // リーダーにはチーム内のどのタスクも削除する権限があります。
      // 削除でも、ほかの変更経路と同じように、実行前の所有者の検査が必要です。
      if (
        opts?.callerName !== undefined &&
        task.owner &&
        task.owner !== opts.callerName
      ) {
        throw new TaskOwnershipError(taskId, opts.callerName, task.owner);
      }

      const deps = new Set<string>([...task.blocks, ...task.blockedBy]);
      deps.delete(taskId);

      try {
        await fs.unlink(taskPath);
      } catch (err) {
        if (isNodeError(err) && err.code === 'ENOENT') return null;
        throw err;
      }
      return deps;
    },
    () => null,
  );

  if (dependentIds === null) return false;

  // Best-effort edge cleanup: a single dependent failing (corrupt JSON,
  // EACCES, lock exhaustion) must not skip `notifyTasksUpdated` for the
  // dependents that were cleaned — otherwise their `blockedBy` is cleared
  // but `scanIdleAgentsForTasks` never re-runs and they hang idle, with no
  // recovery (the task file is already unlinked, so a retry returns false).
  //
  // 日本語
  // 依存関係の後片付けは可能な範囲で行います。JSON の破損、
  // EACCES、ロックの再試行上限などで依存タスク一件が失敗しても、残りの変更の notifyTasksUpdated は省きません。
  // 正常に片付けた依存タスクの更新を通知しないと、blockedBy が空になっても
  // scanIdleAgentsForTasks が再実行されず、タスクは未着手のまま止まります。
  // ファイルはすでに削除済みで再試行しても false になるため、そのままでは復旧しません。
  const results = await Promise.allSettled(
    Array.from(dependentIds).map((depId) =>
      removeEdgesReferencing(teamName, depId, taskId),
    ),
  );
  for (const r of results) {
    if (r.status === 'rejected') {
      debug.warn(`deleteTask(${taskId}): edge cleanup failed: ${r.reason}`);
    }
  }
  notifyTasksUpdated(teamName);
  return true;
}

/**
 * Remove `referencedId` from the `blocks` and `blockedBy` arrays of
 * the task at `targetId`. ENOENT (the dependent was deleted in the
 * same window) is ignored.
 *
 * 日本語
 * targetId のタスクの blocks と blockedBy の配列から referencedId を取り除きます。同じ間に依存タスクが削除されて ENOENT になった場合は無視します。
 */
async function removeEdgesReferencing(
  teamName: string,
  targetId: string,
  referencedId: string,
): Promise<void> {
  const depPath = getTaskPath(teamName, targetId);
  await withTaskFileLock(
    depPath,
    async () => {
      try {
        const raw = await fs.readFile(depPath, 'utf-8');
        const task = JSON.parse(raw) as SwarmTask;
        const beforeBlocks = task.blocks.length;
        const beforeBlockedBy = task.blockedBy.length;
        task.blocks = task.blocks.filter((id) => id !== referencedId);
        task.blockedBy = task.blockedBy.filter((id) => id !== referencedId);
        if (
          task.blocks.length === beforeBlocks &&
          task.blockedBy.length === beforeBlockedBy
        ) {
          return;
        }
        await atomicWriteJSON(depPath, task);
      } catch (err) {
        if (isNodeError(err) && err.code === 'ENOENT') return;
        throw err;
      }
    },
    () => undefined,
  );
}

/**
 * List all tasks for a team, optionally filtered.
 *
 * 日本語
 * チームの全タスクを一覧にします。条件を指定して絞り込むこともできます。
 */
export async function listTasks(
  teamName: string,
  filters?: {
    status?: SwarmTaskStatus;
    owner?: string;
    blockedBy?: string;
  },
): Promise<SwarmTask[]> {
  const dir = getTasksDir(teamName);
  let entries: string[];
  try {
    entries = await fs.readdir(dir);
  } catch (err) {
    // ENOENT is the legitimate "no tasks dir yet" case. Anything
    // else (EACCES, EIO, ENOTDIR, ELOOP, ...) means the disk is
    // unreadable — surface it instead of pretending the board is
    // empty, otherwise the leader sees no tasks while in-flight
    // work is invisible.
    //
    // 日本語
    // ENOENT はタスクのディレクトリがまだない正常なケースです。
    // EACCES、EIO、ENOTDIR、ELOOP などのそれ以外のエラーは、ディスクを読み取れないことを表します。
    // ボードを空として扱うと実行中の作業が見えないため、
    // リーダーにタスクがないように見せず、
    // 読み取りのエラーを報告します。
    if (isNodeError(err) && err.code === 'ENOENT') return [];
    const errMsg = err instanceof Error ? err.message : String(err);
    debug.warn(`Failed to list tasks dir ${dir}: ${errMsg}`);
    throw err instanceof Error ? err : new Error(errMsg);
  }

  const jsonEntries = entries.filter((e) => e.endsWith('.json'));
  const reads: Array<SwarmTask | undefined> = [];
  // Bounded fan-out: an unbounded Promise.all over every task file is
  // itself the most likely source of transient read errors (EMFILE
  // under fd pressure) on a large board.
  //
  // 日本語
  // 同時に読む件数を制限します。全タスクファイルを制限なしに Promise.all で読むと、
  // ファイル記述子の不足による EMFILE など、
  // 大きいボードでの一時的な読み取りエラーの原因になります。
  for (let i = 0; i < jsonEntries.length; i += MAX_PARALLEL_TASK_READS) {
    const batch = jsonEntries.slice(i, i + MAX_PARALLEL_TASK_READS);
    const batchReads = await Promise.all(
      batch.map(async (entry) => {
        const filePath = path.join(dir, entry);
        let raw: string;
        try {
          raw = await fs.readFile(filePath, 'utf-8');
        } catch (err) {
          // ENOENT is fine — the file may have been deleted between
          // the readdir and the readFile (e.g. a concurrent
          // `task_update(status: 'deleted')`). Any other read error
          // (EMFILE, EIO, EACCES, ...) is an I/O failure, not evidence
          // of corruption — skip the file this round WITHOUT
          // quarantining, so a transient error can't destroy a healthy
          // task. The next `listTasks` retries it.
          //
          // 日本語
          // ENOENT は許容します。readdir と readFile の間に
          // ファイルが削除される場合があるためです。
          // 同時に別の処理がタスクを削除する場合などが該当します。それ以外の読み取りエラー
          // （EMFILE、EIO、EACCES など）は入出力の失敗で、破損を示すものではありません。
          // 一時的なエラーで正常なタスクを失わないよう、この回はファイルを飛ばしますが、
          // 隔離はしません。
          // 次の listTasks で読み取りを再試行します。
          if (isNodeError(err) && err.code === 'ENOENT') return undefined;
          const errMsg = err instanceof Error ? err.message : String(err);
          debug.warn(`Failed to read task file ${filePath}: ${errMsg}`);
          return undefined;
        }
        if (raw.trim() === '') {
          // A task file that exists but is momentarily empty is a
          // create in flight: `createTask` claims the id with an empty
          // O_CREAT|O_EXCL placeholder and then fills it via rename as
          // a second step, so a concurrent readdir+readFile can land in
          // that window. Skip it WITHOUT quarantining — the next
          // `listTasks` (after the rename lands) will see it.
          // Quarantining here would rename the file out from under the
          // in-progress create and lose the task entirely.
          //
          // 日本語
          // タスクファイルが存在しても一時的に空の場合は、作成中です。
          // createTask は空の仮ファイルで ID を確保します。
          // 仮ファイルは O_CREAT|O_EXCL で作り、次の処理で内容を書いたファイルに改名して置き換えます。
          // 同時に readdir と readFile を行うと、その間に空のファイルを読むことがあります。
          // 隔離せずに飛ばします。置き換えが終わった後の
          // listTasks ではタスクが見つかります。
          // この時点で隔離すると、作成中のファイルを改名してしまい、
          // タスクを完全に失います。
          return undefined;
        }
        try {
          return JSON.parse(raw) as SwarmTask;
        } catch (err) {
          // The content itself is corrupt (parse failure on fully-read,
          // non-empty data). Quarantine it so it stops silently
          // disappearing from `task_list` (and so the next `listTasks`
          // call doesn't keep failing on the same file). Renamed out of
          // the `.json` suffix so subsequent scans skip it.
          //
          // 日本語
          // 空でないデータを最後まで読み取った上で解析に失敗した場合、内容自体が破損しています。
          // そのファイルを隔離し、task_list で理由が分からないまま消え続けたり、
          // 同じファイルで次の listTasks が
          // 再び解析に失敗したりするのを防ぎます。
          // .json 以外の接尾辞に改名するため、その後の走査では対象外になります。
          const errMsg = err instanceof Error ? err.message : String(err);
          debug.warn(`Quarantining corrupt task file ${filePath}: ${errMsg}`);
          const quarantined = `${filePath}.corrupt-${Date.now()}`;
          try {
            await fs.rename(filePath, quarantined);
          } catch (renameErr) {
            const renameMsg =
              renameErr instanceof Error
                ? renameErr.message
                : String(renameErr);
            debug.warn(`Failed to quarantine ${filePath}: ${renameMsg}`);
          }
          return undefined;
        }
      }),
    );
    reads.push(...batchReads);
  }
  const tasks = reads.filter((t): t is SwarmTask => t !== undefined);

  // Sort by ID (numeric ascending).
  //
  // 日本語
  // ID の数値の昇順に並べます。
  tasks.sort((a, b) => Number(a.id) - Number(b.id));

  if (!filters) return tasks;

  return tasks.filter((t) => {
    if (filters.status !== undefined && t.status !== filters.status) {
      return false;
    }
    if (
      filters.owner !== undefined &&
      // Match on canonical identities both ways: owners persisted
      // before the sanitization landed (#9282) keep their raw spelling
      // on disk and would otherwise never match any filter.
      //
      // 日本語
      // 格納側と検索条件の識別情報を両方とも正規化して照合します。
      // #9282 の正規化より前に保存した所有者はディスクで元の表記を保つため、
      // 片側だけ正規化すると、どのフィルターにも一致しません。
      sanitizeName(t.owner ?? '') !== sanitizeName(filters.owner)
    ) {
      return false;
    }
    if (
      filters.blockedBy !== undefined &&
      !t.blockedBy.includes(filters.blockedBy)
    ) {
      return false;
    }
    return true;
  });
}

/**
 * Delete all tasks for a team (reset the task list).
 *
 * 日本語
 * チームの全タスクを削除して、タスク一覧をリセットします。
 */
export async function resetTaskList(teamName: string): Promise<void> {
  const dir = getTasksDir(teamName);
  await fs.rm(dir, { recursive: true, force: true });
  notifyTasksUpdated(teamName);
}

// ─── Task relationships ─────────────────────────────────────
//
// 日本語
// タスクの依存関係

/**
 * Remove a completed task ID from the blockedBy arrays of its
 * dependents. Called automatically when a task completes.
 *
 * 日本語
 * 完了済みタスクの ID を、依存する各タスクの blockedBy 配列から取り除きます。タスクが完了したときに自動で呼び出します。
 */
async function unblockDependents(
  teamName: string,
  completedId: string,
  dependentIds: string[],
): Promise<void> {
  // Best-effort, like deleteTask's edge cleanup: this runs before the
  // caller persists the completed status, so a single dependent failing
  // (corrupt JSON, EACCES, lock exhaustion) must not reject — that would
  // abort the completion write and leave the task `in_progress` on disk
  // while the dependents that did succeed are already unblocked.
  //
  // 日本語
  // deleteTask の依存関係の後片付けと同じく、可能な範囲で行います。
  // 呼び出し元が完了状態を保存する前に動くため、一件の依存タスクの失敗
  // （JSON の破損、EACCES、ロックの再試行上限など）で全体を拒否してはいけません。
  // 拒否すると完了状態を書き込めず、タスクはディスク上で in_progress のままなのに、
  // 正常に処理した依存タスクだけのブロックが解除された状態になります。
  const results = await Promise.allSettled(
    dependentIds.map(async (depId) => {
      const depPath = getTaskPath(teamName, depId);
      await withTaskFileLock(
        depPath,
        async () => {
          let raw: string;
          try {
            raw = await fs.readFile(depPath, 'utf-8');
          } catch (err) {
            if (isNodeError(err) && err.code === 'ENOENT') return;
            throw err;
          }
          const task = JSON.parse(raw) as SwarmTask;
          const before = task.blockedBy.length;
          task.blockedBy = task.blockedBy.filter((id) => id !== completedId);
          if (task.blockedBy.length === before) return;
          await atomicWriteJSON(depPath, task);
        },
        () => undefined,
      );
    }),
  );
  for (const r of results) {
    if (r.status === 'rejected') {
      debug.warn(`unblockDependents(${completedId}): ${r.reason}`);
    }
  }
  notifyTasksUpdated(teamName);
}

/**
 * Add a blocking relationship: `fromId` blocks `toId`.
 * Updates both task files.
 *
 * 日本語
 * fromId が toId をブロックする依存関係を追加します。両方のタスクファイルを更新します。
 */
export async function blockTask(
  teamName: string,
  fromId: string,
  toId: string,
): Promise<void> {
  // Sequential, not `Promise.all`: each `updateTask` takes a per-task
  // lock, so two concurrent `blockTask` calls over the same pair in
  // opposite directions — blockTask(A, B) and blockTask(B, A) — could
  // deadlock, call 1 holding A's lock waiting on B while call 2 holds B
  // waiting on A. Serialising the two writes removes the lock-ordering
  // hazard (and keeps the two edges from being half-written on failure).
  //
  // 日本語
  // 各 updateTask がタスクごとのロックを取るため、Promise.all を使わずに順に更新します。
  // 同じ二件を扱う処理が逆の順序でロックし、互いに待ち続けることを防ぎます。
  // 二つの書き込みを直列化すると、ロックの順序による
  // デッドロックを避けられ、失敗時に依存関係が片側だけ書かれることも防げます。
  await updateTask(teamName, fromId, { addBlocks: [toId] });
  await updateTask(teamName, toId, { addBlockedBy: [fromId] });
}

// ─── Claiming ───────────────────────────────────────────────
//
// 日本語
// タスクの引き受け

/**
 * Claim a pending task for an agent.
 * Sets owner and transitions to in_progress.
 * Returns the claimed task, or undefined if already claimed
 * or not found.
 *
 * 日本語
 * 未着手のタスクをエージェントに割り当てます。owner を設定して in_progress にします。引き受けたタスクを返し、すでに割り当て済みか見つからない場合は undefined を返します。
 */
export async function claimTask(
  teamName: string,
  taskId: string,
  agentId: string,
  opts?: { checkAgentBusy?: boolean; ownerName?: string },
): Promise<SwarmTask | undefined> {
  // When enforcing the one-task-per-agent invariant, serialize all of
  // this agent's claims so the busy-check below observes any claim that
  // a concurrent caller (scanIdleAgentsForTasks vs a message flush)
  // already committed for the same agent. Without this, both pass the
  // busy-check on different task files and the agent ends up owning two
  // in_progress tasks. Non-busy-checked claims have no such invariant
  // and skip the serialization.
  //
  // 日本語
  // 一件のエージェントにタスク一件だけを認める場合、そのエージェントへの引き受け処理を全て直列化します。
  // これにより、下の作業中かの判定は、同じエージェントへの割り当てを
  // 別の呼び出し元が先に確定したことを把握できます。scanIdleAgentsForTasks と
  // メッセージの送信処理が同時に走る場合などが該当します。直列化しなければ、
  // 異なるタスクファイルで両方の判定を通り、
  // 同じエージェントが二件の in_progress のタスクを持ちます。作業中かを確認しない引き受けはこの制限の対象外で、
  // 直列化を省きます。
  if (opts?.checkAgentBusy) {
    return getAgentClaimLock(agentId).runExclusive(() =>
      claimTaskLocked(teamName, taskId, agentId, opts, true),
    );
  }
  return claimTaskLocked(teamName, taskId, agentId, opts, false);
}

async function claimTaskLocked(
  teamName: string,
  taskId: string,
  agentId: string,
  opts: { checkAgentBusy?: boolean; ownerName?: string } | undefined,
  checkBusy: boolean,
): Promise<SwarmTask | undefined> {
  if (checkBusy) {
    const busy = await isAgentBusy(teamName, agentId);
    if (busy) return undefined;
  }

  const taskPath = getTaskPath(teamName, taskId);

  return withTaskFileLock(
    taskPath,
    async () => {
      let raw: string;
      try {
        raw = await fs.readFile(taskPath, 'utf-8');
      } catch (err) {
        // See updateTask: the file can vanish after lock acquisition
        // (resetTaskList / quarantine rename run without the lock).
        //
        // 日本語
        // updateTask と同じく、ロックの取得後にファイルが消える場合があります。
        // resetTaskList と隔離時の改名はタスクのロックを使わないためです。
        if (isNodeError(err) && err.code === 'ENOENT') return undefined;
        throw err;
      }
      const task = JSON.parse(raw) as SwarmTask;

      // Only claim pending tasks.
      //
      // 日本語
      // 未着手のタスクだけを引き受けます。
      if (task.status !== 'pending') return undefined;
      // Don't claim if already owned.
      //
      // 日本語
      // 所有者がいれば引き受けません。
      if (task.owner) return undefined;

      // Store the human-readable name as owner for consistency
      // with manual assignment via task_update (which uses bare
      // teammate names, not agentId "name@team" format).
      //
      // 日本語
      // owner には人が読める名前を保存し、task_update での手動割り当てと形式をそろえます。
      // 手動割り当てはチームメンバーの名前だけを使い、
      // name@team 形式の agentId は使いません。
      task.owner = opts?.ownerName ?? agentId;
      task.status = 'in_progress';

      await atomicWriteJSON(taskPath, task);

      notifyTasksUpdated(teamName);
      return task;
    },
    () => undefined,
  );
}

/**
 * Check if an agent already owns an in_progress task.
 * Matches both by agentId ("name@team") and bare name
 * for consistency with manual and auto-claimed ownership.
 *
 * 日本語
 * エージェントがすでに in_progress のタスクを持つか調べます。手動と自動の割り当ての両方に対応するため、name@team 形式の agentId と名前だけの両方で照合します。
 */
async function isAgentBusy(
  teamName: string,
  agentId: string,
): Promise<boolean> {
  const inProgress = await listTasks(teamName, {
    status: 'in_progress',
  });
  // Extract bare name from "name@team" format.
  //
  // 日本語
  // name@team 形式からチーム名を除いた名前を取得します。
  const bareName = agentId.split('@')[0]!;
  return inProgress.some((t) => t.owner === agentId || t.owner === bareName);
}

// ─── Agent-level operations ─────────────────────────────────
//
// 日本語
// エージェント単位の操作

/**
 * Atomically release one task owned by a terminating agent.
 * Re-reads under the per-task lock and gives up when the caller's
 * snapshot went stale: the leader may have reassigned the task to
 * another teammate, or the dying agent's final task_update
 * (completion) may have landed after the snapshot read. Releasing
 * in either case would clobber the newer write — yanking the task
 * from its new owner or resurrecting a completed task as pending.
 * Returns true when the task was reset to pending.
 *
 * 日本語
 * 終了するエージェントが所有する一件のタスクをアトミックに解放します。タスクのロック内で読み直し、呼び出し元のスナップショットが古ければ見送ります。リーダーが別のメンバーに割り当て直したか、終了直前のエージェントの最後の task_update（完了）がスナップショットの後に届いた可能性があります。どちらの場合も解放すると新しい書き込みを上書きし、新しい所有者からタスクを奪うか、完了済みのタスクを未着手に戻してしまいます。pending に戻した場合は true を返します。
 */
export async function releaseOwnedTask(
  teamName: string,
  taskId: string,
  expectedOwner: string,
): Promise<boolean> {
  const taskPath = getTaskPath(teamName, taskId);
  return withTaskFileLock(
    taskPath,
    async () => {
      let raw: string;
      try {
        raw = await fs.readFile(taskPath, 'utf-8');
      } catch (err) {
        // See updateTask: the file can vanish after lock acquisition
        // (resetTaskList / quarantine rename run without the lock).
        // Mirror deleteTask's in-lock guard.
        //
        // 日本語
        // updateTask と同じく、ロックの取得後にファイルが消える場合があります。
        // resetTaskList と隔離時の改名はタスクのロックを使わないためです。
        // deleteTask と同様に、ロック内で検査します。
        if (isNodeError(err) && err.code === 'ENOENT') return false;
        throw err;
      }
      const task = JSON.parse(raw) as SwarmTask;
      if (task.status !== 'in_progress') return false;
      if (task.owner !== expectedOwner) return false;
      task.owner = undefined;
      task.status = 'pending';
      await atomicWriteJSON(taskPath, task);
      return true;
    },
    () => false,
  );
}

/**
 * Unassign all tasks owned by an agent (set back to pending).
 * Used when an agent crashes or is shut down.
 *
 * 日本語
 * エージェントの全タスクの割り当てを解除し、pending に戻します。エージェントがクラッシュしたり停止したりした場合に使います。
 */
export async function unassignTeammateTasks(
  teamName: string,
  agentId: string,
): Promise<number> {
  // Match both "name@team" agentId format and bare name,
  // since auto-claim stores bare names while manual
  // assignment may use either format.
  //
  // 日本語
  // name@team 形式の agentId と、名前だけの両方に一致させます。
  // 自動割り当ては名前だけを保存し、
  // 手動割り当てはどちらの形式も使う場合があるためです。
  const bareName = agentId.split('@')[0]!;
  const inProgress = await listTasks(teamName, {
    status: 'in_progress',
  });
  const owned = inProgress.filter(
    (task) => task.owner === agentId || task.owner === bareName,
  );
  // allSettled (not all): if one task file is corrupt or its lock times
  // out, the remaining tasks must still be freed — otherwise a single bad
  // task strands every other task on the terminated teammate, and the
  // caller's re-scan (gated on this resolving) never fires.
  //
  // 日本語
  // 一件のタスクファイルが破損したり、ロックがタイムアウトしたりしても、
  // 残りのタスクを解放できるよう allSettled を使います。
  // 一件の異常でほかのタスクを終了済みのメンバーに割り当てたままにすると、
  // この処理の完了を待つ呼び出し元が再走査を行いません。
  const results = await Promise.allSettled(
    owned.map((task) => releaseOwnedTask(teamName, task.id, task.owner!)),
  );
  const failed = results.filter((r) => r.status === 'rejected');
  if (failed.length > 0) {
    debug.warn(
      `unassignTeammateTasks: ${failed.length}/${owned.length} task(s) failed to unassign for ${agentId}`,
    );
  }
  const released = results.filter(
    (r) => r.status === 'fulfilled' && r.value === true,
  ).length;
  if (released > 0) {
    notifyTasksUpdated(teamName);
  }
  return released;
}

/**
 * Get a summary of each agent's task status.
 *
 * 日本語
 * エージェントごとのタスク状態の概要を取得します。
 */
export async function getAgentStatuses(
  teamName: string,
): Promise<Map<string, { inProgress: number; completed: number }>> {
  const tasks = await listTasks(teamName);
  const statuses = new Map<string, { inProgress: number; completed: number }>();

  for (const task of tasks) {
    if (!task.owner) continue;
    const entry = statuses.get(task.owner) ?? {
      inProgress: 0,
      completed: 0,
    };
    if (task.status === 'in_progress') {
      entry.inProgress++;
    } else if (task.status === 'completed') {
      entry.completed++;
    }
    statuses.set(task.owner, entry);
  }

  return statuses;
}

// ─── Helpers ────────────────────────────────────────────────
//
// 日本語
// 補助関数

/** Get the next task ID by scanning existing files. （既存ファイルを走査し、次のタスク ID を取得します。） */
async function getNextTaskId(dir: string): Promise<string> {
  let entries: string[];
  try {
    entries = await fs.readdir(dir);
  } catch {
    return '1';
  }

  let maxId = 0;
  for (const entry of entries) {
    if (!entry.endsWith('.json')) continue;
    const num = parseInt(entry.replace('.json', ''), 10);
    if (!isNaN(num) && num > maxId) {
      maxId = num;
    }
  }
  return String(maxId + 1);
}
