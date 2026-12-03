// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ManagedAgentProvider,
  ManagedTask,
  ManagedTaskPage,
} from './managed-agent-provider';
import { JavaManagedAgentHttpError } from './java-managed-agent-client';
import { task, taskEvent } from './managed-task.test-fixtures';
import { useManagedTasks } from './use-managed-tasks';

// 【補足】このファイルの役割: ./use-managed-tasks.ts の useManagedTasks フック（バックグラウンドタスクの
// 一覧・選択中タスクの詳細・イベント履歴を 3 秒ごとにポーリングする）を jsdom 上で検証する。
// 主な観点: ページング用カーソルの保持、パネルを閉じた/タブを隠したときのポーリング停止、
// 古い応答（別セッション・別タスク・選択解除後）を反映しないこと、イベントの重複排除とカーソル期限切れ時のリセット、
// 終了済みスナップショットが古い一覧で巻き戻らないこと。
// API は provider.tasks（list / get / listEvents）をモック化し、フィクスチャは ./managed-task.test-fixtures.ts。
// 実際の呼び出し元は ManagedSessionsPage.tsx、表示は ManagedTaskPanel.tsx。
describe('useManagedTasks', () => {
  let root: Root;
  let provider: ManagedAgentProvider;
  let current: ReturnType<typeof useManagedTasks>;
  let sessionId: string;
  let open: boolean;
  // 【補足】フックの戻り値を current に退避する検証用コンポーネント。open はタスクパネルの開閉状態。
  function Probe() {
    current = useManagedTasks(provider, 'client', sessionId, open);
    return null;
  }
  const render = () =>
    act(async () => {
      root.render(<Probe />);
    });
  // 【補足】偽タイマーを進めるヘルパー。既定値 3_000 はフックのポーリング間隔（3 秒）に合わせている。
  const advance = (ms = 3_000) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  // 【補足】既定ではタブ表示中・パネルを開いた状態で、list は実行中タスク 1 件、listEvents は空ページを返す。
  beforeEach(() => {
    vi.useFakeTimers();
    root = createRoot(document.createElement('div'));
    sessionId = 's1';
    open = true;
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    provider = {
      storageKey: 'tenant:actor',
      tasks: {
        list: vi.fn().mockResolvedValue({ data: [task], hasMore: false }),
        get: vi.fn().mockResolvedValue(task),
        listEvents: vi
          .fn()
          .mockResolvedValue({ data: [], nextCursor: 'floor', hasMore: false }),
      },
    } as unknown as ManagedAgentProvider;
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  // 【補足】ページングとポーリング停止条件の検証:
  // 1. 一覧は 50 件単位で取得し、hasMore=true なら next() で nextCursor（'older'）を使って次ページを読む。
  //    previous() で前ページ（cursor なし＝先頭）に戻れる（カーソル履歴を保持している）。
  // 2. パネルを閉じる（open=false）と 9 秒進めても追加の list 呼び出しが無い。
  // 3. タブを隠す（document.hidden=true）と同様に止まり、再表示した瞬間に 1 回だけ即時取得する。
  it('reads raw pages without scanning, retains cursors and pauses when closed or hidden', async () => {
    vi.mocked(provider.tasks!.list).mockResolvedValueOnce({
      data: [{ ...task, kind: 'automation_run' }],
      hasMore: true,
      nextCursor: 'older',
    });
    await render();
    expect(provider.tasks!.list).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({ limit: 50 }),
    );
    expect(current.page.hasMore).toBe(true);
    await act(async () => current.next());
    expect(provider.tasks!.list).toHaveBeenLastCalledWith(
      's1',
      expect.objectContaining({ cursor: 'older' }),
    );
    expect(current.hasPrevious).toBe(true);
    await act(async () => current.previous());
    expect(provider.tasks!.list).toHaveBeenLastCalledWith(
      's1',
      expect.objectContaining({ cursor: undefined }),
    );
    open = false;
    await render();
    const calls = vi.mocked(provider.tasks!.list).mock.calls.length;
    await advance(9_000);
    expect(provider.tasks!.list).toHaveBeenCalledTimes(calls);
    open = true;
    await render();
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    await act(async () =>
      document.dispatchEvent(new Event('visibilitychange')),
    );
    const hiddenCalls = vi.mocked(provider.tasks!.list).mock.calls.length;
    await advance(9_000);
    expect(provider.tasks!.list).toHaveBeenCalledTimes(hiddenCalls);
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    await act(async () =>
      document.dispatchEvent(new Event('visibilitychange')),
    );
    expect(provider.tasks!.list).toHaveBeenCalledTimes(hiddenCalls + 1);
  });

  // 【補足】初回取得が終わらない間は loading=true。明示的な refresh() で結果が得られた後は、
  // 背景のポーリング中に loading を true へ戻さない（画面がちらつかない）が、ユーザーが明示的に
  // refresh() したときは loading=true にして再取得中であることを示す。
  // `new Promise(() => {})` は永遠に解決しない Promise で、「応答待ちのまま」を再現する。
  it('keeps cached reads interactive during background polling and announces explicit refreshes', async () => {
    vi.mocked(provider.tasks!.list).mockImplementation(
      () => new Promise(() => {}),
    );
    await render();
    expect(current.loading).toBe(true);
    vi.mocked(provider.tasks!.list).mockResolvedValueOnce({
      data: [task],
      hasMore: true,
      nextCursor: 'next',
    });
    await act(async () => current.refresh());
    expect(current.loading).toBe(false);
    expect(current.page.data).toEqual([task]);
    await advance();
    expect(current.loading).toBe(false);
    expect(current.page.hasMore).toBe(true);
    expect(current.page.data).toEqual([task]);
    await act(async () => current.refresh());
    expect(current.loading).toBe(true);
  });

  // 【補足】apply（use-managed-task-cancel.ts から呼ばれ、取得済みの終了スナップショットを反映する）の検証:
  // 1. ポーリング中の一覧取得を保留したまま apply(settled) すると、選択中タスクは即座に cancelled になる。
  // 2. その後に古い一覧（running）が届いても終了状態は巻き戻らない。選択し直しても settled を維持する。
  // 3. セッションが s2 に変わった後、古い apply 関数で書き込んでも新しいセッションの一覧は変わらない。
  it('publishes a cancellation snapshot and rejects late regressions and old-owner writes', async () => {
    let release!: (page: ManagedTaskPage) => void;
    await render();
    await act(async () => current.select(task.taskId));
    const settled: ManagedTask = {
      ...task,
      state: 'cancelled',
      settledAt: 5,
      actionCapabilities: [],
    };
    const apply = current.apply;
    vi.mocked(provider.tasks!.list).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    await advance();
    await act(async () => apply(settled));
    expect(current.task).toEqual(settled);
    await act(async () => release({ data: [task], hasMore: false }));
    expect(current.page.data[0]).toEqual(settled);
    expect(current.task).toEqual(settled);
    await act(async () => current.select());
    await act(async () => current.select(task.taskId));
    expect(current.task).toEqual(settled);
    sessionId = 's2';
    vi.mocked(provider.tasks!.list).mockResolvedValue({
      data: [{ ...task, sessionId }],
      hasMore: false,
    });
    await render();
    await act(async () => apply(settled));
    expect(current.page.data[0].sessionId).toBe('s2');
    expect(current.page.data[0].state).toBe('running');
  });

  // 【補足】イベント履歴の読み取り方の検証:
  // 1. 最初は after 未指定で読み、タスクの outputCursor（'tail-to-avoid'）は起点に使わない。
  // 2. hasMore=true の間はポーリングで先を読まず、loadMoreEvents() で nextCursor（'e2'）以降を読む。
  //    重複する e2 は cursor をキーに 1 件にまとめられる（結果は e1, e2, e3）。
  // 3. 409 cursor_expired（カーソル期限切れ）を受けたら historyGap=true にして履歴を空にし、
  //    次のポーリングで先頭（after 未指定）から読み直す。
  it('uses the event page checkpoint, deduplicates and resets an expired cursor', async () => {
    vi.mocked(provider.tasks!.get).mockResolvedValue({
      ...task,
      outputCursor: 'tail-to-avoid',
    });
    vi.mocked(provider.tasks!.listEvents)
      .mockResolvedValueOnce({
        data: [taskEvent('e1'), taskEvent('e2', 'future_event')],
        nextCursor: 'e2',
        hasMore: true,
      })
      .mockResolvedValueOnce({
        data: [taskEvent('e2', 'future_event'), taskEvent('e3')],
        nextCursor: 'e3',
        hasMore: false,
      })
      .mockRejectedValueOnce(
        new JavaManagedAgentHttpError(409, 'cursor_expired', 'expired'),
      )
      .mockResolvedValue({
        data: [taskEvent('e4')],
        nextCursor: 'e4',
        hasMore: false,
      });
    await render();
    await act(async () => current.select(task.taskId));
    expect(provider.tasks!.listEvents).toHaveBeenLastCalledWith(
      's1',
      task.taskId,
      expect.objectContaining({ after: undefined }),
    );
    await advance();
    expect(provider.tasks!.listEvents).toHaveBeenCalledTimes(1);
    await act(async () => current.loadMoreEvents());
    expect(provider.tasks!.listEvents).toHaveBeenLastCalledWith(
      's1',
      task.taskId,
      expect.objectContaining({ after: 'e2' }),
    );
    expect(current.events.map((event) => event.cursor)).toEqual([
      'e1',
      'e2',
      'e3',
    ]);
    await advance();
    expect(current.historyGap).toBe(true);
    expect(current.events).toEqual([]);
    await advance();
    expect(provider.tasks!.listEvents).toHaveBeenLastCalledWith(
      's1',
      task.taskId,
      expect.objectContaining({ after: undefined }),
    );
    expect(current.events.map((event) => event.cursor)).toEqual(['e4']);
  });

  // 【補足】一覧取得が終わらない間は 9 秒経っても次のポーリングを重ねない（直列化）。また、セッション変更後に
  // 古い要求が（AbortSignal を無視して）遅れて解決しても、新しいセッションの一覧（task_new）を上書きしない。
  it('serializes polls and ignores old page and Session responses even when abort is ignored', async () => {
    let release!: (page: ManagedTaskPage) => void;
    vi.mocked(provider.tasks!.list).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    await render();
    await advance(9_000);
    expect(provider.tasks!.list).toHaveBeenCalledTimes(1);
    sessionId = 's2';
    vi.mocked(provider.tasks!.list).mockResolvedValue({
      data: [{ ...task, sessionId: 's2', taskId: 'task_new' }],
      hasMore: false,
    });
    await render();
    await act(async () => release({ data: [task], hasMore: false }));
    expect(current.page.data[0].taskId).toBe('task_new');
    expect(current.events).toEqual([]);
  });

  // 【補足】タスク A の詳細取得中に B を選択し、同じ act 内で A の応答が届いても、A の詳細は表示しない
  // （選択と無効化が同じバッチで行われること）。B の応答が届いて初めて B の詳細が表示される。
  it('invalidates old detail reads in the same batch as selecting another task', async () => {
    let oldReply!: (value: typeof task) => void;
    let newReply!: (value: typeof task) => void;
    vi.mocked(provider.tasks!.get)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            oldReply = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            newReply = resolve;
          }),
      );
    await render();
    await act(async () => current.select(task.taskId));
    await act(async () => {
      current.select('task_new');
      oldReply(task);
      await Promise.resolve();
    });
    expect(current.selectedId).toBe('task_new');
    expect(current.task).toBeUndefined();
    const next = { ...task, taskId: 'task_new' };
    vi.mocked(provider.tasks!.listEvents).mockResolvedValue({
      data: [],
      hasMore: false,
      nextCursor: 'floor-new',
    });
    await act(async () => newReply(next));
    expect(current.task?.taskId).toBe('task_new');
  });

  // 【補足】未知の種類を含め、kind（ここでは workflow）に関係なく取得・apply が動くことを確認する。
  it('reads and applies a task of any kind', async () => {
    const workflow = { ...task, kind: 'workflow' as const };
    vi.mocked(provider.tasks!.list).mockResolvedValue({
      data: [workflow],
      hasMore: false,
    });
    vi.mocked(provider.tasks!.get).mockResolvedValue(workflow);
    await render();
    await act(async () => current.select(workflow.taskId));
    expect(current.error).toBeUndefined();
    expect(current.task?.kind).toBe('workflow');
    await act(async () =>
      current.apply({ ...workflow, state: 'cancelled', settledAt: 5 }),
    );
    expect(current.page.data[0].state).toBe('cancelled');
  });

  // 【補足】イベント（state_changed: running）は履歴として表示するだけで、タスクの状態は get で得た
  // 正のスナップショット（completed）を優先することを確認する。
  it('does not let event state override the authoritative task snapshot', async () => {
    vi.mocked(provider.tasks!.get).mockResolvedValue({
      ...task,
      state: 'completed',
      settledAt: 4,
    });
    vi.mocked(provider.tasks!.listEvents).mockResolvedValue({
      data: [taskEvent('old')],
      nextCursor: 'old',
      hasMore: false,
    });
    await render();
    await act(async () => current.select(task.taskId));
    expect(current.task?.state).toBe('completed');
    expect(current.page.data[0].state).toBe('completed');
    expect(current.events[0].state).toBe('running');
  });
});
