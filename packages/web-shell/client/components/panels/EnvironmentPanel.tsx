import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  DaemonSessionAgentTaskStatus,
  DaemonSessionAttachmentReference,
  DaemonSessionArtifact,
  DaemonSessionTaskWithWorkflowStatus,
  DaemonWorkspaceGitStatus,
} from '@qwen-code/sdk/daemon';
import {
  BotIcon,
  CalendarClockIcon,
  ChevronRightIcon,
  CircleCheckIcon,
  CirclePauseIcon,
  CircleStopIcon,
  CircleXIcon,
  FileDiffIcon,
  FolderClosedIcon,
  GitBranchIcon,
  LoaderCircleIcon,
  PauseIcon,
  PlayIcon,
  RefreshCwIcon,
  SquareActivityIcon,
  SquareTerminalIcon,
  NetworkIcon,
  Trash2Icon,
  WorkflowIcon,
} from 'lucide-react';
import type { WebShellEnvironmentPanelItem } from '../../customization';
import { useI18n } from '../../i18n';
import { useSharedNow } from '../../hooks/useSharedNow';
import {
  scheduledTaskRuntimeKey as scheduledTaskKey,
  type SessionDurableScheduledTask,
  type SessionScheduledTask,
  type SessionScopedScheduledTask,
} from '../../hooks/useSessionScheduledTasks';
import {
  describeCron,
  formatCountdown,
} from '../dialogs/scheduledTasksSchedule';
import type { AttachmentPreviewRequest } from '../../adapters/messageTypes';
import type { ImageTabSource } from '../artifacts/ArtifactPanel';
import { isComposerTask } from '../../utils/composerTasks';
import { BranchPickerPopover } from '../BranchPickerPopover';
import { artifactDisplayName } from '../artifacts/artifactUtils';
import { FileTypeIcon } from '../FileTypeIcon';
import { Skeleton } from '../ui/skeleton';
import styles from './EnvironmentPanel.module.css';
import { SourcesSection, type SourcesState } from './SourcesSection';
import type { SessionSource } from '@qwen-code/sdk/daemon';

// 【補足】このファイルの役割: セッション画面に出る「環境」パネル。次のセクションのうち
// items に含まれるものだけを、items の並び順に関係なく下記の固定順で描画する:
// 1. environment: Git の変更状況・ワークスペース名・ブランチ（ブランチピッカー付き）
// 2. sources / attachments: 参照ソースと添付ファイル（./SourcesSection.tsx に委譲）
// 3. subagents: サブエージェント一覧（色・fork タグ・状態）
// 4. backgroundTasks: バックグラウンドタスク（シェル・モニター・ワークフロー）
// 5. scheduledTasks: 定期実行タスク（durable＝永続 / session＝セッション限定の cron・wakeup）。
//    一時停止・今すぐ実行・削除・停止の操作と、次回実行までのカウントダウン
// 6. artifacts: セッションで作られた成果物ファイル
// - 呼び出し元: App.tsx（<EnvironmentPanel ...> を描画。isTaskInProgress もヘッダーの活動ドット判定に使う）。
// - データ取得や操作の実処理はすべて props のコールバックで親（App.tsx）に委ねる表示専用コンポーネント。

// 【補足】主な props:
// - floating: 画面上に浮かぶ表示形式か（true なら外側クリックで onDismiss）
// - hidden: 非表示（DOM は残す）
// - gitWorkspaceCwd / gitCwd / gitSessionId: ブランチピッカーに渡す Git 操作の対象
// - tasks: daemon が報告するセッションのタスク一覧（agent / shell / monitor / workflow）
// - agentTasks: 色や系譜情報を付けたエージェント一覧（無ければ tasks から agent を抽出）
// - scheduledTaskBusyIds: 操作実行中の定期タスクのキー集合（ボタンを無効化する）
// - focusScheduledTasksNonce: 値が変わるたびに定期タスクセクションを開いてスクロールする合図
// - items: 表示するセクションの一覧（ホスト側のカスタマイズで変更可能）
interface EnvironmentPanelProps {
  sources?: SourcesState;
  onOpenSource?: (source: SessionSource) => void;
  retrySourceRegistration?: () => Promise<void>;
  floating?: boolean;
  hidden?: boolean;
  workspaceCwd?: string;
  gitWorkspaceCwd?: string;
  gitCwd?: string;
  gitSessionId?: string;
  branch?: string;
  gitStatus?: DaemonWorkspaceGitStatus;
  tasks: readonly DaemonSessionTaskWithWorkflowStatus[];
  agentTasks?: readonly EnvironmentAgentTask[];
  scheduledTasks?: readonly SessionScheduledTask[];
  scheduledTaskBusyIds?: ReadonlySet<string>;
  manualRunActive?: boolean;
  focusScheduledTasksNonce?: number;
  scheduledTasksOwnerSessionId?: string;
  attachments?: readonly DaemonSessionAttachmentReference[];
  attachmentsLoading?: boolean;
  attachmentsError?: string;
  onRetryAttachments?: () => void;
  artifacts?: readonly DaemonSessionArtifact[];
  artifactsLoading?: boolean;
  items?: readonly WebShellEnvironmentPanelItem[];
  onOpenGitDiff?: () => void;
  onOpenGitCommit?: () => void;
  onOpenGitWorktrees?: () => void;
  onOpenGitLog?: () => void;
  onOpenAgent?: (task: DaemonSessionAgentTaskStatus) => void;
  onOpenAgentWorkflow?: () => void;
  onOpenTask: (task: DaemonSessionTaskWithWorkflowStatus) => void;
  onOpenScheduledTask?: (task: SessionScheduledTask) => void;
  onToggleScheduledTask?: (task: SessionDurableScheduledTask) => void;
  onRunScheduledTask?: (task: SessionDurableScheduledTask) => void;
  onDeleteScheduledTask?: (
    task: SessionDurableScheduledTask,
  ) => Promise<boolean | void>;
  onCancelSessionScheduledTask?: (
    task: SessionScopedScheduledTask,
  ) => Promise<boolean | void>;
  onManageAllScheduledTasks?: () => void;
  /** Resolve an attachment to a displayable `data:` URL. （添付ファイルを表示可能な `data:` URL に解決する。） */
  onReadImage?: (attachmentId: string) => Promise<string>;
  onImagePreview?: (src: string, alt?: string, source?: ImageTabSource) => void;
  onAttachmentPreview?: (file: AttachmentPreviewRequest) => void;
  onAttachmentPreviewError?: (error: unknown) => void;
  onOpenArtifact?: (artifactId: string) => void;
  onDismiss?: () => void;
}

// 【補足】daemon のエージェントタスク状態に、表示用の色と系譜状態（親子関係の解決結果:
// complete / orphaned＝親が見つからない / cycle＝循環）を足した型。`&` は交差型（intersection type）で、
// 両方のプロパティを併せ持つ型を作る（Java の継承に近いが、型の合成で表現する）。
export type EnvironmentAgentTask = DaemonSessionAgentTaskStatus & {
  color?: string;
  lineageState?: 'complete' | 'orphaned' | 'cycle';
};

const DEFAULT_ENVIRONMENT_PANEL_ITEMS: readonly WebShellEnvironmentPanelItem[] =
  [
    'environment',
    'sources',
    'subagents',
    'backgroundTasks',
    'scheduledTasks',
    'artifacts',
  ];

// Runtime task keys include both the scheduler scope and the wakeup/cron source.
// 実行時のタスクキーには、スケジューラーのスコープ（durable / session）と、wakeup / cron の発生源の両方が含まれる。
// 【注意: 実装との差異】このコメントは直下の AGENT_COLORS ではなく、import 時に scheduledTaskKey へ
// 別名を付けた scheduledTaskRuntimeKey（定期タスクのキー生成）について述べている。位置がずれている。
// 【補足】AGENT_COLORS: エージェントの色名 → CSS 色値の対応表。未知の色名は agentColorValue() で既定色になる。
const AGENT_COLORS: Readonly<Record<string, string>> = {
  red: '#e5484d',
  blue: 'var(--agent-blue-500)',
  green: 'var(--success-color)',
  yellow: '#d6a900',
  purple: 'var(--agent-purple-600)',
  orange: 'var(--accent-orange)',
  pink: '#d6409f',
  cyan: '#0e9888',
};

// 【補足】タスク種別（kind）ごとの表示名とアイコン。kind による switch は判別可能なユニオン型の分岐で、
// TypeScript が全ケースを網羅しているか検査するため default が無くてもよい。
function taskLabel(task: DaemonSessionTaskWithWorkflowStatus): string {
  switch (task.kind) {
    case 'agent':
      return task.label;
    case 'shell':
      return task.command;
    case 'monitor':
      return task.description;
    case 'workflow':
      return task.label;
  }
}

function taskIcon(task: DaemonSessionTaskWithWorkflowStatus) {
  switch (task.kind) {
    case 'agent':
      return <BotIcon />;
    case 'shell':
      return <SquareTerminalIcon />;
    case 'monitor':
      return <SquareActivityIcon />;
    case 'workflow':
      return <WorkflowIcon />;
  }
}

// 【補足】状態から i18n キー（例: 'tasks.running'）を作る。`as const` によりリテラル型
// `tasks.${status}` として推論され、t() のキー型チェックを通る。
function taskStatusKey(status: DaemonSessionTaskWithWorkflowStatus['status']) {
  return `tasks.${status}` as const;
}

/**
 * Statuses this panel renders with a spinner. The header's activity dot keys
 * off the same set, so the dot cannot promise a row the panel shows settled.
 *
 * 日本語
 * このパネルがスピナー付きで描画する状態。ヘッダーの活動ドット（App.tsx）も同じ集合で判定するので、
 * パネル上では落ち着いて（完了して）見える行について、ドットが「実行中」を示すことはない。
 */
export function isTaskInProgress(
  status: DaemonSessionTaskWithWorkflowStatus['status'],
): boolean {
  return status === 'running' || status === 'pausing';
}

function taskStatusIcon(status: DaemonSessionTaskWithWorkflowStatus['status']) {
  if (status === 'completed') return <CircleCheckIcon />;
  if (isTaskInProgress(status)) {
    return <LoaderCircleIcon className={styles.statusRunning} />;
  }
  if (status === 'failed') return <CircleXIcon />;
  if (status === 'cancelled') return <CircleStopIcon />;
  if (status === 'paused') return <CirclePauseIcon />;
  return null;
}

// 【補足】fork エージェント（【推測】親の会話を引き継いで分岐したエージェント）は色ではなく "fork" タグで示し、
// ラベル先頭の "fork:" 接頭辞を取り除いて表示する。
function isForkAgent(task: EnvironmentAgentTask): boolean {
  return task.subagentType?.toLowerCase() === 'fork';
}

function agentDisplayName(task: EnvironmentAgentTask): string {
  if (!isForkAgent(task)) return task.label;
  return task.label.replace(/^fork:\s*/i, '').trim();
}

function agentColorValue(color: string | undefined): string {
  return (color && AGENT_COLORS[color]) || 'var(--muted-foreground)';
}

export function EnvironmentPanel({
  sources,
  onOpenSource,
  retrySourceRegistration,
  floating = false,
  hidden = false,
  workspaceCwd,
  gitWorkspaceCwd,
  gitCwd,
  gitSessionId,
  branch,
  gitStatus,
  tasks,
  agentTasks,
  scheduledTasks,
  scheduledTaskBusyIds,
  manualRunActive = false,
  focusScheduledTasksNonce,
  scheduledTasksOwnerSessionId,
  attachments,
  attachmentsLoading = false,
  attachmentsError,
  onRetryAttachments,
  artifacts,
  artifactsLoading = false,
  items = DEFAULT_ENVIRONMENT_PANEL_ITEMS,
  onOpenGitDiff,
  onOpenGitCommit,
  onOpenGitWorktrees,
  onOpenGitLog,
  onOpenAgent,
  onOpenAgentWorkflow,
  onOpenTask,
  onOpenScheduledTask,
  onToggleScheduledTask,
  onRunScheduledTask,
  onDeleteScheduledTask,
  onCancelSessionScheduledTask,
  onManageAllScheduledTasks,
  onReadImage,
  onImagePreview,
  onAttachmentPreview,
  onAttachmentPreviewError,
  onOpenArtifact,
  onDismiss,
}: EnvironmentPanelProps) {
  const { t } = useI18n();
  const panelRef = useRef<HTMLElement | null>(null);
  const agents: readonly EnvironmentAgentTask[] =
    agentTasks ??
    tasks.filter(
      (task): task is DaemonSessionAgentTaskStatus => task.kind === 'agent',
    );
  // Live background state only — retained workflow runs belong to history,
  // not to this session's Tasks section.
  //
  // 日本語
  // 現在動いているバックグラウンド状態だけを対象にする。保持されている（過去の）ワークフロー実行は
  // 履歴に属するもので、このセッションの「タスク」セクションには含めない。
  // 【補足】isComposerTask（utils/composerTasks.ts）は agent と履歴のワークフローを除外する。
  const backgroundTasks = tasks.filter(isComposerTask);
  const [environmentExpanded, setEnvironmentExpanded] = useState(true);
  const [agentsExpanded, setAgentsExpanded] = useState(true);
  const [tasksExpanded, setTasksExpanded] = useState(true);
  const [scheduledTasksExpanded, setScheduledTasksExpanded] = useState(true);
  const [artifactsExpanded, setArtifactsExpanded] = useState(true);
  const scheduledSectionRef = useRef<HTMLElement | null>(null);
  const scheduledSectionHeaderRef = useRef<HTMLButtonElement>(null);
  // 【補足】定期タスクの削除・停止後のフォーカス復元のための仕組み:
  // - scheduledTaskOpenerRefs: タスクキー → その行のボタン要素
  // - pendingScheduledTaskFocusRef: 復元待ちの情報（削除したキー、次の行のキー、要求番号、成功確定済みか）
  // - scheduledTaskFocusRequestRef: 要求番号の採番カウンター（古い要求の結果を無視するため）
  // - confirmedScheduledTaskFocusRequest: 成功が確定した要求番号（state にして再描画を起こし、
  //   一覧から行が消えた後の effect で再度復元を試みる）
  const scheduledTaskOpenerRefs = useRef(new Map<string, HTMLButtonElement>());
  const pendingScheduledTaskFocusRef = useRef<{
    removedKey: string;
    nextKey?: string;
    request: number;
    confirmed: boolean;
  } | null>(null);
  const scheduledTaskFocusRequestRef = useRef(0);
  const [
    confirmedScheduledTaskFocusRequest,
    setConfirmedScheduledTaskFocusRequest,
  ] = useState<number | null>(null);
  const lastFocusScheduledTasksNonceRef = useRef(focusScheduledTasksNonce);
  // 【補足】セッションやワークスペースが切り替わったら、前のセッションのフォーカス復元情報を捨てる。
  useEffect(() => {
    pendingScheduledTaskFocusRef.current = null;
    scheduledTaskOpenerRefs.current.clear();
  }, [scheduledTasksOwnerSessionId, workspaceCwd]);
  // 【補足】カウントダウンが画面に見えているときだけ共有タイマー（useSharedNow）を動かし、
  // 不要な毎秒の再描画を避ける。
  const hasVisibleScheduledCountdown =
    !hidden &&
    items.includes('scheduledTasks') &&
    scheduledTasksExpanded &&
    Boolean(
      scheduledTasks?.some((task) => task.enabled && task.nextRunAt !== null),
    );
  const now = useSharedNow(hasVisibleScheduledCountdown);
  const [branchPickerOpen, setBranchPickerOpen] = useState(false);
  const [sourceDialogOpen, setSourceDialogOpen] = useState(false);
  const activeBranch = branch ?? gitStatus?.branch;

  // 【補足】focusScheduledTasksNonce が前回と違う値になったら（＝親から「定期タスクを見せて」と
  // 合図されたら）セクションを展開し、画面内にスクロールする。nonce（使い捨ての番号）方式にすることで、
  // 同じ要求を何度でも送れる。
  useEffect(() => {
    if (!focusScheduledTasksNonce) return;
    if (focusScheduledTasksNonce === lastFocusScheduledTasksNonceRef.current) {
      return;
    }
    lastFocusScheduledTasksNonceRef.current = focusScheduledTasksNonce;
    setScheduledTasksExpanded(true);
    const sectionEl = scheduledSectionRef.current;
    if (sectionEl && typeof sectionEl.scrollIntoView === 'function') {
      sectionEl.scrollIntoView({ block: 'nearest' });
    }
  }, [focusScheduledTasksNonce]);

  // 【補足】削除・停止した定期タスクの後にフォーカスを移す。条件:
  // 1. 要求が成功確定済みで、最新の要求番号と一致し、対象の行が一覧から既に消えていること
  // 2. ユーザーが既にセクション外の別要素へフォーカスを移していたら何もしない（操作を邪魔しない）
  // 移動先の優先順位: 次の行のボタン → セクション見出し → パネル自体。
  // フォーカスを失って body に戻ると、キーボード / スクリーンリーダー利用者が位置を見失うため。
  const restoreScheduledTaskFocus = useCallback(
    (request: number): void => {
      const pending = pendingScheduledTaskFocusRef.current;
      if (
        !pending?.confirmed ||
        pending.request !== request ||
        scheduledTasks?.some(
          (entry) => scheduledTaskKey(entry) === pending.removedKey,
        )
      ) {
        return;
      }
      const nextOpener = pending.nextKey
        ? scheduledTaskOpenerRefs.current.get(pending.nextKey)
        : undefined;
      pendingScheduledTaskFocusRef.current = null;
      const active = document.activeElement;
      if (
        active instanceof HTMLElement &&
        active !== document.body &&
        active !== document.documentElement &&
        !scheduledSectionRef.current?.contains(active)
      ) {
        return;
      }
      if (scheduledTasksExpanded && nextOpener) {
        nextOpener.focus();
      } else if (scheduledSectionHeaderRef.current) {
        scheduledSectionHeaderRef.current.focus();
      } else {
        panelRef.current?.focus();
      }
    },
    [scheduledTasks, scheduledTasksExpanded],
  );

  useEffect(() => {
    const request = pendingScheduledTaskFocusRef.current?.request;
    if (request !== undefined) restoreScheduledTaskFocus(request);
  }, [confirmedScheduledTaskFocusRequest, restoreScheduledTaskFocus]);

  // 【補足】操作前に「どの行を消し、次にどの行へフォーカスすべきか」を記録し、要求番号を返す。
  const rememberScheduledTaskFocus = (entry: SessionScheduledTask): number => {
    const removedKey = scheduledTaskKey(entry);
    const removedIndex = scheduledTasks?.findIndex(
      (candidate) => scheduledTaskKey(candidate) === removedKey,
    );
    const nextEntry =
      removedIndex === undefined || removedIndex < 0
        ? undefined
        : scheduledTasks?.[removedIndex + 1];
    const request = ++scheduledTaskFocusRequestRef.current;
    pendingScheduledTaskFocusRef.current = {
      removedKey,
      nextKey: nextEntry ? scheduledTaskKey(nextEntry) : undefined,
      request,
      confirmed: false,
    };
    return request;
  };

  // 【補足】削除・停止操作をフォーカス復元付きで実行する。action の戻り値（同期でも Promise でもよい）が
  // false なら失敗とみなして復元情報を破棄、true / undefined なら成功確定として復元を試みる。
  // reject や同期例外も失敗扱い。
  const trackScheduledTaskFocus = (
    entry: SessionScheduledTask,
    action: () => Promise<boolean | void> | boolean | void,
  ): void => {
    const request = rememberScheduledTaskFocus(entry);
    const clearFailedIntent = () => {
      if (pendingScheduledTaskFocusRef.current?.request === request) {
        pendingScheduledTaskFocusRef.current = null;
      }
    };
    try {
      void Promise.resolve(action()).then((succeeded) => {
        if (succeeded === false) {
          clearFailedIntent();
          return;
        }
        const pending = pendingScheduledTaskFocusRef.current;
        // Void resolve-only handlers retain their established semantics;
        // explicit false and rejected promises remain unconfirmed.
        //
        // 日本語
        // 何も返さない（void で resolve するだけの）ハンドラーは従来どおりの意味（成功）を保つ。
        // 明示的な false と reject された Promise は未確定のままにする。
        if (
          (succeeded === true || succeeded === undefined) &&
          pending?.request === request &&
          !pending.confirmed
        ) {
          pending.confirmed = true;
          setConfirmedScheduledTaskFocusRequest(request);
          restoreScheduledTaskFocus(request);
        }
      }, clearFailedIntent);
    } catch {
      clearFailedIntent();
    }
  };

  // 【補足】ブランチピッカーの表示元（パネル・セクション・ブランチ情報）が消えたらピッカーを閉じる。
  useEffect(() => {
    if (hidden || !environmentExpanded || !gitWorkspaceCwd || !activeBranch) {
      setBranchPickerOpen(false);
    }
  }, [activeBranch, environmentExpanded, gitWorkspaceCwd, hidden]);

  // 【補足】フローティング表示時、パネルの外側をポインターで押したら閉じる（onDismiss）。
  // ただし、ブランチピッカーやソースのダイアログが開いている間（それらはポータルでパネル外に描画される）と、
  // パネルの開閉トグルボタン（data-web-shell-environment-toggle 属性を持つ要素）を押したときは閉じない。
  // composedPath() はイベントの経路上の全要素（Shadow DOM 越しも含む）を返す。
  useEffect(() => {
    if (
      !floating ||
      hidden ||
      !onDismiss ||
      branchPickerOpen ||
      sourceDialogOpen
    )
      return;
    const dismissOnOutsidePointerDown = (event: PointerEvent) => {
      if (
        event
          .composedPath()
          .some(
            (target) =>
              target instanceof Element &&
              target.hasAttribute('data-web-shell-environment-toggle'),
          )
      ) {
        return;
      }
      if (
        event.target instanceof Node &&
        !panelRef.current?.contains(event.target)
      ) {
        onDismiss();
      }
    };
    document.addEventListener('pointerdown', dismissOnOutsidePointerDown);
    return () =>
      document.removeEventListener('pointerdown', dismissOnOutsidePointerDown);
  }, [branchPickerOpen, sourceDialogOpen, floating, hidden, onDismiss]);

  // 【補足】Git 状態の要約文字列の配列（進行中の操作、detached HEAD、ステージ済み・未ステージ・未追跡・
  // 競合の件数、ahead / behind、stash 数）。値が 0 や未定義の項目は filter で除外する。
  // filter の `(detail): detail is string =>` は型ガードで、結果の型を string[] に絞り込む。
  const gitDetails = [
    gitStatus?.operation
      ? t(`git.operation.${gitStatus.operation}`)
      : undefined,
    gitStatus?.detached ? t('git.detached') : undefined,
    gitStatus?.staged
      ? t('git.staged', { count: gitStatus.staged })
      : undefined,
    gitStatus?.unstaged
      ? t('git.unstaged', { count: gitStatus.unstaged })
      : undefined,
    gitStatus?.untracked
      ? t('git.untracked', { count: gitStatus.untracked })
      : undefined,
    gitStatus?.conflicted
      ? t('git.conflicted', { count: gitStatus.conflicted })
      : undefined,
    gitStatus?.ahead ? t('git.ahead', { count: gitStatus.ahead }) : undefined,
    gitStatus?.behind
      ? t('git.behind', { count: gitStatus.behind })
      : undefined,
    gitStatus?.stashCount
      ? t('git.stash', { count: gitStatus.stashCount })
      : undefined,
  ].filter((detail): detail is string => Boolean(detail));

  // 【補足】描画の要点:
  // - ワークスペース名はパスの最後の要素（/ と \ の両方で分割し Windows パスにも対応）
  // - Git 対象とブランチがあればブランチ行をブランチピッカー（BranchPickerPopover）で包む
  // - エージェント名が空や "agent" のときは「名前なしエージェント N」と番号で表示する
  // - 定期タスクの scope: durable（永続、一時停止/今すぐ実行/削除が可能）、session（セッション限定。
  //   source が wakeup なら 1 回だけの再開予約、cron なら定期。停止のみ可能）
  // - 削除は window.confirm で確認してから実行する
  return (
    <aside
      ref={panelRef}
      className={`${styles.panel} ${floating ? styles.floating : ''}`}
      aria-label={t('environment.title')}
      data-testid="environment-panel"
      data-floating={floating}
      tabIndex={-1}
      hidden={hidden}
    >
      {items.includes('environment') && (
        <section className={styles.section}>
          <button
            type="button"
            className={styles.sectionHeader}
            aria-expanded={environmentExpanded}
            onClick={() => setEnvironmentExpanded((expanded) => !expanded)}
          >
            <span>{t('environment.title')}</span>
            {!environmentExpanded && <ChevronRightIcon />}
          </button>
          {environmentExpanded && (
            <div className={styles.sectionContent}>
              <button
                type="button"
                className={styles.row}
                disabled={!onOpenGitDiff}
                onClick={onOpenGitDiff}
              >
                <FileDiffIcon />
                <span className={styles.label}>{t('environment.changes')}</span>
                <span className={styles.value}>
                  {gitStatus === undefined
                    ? t('environment.unavailable')
                    : gitDetails.length > 0
                      ? gitDetails.join(' · ')
                      : t('environment.clean')}
                </span>
              </button>
              <div className={styles.row} title={workspaceCwd}>
                <FolderClosedIcon className={styles.workspaceIcon} />
                <span className={styles.label}>
                  {t('environment.workspace')}
                </span>
                <span className={styles.value}>
                  {workspaceCwd?.split(/[/\\]/).filter(Boolean).at(-1) ??
                    t('environment.unavailable')}
                </span>
              </div>
              {gitWorkspaceCwd && activeBranch ? (
                <BranchPickerPopover
                  open={branchPickerOpen}
                  onOpenChange={setBranchPickerOpen}
                  workspaceCwd={gitWorkspaceCwd}
                  gitCwd={gitCwd}
                  gitSessionId={gitSessionId}
                  side="left"
                  status={gitStatus}
                  onOpenDiff={onOpenGitDiff}
                  onOpenCommit={onOpenGitCommit}
                  onOpenWorktrees={onOpenGitWorktrees}
                  onOpenLog={onOpenGitLog}
                >
                  <button
                    type="button"
                    className={styles.row}
                    title={activeBranch}
                  >
                    <GitBranchIcon />
                    <span className={styles.branchName}>{activeBranch}</span>
                    <ChevronRightIcon className={styles.rowActionIcon} />
                  </button>
                </BranchPickerPopover>
              ) : (
                <div className={styles.row} title={activeBranch ?? undefined}>
                  <GitBranchIcon />
                  <span className={styles.branchName}>
                    {activeBranch ?? t('environment.unavailable')}
                  </span>
                </div>
              )}
            </div>
          )}
        </section>
      )}

      {(items.includes('sources') || items.includes('attachments')) && (
        <SourcesSection
          hidden={hidden}
          state={items.includes('sources') ? sources : undefined}
          attachments={attachments}
          attachmentsLoading={attachmentsLoading}
          attachmentsError={attachmentsError}
          onRetryAttachments={onRetryAttachments}
          onReadImage={onReadImage}
          onImagePreview={onImagePreview}
          onAttachmentPreview={onAttachmentPreview}
          onAttachmentPreviewError={onAttachmentPreviewError}
          onDialogOpenChange={setSourceDialogOpen}
          onOpen={onOpenSource}
          retryRegistration={
            items.includes('sources') ? retrySourceRegistration : undefined
          }
        />
      )}
      {items.includes('subagents') && agents.length > 0 && (
        <section className={styles.section}>
          <div className={styles.sectionHeaderRow}>
            <button
              type="button"
              className={styles.sectionHeader}
              aria-expanded={agentsExpanded}
              onClick={() => setAgentsExpanded((expanded) => !expanded)}
            >
              <span>{t('environment.agents')}</span>
              {!agentsExpanded && <ChevronRightIcon />}
            </button>
            {onOpenAgentWorkflow && (
              <button
                type="button"
                className={styles.sectionAction}
                aria-label={t('workflow.open')}
                title={t('workflow.open')}
                onClick={onOpenAgentWorkflow}
              >
                <NetworkIcon />
              </button>
            )}
          </div>
          {agentsExpanded && (
            <ul className={styles.tasks}>
              {agents.map((task, index) => (
                <li key={task.id}>
                  <button
                    type="button"
                    className={styles.task}
                    disabled={!onOpenAgent}
                    onClick={() => onOpenAgent?.(task)}
                  >
                    <span className={styles.taskLabel}>
                      {!isForkAgent(task) && (
                        <span
                          className={styles.agentColor}
                          data-agent-color={task.color ?? 'default'}
                          style={{
                            backgroundColor: agentColorValue(task.color),
                          }}
                          aria-hidden="true"
                        />
                      )}
                      {isForkAgent(task) && (
                        <span className={styles.agentTag}>fork</span>
                      )}
                      <span className={styles.agentName}>
                        {(() => {
                          const name = agentDisplayName(task).trim();
                          return name && name.toLowerCase() !== 'agent'
                            ? name
                            : t('environment.unnamedAgent', {
                                index: index + 1,
                              });
                        })()}
                      </span>
                    </span>
                    <span
                      className={styles.taskStatus}
                      data-status={task.status}
                    >
                      {taskStatusIcon(task.status)}
                      {t(taskStatusKey(task.status))}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      {items.includes('backgroundTasks') && backgroundTasks.length > 0 && (
        <section className={styles.section}>
          <button
            type="button"
            className={styles.sectionHeader}
            aria-expanded={tasksExpanded}
            onClick={() => setTasksExpanded((expanded) => !expanded)}
          >
            <span>{t('tasks.title')}</span>
            {!tasksExpanded && <ChevronRightIcon />}
          </button>
          {tasksExpanded && (
            <ul className={styles.tasks}>
              {backgroundTasks.map((task) => (
                <li key={`${task.kind}:${task.id}`}>
                  <button
                    type="button"
                    className={styles.task}
                    onClick={() => onOpenTask(task)}
                  >
                    <span className={styles.taskIcon}>{taskIcon(task)}</span>
                    <span className={styles.taskLabel}>
                      <span className={styles.taskName} title={taskLabel(task)}>
                        {taskLabel(task)}
                      </span>
                    </span>
                    <span
                      className={styles.taskStatus}
                      data-status={task.status}
                    >
                      {taskStatusIcon(task.status)}
                      {t(taskStatusKey(task.status))}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      {items.includes('scheduledTasks') &&
        scheduledTasks &&
        scheduledTasks.length > 0 && (
          <section
            ref={scheduledSectionRef}
            className={styles.section}
            data-testid="environment-scheduled-tasks-section"
          >
            <div
              className={`${styles.sectionHeaderRow} ${styles.scheduledTaskHeaderRow}`}
            >
              <button
                ref={scheduledSectionHeaderRef}
                type="button"
                className={styles.sectionHeader}
                aria-expanded={scheduledTasksExpanded}
                onClick={() =>
                  setScheduledTasksExpanded((expanded) => !expanded)
                }
              >
                <span>{t('environment.scheduledTasks')}</span>
                {!scheduledTasksExpanded && <ChevronRightIcon />}
              </button>
              {onManageAllScheduledTasks && (
                <button
                  type="button"
                  className={styles.sectionHeaderAction}
                  onClick={onManageAllScheduledTasks}
                >
                  {t('environment.scheduledTasks.viewAll')}
                </button>
              )}
            </div>
            {scheduledTasksExpanded && (
              <ul className={styles.scheduledList}>
                {scheduledTasks.map((entry) => {
                  const busy =
                    scheduledTaskBusyIds?.has(scheduledTaskKey(entry)) === true;
                  const scopeLabel =
                    entry.scope === 'durable'
                      ? t('environment.scheduledTasks.scopeDurable')
                      : entry.source === 'wakeup'
                        ? t('environment.scheduledTasks.scopeWakeup')
                        : t('environment.scheduledTasks.scopeSession');
                  const isWakeup =
                    entry.scope === 'session' && entry.source === 'wakeup';
                  const scheduleText = isWakeup
                    ? t('scheduledTasks.runsOnce')
                    : describeCron(entry.cronExpr, t);
                  const countdown =
                    entry.enabled && entry.nextRunAt !== null
                      ? formatCountdown(entry.nextRunAt - now, t)
                      : null;
                  const metaText = [
                    scheduleText,
                    !entry.enabled
                      ? t('environment.scheduledTasks.statusPaused')
                      : countdown
                        ? countdown === t('scheduledTasks.dueNow')
                          ? countdown
                          : t('environment.scheduledTasks.nextRun', {
                              when: countdown,
                            })
                        : null,
                  ]
                    .filter(Boolean)
                    .join(' · ');

                  return (
                    <li
                      key={scheduledTaskKey(entry)}
                      className={styles.scheduledItem}
                      data-testid="environment-scheduled-task"
                      data-scope={entry.scope}
                      data-enabled={entry.enabled ? 'true' : 'false'}
                    >
                      <button
                        ref={(node) => {
                          const key = scheduledTaskKey(entry);
                          if (node)
                            scheduledTaskOpenerRefs.current.set(key, node);
                          else scheduledTaskOpenerRefs.current.delete(key);
                        }}
                        type="button"
                        className={styles.scheduledItemMain}
                        onClick={() => onOpenScheduledTask?.(entry)}
                        disabled={!onOpenScheduledTask}
                      >
                        <span className={styles.taskIcon} aria-hidden="true">
                          {entry.scope === 'session' &&
                          entry.source === 'wakeup' ? (
                            <RefreshCwIcon />
                          ) : (
                            <CalendarClockIcon />
                          )}
                        </span>
                        <span className={styles.scheduledItemBody}>
                          <span className={styles.scheduledItemTitleRow}>
                            <span
                              className={styles.taskName}
                              title={entry.title}
                            >
                              {entry.title}
                            </span>
                            <span className={styles.agentTag}>
                              {scopeLabel}
                            </span>
                          </span>
                          <span
                            className={styles.scheduledItemMeta}
                            title={isWakeup ? undefined : entry.cronExpr}
                          >
                            {metaText}
                          </span>
                        </span>
                      </button>
                      <div className={styles.scheduledItemActions}>
                        {entry.scope === 'durable' ? (
                          <>
                            {onToggleScheduledTask && (
                              <button
                                type="button"
                                className={styles.scheduledIconButton}
                                aria-label={
                                  entry.enabled
                                    ? t('scheduledTasks.disable')
                                    : t('scheduledTasks.enable')
                                }
                                title={
                                  entry.enabled
                                    ? t('scheduledTasks.disable')
                                    : t('scheduledTasks.enable')
                                }
                                disabled={busy}
                                onClick={() => onToggleScheduledTask(entry)}
                              >
                                {entry.enabled ? <PauseIcon /> : <PlayIcon />}
                              </button>
                            )}
                            {onRunScheduledTask && entry.enabled && (
                              <button
                                type="button"
                                className={styles.scheduledIconButton}
                                aria-label={t('scheduledTasks.runNow')}
                                title={t('scheduledTasks.runNow')}
                                disabled={busy || manualRunActive}
                                onClick={() => onRunScheduledTask(entry)}
                              >
                                <RefreshCwIcon />
                              </button>
                            )}
                            {onDeleteScheduledTask && (
                              <button
                                type="button"
                                className={styles.scheduledIconButton}
                                aria-label={t('scheduledTasks.delete')}
                                title={t('scheduledTasks.delete')}
                                disabled={busy}
                                onClick={() => {
                                  if (
                                    window.confirm(
                                      t('scheduledTasks.deleteConfirm', {
                                        name: entry.title,
                                      }),
                                    )
                                  ) {
                                    trackScheduledTaskFocus(entry, () =>
                                      onDeleteScheduledTask(entry),
                                    );
                                  }
                                }}
                              >
                                <Trash2Icon />
                              </button>
                            )}
                          </>
                        ) : (
                          onCancelSessionScheduledTask && (
                            <button
                              type="button"
                              className={styles.scheduledIconButton}
                              aria-label={t('environment.scheduledTasks.stop')}
                              title={t('environment.scheduledTasks.stop')}
                              disabled={busy}
                              onClick={() => {
                                trackScheduledTaskFocus(entry, () =>
                                  onCancelSessionScheduledTask(entry),
                                );
                              }}
                            >
                              <CircleStopIcon />
                            </button>
                          )
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        )}

      {items.includes('artifacts') && (
        <section className={styles.section}>
          <button
            type="button"
            className={styles.sectionHeader}
            aria-expanded={artifactsExpanded}
            onClick={() => setArtifactsExpanded((expanded) => !expanded)}
          >
            <span>{t('environment.artifacts')}</span>
            {!artifactsExpanded && <ChevronRightIcon />}
          </button>
          {artifactsExpanded && (
            <>
              {artifactsLoading ? (
                <FileListSkeleton label={t('common.loading')} />
              ) : artifacts?.length ? (
                <ul className={styles.attachmentFiles}>
                  {artifacts.map((artifact) => {
                    const displayName = artifactDisplayName(artifact);
                    return (
                      <li key={artifact.id}>
                        <button
                          type="button"
                          className={styles.attachmentFile}
                          title={displayName}
                          onClick={() => onOpenArtifact?.(artifact.id)}
                        >
                          <FileTypeIcon
                            name={artifact.workspacePath ?? artifact.title}
                            mimeType={artifact.mimeType}
                            size={16}
                            strokeWidth={1.7}
                            className={styles.attachmentFileIcon}
                            aria-hidden="true"
                          />
                          <span className={styles.attachmentFileName}>
                            {displayName}
                          </span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              ) : (
                <p className={styles.emptyDescription}>
                  {t('environment.artifactsEmpty')}
                </p>
              )}
            </>
          )}
        </section>
      )}
    </aside>
  );
}

// 【補足】成果物一覧の読み込み中に表示するスケルトン（灰色のプレースホルダー）。幅の違う 3 行を出す。
function FileListSkeleton({ label }: { label: string }) {
  return (
    <ul
      className={styles.attachmentFiles}
      data-testid="environment-file-list-skeleton"
      role="status"
      aria-label={label}
    >
      {[72, 88, 64].map((width) => (
        <li key={width} className={styles.attachmentFile}>
          <Skeleton className="size-4 shrink-0 rounded-sm" />
          <Skeleton className="h-4" style={{ width: `${width}%` }} />
        </li>
      ))}
    </ul>
  );
}
