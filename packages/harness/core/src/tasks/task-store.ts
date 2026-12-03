/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { watch, type Dirent, type FSWatcher } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { lock } from 'proper-lockfile';
import { ZodError } from 'zod';
import { isNodeError } from '../utils/errors.js';
import { sanitizeTaskPathSegment } from './task-list-id.js';
import {
  TaskListItemSchema,
  type CreateTaskInput,
  type TaskListChange,
  type TaskListItem,
  type UpdateTaskInput,
} from './task-list-types.js';

// 【補足】このファイルの役割:
// タスクリスト（task-list-types.ts の TaskListItem）をディスク上の JSON ファイルとして永続化するストア TaskStore を提供する。
// ディレクトリ構成（<tasksRootDir>/<taskListId>/ 配下）:
//   - <id>.json        : タスク 1 件分（id は 1, 2, 3… の 10 進数）
//   - .lock            : タスクリスト全体のロック用ファイル（proper-lockfile で排他）
//   - .task-locks/<id>.lease : タスク単位のロック用ファイル
//   - .highwatermark   : これまでに払い出した最大 ID（削除後も ID を再利用しないため）
// 複数プロセス（チームメイトの別プロセス等）から同時に読み書きされうるため、ファイルロックと
// アトミック書き込み（一時ファイル → rename）で整合性を保っている。
// インスタンス生成: packages/harness/core/src/config/config.ts。
// 利用者: packages/harness/core/src/tools/taskTools.ts、packages/harness/core/src/agents/teams/agent-team-task-coordination.ts。

// 【補足】同一プロセス内の変更通知用イベントバス。イベント名にはタスクリストのディレクトリパスを使い、
// 同じタスクリストを指す複数の TaskStore インスタンス間でも変更を共有できるようにしている（モジュールレベルで共有）。
// setMaxListeners(100) は「リスナー過多」警告（既定 10 件）が出ないよう上限を引き上げている。
const storesChanged = new EventEmitter();
storesChanged.setMaxListeners(100);

/** True for a persisted task file (`<id>.json`), excluding dotfiles. （永続化されたタスクファイル（`<id>.json`）なら true。ドットで始まるファイルは除外） */
function isTaskFileEntry(entry: Dirent): boolean {
  return (
    entry.isFile() &&
    entry.name.endsWith('.json') &&
    !entry.name.startsWith('.')
  );
}

// 【補足】先頭が 0 でない 10 進数の文字列だけを数値 ID として認める（"01" や "abc" は undefined）。
// Number.isSafeInteger で、精度が落ちるほど大きな数も除外する。
function parseDecimalTaskId(value: string): number | undefined {
  if (!/^[1-9]\d*$/.test(value)) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

// 【補足】ロックパスの文字列順で並べるための比較関数。複数タスクのロックを常に同じ順序で取得することで、
// 2 つの処理が互いに相手のロックを待ち合うデッドロックを防ぐ（withTaskLocks で使用）。
// 引数の `[left]` はタプルの分割代入で、[パス, タスク ID] の先頭要素だけを取り出している。
function compareLockPaths(
  [left]: readonly [string, string],
  [right]: readonly [string, string],
): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

// 【補足】withTaskMutation() のコールバックに渡される操作セット。タスク単位のロックを保持したまま
// 「読んで → 判断して → 更新/削除」を一続きで行える（読み取りと書き込みの間に他プロセスが割り込まない）。
export interface TaskMutationContext {
  getTask(): Promise<TaskListItem | null>;
  updateTask(updates: UpdateTaskInput): Promise<TaskListItem | null>;
  deleteTask(): Promise<boolean>;
}

export class TaskStore {
  readonly taskListDir: string;
  private readonly lockPath: string;
  private readonly taskLocksDir: string;
  private readonly highWatermarkPath: string;

  // 【補足】`readonly taskListId` はパラメータプロパティ（宣言と代入を兼ねる TS 構文）。
  // taskListId は task-list-id.ts の resolveTaskListId() で決まった、既にサニタイズ済みの値が渡される想定。
  constructor(
    tasksRootDir: string,
    readonly taskListId: string,
  ) {
    this.taskListDir = path.join(tasksRootDir, taskListId);
    this.lockPath = path.join(this.taskListDir, '.lock');
    this.taskLocksDir = path.join(this.taskListDir, '.task-locks');
    this.highWatermarkPath = path.join(this.taskListDir, '.highwatermark');
  }

  // 【補足】ディレクトリを（無ければ）作成する。mode 0o700 は所有者のみ読み書き・実行可能（他ユーザーから隠す）。
  private async ensureDirectory(): Promise<void> {
    await fs.mkdir(this.taskListDir, { recursive: true, mode: 0o700 });
  }

  private taskPath(taskId: string): string {
    return path.join(this.taskListDir, `${sanitizeTaskPathSegment(taskId)}.json`);
  }

  private taskLockPath(taskId: string): string {
    return path.join(
      this.taskLocksDir,
      `${sanitizeTaskPathSegment(taskId)}.lease`,
    );
  }

  // 【補足】タスクリスト全体のロックを取る。proper-lockfile は対象ファイルが存在する必要があるため、
  // flag 'a'（追記モード）で空書き込みして「無ければ作る、あれば中身を変えない」を実現している。
  // 取得できなければ 5〜100ms 間隔で最大 30 回再試行する。戻り値はロック解放関数。
  private async acquireLock(): Promise<() => Promise<void>> {
    await this.ensureDirectory();
    await fs.writeFile(this.lockPath, '', { flag: 'a', mode: 0o600 });
    return lock(this.lockPath, {
      retries: {
        retries: 30,
        minTimeout: 5,
        maxTimeout: 100,
      },
    });
  }

  // 【補足】全体ロックを取って operation を実行し、成功・失敗に関わらず必ず解放する（Java の try-finally と同じ）。
  private async withLock<T>(operation: () => Promise<T>): Promise<T> {
    const release = await this.acquireLock();
    try {
      return await operation();
    } finally {
      await release();
    }
  }

  // 【補足】タスク単位のロックを取る。他者が保持中（ELOCKED）なら 25ms 待って再試行し、取れるまで無限に繰り返す
  // （`for (;;)` は無限ループ）。signal が中断されたら throwIfAborted() で例外を投げてループを抜ける。
  private async acquireTaskLock(
    taskId: string,
    signal?: AbortSignal,
  ): Promise<() => Promise<void>> {
    await fs.mkdir(this.taskLocksDir, { recursive: true, mode: 0o700 });
    const lockPath = this.taskLockPath(taskId);
    await fs.writeFile(lockPath, '', { flag: 'a', mode: 0o600 });

    for (;;) {
      signal?.throwIfAborted();
      try {
        return await lock(lockPath);
      } catch (error) {
        if (!isNodeError(error) || error.code !== 'ELOCKED') throw error;
      }
      await delay(25, undefined, signal ? { signal } : undefined);
    }
  }

  // 【補足】取得と逆の順序ですべてのロックを解放する。途中で失敗しても残りの解放は続け、最後に最初のエラーだけを投げる。
  private async releaseTaskLocks(
    releases: Array<() => Promise<void>>,
  ): Promise<void> {
    const releaseErrors: unknown[] = [];
    for (const release of releases.reverse()) {
      try {
        await release();
      } catch (error) {
        releaseErrors.push(error);
      }
    }
    if (releaseErrors.length > 0) throw releaseErrors[0];
  }

  // 【補足】複数タスクのロックを取ってから operation を実行する。処理の流れ:
  //   1. Map を使ってロックパスの重複を除き、パスの辞書順に並べる（デッドロック防止）
  //   2. 順番にロックを取得（途中で失敗しても finally で取れた分は解放される）
  //   3. operation を実行し、最後にすべて解放
  private async withTaskLocks<T>(
    taskIds: readonly string[],
    operation: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    const orderedLocks = [
      ...new Map(
        taskIds.map((taskId) => [this.taskLockPath(taskId), taskId]),
      ).entries(),
    ].sort(compareLockPaths);
    const releases: Array<() => Promise<void>> = [];
    try {
      for (const [, taskId] of orderedLocks) {
        releases.push(await this.acquireTaskLock(taskId, signal));
      }
      return await operation();
    } finally {
      await this.releaseTaskLocks(releases);
    }
  }

  // 【補足】1 つのタスクにロックを掛けた状態で、取得・更新・削除をまとめて行うための公開 API。
  // 例: agent-team-task-coordination.ts で「未割り当てなら自分を owner にする」（claim）処理に使い、
  // 複数のチームメイトが同じタスクを同時に取ってしまうのを防ぐ。
  async withTaskMutation<T>(
    taskId: string,
    operation: (context: TaskMutationContext) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    return this.withTaskLocks(
      [taskId],
      () =>
        operation({
          getTask: () => this.getTask(taskId),
          updateTask: (updates) =>
            this.updateTaskWithinMutation(taskId, updates),
          deleteTask: () => this.deleteTaskWithinMutation(taskId),
        }),
      signal,
    );
  }

  // 【補足】アトミックなファイル書き込み: 一意な名前の一時ファイルに書いてから rename で置き換える。
  // rename は同一ファイルシステム上では原子的なので、読み手が書きかけのファイルを見ることがない。
  // finally の unlink は、rename 失敗時に一時ファイルを残さないための後始末（成功時はファイルが無いので失敗を無視）。
  private async writeFileAtomic(
    filePath: string,
    content: string,
  ): Promise<void> {
    await this.ensureDirectory();
    const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await fs.writeFile(tempPath, content, { encoding: 'utf8', mode: 0o600 });
      await fs.rename(tempPath, filePath);
    } finally {
      await fs.unlink(tempPath).catch(() => {});
    }
  }

  // 【補足】スキーマで検証してから整形済み JSON として保存する。不正なデータはここで例外になり、ディスクに書かれない。
  private async writeTask(task: TaskListItem): Promise<void> {
    const validated = TaskListItemSchema.parse(task);
    await this.writeFileAtomic(
      this.taskPath(validated.id),
      `${JSON.stringify(validated, null, 2)}\n`,
    );
  }

  // 【補足】同一プロセス内のリスナーへ変更を通知する。Omit<T, K> は型 T から K を除いた型（taskListId はここで補う）。
  // `satisfies TaskListChange` で、オブジェクトが TaskListChange の形を満たすことをコンパイル時に確認している。
  private emitChange(change: Omit<TaskListChange, 'taskListId'>): void {
    storesChanged.emit(this.taskListDir, {
      ...change,
      taskListId: this.taskListId,
    } satisfies TaskListChange);
  }

  // 【補足】同一プロセス内の変更を購読する。戻り値は購読解除関数。
  onDidChange(listener: (change: TaskListChange) => void): () => void {
    storesChanged.on(this.taskListDir, listener);
    return () => storesChanged.off(this.taskListDir, listener);
  }

  // 【補足】ディレクトリをファイルシステムレベルで監視する（別プロセスによる変更も検知できる）。
  // persistent: false で、監視がプロセス終了を妨げないようにしている。監視開始に失敗した環境では何もしない関数を返す。
  // 戻り値は監視停止関数。
  async watch(onChange: () => void): Promise<() => void> {
    await this.ensureDirectory();
    let watcher: FSWatcher | undefined;
    try {
      watcher = watch(this.taskListDir, { persistent: false }, () => {
        onChange();
      });
    } catch {
      return () => {};
    }
    return () => watcher?.close();
  }

  // 【補足】タスクを 1 件読む。ファイルが無い（ENOENT）、JSON が壊れている（SyntaxError）、
  // スキーマに合わない（ZodError）場合は null を返し、それ以外の I/O エラーは呼び出し元に投げる。
  async getTask(taskId: string): Promise<TaskListItem | null> {
    try {
      const content = await fs.readFile(this.taskPath(taskId), 'utf8');
      return TaskListItemSchema.parse(JSON.parse(content));
    } catch (error) {
      if (isNodeError(error) && error.code === 'ENOENT') return null;
      if (error instanceof SyntaxError || error instanceof ZodError) return null;
      throw error;
    }
  }

  // 【補足】全タスクを ID の数値順に読む。ファイル名から ".json"（5 文字）を除いて ID にし、
  // Promise.all で並列に読み込んだ後、読めなかったもの（null）を型ガード付き filter で除く。
  async listTasks(): Promise<TaskListItem[]> {
    await this.ensureDirectory();
    const entries = await fs.readdir(this.taskListDir, { withFileTypes: true });
    const ids = entries
      .filter(isTaskFileEntry)
      .map((entry) => entry.name.slice(0, -5))
      .sort((left, right) => Number(left) - Number(right));
    const tasks = await Promise.all(ids.map((id) => this.getTask(id)));
    return tasks.filter((task): task is TaskListItem => task !== null);
  }

  // 【補足】ディレクトリ内の実ファイルから、最大の数値 ID を調べる（無ければ 0）。
  private async observeHighestAllocatedId(): Promise<number> {
    const entries = await fs.readdir(this.taskListDir, {
      withFileTypes: true,
    });
    return entries.reduce((maximum, entry) => {
      if (!isTaskFileEntry(entry)) return maximum;
      const observed = parseDecimalTaskId(entry.name.slice(0, -5));
      return observed === undefined ? maximum : Math.max(maximum, observed);
    }, 0);
  }

  // 【補足】新しいタスク ID を払い出す（全体ロック内から呼ばれる前提）。
  // .highwatermark に記録された値と、実ファイルの最大 ID の大きい方 + 1 を採用する。
  // 実ファイルも見るのは、.highwatermark が無い・古い場合でも ID の衝突を避けるため。
  // .highwatermark があるので、最新のタスクを削除しても同じ ID は再利用されない。
  private async allocateId(): Promise<string> {
    const persisted = await fs
      .readFile(this.highWatermarkPath, 'utf8')
      .then((value) => Number.parseInt(value.trim(), 10))
      .catch((error: unknown) => {
        if (isNodeError(error) && error.code === 'ENOENT') return 0;
        throw error;
      });
    const observed = await this.observeHighestAllocatedId();
    const nextId =
      Math.max(Number.isFinite(persisted) ? persisted : 0, observed) + 1;
    await this.writeFileAtomic(this.highWatermarkPath, `${nextId}\n`);
    return String(nextId);
  }

  // 【補足】タスクを作成する。全体ロック内で ID 採番と書き込みを行い、状態は 'pending'、依存関係は空で初期化する。
  // 任意フィールドは値があるときだけ含める（`...(条件 ? {...} : {})` の条件付きスプレッド）。
  async createTask(input: CreateTaskInput): Promise<TaskListItem> {
    const task = await this.withLock(async () => {
      const id = await this.allocateId();
      const created: TaskListItem = {
        id,
        ...(input.businessInfo
          ? { businessInfo: { ...input.businessInfo } }
          : {}),
        subject: input.subject,
        description: input.description,
        ...(input.activeForm !== undefined
          ? { activeForm: input.activeForm }
          : {}),
        status: 'pending',
        blocks: [],
        blockedBy: [],
        ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
      };
      await this.writeTask(created);
      return created;
    });
    this.emitChange({ operation: 'create', taskId: task.id });
    return task;
  }

  // 【補足】メタデータの部分更新。値が null のキーは削除、それ以外は上書き/追加する。
  private mergeMetadata(
    current: Record<string, unknown> | undefined,
    updates: Record<string, unknown>,
  ): Record<string, unknown> {
    const merged = { ...current };
    for (const [key, value] of Object.entries(updates)) {
      if (value === null) delete merged[key];
      else merged[key] = value;
    }
    return merged;
  }

  async updateTask(
    taskId: string,
    updates: UpdateTaskInput,
  ): Promise<TaskListItem | null> {
    return this.withTaskMutation(taskId, (mutation) =>
      mutation.updateTask(updates),
    );
  }

  // 【補足】タスク単位ロックの内側で呼ばれる更新処理（さらに全体ロックも取る）。処理の流れ:
  //   1. 現在のタスクを読む（無ければ例外）。status が 'deleted' なら削除して null を返す
  //   2. 指定されたフィールドだけを上書きした next を作る（owner: null は担当者を外す）
  //   3. addBlocks / addBlockedBy のうち、実在するタスク ID だけを依存関係に追加（重複は Set で除去）
  //   4. 自分を保存し、相手側のタスクにも逆向きの依存関係（blockedBy / blocks）を書き込んで双方向に保つ
  //   5. ロック解放後に update または delete の変更通知を出す
  private async updateTaskWithinMutation(
    taskId: string,
    updates: UpdateTaskInput,
  ): Promise<TaskListItem | null> {
    const updated = await this.withLock(async () => {
      const current = await this.getTask(taskId);
      if (!current) throw new Error(`Task ${taskId} not found`);
      if (updates.status === 'deleted') {
        await this.deleteTaskLocked(current);
        return null;
      }

      const next: TaskListItem = {
        ...current,
        ...(updates.businessInfo
          ? { businessInfo: { ...updates.businessInfo } }
          : {}),
        ...(updates.subject !== undefined ? { subject: updates.subject } : {}),
        ...(updates.description !== undefined
          ? { description: updates.description }
          : {}),
        ...(updates.activeForm !== undefined
          ? { activeForm: updates.activeForm }
          : {}),
        ...(updates.status !== undefined ? { status: updates.status } : {}),
        ...(updates.owner !== undefined && updates.owner !== null
          ? { owner: updates.owner }
          : {}),
        ...(updates.metadata !== undefined
          ? { metadata: this.mergeMetadata(current.metadata, updates.metadata) }
          : {}),
      };
      if (updates.owner === null) {
        delete next.owner;
      }

      const addBlocks = [...new Set(updates.addBlocks ?? [])];
      const addBlockedBy = [...new Set(updates.addBlockedBy ?? [])];
      const relatedIds = [...new Set([...addBlocks, ...addBlockedBy])];
      const related = new Map<string, TaskListItem>();
      for (const relatedId of relatedIds) {
        const relatedTask = await this.getTask(relatedId);
        if (relatedTask) related.set(relatedId, relatedTask);
      }

      next.blocks = [
        ...new Set([
          ...next.blocks,
          ...addBlocks.filter((id) => related.has(id)),
        ]),
      ];
      next.blockedBy = [
        ...new Set([
          ...next.blockedBy,
          ...addBlockedBy.filter((id) => related.has(id)),
        ]),
      ];
      await this.writeTask(next);

      for (const blockedId of addBlocks) {
        const blocked = related.get(blockedId);
        if (!blocked) continue;
        blocked.blockedBy = [...new Set([...blocked.blockedBy, taskId])];
        await this.writeTask(blocked);
      }
      for (const blockerId of addBlockedBy) {
        const blocker = related.get(blockerId);
        if (!blocker) continue;
        blocker.blocks = [...new Set([...blocker.blocks, taskId])];
        await this.writeTask(blocker);
      }
      return TaskListItemSchema.parse(next);
    });
    this.emitChange({
      operation: updated ? 'update' : 'delete',
      taskId,
    });
    return updated;
  }

  // 【補足】（ロック取得済みの前提で）タスクを削除する。先に関連タスクの blocks / blockedBy から自分の ID を取り除き、
  // 依存関係に削除済み ID が残らないようにしてからファイルを消す。
  private async deleteTaskLocked(task: TaskListItem): Promise<void> {
    const relatedIds = [...new Set([...task.blocks, ...task.blockedBy])];
    for (const relatedId of relatedIds) {
      const related = await this.getTask(relatedId);
      if (!related) continue;
      related.blocks = related.blocks.filter((id) => id !== task.id);
      related.blockedBy = related.blockedBy.filter((id) => id !== task.id);
      await this.writeTask(related);
    }
    await fs.unlink(this.taskPath(task.id));
  }

  async deleteTask(taskId: string): Promise<boolean> {
    return this.withTaskMutation(taskId, (mutation) => mutation.deleteTask());
  }

  private async deleteTaskWithinMutation(taskId: string): Promise<boolean> {
    const deleted = await this.withLock(async () => {
      const task = await this.getTask(taskId);
      if (!task) return false;
      await this.deleteTaskLocked(task);
      return true;
    });
    if (deleted) this.emitChange({ operation: 'delete', taskId });
    return deleted;
  }

  // 【補足】タスクが「すべて completed」のときだけ、全タスクをまとめて削除する（1 件でも未完了があれば何もしない）。
  // 処理の流れ:
  //   1. ロック無しで一覧を読み、条件を満たさなければ 0 を返す（早期判定）
  //   2. 候補全件のタスク単位ロック → 全体ロックを取り、一覧を読み直して条件を再確認する
  //      （1 と 2 の間に他プロセスがタスクを追加・変更した可能性があるため。いわゆる二重チェック）
  //   3. 条件が変わっていなければ全件削除し、削除件数を返す
  async clearCompletedTasks(): Promise<number> {
    const candidates = await this.listTasks();
    if (
      candidates.length === 0 ||
      candidates.some((task) => task.status !== 'completed')
    ) {
      return 0;
    }
    const candidateIds = new Set(candidates.map((task) => task.id));
    const deletedIds = await this.withTaskLocks(
      [...candidateIds],
      () =>
        this.withLock(async () => {
          const tasks = await this.listTasks();
          if (
            tasks.length !== candidateIds.size ||
            tasks.some(
              (task) =>
                task.status !== 'completed' || !candidateIds.has(task.id),
            )
          ) {
            return [];
          }
          for (const task of tasks) await this.deleteTaskLocked(task);
          return tasks.map((task) => task.id);
        }),
    );
    if (deletedIds.length > 0) this.emitChange({ operation: 'clear' });
    return deletedIds.length;
  }
}
