// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ManagedAgentProvider,
  ManagedTask,
  ManagedTaskCancelOperation,
} from './managed-agent-provider';
import { JavaManagedAgentHttpError } from './java-managed-agent-client';
import { task, taskOperation } from './managed-task.test-fixtures';
import { useManagedTaskCancel } from './use-managed-task-cancel';

// 【補足】このファイルの役割: ./use-managed-task-cancel.ts の useManagedTaskCancel フック（バックグラウンド
// タスクの停止要求）を jsdom 上で検証する。停止は次の 3 段階で進むため、各段階の失敗・中断・再開をテストする:
// 1. 送信前に「停止したい」という意図（intent: 冪等キー付き）を sessionStorage に保存する。
// 2. cancel.submit（POST）→ 必要なら cancel.query でオペレーションが completed（受理）になるまで照会する。
// 3. 受理後、タスク本体が終了状態（settledAt あり）になるまで待つ（tasks.get または snapshots 経由）。
// 応答が失われた（ネットワークエラー等）場合は「unconfirmed」とし、自動再送はせずユーザーの resume を待つ。
// モック provider の tasks.get / cancel.submit / cancel.query と、共有フィクスチャ
// ./managed-task.test-fixtures.ts の task（実行中タスク）/ taskOperation（受理済み操作）を使う。
// 実際の呼び出し元は ManagedSessionsPage.tsx で、結果は ManagedTaskPanel.tsx の停止ボタンに渡される。
describe('useManagedTaskCancel', () => {
  let root: Root;
  let provider: ManagedAgentProvider;
  let current: ReturnType<typeof useManagedTaskCancel>;
  let sessionId: string;
  let snapshots: ManagedTask[];
  let refresh: ReturnType<typeof vi.fn>;
  let apply: ReturnType<typeof vi.fn>;
  // 【補足】フックが sessionStorage に使うキー。provider.storageKey とセッション ID を JSON 配列化して埋め込む形式。
  const key = 'qwen-managed-task-cancel:["tenant:actor","s1"]';
  // 【補足】フックの戻り値を current に退避する検証用コンポーネント。snapshots（タスク一覧）や
  // refresh / apply（一覧の再読込・1 件反映のコールバック）は変数経由で渡し、テストから差し替えられる。
  function Probe() {
    current = useManagedTaskCancel(
      provider,
      'client',
      sessionId,
      snapshots,
      refresh,
      apply,
    );
    return null;
  }
  const render = () =>
    act(async () => {
      root.render(<Probe />);
    });
  const advance = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  // 【補足】偽タイマー（30 秒のタイムアウトやポーリング間隔を即時に進めるため）を使い、
  // 既定では submit / query が受理済み操作、get が実行中タスクを返すモックを用意する。
  beforeEach(() => {
    vi.useFakeTimers();
    sessionStorage.clear();
    sessionId = 's1';
    snapshots = [];
    refresh = vi.fn();
    apply = vi.fn();
    root = createRoot(document.createElement('div'));
    provider = {
      storageKey: 'tenant:actor',
      tasks: {
        get: vi.fn().mockResolvedValue(task),
        cancel: {
          submit: vi.fn().mockResolvedValue(taskOperation),
          query: vi.fn().mockResolvedValue(taskOperation),
        },
      },
    } as unknown as ManagedAgentProvider;
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  // 【補足】基本フロー: submit のモック内で「送信時点で既に冪等キーが保存されている」ことを確認し
  // （保存→送信の順序保証。送信直後にタブが落ちても再開できる）、同じタスクへの 2 回目の submit が
  // 重複送信されないことも検証する。受理後もタスクが終わるまでは stopping のまま待ち、snapshots に
  // 終了状態が届いた時点で pending から外れ、保存データも消える。
  it('saves before sending, blocks duplicates and waits for physical settlement after command completion', async () => {
    vi.mocked(provider.tasks!.cancel!.submit).mockImplementation(
      async (_sessionId, _taskId, options) => {
        expect(sessionStorage.getItem(key)).toContain(options.idempotencyKey);
        return taskOperation;
      },
    );
    await render();
    let run!: Promise<void>;
    await act(async () => {
      run = current.submit(task);
      void current.submit(task);
    });
    expect(provider.tasks!.cancel!.submit).toHaveBeenCalledTimes(1);
    expect(current.states[task.taskId].status).toBe('stopping');
    expect(current.pendingTaskIds).toEqual([task.taskId]);
    await advance(30_000);
    await run;
    expect(current.states[task.taskId]).toMatchObject({
      status: 'stopping',
      busy: false,
    });
    snapshots = [
      { ...task, state: 'completed', settledAt: 5, actionCapabilities: [] },
    ];
    await render();
    expect(current.pendingTaskIds).toEqual([]);
    expect(sessionStorage.getItem(key)).toBeNull();
  });

  // 【補足】停止可否はタスク種別（kind）ではなく actionCapabilities に 'cancel' があるかで決まることを確認する。
  it('submits for any task kind that advertises cancel and for none that does not', async () => {
    vi.mocked(provider.tasks!.cancel!.submit).mockResolvedValue(taskOperation);
    await render();
    await act(async () => {
      void current.submit({ ...task, kind: 'background_shell' });
    });
    expect(provider.tasks!.cancel!.submit).toHaveBeenCalledTimes(1);
    await act(async () => {
      void current.submit({
        ...task,
        kind: 'automation_run',
        taskId: 'task_other',
        actionCapabilities: [],
      });
    });
    expect(provider.tasks!.cancel!.submit).toHaveBeenCalledTimes(1);
  });

  // 【補足】応答が失われた（TypeError）後に再マウントしても自動では再送せず、ユーザーが resume したときだけ
  // 同じ冪等キーで再送する（サーバー側で重複処理を避けられる）ことを確認する。
  it('replays a lost reply only on user request with the same key after remount', async () => {
    vi.mocked(provider.tasks!.cancel!.submit).mockRejectedValueOnce(
      new TypeError('network'),
    );
    await render();
    await act(async () => current.submit(task));
    const original = vi.mocked(provider.tasks!.cancel!.submit).mock.calls[0][2]
      .idempotencyKey;
    await act(async () => root.unmount());
    root = createRoot(document.createElement('div'));
    await render();
    expect(provider.tasks!.cancel!.submit).toHaveBeenCalledTimes(1);
    vi.mocked(provider.tasks!.get).mockResolvedValue({
      ...task,
      state: 'cancelled',
      settledAt: 5,
    });
    await act(async () => current.resume(task.taskId));
    expect(
      vi.mocked(provider.tasks!.cancel!.submit).mock.calls[1][2].idempotencyKey,
    ).toBe(original);
    expect(current.pendingTaskIds).toEqual([]);
  });

  // 【補足】保存データに operationId（受理済みの操作 ID）があれば、再マウント時に POST し直さず
  // cancel.query で状態を照会するだけで追跡を再開する（受理済みなので安全に自動再開できる）。
  it('automatically queries saved operation IDs without another POST', async () => {
    sessionStorage.setItem(
      key,
      JSON.stringify({
        [task.taskId]: {
          sessionId,
          taskId: task.taskId,
          idempotencyKey: 'original',
          operationId: 'op1',
        },
      }),
    );
    vi.mocked(provider.tasks!.get).mockResolvedValue({
      ...task,
      state: 'cancelled',
      settledAt: 5,
    });
    await render();
    expect(provider.tasks!.cancel!.submit).not.toHaveBeenCalled();
    expect(provider.tasks!.cancel!.query).toHaveBeenCalledWith(
      's1',
      task.taskId,
      'op1',
      expect.objectContaining({ clientId: 'client' }),
    );
    expect(current.pendingTaskIds).toEqual([]);
  });

  // 【補足】保存済みのキャンセルの追跡も、タスク種別（background_shell 等）に関係なく終了まで行われることを確認する。
  it('follows a saved cancel of a task of any kind to its settlement', async () => {
    sessionStorage.setItem(
      key,
      JSON.stringify({
        [task.taskId]: {
          sessionId,
          taskId: task.taskId,
          idempotencyKey: 'original',
          operationId: 'op1',
        },
      }),
    );
    vi.mocked(provider.tasks!.get).mockResolvedValue({
      ...task,
      kind: 'background_shell',
      state: 'cancelled',
      settledAt: 5,
    });
    await render();
    expect(provider.tasks!.cancel!.submit).not.toHaveBeenCalled();
    expect(current.pendingTaskIds).toEqual([]);
  });

  // 【補足】結果を確定できない 3 つのケースがすべて unconfirmed として残ることを検証する:
  // 1. 30 秒たっても操作が pending のまま（タイムアウト）。
  // 2. resume で照会しても recovery_blocked（サーバー側で復旧不能）→ 照会ループを止め、以後ポーリングしない。
  // 3. 照会が 403（権限剥奪）→ 再送可否が分からないので pending に残し、エラーコードを表示する。
  it('keeps pending timeout, blocked recovery, and revoked replay permission uncertain', async () => {
    vi.mocked(provider.tasks!.cancel!.submit).mockResolvedValue({
      ...taskOperation,
      status: 'pending',
    });
    vi.mocked(provider.tasks!.cancel!.query).mockResolvedValue({
      ...taskOperation,
      status: 'pending',
    });
    await render();
    let run!: Promise<void>;
    await act(async () => {
      run = current.submit(task);
    });
    await advance(30_000);
    await run;
    expect(current.states[task.taskId].status).toBe('unconfirmed');
    vi.mocked(provider.tasks!.cancel!.query).mockResolvedValue({
      ...taskOperation,
      status: 'recovery_blocked',
      failureCode: 'task_cancel_unconfirmed',
    });
    await act(async () => current.resume(task.taskId));
    expect(current.states[task.taskId].status).toBe('unconfirmed');
    expect(provider.tasks!.cancel!.submit).toHaveBeenCalledTimes(1);
    const queries = vi.mocked(provider.tasks!.cancel!.query).mock.calls.length;
    await advance(3_000);
    expect(provider.tasks!.cancel!.query).toHaveBeenCalledTimes(queries);
    vi.mocked(provider.tasks!.cancel!.query).mockRejectedValue(
      new JavaManagedAgentHttpError(403, 'task_forbidden', 'denied'),
    );
    await act(async () => current.resume(task.taskId));
    expect(current.pendingTaskIds).toEqual([task.taskId]);
    expect(current.states[task.taskId].code).toBe('task_forbidden');
  });

  // 【補足】初回送信で 409（他の操作が実行中）なら「受理されなかった」と確定できるので failed として片付ける。
  // 一方、応答喪失後の再送（resume）で 403 が返った場合は、最初の送信が受理済みの可能性があるため unconfirmed に留める。
  it('distinguishes a fresh admission refusal from a replay refusal', async () => {
    vi.mocked(provider.tasks!.cancel!.submit).mockRejectedValueOnce(
      new JavaManagedAgentHttpError(409, 'session_operation_active', 'busy'),
    );
    await render();
    await act(async () => current.submit(task));
    expect(current.pendingTaskIds).toEqual([]);
    expect(current.states[task.taskId].status).toBe('failed');
    vi.mocked(provider.tasks!.cancel!.submit).mockRejectedValueOnce(
      new TypeError('lost'),
    );
    await act(async () => current.submit(task));
    vi.mocked(provider.tasks!.cancel!.submit).mockRejectedValueOnce(
      new JavaManagedAgentHttpError(403, 'task_forbidden', 'denied'),
    );
    await act(async () => current.resume(task.taskId));
    expect(current.pendingTaskIds).toEqual([task.taskId]);
    expect(current.states[task.taskId].status).toBe('unconfirmed');
  });

  // 【補足】sessionStorage への書き込みが失敗したら送信しない（意図を保存できないと再開不能になるため）。
  // vi.stubGlobal でグローバルの sessionStorage を例外を投げる偽物に差し替えている。
  it('sends nothing when initial storage is unavailable', async () => {
    await render();
    vi.stubGlobal('sessionStorage', {
      getItem: () => null,
      setItem: () => {
        throw new Error('blocked');
      },
      removeItem: () => {},
    });
    await act(async () => current.submit(task));
    expect(provider.tasks!.cancel!.submit).not.toHaveBeenCalled();
    expect(current.states[task.taskId].code).toBe('storage_unavailable');
  });

  // 【補足】終了したタスクのスナップショットを apply（一覧への反映）してから保存データを消す順序を検証する。
  // apply の時点では保存データの accepted=true がまだ残っていることをモック内で確認している。
  it('publishes terminal snapshots before clearing accepted recovery', async () => {
    const settled = {
      ...task,
      state: 'completed' as const,
      settledAt: 5,
      actionCapabilities: [],
    };
    vi.mocked(provider.tasks!.get).mockResolvedValue(settled);
    apply.mockImplementation(() =>
      expect(
        JSON.parse(sessionStorage.getItem(key)!)[task.taskId].accepted,
      ).toBe(true),
    );
    await render();
    await act(async () => current.submit(task));
    expect(apply).toHaveBeenCalledWith(settled);
    expect(current.pendingTaskIds).toEqual([]);
  });

  // 【補足】409（session_operation_active）のエラー表示は、タスクが終了状態になれば意味が無くなるので消す。
  // ただし別種の失敗（runtime_unavailable）は、snapshots の更新があっても消さずに表示し続ける。
  it('removes stale admission contention after terminal state without hiding other command failures', async () => {
    vi.mocked(provider.tasks!.cancel!.submit).mockRejectedValue(
      new JavaManagedAgentHttpError(409, 'session_operation_active', 'busy'),
    );
    await render();
    await act(async () => current.submit(task));
    expect(current.states[task.taskId].code).toBe('session_operation_active');
    expect(refresh).toHaveBeenCalledOnce();
    snapshots = [
      { ...task, state: 'cancelled', settledAt: 5, actionCapabilities: [] },
    ];
    await render();
    expect(current.states).toEqual({});
    vi.mocked(provider.tasks!.cancel!.submit).mockResolvedValue({
      ...taskOperation,
      status: 'failed',
      failureCode: 'runtime_unavailable',
    });
    await act(async () => current.submit(task));
    snapshots = [...snapshots];
    await render();
    expect(current.states[task.taskId].code).toBe('runtime_unavailable');
  });

  // 【補足】送信結果が不明（応答喪失）のままタスクが終了しても、その停止要求の結果は確認できていないので
  // unconfirmed のまま残す（勝手に「成功」とみなさない）。
  it('keeps an unknown command even if the task already ended', async () => {
    vi.mocked(provider.tasks!.cancel!.submit).mockRejectedValue(
      new TypeError('lost'),
    );
    await render();
    await act(async () => current.submit(task));
    snapshots = [{ ...task, state: 'cancelled', settledAt: 5 }];
    await render();
    expect(current.pendingTaskIds).toEqual([task.taskId]);
    expect(current.states[task.taskId].status).toBe('unconfirmed');
  });

  // 【補足】送信中にセッション（s1→s2）とアカウント（storageKey）が変わった場合、遅れて届いた応答で
  // 新しい画面の状態を更新しないことを確認する。古いスコープの保存データ（冪等キー）は残る。
  it('ignores late responses after Session or account changes', async () => {
    let release!: (operation: ManagedTaskCancelOperation) => void;
    vi.mocked(provider.tasks!.cancel!.submit).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    await render();
    let run!: Promise<void>;
    await act(async () => {
      run = current.submit(task);
    });
    sessionId = 's2';
    provider = { ...provider, storageKey: 'tenant:other' };
    await render();
    await act(async () => {
      release(taskOperation);
      await run;
    });
    expect(current.pendingTaskIds).toEqual([]);
    expect(current.states).toEqual({});
    expect(sessionStorage.getItem(key)).toContain('idempotencyKey');
    expect(provider.tasks!.get).not.toHaveBeenCalled();
  });

  // 【補足】accepted=true（停止受理済み）の保存データがあれば、再読み込み後の照会が失敗しても
  // 「停止中」の表示を維持し、再送もしない。
  it('preserves confirmed stop acceptance across reload and a failed subsequent query', async () => {
    sessionStorage.setItem(
      key,
      JSON.stringify({
        [task.taskId]: {
          sessionId,
          taskId: task.taskId,
          idempotencyKey: 'original',
          operationId: 'op1',
          accepted: true,
        },
      }),
    );
    vi.mocked(provider.tasks!.cancel!.query).mockRejectedValue(
      new TypeError('offline'),
    );
    await render();
    expect(current.states[task.taskId]).toMatchObject({
      status: 'stopping',
      busy: false,
    });
    expect(current.pendingTaskIds).toEqual([task.taskId]);
    expect(provider.tasks!.cancel!.submit).not.toHaveBeenCalled();
  });

  // 【補足】1 回目の保存（冪等キー）は成功、2 回目（operationId の追記）が容量超過で失敗するケース。
  // 保存データは元の要求（冪等キーのみ）のまま残り、再マウント後の resume で同じ冪等キーを使って再送する。
  it('retains the original request when storing the operation ID fails', async () => {
    const storage = sessionStorage;
    let writes = 0;
    vi.stubGlobal('sessionStorage', {
      getItem: storage.getItem.bind(storage),
      removeItem: storage.removeItem.bind(storage),
      setItem: (name: string, value: string) => {
        if (++writes > 1) throw new Error('quota');
        storage.setItem(name, value);
      },
    });
    vi.mocked(provider.tasks!.cancel!.submit).mockResolvedValue({
      ...taskOperation,
      status: 'pending',
    });
    vi.mocked(provider.tasks!.cancel!.query).mockRejectedValue(
      new TypeError('offline'),
    );
    await render();
    let run!: Promise<void>;
    await act(async () => {
      run = current.submit(task);
    });
    await advance(1000);
    await run;
    const keyUsed = vi.mocked(provider.tasks!.cancel!.submit).mock.calls[0][2]
      .idempotencyKey;
    expect(JSON.parse(storage.getItem(key)!)[task.taskId]).toEqual({
      sessionId,
      taskId: task.taskId,
      idempotencyKey: keyUsed,
    });
    vi.unstubAllGlobals();
    await act(async () => root.unmount());
    root = createRoot(document.createElement('div'));
    await render();
    expect(provider.tasks!.cancel!.submit).toHaveBeenCalledTimes(1);
    vi.mocked(provider.tasks!.cancel!.submit).mockResolvedValue({
      ...taskOperation,
      status: 'recovery_blocked',
    });
    await act(async () => current.resume(task.taskId));
    expect(
      vi.mocked(provider.tasks!.cancel!.submit).mock.calls[1][2].idempotencyKey,
    ).toBe(keyUsed);
  });

  // 【補足】サーバーが failed（task_already_settled など確定的な失敗）を返したら意図を消し、一覧を再読込する。
  // 再度停止を押すと新しい冪等キーで送る（前回とは別の要求として扱う）ことを確認する。
  it('clears definitive operation failure and requires a user to create a fresh key', async () => {
    vi.mocked(provider.tasks!.cancel!.submit).mockResolvedValue({
      ...taskOperation,
      status: 'failed',
      failureCode: 'task_already_settled',
    });
    await render();
    await act(async () => current.submit(task));
    expect(current.pendingTaskIds).toEqual([]);
    expect(current.states[task.taskId].code).toBe('task_already_settled');
    expect(refresh).toHaveBeenCalled();
    expect(provider.tasks!.cancel!.submit).toHaveBeenCalledTimes(1);
    await act(async () => current.submit(task));
    const calls = vi.mocked(provider.tasks!.cancel!.submit).mock.calls;
    expect(calls[0][2].idempotencyKey).not.toBe(calls[1][2].idempotencyKey);
  });
});
