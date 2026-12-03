// 【補足】このファイルの役割: セッションのバックグラウンドタスク（サブエージェント等）と
// スケジュール済みタスク（cron / loop）の一覧を daemon からポーリングで取得する React フック。
// - 呼び出し元: client/App.tsx と client/components/ChatPane.tsx（sessionTasks として利用）。
// - タスク関連のツール呼び出しやスケジュール変化（*ActivityKey の変化）をきっかけにポーリングを開始し、
//   アクティブなタスクも予定もなくなれば自動停止する（無駄なリクエストを避けるため）。
// - タスクパネル（components/messages/TasksStatusMessage.tsx）が開いている間は、パネル側が
//   状態を扱うためこのフックのポーリングを一時停止する（TASKS_STATUS_ACTIVE_EVENT で連携）。
// - セッション所有者ガード（owner guard）で、セッション切替後に古い応答が反映されるのを防ぐ。
import {
  useDaemonAvailability,
  useDaemonAvailabilityController,
} from '../daemon/availability-context.js';
import { isDaemonUnavailableError } from '../daemon/availability.js';
import { useEffect, useRef, useState } from 'react';
import type {
  DaemonSessionScheduledTaskStatus,
  DaemonSessionTaskWithWorkflowStatus,
} from '@qwen-code/sdk/daemon';
import {
  useActions,
  useDaemonSessionOwnerGuard,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { TASKS_STATUS_ACTIVE_EVENT } from '../components/messages/TasksStatusMessage';
import { isSessionDisconnectedError } from '../utils/sessionErrors';

// 【補足】ポーリング間隔などの定数。
// - TASKS_POLL_INTERVAL_MS: 実行中タスクがあるとき（または通常時）の間隔（3 秒）。
// - SCHEDULED_TASK_POLL_INTERVAL_MS: 実行中タスクは無いが有効な予定（cron 等）だけ残っているときの
//   間隔（30 秒）。予定の発火待ちを短間隔で見張る必要はないため負荷を下げる。
// - MAX_EMPTY_TASK_POLLS: タスクが空の応答がこの回数続いたらポーリングを止める。
//   1 回で止めないのは、ツール呼び出し直後でタスクがまだ登録されていない競合を吸収するため【推測】。
const TASKS_POLL_INTERVAL_MS = 3000;
const SCHEDULED_TASK_POLL_INTERVAL_MS = 30000;
const MAX_EMPTY_TASK_POLLS = 2;

// 【補足】まだ終わっていない（実行中・一時停止処理中・一時停止中）タスクが 1 つでもあれば true。
// `readonly T[]` は Java の不変ビュー（Collections.unmodifiableList）に近い型で、配列を変更しないことを示す。
function hasActiveTask(
  tasks: readonly DaemonSessionTaskWithWorkflowStatus[],
): boolean {
  return tasks.some(
    (task) =>
      task.status === 'running' ||
      task.status === 'pausing' ||
      task.status === 'paused',
  );
}

// 【補足】引数:
// - sessionId: 対象セッション ID（未選択時は undefined でポーリングしない）。
// - taskActivityKey: タスク系ツール呼び出しの状態を文字列化したキー。値が変わるとポーリングを再開する。
// - connected: daemon セッションに接続済みか。
// - refreshTrigger: 外部から再取得を強制するためのカウンタ（0 以外かつ変化で再開）。
// - workflowsEnabled: true ならワークフロー状態付きの getWorkflowTasks を使う。
// - onScheduledTasks: スナップショットにスケジュール済みタスクが含まれていたときのコールバック。
// 戻り値: 現在のセッション所有者に属するタスク一覧（所有者が変わった直後は空配列）。
// `refreshTrigger = 0` のような既定値付き引数は Java には無い構文で、省略時にその値が入る。
export function useBackgroundTasks(
  sessionId: string | undefined,
  taskActivityKey: string,
  /**
   * Whether any background task tool call is still running. Passed in as a
   * fact rather than re-parsed out of `taskActivityKey`, whose rendering is
   * not injective (callId is unconstrained text).
   *
   * 日本語
   * バックグラウンドタスクのツール呼び出しがまだ実行中かどうか。`taskActivityKey` を
   * 再パースして求めるのではなく、事実として引数で受け取る。`taskActivityKey` の文字列化は
   * 単射（injective）ではない（callId が任意のテキストになりうる）ため、逆算すると誤判定しうる。
   */
  taskActivityActive: boolean,
  connected: boolean,
  refreshTrigger = 0,
  workflowsEnabled = false,
  onScheduledTasks?: (
    tasks: readonly DaemonSessionScheduledTaskStatus[],
  ) => void,
  /**
   * Session cron / loop activity. Shares the one request-driven snapshot
   * channel instead of opening an independent session-status request path.
   *
   * 日本語
   * セッションの cron / loop（定期実行）の状態変化を表すキー。独立したセッション状態取得の
   * リクエスト経路を別に開くのではなく、リクエスト駆動の 1 本のスナップショット取得経路を共有する。
   */
  scheduledTaskActivityKey = '',
): DaemonSessionTaskWithWorkflowStatus[] {
  // 【補足】owner（セッション所有者スナップショット）の扱い:
  // ownerGuard.capture() は「今どのセッション/接続に属しているか」を表すスナップショットを返し、
  // isCurrent() で後から「まだ同じ所有者か」を確認できる。レンダー毎に capture すると毎回別オブジェクトに
  // なり useEffect が再実行され続けるため、ref に保持し、所有者が変わった（isCurrent() が false）
  // ときだけ取り直す。これにより owner の参照が「所有者が変わったときだけ変わる」値になる。
  // onScheduledTasksRef も同様に、コールバックの最新版を ref に入れて effect の依存から外す定番パターン。
  const available = useDaemonAvailability() === 'available';
  const availability = useDaemonAvailabilityController();
  const actions = useActions();
  const ownerGuard = useDaemonSessionOwnerGuard();
  const ownerRef = useRef(ownerGuard.capture());
  if (!ownerRef.current?.isCurrent()) ownerRef.current = ownerGuard.capture();
  const owner = ownerRef.current;
  const onScheduledTasksRef = useRef(onScheduledTasks);
  onScheduledTasksRef.current = onScheduledTasks;
  const [tasks, setTasks] = useState<DaemonSessionTaskWithWorkflowStatus[]>([]);
  const tasksOwnerRef = useRef(owner);
  const [pollingActive, setPollingActive] = useState(false);
  const [tasksPanelActive, setTasksPanelActive] = useState(false);
  const emptyPollsRef = useRef(0);
  const hasPendingSchedulesRef = useRef(false);
  const pollIntervalMsRef = useRef(TASKS_POLL_INTERVAL_MS);
  const tasksRefreshInFlightRef = useRef<typeof owner | null>(null);
  // 【補足】状態と ref の役割:
  // - tasks: 最後に取得したタスク一覧（state なので変化すると再レンダーされる）。
  // - tasksOwnerRef: tasks がどの所有者のときに取得されたか。戻り値で所有者不一致なら [] を返すのに使う。
  // - pollingActive: ポーリング実行中フラグ。tasksPanelActive: タスクパネル表示中フラグ（ポーリング停止用）。
  // - emptyPollsRef / hasPendingSchedulesRef / pollIntervalMsRef: レンダーを起こさずに保持する
  //   ポーリング制御用の値（ref の更新は再レンダーを起こさない点が state との違い）。
  // - tasksRefreshInFlightRef: 同一所有者でのリクエスト重複を防ぐ「実行中」マーカー。

  // 【補足】所有者またはセッションが変わったら、前のセッションの一覧とポーリング状態を全部リセットする。
  useEffect(() => {
    tasksOwnerRef.current = owner;
    setTasks([]);
    setPollingActive(false);
    emptyPollsRef.current = 0;
    hasPendingSchedulesRef.current = false;
    pollIntervalMsRef.current = TASKS_POLL_INTERVAL_MS;
  }, [owner, sessionId]);

  useEffect(() => {
    // The pause latch belongs to the session, not the transport attachment.
    // Preserve it across reconnects while the same panel stays mounted, but
    // release it when this hook starts observing another session.
    //
    // 日本語
    // 一時停止ラッチ（tasksPanelActive）は transport の接続単位ではなくセッションに属する。
    // 同じパネルがマウントされたままなら再接続をまたいで保持し、このフックが別のセッションを
    // 監視し始めたときに解除する（そのため依存配列は sessionId のみで owner を含めない）。
    setTasksPanelActive(false);
  }, [sessionId]);

  // 【補足】ポーリング開始のきっかけを作る effect。接続済み・セッションありで、タスク/スケジュールの
  // 活動キーか refreshTrigger のいずれかがあるとき、依存値が変わるたびに空応答カウンタを戻して
  // ポーリングを有効化する。依存配列に taskActivityActive や workflowsEnabled も含めているのは、
  // それらが変わったときにも再取得を始めるため。
  useEffect(() => {
    if (
      !connected ||
      !sessionId ||
      (!taskActivityKey && !scheduledTaskActivityKey && refreshTrigger === 0)
    ) {
      return;
    }
    emptyPollsRef.current = 0;
    setPollingActive(true);
  }, [
    connected,
    owner,
    refreshTrigger,
    scheduledTaskActivityKey,
    sessionId,
    taskActivityActive,
    taskActivityKey,
    workflowsEnabled,
  ]);

  // 【補足】ポーリング本体の effect。daemon 利用可能・パネル非表示・接続済み・pollingActive のときだけ動く。
  // 流れ:
  //   1. refresh(): 1 回分の取得。daemon が利用不可、または同じ所有者でリクエスト中なら何もしない。
  //   2. 応答が現在の所有者・セッションのものなら tasks とスケジュール情報を反映し、次回の間隔を決める。
  //   3. 停止条件: タスク空が MAX_EMPTY_TASK_POLLS 回続く、または非アクティブで予定もない、
  //      またはセッション切断エラー。いずれも setPollingActive(false) でこの effect ごと止まる。
  //   4. poll(): refresh 完了後に setTimeout で次回を予約する（setInterval でないのは、
  //      前回の応答を待ってから次を出すことで重複を避け、間隔を応答ごとに変えられるため）。
  // クリーンアップで disposed=true にし、アンマウント・依存変化後に届いた古い応答を無視する。
  useEffect(() => {
    if (!available || tasksPanelActive) return;
    if (!connected || !sessionId || !pollingActive) return;

    let disposed = false;
    const refresh = async () => {
      if (
        (availability && availability.getSnapshot() !== 'available') ||
        tasksRefreshInFlightRef.current === owner
      )
        return;
      tasksRefreshInFlightRef.current = owner;
      // 【補足】silent: true はエラー時に UI へ通知を出さない取得モード【推測】（定期ポーリングのため）。
      const request = workflowsEnabled
        ? actions.getWorkflowTasks({ silent: true })
        : actions.getTasks({ silent: true });
      await request
        .then((snapshot) => {
          if (
            disposed ||
            !owner.isCurrent() ||
            snapshot.sessionId !== sessionId
          )
            return;
          setTasks(snapshot.tasks);
          // 【補足】scheduledTasks が undefined の場合はサーバーが予定情報を返さなかった（非対応等）ので、
          // コールバックを呼ばず「予定なし」とみなす。enabled !== false は未指定も有効扱いにする書き方。
          if (snapshot.scheduledTasks !== undefined) {
            onScheduledTasksRef.current?.(snapshot.scheduledTasks);
            hasPendingSchedulesRef.current = snapshot.scheduledTasks.some(
              (task) => task.enabled !== false,
            );
          } else {
            hasPendingSchedulesRef.current = false;
          }
          // 【補足】次回間隔の決定: アクティブ → 3 秒、予定のみ → 30 秒、それ以外 → 3 秒。
          const active = hasActiveTask(snapshot.tasks) || taskActivityActive;
          pollIntervalMsRef.current = active
            ? TASKS_POLL_INTERVAL_MS
            : hasPendingSchedulesRef.current
              ? SCHEDULED_TASK_POLL_INTERVAL_MS
              : TASKS_POLL_INTERVAL_MS;
          if (snapshot.tasks.length === 0) {
            if (hasPendingSchedulesRef.current || active) return;
            emptyPollsRef.current += 1;
            if (emptyPollsRef.current >= MAX_EMPTY_TASK_POLLS) {
              setPollingActive(false);
            }
            return;
          }
          emptyPollsRef.current = 0;
          if (!active && !hasPendingSchedulesRef.current) {
            setPollingActive(false);
          }
        })
        // 【補足】エラー処理: 破棄済み・所有者変更・daemon 利用不可は無視（利用可否は別の仕組みが扱う）。
        // セッション切断ならポーリング停止、それ以外は警告ログのみで次回ポーリングで再試行する。
        .catch((error: unknown) => {
          if (
            disposed ||
            !owner.isCurrent() ||
            isDaemonUnavailableError(error) ||
            (availability && availability.getSnapshot() !== 'available')
          )
            return;
          if (isSessionDisconnectedError(error)) {
            setPollingActive(false);
            return;
          }
          console.warn('[web-shell] failed to refresh tasks:', error);
        })
        .finally(() => {
          if (tasksRefreshInFlightRef.current === owner) {
            tasksRefreshInFlightRef.current = null;
          }
        });
    };

    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      await refresh();
      if (disposed) return;
      timer = setTimeout(poll, pollIntervalMsRef.current);
    };
    void poll();
    return () => {
      disposed = true;
      if (timer) clearTimeout(timer);
    };
  }, [
    actions,
    availability,
    available,
    connected,
    owner,
    pollingActive,
    scheduledTaskActivityKey,
    sessionId,
    taskActivityActive,
    taskActivityKey,
    tasksPanelActive,
    workflowsEnabled,
  ]);

  const tasksRef = useRef(tasks);
  tasksRef.current = tasks;

  // 【補足】タスクパネル（TasksStatusMessage.tsx）の開閉イベントを window で購読する。
  // 自セッション宛てのイベントだけを扱い、パネルが開いたらポーリングを一時停止、閉じたときに
  // 実行中タスクが残っていればポーリングを再開する。tasksRef を使うのは、tasks を依存配列に
  // 入れずに（＝リスナーの付け外しを繰り返さずに）最新の一覧を参照するため。
  // `event as CustomEvent<...>` は型アサーション（Java のキャストに近いが実行時チェックはない）。
  useEffect(() => {
    const onTasksPanelActive = (event: Event) => {
      const detail = (
        event as CustomEvent<{ active?: boolean; sessionId?: string }>
      ).detail;
      if (detail?.sessionId !== sessionId) return;
      const active = detail?.active === true;
      setTasksPanelActive(active);
      if (!active && hasActiveTask(tasksRef.current)) {
        setPollingActive(true);
      }
    };
    window.addEventListener(TASKS_STATUS_ACTIVE_EVENT, onTasksPanelActive);
    return () =>
      window.removeEventListener(TASKS_STATUS_ACTIVE_EVENT, onTasksPanelActive);
  }, [sessionId]);

  // 【補足】リセット用 effect が走る前のレンダーでも古い所有者の一覧を見せないよう、所有者一致時のみ返す。
  return tasksOwnerRef.current === owner ? tasks : [];
}
