import { useEffect, useMemo, useRef, useState } from 'react';
import { JavaManagedAgentHttpError } from './java-managed-agent-client';
import type {
  ManagedAgentProvider,
  ManagedTask,
  ManagedTaskEvent,
  ManagedTaskPage,
} from './managed-agent-provider';

// 【補足】このファイルの役割: マネージドセッションが非同期に走らせている「タスク」（子エージェント、
// ワークフロー、バックグラウンドシェル等）の一覧・選択中タスクの詳細・イベント履歴を取得し、
// パネルが開いている間 3 秒ごとにポーリングする React フック useManagedTasks を提供する。
// 主な呼び出し元: ManagedSessionsPage.tsx（タスクパネル表示中、またはキャンセル照合中に有効化）、
// 表示は ManagedTaskPanel.tsx。キャンセル操作は use-managed-task-cancel.ts が担い、
// isManagedTaskTerminal と apply（取得したタスクの反映）はそちらからも使われる。

// 【補足】タスクが終了状態（完了/失敗/キャンセル済み）か。
export function isManagedTaskTerminal(task: ManagedTask): boolean {
  return ['completed', 'failed', 'cancelled'].includes(task.state);
}

// 【補足】手元のタスクが既に終了状態で、新しい値が未終了なら手元を維持する。
// 終了は不可逆なので、古い応答（または遅延したレプリカ）で「実行中」に巻き戻るのを防ぐ。
function retainTerminalTask(
  previous: ManagedTask | undefined,
  task: ManagedTask,
): ManagedTask {
  return previous &&
    isManagedTaskTerminal(previous) &&
    !isManagedTaskTerminal(task)
    ? previous
    : task;
}

export function useManagedTasks(
  provider: ManagedAgentProvider,
  clientId: string,
  sessionId: string | undefined,
  open: boolean,
) {
  // 【補足】owner は「どの provider / clientId / sessionId の state か」の識別子。state.owner と
  // 照合し、セッション切替後に前セッションのタスクを表示しない。
  // state の主な項目: cursors = 一覧ページのカーソル履歴（スタック。末尾が現在ページ、
  // previous で 1 つ戻る）、page = 現在の一覧、selectedId / task = 選択中タスク、
  // events / eventCursor / moreEvents = 選択中タスクのイベント履歴とその続き、
  // historyGap = カーソル期限切れで履歴が途切れたことを示すフラグ。
  const owner = useMemo(
    () => ({ provider, clientId, sessionId }),
    [provider, clientId, sessionId],
  );
  const [state, setState] = useState<{
    owner: typeof owner;
    cursors: Array<string | undefined>;
    page: ManagedTaskPage;
    selectedId?: string;
    task?: ManagedTask;
    events: ManagedTaskEvent[];
    eventCursor?: string;
    moreEvents: boolean;
    historyGap: boolean;
    loading: boolean;
    error?: unknown;
  }>({
    owner,
    cursors: [undefined],
    page: { data: [], hasMore: false },
    events: [],
    moreEvents: false,
    historyGap: false,
    loading: false,
  });
  const stateRef = useRef(state);
  stateRef.current = state;
  // 【補足】revision を増やすとポーリング effect を張り直す（即時再取得）。visible はタブ表示中か
  // （非表示中はポーリングを止める）。generation は effect 実行ごとの世代番号で、
  // 操作（select / next 等）で先に増やすことで、実行中の古いポーリング結果を即座に無効化する。
  const [revision, setRevision] = useState(0);
  const [visible, setVisible] = useState(() => !document.hidden);
  const generation = useRef(0);
  const ownsState = state.owner === owner;
  const selectedId = ownsState ? state.selectedId : undefined;
  const cursor = ownsState ? state.cursors.at(-1) : undefined;

  useEffect(() => {
    const changed = () => setVisible(!document.hidden);
    document.addEventListener('visibilitychange', changed);
    return () => document.removeEventListener('visibilitychange', changed);
  }, []);
  useEffect(() => {
    setState({
      owner,
      cursors: [undefined],
      page: { data: [], hasMore: false },
      events: [],
      moreEvents: false,
      historyGap: false,
      loading: false,
    });
  }, [owner]);

  // 【補足】ポーリング effect。パネルが開いていて、タブ表示中で、セッションと API があるときだけ動く。
  // poll() の手順:
  // 1. 現在のカーソルで一覧（最大 50 件）を取得し、全件が同じセッションか検証して反映する。
  // 2. タスクが選択されていれば詳細を get して反映する。
  // 3. イベント履歴の続き（eventCursor 以降）を取得し、cursor をキーに重複排除して追記する。
  //    サーバーが cursor_expired（カーソル期限切れ）を返したら履歴をリセットし historyGap を立てる。
  // 4. 成否にかかわらず 3 秒後に次の poll を予約する（setInterval ではなく完了後に予約する方式）。
  // `api!` / `sessionId!` の `!` は非 null アサーション（冒頭の条件で存在を確認済み）。
  useEffect(() => {
    const api = provider.tasks;
    if (!open || !visible || !sessionId || !api) return;
    const abort = new AbortController();
    const id = ++generation.current;
    let timer: ReturnType<typeof setTimeout>;
    const current = () => !abort.signal.aborted && generation.current === id;
    const update = (patch: Partial<typeof state>) => {
      if (current())
        setState((value) =>
          value.owner === owner ? { ...value, ...patch } : value,
        );
    };
    async function poll(showLoading = false) {
      update(
        showLoading
          ? { loading: true, error: undefined }
          : { error: undefined },
      );
      const request = { clientId, signal: abort.signal };
      try {
        const page = await api!.list(sessionId!, {
          ...request,
          cursor,
          limit: 50,
        });
        if (page.data.some((task) => task.sessionId !== sessionId))
          throw new Error('Task page identity mismatch');
        if (current())
          setState((value) =>
            value.owner === owner
              ? {
                  ...value,
                  page: {
                    ...page,
                    data: page.data.map((task) =>
                      retainTerminalTask(
                        value.task?.taskId === task.taskId
                          ? value.task
                          : value.page.data.find(
                              (row) => row.taskId === task.taskId,
                            ),
                        task,
                      ),
                    ),
                  },
                }
              : value,
          );
        if (selectedId && current()) {
          const task = await api!.get(sessionId!, selectedId, request);
          if (task.sessionId !== sessionId || task.taskId !== selectedId)
            throw new Error('Task identity mismatch');
          if (current())
            setState((value) =>
              value.owner === owner && value.selectedId === selectedId
                ? {
                    ...value,
                    task: retainTerminalTask(
                      value.task ??
                        value.page.data.find(
                          (row) => row.taskId === task.taskId,
                        ),
                      task,
                    ),
                    page: {
                      ...value.page,
                      data: value.page.data.map((row) =>
                        row.taskId === task.taskId
                          ? retainTerminalTask(row, task)
                          : row,
                      ),
                    },
                  }
                : value,
            );
          const previous = stateRef.current;
          if (!previous.moreEvents && current()) {
            try {
              const page = await api!.listEvents(sessionId!, selectedId, {
                ...request,
                after: previous.eventCursor,
                limit: 50,
              });
              if (
                page.data.some(
                  (event) =>
                    event.sessionId !== sessionId ||
                    event.taskId !== selectedId,
                )
              )
                throw new Error('Task event identity mismatch');
              if (current())
                setState((value) => {
                  if (value.owner !== owner || value.selectedId !== selectedId)
                    return value;
                  const events = [
                    ...new Map(
                      [...value.events, ...page.data].map((event) => [
                        event.cursor,
                        event,
                      ]),
                    ).values(),
                  ];
                  return {
                    ...value,
                    events,
                    eventCursor: page.nextCursor,
                    moreEvents: page.hasMore,
                  };
                });
            } catch (error) {
              if (
                error instanceof JavaManagedAgentHttpError &&
                error.code === 'cursor_expired'
              )
                update({
                  events: [],
                  eventCursor: undefined,
                  moreEvents: false,
                  historyGap: true,
                });
              else throw error;
            }
          }
        }
      } catch (error) {
        update({ error });
      } finally {
        update({ loading: false });
        if (current()) timer = setTimeout(() => void poll(), 3_000);
      }
    }
    void poll(true);
    return () => {
      abort.abort();
      clearTimeout(timer);
    };
  }, [
    owner,
    provider,
    clientId,
    sessionId,
    open,
    visible,
    cursor,
    selectedId,
    revision,
  ]);

  // 【補足】公開 API: refresh（即時再取得）、apply（外部で取得したタスクを反映。use-managed-task-cancel.ts
  // から呼ばれる）、select（タスク選択。詳細とイベントをリセット）、next / previous（一覧のページ送り）、
  // loadMoreEvents（イベント履歴の続きを読む）。いずれも generation を進めて古い結果を捨てる。
  return {
    page: ownsState ? state.page : { data: [], hasMore: false },
    task: ownsState ? state.task : undefined,
    selectedId,
    events: ownsState ? state.events : [],
    moreEvents: ownsState && state.moreEvents,
    historyGap: ownsState && state.historyGap,
    loading: ownsState && state.loading,
    error: ownsState ? state.error : undefined,
    hasPrevious: ownsState && state.cursors.length > 1,
    refresh: () => {
      ++generation.current;
      setRevision((value) => value + 1);
    },
    apply: (task: ManagedTask) => {
      setState((value) =>
        value.owner !== owner || task.sessionId !== sessionId
          ? value
          : {
              ...value,
              task:
                value.selectedId === task.taskId
                  ? retainTerminalTask(value.task, task)
                  : value.task,
              page: {
                ...value.page,
                data: value.page.data.map((row) =>
                  row.taskId === task.taskId
                    ? retainTerminalTask(row, task)
                    : row,
                ),
              },
            },
      );
    },
    select: (taskId?: string) => {
      ++generation.current;
      setRevision((value) => value + 1);
      setState((value) => ({
        ...value,
        selectedId: taskId,
        loading: true,
        task: undefined,
        events: [],
        eventCursor: undefined,
        moreEvents: false,
        historyGap: false,
        error: undefined,
      }));
    },
    next: () => {
      ++generation.current;
      setRevision((value) => value + 1);
      setState((value) =>
        value.page.hasMore && value.page.nextCursor
          ? {
              ...value,
              cursors: [...value.cursors, value.page.nextCursor],
              page: { data: [], hasMore: false },
              loading: true,
              error: undefined,
            }
          : value,
      );
    },
    previous: () => {
      ++generation.current;
      setRevision((value) => value + 1);
      setState((value) =>
        value.cursors.length > 1
          ? {
              ...value,
              cursors: value.cursors.slice(0, -1),
              page: { data: [], hasMore: false },
              loading: true,
              error: undefined,
            }
          : value,
      );
    },
    loadMoreEvents: () => {
      ++generation.current;
      setState((value) => ({ ...value, moreEvents: false }));
      setRevision((value) => value + 1);
    },
  };
}
