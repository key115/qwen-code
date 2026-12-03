/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { lock } from 'proper-lockfile';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TaskStore } from './task-store.js';

// 【補足】このファイルの役割: TaskStore のテスト。
// TaskStore はエージェントが使う TODO タスク一覧（タスクの作成・更新・依存関係）を、
// <rootDir>/<タスクリスト ID>/<id>.json という 1 タスク 1 ファイルの形でディスクに永続化するクラス。
// 本体は src/config/config.ts で生成され、タスク系ツール（作成・更新・一覧）から使われる。
// 複数のエージェントやプロセスが同じタスク一覧を同時に操作しうるため、
//   - 一覧全体のロック（.lock: ID の採番や一括削除用）
//   - タスクごとのロック（.task-locks/: 同じタスクへの更新を直列化）
// を proper-lockfile（ファイルベースのロックライブラリ）で取り、整合性を保っている。
// テストの多くは「Promise で止めたゲート（gate）」を使い、片方の操作を途中で待たせて競合状態を再現する。

describe('TaskStore', () => {
  let rootDir: string;
  let store: TaskStore;

  beforeEach(async () => {
    rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'task-store-test-'));
    store = new TaskStore(rootDir, 'session-1');
  });

  afterEach(async () => {
    await fs.rm(rootDir, { recursive: true, force: true });
  });

  // 【補足】タスクの帰属情報（businessInfo: どのユーザーターン・どのモデルで作業したか）が保存され、
  // 別のターンで担当が変わったときに新しい帰属情報で上書き保存されること。利用量の集計などに使われる情報。
  it('persists attribution when a task is assigned to a new user turn', async () => {
    const businessInfo = {
      version: '1',
      id: 'first-turn',
      model_key: 'auto',
      product: 'cli',
    };
    const task = await store.createTask({
      subject: 'Work',
      description: 'test',
      businessInfo,
    });
    expect((await store.getTask(task.id))?.businessInfo).toEqual(businessInfo);
    await store.updateTask(task.id, {
      owner: 'worker',
      businessInfo: {
        ...businessInfo,
        id: 'second-turn',
        model_key: 'ultimate',
      },
    });
    expect((await store.getTask(task.id))?.businessInfo).toEqual({
      ...businessInfo,
      id: 'second-turn',
      model_key: 'ultimate',
    });
  });

  // 【補足】ID は 10 進数の連番で単調増加し、削除した ID を再利用しないこと。
  // 再利用すると、古い ID を覚えているエージェントが別のタスクを誤って更新してしまうため。
  it('allocates monotonic decimal IDs without reusing deleted IDs', async () => {
    const first = await store.createTask({
      subject: 'First',
      description: 'First task',
    });
    await store.deleteTask(first.id);
    const second = await store.createTask({
      subject: 'Second',
      description: 'Second task',
    });

    expect(first.id).toBe('1');
    expect(second.id).toBe('2');
  });

  // 【補足】ディレクトリに数字でない名前のファイル（invalid.json）があっても、採番が壊れないこと。
  // 数値変換に失敗して 'NaN.json' が作られたりせず、最大採番値は .highwatermark ファイル（"2\n"）に記録される。
  it('ignores non-decimal task files when allocating IDs', async () => {
    await fs.mkdir(store.taskListDir, { recursive: true });
    await fs.writeFile(
      path.join(store.taskListDir, 'invalid.json'),
      JSON.stringify({
        id: 'invalid',
        subject: 'Foreign task',
        description: '',
        status: 'pending',
        blocks: [],
        blockedBy: [],
      }),
    );

    const first = await store.createTask({
      subject: 'First generated task',
      description: '',
    });
    const second = await store.createTask({
      subject: 'Second generated task',
      description: '',
    });

    expect(first.id).toBe('1');
    expect(second.id).toBe('2');
    await expect(
      fs.stat(path.join(store.taskListDir, 'NaN.json')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(
      fs.readFile(path.join(store.taskListDir, '.highwatermark'), 'utf8'),
    ).resolves.toBe('2\n');
  });

  // 【補足】10 件を同時に（Promise.all で並行に）作成しても、ID が重複せず 1〜10 が 1 つずつ割り当てられること。
  // 作成処理がロックで直列化されていることの確認。sort((a, b) => +a - +b) は文字列 ID を数値として並べ替える。
  it('serializes concurrent creates', async () => {
    const tasks = await Promise.all(
      Array.from({ length: 10 }, (_, index) =>
        store.createTask({
          subject: `Task ${index}`,
          description: `Description ${index}`,
        }),
      ),
    );

    expect(tasks.map((task) => task.id).sort((a, b) => +a - +b)).toEqual([
      '1',
      '2',
      '3',
      '4',
      '5',
      '6',
      '7',
      '8',
      '9',
      '10',
    ]);
  });

  // 【補足】別プロセス相当（テスト側で直接 lock()）が一覧のロック（.lock）を持っている間は、
  // createTask が待たされ（50ms 後もまだ完了しない）、ロック解放後に完了すること。
  // ロックファイル自体は削除されずに残る（次回以降も同じファイルでロックを取るため）。
  // lease（リース）は「期限付きで更新し続けるロック」の意味で、proper-lockfile は定期的に更新して失効を防ぐ。
  it('coordinates writes through a renewable task list lease', async () => {
    await fs.mkdir(store.taskListDir, { recursive: true });
    const lockPath = path.join(store.taskListDir, '.lock');
    await fs.writeFile(lockPath, '', { mode: 0o600 });
    const releaseExternalLock = await lock(lockPath);
    let creationSettled = false;
    const creation = store
      .createTask({
        subject: 'Wait for lease',
        description: '',
      })
      .finally(() => {
        creationSettled = true;
      });

    try {
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(creationSettled).toBe(false);
    } finally {
      await releaseExternalLock();
    }

    await expect(creation).resolves.toMatchObject({ id: '1' });
    await expect(fs.stat(lockPath)).resolves.toBeDefined();
  });

  // 【補足】同じタスクへの更新は、別の TaskStore インスタンス（別のエージェントを想定）からでも直列化されること。
  // 手順:
  //   1. store で withTaskMutation を開始し、ゲートで途中停止させる（タスクのロックを保持したまま）。
  //   2. peerStore から同じタスクの subject を更新 → ロック待ちで完了しない。
  //   3. ゲートを開くと 1 つ目が status を in_progress にして完了し、その後 2 つ目が適用される。
  //   4. 2 つ目の結果は subject 更新と 1 つ目の status 変更の両方を含む（後勝ちで消えない＝更新が失われない）。
  it('serializes mutations of the same task across store instances', async () => {
    const task = await store.createTask({
      subject: 'Original subject',
      description: '',
    });
    const peerStore = new TaskStore(rootDir, 'session-1');
    let releaseFirstMutation: (() => void) | undefined;
    const firstMutationGate = new Promise<void>((resolve) => {
      releaseFirstMutation = resolve;
    });
    let markFirstMutationStarted: (() => void) | undefined;
    const firstMutationStarted = new Promise<void>((resolve) => {
      markFirstMutationStarted = resolve;
    });
    const firstMutation = store.withTaskMutation(
      task.id,
      async (mutation) => {
        markFirstMutationStarted?.();
        await firstMutationGate;
        return mutation.updateTask({ status: 'in_progress' });
      },
    );
    await firstMutationStarted;

    let secondMutationSettled = false;
    const secondMutation = peerStore
      .updateTask(task.id, { subject: 'Updated subject' })
      .finally(() => {
        secondMutationSettled = true;
      });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(secondMutationSettled).toBe(false);

    releaseFirstMutation?.();
    await expect(firstMutation).resolves.toMatchObject({
      status: 'in_progress',
    });
    await expect(secondMutation).resolves.toMatchObject({
      subject: 'Updated subject',
      status: 'in_progress',
    });
  });

  // 【補足】ロックはタスク単位なので、あるタスクのロック保持中でも別のタスクは待たずに更新できること（並行性の確保）。
  it('allows different tasks to mutate while one task lease is held', async () => {
    const first = await store.createTask({
      subject: 'First',
      description: '',
    });
    const second = await store.createTask({
      subject: 'Second',
      description: '',
    });
    let releaseFirstMutation: (() => void) | undefined;
    const firstMutationGate = new Promise<void>((resolve) => {
      releaseFirstMutation = resolve;
    });
    let markFirstMutationStarted: (() => void) | undefined;
    const firstMutationStarted = new Promise<void>((resolve) => {
      markFirstMutationStarted = resolve;
    });
    const firstMutation = store.withTaskMutation(first.id, async () => {
      markFirstMutationStarted?.();
      await firstMutationGate;
    });
    await firstMutationStarted;

    await expect(
      store.updateTask(second.id, { status: 'in_progress' }),
    ).resolves.toMatchObject({ status: 'in_progress' });

    releaseFirstMutation?.();
    await firstMutation;
  });

  // 【補足】ロック待ちの最中に AbortSignal で中断されたら、待つのをやめて AbortError で reject し、
  // 更新処理（コールバック）自体は一度も実行しないこと（実行されると 'Aborted mutation must not start' で失敗する）。
  it('stops waiting for a task lease when the operation is aborted', async () => {
    const task = await store.createTask({
      subject: 'Abort waiting mutation',
      description: '',
    });
    let releaseFirstMutation: (() => void) | undefined;
    const firstMutationGate = new Promise<void>((resolve) => {
      releaseFirstMutation = resolve;
    });
    let markFirstMutationStarted: (() => void) | undefined;
    const firstMutationStarted = new Promise<void>((resolve) => {
      markFirstMutationStarted = resolve;
    });
    const firstMutation = store.withTaskMutation(task.id, async () => {
      markFirstMutationStarted?.();
      await firstMutationGate;
    });
    await firstMutationStarted;

    const controller = new AbortController();
    const waitingMutation = store.withTaskMutation(
      task.id,
      async () => {
        throw new Error('Aborted mutation must not start');
      },
      controller.signal,
    );
    controller.abort();

    await expect(waitingMutation).rejects.toMatchObject({
      name: 'AbortError',
    });
    releaseFirstMutation?.();
    await firstMutation;
  });

  // 【補足】依存関係は双方向に保存されること: A.blocks に B を足すと、B.blockedBy にも A が入る。
  // また、ブロックしている側のタスクを削除すると、相手側の参照（blockedBy）からも取り除かれること。
  it('persists dependencies in both directions and removes references', async () => {
    const blocker = await store.createTask({
      subject: 'Blocker',
      description: '',
    });
    const blocked = await store.createTask({
      subject: 'Blocked',
      description: '',
    });

    await store.updateTask(blocker.id, { addBlocks: [blocked.id] });
    expect(await store.getTask(blocker.id)).toMatchObject({
      blocks: [blocked.id],
    });
    expect(await store.getTask(blocked.id)).toMatchObject({
      blockedBy: [blocker.id],
    });

    await store.deleteTask(blocker.id);
    expect(await store.getTask(blocked.id)).toMatchObject({ blockedBy: [] });
  });

  // 【補足】metadata の更新は丸ごと置き換えではなくマージ（統合）で、値に null を指定したキーは削除されること。
  it('merges metadata and deletes keys assigned null', async () => {
    const task = await store.createTask({
      subject: 'Metadata',
      description: '',
      metadata: { keep: true, remove: true },
    });

    const updated = await store.updateTask(task.id, {
      metadata: { remove: null, add: 'value' },
    });

    expect(updated?.metadata).toEqual({ keep: true, add: 'value' });
  });

  // 【補足】作成・更新のたびに、同一プロセス内の購読者へ変更通知（create / update と対象 ID）が届くこと。
  // UI のタスク一覧表示を更新するために使われる。onDidChange の戻り値は購読解除用の関数。
  it('emits process-local change notifications', async () => {
    const listener = vi.fn();
    const dispose = store.onDidChange(listener);
    const task = await store.createTask({ subject: 'Signal', description: '' });
    await store.updateTask(task.id, { status: 'in_progress' });
    dispose();

    expect(listener).toHaveBeenNthCalledWith(1, {
      taskListId: 'session-1',
      operation: 'create',
      taskId: '1',
    });
    expect(listener).toHaveBeenNthCalledWith(2, {
      taskListId: 'session-1',
      operation: 'update',
      taskId: '1',
    });
  });

  // 【補足】空文字列や空の metadata オブジェクトも「値なし」として捨てずに、そのまま保存されること
  // （falsy な値を未設定扱いにしてしまうバグの防止）。
  it('persists empty strings and an empty metadata object', async () => {
    const task = await store.createTask({
      subject: '',
      description: '',
      activeForm: '',
      metadata: { remove: true },
    });
    const updated = await store.updateTask(task.id, {
      owner: '',
      metadata: { remove: null },
    });

    expect(updated).toMatchObject({
      subject: '',
      activeForm: '',
      owner: '',
      metadata: {},
    });
  });

  // 【補足】owner に null を指定すると担当者の割り当てを解除し、フィールド自体が無くなる（メモリ上もディスク上も）こと。
  it('removes the owner field when owner is null', async () => {
    const task = await store.createTask({
      subject: 'Reassignable task',
      description: '',
    });
    await store.updateTask(task.id, { owner: 'reviewer' });

    const updated = await store.updateTask(task.id, { owner: null });

    expect(updated).not.toHaveProperty('owner');
    expect(await store.getTask(task.id)).not.toHaveProperty('owner');
  });

  // 【補足】存在しないタスク ID への依存追加はエラーにせず、黙って無視されること（片側だけの壊れた参照を作らない）。
  it('ignores dependency updates that reference a missing task', async () => {
    const task = await store.createTask({
      subject: 'Existing',
      description: '',
    });

    await expect(
      store.updateTask(task.id, {
        addBlocks: ['999'],
        addBlockedBy: ['998'],
      }),
    ).resolves.toMatchObject({ blocks: [], blockedBy: [] });
  });

  // 【補足】clearCompletedTasks() は「全タスクが完了しているときだけ」一覧をまとめて消す（戻り値は削除件数）こと。
  // 1 件でも未完了があれば何も消さず 0 を返す。完了済みだけを部分的に消すのではない点に注意。
  it('clears tasks only when every persisted task is completed', async () => {
    const completed = await store.createTask({
      subject: 'Completed',
      description: '',
    });
    const pending = await store.createTask({
      subject: 'Pending',
      description: '',
    });
    await store.updateTask(completed.id, { status: 'completed' });

    await expect(store.clearCompletedTasks()).resolves.toBe(0);
    await expect(store.getTask(completed.id)).resolves.toMatchObject({
      status: 'completed',
    });

    await store.updateTask(pending.id, { status: 'completed' });
    await expect(store.clearCompletedTasks()).resolves.toBe(2);
    await expect(store.listTasks()).resolves.toEqual([]);
  });

  // 【補足】一括削除は、進行中のタスク更新が終わるまで待つこと。
  // シナリオ: 完了済みタスクを「未完了に戻す」更新が途中で止まっている間に一括削除を開始 → 削除は待たされる →
  // 更新が完了して pending に戻る → 削除処理は「全完了ではない」と判断して 0 件で終わり、タスクは残る。
  // 待たずに削除すると、直前に再開されたタスクを消してしまう競合状態（race condition）になる。
  it('waits for an active task mutation before clearing completed tasks', async () => {
    const task = await store.createTask({
      subject: 'Reopen completed task',
      description: '',
    });
    await store.updateTask(task.id, { status: 'completed' });
    let releaseMutation: (() => void) | undefined;
    const mutationGate = new Promise<void>((resolve) => {
      releaseMutation = resolve;
    });
    let markMutationStarted: (() => void) | undefined;
    const mutationStarted = new Promise<void>((resolve) => {
      markMutationStarted = resolve;
    });
    const mutation = store.withTaskMutation(task.id, async (context) => {
      expect(await context.getTask()).toMatchObject({ status: 'completed' });
      markMutationStarted?.();
      await mutationGate;
      return context.updateTask({ status: 'pending' });
    });
    await mutationStarted;

    let cleanupSettled = false;
    const cleanup = store.clearCompletedTasks().finally(() => {
      cleanupSettled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(cleanupSettled).toBe(false);

    releaseMutation?.();
    await expect(mutation).resolves.toMatchObject({ status: 'pending' });
    await expect(cleanup).resolves.toBe(0);
    await expect(store.getTask(task.id)).resolves.toMatchObject({
      status: 'pending',
    });
  });

  // 【補足】一括削除がロックを順に取得している間に、新しい未完了タスクが作られた場合は削除を中止すること。
  // 削除前にタスク集合を再確認し、集合が変わっていれば 0 件で終える。完了済みタスクも新タスクも残る。
  it('does not clear a task set that changes while leases are acquired', async () => {
    const completed = await store.createTask({
      subject: 'Completed task',
      description: '',
    });
    await store.updateTask(completed.id, { status: 'completed' });
    let releaseMutation: (() => void) | undefined;
    const mutationGate = new Promise<void>((resolve) => {
      releaseMutation = resolve;
    });
    let markMutationStarted: (() => void) | undefined;
    const mutationStarted = new Promise<void>((resolve) => {
      markMutationStarted = resolve;
    });
    const mutation = store.withTaskMutation(completed.id, async () => {
      markMutationStarted?.();
      await mutationGate;
    });
    await mutationStarted;

    let cleanupSettled = false;
    const cleanup = store.clearCompletedTasks().finally(() => {
      cleanupSettled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(cleanupSettled).toBe(false);

    const pending = await store.createTask({
      subject: 'New pending task',
      description: '',
    });
    releaseMutation?.();

    await mutation;
    await expect(cleanup).resolves.toBe(0);
    await expect(store.getTask(completed.id)).resolves.toMatchObject({
      status: 'completed',
    });
    await expect(store.getTask(pending.id)).resolves.toMatchObject({
      status: 'pending',
    });
  });
});
