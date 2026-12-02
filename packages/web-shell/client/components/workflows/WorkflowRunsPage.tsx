// 【補足】このファイルの役割: 「ワークフロー実行」ページ。3 つのタブを持つ:
//   - saved:   保存済みワークフロー定義（プロジェクト / ユーザー / 拡張機能）の一覧。詳細の展開と実行。
//   - active:  実行中（running / pausing / paused）のワークフロータスク。
//   - history: 終了したワークフロータスク。
// - 呼び出し元: client/App.tsx（<WorkflowRunsPage ... />）。
// - デーモンとの通信は daemon-react-sdk の useActions()（getWorkflowTasks / readSavedWorkflow /
//   runSavedWorkflow / refreshCommands）経由。保存済み定義の一覧は useConnection().supportedCommands から得る。
// - active / history タブの中身は ../messages/TasksStatusMessage.tsx に委譲し、そのポーリングで最新化される。
// 非同期処理の結果が「古いリクエスト」や「別セッション」のものなら捨てる世代番号（generation）方式が要点。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  DaemonSessionSavedWorkflowDetail,
  DaemonSessionSupportedCommandsStatus,
  DaemonSessionTaskWithWorkflowStatus,
  DaemonSessionWorkflowTasksStatus,
} from '@qwen-code/sdk/daemon';
import {
  useActions,
  useConnection,
} from '@qwen-code/web-shell/daemon-react-sdk';
import {
  ChevronRightIcon,
  CirclePlayIcon,
  FileCode2Icon,
  HistoryIcon,
  PlayIcon,
  PlusIcon,
  RefreshCwIcon,
} from 'lucide-react';
import type { OpenSubagentDetails } from '../../subagentDetailsContext';
import { useI18n } from '../../i18n';
import { formatRuntime } from '../../utils/formatRuntime';
import { formatTimestamp } from '../MessageTimestamp';
import { Markdown } from '../messages/Markdown';
import { TasksStatusMessage } from '../messages/TasksStatusMessage';
import { Badge } from '../ui/badge';
import { Button } from '../ui/button';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../ui/tabs';
import styles from './WorkflowRunsPage.module.css';

type WorkflowTab = 'saved' | 'active' | 'history';
// 【補足】savedWorkflows 配列の要素型を取り出す型演算。NonNullable で undefined を除き、
// `[number]` で配列要素型を得る（Java のジェネリクスにはない、型からの型の導出）。
type SavedWorkflow = NonNullable<
  DaemonSessionSupportedCommandsStatus['savedWorkflows']
>[number];

interface WorkflowRunsPageProps {
  onCreateViaChat: () => void;
  onWorkflowRunStarted?: () => void;
  onOpenSubagent?: OpenSubagentDetails;
}

// 【補足】保存済みワークフローの詳細に表示する「最近の実行」の最大件数。
const RECENT_RUNS_LIMIT = 3;

// 【補足】詳細の読み込み状態を表す判別可能ユニオン（discriminated union）。
// status の値で分岐すると、TypeScript が 'loaded' のときだけ detail が存在すると推論してくれる。
// 'unavailable' はデーモンが詳細を返さなかった（null）場合、'failed' は通信エラー。
type SavedWorkflowDetailState =
  | { status: 'loading' }
  | { status: 'loaded'; detail: DaemonSessionSavedWorkflowDetail }
  | { status: 'unavailable' }
  | { status: 'failed' };

// 【補足】active タブに数える状態か（実行中・一時停止処理中・一時停止中）。それ以外は history 扱い。
function isActiveStatus(
  status: DaemonSessionTaskWithWorkflowStatus['status'],
): boolean {
  return status === 'running' || status === 'pausing' || status === 'paused';
}

export function WorkflowRunsPage({
  onCreateViaChat,
  onWorkflowRunStarted,
  onOpenSubagent,
}: WorkflowRunsPageProps) {
  const { t } = useI18n();
  const actions = useActions();
  const connection = useConnection();
  const [tab, setTab] = useState<WorkflowTab>('saved');
  const [snapshot, setSnapshot] =
    useState<DaemonSessionWorkflowTasksStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [startingName, setStartingName] = useState<string | null>(null);
  const [startError, setStartError] = useState(false);
  const [selectedWorkflow, setSelectedWorkflow] =
    useState<SavedWorkflow | null>(null);
  const [detailState, setDetailState] =
    useState<SavedWorkflowDetailState | null>(null);
  const [showSource, setShowSource] = useState(false);
  // 【補足】useRef は再描画をまたいで値を保持する可変の箱（変更しても再描画は起きない）。
  // - activeSessionIdRef: 非同期処理の完了時点での「現在のセッション」を参照するため、毎描画で更新する。
  // - reloadGenerationRef / detailGenerationRef: リクエストごとに増やす世代番号。完了時に自分が最新か判定する。
  const activeSessionIdRef = useRef(connection.sessionId);
  const reloadGenerationRef = useRef(0);
  const detailGenerationRef = useRef(0);
  activeSessionIdRef.current = connection.sessionId;

  // 【補足】ワークフロータスクのスナップショットを再取得する。
  // 1. セッションが無ければ状態をクリアして終了。
  // 2. 別セッションのスナップショットが残っていれば捨てる（同じセッションなら表示を維持したまま更新）。
  // 3. コマンド一覧の更新は投げっぱなし（fire-and-forget）にし、タスク取得の成否だけでページを制御する。
  // 4. 応答が返った時点で世代・セッションが変わっていたら結果を破棄する（競合状態 race condition 対策）。
  const reload = useCallback(async () => {
    const sessionId = connection.sessionId;
    const generation = ++reloadGenerationRef.current;
    if (!sessionId) {
      setSnapshot(null);
      setLoadError(false);
      setLoading(false);
      return;
    }
    setSnapshot((current) =>
      current?.sessionId === sessionId ? current : null,
    );
    setLoading(true);
    try {
      // Only the task fetch gates the page. A supported-commands refresh
      // is auxiliary — in the same Promise.all its rejection discarded an
      // already-fetched snapshot and hid all three tabs behind the load
      // banner, and a persistently failing refresh made the page unusable
      // while task status worked fine. The user still hears about it:
      // refreshCommands dispatches its own notice before throwing.
      // ページの表示可否を決めるのはタスク取得だけ。supported-commands の更新は補助的なもの —
      // 同じ Promise.all に入れていた頃は、その失敗で取得済みのスナップショットが捨てられ、
      // 3 つのタブすべてが読み込みエラーのバナーの裏に隠れていた。また更新が失敗し続けると、
      // タスク状態は正常なのにページが使えなくなっていた。ユーザーへの通知は失われない:
      // refreshCommands は例外を投げる前に自前で通知を出す。
      // 【補足】`void` は Promise を意図的に待たないことを示す（lint の floating promise 警告対策）。
      void actions.refreshCommands().catch(() => {});
      const nextSnapshot = await actions.getWorkflowTasks();
      if (
        reloadGenerationRef.current !== generation ||
        activeSessionIdRef.current !== sessionId ||
        nextSnapshot.sessionId !== sessionId
      ) {
        return;
      }
      setSnapshot(nextSnapshot);
      setLoadError(false);
    } catch (error: unknown) {
      if (
        reloadGenerationRef.current !== generation ||
        activeSessionIdRef.current !== sessionId
      ) {
        return;
      }
      console.warn('[web-shell] failed to load workflow runs:', error);
      setLoadError(true);
    } finally {
      if (
        reloadGenerationRef.current === generation &&
        activeSessionIdRef.current === sessionId
      ) {
        setLoading(false);
      }
    }
  }, [actions, connection.sessionId]);

  // 【補足】reload はセッション ID が変わると作り直されるので、マウント時とセッション切替時に再取得される。
  useEffect(() => {
    void reload();
  }, [reload]);

  // 【補足】セッションが切り替わったら、実行中表示・選択中の定義・詳細などセッション固有の UI 状態をリセットする。
  useEffect(() => {
    setStartingName(null);
    setStartError(false);
    setSelectedWorkflow(null);
    setDetailState(null);
    setShowSource(false);
    // Session A's failure banner must not render over session B: reload
    // clears this only on success, so without the reset a hanging load on
    // B leaves A's 'failed' banner up for a session that never failed.
    // セッション A の失敗バナーをセッション B の上に表示してはならない: reload はこれを成功時にしか
    // クリアしないので、リセットしないと B の読み込みが止まったままのとき、一度も失敗していない
    // セッションに A の「失敗」バナーが出続けてしまう。
    setLoadError(false);
  }, [connection.sessionId]);

  // 【補足】タブのバッジに表示する件数（kind === 'workflow' のタスクのみ数える）。
  const counts = useMemo(() => {
    let active = 0;
    let history = 0;
    for (const task of snapshot?.tasks ?? []) {
      if (task.kind !== 'workflow') continue;
      if (isActiveStatus(task.status)) active += 1;
      else history += 1;
    }
    return { active, history };
  }, [snapshot]);

  const savedWorkflows = useMemo(
    () => connection.supportedCommands?.savedWorkflows ?? [],
    [connection.supportedCommands?.savedWorkflows],
  );

  // A definition that disappears from the list (deleted file, scope change)
  // takes its expanded detail with it rather than showing stale content.
  // 一覧から消えた定義（ファイル削除、スコープ変更）は、古い内容を表示し続けるのではなく、
  // 展開中の詳細も一緒に閉じる。
  // 【補足】世代番号を進めて、読み込み中の詳細リクエストの結果も無効化している。
  useEffect(() => {
    if (
      selectedWorkflow !== null &&
      !savedWorkflows.some(
        (workflow) =>
          workflow.name === selectedWorkflow.name &&
          workflow.source === selectedWorkflow.source,
      )
    ) {
      detailGenerationRef.current += 1;
      setSelectedWorkflow(null);
      setDetailState(null);
      setShowSource(false);
    }
  }, [savedWorkflows, selectedWorkflow]);

  // 【補足】保存済みワークフローの詳細（メタ情報・フェーズ・スクリプト本体）を読み込む。
  // reload と同じく、世代番号とセッション ID で古い応答を破棄する。
  const loadDetail = useCallback(
    async (name: string) => {
      const sessionId = activeSessionIdRef.current;
      const generation = ++detailGenerationRef.current;
      setDetailState({ status: 'loading' });
      try {
        const detail = await actions.readSavedWorkflow(name);
        if (
          detailGenerationRef.current !== generation ||
          activeSessionIdRef.current !== sessionId
        ) {
          return;
        }
        setDetailState(
          detail ? { status: 'loaded', detail } : { status: 'unavailable' },
        );
      } catch (error: unknown) {
        if (
          detailGenerationRef.current !== generation ||
          activeSessionIdRef.current !== sessionId
        ) {
          return;
        }
        console.warn('[web-shell] failed to read saved workflow:', error);
        setDetailState({ status: 'failed' });
      }
    },
    [actions],
  );

  // 【補足】カードをクリックしたときの開閉。同じ定義（name と source の組で同一性を判定）なら閉じ、
  // 別の定義なら選択を切り替えて詳細を読み込む。
  const toggleDetail = useCallback(
    (workflow: SavedWorkflow) => {
      if (
        selectedWorkflow?.name === workflow.name &&
        selectedWorkflow.source === workflow.source
      ) {
        detailGenerationRef.current += 1;
        setSelectedWorkflow(null);
        setDetailState(null);
        setShowSource(false);
        return;
      }
      setSelectedWorkflow(workflow);
      setShowSource(false);
      void loadDetail(workflow.name);
    },
    [loadDetail, selectedWorkflow],
  );

  // 【補足】ワークフロー名 → 実行履歴（開始時刻の新しい順）。保存済みカードの「最近の実行」表示に使う。
  const recentRunsByName = useMemo(() => {
    const byName = new Map<string, DaemonSessionTaskWithWorkflowStatus[]>();
    for (const task of snapshot?.tasks ?? []) {
      if (task.kind !== 'workflow') continue;
      if (!task.workflowName) continue;
      const runs = byName.get(task.workflowName) ?? [];
      runs.push(task);
      byName.set(task.workflowName, runs);
    }
    for (const runs of byName.values()) {
      runs.sort((a, b) => b.startTime - a.startTime);
    }
    return byName;
  }, [snapshot]);

  // 【補足】TasksStatusMessage のポーリングで新しいスナップショットが届いたときのコールバック。
  // 現在のセッション以外のものは無視する。依存配列が [] なので関数の同一性が保たれ、子の再描画を抑える。
  const handleTasksChange = useCallback(
    (nextSnapshot: DaemonSessionWorkflowTasksStatus) => {
      if (nextSnapshot.sessionId !== activeSessionIdRef.current) return;
      setSnapshot(nextSnapshot);
    },
    [],
  );

  // 【補足】実行開始後は active タブへ切り替え、親（App.tsx）にも通知する。
  const handleWorkflowRunStarted = useCallback(() => {
    setTab('active');
    onWorkflowRunStarted?.();
  }, [onWorkflowRunStarted]);

  // 【補足】保存済みワークフローを実行する。実行中は startingName にその名前を入れて全実行ボタンを無効化し、
  // started が false または例外なら startError を立てる。セッションが途中で切り替わったら結果を反映しない。
  const runSavedWorkflow = useCallback(
    async (workflow: SavedWorkflow) => {
      const sessionId = activeSessionIdRef.current;
      setStartingName(workflow.name);
      setStartError(false);
      try {
        const result = await actions.runSavedWorkflow(workflow.name);
        if (activeSessionIdRef.current !== sessionId) return;
        if (!result.started) {
          setStartError(true);
          return;
        }
        handleWorkflowRunStarted();
        await reload();
      } catch {
        if (activeSessionIdRef.current === sessionId) setStartError(true);
      } finally {
        if (activeSessionIdRef.current === sessionId) setStartingName(null);
      }
    },
    [actions, handleWorkflowRunStarted, reload],
  );

  // 【補足】描画の分岐: セッションなし → 案内 / 初回読み込み中 → ローディング / それ以外 → タブ内容。
  // 下の JSX コメント（forceMount について）の訳:
  // forceMount にしている理由: スナップショットのライブ更新経路はこれらのペイン内のポーラーだけであり、
  // Radix は非アクティブなペインをアンマウントする — そのため既定の 'saved' タブを開いている間、
  // Active/History のバッジと保存済みカードの最近の実行一覧が、最後の reload 時点の値で固まっていた。
  // Radix は強制マウントされた内容を非アクティブ時に非表示のまま保持するので、生き続けるのはポーラーだけ。
  return (
    <div className={styles.root}>
      <Tabs
        className={styles.tabs}
        value={tab}
        onValueChange={(value) => setTab(value as WorkflowTab)}
      >
        <div className={styles.toolbar}>
          <TabsList variant="line">
            <TabsTrigger value="saved">
              <FileCode2Icon data-icon="inline-start" />
              {t('workflowRuns.saved')}
              <Badge variant="secondary">{savedWorkflows.length}</Badge>
            </TabsTrigger>
            <TabsTrigger value="active">
              <CirclePlayIcon data-icon="inline-start" />
              {t('workflowRuns.active')}
              <Badge variant="secondary">{counts.active}</Badge>
            </TabsTrigger>
            <TabsTrigger value="history">
              <HistoryIcon data-icon="inline-start" />
              {t('workflowRuns.history')}
              <Badge variant="secondary">{counts.history}</Badge>
            </TabsTrigger>
          </TabsList>
          <div className={styles.toolbarActions}>
            <Button type="button" size="sm" onClick={onCreateViaChat}>
              <PlusIcon data-icon="inline-start" />
              {t('workflowRuns.create')}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="icon-sm"
              onClick={() => void reload()}
              disabled={loading || !connection.sessionId}
              aria-label={t('workflowRuns.refresh')}
              title={t('workflowRuns.refresh')}
            >
              <RefreshCwIcon />
            </Button>
          </div>
        </div>

        {loadError && (
          <div className={styles.error} role="alert">
            {t('workflowRuns.loadFailed')}
          </div>
        )}

        {!connection.sessionId ? (
          <div className={styles.emptyState}>{t('workflowRuns.noSession')}</div>
        ) : loading && !snapshot ? (
          <div className={styles.loading}>{t('workflowRuns.loading')}</div>
        ) : (
          snapshot && (
            <>
              <TabsContent value="saved" className={styles.content}>
                {startError && (
                  <div className={styles.error} role="alert">
                    {t('workflowRuns.startFailed')}
                  </div>
                )}
                {savedWorkflows.length === 0 ? (
                  <div className={styles.savedEmpty}>
                    <FileCode2Icon aria-hidden="true" />
                    <div>
                      <div className={styles.savedEmptyTitle}>
                        {t('workflowRuns.emptySaved')}
                      </div>
                      <div className={styles.savedEmptyDescription}>
                        {t('workflowRuns.emptySavedHint')}
                      </div>
                    </div>
                  </div>
                ) : (
                  <div className={styles.savedList}>
                    {savedWorkflows.map((workflow) => {
                      const expanded =
                        selectedWorkflow?.name === workflow.name &&
                        selectedWorkflow.source === workflow.source;
                      const detailId = `workflow-saved-detail-${workflow.source}-${workflow.name}`;
                      return (
                        <div
                          key={`${workflow.source}:${workflow.name}`}
                          className={styles.savedEntry}
                          data-scope={workflow.source}
                          data-expanded={expanded || undefined}
                        >
                          <div className={styles.savedCard}>
                            <button
                              type="button"
                              className={styles.savedIdentity}
                              aria-expanded={expanded}
                              aria-controls={expanded ? detailId : undefined}
                              aria-label={t('workflowRuns.detail.toggle', {
                                name: workflow.name,
                              })}
                              onClick={() => toggleDetail(workflow)}
                            >
                              <ChevronRightIcon
                                className={styles.savedChevron}
                                aria-hidden="true"
                              />
                              <span className={styles.savedIdentityText}>
                                <span className={styles.savedName}>
                                  /{workflow.name}
                                </span>
                                <span className={styles.savedDescription}>
                                  {workflow.source === 'project'
                                    ? t('workflowRuns.projectDescription')
                                    : workflow.source === 'extension'
                                      ? t('workflowRuns.extensionDescription')
                                      : t('workflowRuns.userDescription')}
                                </span>
                              </span>
                            </button>
                            <Badge variant="outline">
                              {workflow.source === 'project'
                                ? t('workflowRuns.project')
                                : workflow.source === 'extension'
                                  ? t('workflowRuns.extension')
                                  : t('workflowRuns.user')}
                            </Badge>
                            <Button
                              type="button"
                              size="sm"
                              onClick={() => void runSavedWorkflow(workflow)}
                              disabled={startingName !== null}
                              aria-label={t('workflowRuns.runNamed', {
                                name: workflow.name,
                              })}
                            >
                              {startingName === workflow.name ? (
                                <RefreshCwIcon
                                  className={styles.startingIcon}
                                  data-icon="inline-start"
                                />
                              ) : (
                                <PlayIcon data-icon="inline-start" />
                              )}
                              {startingName === workflow.name
                                ? t('workflowRuns.starting')
                                : t('workflowRuns.run')}
                            </Button>
                          </div>
                          {expanded && (
                            <SavedWorkflowDetail
                              id={detailId}
                              name={workflow.name}
                              state={detailState}
                              recentRuns={
                                recentRunsByName.get(workflow.name) ?? []
                              }
                              showSource={showSource}
                              onToggleSource={() =>
                                setShowSource((visible) => !visible)
                              }
                              onRetry={() => void loadDetail(workflow.name)}
                              onViewHistory={() => setTab('history')}
                            />
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </TabsContent>
              {/* forceMount: the snapshot's only live update path is the
                  poller inside these panes, and Radix unmounts an inactive
                  pane — so on the default 'saved' tab the Active/History
                  badges and the saved cards' recent-runs list froze at
                  whatever the last reload saw. Radix keeps forced content
                  hidden while inactive, so only the poller stays alive. */}
              <TabsContent forceMount value="active" className={styles.content}>
                <TasksStatusMessage
                  onOpenSubagent={onOpenSubagent}
                  message={{ snapshot }}
                  embedded
                  keyboardShortcuts={false}
                  manageActiveEvent={false}
                  syncSnapshot
                  taskView="workflow-active"
                  emptyLabel={t('workflowRuns.emptyActive')}
                  onTasksChange={handleTasksChange}
                  onWorkflowRunStarted={handleWorkflowRunStarted}
                />
              </TabsContent>
              <TabsContent
                forceMount
                value="history"
                className={styles.content}
              >
                <TasksStatusMessage
                  onOpenSubagent={onOpenSubagent}
                  message={{ snapshot }}
                  embedded
                  keyboardShortcuts={false}
                  manageActiveEvent={false}
                  syncSnapshot
                  taskView="workflow-history"
                  emptyLabel={t('workflowRuns.emptyHistory')}
                  onTasksChange={handleTasksChange}
                  onWorkflowRunStarted={handleWorkflowRunStarted}
                />
              </TabsContent>
            </>
          )
        )}
      </Tabs>
    </div>
  );
}

// 【補足】保存済みワークフロー 1 件の展開詳細。読み込み中 / 取得不可・失敗（再試行ボタン付き）/
// 読み込み済み（説明・使いどころ・メタ情報のエラー・フェーズ一覧・最近の実行・スクリプト本体）を表示する。
// 状態は親（WorkflowRunsPage）が持ち、ここは表示だけを担当する。
function SavedWorkflowDetail({
  id,
  name,
  state,
  recentRuns,
  showSource,
  onToggleSource,
  onRetry,
  onViewHistory,
}: {
  id: string;
  name: string;
  state: SavedWorkflowDetailState | null;
  recentRuns: readonly DaemonSessionTaskWithWorkflowStatus[];
  showSource: boolean;
  onToggleSource: () => void;
  onRetry: () => void;
  onViewHistory: () => void;
}) {
  const { t } = useI18n();
  if (!state || state.status === 'loading') {
    return (
      <div id={id} className={styles.savedDetail} data-workflow-detail={name}>
        <div className={styles.detailMuted}>
          {t('workflowRuns.detail.loading')}
        </div>
      </div>
    );
  }
  if (state.status !== 'loaded') {
    return (
      <div id={id} className={styles.savedDetail} data-workflow-detail={name}>
        <div className={styles.detailMuted} role="status">
          {state.status === 'unavailable'
            ? t('workflowRuns.detail.unavailable')
            : t('workflowRuns.detail.loadFailed')}
        </div>
        <Button type="button" variant="outline" size="xs" onClick={onRetry}>
          {t('workflowRuns.detail.retry')}
        </Button>
      </div>
    );
  }
  const { detail } = state;
  const meta = detail.meta;
  const phases = meta?.phases ?? [];
  return (
    <div id={id} className={styles.savedDetail} data-workflow-detail={name}>
      <p className={styles.detailDescription}>
        {meta?.description ?? t('workflowRuns.detail.noDescription')}
      </p>
      {meta?.whenToUse && (
        <section className={styles.detailSection}>
          <h4 className={styles.detailLabel}>
            {t('workflowRuns.detail.whenToUse')}
          </h4>
          <p className={styles.detailText}>{meta.whenToUse}</p>
        </section>
      )}
      {detail.metaError && (
        <div className={styles.detailWarning} role="status">
          {t('workflowRuns.detail.metaError', { error: detail.metaError })}
        </div>
      )}
      {phases.length > 0 && (
        <section className={styles.detailSection}>
          <h4 className={styles.detailLabel}>
            {t('workflowRuns.detail.phases', { count: phases.length })}
          </h4>
          <ol className={styles.detailPhases}>
            {phases.map((phase, index) => (
              <li key={`${index}:${phase.title}`}>
                <span className={styles.detailPhaseIndex}>
                  {String(index + 1).padStart(2, '0')}
                </span>
                <span className={styles.detailPhaseCopy}>
                  <strong>{phase.title}</strong>
                  {phase.detail && <span>{phase.detail}</span>}
                </span>
                {phase.model && (
                  <Badge variant="outline" className={styles.detailPhaseModel}>
                    {phase.model}
                  </Badge>
                )}
              </li>
            ))}
          </ol>
        </section>
      )}
      <section className={styles.detailSection}>
        <h4 className={styles.detailLabel}>
          {t('workflowRuns.detail.recentRuns')}
        </h4>
        {recentRuns.length === 0 ? (
          <p className={styles.detailMuted}>
            {t('workflowRuns.detail.noRuns')}
          </p>
        ) : (
          <ul className={styles.detailRuns}>
            {recentRuns.slice(0, RECENT_RUNS_LIMIT).map((run) => (
              <li key={run.id} data-status={run.status}>
                <span className={styles.detailRunStatus}>
                  {t(`tasks.${run.status}`)}
                </span>
                <span className={styles.detailRunTime}>
                  {formatTimestamp(run.startTime)}
                </span>
                <span className={styles.detailRunRuntime}>
                  {formatRuntime(run.runtimeMs)}
                </span>
              </li>
            ))}
          </ul>
        )}
        {recentRuns.length > 0 && (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className={styles.detailLink}
            onClick={onViewHistory}
          >
            <HistoryIcon data-icon="inline-start" />
            {t('workflowRuns.detail.viewRuns', { count: recentRuns.length })}
          </Button>
        )}
      </section>
      <section className={styles.detailSection}>
        <div className={styles.detailSourceBar}>
          <Button
            type="button"
            variant="outline"
            size="xs"
            aria-expanded={showSource}
            onClick={onToggleSource}
          >
            <FileCode2Icon data-icon="inline-start" />
            {showSource
              ? t('workflowRuns.detail.hideSource')
              : t('workflowRuns.detail.showSource')}
          </Button>
          <code className={styles.detailPath} title={detail.scriptPath}>
            {detail.scriptPath}
          </code>
        </div>
        {showSource && (
          <div className={styles.detailSource} data-workflow-source>
            <Markdown content={fenceScript(detail.script)} />
          </div>
        )}
      </section>
    </div>
  );
}

/** Wrap the script in a JS fence, using a longer fence than any run of backticks inside it. （スクリプトを JS のコードフェンスで囲む。フェンスには、スクリプト内のどのバッククォート連続よりも長いものを使う） */
// 【補足】Markdown として描画するため。例: スクリプト内に ``` があれば ```` で囲み、フェンスが途中で閉じないようにする。
// 最低でも 3 個（2 + 1）。末尾に改行が無ければ 1 つ補う。
function fenceScript(script: string): string {
  const longest = Math.max(
    2,
    ...Array.from(script.matchAll(/`+/g), (match) => match[0].length),
  );
  const fence = '`'.repeat(longest + 1);
  return `${fence}js\n${script.replace(/\n?$/, '\n')}${fence}`;
}
