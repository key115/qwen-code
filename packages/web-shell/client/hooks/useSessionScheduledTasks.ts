// 【補足】このファイルの役割: 現在開いている会話（セッション）に紐づく「スケジュール済みタスク」を
// 一覧・操作するための React カスタムフック useSessionScheduledTasks を提供する。
// タスクは 2 種類ある:
//   - durable（永続）: デーモンのワークスペースに保存される cron タスク。HTTP の
//     workspaceActions.listScheduledTasks() 等で取得・更新・削除・手動実行する。
//   - session（セッション限定）: 実行中セッション内の cron / wakeup（/loop などで作られる一時タスク）。
//     ここでは自前で取得せず、App.tsx が useBackgroundTasks の結果を syncSessionTasks() で流し込む。
// 呼び出し元: client/App.tsx（`useSessionScheduledTasks({...})`）。結果はスケジュールタスクのパネルや
// バッジ表示（activeCount / nextRunAt）に使われる。
// 【補足】設計上の注意: 非同期レスポンスが「古い会話・古いワークスペース・古い接続」の状態を
// 上書きしないよう、世代カウンター（*ReqRef / *RevisionRef / scopeGenerationRef）と
// owner guard（useDaemonSessionOwnerGuard）で「まだ同じ文脈か」を何度も確認している。
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { DaemonSessionScheduledTaskStatus } from '@qwen-code/sdk/daemon';
import {
  useActions,
  useDaemonSessionOwnerGuard,
  useWorkspace,
  useWorkspaceActions,
  type DaemonScheduledTask,
} from '@qwen-code/web-shell/daemon-react-sdk';
import {
  useDaemonAvailability,
  useDaemonAvailabilityController,
} from '../daemon/availability-context.js';
import { isDaemonUnavailableError } from '../daemon/availability.js';
import { useI18n } from '../i18n';
import { scheduledTaskRuntimeKey } from '../components/dialogs/scheduledTasksSchedule';
import {
  runScheduledTaskManually,
  type ScheduledTaskRunPrompt,
} from '../utils/scheduledTaskManualRun';

// 【補足】操作失敗時のエラー通知コールバック。fallback は err から文言を取れないときに表示する既定メッセージ。
export type ScheduledTaskActionErrorHandler = (
  err: unknown,
  fallback: string,
) => void;

// 【補足】永続（durable）タスクを UI 表示用に整形したもの。`scope: 'durable'` は文字列リテラル型で、
// SessionScopedScheduledTask の `scope: 'session'` と合わせて判別可能ユニオン（discriminated union）を作る
// （Java の sealed interface + instanceof 分岐に近く、`task.scope === 'session'` で型が絞り込まれる）。
// task には元のデーモン応答をそのまま保持し、更新・実行 API 呼び出し時に使う。
export interface SessionDurableScheduledTask {
  scope: 'durable';
  id: string;
  title: string;
  prompt: string;
  cronExpr: string;
  recurring: boolean;
  enabled: boolean;
  createdAt: number;
  lastFiredAt: number | null;
  nextRunAt: number | null;
  gate: string | null;
  workspaceId?: string;
  task: DaemonScheduledTask;
}

// 【補足】セッション限定タスクの表示用エントリ。source は 'cron'（定期実行）か 'wakeup'（一度だけ起こす予約）。
// expiresAt はセッション側で設定される有効期限（無ければ null）。
export interface SessionScopedScheduledTask {
  scope: 'session';
  source: 'cron' | 'wakeup';
  id: string;
  title: string;
  prompt: string;
  cronExpr: string;
  recurring: boolean;
  enabled: boolean;
  createdAt: number;
  lastFiredAt: number | null;
  nextRunAt: number | null;
  expiresAt: number | null;
  gate?: string;
  task: DaemonSessionScheduledTaskStatus;
}

export type SessionScheduledTask =
  | SessionDurableScheduledTask
  | SessionScopedScheduledTask;

// 【補足】scheduledTaskRuntimeKey はタスクを一意に識別するキーを作る関数（session タスクは source も含める）。
// 呼び出し側がこのフックから import できるよう再エクスポートしている。
export { scheduledTaskRuntimeKey };

export type SessionScheduledTaskLiveState = 'active' | 'paused';

// 【補足】フックの戻り値。主なフィールド:
// - tasks: 両種類を結合・ソート済みの一覧。activeCount / activeSessionCount: 有効なタスク数。
// - nextRunAt: 有効タスクの中で最も早い次回実行時刻（エポックミリ秒）。
// - confirmed*: 削除/キャンセルがサーバーで確定したキー集合（古いポーリング結果で「復活」させないため）。
// - hasLive*Snapshot: 一度でも実データを受け取ったか（初期の空表示と「本当に 0 件」を区別する）。
// - busyIds: 操作中（API 応答待ち）のタスクキー。ボタンの無効化などに使う。
// - toggle/run/delete/cancel*: 各操作。Promise を返す非同期関数。
export interface SessionScheduledTasksResult {
  tasks: readonly SessionScheduledTask[];
  activeCount: number;
  activeSessionCount: number;
  nextRunAt: number | null;
  taskStatusById: ReadonlyMap<string, SessionScheduledTaskLiveState>;
  liveSessionTaskById: ReadonlyMap<string, DaemonSessionScheduledTaskStatus>;
  confirmedDeletedDurableTaskKeys: ReadonlySet<string>;
  isDurableTaskDeletionConfirmed: (task: {
    id: string;
    workspaceId?: string;
    sessionId?: string | null;
  }) => boolean;
  confirmedCancelledSessionTaskIds: ReadonlySet<string>;
  confirmSessionCancellation: (
    taskId: string,
    expectedSessionId?: string,
    source?: 'cron' | 'wakeup',
  ) => void;
  confirmDurableDeletion: (task: {
    id: string;
    workspaceId?: string;
    sessionId?: string | null;
  }) => void;
  hasLiveDurableSnapshot: boolean;
  hasLiveSessionSnapshot: boolean;
  busyIds: ReadonlySet<string>;
  manualRunActive: boolean;
  syncSessionTasks: (
    tasks: readonly DaemonSessionScheduledTaskStatus[],
  ) => void;
  refresh: () => void;
  toggleDurableTask: (task: SessionDurableScheduledTask) => Promise<void>;
  runDurableTask: (task: SessionDurableScheduledTask) => Promise<void>;
  deleteDurableTask: (task: SessionDurableScheduledTask) => Promise<boolean>;
  cancelSessionTask: (task: SessionScopedScheduledTask) => Promise<boolean>;
  cancelSessionTaskById: (
    taskId: string,
    source?: 'cron' | 'wakeup',
  ) => Promise<boolean>;
}

// 【補足】プロンプトから表示用タイトルを作る。最初の空でない行を取り、80 文字を超えたら 77 文字＋「…」に切る。
// Array.from(text) でコードポイント単位に分割するのは、絵文字などサロゲートペア文字を途中で切らないため
// （Java の String.length() が UTF-16 単位なのと同じ問題を避けている）。
function summarizePrompt(prompt: string): string {
  const firstLine = prompt
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .find(Boolean);
  const text = firstLine ?? prompt.trim();
  const codepoints = Array.from(text);
  return codepoints.length > 80 ? `${codepoints.slice(0, 77).join('')}…` : text;
}

// 【補足】デーモンの DaemonScheduledTask を表示用エントリに変換する。名前が無ければプロンプト要約、それも無ければ ID をタイトルにする。
// `...(cond ? { workspaceId } : {})` は条件付きでプロパティを追加するスプレッド構文（undefined のキーを作らないため）。
function toDurableEntry(
  task: DaemonScheduledTask,
  workspaceId?: string,
): SessionDurableScheduledTask {
  return {
    scope: 'durable',
    id: task.id,
    title: task.name?.trim() || summarizePrompt(task.prompt) || task.id,
    prompt: task.prompt,
    cronExpr: task.cron,
    recurring: task.recurring,
    enabled: task.enabled,
    createdAt: task.createdAt,
    lastFiredAt: task.lastFiredAt,
    nextRunAt: task.nextRunAt,
    gate: task.gate ?? null,
    ...(workspaceId !== undefined ? { workspaceId } : {}),
    task,
  };
}

// 【補足】セッション限定タスクの状態を表示用エントリに変換する。enabled が未定義のときは有効扱い（`!== false`）。
function toSessionEntry(
  task: DaemonSessionScheduledTaskStatus,
): SessionScopedScheduledTask {
  return {
    scope: 'session',
    source: task.source,
    id: task.id,
    title: summarizePrompt(task.prompt) || task.id,
    prompt: task.prompt,
    cronExpr: task.cronExpr,
    recurring: task.recurring,
    enabled: task.enabled !== false,
    createdAt: task.createdAt,
    lastFiredAt: task.lastFiredAt,
    nextRunAt: task.nextRunAt,
    expiresAt: task.expiresAt,
    ...(task.gate ? { gate: task.gate } : {}),
    task,
  };
}

// 【補足】フック本体。主な引数:
// - sessionId / workspaceId / workspaceCwd: 対象の会話とワークスペース。
// - connected / durableEnabled: 接続中か、永続タスク機能を使うか。どちらかが偽なら永続タスクは取得しない。
// - onRunPrompt: 手動実行時に、紐づいた会話へプロンプトを実際に投入する関数（App.tsx から渡される）。
// - refreshTrigger: 外部から値を変えると再取得を要求できるカウンター。
export function useSessionScheduledTasks(options: {
  sessionId: string | undefined;
  workspaceId: string | undefined;
  workspaceCwd?: string;
  connected: boolean;
  durableEnabled: boolean;
  /**
   * Actual evidence of scheduling in this conversation. Empty means silent:
   * no always-on durable HTTP probe on ordinary conversation opens.
   *
   * 日本語
   * この会話でスケジューリングが行われた実際の証拠（を表すキー）。空なら何もしない:
   * 普通の会話を開くたびに永続タスク用の HTTP 問い合わせを常に出す、ということはしない。
   */
  activityKey: string;
  /** Session is a dedicated persistent scheduled-task conversation. （このセッションが永続スケジュールタスク専用の会話であるか） */
  durableSeeded?: boolean;
  /**
   * Actual bound-session prompt admission, not the record-only /run route.
   * （紐づいたセッションへ実際にプロンプトを投入する処理。記録だけ行う /run ルートではない）
   */
  onRunPrompt: ScheduledTaskRunPrompt;
  shouldRefuseManualRun?: (task: DaemonScheduledTask) => boolean;
  onOverloadRefused?: () => void;
  onError: ScheduledTaskActionErrorHandler;
  /**
   * App calls this hook above the `<I18nProvider>` it renders, where `useI18n()`
   * falls back to key passthrough. Passing App's translator localizes errors
   * constructed inside the hook and manual-run helper too.
   *
   * 日本語
   * App はこのフックを、自身が描画する `<I18nProvider>` より上で呼ぶため、そこでの `useI18n()` は
   * キーをそのまま返すフォールバックになる。App の翻訳関数を渡すと、フック内部や手動実行ヘルパーで
   * 作られるエラーメッセージも翻訳される。
   */
  translate?: (key: string) => string;
  refreshTrigger?: number;
}): SessionScheduledTasksResult {
  const {
    sessionId,
    workspaceId,
    workspaceCwd,
    connected,
    durableEnabled,
    activityKey,
    durableSeeded = false,
    onRunPrompt,
    shouldRefuseManualRun,
    onOverloadRefused,
    onError,
    translate,
    refreshTrigger = 0,
  } = options;
  const available = useDaemonAvailability() === 'available';
  const availability = useDaemonAvailabilityController();
  const { t: contextTranslate } = useI18n();
  const t = translate ?? contextTranslate;
  const sessionActions = useActions();
  const workspaceActions = useWorkspaceActions();
  const workspace = useWorkspace();
  // 【補足】useRef は再レンダーをまたいで値を保持する箱（変更しても再レンダーしない）。
  // 毎レンダーで最新値を .current に入れておき、非同期処理の完了時に「まだ同じクライアント/スコープか」を比較する。
  const workspaceClientRef = useRef(workspace.client);
  workspaceClientRef.current = workspace.client;
  const scopeRef = useRef({ sessionId, workspaceId });
  scopeRef.current = { sessionId, workspaceId };
  // 【補足】owner guard は「このフックを使っている画面が、まだ同じデーモンセッションの持ち主か」を判定する仕組み。
  // capture() した owner が古くなっていたら取り直す。非同期処理の完了時に owner.isCurrent() で確認する。
  const ownerGuard = useDaemonSessionOwnerGuard();
  const ownerRef = useRef(ownerGuard.capture());
  if (!ownerRef.current?.isCurrent()) ownerRef.current = ownerGuard.capture();
  const owner = ownerRef.current;

  const [durableTasks, setDurableTasks] = useState<DaemonScheduledTask[]>([]);
  const [sessionScopedTasks, setSessionScopedTasks] = useState<
    DaemonSessionScheduledTaskStatus[]
  >([]);
  const [confirmedDeletedDurableTaskKeys, setConfirmedDeletedDurableTaskKeys] =
    useState<ReadonlySet<string>>(() => new Set<string>());
  const [hasLiveDurableSnapshot, setHasLiveDurableSnapshot] = useState(false);
  const [hasLiveSessionSnapshot, setHasLiveSessionSnapshot] = useState(false);
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(
    () => new Set<string>(),
  );
  const [manualRefreshTick, setManualRefreshTick] = useState(0);
  const [manualRunActive, setManualRunActive] = useState(false);
  const manualRunActiveRef = useRef(false);

  // 【補足】世代カウンター群（古い非同期応答を捨てるための番号）:
  // - durableReqRef: 永続タスク一覧リクエストの番号。新しいリクエストや変更操作のたびに +1 し、
  //   応答時に番号が変わっていれば結果を捨てる。
  // - durableRevisionRef: durableEnabled が無効化されたときに +1。
  // - scopeGenerationRef: sessionId / workspaceId が変わったときに +1。
  const durableReqRef = useRef(0);
  const durableRevisionRef = useRef(0);
  const scopeGenerationRef = useRef(0);
  const confirmedCancelledIdsRef = useRef(new Set<string>());
  const [
    confirmedCancelledSessionTaskIds,
    setConfirmedCancelledSessionTaskIds,
  ] = useState<ReadonlySet<string>>(() => new Set<string>());
  const confirmedDeletedDurableTaskKeysRef = useRef(new Set<string>());
  const manualRefreshSessionRef = useRef<string | undefined>(undefined);
  const observedRefreshTriggerRef = useRef(refreshTrigger);

  // 【補足】会話またはワークスペースが切り替わったら、前の会話の状態をすべて捨てる。
  // useLayoutEffect は描画前に同期実行されるので、前の会話のタスクが一瞬表示されることを防げる。
  useLayoutEffect(() => {
    scopeGenerationRef.current += 1;
    confirmedCancelledIdsRef.current.clear();
    setConfirmedCancelledSessionTaskIds(new Set<string>());
    confirmedDeletedDurableTaskKeysRef.current.clear();
    setConfirmedDeletedDurableTaskKeys(new Set());
    manualRefreshSessionRef.current = undefined;
    observedRefreshTriggerRef.current = refreshTrigger;
    durableReqRef.current += 1;
    setDurableTasks([]);
    setSessionScopedTasks([]);
    setHasLiveDurableSnapshot(false);
    setHasLiveSessionSnapshot(false);
    manualRunActiveRef.current = false;
    setManualRunActive(false);
    setBusyIds(new Set());
    // The counter is a baseline only at session/workspace transitions. Later
    // increments are handled as explicit intent by the request effect below.
    // refreshTrigger is only a baseline here, not a scope change.
    // （訳）カウンターが「基準値」として扱われるのは会話/ワークスペース切り替え時だけ。それ以降の増加は、
    // 下のリクエスト用 effect が明示的な再取得要求として扱う。refreshTrigger はここではスコープ変更ではなく基準値にすぎない。
    // 【補足】そのため refreshTrigger を依存配列に入れておらず、下の eslint-disable で警告を抑止している。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId, workspaceId]);

  // 【補足】永続タスク機能が無効になったら、取得済みの永続タスクと関連状態を消し、
  // durableRevisionRef を進めて実行中の応答も無効にする。
  useLayoutEffect(() => {
    if (durableEnabled) return;
    durableRevisionRef.current += 1;
    durableReqRef.current += 1;
    setDurableTasks([]);
    setHasLiveDurableSnapshot(false);
    confirmedDeletedDurableTaskKeysRef.current.clear();
    setConfirmedDeletedDurableTaskKeys(new Set());
    manualRunActiveRef.current = false;
    setManualRunActive(false);
    setBusyIds(new Set());
  }, [durableEnabled]);

  // 【補足】永続タスク一覧を取得する。手順:
  // 1. デーモン利用可・接続中・sessionId あり・durableEnabled の全条件を満たさなければ何もしない。
  // 2. リクエスト番号と revision を控えてから listScheduledTasks() を呼ぶ。
  // 3. 応答時に番号/revision/owner が変わっていれば破棄（より新しい要求があるため）。
  // 4. この会話（sessionId 一致）のタスクだけ残し、削除確定済みキー（[workspaceId, id] の JSON）は除外する。
  // デーモン停止由来のエラーは別の仕組みで表示されるので警告を出さない。
  const fetchDurableTasks = useCallback(async () => {
    if (!available || !connected || !sessionId || !durableEnabled) return;
    if (!workspaceActions?.listScheduledTasks) return;
    if (availability && availability.getSnapshot() !== 'available') return;
    const reqId = ++durableReqRef.current;
    const durableRevision = durableRevisionRef.current;
    await workspaceActions
      .listScheduledTasks(workspaceId)
      .then((list) => {
        if (
          reqId !== durableReqRef.current ||
          durableRevision !== durableRevisionRef.current ||
          !owner.isCurrent()
        ) {
          return;
        }
        setDurableTasks(
          list.filter(
            (task) =>
              task.sessionId === sessionId &&
              !confirmedDeletedDurableTaskKeysRef.current.has(
                JSON.stringify([
                  task.workspaceId ?? workspaceId ?? null,
                  task.id,
                ]),
              ),
          ),
        );
        setHasLiveDurableSnapshot(true);
      })
      .catch((error: unknown) => {
        if (
          reqId !== durableReqRef.current ||
          durableRevision !== durableRevisionRef.current ||
          !owner.isCurrent() ||
          isDaemonUnavailableError(error)
        ) {
          return;
        }
        console.warn(
          '[web-shell] failed to refresh session scheduled tasks:',
          error,
        );
      });
  }, [
    availability,
    available,
    connected,
    durableEnabled,
    owner,
    sessionId,
    workspaceActions,
    workspaceId,
  ]);

  // Only real evidence (cron/loop activity or a dedicated scheduled-task
  // session) or an explicit user-managed panel action opens this request path.
  // Session-scoped snapshots arrive through useBackgroundTasks' shared,
  // activity-gated request channel via syncSessionTasks.
  // （訳）このリクエスト経路が開くのは、実際の証拠（cron / loop の活動、または専用のスケジュールタスク会話）
  // があるか、ユーザーがパネルで明示的に操作したときだけ。セッション限定タスクのスナップショットは、
  // useBackgroundTasks の共有かつ活動に応じて開くリクエスト経路から syncSessionTasks 経由で届く。
  // 【補足】下の effect: refreshTrigger が変化したら無条件で取得し、それ以外は activityKey / durableSeeded /
  // 明示的な再取得のいずれかがある場合のみ取得する。不要な HTTP 呼び出しを抑えるため。
  const hasExplicitRefresh =
    manualRefreshTick > 0 && manualRefreshSessionRef.current === sessionId;
  useEffect(() => {
    if (observedRefreshTriggerRef.current !== refreshTrigger) {
      observedRefreshTriggerRef.current = refreshTrigger;
    } else if (!activityKey && !durableSeeded && !hasExplicitRefresh) {
      return;
    }
    fetchDurableTasks();
  }, [
    fetchDurableTasks,
    activityKey,
    durableSeeded,
    refreshTrigger,
    manualRefreshTick,
    hasExplicitRefresh,
  ]);

  // 【補足】App.tsx が useBackgroundTasks から得たセッション限定タスク一覧をここへ渡す（自前でポーリングしない）。
  const syncSessionTasks = useCallback(
    (incoming: readonly DaemonSessionScheduledTaskStatus[]) => {
      if (!owner.isCurrent()) return;
      // An acknowledged cancellation is newer than any task poll already in
      // flight. Do not resurrect it if that older response arrives later.
      // （訳）確定済みのキャンセルは、すでに送信中のどのポーリングよりも新しい情報。
      // その古い応答が後から届いても、キャンセル済みタスクを復活させない。
      setSessionScopedTasks(
        incoming.filter(
          (task) =>
            !confirmedCancelledIdsRef.current.has(
              scheduledTaskRuntimeKey({ ...task, scope: 'session' }),
            ),
        ),
      );
      setHasLiveSessionSnapshot(true);
    },
    [owner],
  );

  // 【補足】UI の「更新」操作。スコープやクライアントが呼び出し時点から変わっていれば無視する。
  // manualRefreshTick を増やすと上の effect が再実行され、fetchDurableTasks() が走る。
  const refreshClient = workspace.client;
  const refresh = useCallback(() => {
    if (
      scopeRef.current.sessionId !== sessionId ||
      scopeRef.current.workspaceId !== workspaceId ||
      workspaceClientRef.current !== refreshClient
    ) {
      return;
    }
    // Revoke older reads before React starts the replacement request.
    // （訳）React が置き換えのリクエストを始める前に、古い読み込みを無効化しておく。
    durableReqRef.current += 1;
    manualRefreshSessionRef.current = sessionId;
    setManualRefreshTick((n) => n + 1);
  }, [refreshClient, sessionId, workspaceId]);

  // 【補足】タスクを「操作中」集合に追加/削除する。React の state は不変として扱うため、新しい Set を作って置き換える。
  const markBusy = useCallback(
    (task: Parameters<typeof scheduledTaskRuntimeKey>[0], busy: boolean) => {
      const key = scheduledTaskRuntimeKey(task);
      setBusyIds((prev) => {
        const next = new Set(prev);
        if (busy) next.add(key);
        else next.delete(key);
        return next;
      });
    },
    [],
  );

  // 【補足】永続タスクの有効/無効を切り替える。sameScope() はスコープ不変か、isCurrent() はさらに owner も同じかを判定。
  // 返ってきたタスクの id / sessionId が想定と違えば（別ワークスペースに当たった等）エラー扱いにする。
  // 成功時は一覧中の該当タスクだけ置き換え、durableReqRef を進めて進行中の古い一覧取得を捨てる。
  const toggleDurableTask = useCallback(
    async (entry: SessionDurableScheduledTask) => {
      if (!workspaceActions?.updateScheduledTask) return;
      const generation = scopeGenerationRef.current;
      const durableRevision = durableRevisionRef.current;
      const sameScope = () =>
        durableRevisionRef.current === durableRevision &&
        scopeGenerationRef.current === generation;
      const isCurrent = () => sameScope() && owner.isCurrent();
      durableReqRef.current += 1;
      markBusy(entry, true);
      try {
        const updated = await workspaceActions.updateScheduledTask(
          entry.id,
          { enabled: !entry.enabled },
          entry.workspaceId ?? workspaceId,
          entry.task.sessionId ?? null,
        );
        if (!isCurrent()) return;
        if (
          updated.id !== entry.id ||
          (updated.sessionId ?? null) !== (entry.task.sessionId ?? null)
        ) {
          throw new Error(t('scheduledTasks.error.workspaceUnavailable'));
        }
        durableReqRef.current += 1;
        setDurableTasks((prev) =>
          prev.map((item) => (item.id === updated.id ? updated : item)),
        );
      } catch (error) {
        if (sameScope()) onError(error, t('scheduledTasks.error.toggleFailed'));
      } finally {
        if (sameScope()) markBusy(entry, false);
      }
    },
    [markBusy, onError, owner, t, workspaceActions, workspaceId],
  );

  // 【補足】永続タスクを手動で今すぐ実行する。実処理は utils/scheduledTaskManualRun.ts の runScheduledTaskManually()。
  // 同時に実行できる手動実行は 1 つだけ（manualRunActiveRef）。実行中に削除が確定したタスクのエラーは表示しない（isStale）。
  const runDurableTask = useCallback(
    async (entry: SessionDurableScheduledTask) => {
      if (
        !workspaceActions?.runScheduledTask ||
        manualRunActiveRef.current ||
        !owner.isCurrent()
      ) {
        return;
      }
      const generation = scopeGenerationRef.current;
      const durableRevision = durableRevisionRef.current;
      const originalOwner = owner;
      const originalClient = workspaceClientRef.current;
      const sameScope = () =>
        durableRevisionRef.current === durableRevision &&
        scopeGenerationRef.current === generation;
      const isCurrent = () =>
        sameScope() && workspaceClientRef.current === originalClient;
      const deletedTaskKey = JSON.stringify([
        entry.workspaceId ?? workspaceId ?? null,
        entry.id,
      ]);
      // Same-session boundary admits one pending bound run. The ref closes
      // the rapid second-click window before React state renders.
      // （訳）同じセッション内では、保留中の紐づき実行を 1 つだけ受け付ける。React の state が描画に
      // 反映される前の素早い 2 回目クリックを、ref で即座に締め出す。
      manualRunActiveRef.current = true;
      setManualRunActive(true);
      markBusy(entry, true);
      try {
        const resolvedWorkspaceCwd = entry.task.workspaceCwd ?? workspaceCwd;
        await runScheduledTaskManually(
          {
            ...entry.task,
            workspaceId: entry.workspaceId ?? workspaceId,
            ...(resolvedWorkspaceCwd !== undefined
              ? { workspaceCwd: resolvedWorkspaceCwd }
              : {}),
          },
          workspaceActions,
          onRunPrompt,
          t,
          {
            reload: refresh,
            onError: (error, fallback) => {
              if (
                !confirmedDeletedDurableTaskKeysRef.current.has(deletedTaskKey)
              ) {
                onError(error, fallback);
              }
            },
            isCurrent,
            isOwnerCurrent: () => originalOwner.isCurrent(),
            onOneShotError: onError,
            isStale: () =>
              confirmedDeletedDurableTaskKeysRef.current.has(deletedTaskKey),
            shouldRefuseManualRun,
            onOverloadRefused,
          },
        );
      } finally {
        if (sameScope()) {
          manualRunActiveRef.current = false;
          setManualRunActive(false);
          markBusy(entry, false);
        }
      }
    },
    [
      markBusy,
      onError,
      onOverloadRefused,
      onRunPrompt,
      owner,
      refresh,
      shouldRefuseManualRun,
      t,
      workspaceActions,
      workspaceCwd,
      workspaceId,
    ],
  );

  // 【補足】永続タスクの削除が確定したことを記録し、一覧から即座に取り除く。
  // 削除確定キーは以後の一覧取得結果からも除外され、古い応答でタスクが復活するのを防ぐ。
  const confirmDurableDeletion = useCallback(
    (task: { id: string; workspaceId?: string; sessionId?: string | null }) => {
      if (
        !owner.isCurrent() ||
        !durableEnabled ||
        task.sessionId !== sessionId ||
        (task.workspaceId ?? null) !== (workspaceId ?? null)
      )
        return;
      durableReqRef.current += 1;
      const key = JSON.stringify([task.workspaceId ?? null, task.id]);
      confirmedDeletedDurableTaskKeysRef.current.add(key);
      setConfirmedDeletedDurableTaskKeys(
        new Set(confirmedDeletedDurableTaskKeysRef.current),
      );
      setDurableTasks((previous) =>
        previous.filter((item) => item.id !== task.id),
      );
    },
    [durableEnabled, owner, sessionId, workspaceId],
  );

  // 【補足】永続タスクを削除する。成功で true、失敗やスコープ変更で false を返す（呼び出し側は確認ダイアログを閉じる等に使う）。
  const deleteDurableTask = useCallback(
    async (entry: SessionDurableScheduledTask) => {
      if (!workspaceActions?.deleteScheduledTask) return false;
      const generation = scopeGenerationRef.current;
      const durableRevision = durableRevisionRef.current;
      const sameScope = () =>
        durableRevisionRef.current === durableRevision &&
        scopeGenerationRef.current === generation;
      const isCurrent = () => sameScope() && owner.isCurrent();
      durableReqRef.current += 1;
      markBusy(entry, true);
      try {
        await workspaceActions.deleteScheduledTask(
          entry.id,
          entry.workspaceId ?? workspaceId,
          entry.task.sessionId ?? null,
        );
        if (!isCurrent()) return false;
        confirmDurableDeletion({
          ...entry.task,
          workspaceId: entry.workspaceId ?? workspaceId,
        });
        return true;
      } catch (error) {
        if (sameScope()) onError(error, t('scheduledTasks.error.deleteFailed'));
        return false;
      } finally {
        if (sameScope()) markBusy(entry, false);
      }
    },
    [
      confirmDurableDeletion,
      markBusy,
      onError,
      owner,
      t,
      workspaceActions,
      workspaceId,
    ],
  );

  // 【補足】セッション限定タスクのキャンセル確定を記録し、一覧から除く。別セッション宛ての確定は無視する。
  const confirmSessionCancellation = useCallback(
    (
      taskId: string,
      expectedSessionId = sessionId,
      source: 'cron' | 'wakeup' = 'cron',
    ) => {
      if (!owner.isCurrent() || expectedSessionId !== sessionId) return;
      const key = scheduledTaskRuntimeKey({
        id: taskId,
        source,
        scope: 'session',
      });
      confirmedCancelledIdsRef.current.add(key);
      setConfirmedCancelledSessionTaskIds(
        new Set(confirmedCancelledIdsRef.current),
      );
      setSessionScopedTasks((prev) =>
        prev.filter(
          (item) =>
            scheduledTaskRuntimeKey({ ...item, scope: 'session' }) !== key,
        ),
      );
    },
    [owner, sessionId],
  );

  // 【補足】セッション限定タスクを ID 指定でキャンセルする。sessionActions.cancelTask() の結果
  // cancelled が false ならエラー表示し、true なら confirmSessionCancellation() で一覧から除く。
  const cancelSessionTaskById = useCallback(
    async (
      taskId: string,
      source: 'cron' | 'wakeup' = 'cron',
    ): Promise<boolean> => {
      const generation = scopeGenerationRef.current;
      const isCurrent = () =>
        scopeGenerationRef.current === generation && owner.isCurrent();
      const sameScope = () => scopeGenerationRef.current === generation;
      markBusy({ id: taskId, scope: 'session', source }, true);
      try {
        const result = await sessionActions.cancelTask(taskId, 'cron', source);
        if (result.cancelled && isCurrent()) {
          confirmSessionCancellation(taskId, undefined, source);
        }
        if (!result.cancelled && isCurrent()) {
          onError(
            new Error(t('scheduledTasks.error.cancelFailed')),
            t('scheduledTasks.error.cancelFailed'),
          );
        }
        return result.cancelled;
      } catch (error) {
        if (sameScope()) onError(error, t('scheduledTasks.error.cancelFailed'));
        return false;
      } finally {
        if (sameScope()) {
          markBusy({ id: taskId, scope: 'session', source }, false);
        }
      }
    },
    [confirmSessionCancellation, markBusy, onError, owner, sessionActions, t],
  );

  const cancelSessionTask = useCallback(
    async (entry: SessionScopedScheduledTask): Promise<boolean> =>
      cancelSessionTaskById(entry.id, entry.source),
    [cancelSessionTaskById],
  );

  // 【補足】両種類のタスクを結合して並べ替える: 有効なものが先 → 次回実行が早い順（null は最後）→ 作成が古い順。
  // useMemo は依存値が変わったときだけ再計算するキャッシュ。
  const tasks = useMemo<readonly SessionScheduledTask[]>(() => {
    const combined: SessionScheduledTask[] = [
      ...sessionScopedTasks.map(toSessionEntry),
      ...durableTasks.map((task) => toDurableEntry(task, workspaceId)),
    ];
    combined.sort((a, b) => {
      if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
      const aNext = a.nextRunAt ?? Number.POSITIVE_INFINITY;
      const bNext = b.nextRunAt ?? Number.POSITIVE_INFINITY;
      if (aNext !== bNext) return aNext - bNext;
      return a.createdAt - b.createdAt;
    });
    return combined;
  }, [durableTasks, sessionScopedTasks, workspaceId]);

  const activeCount = useMemo(
    () => tasks.filter((task) => task.enabled).length,
    [tasks],
  );

  const activeSessionCount = sessionScopedTasks.filter(
    (task) => task.enabled !== false,
  ).length;

  const nextRunAt = useMemo(() => {
    let earliest: number | null = null;
    for (const task of tasks) {
      if (!task.enabled || task.nextRunAt === null) continue;
      if (earliest === null || task.nextRunAt < earliest) {
        earliest = task.nextRunAt;
      }
    }
    return earliest;
  }, [tasks]);

  // 【補足】次回実行予定時刻に合わせて永続タスク一覧を再取得するタイマー。実行後の lastFiredAt / nextRunAt を反映するため。
  // 待ち時間は最短 30 秒（期限超過時に連続呼び出ししない）、最長 2_147_483_647ms（setTimeout の上限 約 24.8 日）。
  useEffect(() => {
    if (nextRunAt === null) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      if (disposed) return;
      // Settle each read before scheduling the next one, including errors
      // and unchanged past-due responses.
      // （訳）次のタイマーを仕掛けるのは各読み込みが完了してから。エラー時や、期限超過のまま変化しない応答の場合も同様。
      const delay = Math.min(
        Math.max(nextRunAt - Date.now(), 30_000),
        2_147_483_647,
      );
      timer = setTimeout(() => {
        void fetchDurableTasks().then(schedule);
      }, delay);
    };
    schedule();
    return () => {
      disposed = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [fetchDurableTasks, nextRunAt]);

  // 【補足】タスクキー → 'active' / 'paused' の対応表。会話中のタスク表示（ツール結果カード等）で状態を引くのに使う。
  const taskStatusById = useMemo(() => {
    const map = new Map<string, SessionScheduledTaskLiveState>();
    for (const task of tasks) {
      map.set(
        task.scope === 'session' ? scheduledTaskRuntimeKey(task) : task.id,
        task.enabled ? 'active' : 'paused',
      );
    }
    return map;
  }, [tasks]);

  const liveSessionTaskById = useMemo(() => {
    const map = new Map<string, DaemonSessionScheduledTaskStatus>();
    for (const task of sessionScopedTasks) {
      map.set(scheduledTaskRuntimeKey({ ...task, scope: 'session' }), task);
    }
    return map;
  }, [sessionScopedTasks]);

  // 【補足】isDurableTaskDeletionConfirmed は ref を直接読むので、state 更新前でも最新の削除確定を返せる。
  return {
    tasks,
    activeCount,
    activeSessionCount,
    nextRunAt,
    taskStatusById,
    liveSessionTaskById,
    confirmedDeletedDurableTaskKeys,
    isDurableTaskDeletionConfirmed: (task: {
      id: string;
      workspaceId?: string;
      sessionId?: string | null;
    }) =>
      task.sessionId === sessionId &&
      (task.workspaceId ?? null) === (workspaceId ?? null) &&
      confirmedDeletedDurableTaskKeysRef.current.has(
        JSON.stringify([task.workspaceId ?? null, task.id]),
      ),
    confirmedCancelledSessionTaskIds,
    confirmSessionCancellation,
    confirmDurableDeletion,
    hasLiveDurableSnapshot,
    hasLiveSessionSnapshot,
    busyIds,
    manualRunActive,
    syncSessionTasks,
    refresh,
    toggleDurableTask,
    runDurableTask,
    deleteDurableTask,
    cancelSessionTask,
    cancelSessionTaskById,
  };
}
