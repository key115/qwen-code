import { useEffect, useMemo, useReducer, useRef } from 'react';
import { JavaManagedAgentHttpError } from './java-managed-agent-client';
import { managedRequestId } from './managed-session-storage';
import { isManagedTaskTerminal } from './use-managed-tasks';
import type {
  ManagedAgentProvider,
  ManagedTask,
  ManagedTaskCancelOperation,
} from './managed-agent-provider';

// 【補足】このファイルの役割: マネージドセッション内の「タスク」（バックグラウンドで動く
// サブエージェントやシェル処理など。use-managed-tasks.ts 参照）を停止する React フック
// useManagedTaskCancel を提供する。複数タスクのキャンセルを並行して追跡できる。
// 流れ: キャンセル要求（task_cancel オペレーション）を冪等キー付きで送信 → オペレーションが
// completed（キャンセル受理）になるまで照会 → その後タスク自体が終了状態になるまで get で確認。
// 意図（intent）は sessionStorage に保存され、リロード後も追跡を再開できる。
// 主な呼び出し元: ManagedSessionsPage.tsx。戻り値は ManagedTaskPanel.tsx（タスク一覧の停止ボタン）に渡される。

// 【補足】タスク 1 件分のキャンセル意図。accepted=true はキャンセルオペレーションが completed
// （サーバーが停止を受理した）ことを示し、その場合 operationId も必須。
interface CancelIntent {
  sessionId: string;
  taskId: string;
  idempotencyKey: string;
  operationId?: string;
  accepted?: boolean;
}
// 【補足】表示用状態。submitting（送信中）/ stopping（受理済みで停止待ち）/ unconfirmed（結果未確認）/
// failed（失敗）。code はサーバーのエラーコードや storage_unavailable。
export interface ManagedTaskCancelState {
  status: 'submitting' | 'stopping' | 'unconfirmed' | 'failed';
  busy: boolean;
  code?: string;
}

// 【補足】sessionStorage から taskId → 意図 のマップを読み、現在のセッションのもので形式が
// 正しいエントリだけを残す（外部入力として検証する）。
function readIntents(
  key: string,
  sessionId?: string,
): Record<string, CancelIntent> {
  try {
    const value: unknown = JSON.parse(sessionStorage.getItem(key) ?? '{}');
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    return Object.fromEntries(
      Object.entries(value).filter(([taskId, item]) => {
        if (!item || typeof item !== 'object') return false;
        const intent = item as Record<string, unknown>;
        return (
          intent['sessionId'] === sessionId &&
          intent['taskId'] === taskId &&
          typeof intent['idempotencyKey'] === 'string' &&
          !!intent['idempotencyKey'] &&
          (intent['operationId'] === undefined ||
            typeof intent['operationId'] === 'string') &&
          (intent['accepted'] === undefined ||
            typeof intent['accepted'] === 'boolean') &&
          (intent['accepted'] !== true || !!intent['operationId'])
        );
      }),
    ) as Record<string, CancelIntent>;
  } catch {
    return {};
  }
}

function save(key: string, intents: Record<string, CancelIntent>): boolean {
  try {
    if (Object.keys(intents).length)
      sessionStorage.setItem(key, JSON.stringify(intents));
    else sessionStorage.removeItem(key);
    return true;
  } catch {
    return false;
  }
}

// 【補足】ms ミリ秒待つ（signal 中断で即 resolve）。
function wait(signal: AbortSignal, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener('abort', finish, { once: true });
    if (signal.aborted) finish();
  });
}

export function useManagedTaskCancel(
  provider: ManagedAgentProvider,
  clientId: string,
  sessionId: string | undefined,
  snapshots: readonly ManagedTask[],
  refreshTasks: () => void,
  applySnapshot: (task: ManagedTask) => void,
) {
  // 【補足】引数: snapshots = 現在のタスク一覧（use-managed-tasks.ts の結果）、refreshTasks = 一覧の
  // 再読込、applySnapshot = 取得したタスク 1 件を一覧へ反映する関数。
  // 状態は scope（provider + sessionId ごと）に保持し、render() で再描画する設計。
  const [, render] = useReducer((value: number) => value + 1, 0);
  const scope = useMemo(() => {
    const key = `qwen-managed-task-cancel:${JSON.stringify([provider.storageKey, sessionId])}`;
    return {
      key,
      intents: readIntents(key, sessionId),
      states: {} as Record<string, ManagedTaskCancelState>,
      runs: new Map<string, AbortController>(),
      alive: false,
    };
  }, [provider, sessionId]);
  const currentScope = useRef(scope);
  currentScope.current = scope;
  const refreshRef = useRef(refreshTasks);
  refreshRef.current = refreshTasks;
  const applyRef = useRef(applySnapshot);
  applyRef.current = applySnapshot;
  const current = () => scope.alive && currentScope.current === scope;
  function update(taskId: string, state: ManagedTaskCancelState) {
    if (!current()) return;
    scope.states[taskId] = state;
    render();
  }
  // 【補足】タスクのキャンセル追跡を終える（実行中ループを中断し、意図と状態を削除して保存）。
  function clear(taskId: string) {
    scope.runs.get(taskId)?.abort();
    scope.runs.delete(taskId);
    delete scope.intents[taskId];
    delete scope.states[taskId];
    save(scope.key, scope.intents);
    render();
  }

  // 【補足】1 タスクのキャンセルを駆動する。引数 replay=true なら submit（同じ冪等キーで送信/再送）、
  // false なら operationId で照会から始める。freshRequest=true はユーザー操作による初回送信。
  // 全体に 30 秒のタイムアウトをかける。ループの流れ:
  // 1. オペレーションの種別・セッション・タスク・operationId を検証。受理後に completed 以外へ
  //    戻ったら異常として例外にする。
  // 2. failed → 意図を消して失敗表示。completed → 受理済みとして stopping 表示にし、タスクを get して
  //    一覧へ反映、タスクが終了状態なら追跡終了。recovery_blocked → 結果未確認で一旦終了。
  // 3. pending / running → 1 秒, 2 秒, 3 秒（上限）と間隔を延ばしながら再照会する。
  async function run(
    original: CancelIntent,
    replay: boolean,
    freshRequest = false,
  ) {
    const api = provider.tasks?.cancel;
    if (!current() || !api || scope.runs.has(original.taskId)) return;
    const abort = new AbortController();
    scope.runs.set(original.taskId, abort);
    const owns = () => current() && scope.runs.get(original.taskId) === abort;
    const timer = setTimeout(() => abort.abort(), 30_000);
    let intent = original;
    let accepted = original.accepted === true;
    let received = false;
    update(intent.taskId, {
      status: accepted ? 'stopping' : 'submitting',
      busy: true,
    });
    try {
      const request = { clientId, signal: abort.signal };
      let operation: ManagedTaskCancelOperation = replay
        ? await api.submit(intent.sessionId, intent.taskId, {
            ...request,
            idempotencyKey: intent.idempotencyKey,
          })
        : await api.query(
            intent.sessionId,
            intent.taskId,
            intent.operationId!,
            request,
          );
      received = true;
      let delay = 1_000;
      while (owns()) {
        abort.signal.throwIfAborted();
        if (
          operation.type !== 'task_cancel' ||
          operation.sessionId !== intent.sessionId ||
          operation.taskId !== intent.taskId ||
          !operation.operationId ||
          (intent.operationId && operation.operationId !== intent.operationId)
        )
          throw new Error('Task cancel operation identity mismatch');
        if (accepted && operation.status !== 'completed')
          throw new Error('Task cancel operation status regressed');
        intent = {
          ...intent,
          operationId: operation.operationId,
          ...(operation.status === 'completed' ? { accepted: true } : {}),
        };
        scope.intents[intent.taskId] = intent;
        const stored = save(scope.key, scope.intents);
        if (operation.status === 'failed') {
          clear(intent.taskId);
          update(intent.taskId, {
            status: 'failed',
            busy: false,
            code: operation.failureCode ?? 'unknown_failure',
          });
          refreshRef.current();
          return;
        }
        if (operation.status === 'completed') {
          if (!accepted) refreshRef.current();
          accepted = true;
          update(intent.taskId, {
            status: 'stopping',
            busy: true,
            code: stored ? undefined : 'storage_unavailable',
          });
          const task = await provider.tasks!.get(
            intent.sessionId,
            intent.taskId,
            request,
          );
          if (!owns()) return;
          if (
            task.sessionId !== intent.sessionId ||
            task.taskId !== intent.taskId
          )
            throw new Error('Task identity mismatch');
          applyRef.current(task);
          if (isManagedTaskTerminal(task)) {
            clear(intent.taskId);
            refreshRef.current();
            return;
          }
        } else if (operation.status === 'recovery_blocked') {
          update(intent.taskId, {
            status: 'unconfirmed',
            busy: false,
            code: operation.failureCode,
          });
          return;
        } else if (
          operation.status !== 'pending' &&
          operation.status !== 'running'
        ) {
          throw new Error('Invalid task cancel operation status');
        }
        await wait(abort.signal, delay);
        abort.signal.throwIfAborted();
        delay = Math.min(delay + 1_000, 3_000);
        if (!accepted)
          operation = await api.query(
            intent.sessionId,
            intent.taskId,
            intent.operationId!,
            request,
          );
      }
    } catch (error) {
      if (!owns()) return;
      const code =
        error instanceof JavaManagedAgentHttpError ? error.code : undefined;
      // A first POST rejection proves no admission. A replay rejection cannot
      // disprove the operation whose reply was lost, including revoked access.
      //
      // 日本語
      // 初回 POST が拒否されたなら、受理されていないことが証明される。再送（replay）の拒否では、
      // 応答が失われた元のオペレーションが存在しないとは言い切れない（アクセス権が取り消された場合も含む）。
      // 【補足】そのため、初回送信で応答を一度も受け取っていない 400/403/404/409 の場合だけ確定失敗とし、
      // それ以外は意図を残して結果未確認（受理済みなら stopping）とする。
      if (
        freshRequest &&
        !received &&
        error instanceof JavaManagedAgentHttpError &&
        [400, 403, 404, 409].includes(error.status)
      ) {
        clear(original.taskId);
        update(original.taskId, { status: 'failed', busy: false, code });
        refreshRef.current();
      } else
        update(original.taskId, {
          status: accepted ? 'stopping' : 'unconfirmed',
          busy: false,
          code,
        });
    } finally {
      clearTimeout(timer);
      if (owns()) {
        scope.runs.delete(original.taskId);
        const state = scope.states[original.taskId];
        if (state) update(original.taskId, { ...state, busy: false });
      }
    }
  }
  // 【補足】マウント時、operationId を持つ保存済み意図の追跡を照会から再開する（operationId の無い
  // 意図は自動では再送せず、resume() による明示的な操作を待つ）。アンマウントで全ループを中断。
  useEffect(() => {
    scope.alive = true;
    for (const intent of Object.values(scope.intents)) {
      if (intent.operationId) void run(intent, false);
    }
    return () => {
      scope.alive = false;
      for (const abort of scope.runs.values()) abort.abort();
      scope.runs.clear();
    };
    // The scope owns recovery for one provider identity and Session.
    // （訳: scope は 1 つのプロバイダー識別とセッションについての復旧処理を所有する。）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope]);

  // 【補足】タスク一覧で終了状態になったタスクのキャンセル追跡を片付ける。対象は、停止待ち（stopping）
  // のもの、または「既に操作中/操作不可/既に終了」という理由で失敗表示しているもの（タスクが終わった
  // 以上、その失敗表示は意味を失うため）。
  useEffect(() => {
    for (const task of snapshots) {
      if (
        task.sessionId === sessionId &&
        isManagedTaskTerminal(task) &&
        (scope.states[task.taskId]?.status === 'stopping' ||
          (!scope.intents[task.taskId] &&
            scope.states[task.taskId]?.status === 'failed' &&
            [
              'session_operation_active',
              'task_action_unavailable',
              'task_already_settled',
            ].includes(scope.states[task.taskId].code ?? '')))
      )
        clear(task.taskId);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope, snapshots, sessionId]);

  // 【補足】公開 API:
  // - states: 意図があるタスクは既定で unconfirmed とし、実際の状態があれば上書きする。
  //   `satisfies` は値が型に適合するか検査しつつ、値の推論型は保つ TS 4.9+ の演算子。
  // - pendingTaskIds: キャンセル意図を持つタスク ID。
  // - submit(task): キャンセル可能なタスクに対して新しい意図を保存してから送信する。
  // - resume(taskId): 未確認の意図を再開する（operationId が無ければ同じ冪等キーで再送）。
  return {
    states: {
      ...Object.fromEntries(
        Object.keys(scope.intents).map((taskId) => [
          taskId,
          {
            status: 'unconfirmed',
            busy: false,
          } satisfies ManagedTaskCancelState,
        ]),
      ),
      ...scope.states,
    } as Record<string, ManagedTaskCancelState>,
    pendingTaskIds: Object.keys(scope.intents),
    async submit(task: ManagedTask) {
      if (
        !sessionId ||
        !current() ||
        !provider.tasks?.cancel ||
        task.sessionId !== sessionId ||
        !task.actionCapabilities.includes('cancel') ||
        scope.intents[task.taskId]
      )
        return;
      const intent: CancelIntent = {
        sessionId,
        taskId: task.taskId,
        idempotencyKey: managedRequestId(),
      };
      const intents = { ...scope.intents, [task.taskId]: intent };
      if (!save(scope.key, intents)) {
        update(task.taskId, {
          status: 'failed',
          busy: false,
          code: 'storage_unavailable',
        });
        return;
      }
      scope.intents = intents;
      await run(intent, true, true);
    },
    resume(taskId: string) {
      const intent = scope.intents[taskId];
      if (intent) return run(intent, !intent.operationId);
      return Promise.resolve();
    },
  };
}
