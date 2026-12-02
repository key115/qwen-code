import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import { Badge } from '../ui/badge';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '../ui/dialog';
import { sanitizeControlChars } from '../messages/toolFormatting';
import { ManagedArtifactContent } from './ManagedToolResultPanel';
import { JavaManagedAgentHttpError } from './java-managed-agent-client';
import type {
  ManagedArtifact,
  ManagedToolResultReader,
} from './managed-tool-result-types';
import type { ManagedTask } from './managed-agent-provider';
import type { useManagedTasks } from './use-managed-tasks';
import type {
  ManagedTaskCancelState,
  useManagedTaskCancel,
} from './use-managed-task-cancel';

// 【補足】このファイルの役割: マネージドセッションの「バックグラウンドタスク」パネル。
// 子エージェント（child_agent）、ワークフロー、バックグラウンドシェル、モニター等、セッションが
// 非同期に走らせているタスクの一覧・詳細・イベント履歴・成果物（artifact）を表示し、キャンセル操作を提供する。
// - 一覧/詳細/イベントの取得とポーリング: ./use-managed-tasks.ts の useManagedTasks()
// - キャンセル要求（確認・再送・状態管理）: ./use-managed-task-cancel.ts の useManagedTaskCancel()
// 呼び出し元: ./ManagedSessionsPage.tsx が <ManagedTaskPanel> を描画し、taskCancelMessage() も同ファイルで再利用する。
// 画面幅が広いとき（wide）は右側の aside として、狭いときはモーダルダイアログとして表示する。

// 【補足】キャンセル状態（submitting / stopping / unconfirmed / failed）を i18n キーに変換する。
// 例: status が 'stopping' なら 'managed.tasks.cancel.stopping'。
export function taskCancelMessage(state: ManagedTaskCancelState): string {
  return `managed.tasks.cancel.${state.status}`;
}

// 【補足】サーバー（Java managed-agent-server）が返すエラーコードを、ユーザー向け文言の i18n キーに対応付ける。
// 権限系（task_forbidden / actor_*）は「権限なし」、未知のコードや code なしは汎用の「読み込み失敗」にまとめる。
function taskErrorKey(code?: string): string {
  switch (code) {
    case 'task_forbidden':
    case 'actor_required':
    case 'actor_scope_mismatch':
      return 'managed.tasks.forbidden';
    case 'session_operation_active':
      return 'managed.tasks.operationBusy';
    case 'session_not_active':
      return 'managed.tasks.sessionInactive';
    case 'task_action_unavailable':
    case 'task_already_settled':
      return 'managed.tasks.actionUnavailable';
    case 'workspace_unavailable':
      return 'managed.tasks.workspaceUnavailable';
    case 'task_not_found':
    case 'session_not_found':
      return 'managed.tasks.notFound';
    case 'storage_unavailable':
      return 'managed.tasks.storage';
    default:
      return 'managed.tasks.readFailed';
  }
}

// Typed by the generated union, so a label for a kind the contract does
// not name fails the type check; a newer server's kind still reads as other.
//
// 日本語
// 要素の型を生成コード（OpenAPI から生成した ManagedTask['kind'] のユニオン型）で縛っているので、
// API 契約に存在しない kind を書くと型チェックで失敗する。一方、より新しいサーバーが
// 未知の kind を返しても、実行時には 'other' として表示される。
// 【補足】ManagedTask['kind'] は「ManagedTask 型の kind プロパティの型」を取り出すインデックスアクセス型。
const TASK_KINDS = new Set<ManagedTask['kind']>([
  'child_agent',
  'workflow',
  'background_shell',
  'monitor',
  'automation_run',
  'channel_delivery',
]);

// 【補足】タスク種別を表示用 i18n キーに変換する（既知でなければ 'managed.tasks.kind.other'）。
function taskKindKey(kind: ManagedTask['kind']): string {
  return `managed.tasks.kind.${TASK_KINDS.has(kind) ? kind : 'other'}`;
}

// 【補足】タスクパネル本体。主な props:
// - wide: true なら横並びの aside、false ならダイアログで表示。
// - tasks / cancel: それぞれ useManagedTasks() / useManagedTaskCancel() の戻り値（状態と操作関数）。
// - canCancel: このセッションでキャンセル操作が許可されているか。
// - reader: 成果物（artifact）を読み出す API。無ければ成果物ボタンは無効。
// - onClose / restoreFocus: 閉じる処理と、閉じた後にフォーカスを元のボタンへ戻す処理（アクセシビリティ）。
// - waitingSessions: 承認待ちになっている子セッション ID の集合（「承認待ち」バッジ表示用）。
// - onOpenChild: 子エージェントのセッションを開くコールバック。
export function ManagedTaskPanel({
  wide,
  tasks,
  cancel,
  canCancel,
  reader,
  clientId,
  sessionId,
  onClose,
  restoreFocus,
  waitingSessions,
  onOpenChild,
}: {
  wide: boolean;
  tasks: ReturnType<typeof useManagedTasks>;
  cancel: ReturnType<typeof useManagedTaskCancel>;
  canCancel: boolean;
  reader?: ManagedToolResultReader;
  clientId: string;
  sessionId: string;
  onClose: () => void;
  restoreFocus: () => void;
  waitingSessions?: ReadonlySet<string>;
  onOpenChild?: (sessionId: string) => void;
}) {
  const { t, language } = useI18n();
  const heading = useId();
  const listRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const scroll = useRef(0);
  // 【補足】scroll: 一覧のスクロール位置を覚えておく ref。詳細から一覧に戻ったとき位置を復元する。
  // confirm: キャンセル確認 UI を出している taskId（undefined なら確認中のタスクなし）。
  // artifactId: 詳細画面で表示中の成果物 ID。
  const [confirm, setConfirm] = useState<string>();
  const confirmRef = useRef<HTMLButtonElement>(null);
  const [artifactId, setArtifactId] = useState<string>();
  // 【補足】選択タスクが変わったら、キャンセル確認と成果物表示をリセットする。
  useEffect(() => {
    setConfirm(undefined);
    setArtifactId(undefined);
  }, [tasks.selectedId]);
  // 【補足】useLayoutEffect は DOM 更新直後・画面描画前に同期実行されるフック。
  // 一覧に戻ったときのスクロール復元とフォーカス移動を、ちらつき無く行うために useEffect ではなくこちらを使う。
  useLayoutEffect(() => {
    if (!tasks.selectedId && listRef.current)
      listRef.current.scrollTop = scroll.current;
    bodyRef.current?.focus();
  }, [tasks.selectedId]);
  // 【補足】確認 UI を出したら「キャンセルを確定」ボタンへ、閉じたら本文コンテナへフォーカスを移す。
  useLayoutEffect(() => {
    if (confirm) confirmRef.current?.focus();
    else bodyRef.current?.focus();
  }, [confirm]);
  // 【補足】エポックミリ秒を UI 言語のロケールで日時表示する。未設定なら「未開始」。
  const time = (value?: number) =>
    value === undefined
      ? t('managed.tasks.notStarted')
      : new Date(value).toLocaleString(language);
  const task = tasks.task;
  // 【補足】aside 表示（wide）のときは自前でフォーカスを戻す。ダイアログ表示時は
  // DialogContent の onCloseAutoFocus 側で restoreFocus() を呼ぶので、ここでは呼ばない。
  const close = () => {
    onClose();
    if (wide) restoreFocus();
  };
  // 【補足】タスクごとのキャンセル状態表示。状態が無ければ何も描画しない。
  // pendingTaskIds は sessionStorage に記録済みで結果が未確定のキャンセル要求。処理中（busy）でなければ
  // 「続行」ボタンで同じ要求を再送（resume）できる（リロードや通信断の後でも二重送信を避けて再開するため）。
  const status = (taskId: string) => {
    const state = cancel.states[taskId];
    if (!state) return null;
    return (
      <div className="space-y-1" data-task-cancel-status={taskId}>
        <p role="status">{t(taskCancelMessage(state))}</p>
        {state.code && (
          <p className="text-muted-foreground">{t(taskErrorKey(state.code))}</p>
        )}
        {cancel.pendingTaskIds.includes(taskId) && !state.busy && (
          <Button
            variant="outline"
            size="sm"
            onClick={() => void cancel.resume(taskId)}
          >
            {t('managed.tasks.continue')}
          </Button>
        )}
      </div>
    );
  };
  // 【補足】キャンセル操作 UI。誤操作防止のため 2 段階:
  //   1. 「キャンセルを要求」ボタン → confirm にこの taskId をセットして確認 UI を表示
  //   2. 「キャンセルを確定」で cancel.submit(task)、「実行を続ける」で確認を閉じる
  // 表示条件: canCancel が true、タスクの actionCapabilities に 'cancel' があり（サーバーが許可）、
  // かつ既に停止要求済み（stopRequested）でないこと。未確定の要求があるときは状態表示だけを返す。
  const cancelControl = (task: ManagedTask) => {
    const state = cancel.states[task.taskId];
    if (cancel.pendingTaskIds.includes(task.taskId)) return status(task.taskId);
    return (
      <div className="space-y-2">
        {status(task.taskId)}
        {canCancel &&
          task.actionCapabilities.includes('cancel') &&
          !task.stopRequested &&
          (confirm === task.taskId ? (
            <div className="space-y-2">
              <p>{t('managed.tasks.confirmDescription')}</p>
              <div className="flex gap-2">
                <Button
                  ref={confirmRef}
                  variant="destructive"
                  size="sm"
                  onClick={() => {
                    setConfirm(undefined);
                    void cancel.submit(task);
                  }}
                >
                  {t('managed.tasks.confirmCancel')}
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => setConfirm(undefined)}
                >
                  {t('managed.tasks.keepRunning')}
                </Button>
              </div>
            </div>
          ) : (
            <Button
              variant="outline"
              size="sm"
              disabled={state?.busy}
              onClick={() => setConfirm(task.taskId)}
            >
              {t('managed.tasks.requestCancel')}
            </Button>
          ))}
      </div>
    );
  };

  // 【補足】一覧・詳細で共通の付加情報: 子セッションが承認待ちならバッジ、停止要求済みで
  // まだ終了状態（completed/failed/cancelled）でなければ「停止中」、承認モードがあればその値を表示する。
  const childStatus = (task: ManagedTask) => (
    <>
      {task.childSessionId && waitingSessions?.has(task.childSessionId) && (
        <Badge variant="outline">{t('managed.tasks.awaitingApproval')}</Badge>
      )}
      {task.stopRequested &&
        !['completed', 'failed', 'cancelled'].includes(task.state) && (
          <p role="status">{t('managed.tasks.cancel.stopping')}</p>
        )}
      {task.approvalMode && (
        <p>
          {t('managed.tasks.approvalMode')}: {task.approvalMode}
        </p>
      )}
    </>
  );

  // 【補足】パネル本文（aside とダイアログで共用）。構成:
  //   - 上部ボタン: 戻る（詳細表示時のみ）、再読み込み、閉じる。エラー・稼働中の子エージェント数・読み込み中表示。
  //   - selectedId なし（一覧）: タスクカード（種別 + taskId 先頭 8 文字、状態バッジ、作成日時、キャンセル UI）、
  //     空表示、前後ページ送り、現在ページに無い未確定キャンセル要求の状態表示。
  //   - selectedId あり（詳細）: 種別・ID・状態・子セッションを開くボタン、作成/開始/終了日時、経過秒数
  //     （未終了なら現在時刻まで）、ランタイム状態、キャンセル UI。続いてイベント履歴（state_changed /
  //     output / artifact のみ表示。output は制御文字を除去してから表示）、カーソル期限切れで履歴が
  //     欠けた場合の注意（historyGap）、さらに読み込み、成果物一覧と選択した成果物の内容（TaskArtifact）。
  // tabIndex={-1} はスクリプトからのフォーカスだけを許可し、Tab 移動の対象にはしない指定。
  const body = (
    <div
      ref={bodyRef}
      tabIndex={-1}
      className="flex min-h-0 flex-1 flex-col gap-3 outline-none"
    >
      <div className="flex shrink-0 flex-wrap gap-2">
        {tasks.selectedId && (
          <Button variant="ghost" size="sm" onClick={() => tasks.select()}>
            {t('managed.tasks.back')}
          </Button>
        )}
        <Button
          variant="outline"
          size="sm"
          onClick={tasks.refresh}
          disabled={tasks.loading}
        >
          {t('managed.refresh')}
        </Button>
        <Button variant="ghost" size="sm" onClick={close}>
          {t('managed.tasks.close')}
        </Button>
      </div>
      {tasks.error !== undefined && (
        <p role="alert" className="text-destructive">
          {t(
            taskErrorKey(
              tasks.error instanceof JavaManagedAgentHttpError
                ? tasks.error.code
                : undefined,
            ),
          )}
        </p>
      )}
      {tasks.page.activeChildCount !== undefined && (
        <p role="status">
          {t('managed.tasks.activeChildren', {
            count: tasks.page.activeChildCount,
          })}
        </p>
      )}
      {tasks.loading && <p role="status">{t('managed.loading')}</p>}
      {!tasks.selectedId ? (
        <div
          ref={listRef}
          className="min-h-0 flex-1 space-y-3 overflow-y-auto"
          onScroll={(event) => {
            scroll.current = event.currentTarget.scrollTop;
          }}
        >
          {tasks.page.data.map((task) => (
            <div key={task.taskId} className="space-y-2 rounded-md border p-3">
              <Button
                variant="ghost"
                className="h-auto w-full justify-start whitespace-normal text-left"
                onClick={() => tasks.select(task.taskId)}
              >
                {t(taskKindKey(task.kind))} ·{' '}
                {task.taskId.replace(/^task_/, '').slice(0, 8)}
              </Button>
              <Badge variant="secondary">
                {t(`managed.tasks.state.${task.state}`)}
              </Badge>
              {childStatus(task)}
              <p className="text-muted-foreground">{time(task.createdAt)}</p>
              {cancelControl(task)}
            </div>
          ))}
          {!tasks.loading &&
            tasks.error === undefined &&
            !tasks.page.data.length && (
              <p className="text-muted-foreground">
                {t(
                  tasks.page.hasMore || tasks.hasPrevious
                    ? 'managed.tasks.emptyPage'
                    : 'managed.tasks.empty',
                )}
              </p>
            )}
          <div className="flex gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={!tasks.hasPrevious || tasks.loading}
              onClick={tasks.previous}
            >
              {t('managed.tasks.previous')}
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={!tasks.page.hasMore || tasks.loading}
              onClick={tasks.next}
            >
              {t('managed.tasks.next')}
            </Button>
          </div>
          {cancel.pendingTaskIds
            .filter((id) => !tasks.page.data.some((task) => task.taskId === id))
            .map((id) => (
              <div key={id} className="rounded-md border p-3">
                <p className="break-all">{id}</p>
                {status(id)}
              </div>
            ))}
        </div>
      ) : (
        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto">
          {!task && !tasks.loading && tasks.error === undefined && (
            <p role="status">{t('managed.loading')}</p>
          )}
          {task && (
            <>
              <p className="font-medium">{t(taskKindKey(task.kind))}</p>
              <p className="break-all">{task.taskId}</p>
              <Badge variant="secondary">
                {t(`managed.tasks.state.${task.state}`)}
              </Badge>
              {childStatus(task)}
              {task.childSessionId && onOpenChild && (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => onOpenChild(task.childSessionId!)}
                >
                  {t('managed.tasks.viewChild')}
                </Button>
              )}
              <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-2 [&>dt]:text-muted-foreground [&>dd]:break-all">
                <dt>{t('managed.tasks.created')}</dt>
                <dd>{time(task.createdAt)}</dd>
                <dt>{t('managed.tasks.started')}</dt>
                <dd>{time(task.startedAt)}</dd>
                <dt>{t('managed.tasks.settled')}</dt>
                <dd>
                  {task.settledAt
                    ? time(task.settledAt)
                    : t('managed.tasks.unsettled')}
                </dd>
                {task.startedAt !== undefined && (
                  <>
                    <dt>{t('managed.tasks.elapsed')}</dt>
                    <dd>
                      {t('managed.tasks.seconds', {
                        seconds: Math.max(
                          0,
                          Math.floor(
                            ((task.settledAt ?? Date.now()) - task.startedAt) /
                              1000,
                          ),
                        ),
                      })}
                    </dd>
                  </>
                )}
                {task.runtimeState && (
                  <>
                    <dt>{t('managed.runtime')}</dt>
                    <dd>{t(`managed.tasks.runtime.${task.runtimeState}`)}</dd>
                  </>
                )}
              </dl>
              {cancelControl(task)}
            </>
          )}
          <h3 className="font-medium">{t('managed.tasks.events')}</h3>
          {tasks.historyGap && (
            <p role="status">{t('managed.tasks.historyGap')}</p>
          )}
          <ol className="space-y-2">
            {tasks.events.flatMap((event) => {
              if (
                event.type !== 'state_changed' &&
                event.type !== 'output' &&
                event.type !== 'artifact'
              )
                return [];
              return (
                <li key={event.cursor} className="rounded-md border p-2">
                  <p className="text-muted-foreground">
                    {time(event.createdAt)}
                  </p>
                  {event.type === 'state_changed' && event.state && (
                    <p>{t(`managed.tasks.state.${event.state}`)}</p>
                  )}
                  {event.type === 'state_changed' && event.runtimeState && (
                    <p>
                      {t('managed.runtime')}:{' '}
                      {t(`managed.tasks.runtime.${event.runtimeState}`)}
                    </p>
                  )}
                  {event.type === 'output' && (
                    <pre className="whitespace-pre-wrap break-words">
                      {sanitizeControlChars(event.text ?? '')}
                    </pre>
                  )}
                  {event.truncated && (
                    <p>{t('managed.result.previewTruncated')}</p>
                  )}
                  {event.type === 'artifact' && (
                    <p className="break-all">{event.artifactId}</p>
                  )}
                </li>
              );
            })}
          </ol>
          {!tasks.events.length &&
            !tasks.loading &&
            tasks.error === undefined && <p>{t('managed.tasks.noEvents')}</p>}
          {tasks.moreEvents && (
            <Button
              variant="outline"
              size="sm"
              disabled={tasks.loading}
              onClick={tasks.loadMoreEvents}
            >
              {t('managed.more')}
            </Button>
          )}
          <h3 className="font-medium">{t('managed.result.outputs')}</h3>
          {task && !task.artifactRefs.length && (
            <p>{t('managed.tasks.noArtifacts')}</p>
          )}
          {task?.artifactRefs.map((id) => (
            <Button
              key={id}
              variant="outline"
              size="sm"
              className="max-w-full"
              disabled={!reader}
              onClick={() => setArtifactId(id)}
            >
              <span className="truncate">{id}</span>
            </Button>
          ))}
          {artifactId && reader && (
            <TaskArtifact
              key={`${sessionId}:${artifactId}`}
              sessionId={sessionId}
              artifactId={artifactId}
              reader={reader}
              clientId={clientId}
            />
          )}
        </div>
      )}
    </div>
  );

  // 【補足】広い画面では右側の常設パネル、狭い画面では常時 open のモーダルとして描画する。
  // ダイアログを閉じたときの既定のフォーカス移動は preventDefault で止め、restoreFocus() で呼び出し元へ戻す。
  if (wide)
    return (
      <aside
        className="flex w-[360px] min-h-0 flex-col gap-3 rounded-md border p-3"
        aria-labelledby={heading}
        data-managed-task-panel="side"
      >
        <h2 id={heading} className="font-medium">
          {t('managed.tasks.title')}
        </h2>
        {body}
      </aside>
    );
  return (
    <Dialog
      open
      onOpenChange={(value) => {
        if (!value) onClose();
      }}
    >
      <DialogContent
        className="flex h-[90vh] flex-col sm:max-w-lg"
        showCloseButton={false}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          restoreFocus();
        }}
      >
        <DialogHeader>
          <DialogTitle>{t('managed.tasks.title')}</DialogTitle>
          <DialogDescription>
            {t('managed.tasks.description')}
          </DialogDescription>
        </DialogHeader>
        <div
          className="flex min-h-0 flex-1 flex-col"
          data-managed-task-panel="dialog"
        >
          {body}
        </div>
      </DialogContent>
    </Dialog>
  );
}

// 【補足】タスクの成果物（artifact）1 件を読み込んで表示するコンポーネント。
// 呼び出し側は key に `${sessionId}:${artifactId}` を指定しており、対象が変わると再マウントされて状態がリセットされる。
function TaskArtifact({
  sessionId,
  artifactId,
  reader,
  clientId,
}: {
  sessionId: string;
  artifactId: string;
  reader: ManagedToolResultReader;
  clientId: string;
}) {
  const { t } = useI18n();
  const [artifact, setArtifact] = useState<ManagedArtifact>();
  const [error, setError] = useState(false);
  // 【補足】非同期読み込みの流れ:
  //   1. AbortController を作り、その signal を API 呼び出しに渡す（Java の Future.cancel に近い中断手段）。
  //   2. 応答の session_id / id が要求と一致しなければ例外にする（別セッションの成果物を誤表示しない防御）。
  //   3. アンマウントや依存値の変化時にはクリーンアップで abort() し、以降の setState を抑止する。
  useEffect(() => {
    const abort = new AbortController();
    void reader
      .getArtifact(sessionId, artifactId, { clientId, signal: abort.signal })
      .then((response) => {
        if (abort.signal.aborted) return;
        if (
          response.artifact.session_id !== sessionId ||
          response.artifact.id !== artifactId
        )
          throw new Error('Task artifact identity mismatch');
        setArtifact(response.artifact);
      })
      .catch(() => {
        if (!abort.signal.aborted) setError(true);
      });
    return () => abort.abort();
  }, [sessionId, artifactId, reader, clientId]);
  if (error) return <p role="alert">{t('managed.tasks.readFailed')}</p>;
  return artifact ? (
    <ManagedArtifactContent
      artifact={artifact}
      reader={reader}
      clientId={clientId}
    />
  ) : (
    <p role="status">{t('managed.loading')}</p>
  );
}
