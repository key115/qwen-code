// 【補足】このファイルの役割: Web Shell の「右パネル（Right panel）」本体。
// チャット画面の右側にタブ形式で、ファイル変更レビュー、成果物（artifact）プレビュー、
// 定期実行タスク（scheduled task）詳細、サブエージェント、サイドタスク、ターミナル、
// Web プレビュー、トークン/コンテキスト使用量、トラジェクトリ（実行履歴）などを表示する。
// - 主な呼び出し元: packages/web-shell/client/App.tsx（<ArtifactPanel> を docked/drawer の 2 箇所で描画）。
// - ArtifactDetail は WorkspaceArtifactLibraryPage.tsx からも再利用される。
// - タブの状態（tabs / activeTabId）は親（App.tsx）が管理し、このコンポーネントは表示と
//   操作イベントのコールバック呼び出しに専念する「制御されたコンポーネント（controlled component）」。
// - ワークスペースのファイル読み書きは useArtifactWorkspaceTarget() が返す actions 経由で
//   デーモン（daemon）の REST API に委譲する。
import { useDaemonTargetOptional } from '../../config/daemon-target';
import { hasReloadSurvivableDaemonToken } from '../../config/daemon';
import type {
  DaemonSessionArtifact,
  DaemonSessionScheduledTaskStatus,
  SessionSource,
  DaemonSessionMonitorTaskStatus,
  DaemonSessionShellTaskStatus,
  DaemonSessionTaskStatus,
  DaemonSessionTaskWithWorkflowStatus,
} from '@qwen-code/sdk/daemon';
import type { ACPToolCall, TodoItem } from '../../adapters/types';
import type { WebShellRightPanelItem } from '../../customization';
import {
  useConnection,
  useWorkspace,
  type DaemonContextMemoryDetail,
  type DaemonFileStat,
  type DaemonSessionOwnerSnapshot,
  type DaemonSessionActions,
  type DaemonScheduledTask,
} from '@qwen-code/web-shell/daemon-react-sdk';
import {
  scheduledTaskRuntimeKey,
  type SessionDurableScheduledTask,
} from '../../hooks/useSessionScheduledTasks';
import { EditorState } from '@codemirror/state';
import { basicSetup, EditorView } from 'codemirror';
import { DownloadIcon } from 'lucide-react';
import {
  ArchiveIcon,
  ArchiveRestoreIcon,
  ChevronRightIcon,
  CircleHelpIcon,
  CirclePlusIcon,
  Code2Icon,
  EyeIcon,
  ExpandIcon,
  FileDiffIcon,
  GaugeIcon,
  GlobeIcon,
  FolderIcon as FilesIcon,
  ImageIcon,
  LayersIcon,
  WrenchIcon,
  ListTreeIcon,
  MessageCirclePlusIcon,
  PackageIcon,
  PanelRightIcon,
  PlusIcon,
  ShrinkIcon,
  SquareActivityIcon,
  SquareTerminalIcon,
  NetworkIcon,
} from 'lucide-react';
import { Skeleton } from '../ui/skeleton';
import { Button } from '../ui/button';
import { ErrorBoundary } from '../ErrorBoundary';
import { RootErrorFallback } from '../RootErrorFallback';
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { useI18n } from '../../i18n';
import { extractErrorDetail } from '../../utils/errorDetail';
import { DiffView } from '../messages/tools/DiffView';
import { TurnCallsPanel } from './TurnCallsPanel';
import { useExternalLinkOpener } from '../../hooks/useExternalLinkOpener';
import { formatRelativeTime } from '../../utils/formatRelativeTime';
import { normalizeTextMediaType } from '../../utils/imageIngestion';
import { DialogShell } from '../dialogs/DialogShell';
import { FileTypeIcon } from '../FileTypeIcon';
import { isSafeHref, Markdown } from '../messages/Markdown';
import { BtwMessage } from '../messages/BtwMessage';
import { explainDisplayLabel } from '../../utils/composerTasks';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '../ui/dropdown-menu';
import {
  buildCron,
  describeCron,
  parseCronToBuilder,
  type BuilderState,
  type Frequency,
} from '../dialogs/scheduledTasksSchedule';
import taskStyles from '../dialogs/ScheduledTasksDialog.module.css';
import {
  artifactKindLabel,
  canPreviewWorkspaceArtifact,
  downloadWorkspaceFile,
  formatArtifactSize,
  getArtifactFreshnessKey,
  getArtifactLocation,
  getArtifactImageMimeType,
  getImageMimeTypeFromPath,
  getReviewDownloadMimeType,
  isAutomationSnapshotArtifact,
  isCodeReviewArtifact,
  isDownloadOnlyWorkspaceArtifact,
  isDocxFile,
  isExcelFile,
  isPdfArtifact,
  isWebPreviewSnapshotArtifact,
  MAX_WORKSPACE_FILE_BLOB_BYTES,
  normalizeArtifactMimeType,
  normalizePath,
  readWorkspaceFileAsBlob,
  loadArtifactPreviewDocument,
} from './artifactUtils';
import {
  displayPath,
  isDownloadableReviewFilePath,
  isRenderedFilePath,
  type TurnOutputFileChange,
  type TurnOutputFileDiff,
  type TurnOutputOpenRequest,
  type TurnOutputScheduledTask,
} from './TurnOutputs';
import { LineStats, sumLineStats } from './LineStats';
import styles from './ArtifactPanel.module.css';
import { CodeReviewArtifactDetail } from './CodeReviewArtifactDetail';
import { ArtifactIcon } from './ArtifactIcon';
import DocxPreview from './DocxPreview';
import { measureSessionTitleScroll } from '../sidebar/sessionTitleScroll';
import { SubagentDetail } from './SubagentDetail';
import { AgentWorkflow } from './AgentWorkflow';
import type { EnvironmentAgentTask } from '../panels/EnvironmentPanel';
import { SideTaskPanel } from './SideTaskPanel';
import { SessionPanel } from './SessionPanel';
import type { WebShellModelManagementOptions } from '../../modelManagement';
import type {
  WebShellUnavailableModel,
  WebShellUnavailableModelTooltipMount,
} from '../../unavailableModels';
import { SessionWorkflowInspector } from '../workflow/SessionWorkflowInspector';
import type { SessionWorkflowProjection } from '../workflow/session-workflow-model';
import { TerminalPanel } from '../terminal/TerminalPanel';
import { DaemonConnectionBanner } from '../DaemonConnectionBanner';
import { WebPreviewPanel } from '../preview/WebPreviewPanel';
import { SavedWebPreview } from '../preview/SavedWebPreview';
import type { WebPreviewState } from '../preview/web-preview';
import { TokenUsagePanel } from './TokenUsagePanel';
import { ArtifactsListPanel } from './ArtifactsListPanel';
import { ChangeOverviewPanel } from './ChangeOverviewPanel';
import { TrajectoryPanel } from './TrajectoryPanel';
import type { TrajectoryPageLoader } from '../../trajectory/useTrajectoryWindow';
import type { ContextUsageControls } from '../../hooks/useContextUsageControls';
import { ContextUsagePanel } from './ContextUsagePanel';
import {
  useArtifactWorkspaceTarget,
  resolveArtifactWorkspaceOwner,
  type ArtifactWorkspaceActions,
} from './useArtifactWorkspaceTarget';
import {
  MonitorTaskDetail,
  ShellTaskDetail,
} from '../messages/TasksStatusMessage';

// 【補足】ファイルブラウザ系の動的 import（コード分割されたチャンクの読み込み）失敗を、
// 描画中の通常エラーと区別するための専用エラー型。WorkspaceFilesPane の failure() で
// instanceof 判定し、「ページ再読み込みが必要」かどうかを決める。
class FilePaneImportError extends Error {}

// 【補足】戻り値型 never は「必ず例外を投げて正常に戻らない」ことを表す（Java には無い型）。
// .catch() に渡して、任意の import 失敗を FilePaneImportError に包み直す。
function fileImportFailed(error: unknown): never {
  throw new FilePaneImportError(
    error instanceof Error ? error.message : String(error),
  );
}

// 【補足】重いコンポーネントは React.lazy() + 動的 import() で遅延読み込みし、初期バンドルを小さくする。
// lazy() は default export を要求するため、名前付き export の WorkspaceFileBrowser は
// { default: ... } に詰め替えている。
const loadWorkspaceFileBrowser = () =>
  import('./WorkspaceFileBrowser')
    .then((module) => ({ default: module.WorkspaceFileBrowser }))
    .catch(fileImportFailed);
const loadPierreFilePreview = () =>
  import('./PierreFilePreview').catch(fileImportFailed);
const SpreadsheetPreview = lazy(() => import('./SpreadsheetPreview'));
const WorkspacePdfRangePreview = lazy(
  () => import('./WorkspacePdfRangePreview'),
);

// 【補足】レビュー画面でファイル一覧とツリーを横並びにできる最小幅（px）。これ未満なら縦積みにする。
const MAX_REVIEW_SIDE_BY_SIDE_WIDTH = 700;
// 【補足】この大きさ（4 MiB）以上の PDF は全体を読み込まず、範囲読み込み（range）プレビューを使う。
const MIN_PDF_RANGE_PREVIEW_BYTES = 4 * 1024 * 1024;
// 【補足】定期実行タスク編集フォームで選べる頻度と「n 分ごと」の選択肢。
const FREQUENCIES: Frequency[] = [
  'daily',
  'weekdays',
  'weekly',
  'hourly',
  'minutes',
  'custom',
];
const MINUTE_INTERVALS = [1, 2, 3, 4, 5, 6, 10, 12, 15, 20, 30];
// 【補足】サイドタスク関連のコールバックが親から渡されなかったときの既定実装。
// 毎レンダーで新しい関数を作らないようモジュールスコープに置き、参照を安定させている。
// rejectMissingSideTaskCreate はセッション作成を要求された時点で Promise を reject する。
const ignoreSideTaskCreated = (_tabId: string, _sessionId: string) => undefined;
const ignoreSideTaskTitleChange = (
  _tabId: string,
  _title: string,
  _fromFirstPrompt?: boolean,
) => undefined;
const rejectMissingSideTaskCreate = () =>
  Promise.reject(new Error('Side-task session creation is unavailable'));

// 【補足】画像タブのバイト列の出所。現状は添付ファイル（attachment）のみで、
// リロード後に attachmentId から画像を再取得するために使う。
export type ImageTabSource = {
  kind: 'attachment';
  attachmentId: string;
  sessionId?: string;
};

// 【補足】右パネルの 1 タブを表す型。`kind` を判別子とする判別可能ユニオン型
// （discriminated union）で、Java の sealed interface + record 群に近い。
// `tab.kind === 'file'` のように比較すると、TypeScript がその分岐内で型を自動的に絞り込む。
// 主な kind:
// - files: ワークスペースのファイルブラウザ / review: 直前ターンのファイル変更レビュー
// - file: 単一ファイルのプレビュー / artifact: セッション成果物のプレビュー
// - scheduled_task: 定期実行タスク詳細 / subagent: サブエージェントの実行内容
// - pending: 中身の読み込み待ち（targetKind に最終的な種類を保持）
// - side_task / session: 別セッションの表示 / terminal・web_preview: 常駐系タブ
// - trajectory / token_usage / context_usage / artifacts / change_overview / workflow / turn_calls
// タブ配列は親（App.tsx）が保持・永続化する。Blob や関数など直列化できない値は復元時に失われる。
export type ArtifactPanelTab =
  | {
      id: string;
      kind: 'files';
      title: string;
      workspaceCwd: string;
      workspaceId?: string;
    }
  | (WebPreviewState & {
      id: string;
      kind: 'web_preview';
      title: string;
    })
  | {
      id: string;
      kind: 'source';
      title: string;
      source: SessionSource;
      sourceSessionId: string;
      workspaceCwd?: string;
      workspaceId?: string;
      owner: DaemonSessionOwnerSnapshot;
      sessionActions: DaemonSessionActions;
    }
  | {
      id: string;
      kind: 'review';
      title: string;
      workspaceCwd?: string;
      workspaceId?: string;
      changes?: readonly TurnOutputFileChange[];
      unfilteredChanges?: readonly TurnOutputFileChange[];
      selectedPath?: string;
      sourceTurnId?: string;
      sourceSessionId?: string;
      sourceToolCallIds?: readonly string[];
    }
  | {
      id: string;
      kind: 'file';
      title: string;
      previewVersion?: number;
      workspacePath: string;
      workspaceCwd?: string;
      workspaceId?: string;
      previewContent?: string;
      previewData?: Blob;
      previewMimeType?: string;
      previewOnly?: boolean;
      sourcePreview?: boolean;
      sourceSessionId?: string;
      /**
       * Set for attachment-backed previews so the tab can re-fetch its bytes
       * after a reload instead of persisting the Blob.
       *
       * 日本語
       * 添付ファイル由来のプレビューで設定される。Blob 自体を永続化する代わりに、
       * リロード後にこの ID からバイト列を取り直せるようにする。
       */
      attachmentId?: string;
      loadError?: string;
    }
  | {
      id: string;
      kind: 'artifact';
      title: string;
      artifactId: string;
      workspaceCwd?: string;
      workspaceId?: string;
      sourceSessionId?: string;
      previewContent?: string;
    }
  | {
      id: string;
      kind: 'scheduled_task';
      title: string;
      task: TurnOutputScheduledTask;
      workspaceCwd?: string;
      workspaceId?: string;
      sourceSessionId?: string;
    }
  | {
      id: string;
      kind: 'image';
      title: string;
      src: string;
      alt?: string;
      /**
       * Where the image bytes come from, so the tab can be rehydrated after a
       * reload without persisting the data URL itself.
       *
       * 日本語
       * 画像バイト列の取得元。data URL そのものを永続化せずに、リロード後に
       * タブを再構築（rehydrate）できるようにするための情報。
       */
      source?: ImageTabSource;
      loadError?: string;
    }
  | {
      id: string;
      kind: 'subagent';
      title: string;
      sessionId: string;
      rootToolCallId: string;
      rootTool: ACPToolCall;
      workspaceCwd?: string;
    }
  | {
      id: string;
      kind: 'pending';
      title: string;
      targetKind:
        | 'review'
        | 'artifact'
        | 'scheduled_task'
        | 'subagent'
        | 'monitor'
        | 'shell';
      sourceSessionId: string;
      sourceTurnId?: string;
      sourceToolCallIds?: readonly string[];
      artifactId?: string;
      selectedPath?: string;
      toolCallId?: string;
      rootToolCallId?: string;
      taskId?: string;
      workspaceCwd?: string;
      workspaceId?: string;
      loadError?: string;
    }
  | {
      id: string;
      kind: 'monitor';
      title: string;
      task: DaemonSessionMonitorTaskStatus;
      sessionId?: string;
      sessionActions?: DaemonSessionActions;
    }
  | {
      id: string;
      kind: 'shell';
      title: string;
      task: DaemonSessionShellTaskStatus;
      sessionId?: string;
      sessionActions?: DaemonSessionActions;
    }
  | {
      id: string;
      kind: 'side_task';
      title: string;
      sessionId?: string;
      parentSessionId: string;
      workspaceCwd?: string;
      nameFromFirstPrompt?: boolean;
      initialPrompt?: string;
    }
  | {
      /** Another session, shown read-only: where a `/send` message runs. （別セッションを読み取り専用で表示するタブ。`/send` で送ったメッセージが実行される先） */
      id: string;
      kind: 'session';
      title: string;
      sessionId: string;
      workspaceCwd: string;
    }
  | {
      id: string;
      kind: 'terminal';
      title: string;
      workspaceCwd?: string;
      initialized?: boolean;
    }
  | {
      id: string;
      kind: 'trajectory';
      title: string;
      sessionId: string;
      /**
       * Fetches transcript pages for `sessionId`. Not serialisable, so a
       * restored tab carries none until the host rewires it — the panel shows
       * its loading state until then.
       *
       * 日本語
       * `sessionId` のトランスクリプト（会話履歴）ページを取得する関数。直列化できないため、
       * 復元されたタブはホスト（App.tsx）が再設定するまでこれを持たず、その間パネルは
       * 読み込み中表示になる。
       */
      loadPage?: TrajectoryPageLoader;
      historyGapRevision?: number;
    }
  | {
      id: string;
      kind: 'token_usage';
      title: string;
      sessionId?: string;
      sessionActions?: DaemonSessionActions;
      closeWithPane?: boolean;
    }
  | {
      id: string;
      kind: 'context_usage';
      title: string;
      sessionId: string;
      sessionActions?: DaemonSessionActions;
      closeWithPane?: boolean;
    }
  | {
      id: string;
      kind: 'artifacts';
      title: string;
      sessionId?: string;
    }
  | {
      id: string;
      kind: 'change_overview';
      title: string;
      workspaceCwd: string;
      workspaceId?: string;
      sessionId?: string;
    }
  | {
      id: string;
      kind: 'workflow';
      title: string;
      sessionId?: string;
    }
  | {
      id: 'turn_calls';
      kind: 'turn_calls';
      title: string;
      sessionId?: string;
      promptLabel?: string;
      /** Id of the turn's leading user message, whose calls this tab lists. （このタブが一覧表示するツール呼び出しを含むターンの、先頭ユーザーメッセージの ID） */
      turnId: string;
      recordId?: string;
      promptId?: string;
    };

// 【補足】Extract<Union, 条件> はユニオン型から条件に合う型だけを取り出すユーティリティ型。
// ここでは特定ワークスペース（workspaceCwd/workspaceId）に紐づくタブだけを抜き出している。
type WorkspaceScopedArtifactPanelTab = Extract<
  ArtifactPanelTab,
  {
    kind: 'review' | 'file' | 'artifact' | 'scheduled_task' | 'change_overview';
  }
>;

// 【補足】戻り値型 `tab is X` は型ガード（type guard）。true を返した分岐では
// 呼び出し側で tab が X 型に絞り込まれる（Java の instanceof パターンマッチに近い）。
function isWorkspaceScopedTab(
  tab: ArtifactPanelTab,
): tab is WorkspaceScopedArtifactPanelTab {
  return (
    tab.kind === 'review' ||
    tab.kind === 'file' ||
    tab.kind === 'artifact' ||
    tab.kind === 'scheduled_task' ||
    tab.kind === 'change_overview'
  );
}

// 【補足】読み込み待ち（pending）タブを、最終的に表示される種類（targetKind）として扱うための関数。
// タブアイコンの選択や「review タブが既にあるか」の判定で、pending 中でも正しい種類を返す。
function getArtifactPanelTabKind(
  tab: ArtifactPanelTab,
): Exclude<ArtifactPanelTab['kind'], 'pending'> {
  return tab.kind === 'pending' ? tab.targetKind : tab.kind;
}

// 【補足】data URL（例: data:image/svg+xml;...）の MIME サブタイプからダウンロード用ファイル名を作る。
// "svg+xml" のような場合は "+" より前（svg）を拡張子にし、判別できなければ png とする。
function imageDownloadName(src: string): string {
  const match = src.match(/^data:image\/([a-z0-9+.+-]+)/i);
  const ext = (match?.[1] ?? 'png').split('+')[0].toLowerCase();
  return `image.${ext}`;
}

// 【補足】サイドタスク（親セッションから派生した別セッション）一覧の 1 項目。
// archivable が true のものだけアーカイブ操作を有効にする。
export interface SideTaskListItem {
  sessionId: string;
  title: string;
  workspaceCwd?: string;
  updatedAt?: string;
  archivable?: boolean;
}

// 【補足】`items` プロップ未指定時に右パネルの「追加」メニュー/空状態で出す項目の既定値。
// 埋め込み先（customization）で files / webPreview / trajectory などを追加できる。
const DEFAULT_RIGHT_PANEL_ITEMS: readonly WebShellRightPanelItem[] = [
  'review',
  'sideTask',
  'changeOverview',
];

// 【補足】ArtifactPanel のプロップ（props）。React のプロップは Java のコンストラクタ引数のような
// 外部入力で、`?` 付きは省略可能。大半は App.tsx が持つ状態と、それを更新するコールバック
// （onXxx）である。タブ集合・選択状態・定期実行タスクのライブ状態などは親が真の値を持つ。
interface ArtifactPanelProps {
  contextUsageControls?: Readonly<Record<string, ContextUsageControls>>;
  artifacts: readonly DaemonSessionArtifact[];
  /**
   * The session's own artifacts, matching the header count badge. The list tab
   * renders these rather than the panel-wide merged collection (which also
   * carries pane/open-time extras used for preview-tab icon lookup).
   *
   * 日本語
   * このセッション自身の成果物一覧（ヘッダーの件数バッジと一致する）。成果物一覧タブは、
   * パネル全体でマージされたコレクション（プレビュータブのアイコン検索用に、ペインや
   * タブを開いた時点の追加分も含む）ではなく、こちらを表示する。
   */
  sessionArtifacts?: readonly DaemonSessionArtifact[];
  /** Open an artifact preview tab from the artifacts list tab. （成果物一覧タブから成果物プレビュータブを開く） */
  onOpenArtifact?: (artifactId: string) => void;
  tabs: readonly ArtifactPanelTab[];
  activeTabId: string | null;
  reviewChanges: readonly TurnOutputFileChange[];
  selectedReviewPath: string | null;
  panelWidth?: number;
  workspaceCwd?: string;
  loading?: boolean;
  restoring?: boolean;
  error?: string | null;
  onSelectTurnCallsPrompt?: (
    turnId: string,
    recordId?: string,
    promptId?: string,
    promptLabel?: string,
  ) => void;
  onSelectTab: (tabId: string) => void;
  onCloseTab: (tabId: string) => void;
  onOpenFilePreview: (
    change: TurnOutputFileChange | string,
    workspaceCwd?: string,
    workspaceId?: string,
  ) => void;
  /** Open a context-panel memory file in a read-only preview. （コンテキストパネルのメモリファイルを読み取り専用プレビューで開く） */
  onOpenMemoryFile?: (
    file: DaemonContextMemoryDetail,
    workspaceCwd: string,
  ) => void;
  latestReviewAvailable?: boolean;
  onOpenLatestReview?: () => void;
  /**
   * Offer the delivery-unit change overview tab. Gated on an active workspace
   * (a cwd to scope it to), not on git-ness: a non-git workspace still opens
   * the tab, which reports that it is not a git repository.
   *
   * 日本語
   * 配信単位（delivery-unit）の変更概要タブを提供するかどうか。git リポジトリかどうかではなく、
   * アクティブなワークスペース（範囲を絞る cwd）があるかで判定する。git でないワークスペースでも
   * タブは開き、タブ内で「git リポジトリではない」と表示する。
   */
  changeOverviewAvailable?: boolean;
  onOpenChangeOverview?: () => void;
  /** Open an interactive terminal tab in this panel (shown as an empty-state action). （このパネルに対話型ターミナルタブを開く。空状態のアクションとして表示） */
  onOpenTerminal?: () => void;
  /** Open this session's trajectory tab (shown as an empty-state action). （このセッションのトラジェクトリ（実行履歴）タブを開く。空状態のアクションとして表示） */
  onOpenTrajectory?: () => void;
  /**
   * Id of the tab `onOpenTrajectory` opens. Tabs can belong to other sessions
   * — split view opens one per pane, and a restored tab keeps the session it
   * was opened for — so the entry has to look for this session's tab rather
   * than for any trajectory tab at all.
   *
   * 日本語
   * `onOpenTrajectory` が開くタブの ID。タブは他セッションのものでもあり得る（分割表示では
   * ペインごとに 1 つ開き、復元タブは開いた時のセッションを保持する）ため、メニュー項目は
   * 「何らかのトラジェクトリタブ」ではなく「このセッションのタブ」があるかで判定する必要がある。
   */
  trajectoryTabId?: string;
  onOpenFiles?: () => void;
  onReferenceFile?: (path: string) => void;
  onOpenWebPreview?: () => void;
  onWebPreviewChange?: (tabId: string, state: WebPreviewState) => void;
  items?: readonly WebShellRightPanelItem[];
  sideTaskAvailable?: boolean;
  sideTasks?: readonly SideTaskListItem[];
  archivedSideTasks?: readonly SideTaskListItem[];
  sideTasksLoading?: boolean;
  /** Disables New side task controls while daemon load admission is paused. （デーモンが負荷のため受け付けを一時停止している間、「新しいサイドタスク」操作を無効化する） */
  overloadPaused?: boolean;
  onCreateSideTask?: () => void;
  onOpenSideTask?: (sideTask: SideTaskListItem) => void;
  onArchiveSideTasks?: (
    sideTasks: readonly SideTaskListItem[],
  ) => void | Promise<void>;
  onUnarchiveSideTasks?: (
    sideTasks: readonly SideTaskListItem[],
  ) => void | Promise<void>;
  onSideTaskMenuOpen?: () => void;
  onCreateSideTaskSession?: (
    tabId: string,
    parentSessionId: string,
    title: string,
  ) => Promise<{ sessionId: string; displayName?: string }>;
  onSideTaskCreated?: (tabId: string, sessionId: string) => void;
  onSideTaskTitleChange?: (
    tabId: string,
    title: string,
    fromFirstPrompt?: boolean,
  ) => void;
  onSideTaskInitialPromptRefused?: (tabId: string) => void;
  onNestedRightPanelOpen?: (request: TurnOutputOpenRequest) => void;
  onNestedArtifactsChange?: (
    sessionId: string,
    artifacts: readonly DaemonSessionArtifact[],
  ) => void;
  onOpenNestedSubagent?: (
    tool: ACPToolCall,
    sessionId: string,
    workspaceCwd?: string,
  ) => void;
  agentTasks?: readonly EnvironmentAgentTask[];
  /** The background task shown in the active tab, when it can be explained. （アクティブタブに表示中のバックグラウンドタスク。説明（explain）可能な場合のみ設定） */
  explainTask?: DaemonSessionTaskWithWorkflowStatus | null;
  onExplainTask?: (task: DaemonSessionTaskWithWorkflowStatus) => void;
  /** A pending/settled task explanation to mirror in place (taskId-matched). （生成中/完了済みのタスク説明。taskId が一致するときにパネル内へそのまま表示する） */
  taskExplanation?: {
    messageId: string;
    taskId: string;
    question: string;
    answer: string;
    isPending: boolean;
  } | null;
  agentTraceLoading?: boolean;
  agentTraceError?: string;
  onOpenWorkflowAgent?: (task: EnvironmentAgentTask) => void;
  onError?: (error: unknown, fallback: string) => void;
  sessionWorkflowEnabled?: boolean;
  modelManagement?: WebShellModelManagementOptions;
  unavailableModels?: readonly WebShellUnavailableModel[];
  mountUnavailableModelTooltip?: WebShellUnavailableModelTooltipMount;
  workflow?: {
    todos: readonly TodoItem[];
    tools: readonly ACPToolCall[];
    tasks: readonly DaemonSessionTaskStatus[];
    /** Shared per-render projection; also feeds the cockpit and its graph. （レンダーごとに共有される射影（projection）。コックピット表示とそのグラフにも使われる） */
    projection?: SessionWorkflowProjection;
    artifacts: readonly DaemonSessionArtifact[];
    selectedTodoId?: string;
    onSelectedTodoIdChange: (todoId: string | undefined) => void;
    onExpandGraph: () => void;
    onOpenSubagent: (tool: ACPToolCall) => void;
    onOpenArtifact?: (artifactId: string) => void;
    canvasMode?: boolean;
  };
  onImageIngestionNotice?: (tone: 'warning' | 'error', message: string) => void;
  liveSessionScheduledTasks?: ReadonlyMap<
    string,
    DaemonSessionScheduledTaskStatus
  >;
  /** Owner of the live snapshot; other sessions must not borrow it. （ライブスナップショットの所有セッション。他セッションのタスク表示に流用してはならない） */
  liveSessionScheduledTasksOwnerSessionId?: string;
  liveDurableScheduledTasks?: readonly SessionDurableScheduledTask[];
  /** Workspace covered by `hasLiveDurableScheduledSnapshot` (`null` = primary). （`hasLiveDurableScheduledSnapshot` が対象とするワークスペース。`null` はプライマリ） */
  liveDurableScheduledTasksWorkspaceId?: string | null;
  confirmedDeletedDurableTaskKeys?: ReadonlySet<string>;
  confirmedCancelledSessionTaskIds?: ReadonlySet<string>;
  hasLiveDurableScheduledSnapshot?: boolean;
  hasLiveSessionScheduledSnapshot?: boolean;
  onCancelSessionScheduledTask?: (
    taskId: string,
    source?: 'cron' | 'wakeup',
  ) => Promise<boolean>;
  onSessionScheduledTaskStopped?: (
    taskId: string,
    sourceSessionId?: string,
    source?: 'cron' | 'wakeup',
  ) => void;
  onDurableScheduledTaskDeleted?: (
    id: string,
    workspaceId: string | undefined,
    sourceSessionId: string | undefined,
  ) => void;
  onScheduledTasksMutated?: () => void;
  deferSubagentMount?: boolean;
  onClose: () => void;
  variant?: 'docked' | 'drawer';
  fullscreen?: boolean;
  onToggleFullscreen?: () => void;
}

// 【補足】'files' タブの中身。ワークスペースのファイルブラウザ（WorkspaceFileBrowser）を遅延読み込みし、
// 選択ファイルのプレビューに WorkspaceFilePreview（ソース表示は PierreFilePreview）を使う。
// タブが記憶する workspaceId と現在解決されたワークスペースが一致しないときは actions を渡さず
// 「ワークスペースが見つからない」表示にする（別ワークスペースへの誤アクセス防止）。
// 引数型の `& Pick<ArtifactPanelProps, ...>` は、親プロップ型から一部のキーだけを借りる交差型。
function WorkspaceFilesPane({
  tab,
  workspaceCwd,
  onOpenFilePreview,
  onReferenceFile,
  onClose,
}: {
  onClose: () => void;
  tab: Extract<ArtifactPanelTab, { kind: 'files' }>;
} & Pick<
  ArtifactPanelProps,
  'workspaceCwd' | 'onOpenFilePreview' | 'onReferenceFile'
>) {
  const { t, language } = useI18n();
  const daemonTarget = useDaemonTargetOptional();
  const WorkspaceFileBrowser = useMemo(
    () => lazy(loadWorkspaceFileBrowser),
    [],
  );
  const PierreFilePreview = useMemo(() => lazy(loadPierreFilePreview), []);
  const target = useArtifactWorkspaceTarget(tab.workspaceCwd);
  const actions =
    target?.workspaceId === tab.workspaceId ? target?.actions : undefined;
  if (!actions) {
    return (
      <div className={styles.empty} role="alert">
        {t('workspace.notFoundDescription')}
      </div>
    );
  }
  const failure = (error: Error, reset: () => void) => {
    // Browsers cache rejected module imports too; only a page reload clears
    // that cache. Renderer errors can remount locally without losing the tree.
    //
    // 日本語
    // ブラウザは失敗したモジュール import の結果もキャッシュし、そのキャッシュはページの
    // 再読み込みでしか消えない。一方、描画エラーならツリーを失わずにその場で再マウントできる。
    // 【補足】canReload(): デーモン接続トークンがリロード後も残る（保存されている）場合に限り
    // リロードを許す。残らない場合にリロードすると認証が切れるため、代わりにタブを閉じる案内を出す。
    const reload = error instanceof FilePaneImportError;
    const canReload = () =>
      Boolean(
        daemonTarget &&
          (!daemonTarget.activeToken || hasReloadSurvivableDaemonToken()),
      );
    if (reload && !canReload())
      return (
        <div role="alert" className={styles.empty}>
          <p>{t('files.loadFailed')}</p>
          <p>{t('files.reloadUnavailable')}</p>
          <Button onClick={onClose}>{t('files.close')}</Button>
        </div>
      );
    return (
      <RootErrorFallback
        error={error}
        language={language}
        retryMode={reload ? 'reload' : 'reset'}
        onRetry={
          reload
            ? () => {
                if (canReload()) window.location.reload();
                else onClose();
              }
            : reset
        }
      />
    );
  };
  return (
    <ErrorBoundary label="workspace file browser" fallback={failure}>
      <Suspense
        fallback={
          <div className={`${styles.empty} text-center`} role="status">
            {t('common.loading')}
          </div>
        }
      >
        <WorkspaceFileBrowser
          key={`${tab.workspaceCwd}:${tab.workspaceId ?? ''}`}
          workspaceCwd={tab.workspaceCwd}
          actions={actions}
          onOpenPreview={(path) =>
            onOpenFilePreview(path, tab.workspaceCwd, tab.workspaceId)
          }
          onReferenceFile={
            tab.workspaceCwd === workspaceCwd ? onReferenceFile : undefined
          }
          renderPreview={(path, source, version) => (
            <WorkspaceFilePreview
              key={`${path}:${source}:${version}`}
              workspacePath={path}
              workspaceActions={actions}
              previewKind={source ? 'source' : undefined}
              sourceRenderer={(content) => (
                <ErrorBoundary
                  label="workspace file source"
                  resetKeys={[path]}
                  fallback={failure}
                >
                  <Suspense
                    fallback={
                      <div className={styles.empty}>{t('common.loading')}</div>
                    }
                  >
                    <PierreFilePreview path={path} content={content} />
                  </Suspense>
                </ErrorBoundary>
              )}
            />
          )}
        />
      </Suspense>
    </ErrorBoundary>
  );
}

// 【補足】右パネルのメインコンポーネント。処理の流れ:
// 1. activeTabId からアクティブタブを決定（見つからなければ先頭タブ）。
// 2. 「＋（追加）」メニューに出す項目を、items 設定・利用可否・既存タブの有無から計算。
// 3. アクティブタブがワークスペース依存なら、そのワークスペースの actions を解決する。
// 4. 描画: ヘッダー（タブ列・操作ボタン）→ 本体。terminal / web_preview / files タブは
//    状態（シェル接続や iframe）を保つため常にマウントし、hidden 属性や CSS クラスで表示を切り替える。その他のタブは
//    アクティブなものだけを kind ごとに条件分岐で描画する。
export function ArtifactPanel({
  contextUsageControls,
  artifacts,
  sessionArtifacts,
  onOpenArtifact,
  tabs,
  activeTabId,
  reviewChanges,
  selectedReviewPath,
  panelWidth,
  workspaceCwd,
  loading,
  restoring = false,
  error,
  onSelectTab,
  onSelectTurnCallsPrompt,
  onCloseTab,
  onOpenFilePreview,
  onOpenMemoryFile,
  latestReviewAvailable = false,
  onOpenLatestReview,
  changeOverviewAvailable = false,
  onOpenChangeOverview,
  onOpenTerminal,
  onOpenTrajectory,
  trajectoryTabId,
  onOpenFiles,
  onReferenceFile,
  onOpenWebPreview,
  onWebPreviewChange,
  items = DEFAULT_RIGHT_PANEL_ITEMS,
  sideTaskAvailable = false,
  sideTasks = [],
  archivedSideTasks = [],
  sideTasksLoading = false,
  overloadPaused = false,
  onCreateSideTask,
  onOpenSideTask,
  onArchiveSideTasks,
  onUnarchiveSideTasks,
  onSideTaskMenuOpen,
  onCreateSideTaskSession,
  onSideTaskCreated,
  onSideTaskTitleChange,
  onSideTaskInitialPromptRefused,
  onNestedRightPanelOpen,
  onNestedArtifactsChange,
  onOpenNestedSubagent,
  agentTasks = [],
  explainTask,
  onExplainTask,
  taskExplanation,
  agentTraceLoading = false,
  agentTraceError,
  onOpenWorkflowAgent,
  onError,
  sessionWorkflowEnabled,
  modelManagement,
  unavailableModels,
  mountUnavailableModelTooltip,
  workflow,
  onImageIngestionNotice,
  liveSessionScheduledTasks,
  liveSessionScheduledTasksOwnerSessionId,
  liveDurableScheduledTasks,
  liveDurableScheduledTasksWorkspaceId,
  confirmedDeletedDurableTaskKeys,
  confirmedCancelledSessionTaskIds,
  hasLiveDurableScheduledSnapshot = false,
  hasLiveSessionScheduledSnapshot = false,
  onCancelSessionScheduledTask,
  onSessionScheduledTaskStopped,
  onDurableScheduledTaskDeleted,
  onScheduledTasksMutated,
  deferSubagentMount = false,
  onClose,
  variant = 'docked',
  fullscreen = false,
  onToggleFullscreen,
}: ArtifactPanelProps) {
  const { t } = useI18n();
  const workspace = useWorkspace();
  const filesOwner = resolveArtifactWorkspaceOwner(
    workspace.capabilities,
    workspaceCwd,
  );
  const [sideTaskMenuOpen, setSideTaskMenuOpen] = useState(false);
  // 【補足】添付ファイル（HTML/Markdown）を「ソース表示」と「レンダリング表示」で切り替える際、
  // レンダリング表示中のタブ ID を保持する。タブが変わると自動的にソース表示へ戻る。
  const [previewAttachmentId, setPreviewAttachmentId] = useState<string>();
  // 【補足】サイドタスクのドロップダウンはマウスホバーで開閉する。マウスがトリガーから
  // メニュー本体へ移動する間に閉じないよう、閉じる処理を 120ms 遅延させるタイマーを持つ。
  // useRef は再レンダーをまたいで値を保持する入れ物（変更しても再描画は起きない）。
  const sideTaskMenuCloseTimerRef = useRef<ReturnType<
    typeof setTimeout
  > | null>(null);
  const openSideTaskMenu = useCallback(() => {
    if (sideTaskMenuCloseTimerRef.current) {
      clearTimeout(sideTaskMenuCloseTimerRef.current);
      sideTaskMenuCloseTimerRef.current = null;
    }
    setSideTaskMenuOpen(true);
  }, []);
  const scheduleSideTaskMenuClose = useCallback(() => {
    if (sideTaskMenuCloseTimerRef.current) {
      clearTimeout(sideTaskMenuCloseTimerRef.current);
    }
    sideTaskMenuCloseTimerRef.current = setTimeout(() => {
      setSideTaskMenuOpen(false);
      sideTaskMenuCloseTimerRef.current = null;
    }, 120);
  }, []);
  // 【補足】メニューが開いたら親へ通知（親側でサイドタスク一覧の再取得などに使う）。
  useEffect(() => {
    if (sideTaskMenuOpen) onSideTaskMenuOpen?.();
  }, [onSideTaskMenuOpen, sideTaskMenuOpen]);
  // 【補足】useEffect の戻り値はクリーンアップ関数。依存配列 [] なのでアンマウント時に 1 度だけ実行され、
  // 未発火のタイマーを破棄して、アンマウント後の setState を防ぐ。
  useEffect(
    () => () => {
      if (sideTaskMenuCloseTimerRef.current) {
        clearTimeout(sideTaskMenuCloseTimerRef.current);
      }
    },
    [],
  );
  const activeTab = tabs.find((tab) => tab.id === activeTabId) ?? tabs[0];
  // 【補足】定期実行タスクのライブ状態（liveSessionScheduledTasks 等）は特定セッションのもの。
  // アクティブタブのタスクが別セッション由来なら、そのライブ状態を使ってはいけないため false になる。
  const liveSnapshotBelongsToActiveTask =
    activeTab?.kind !== 'scheduled_task' ||
    !activeTab.sourceSessionId ||
    !liveSessionScheduledTasksOwnerSessionId ||
    activeTab.sourceSessionId === liveSessionScheduledTasksOwnerSessionId;
  const sourceHtmlPreview =
    activeTab?.kind === 'file' &&
    activeTab.sourcePreview &&
    (/\.html?$/i.test(activeTab.workspacePath) ||
      normalizeArtifactMimeType(
        activeTab.previewMimeType || activeTab.previewData?.type,
      ) === 'text/html');
  // 【補足】プレビュー専用（previewOnly）の HTML/Markdown 添付で、テキストとして読める場合に限り
  // 「ソース/プレビュー切替」ボタンを出す。sourceHtmlPreview（ソース表示固定の HTML）は対象外。
  const canPreviewAttachment =
    activeTab?.kind === 'file' &&
    activeTab.previewOnly === true &&
    !sourceHtmlPreview &&
    /\.(?:html?|md|markdown)$/i.test(activeTab.workspacePath) &&
    (activeTab.previewContent !== undefined ||
      !activeTab.previewData ||
      Boolean(
        normalizeTextMediaType(
          activeTab.previewMimeType || activeTab.previewData.type,
          activeTab.workspacePath,
        ),
      ));
  const attachmentPreview = previewAttachmentId === activeTab?.id;
  // 【補足】以下の show*MenuItem は「＋」メニュー（および空状態）に各項目を出すかどうか。
  // 基本条件は「items 設定に含まれる」「対応するコールバックがある」「同種のタブがまだ無い」。
  const showReviewMenuItem =
    items.includes('review') &&
    !tabs.some((tab) => getArtifactPanelTabKind(tab) === 'review');
  const showSideTaskMenuItems =
    items.includes('sideTask') &&
    sideTaskAvailable &&
    Boolean(onCreateSideTask);
  const hasArchivableSideTasks = sideTasks.some(
    (sideTask) => sideTask.archivable === true,
  );
  const showTerminalMenuItem = Boolean(onOpenTerminal);
  const showWebPreviewMenuItem =
    items.includes('webPreview') && Boolean(onOpenWebPreview);
  const showTrajectoryMenuItem =
    items.includes('trajectory') &&
    Boolean(onOpenTrajectory) &&
    !tabs.some((tab) => tab.id === trajectoryTabId);
  const showFilesMenuItem =
    items.includes('files') &&
    Boolean(onOpenFiles) &&
    !tabs.some(
      (tab) =>
        tab.kind === 'files' &&
        tab.workspaceCwd === workspaceCwd &&
        tab.workspaceId === filesOwner?.id,
    );
  const showChangeOverviewMenuItem =
    items.includes('changeOverview') &&
    changeOverviewAvailable &&
    Boolean(onOpenChangeOverview) &&
    !tabs.some((tab) => tab.id === 'change_overview');
  const showAddMenu =
    Boolean(activeTab) &&
    (showFilesMenuItem ||
      showReviewMenuItem ||
      showSideTaskMenuItems ||
      showTerminalMenuItem ||
      showWebPreviewMenuItem ||
      showTrajectoryMenuItem ||
      showChangeOverviewMenuItem);
  // 【補足】アクティブタブがワークスペース依存の場合、そのタブが記録した cwd/ID から
  // ワークスペース操作（actions）を解決する。解決した workspaceId がタブの記録と一致する場合のみ
  // actions を採用する。例外として、workspaceId を持たない定期実行タスクタブはプライマリ
  // ワークスペースに属するとみなす。一致しなければ undefined となり、本体で
  // 「ワークスペースが見つからない」表示になる（別ワークスペースへ読み書きしないための安全策）。
  const activeWorkspaceIdentity =
    activeTab && isWorkspaceScopedTab(activeTab)
      ? {
          workspaceCwd: activeTab.workspaceCwd,
          workspaceId: activeTab.workspaceId,
        }
      : undefined;
  const activeWorkspaceTarget = useArtifactWorkspaceTarget(
    activeWorkspaceIdentity?.workspaceCwd,
  );
  const activeWorkspaceActions =
    activeWorkspaceTarget?.workspaceId ===
      activeWorkspaceIdentity?.workspaceId ||
    (activeTab?.kind === 'scheduled_task' &&
      activeWorkspaceTarget?.primary === true &&
      activeWorkspaceIdentity?.workspaceId === undefined)
      ? activeWorkspaceTarget?.actions
      : undefined;
  const activeTabArtifact =
    activeTab?.kind === 'artifact'
      ? artifacts.find((item) => item.id === activeTab.artifactId)
      : undefined;

  // （下の JSX コメント "Another session's tab is named by its title alone." の訳）
  // 別セッション（session）タブはアイコンを出さず、タイトルだけで名前を表示する。
  // 【補足】本体の描画は三項演算子の連鎖で、優先順位は次のとおり:
  // 1. 復元中でタブ無し → スケルトン表示 / 2. terminal・web_preview・files → 上で常駐描画済みなので null
  // 3. タブ無し → 空状態のアクション一覧 / 4. pending → 読み込み中 or エラー
  // 5. workflow / 6. ワークスペース依存タブで actions が解決できない → 「見つからない」警告
  //    （ただし差分を持つ review、previewOnly の file、Web プレビューのスナップショット、
  //     非永続の定期実行タスクは actions 無しでも表示できるので除外）
  // 7. 以降 kind ごとの詳細コンポーネント。最後の else は scheduled_task。
  // 【補足】JSX 内の主な分岐の補足（JSX 内にはコメントを置けないためここにまとめる）:
  // - 空状態のサイドタスク項目: 既存サイドタスクが 0 件なら「新規作成」ボタン 1 つ、
  //   1 件以上ならホバーで開くドロップダウン（開く/アーカイブ/アーカイブ済みの復元/新規）。
  // - file タブ: 添付由来でまだバイト列が届いていなければ読み込み中表示。sourcePreview の Blob が
  //   docx/Excel/PDF/テキストのいずれでもなければ SourceBlobPreview（画像 or ダウンロード）、
  //   それ以外は WorkspaceFilePreview に委ねる。`activeWorkspaceActions!` の `!` は
  //   「null/undefined ではない」と型チェッカーに伝える非 null アサーション（実行時チェックはしない）。
  // - scheduled_task タブ: 親から届いたライブ状態のうち、このタスクに該当するものだけを
  //   scheduledTaskRuntimeKey()（scope/source/id を連結したキー）や
  //   JSON.stringify([workspaceId, id]) のキーで引き当てて ScheduledTaskDetail に渡す。
  //   cron が '@wakeup' のものは一度きりの「起床（wakeup）」タスクとして区別される。
  return (
    <aside
      className={`${styles.panel} ${variant === 'drawer' ? styles.panelDrawer : ''} ${fullscreen ? styles.panelFullscreen : ''}`}
      style={
        variant === 'docked' && panelWidth && !fullscreen
          ? { flexBasis: panelWidth, width: panelWidth }
          : undefined
      }
      aria-label="Right panel"
    >
      <div className={styles.header}>
        {tabs.length > 0 && (
          <div className={styles.tabs} role="tablist" aria-label="Right panel">
            {tabs.map((tab) => (
              <div
                key={tab.id}
                className={[
                  styles.tabItem,
                  tab.id === activeTab?.id ? styles.tabActive : '',
                ]
                  .filter(Boolean)
                  .join(' ')}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab.id === activeTab?.id}
                  className={styles.tab}
                  onClick={() => onSelectTab(tab.id)}
                  onMouseEnter={(event) =>
                    measureSessionTitleScroll(event.currentTarget)
                  }
                  onFocus={(event) =>
                    measureSessionTitleScroll(event.currentTarget)
                  }
                  title={
                    tab.kind === 'turn_calls' ? t('turnCalls.title') : tab.title
                  }
                >
                  {/* Another session's tab is named by its title alone. */}
                  {tab.kind !== 'session' && (
                    <span
                      className={`${styles.tabIcon} ${getArtifactPanelTabKind(tab) === 'artifact' ? styles.tabArtifactIcon : ''}`}
                      aria-hidden="true"
                    >
                      {getArtifactPanelTabKind(tab) === 'review' ? (
                        <TabReviewIcon />
                      ) : tab.kind === 'files' ? (
                        <FilesIcon className={styles.tabIconSvg} />
                      ) : tab.kind === 'workflow' ? (
                        <NetworkIcon
                          className={styles.tabIconSvg}
                          strokeWidth={1.6}
                        />
                      ) : tab.kind === 'file' ? (
                        <FileTypeIcon
                          name={tab.workspacePath}
                          className={styles.tabIconSvg}
                          strokeWidth={1.6}
                        />
                      ) : getArtifactPanelTabKind(tab) === 'artifact' ? (
                        <ArtifactIcon
                          artifact={artifacts.find(
                            (artifact) =>
                              'artifactId' in tab &&
                              artifact.id === tab.artifactId,
                          )}
                          className={styles.tabIconSvg}
                        />
                      ) : getArtifactPanelTabKind(tab) === 'subagent' ? (
                        <TabSubagentIcon />
                      ) : getArtifactPanelTabKind(tab) === 'monitor' ? (
                        <SquareActivityIcon
                          className={styles.tabIconSvg}
                          strokeWidth={1.6}
                        />
                      ) : getArtifactPanelTabKind(tab) === 'shell' ? (
                        <SquareTerminalIcon
                          className={styles.tabIconSvg}
                          strokeWidth={1.6}
                        />
                      ) : getArtifactPanelTabKind(tab) === 'side_task' ? (
                        <MessageCirclePlusIcon
                          className={styles.tabIconSvg}
                          strokeWidth={1.6}
                        />
                      ) : tab.kind === 'web_preview' ? (
                        <GlobeIcon className={styles.tabIconSvg} />
                      ) : tab.kind === 'terminal' ? (
                        <SquareTerminalIcon
                          className={styles.tabIconSvg}
                          strokeWidth={1.6}
                        />
                      ) : getArtifactPanelTabKind(tab) === 'image' ? (
                        <ImageIcon
                          className={styles.tabIconSvg}
                          strokeWidth={1.6}
                        />
                      ) : tab.kind === 'context_usage' ? (
                        <LayersIcon
                          className={styles.tabIconSvg}
                          strokeWidth={1.6}
                        />
                      ) : tab.kind === 'token_usage' ? (
                        <GaugeIcon
                          className={styles.tabIconSvg}
                          strokeWidth={1.6}
                        />
                      ) : tab.kind === 'artifacts' ? (
                        <PackageIcon
                          className={styles.tabIconSvg}
                          strokeWidth={1.6}
                        />
                      ) : tab.kind === 'turn_calls' ? (
                        <WrenchIcon
                          className={styles.tabIconSvg}
                          strokeWidth={1.6}
                        />
                      ) : tab.kind === 'trajectory' ? (
                        <ListTreeIcon
                          className={styles.tabIconSvg}
                          strokeWidth={1.6}
                        />
                      ) : tab.kind === 'change_overview' ? (
                        <FileDiffIcon
                          className={styles.tabIconSvg}
                          strokeWidth={1.6}
                        />
                      ) : (
                        <TabScheduledTaskIcon />
                      )}
                    </span>
                  )}
                  <span
                    className={styles.tabTitle}
                    data-web-shell-session-title
                  >
                    <span className={styles.tabTitleInner}>
                      {tab.kind === 'turn_calls'
                        ? t('turnCalls.title')
                        : tab.title}
                    </span>
                  </span>
                </button>
                <button
                  type="button"
                  className={styles.tabCloseButton}
                  onClick={() => onCloseTab(tab.id)}
                  aria-label={`Close ${tab.kind === 'turn_calls' ? t('turnCalls.title') : tab.title}`}
                  title="Close"
                >
                  <CloseIcon />
                </button>
              </div>
            ))}
          </div>
        )}
        <div className={styles.headerActions}>
          {explainTask && onExplainTask && (
            <button
              type="button"
              className={styles.iconButton}
              aria-label={t('tasks.explain.aria', {
                label: explainDisplayLabel(explainTask.label),
              })}
              title={t('tasks.explain.tooltip')}
              data-testid="artifact-panel-explain"
              onClick={() => onExplainTask(explainTask)}
            >
              <CircleHelpIcon className={styles.toolbarIcon} aria-hidden />
            </button>
          )}
          {showAddMenu && (
            <DropdownMenu modal={false}>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  className={`${styles.iconButton} ${styles.addButton}`}
                  aria-label={t('rightPanel.add')}
                  title={t('rightPanel.add')}
                >
                  <PlusIcon className={styles.toolbarIcon} />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-64">
                {showFilesMenuItem && (
                  <DropdownMenuItem onSelect={onOpenFiles}>
                    <FilesIcon />
                    <span className={styles.sideTaskListTitle}>
                      {t('files.title')}
                    </span>
                  </DropdownMenuItem>
                )}
                {showReviewMenuItem && (
                  <DropdownMenuItem
                    disabled={!latestReviewAvailable || !onOpenLatestReview}
                    onSelect={onOpenLatestReview}
                  >
                    <TabReviewIcon />
                    <span className={styles.sideTaskListTitle}>
                      {t('turnOutputs.review')}
                    </span>
                  </DropdownMenuItem>
                )}
                {showChangeOverviewMenuItem && (
                  <DropdownMenuItem onSelect={onOpenChangeOverview}>
                    <FileDiffIcon
                      className={styles.sideTaskNewIcon}
                      strokeWidth={1.6}
                      aria-hidden="true"
                    />
                    <span className={styles.sideTaskListTitle}>
                      {t('changeOverview.title')}
                    </span>
                  </DropdownMenuItem>
                )}
                {(showReviewMenuItem || showChangeOverviewMenuItem) &&
                  showSideTaskMenuItems && <DropdownMenuSeparator />}
                {showSideTaskMenuItems && (
                  <DropdownMenuItem
                    disabled={sideTasksLoading || overloadPaused}
                    onSelect={onCreateSideTask}
                  >
                    <MessageCirclePlusIcon
                      className={styles.sideTaskNewIcon}
                      strokeWidth={1.6}
                      aria-hidden="true"
                    />
                    <span className={styles.sideTaskListTitle}>
                      {t('sideTask.create')}
                    </span>
                  </DropdownMenuItem>
                )}
                {showTerminalMenuItem &&
                  (showReviewMenuItem || showSideTaskMenuItems) && (
                    <DropdownMenuSeparator />
                  )}
                {showTerminalMenuItem && (
                  <DropdownMenuItem onSelect={() => onOpenTerminal?.()}>
                    <SquareTerminalIcon
                      className={styles.sideTaskNewIcon}
                      strokeWidth={1.6}
                      aria-hidden="true"
                    />
                    <span className={styles.sideTaskListTitle}>
                      {t('terminal.title')}
                    </span>
                  </DropdownMenuItem>
                )}
                {showWebPreviewMenuItem && (
                  <DropdownMenuItem onSelect={onOpenWebPreview}>
                    <GlobeIcon className={styles.sideTaskNewIcon} />
                    <span className={styles.sideTaskListTitle}>
                      {t('webPreview.title')}
                    </span>
                  </DropdownMenuItem>
                )}
                {showTrajectoryMenuItem && (
                  <DropdownMenuItem onSelect={() => onOpenTrajectory?.()}>
                    <ListTreeIcon
                      className={styles.sideTaskNewIcon}
                      strokeWidth={1.6}
                      aria-hidden="true"
                    />
                    <span className={styles.sideTaskListTitle}>
                      {t('trajectory.title')}
                    </span>
                  </DropdownMenuItem>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
          {onToggleFullscreen && (
            <button
              type="button"
              className={`${styles.iconButton} ${styles.fullscreenButton} ${fullscreen ? styles.iconButtonActive : ''}`}
              onClick={onToggleFullscreen}
              aria-label={t(
                fullscreen ? 'common.exitFullscreen' : 'common.fullscreen',
              )}
              aria-pressed={fullscreen}
              title={t(
                fullscreen ? 'common.exitFullscreen' : 'common.fullscreen',
              )}
            >
              {fullscreen ? (
                <ShrinkIcon className={styles.toolbarIcon} aria-hidden />
              ) : (
                <ExpandIcon className={styles.toolbarIcon} aria-hidden />
              )}
            </button>
          )}
          <button
            type="button"
            className={`${styles.iconButton} ${styles.panelToggleButton}`}
            onClick={onClose}
            aria-label={t('chatHeader.toggleRightPanel')}
            aria-pressed="true"
            title={t('chatHeader.toggleRightPanel')}
          >
            <PanelRightIcon className={styles.panelToggleIcon} />
          </button>
        </div>
      </div>
      {(fullscreen || variant === 'drawer') && <DaemonConnectionBanner />}
      {taskExplanation &&
        explainTask &&
        taskExplanation.taskId === explainTask.id && (
          <div
            className={styles.explainBlock}
            data-testid="artifact-panel-explanation"
          >
            <BtwMessage
              key={taskExplanation.messageId}
              question={taskExplanation.question}
              answer={taskExplanation.answer}
              isPending={taskExplanation.isPending}
              hidePrefix
              hideShortcuts
            />
          </div>
        )}
      <div
        className={`${styles.body} ${
          activeTab?.kind === 'side_task' || activeTab?.kind === 'files'
            ? styles.bodySideTask
            : ''
        }`.trim()}
      >
        {tabs
          .filter((tab) => tab.kind === 'web_preview')
          .map((tab) => (
            <div
              key={tab.id}
              className="h-full"
              hidden={tab.id !== activeTab?.id}
            >
              <WebPreviewPanel
                state={tab}
                onChange={(state) => onWebPreviewChange?.(tab.id, state)}
              />
            </div>
          ))}
        {tabs
          .filter((tab) => tab.kind === 'files')
          .map((tab) => (
            <div
              key={tab.id}
              className="h-full"
              hidden={tab.id !== activeTab?.id}
            >
              <WorkspaceFilesPane
                onClose={() => onCloseTab(tab.id)}
                tab={tab}
                workspaceCwd={workspaceCwd}
                onOpenFilePreview={onOpenFilePreview}
                onReferenceFile={onReferenceFile}
              />
            </div>
          ))}
        {tabs
          .filter((tab) => tab.kind === 'terminal')
          .map((tab) => (
            <div
              key={tab.id}
              className={`${styles.terminalPane} ${
                tab.id === activeTab?.id ? '' : styles.terminalPaneHidden
              }`.trim()}
              aria-hidden={tab.id === activeTab?.id ? undefined : true}
            >
              <TerminalPanel
                terminalId={tab.id}
                cwd={tab.workspaceCwd ?? workspaceCwd}
                active={tab.id === activeTab?.id}
                enabled={tab.initialized !== false}
              />
            </div>
          ))}
        {canPreviewAttachment && (
          <button
            type="button"
            className={styles.attachmentPreviewButton}
            onClick={() =>
              setPreviewAttachmentId(
                attachmentPreview ? undefined : activeTab?.id,
              )
            }
            aria-label={t(
              attachmentPreview
                ? 'attachment.showSource'
                : 'attachment.showPreview',
            )}
            aria-pressed={attachmentPreview}
          >
            {attachmentPreview ? (
              <Code2Icon aria-hidden />
            ) : (
              <EyeIcon aria-hidden />
            )}
            {t(
              attachmentPreview
                ? 'attachment.showSource'
                : 'attachment.showPreview',
            )}
          </button>
        )}
        {restoring && !activeTab ? (
          <div
            className="flex flex-col gap-4 p-5"
            data-testid="right-panel-loading-skeleton"
            role="status"
            aria-label={t('common.loading')}
          >
            <Skeleton className="h-5 w-2/5" />
            <Skeleton className="h-32 w-full" />
            <Skeleton className="h-4 w-4/5" />
            <Skeleton className="h-4 w-3/5" />
          </div>
        ) : activeTab?.kind === 'terminal' ||
          activeTab?.kind === 'web_preview' ||
          activeTab?.kind === 'files' ? null : !activeTab ? (
          <div
            className={styles.emptyActions}
            data-testid="right-panel-empty-actions"
          >
            {items.includes('files') && (
              <button
                type="button"
                className={styles.emptyAction}
                disabled={!onOpenFiles}
                onClick={onOpenFiles}
              >
                <span className={styles.emptyActionIcon} aria-hidden="true">
                  <FilesIcon />
                </span>
                <span className={styles.emptyActionTitle}>
                  {t('files.title')}
                </span>
                <span className={styles.emptyActionHint}>
                  {t('files.description')}
                </span>
                <ChevronRightIcon
                  className={styles.emptyActionChevron}
                  strokeWidth={1.6}
                  aria-hidden="true"
                />
              </button>
            )}
            {items.includes('review') && (
              <button
                type="button"
                className={styles.emptyAction}
                disabled={!latestReviewAvailable || !onOpenLatestReview}
                onClick={onOpenLatestReview}
              >
                <span className={styles.emptyActionIcon} aria-hidden="true">
                  <TabReviewIcon />
                </span>
                <span className={styles.emptyActionTitle}>
                  {t('turnOutputs.review')}
                </span>
                <span className={styles.emptyActionHint}>
                  {t('turnOutputs.reviewLatest')}
                </span>
                <ChevronRightIcon
                  className={styles.emptyActionChevron}
                  strokeWidth={1.6}
                  aria-hidden="true"
                />
              </button>
            )}
            {showChangeOverviewMenuItem && (
              <button
                type="button"
                className={styles.emptyAction}
                onClick={onOpenChangeOverview}
              >
                <span className={styles.emptyActionIcon} aria-hidden="true">
                  <FileDiffIcon strokeWidth={1.6} />
                </span>
                <span className={styles.emptyActionTitle}>
                  {t('changeOverview.title')}
                </span>
                <span className={styles.emptyActionHint}>
                  {t('changeOverview.description')}
                </span>
                <ChevronRightIcon
                  className={styles.emptyActionChevron}
                  strokeWidth={1.6}
                  aria-hidden="true"
                />
              </button>
            )}
            {items.includes('sideTask') &&
              sideTaskAvailable &&
              onCreateSideTask &&
              (sideTasks.length === 0 && archivedSideTasks.length === 0 ? (
                <button
                  type="button"
                  className={styles.emptyAction}
                  disabled={sideTasksLoading || overloadPaused}
                  aria-busy={sideTasksLoading}
                  onClick={onCreateSideTask}
                >
                  <span className={styles.emptyActionIcon} aria-hidden="true">
                    <MessageCirclePlusIcon strokeWidth={1.6} />
                  </span>
                  <span className={styles.emptyActionTitle}>
                    {t('sideTask.title')}
                  </span>
                  <span className={styles.emptyActionHint}>
                    {t('sideTask.description')}
                  </span>
                  <ChevronRightIcon
                    className={styles.emptyActionChevron}
                    strokeWidth={1.6}
                    aria-hidden="true"
                  />
                </button>
              ) : (
                <DropdownMenu
                  open={sideTaskMenuOpen}
                  onOpenChange={setSideTaskMenuOpen}
                  modal={false}
                >
                  <DropdownMenuTrigger asChild>
                    <button
                      type="button"
                      className={styles.emptyAction}
                      aria-expanded={sideTaskMenuOpen}
                      onMouseEnter={openSideTaskMenu}
                      onMouseLeave={scheduleSideTaskMenuClose}
                    >
                      <span
                        className={styles.emptyActionIcon}
                        aria-hidden="true"
                      >
                        <MessageCirclePlusIcon strokeWidth={1.6} />
                      </span>
                      <span className={styles.emptyActionTitle}>
                        {t('sideTask.title')}
                      </span>
                      <span className={styles.emptyActionHint}>
                        {t('sideTask.description')}
                      </span>
                      <ChevronRightIcon
                        className={styles.emptyActionChevron}
                        strokeWidth={1.6}
                        aria-hidden="true"
                      />
                    </button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent
                    align="end"
                    className="w-80"
                    onMouseEnter={openSideTaskMenu}
                    onMouseLeave={scheduleSideTaskMenuClose}
                  >
                    {sideTasks.map((sideTask) => {
                      const content = (
                        <>
                          <span className={styles.sideTaskListTitle}>
                            {sideTask.title}
                          </span>
                          {sideTask.updatedAt && (
                            <span className={styles.sideTaskListTime}>
                              {formatRelativeTime(sideTask.updatedAt, t)}
                            </span>
                          )}
                        </>
                      );
                      if (!onArchiveSideTasks) {
                        return (
                          <DropdownMenuItem
                            key={sideTask.sessionId}
                            onSelect={() => onOpenSideTask?.(sideTask)}
                          >
                            {content}
                          </DropdownMenuItem>
                        );
                      }
                      return (
                        <DropdownMenuSub key={sideTask.sessionId}>
                          <DropdownMenuSubTrigger>
                            {content}
                          </DropdownMenuSubTrigger>
                          <DropdownMenuSubContent
                            onMouseEnter={openSideTaskMenu}
                            onMouseLeave={scheduleSideTaskMenuClose}
                          >
                            <DropdownMenuItem
                              onSelect={() => onOpenSideTask?.(sideTask)}
                            >
                              <EyeIcon />
                              {t('common.open')}
                            </DropdownMenuItem>
                            <DropdownMenuItem
                              disabled={sideTask.archivable !== true}
                              title={
                                sideTask.archivable === true
                                  ? undefined
                                  : t('sideTask.archiveUnavailable')
                              }
                              onSelect={() => {
                                void onArchiveSideTasks([sideTask]);
                              }}
                            >
                              <ArchiveIcon />
                              {t('sidebar.archive')}
                            </DropdownMenuItem>
                          </DropdownMenuSubContent>
                        </DropdownMenuSub>
                      );
                    })}
                    {onArchiveSideTasks && sideTasks.length > 0 && (
                      <DropdownMenuSeparator />
                    )}
                    {onArchiveSideTasks && sideTasks.length > 0 && (
                      <DropdownMenuItem
                        disabled={!hasArchivableSideTasks}
                        onSelect={() => {
                          void onArchiveSideTasks(sideTasks);
                        }}
                      >
                        <ArchiveIcon />
                        <span className={styles.sideTaskListTitle}>
                          {t('sideTask.archiveCompleted')}
                        </span>
                      </DropdownMenuItem>
                    )}
                    {onUnarchiveSideTasks && archivedSideTasks.length > 0 && (
                      <>
                        {sideTasks.length > 0 && <DropdownMenuSeparator />}
                        <DropdownMenuSub>
                          <DropdownMenuSubTrigger>
                            <ArchiveRestoreIcon />
                            <span className={styles.sideTaskListTitle}>
                              {t('sidebar.archivedTitle')} (
                              {archivedSideTasks.length})
                            </span>
                          </DropdownMenuSubTrigger>
                          <DropdownMenuSubContent
                            className="max-h-(--radix-dropdown-menu-content-available-height) overflow-x-hidden overflow-y-auto"
                            onMouseEnter={openSideTaskMenu}
                            onMouseLeave={scheduleSideTaskMenuClose}
                          >
                            {archivedSideTasks.map((sideTask) => (
                              <DropdownMenuItem
                                key={sideTask.sessionId}
                                onSelect={() => {
                                  void onUnarchiveSideTasks([sideTask]);
                                }}
                              >
                                <ArchiveRestoreIcon />
                                <span className={styles.sideTaskListTitle}>
                                  {sideTask.title}
                                </span>
                                <span className={styles.sideTaskListTime}>
                                  {t('sidebar.unarchive')}
                                </span>
                              </DropdownMenuItem>
                            ))}
                          </DropdownMenuSubContent>
                        </DropdownMenuSub>
                      </>
                    )}
                    {sideTasks.length > 0 && <DropdownMenuSeparator />}
                    <DropdownMenuItem
                      disabled={sideTasksLoading || overloadPaused}
                      onSelect={onCreateSideTask}
                    >
                      <CirclePlusIcon
                        className={styles.sideTaskNewIcon}
                        strokeWidth={1.6}
                        aria-hidden="true"
                      />
                      <span className={styles.sideTaskListTitle}>
                        {t('sideTask.new')}
                      </span>
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              ))}
            {showWebPreviewMenuItem && (
              <button
                type="button"
                className={styles.emptyAction}
                data-testid="right-panel-open-web-preview"
                onClick={onOpenWebPreview}
              >
                <span className={styles.emptyActionIcon} aria-hidden="true">
                  <GlobeIcon strokeWidth={1.6} />
                </span>
                <span className={styles.emptyActionTitle}>
                  {t('webPreview.title')}
                </span>
                <span className={styles.emptyActionHint}>
                  {t('webPreview.openHint')}
                </span>
                <ChevronRightIcon
                  className={styles.emptyActionChevron}
                  aria-hidden="true"
                />
              </button>
            )}
            {showTrajectoryMenuItem && (
              <button
                type="button"
                className={styles.emptyAction}
                onClick={() => onOpenTrajectory?.()}
                data-testid="right-panel-open-trajectory"
              >
                <span className={styles.emptyActionIcon} aria-hidden="true">
                  <ListTreeIcon strokeWidth={1.6} />
                </span>
                <span className={styles.emptyActionTitle}>
                  {t('trajectory.title')}
                </span>
                <span className={styles.emptyActionHint}>
                  {t('trajectory.description')}
                </span>
                <ChevronRightIcon
                  className={styles.emptyActionChevron}
                  aria-hidden="true"
                />
              </button>
            )}
            {onOpenTerminal && (
              <button
                type="button"
                className={styles.emptyAction}
                onClick={() => onOpenTerminal()}
              >
                <span className={styles.emptyActionIcon} aria-hidden="true">
                  <SquareTerminalIcon strokeWidth={1.6} />
                </span>
                <span className={styles.emptyActionTitle}>
                  {t('terminal.title')}
                </span>
                <span className={styles.emptyActionHint}>
                  {t('terminal.open')}
                </span>
                <ChevronRightIcon
                  className={styles.emptyActionChevron}
                  strokeWidth={1.6}
                  aria-hidden="true"
                />
              </button>
            )}
          </div>
        ) : activeTab.kind === 'pending' ? (
          <div
            className={styles.empty}
            role={activeTab.loadError ? 'alert' : 'status'}
          >
            {activeTab.loadError ?? t('common.loading')}
          </div>
        ) : activeTab.kind === 'workflow' ? (
          activeTab.sessionId ? (
            <AgentWorkflow
              tasks={agentTasks}
              loading={agentTraceLoading}
              error={agentTraceError}
              onOpenAgent={onOpenWorkflowAgent}
            />
          ) : workflow ? (
            <SessionWorkflowInspector {...workflow} />
          ) : (
            <div className={styles.empty}>{t('workflow.empty.title')}</div>
          )
        ) : isWorkspaceScopedTab(activeTab) &&
          (activeTab.kind !== 'scheduled_task' || activeTab.task.durable) &&
          (activeTab.kind !== 'file' || !activeTab.previewOnly) &&
          (activeTab.kind !== 'review' ||
            !(activeTab.changes ?? reviewChanges).some(
              (change) => change.diffs.length > 0,
            )) &&
          (activeTab.kind !== 'artifact' ||
            activeTabArtifact?.metadata?.['artifactType'] !==
              'web_preview_snapshot') &&
          !activeWorkspaceActions ? (
          <div className={styles.empty} role="alert">
            {t('workspace.notFoundDescription')}
          </div>
        ) : activeTab.kind === 'review' ? (
          <ReviewChanges
            changes={activeTab.changes ?? reviewChanges}
            selectedPath={activeTab.selectedPath ?? selectedReviewPath}
            workspaceCwd={activeTab.workspaceCwd ?? workspaceCwd}
            onOpenFilePreview={
              activeWorkspaceActions
                ? (change) =>
                    onOpenFilePreview(
                      change,
                      activeTab.workspaceCwd ?? workspaceCwd,
                      activeTab.workspaceId,
                    )
                : undefined
            }
            onDownloadFile={
              activeWorkspaceActions
                ? (change, isCancelled) =>
                    downloadWorkspaceFile(
                      activeWorkspaceActions,
                      change.path,
                      getReviewDownloadMimeType(change.path),
                      isCancelled,
                    )
                : undefined
            }
            onDownloadError={(downloadError) => {
              const message = t('common.downloadFailed', {
                message: extractErrorDetail(downloadError),
              });
              if (onError) {
                onError(new Error(message, { cause: downloadError }), message);
              } else {
                console.error(message, downloadError);
              }
            }}
          />
        ) : activeTab.kind === 'file' ? (
          activeTab.attachmentId &&
          !activeTab.previewData &&
          activeTab.previewContent === undefined ? (
            <div
              className={styles.empty}
              role={activeTab.loadError ? 'alert' : 'status'}
            >
              {activeTab.loadError ?? t('common.loading')}
            </div>
          ) : activeTab.sourcePreview &&
            activeTab.previewData &&
            !isDocxFile(
              activeTab.workspacePath,
              activeTab.previewMimeType || activeTab.previewData.type,
            ) &&
            !isExcelFile(
              activeTab.workspacePath,
              activeTab.previewMimeType || activeTab.previewData.type,
            ) &&
            !isPdfArtifact({
              workspacePath: activeTab.workspacePath,
              mimeType: activeTab.previewMimeType || activeTab.previewData.type,
            }) &&
            !normalizeTextMediaType(
              activeTab.previewMimeType || activeTab.previewData.type,
              activeTab.workspacePath,
            ) ? (
            <SourceBlobPreview
              data={activeTab.previewData}
              title={activeTab.title}
              image={
                Boolean(getImageMimeTypeFromPath(activeTab.workspacePath)) &&
                activeTab.previewData.type.startsWith('image/')
              }
            />
          ) : (
            <WorkspaceFilePreview
              key={activeTab.id}
              workspacePath={activeTab.workspacePath}
              artifactVersion={String(activeTab.previewVersion ?? 0)}
              workspaceActions={activeWorkspaceActions!}
              previewContent={activeTab.previewContent}
              previewData={activeTab.previewData}
              previewMimeType={activeTab.previewMimeType}
              previewOnly={activeTab.previewOnly}
              previewKind={
                sourceHtmlPreview ||
                (activeTab.previewOnly && !attachmentPreview)
                  ? 'source'
                  : undefined
              }
            />
          )
        ) : activeTab.kind === 'source' ? (
          <SourceDetail key={activeTab.id} tab={activeTab} />
        ) : activeTab.kind === 'artifact' ? (
          <ArtifactDetailTab
            key={activeTab.id}
            artifacts={artifacts}
            artifactId={activeTab.artifactId}
            sourceSessionId={activeTab.sourceSessionId}
            workspaceActions={activeWorkspaceActions!}
            previewContent={activeTab.previewContent}
            loading={loading}
            error={error}
          />
        ) : activeTab.kind === 'subagent' ? (
          deferSubagentMount ? null : (
            <SubagentDetail
              sessionId={activeTab.sessionId}
              rootToolCallId={activeTab.rootToolCallId}
              initialRootTool={activeTab.rootTool}
              workspaceCwd={activeTab.workspaceCwd ?? workspaceCwd}
              onRightPanelOpen={onNestedRightPanelOpen}
              onArtifactsChange={onNestedArtifactsChange}
              onOpenSubagent={onOpenNestedSubagent}
              onError={onError}
            />
          )
        ) : activeTab.kind === 'monitor' ? (
          <MonitorTaskDetail
            key={activeTab.id}
            task={activeTab.task}
            actions={activeTab.sessionActions}
          />
        ) : activeTab.kind === 'shell' ? (
          <ShellTaskDetail
            key={activeTab.id}
            task={activeTab.task}
            actions={activeTab.sessionActions}
          />
        ) : activeTab.kind === 'session' ? (
          <SessionPanel
            key={activeTab.id}
            tabId={activeTab.id}
            sessionId={activeTab.sessionId}
            workspaceCwd={activeTab.workspaceCwd}
            title={activeTab.title}
            onRightPanelOpen={onNestedRightPanelOpen}
            onArtifactsChange={onNestedArtifactsChange}
            onError={onError}
            onImageIngestionNotice={onImageIngestionNotice}
          />
        ) : activeTab.kind === 'side_task' ? (
          <SideTaskPanel
            key={activeTab.id}
            tabId={activeTab.id}
            sessionId={activeTab.sessionId}
            parentSessionId={activeTab.parentSessionId}
            workspaceCwd={activeTab.workspaceCwd ?? workspaceCwd}
            title={activeTab.title}
            shouldNameFromFirstPrompt={activeTab.nameFromFirstPrompt}
            initialPrompt={activeTab.initialPrompt}
            createSession={
              onCreateSideTaskSession ?? rejectMissingSideTaskCreate
            }
            onCreated={onSideTaskCreated ?? ignoreSideTaskCreated}
            onTitleChange={onSideTaskTitleChange ?? ignoreSideTaskTitleChange}
            onInitialPromptRefused={onSideTaskInitialPromptRefused}
            onRightPanelOpen={onNestedRightPanelOpen}
            onArtifactsChange={onNestedArtifactsChange}
            onError={onError}
            sessionWorkflowEnabled={sessionWorkflowEnabled}
            modelManagement={modelManagement}
            unavailableModels={unavailableModels}
            mountUnavailableModelTooltip={mountUnavailableModelTooltip}
            onImageIngestionNotice={onImageIngestionNotice}
          />
        ) : activeTab.kind === 'image' ? (
          activeTab.src ? (
            <div className={styles.imagePreviewWrap}>
              <img
                src={activeTab.src}
                alt={activeTab.alt ?? activeTab.title}
                className={styles.imagePreview}
              />
              <a
                className={styles.imageDownloadButton}
                href={activeTab.src}
                download={imageDownloadName(activeTab.src)}
                aria-label={t('common.download')}
                title={t('common.download')}
              >
                <DownloadIcon size={16} strokeWidth={1.8} />
              </a>
            </div>
          ) : (
            <div
              className={styles.empty}
              role={activeTab.loadError ? 'alert' : 'status'}
            >
              {activeTab.loadError ?? t('common.loading')}
            </div>
          )
        ) : activeTab.kind === 'context_usage' ? (
          <ContextUsagePanel
            key={activeTab.id}
            controls={contextUsageControls?.[activeTab.sessionId]}
            sessionActions={activeTab.sessionActions}
            sessionId={activeTab.sessionId}
            onOpenMemoryFile={onOpenMemoryFile}
          />
        ) : activeTab.kind === 'trajectory' ? (
          <TrajectoryPanel
            key={activeTab.id}
            loadPage={activeTab.loadPage}
            historyGapRevision={activeTab.historyGapRevision}
          />
        ) : activeTab.kind === 'token_usage' ? (
          <TokenUsagePanel
            key={activeTab.id}
            sessionActions={activeTab.sessionActions}
            sessionId={activeTab.sessionId}
          />
        ) : activeTab.kind === 'artifacts' ? (
          <ArtifactsListPanel
            key={activeTab.id}
            artifacts={sessionArtifacts ?? artifacts}
            loading={loading}
            onOpenArtifact={onOpenArtifact}
          />
        ) : activeTab.kind === 'change_overview' ? (
          <ChangeOverviewPanel
            key={activeTab.id}
            workspaceCwd={activeTab.workspaceCwd}
            sessionId={activeTab.sessionId}
          />
        ) : activeTab.kind === 'turn_calls' ? (
          <TurnCallsPanel
            key={`${activeTab.sessionId}:${workspaceCwd}`}
            turnId={activeTab.turnId}
            ownerSessionId={activeTab.sessionId}
            recordId={activeTab.recordId}
            promptId={activeTab.promptId}
            promptLabel={activeTab.promptLabel}
            onSelectPrompt={onSelectTurnCallsPrompt}
            workspaceCwd={workspaceCwd}
            onOpenFile={onNestedRightPanelOpen}
            onOpenAgent={onOpenNestedSubagent}
          />
        ) : (
          <ScheduledTaskDetail
            key={activeTab.id}
            task={activeTab.task}
            actions={activeWorkspaceActions}
            liveSessionTask={
              liveSnapshotBelongsToActiveTask
                ? liveSessionScheduledTasks?.get(
                    scheduledTaskRuntimeKey({
                      scope: 'session',
                      source:
                        activeTab.task.cron === '@wakeup' ? 'wakeup' : 'cron',
                      id: activeTab.task.id,
                    }),
                  )
                : undefined
            }
            hasLiveSessionSnapshot={
              hasLiveSessionScheduledSnapshot && liveSnapshotBelongsToActiveTask
            }
            hasLiveDurableScheduledSnapshot={
              hasLiveDurableScheduledSnapshot &&
              liveSnapshotBelongsToActiveTask &&
              (liveDurableScheduledTasksWorkspaceId === undefined ||
                (activeTab.task.workspaceId ?? null) ===
                  liveDurableScheduledTasksWorkspaceId)
            }
            liveDurableTask={
              activeTab.task.durable && liveSnapshotBelongsToActiveTask
                ? liveDurableScheduledTasks?.find(
                    (entry) =>
                      entry.id === activeTab.task.id &&
                      entry.workspaceId === activeTab.task.workspaceId &&
                      entry.task.sessionId === activeTab.sourceSessionId,
                  )?.task
                : undefined
            }
            confirmedDurableDeletion={
              activeTab.task.durable &&
              liveSnapshotBelongsToActiveTask &&
              confirmedDeletedDurableTaskKeys?.has(
                JSON.stringify([
                  activeTab.task.workspaceId ?? null,
                  activeTab.task.id,
                ]),
              )
            }
            confirmedSessionCancellation={
              !activeTab.task.durable &&
              liveSnapshotBelongsToActiveTask &&
              Boolean(
                confirmedCancelledSessionTaskIds?.has(
                  scheduledTaskRuntimeKey({
                    scope: 'session',
                    source:
                      activeTab.task.cron === '@wakeup' ? 'wakeup' : 'cron',
                    id: activeTab.task.id,
                  }),
                ),
              )
            }
            sourceSessionId={activeTab.sourceSessionId}
            onCancelSessionTask={onCancelSessionScheduledTask}
            onSessionTaskStopped={onSessionScheduledTaskStopped}
            onDurableTaskDeleted={onDurableScheduledTaskDeleted}
            onMutated={onScheduledTasksMutated}
          />
        )}
      </div>
    </aside>
  );
}

// 【補足】以下はタブ/ボタン用のインライン SVG アイコン（lucide-react に無い独自形状のもの）。
function TabSubagentIcon() {
  return (
    <svg
      className={styles.tabIconSvg}
      viewBox="0 0 24 24"
      fill="none"
      focusable="false"
      aria-hidden="true"
    >
      <circle cx="12" cy="8" r="3" stroke="currentColor" strokeWidth="1.6" />
      <path
        d="M6.5 19c.7-3.1 2.5-4.7 5.5-4.7s4.8 1.6 5.5 4.7"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
      />
    </svg>
  );
}

function CloseIcon() {
  return (
    <svg
      className={styles.tabCloseIcon}
      viewBox="0 0 16 16"
      fill="none"
      focusable="false"
      aria-hidden="true"
    >
      <path
        d="m4.5 4.5 7 7M11.5 4.5l-7 7"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
      />
    </svg>
  );
}

function TabReviewIcon() {
  return (
    <svg
      className={styles.tabIconSvg}
      viewBox="0 0 24 24"
      fill="none"
      focusable="false"
    >
      <rect
        x="3"
        y="3"
        width="18"
        height="18"
        rx="2"
        stroke="currentColor"
        strokeWidth="1.6"
      />
      <path
        d="M9 9.5h6M12 6.5v6"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
      />
      <path
        d="M9 16h6"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
      />
    </svg>
  );
}

function TabScheduledTaskIcon() {
  return (
    <svg
      className={styles.tabIconSvg}
      viewBox="0 0 24 24"
      fill="none"
      focusable="false"
    >
      <rect
        x="4"
        y="4"
        width="16"
        height="16"
        rx="3"
        stroke="currentColor"
        strokeWidth="1.8"
      />
      <path
        d="M12 8v4l3 2"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

// 【補足】'artifact' タブの中身。成果物 ID で一覧から実体を探し、見つかれば ArtifactDetail に委譲する。
// 見つからない場合は、一覧の読み込み中 → エラー → 「見つからない」の順に表示を切り替える。
function ArtifactDetailTab({
  artifacts,
  artifactId,
  sourceSessionId,
  workspaceActions,
  previewContent,
  loading,
  error,
}: {
  artifacts: readonly DaemonSessionArtifact[];
  artifactId: string;
  sourceSessionId?: string;
  workspaceActions: ArtifactWorkspaceActions;
  previewContent?: string;
  loading?: boolean;
  error?: string | null;
}) {
  const artifact = artifacts.find((item) => item.id === artifactId);
  if (artifact) {
    return (
      <ArtifactDetail
        artifact={artifact}
        sourceSessionId={sourceSessionId}
        workspaceActions={workspaceActions}
        previewContent={previewContent}
      />
    );
  }
  if (loading) {
    return <div className={styles.empty}>Loading artifact...</div>;
  }
  if (error) {
    return <div className={styles.empty}>{error}</div>;
  }
  return <div className={styles.empty}>Artifact not found.</div>;
}

// 【補足】デーモンから取得した永続（durable）定期実行タスク candidate が、このタブが指すタスクと
// 同一スコープかを判定する。
// - ID が一致し、candidate にワークスペース ID があるならそれも一致すること。
// - unboundCreation（セッションに紐づけずに作成されたタスク）は、所有セッションが後から
//   変わり得るため、セッションは問わない。
// - それ以外は「所有セッションなし（null/undefined）」か「元セッションと一致」のときのみ一致。
// `== null` は null と undefined の両方に一致する（Java には無い緩い比較の慣用句）。
function matchesScheduledTaskScope(
  candidate: DaemonScheduledTask,
  id: string,
  workspaceId: string | undefined,
  sourceSessionId: string | undefined,
  unboundCreation = false,
): boolean {
  if (
    candidate.id !== id ||
    (candidate.workspaceId !== undefined &&
      candidate.workspaceId !== workspaceId)
  ) {
    return false;
  }
  if (unboundCreation) return true;
  return candidate.sessionId == null || candidate.sessionId === sourceSessionId;
}

// 【補足】タスク一覧から、このタブに対応する永続タスクを 1 件選ぶ。
// - unboundCreation の場合: 一致が 1 件ならそれを、複数なら所有セッション無しのものを優先。
// - 通常: まず「元セッションが所有するもの」を探し、無ければスコープ一致の最初のものを返す。
function findScopedDurableTask(
  tasks: readonly DaemonScheduledTask[],
  id: string,
  workspaceId: string | undefined,
  sourceSessionId: string | undefined,
  unboundCreation: boolean,
): DaemonScheduledTask | null {
  if (unboundCreation) {
    const matches = tasks.filter((item) =>
      matchesScheduledTaskScope(item, id, workspaceId, sourceSessionId, true),
    );
    if (matches.length === 1) return matches[0]!;
    return matches.find((item) => item.sessionId == null) ?? null;
  }
  return (
    tasks.find(
      (item) =>
        item.id === id &&
        item.sessionId === sourceSessionId &&
        (item.workspaceId === undefined || item.workspaceId === workspaceId),
    ) ??
    tasks.find((item) =>
      matchesScheduledTaskScope(item, id, workspaceId, sourceSessionId, false),
    ) ??
    null
  );
}

// 【補足】デーモン API のエラーが「タスクが見つからない」かを判定する。HTTP 404 / エラーコード
// task_not_found のほか、構造化されていない Error のメッセージ文字列でも判定する。
// runWithCurrentTaskOwner() で「所有者が変わった可能性があるので再試行する」判断に使う。
function isTaskNotFoundError(err: unknown): boolean {
  if (err && typeof err === 'object') {
    const candidate = err as { status?: unknown; code?: unknown };
    if (candidate.status === 404 || candidate.code === 'task_not_found') {
      return true;
    }
  }
  return (
    err instanceof Error &&
    (err.message.includes('task_not_found') ||
      err.message.includes('Task not found'))
  );
}

// 【補足】'scheduled_task' タブの中身。定期実行タスクには 2 種類ある:
// - 永続（durable）タスク: デーモンのワークスペースに保存され、一覧取得・編集・有効/無効・削除ができる。
// - セッションスコープ（!durable）タスク: そのセッション実行中だけ存在し、ここでは「停止」のみ可能。
// タブ自体は作成時点のスナップショット（task）を持ち、それをライブ状態
// （liveSessionTask / liveDurableTask）やデーモンから読み直した loadedTask で上書きして表示する。
// 非同期処理の競合対策として「リクエスト番号（requestRef / loadRequestRef）」パターンを使う:
// 要求ごとに番号を増やし、応答到着時に「番号とスコープ（actions・taskId 等）が最新のままか」を
// isCurrentRequest / isCurrentLoad で確認し、古い応答による状態上書きを防ぐ。
function ScheduledTaskDetail({
  task,
  sourceSessionId,
  actions,
  liveSessionTask,
  hasLiveSessionSnapshot = false,
  hasLiveDurableScheduledSnapshot = false,
  liveDurableTask,
  confirmedDurableDeletion = false,
  confirmedSessionCancellation = false,
  onCancelSessionTask,
  onSessionTaskStopped,
  onDurableTaskDeleted,
  onMutated,
}: {
  task: TurnOutputScheduledTask;
  sourceSessionId?: string;
  actions: ArtifactWorkspaceActions | undefined;
  liveSessionTask?: DaemonSessionScheduledTaskStatus;
  hasLiveSessionSnapshot?: boolean;
  hasLiveDurableScheduledSnapshot?: boolean;
  liveDurableTask?: DaemonScheduledTask;
  confirmedDurableDeletion?: boolean;
  confirmedSessionCancellation?: boolean;
  onCancelSessionTask?: (
    taskId: string,
    source?: 'cron' | 'wakeup',
  ) => Promise<boolean>;
  onSessionTaskStopped?: (
    taskId: string,
    sourceSessionId?: string,
    source?: 'cron' | 'wakeup',
  ) => void;
  onDurableTaskDeleted?: (
    id: string,
    workspaceId: string | undefined,
    sourceSessionId: string | undefined,
  ) => void;
  onMutated?: () => void;
}) {
  const { t } = useI18n();
  // 【補足】主な state:
  // - loadedTask: デーモンから読み直した最新の永続タスク（null なら未取得または現存しない）。
  // - name / prompt / builder: 編集フォームの入力値（builder は cron 式を頻度・時刻などに分解したもの）。
  // - busy: 有効切替・削除・停止の実行中、submitting: 編集保存の実行中（二重送信防止）。
  // - stopConfirmed / durableDeletionConfirmed: このパネル内で停止・削除が成功したことを示し、
  //   親のライブ状態が追いつく前でも「停止済み/削除済み」表示にするために使う。
  const [loadedTask, setLoadedTask] = useState<DaemonScheduledTask | null>(
    null,
  );
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [prompt, setPrompt] = useState(task.prompt);
  const [builder, setBuilder] = useState<BuilderState>(() =>
    parseCronToBuilder(task.cron),
  );
  const [showForm, setShowForm] = useState(false);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [stopConfirmed, setStopConfirmed] = useState(false);
  const [durableDeletionConfirmed, setDurableDeletionConfirmed] =
    useState(false);
  const detailRef = useRef<HTMLDivElement>(null);
  // 【補足】*Ref.current = 最新値 の形は「非同期コールバック内から最新の props/state を読む」ための定石。
  // useCallback の依存配列に入れずに済むので、関数の再生成や effect の再実行を避けられる。
  const showFormRef = useRef(showForm);
  showFormRef.current = showForm;
  const liveDurableSnapshotRef = useRef({
    hasLiveDurableScheduledSnapshot,
    liveDurableTask,
  });
  liveDurableSnapshotRef.current = {
    hasLiveDurableScheduledSnapshot,
    liveDurableTask,
  };
  // 【補足】requestRef: 編集・有効切替・削除など変更系リクエストの通し番号。
  // loadRequestRef: 一覧読み込みの通し番号（変更系の開始時にも加算し、古い読み込み結果を無効化する）。
  // pendingLoadRequestsRef: 実行中の読み込み番号の集合。空になったときだけ loading を false にする。
  const requestRef = useRef(0);
  const loadRequestRef = useRef(0);
  const pendingLoadRequestsRef = useRef(new Set<number>());
  const requestScopeRef = useRef({
    actions,
    taskId: task.id,
    workspaceId: task.workspaceId,
    sourceSessionId,
  });
  requestScopeRef.current = {
    actions,
    taskId: task.id,
    workspaceId: task.workspaceId,
    sourceSessionId,
  };
  const isCurrentRequest = useCallback(
    (
      request: number,
      requestActions: ArtifactWorkspaceActions,
      taskId: string,
      workspaceId: string | undefined,
      sourceSessionId: string | undefined,
    ) => {
      const scope = requestScopeRef.current;
      return (
        request === requestRef.current &&
        scope.actions === requestActions &&
        scope.taskId === taskId &&
        scope.workspaceId === workspaceId &&
        scope.sourceSessionId === sourceSessionId
      );
    },
    [],
  );
  const isCurrentLoad = useCallback(
    (
      request: number,
      requestActions: ArtifactWorkspaceActions,
      taskId: string,
      workspaceId: string | undefined,
      sourceSessionId: string | undefined,
    ) => {
      const scope = requestScopeRef.current;
      return (
        request === loadRequestRef.current &&
        scope.actions === requestActions &&
        scope.taskId === taskId &&
        scope.workspaceId === workspaceId &&
        scope.sourceSessionId === sourceSessionId
      );
    },
    [],
  );
  // 【補足】アンマウント時に番号を進め、実行中の要求の応答をすべて「古い」扱いにする。
  useEffect(
    () => () => {
      requestRef.current += 1;
      loadRequestRef.current += 1;
    },
    [],
  );
  // 【補足】対象タスク（スコープ）が切り替わったら、実行中表示やエラーをリセットする。
  useEffect(() => {
    pendingLoadRequestsRef.current.clear();
    setLoading(false);
    setBusy(false);
    setSubmitting(false);
    setFormError(null);
  }, [actions, task.id, task.workspaceId, sourceSessionId]);
  useEffect(() => {
    setStopConfirmed(false);
    setDurableDeletionConfirmed(false);
  }, [task.id, task.workspaceId, sourceSessionId]);

  // 【補足】タスク ID がまだ確定しておらずツール呼び出し ID で代用されている場合は false。
  // その場合はデーモン上のタスクを特定できないので読み込み・編集を行わない。
  const hasKnownTaskId = task.id !== task.toolCallId;
  const isUnboundCreation = task.durable && task.unboundCreation === true;
  // 【補足】永続タスクをデーモンから読み直して loadedTask とフォーム初期値を更新する。
  // 永続でない・actions が無い・ID 未確定・元セッション不明のときはスナップショット値に戻すだけ。
  // ライブスナップショットがあり、その中に該当タスクが無い（＝削除済み等）場合は match を null にする。
  // 編集フォーム表示中（showFormRef）はユーザーの下書きを上書きしない。
  const loadTask = useCallback(async () => {
    const loadRequest = ++loadRequestRef.current;
    const taskId = task.id;
    const workspaceId = task.workspaceId;
    if (!task.durable || !actions || !hasKnownTaskId || !sourceSessionId) {
      setLoadedTask(null);
      setName('');
      setPrompt(task.prompt);
      setBuilder(parseCronToBuilder(task.cron));
      setLoadError(null);
      setLoading(false);
      return;
    }
    pendingLoadRequestsRef.current.add(loadRequest);
    setLoading(true);
    setLoadError(null);
    try {
      const tasks = await actions.listScheduledTasks(workspaceId);
      if (
        !isCurrentLoad(
          loadRequest,
          actions,
          taskId,
          workspaceId,
          sourceSessionId,
        )
      )
        return;
      const candidate = findScopedDurableTask(
        tasks,
        task.id,
        workspaceId,
        sourceSessionId,
        isUnboundCreation,
      );
      const snapshot = liveDurableSnapshotRef.current;
      const match =
        !isUnboundCreation &&
        candidate &&
        candidate.sessionId === sourceSessionId &&
        sourceSessionId !== undefined &&
        snapshot.hasLiveDurableScheduledSnapshot &&
        !snapshot.liveDurableTask
          ? null
          : candidate;
      setLoadedTask(match);
      if (showFormRef.current) return;
      if (match) {
        setName(match.name ?? '');
        setPrompt(match.prompt);
        setBuilder(parseCronToBuilder(match.cron));
      } else {
        setName('');
        setPrompt(task.prompt);
        setBuilder(parseCronToBuilder(task.cron));
      }
    } catch (err) {
      if (
        isCurrentLoad(
          loadRequest,
          actions,
          taskId,
          workspaceId,
          sourceSessionId,
        )
      ) {
        setLoadError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      pendingLoadRequestsRef.current.delete(loadRequest);
      setLoading(pendingLoadRequestsRef.current.size > 0);
    }
  }, [
    actions,
    hasKnownTaskId,
    isCurrentLoad,
    isUnboundCreation,
    task.cron,
    task.durable,
    task.id,
    task.prompt,
    task.workspaceId,
    sourceSessionId,
  ]);

  useEffect(() => {
    void loadTask();
  }, [loadTask]);

  // 【補足】親から届くライブ状態を反映する effect。優先順位:
  // 1. 削除確定（confirmedDurableDeletion）→ 表示をクリアし、実行中の読み込みを無効化。
  // 2. ライブの永続タスク（liveDurableTask）がある → それを loadedTask として採用。
  // 3. ライブスナップショットはあるが該当なし → unbound 作成タスク、または所有セッションが
  //    null のタスクなら直前の値を保持し、それ以外は null（現存しない）にする。
  useEffect(() => {
    if (confirmedDurableDeletion) {
      loadRequestRef.current += 1;
      setLoadedTask(null);
      setLoading(false);
      setLoadError(null);
      setShowForm(false);
      setShowDeleteConfirm(false);
      return;
    }
    if (liveDurableTask) {
      loadRequestRef.current += 1;
      setLoadedTask(liveDurableTask);
      setLoading(false);
      setLoadError(null);
      // External updates must not replace a draft the user is still editing.
      // 外部からの更新で、ユーザーが編集中の下書きを置き換えてはならない。
      if (showFormRef.current) return;
      setName(liveDurableTask.name ?? '');
      setPrompt(liveDurableTask.prompt);
      setBuilder(parseCronToBuilder(liveDurableTask.cron));
      return;
    }
    if (hasLiveDurableScheduledSnapshot && sourceSessionId) {
      // The session-filtered snapshot only lists tasks bound to
      // sourceSessionId; an unbound-created task (whether still null or adopted
      // into its own dedicated task session by keepalive) is legitimately
      // absent from it and keeps its workspace-list hydration.
      //
      // 日本語
      // セッションで絞り込まれたスナップショットには sourceSessionId に紐づくタスクしか載らない。
      // セッションに紐づけずに作成されたタスク（所有者が null のままのもの、または keepalive により
      // 専用のタスクセッションへ引き取られたもの）がそこに無いのは正当であり、
      // ワークスペース一覧から読み込んだ値（hydration）をそのまま保持する。
      setLoadedTask((previous) =>
        previous && (isUnboundCreation || previous.sessionId == null)
          ? previous
          : null,
      );
    }
  }, [
    confirmedDurableDeletion,
    hasLiveDurableScheduledSnapshot,
    isUnboundCreation,
    liveDurableTask,
    sourceSessionId,
  ]);

  useEffect(() => {
    if (stopConfirmed) detailRef.current?.focus();
  }, [stopConfirmed]);

  // 【補足】以下は表示状態を決める派生値。セッションスコープのタスクは「実行中/一時停止/停止済み/
  // スナップショットのみ」、永続タスクは「削除済み/履歴スナップショット（現存不明）/編集可能」を判定する。
  // 表示値（detailTitle など）は loadedTask → liveSessionTask → タブのスナップショットの順で採用する。
  const isSessionScoped = !task.durable;
  const sessionCancellationConfirmed =
    isSessionScoped && (stopConfirmed || confirmedSessionCancellation);
  const hasSessionScopedLiveTask = isSessionScoped && Boolean(liveSessionTask);
  const isSessionScopedPaused =
    hasSessionScopedLiveTask &&
    !sessionCancellationConfirmed &&
    liveSessionTask?.enabled === false;
  const isSessionScopedCancelled =
    isSessionScoped && hasLiveSessionSnapshot && sessionCancellationConfirmed;
  const isDeleted =
    task.durable &&
    hasKnownTaskId &&
    (confirmedDurableDeletion || durableDeletionConfirmed);
  const hasUnavailableDurableLiveState =
    task.durable && !isDeleted && !loading && !loadError && !loadedTask;
  const canEdit =
    Boolean(loadedTask && actions && sourceSessionId) && !isDeleted;
  const canCancelSession =
    hasSessionScopedLiveTask &&
    !sessionCancellationConfirmed &&
    Boolean(onCancelSessionTask);
  const detailTitle = loadedTask?.name || loadedTask?.prompt || task.title;
  const detailPrompt =
    loadedTask?.prompt ?? liveSessionTask?.prompt ?? task.prompt;
  const detailCron = loadedTask?.cron ?? liveSessionTask?.cronExpr ?? task.cron;
  const detailRecurring =
    loadedTask?.recurring ?? liveSessionTask?.recurring ?? task.recurring;
  const detailEnabled = loadedTask?.enabled;

  const openEdit = useCallback(() => {
    if (!loadedTask) return;
    setName(loadedTask.name ?? '');
    setPrompt(loadedTask.prompt);
    setBuilder(parseCronToBuilder(loadedTask.cron));
    setFormError(null);
    setShowForm(true);
  }, [loadedTask]);

  const closeEdit = useCallback(() => {
    setShowForm(false);
    setFormError(null);
    if (!loadedTask) return;
    setName(loadedTask.name ?? '');
    setPrompt(loadedTask.prompt);
    setBuilder(parseCronToBuilder(loadedTask.cron));
  }, [loadedTask]);

  // 【補足】変更系 API（update/delete）を「現在の所有セッション（expectedOwner）」付きで実行する共通処理。
  // デーモン側（packages/cli/src/serve/routes/scheduled-tasks.ts の findScheduledTaskIndex）は
  // ID と期待所有者の両方で照合するため、所有者が古いと task_not_found で失敗する。
  // unbound 作成タスクは作成後に keepalive で専用セッションへ引き取られ所有者が変わり得るので:
  // 1. 所有者が null なら事前に一覧を取り直し、所有者が判明していればそれを使う。
  // 2. それでも「見つからない」で失敗したら、もう一度一覧を取り直して新しい所有者で 1 回だけ再試行する。
  // 途中でリクエストが古くなったら AbortError を投げて処理を打ち切る。
  // `<T,>` は .tsx ファイルでジェネリクスを JSX タグと誤認させないための書き方。
  const runWithCurrentTaskOwner = useCallback(
    async <T,>(
      request: number,
      currentTask: DaemonScheduledTask,
      mutate: (expectedOwner: string | null) => Promise<T>,
    ): Promise<T> => {
      const workspaceId = task.workspaceId;
      let expectedOwner: string | null = currentTask.sessionId ?? null;
      if (isUnboundCreation && expectedOwner === null) {
        const refreshed = findScopedDurableTask(
          await actions!.listScheduledTasks(workspaceId),
          task.id,
          workspaceId,
          sourceSessionId,
          true,
        );
        if (
          !isCurrentRequest(
            request,
            actions!,
            task.id,
            workspaceId,
            sourceSessionId,
          )
        ) {
          throw new DOMException('Request superseded', 'AbortError');
        }
        if (refreshed?.sessionId) {
          expectedOwner = refreshed.sessionId;
        }
      }
      try {
        return await mutate(expectedOwner);
      } catch (err) {
        if (
          !isUnboundCreation ||
          expectedOwner !== null ||
          !isTaskNotFoundError(err) ||
          !isCurrentRequest(
            request,
            actions!,
            task.id,
            workspaceId,
            sourceSessionId,
          )
        ) {
          throw err;
        }
        const refreshed = findScopedDurableTask(
          await actions!.listScheduledTasks(workspaceId),
          task.id,
          workspaceId,
          sourceSessionId,
          true,
        );
        if (
          !isCurrentRequest(
            request,
            actions!,
            task.id,
            workspaceId,
            sourceSessionId,
          ) ||
          !refreshed?.sessionId
        ) {
          throw err;
        }
        return mutate(refreshed.sessionId);
      }
    },
    [
      actions,
      isCurrentRequest,
      isUnboundCreation,
      sourceSessionId,
      task.id,
      task.workspaceId,
    ],
  );

  // 【補足】編集フォームの保存。cron 式とプロンプトを検証し、updateScheduledTask で更新する。
  // 応答が最新リクエストのものであり、かつ同じスコープのタスクであることを確認してから状態に反映する
  // （別ワークスペース/別所有者のタスクが返ってきた場合はエラー扱い）。
  const handleSave = useCallback(async () => {
    if (!loadedTask || !actions || !sourceSessionId) return;
    const cron = buildCron(builder);
    if (!cron) {
      setFormError(t('scheduledTasks.error.invalidSchedule'));
      return;
    }
    if (prompt.trim().length === 0) {
      setFormError(t('scheduledTasks.error.emptyPrompt'));
      return;
    }
    const request = ++requestRef.current;
    loadRequestRef.current += 1;
    const taskId = task.id;
    const workspaceId = task.workspaceId;
    setSubmitting(true);
    setFormError(null);
    try {
      const updated = await runWithCurrentTaskOwner(
        request,
        loadedTask,
        (expectedOwner) =>
          actions.updateScheduledTask(
            loadedTask.id,
            {
              cron,
              prompt: prompt.trim(),
              name: name.trim() || null,
            },
            workspaceId,
            expectedOwner,
          ),
      );
      if (
        !isCurrentRequest(
          request,
          actions,
          taskId,
          workspaceId,
          sourceSessionId,
        )
      )
        return;
      if (
        !matchesScheduledTaskScope(
          updated,
          taskId,
          workspaceId,
          sourceSessionId,
          isUnboundCreation,
        )
      ) {
        throw new Error(t('scheduledTasks.error.workspaceUnavailable'));
      }
      setLoadedTask(updated);
      setName(updated.name ?? '');
      setPrompt(updated.prompt);
      setBuilder(parseCronToBuilder(updated.cron));
      setShowForm(false);
      onMutated?.();
    } catch (err) {
      if (
        isCurrentRequest(request, actions, taskId, workspaceId, sourceSessionId)
      ) {
        setFormError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (
        isCurrentRequest(request, actions, taskId, workspaceId, sourceSessionId)
      ) {
        setSubmitting(false);
      }
    }
  }, [
    actions,
    builder,
    isCurrentRequest,
    isUnboundCreation,
    loadedTask,
    name,
    onMutated,
    prompt,
    runWithCurrentTaskOwner,
    sourceSessionId,
    t,
    task.id,
    task.workspaceId,
  ]);

  // 【補足】永続タスクの有効/無効を反転する。流れは handleSave と同じ。
  const handleToggle = useCallback(async () => {
    if (!loadedTask || !actions || !sourceSessionId) return;
    const request = ++requestRef.current;
    loadRequestRef.current += 1;
    const taskId = task.id;
    const workspaceId = task.workspaceId;
    setBusy(true);
    setFormError(null);
    try {
      const updated = await runWithCurrentTaskOwner(
        request,
        loadedTask,
        (expectedOwner) =>
          actions.updateScheduledTask(
            loadedTask.id,
            {
              enabled: !loadedTask.enabled,
            },
            workspaceId,
            expectedOwner,
          ),
      );
      if (
        !isCurrentRequest(
          request,
          actions,
          taskId,
          workspaceId,
          sourceSessionId,
        )
      )
        return;
      if (
        !matchesScheduledTaskScope(
          updated,
          taskId,
          workspaceId,
          sourceSessionId,
          isUnboundCreation,
        )
      ) {
        throw new Error(t('scheduledTasks.error.workspaceUnavailable'));
      }
      setLoadedTask(updated);
      onMutated?.();
    } catch (err) {
      if (
        isCurrentRequest(request, actions, taskId, workspaceId, sourceSessionId)
      ) {
        setFormError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (
        isCurrentRequest(request, actions, taskId, workspaceId, sourceSessionId)
      ) {
        setBusy(false);
      }
    }
  }, [
    actions,
    isCurrentRequest,
    isUnboundCreation,
    loadedTask,
    onMutated,
    runWithCurrentTaskOwner,
    sourceSessionId,
    t,
    task.id,
    task.workspaceId,
  ]);

  // 【補足】永続タスクを削除する。実際に使った所有者（deletedOwner）を親へ通知し、
  // 親側のライブ一覧から同じタスクを除去できるようにする。
  const handleDelete = useCallback(async () => {
    if (!loadedTask || !actions || !sourceSessionId) return;
    const request = ++requestRef.current;
    loadRequestRef.current += 1;
    const taskId = task.id;
    const workspaceId = task.workspaceId;
    setBusy(true);
    setFormError(null);
    try {
      let deletedOwner: string | null = loadedTask.sessionId ?? null;
      await runWithCurrentTaskOwner(request, loadedTask, (expectedOwner) => {
        deletedOwner = expectedOwner;
        return actions.deleteScheduledTask(
          loadedTask.id,
          workspaceId,
          expectedOwner,
        );
      });
      if (
        !isCurrentRequest(
          request,
          actions,
          taskId,
          workspaceId,
          sourceSessionId,
        )
      )
        return;
      setLoadedTask(null);
      setDurableDeletionConfirmed(true);
      setShowDeleteConfirm(false);
      onDurableTaskDeleted?.(
        loadedTask.id,
        task.workspaceId,
        deletedOwner ?? undefined,
      );
      onMutated?.();
    } catch (err) {
      if (
        isCurrentRequest(request, actions, taskId, workspaceId, sourceSessionId)
      ) {
        setFormError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (
        isCurrentRequest(request, actions, taskId, workspaceId, sourceSessionId)
      ) {
        setBusy(false);
      }
    }
  }, [
    actions,
    isCurrentRequest,
    loadedTask,
    onDurableTaskDeleted,
    onMutated,
    runWithCurrentTaskOwner,
    sourceSessionId,
    task.id,
    task.workspaceId,
  ]);

  // 【補足】セッションスコープのタスク（cron / wakeup）を停止する。実際の停止は親コールバック
  // （onCancelSessionTask）が行い、false が返れば失敗メッセージを表示する。
  const handleCancelSessionTask = useCallback(async () => {
    if (!onCancelSessionTask || !liveSessionTask) return;
    setBusy(true);
    setFormError(null);
    try {
      const cancelled = await onCancelSessionTask(
        liveSessionTask.id,
        liveSessionTask.source,
      );
      if (!cancelled) {
        setFormError(t('scheduledTasks.error.cancelFailed'));
        return;
      }
      onSessionTaskStopped?.(
        liveSessionTask.id,
        sourceSessionId,
        liveSessionTask.source,
      );
      setStopConfirmed(true);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }, [
    liveSessionTask,
    onCancelSessionTask,
    onSessionTaskStopped,
    sourceSessionId,
    t,
  ]);

  // 【補足】フォームのビルダー状態から cron 式を組み立て、人が読める説明文（例: 毎日 9:00）を作る。
  const previewCron = buildCron(builder);
  const previewLabel = previewCron ? describeCron(previewCron, t) : null;

  // 【補足】描画構成（JSX 内にはコメントを置けないためここに記す）:
  // 1. 状態メッセージ: 読み込み中 / 読み込みエラー / 削除済み / 履歴スナップショット /
  //    セッションスコープ時の状態（停止済み・一時停止中・実行中・スナップショット）。
  // 2. 詳細フィールド: 名前・タスク ID・スケジュール（cron の説明文）・cron 式・単発/繰り返し・有効状態、
  //    続いてプロンプト本文。
  // 3. 操作ボタン: セッションスコープで停止可能なら「停止」のみ。それ以外は「編集」「有効/無効」「削除」
  //    （canEdit が false、または busy 中は無効化）。
  // 4. 削除確認ダイアログと編集ダイアログ（DialogShell）。編集フォームでは頻度（frequency）に応じて
  //    時刻・曜日・分間隔・任意 cron 式の入力欄を切り替え、previewCron/previewLabel で結果を即時表示する。
  //    頻度を hourly に変えたときは time を '00:00' にリセットしている（毎時は「分」だけが意味を持つため）。
  return (
    <div
      ref={detailRef}
      className={styles.detail}
      role="group"
      aria-label={t('environment.scheduledTasks')}
      tabIndex={-1}
    >
      {loading && (
        <div className={styles.empty}>{t('scheduledTasks.loading')}</div>
      )}
      {loadError && <div className={taskStyles.loadError}>{loadError}</div>}
      {isDeleted && (
        <div className={styles.empty}>
          {t('scheduledTasks.deletedSnapshot')}
        </div>
      )}
      {hasUnavailableDurableLiveState && (
        <div className={styles.empty}>
          {t('scheduledTasks.durableHistoricalSnapshot')}
        </div>
      )}
      {isSessionScoped && (
        <div className={styles.empty}>
          {isSessionScopedCancelled
            ? t('scheduledTasks.sessionScopedCancelled')
            : hasSessionScopedLiveTask
              ? isSessionScopedPaused
                ? t('scheduledTasks.sessionScopedPaused')
                : t('scheduledTasks.sessionScopedActive')
              : t('scheduledTasks.sessionScopedSnapshot')}
        </div>
      )}
      <div className={styles.section}>
        <div className={styles.fieldGrid}>
          <span className={styles.fieldLabel}>{t('scheduledTasks.name')}</span>
          <span className={styles.fieldValue}>{detailTitle}</span>
          <span className={styles.fieldLabel}>
            {t('scheduledTasks.taskId')}
          </span>
          <span className={styles.fieldValue}>{task.id}</span>
          <span className={styles.fieldLabel}>
            {t('scheduledTasks.schedule')}
          </span>
          <span className={styles.fieldValue}>
            {detailCron === '@wakeup'
              ? t('environment.scheduledTasks.scopeWakeup')
              : describeCron(detailCron, t)}
          </span>
          <span className={styles.fieldLabel}>Cron</span>
          <span className={styles.fieldValue}>{detailCron}</span>
          <span className={styles.fieldLabel}>{t('scheduledTasks.type')}</span>
          <span className={styles.fieldValue}>
            {detailRecurring
              ? t('scheduledTasks.repeats')
              : t('scheduledTasks.runsOnce')}
          </span>
          {detailEnabled !== undefined && (
            <>
              <span className={styles.fieldLabel}>
                {t('scheduledTasks.status')}
              </span>
              <span className={styles.fieldValue}>
                {detailEnabled
                  ? t('scheduledTasks.enable')
                  : t('scheduledTasks.disable')}
              </span>
            </>
          )}
        </div>
      </div>

      <div className={styles.section}>
        <div className={styles.sectionTitle}>Prompt</div>
        <div className={styles.description}>{detailPrompt}</div>
      </div>

      {formError && <div className={taskStyles.formError}>{formError}</div>}

      <div className={styles.actionsRow}>
        {isSessionScoped && canCancelSession ? (
          <button
            type="button"
            className={taskStyles.secondaryButton}
            disabled={busy}
            onClick={() => void handleCancelSessionTask()}
          >
            {t('scheduledTasks.stopSessionTask')}
          </button>
        ) : (
          <>
            <button
              type="button"
              className={taskStyles.primaryButton}
              disabled={!canEdit || busy}
              onClick={openEdit}
            >
              {t('scheduledTasks.edit')}
            </button>
            <button
              type="button"
              className={taskStyles.secondaryButton}
              disabled={!canEdit || busy}
              onClick={() => void handleToggle()}
            >
              {loadedTask?.enabled
                ? t('scheduledTasks.disable')
                : t('scheduledTasks.enable')}
            </button>
            <button
              type="button"
              className={taskStyles.secondaryButton}
              disabled={!canEdit || busy}
              onClick={() => setShowDeleteConfirm(true)}
            >
              {t('scheduledTasks.delete')}
            </button>
          </>
        )}
      </div>

      {showDeleteConfirm && loadedTask && (
        <DialogShell
          title={t('scheduledTasks.deleteConfirmTitle')}
          size="sm"
          onClose={() => setShowDeleteConfirm(false)}
        >
          <div className={taskStyles.formFields}>
            <div className={styles.description}>
              {t('scheduledTasks.deleteConfirm', {
                name: loadedTask.name || loadedTask.prompt,
              })}
            </div>
            {formError && (
              <div className={taskStyles.formError}>{formError}</div>
            )}
            <div className={taskStyles.formActions}>
              <button
                type="button"
                className={taskStyles.secondaryButton}
                onClick={() => setShowDeleteConfirm(false)}
                disabled={busy}
              >
                {t('scheduledTasks.cancel')}
              </button>
              <button
                type="button"
                className={taskStyles.primaryButton}
                onClick={() => void handleDelete()}
                disabled={busy}
              >
                {t('scheduledTasks.delete')}
              </button>
            </div>
          </div>
        </DialogShell>
      )}

      {showForm && (
        <DialogShell
          title={t('scheduledTasks.editTitle')}
          size="md"
          onClose={closeEdit}
        >
          <div className={taskStyles.formFields}>
            <label className={taskStyles.field}>
              <span className={taskStyles.fieldLabel}>
                {t('scheduledTasks.name')}
              </span>
              <input
                className={taskStyles.input}
                type="text"
                value={name}
                maxLength={200}
                placeholder={t('scheduledTasks.namePlaceholder')}
                onChange={(e) => setName(e.target.value)}
              />
            </label>

            <label className={taskStyles.field}>
              <span className={taskStyles.fieldLabel}>
                {t('scheduledTasks.prompt')}
                <span className={taskStyles.required}>*</span>
              </span>
              <textarea
                className={taskStyles.textarea}
                value={prompt}
                rows={4}
                maxLength={100_000}
                placeholder={t('scheduledTasks.promptPlaceholder')}
                onChange={(e) => setPrompt(e.target.value)}
              />
            </label>

            <div className={taskStyles.scheduleRow}>
              <label className={taskStyles.field}>
                <span className={taskStyles.fieldLabel}>
                  {t('scheduledTasks.frequency')}
                </span>
                <select
                  className={taskStyles.select}
                  value={builder.frequency}
                  onChange={(e) => {
                    const frequency = e.target.value as Frequency;
                    setBuilder((value) => ({
                      ...value,
                      frequency,
                      ...(frequency === 'hourly' ? { time: '00:00' } : {}),
                    }));
                  }}
                >
                  {FREQUENCIES.map((frequency) => (
                    <option key={frequency} value={frequency}>
                      {t(`scheduledTasks.freq.${frequency}`)}
                    </option>
                  ))}
                </select>
              </label>

              {(builder.frequency === 'daily' ||
                builder.frequency === 'weekdays' ||
                builder.frequency === 'weekly') && (
                <label className={taskStyles.field}>
                  <span className={taskStyles.fieldLabel}>
                    {t('scheduledTasks.time')}
                  </span>
                  <input
                    className={taskStyles.input}
                    type="time"
                    value={builder.time}
                    onChange={(e) =>
                      setBuilder((value) => ({
                        ...value,
                        time: e.target.value,
                      }))
                    }
                  />
                </label>
              )}

              {builder.frequency === 'weekly' && (
                <label className={taskStyles.field}>
                  <span className={taskStyles.fieldLabel}>
                    {t('scheduledTasks.weekday')}
                  </span>
                  <select
                    className={taskStyles.select}
                    value={builder.weekday}
                    onChange={(e) =>
                      setBuilder((value) => ({
                        ...value,
                        weekday: Number(e.target.value),
                      }))
                    }
                  >
                    {t('scheduledTasks.weekdayNames')
                      .split(',')
                      .map((label, index) => (
                        <option key={index} value={index}>
                          {label}
                        </option>
                      ))}
                  </select>
                </label>
              )}

              {builder.frequency === 'minutes' && (
                <label className={taskStyles.field}>
                  <span className={taskStyles.fieldLabel}>
                    {t('scheduledTasks.interval')}
                  </span>
                  <select
                    className={taskStyles.select}
                    value={builder.minuteInterval}
                    onChange={(e) =>
                      setBuilder((value) => ({
                        ...value,
                        minuteInterval: Number(e.target.value),
                      }))
                    }
                  >
                    {MINUTE_INTERVALS.map((minute) => (
                      <option key={minute} value={minute}>
                        {minute}
                      </option>
                    ))}
                  </select>
                </label>
              )}

              {builder.frequency === 'custom' && (
                <label
                  className={`${taskStyles.field} ${taskStyles.fieldGrow}`}
                >
                  <span className={taskStyles.fieldLabel}>
                    {t('scheduledTasks.cron')}
                  </span>
                  <input
                    className={taskStyles.input}
                    type="text"
                    value={builder.customCron}
                    spellCheck={false}
                    placeholder="0 9 * * 1-5"
                    onChange={(e) =>
                      setBuilder((value) => ({
                        ...value,
                        customCron: e.target.value,
                      }))
                    }
                  />
                </label>
              )}
            </div>

            <div className={taskStyles.preview}>
              {previewLabel ? (
                <>
                  <span className={taskStyles.previewLabel}>
                    {previewLabel}
                  </span>
                  <code className={taskStyles.previewCron}>{previewCron}</code>
                </>
              ) : (
                <span className={taskStyles.previewInvalid}>
                  {t('scheduledTasks.error.invalidSchedule')}
                </span>
              )}
            </div>

            {formError && (
              <div className={taskStyles.formError}>{formError}</div>
            )}

            <div className={taskStyles.formActions}>
              <button
                type="button"
                className={taskStyles.secondaryButton}
                onClick={closeEdit}
                disabled={submitting}
              >
                {t('scheduledTasks.cancel')}
              </button>
              <button
                type="button"
                className={taskStyles.primaryButton}
                onClick={() => void handleSave()}
                disabled={
                  submitting ||
                  hasUnavailableDurableLiveState ||
                  isDeleted ||
                  !sourceSessionId
                }
              >
                {submitting
                  ? t('scheduledTasks.saving')
                  : t('scheduledTasks.save')}
              </button>
            </div>
          </div>
        </DialogShell>
      )}
    </div>
  );
}

// 【補足】'review' タブの中身。直前ターンでエージェントが変更したファイルの一覧を表示し、
// 行をクリックすると差分（DiffPreview）を展開する。フォルダアイコンでファイルツリーを横に表示でき、
// 間の区切り線（separator）をドラッグして一覧の幅を変更できる。プレビュー/ダウンロードボタンは
// 対応する拡張子（isRenderedFilePath / isDownloadableReviewFilePath）の場合のみ出す。
function ReviewChanges({
  changes,
  selectedPath,
  workspaceCwd,
  onOpenFilePreview,
  onDownloadFile,
  onDownloadError,
}: {
  changes: readonly TurnOutputFileChange[];
  selectedPath: string | null;
  workspaceCwd?: string;
  onOpenFilePreview?: (change: TurnOutputFileChange) => void;
  onDownloadFile?: (
    change: TurnOutputFileChange,
    isCancelled: () => boolean,
  ) => Promise<void>;
  onDownloadError: (error: unknown) => void;
}) {
  const { t } = useI18n();
  // 【補足】UI 状態: isTreeOpen=ファイルツリー表示、isFileListOpen=一覧の折りたたみ、
  // isReviewStacked=狭幅で縦積み表示中か、reviewListWidth=一覧の幅（px、ドラッグで変更）、
  // expandedPath=差分を展開中のファイル（同時に 1 つだけ）、downloadingPaths=ダウンロード中のパス集合。
  // reviewListWidthRef はドラッグ開始時に最新幅を読むための ref（コールバックを再生成しないため）。
  // mountedRef はアンマウント後に非同期ダウンロードの結果で state を触らないためのフラグ。
  const [isTreeOpen, setIsTreeOpen] = useState(false);
  const [isFileListOpen, setIsFileListOpen] = useState(true);
  const [isReviewStacked, setIsReviewStacked] = useState(false);
  const [reviewListWidth, setReviewListWidth] = useState(520);
  const reviewListWidthRef = useRef(reviewListWidth);
  const reviewContentRef = useRef<HTMLDivElement | null>(null);
  const reviewResizeCleanupRef = useRef<(() => void) | null>(null);
  const [expandedPath, setExpandedPath] = useState<string | null>(null);
  const [downloadingPaths, setDownloadingPaths] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const mountedRef = useRef(true);
  useEffect(() => {
    // StrictMode replays setup -> cleanup -> setup without re-running useRef's
    // initializer, so restore the flag or every download looks cancelled.
    //
    // 日本語
    // React の StrictMode（開発モード）は effect を setup → cleanup → setup と再実行するが、
    // useRef の初期化子は再実行しない。ここでフラグを true に戻さないと、全ダウンロードが
    // キャンセル扱いになってしまう。
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const showTree = isTreeOpen;
  const fileTree = useMemo(
    () => buildFileTree(changes, workspaceCwd),
    [changes, workspaceCwd],
  );

  // 【補足】親で選択パスが変わったら（例: チャット上のファイル変更カードをクリック）、その差分を展開する。
  useEffect(() => {
    setExpandedPath(selectedPath);
  }, [selectedPath]);

  useEffect(() => {
    reviewListWidthRef.current = reviewListWidth;
  }, [reviewListWidth]);

  // 【補足】ResizeObserver でコンテナ幅を監視し、狭いとき（700px 未満）は一覧とツリーを縦積みにする。
  useEffect(() => {
    const container = reviewContentRef.current;
    if (!container) return;
    const update = () => {
      setIsReviewStacked(container.clientWidth < MAX_REVIEW_SIDE_BY_SIDE_WIDTH);
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(container);
    return () => observer.disconnect();
  }, [isFileListOpen]);

  // 【補足】ドラッグ中にアンマウントされても、window のリスナーや body のスタイルが残らないよう後始末する。
  useEffect(() => () => reviewResizeCleanupRef.current?.(), []);

  // 【補足】区切り線のドラッグによる幅変更。手順:
  // 1. pointerdown でポインターキャプチャを取り、body のカーソル/テキスト選択を一時変更。
  // 2. pointermove では幅を 180px〜(コンテナ幅-180px) に制限し、requestAnimationFrame で
  //    1 フレーム 1 回に間引いて state を更新（再レンダー過多を防ぐ）。
  // 3. pointerup/pointercancel で確定し、リスナーと body スタイルを元に戻す。
  // ドラッグ中にアンマウントされた場合は reviewResizeCleanupRef 経由で確定せずに後始末する。
  const handleReviewSplitResizeStart = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const container = reviewContentRef.current;
      if (!container) return;
      event.preventDefault();
      const resizeHandle = event.currentTarget;
      resizeHandle.setPointerCapture(event.pointerId);
      const startX = event.clientX;
      const startWidth = reviewListWidthRef.current;
      const containerWidth = container.getBoundingClientRect().width;
      const maxWidth = Math.max(180, containerWidth - 180);
      const previousCursor = document.body.style.cursor;
      const previousUserSelect = document.body.style.userSelect;
      let pendingWidth = startWidth;
      let animationFrame: number | null = null;

      document.body.style.cursor = 'col-resize';
      document.body.style.userSelect = 'none';

      const flushWidth = () => {
        animationFrame = null;
        setReviewListWidth(pendingWidth);
      };

      const handlePointerMove = (moveEvent: PointerEvent) => {
        pendingWidth = Math.min(
          maxWidth,
          Math.max(180, startWidth + (moveEvent.clientX - startX)),
        );
        if (animationFrame === null) {
          animationFrame = window.requestAnimationFrame(flushWidth);
        }
      };
      let handlePointerUp: () => void = () => {};
      const cleanupResize = (commitWidth: boolean) => {
        reviewResizeCleanupRef.current = null;
        if (animationFrame !== null) {
          window.cancelAnimationFrame(animationFrame);
          animationFrame = null;
        }
        if (commitWidth) setReviewListWidth(pendingWidth);
        if (resizeHandle.hasPointerCapture(event.pointerId)) {
          resizeHandle.releasePointerCapture(event.pointerId);
        }
        document.body.style.cursor = previousCursor;
        document.body.style.userSelect = previousUserSelect;
        window.removeEventListener('pointermove', handlePointerMove);
        window.removeEventListener('pointerup', handlePointerUp);
        window.removeEventListener('pointercancel', handlePointerUp);
      };
      handlePointerUp = () => cleanupResize(true);
      reviewResizeCleanupRef.current = () => cleanupResize(false);
      window.addEventListener('pointermove', handlePointerMove);
      window.addEventListener('pointerup', handlePointerUp);
      window.addEventListener('pointercancel', handlePointerUp);
    },
    [],
  );
  if (changes.length === 0) {
    return <div className={styles.empty}>No file changes to review.</div>;
  }

  const totals = sumLineStats(changes);
  const toggleDiff = (path: string) => {
    setExpandedPath((current) => (current === path ? null : path));
  };
  // 【補足】ダウンロード中のパスを Set で管理して二重実行を防ぐ。isCancelled としてアンマウント判定を渡し、
  // アンマウント後はエラー通知しない。Set は不変更新（新しい Set を作る）にして React に変更を検知させる。
  const downloadFile = async (change: TurnOutputFileChange) => {
    if (!onDownloadFile || downloadingPaths.has(change.path)) return;
    setDownloadingPaths((current) => new Set(current).add(change.path));
    try {
      await onDownloadFile(change, () => !mountedRef.current);
    } catch (error) {
      if (mountedRef.current) onDownloadError(error);
    } finally {
      setDownloadingPaths((current) => {
        const next = new Set(current);
        next.delete(change.path);
        return next;
      });
    }
  };

  // 【補足】描画構成: ツールバー（前ターンの合計 +/- 行数、ファイル数ボタン＝一覧の開閉、ツリー表示切替）→
  // 一覧（各行: 拡張子ラベル・パス・プレビュー/ダウンロードボタン・+/- 行数、クリックで差分展開）→
  // ツリー表示時のみ区切り線（縦積み時は出さない）とファイルツリー。
  // 一覧幅は CSS カスタムプロパティ --review-list-width で CSS 側に渡している
  // （`as CSSProperties` は独自プロパティ名を style 型に通すための型アサーション）。
  return (
    <div className={styles.review}>
      <div className={styles.reviewToolbar}>
        <div className={styles.reviewToolbarTitle}>
          <span>{t('turnOutputs.previousTurn')}</span>
          <LineStats
            additions={totals?.additions}
            deletions={totals?.deletions}
            className={styles.lineStats}
            additionsClassName={styles.additions}
            deletionsClassName={styles.deletions}
          />
        </div>
        <div className={styles.reviewToolbarActions}>
          <button
            type="button"
            className={styles.reviewTotalsButton}
            onClick={() => setIsFileListOpen((value) => !value)}
            aria-expanded={isFileListOpen}
          >
            <span>{t('turnOutputs.fileCount', { count: changes.length })}</span>
            <span
              className={[
                styles.chevron,
                isFileListOpen ? styles.chevronOpen : '',
              ]
                .filter(Boolean)
                .join(' ')}
              aria-hidden="true"
            >
              <ChevronIcon />
            </span>
          </button>
          <button
            type="button"
            className={[
              styles.iconButton,
              isTreeOpen ? styles.iconButtonActive : '',
            ]
              .filter(Boolean)
              .join(' ')}
            onClick={() => setIsTreeOpen((value) => !value)}
            aria-label={
              isTreeOpen
                ? t('turnOutputs.closeFileTree')
                : t('turnOutputs.openFileTree')
            }
            title={
              isTreeOpen
                ? t('turnOutputs.closeFileTree')
                : t('turnOutputs.openFileTree')
            }
          >
            {isTreeOpen ? <FolderOpenIcon /> : <FolderIcon />}
          </button>
        </div>
      </div>
      {isFileListOpen && (
        <div
          ref={reviewContentRef}
          className={[
            styles.reviewContent,
            showTree ? '' : styles.reviewContentListOnly,
            showTree && isReviewStacked ? styles.reviewContentStacked : '',
          ]
            .filter(Boolean)
            .join(' ')}
          style={
            {
              '--review-list-width': `${reviewListWidth}px`,
            } as CSSProperties
          }
        >
          <div
            className={[
              styles.reviewList,
              expandedPath ? styles.reviewListWithExpanded : '',
            ]
              .filter(Boolean)
              .join(' ')}
          >
            {changes.map((change) => {
              const isExpanded = expandedPath === change.path;
              const canOpenPreview =
                onOpenFilePreview && isRenderedFilePath(change.path);
              const canDownload =
                onDownloadFile && isDownloadableReviewFilePath(change.path);
              return (
                <div
                  key={`${change.toolCallId}:${change.path}`}
                  className={[
                    styles.reviewItem,
                    isExpanded ? styles.reviewItemExpanded : '',
                  ]
                    .filter(Boolean)
                    .join(' ')}
                >
                  <div
                    className={styles.reviewRow}
                    data-selected={change.path === selectedPath || undefined}
                  >
                    <button
                      type="button"
                      className={styles.reviewRowToggle}
                      onClick={() => toggleDiff(change.path)}
                      aria-label={change.path}
                      aria-expanded={isExpanded}
                    />
                    <span className={styles.fileIcon}>
                      {fileExtensionLabel(change.path)}
                    </span>
                    <span className={styles.reviewFileName}>
                      <PathText
                        path={displayPath(change.path, workspaceCwd)}
                        title={change.path}
                      />
                      {canOpenPreview && (
                        <button
                          type="button"
                          className={styles.reviewOpenButton}
                          onClick={() => onOpenFilePreview?.(change)}
                          title={`${t('turnOutputs.preview')} ${change.path}`}
                        >
                          {t('turnOutputs.preview')}
                        </button>
                      )}
                      {canDownload && (
                        <button
                          type="button"
                          className={styles.reviewOpenButton}
                          onClick={() => void downloadFile(change)}
                          title={`${t('common.download')} ${change.path}`}
                          disabled={downloadingPaths.has(change.path)}
                        >
                          {t(
                            downloadingPaths.has(change.path)
                              ? 'common.downloading'
                              : 'common.download',
                          )}
                        </button>
                      )}
                    </span>
                    <LineStats
                      additions={change.additions}
                      deletions={change.deletions}
                      className={styles.lineStats}
                      additionsClassName={styles.additions}
                      deletionsClassName={styles.deletions}
                    />
                    <span
                      className={[
                        styles.chevron,
                        isExpanded ? styles.chevronOpen : '',
                      ]
                        .filter(Boolean)
                        .join(' ')}
                      aria-hidden="true"
                    >
                      <ChevronIcon />
                    </span>
                  </div>
                  {isExpanded && <DiffPreview change={change} />}
                </div>
              );
            })}
          </div>
          {showTree && !isReviewStacked && (
            <div
              className={styles.reviewSplitHandle}
              role="separator"
              aria-orientation="vertical"
              onPointerDown={handleReviewSplitResizeStart}
            />
          )}
          {showTree && (
            <div className={styles.tree}>
              {fileTree.children.map((child) => (
                <TreeNode
                  key={child.path}
                  node={child}
                  depth={0}
                  selectedPath={selectedPath}
                />
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// 【補足】1 ファイル分の差分表示。構造化差分（fileDiff）があり全文置換でなければ DiffView を、
// それ以外（全文の旧/新テキストのみ）は CodeMirror のマージビューで表示する。
function DiffPreview({ change }: { change: TurnOutputFileChange }) {
  if (change.diffs.length === 0) {
    return <div className={styles.diffEmpty}>No diff available.</div>;
  }
  const diffs = getDisplayDiffs(change.diffs);
  return (
    <div className={styles.diffPreview}>
      {diffs.map((diff, index) =>
        diff.fileDiff && !diff.fullContent ? (
          <DiffView key={index} diff={diff.fileDiff} />
        ) : (
          <CodeMirrorDiff
            key={index}
            oldText={diff.oldText}
            newText={diff.newText}
          />
        ),
      )}
    </div>
  );
}

// 【補足】同じファイルに複数回の編集がある場合、最後の「全文内容（fullContent）」差分から後ろだけを
// 表示する。全文差分が無ければすべて表示する。
// 【推測】全文差分はそれ以前の変更を含んだ内容を持つため、それより前の差分は重複になるので捨てている。
function getDisplayDiffs(
  diffs: readonly TurnOutputFileDiff[],
): readonly TurnOutputFileDiff[] {
  for (let index = diffs.length - 1; index >= 0; index--) {
    const diff = diffs[index];
    if (diff?.fullContent) return diffs.slice(index);
  }
  return diffs;
}

// 【補足】CodeMirror 6 による読み取り専用の差分表示。幅 720px 以上なら左右 2 ペイン（MergeView）、
// 狭ければ 1 ペインの統合表示（unifiedMergeView）。@codemirror/merge は動的 import で遅延読み込みする。
// React の管理外で DOM（EditorView）を生成するため、effect のクリーンアップで destroy() し、
// cancelled フラグで import 完了前のアンマウントにも対応する。
// diffConfig の scanLimit/timeout は巨大な差分で計算が長引かないための上限。
function CodeMirrorDiff({
  oldText,
  newText,
}: {
  oldText: string;
  newText: string;
}) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [isWide, setIsWide] = useState<boolean | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const update = () => setIsWide(host.clientWidth >= 720);
    update();
    const observer = new ResizeObserver(update);
    observer.observe(host);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const host = hostRef.current;
    if (!host || isWide === null) return;
    host.replaceChildren();
    setError(null);
    let cancelled = false;
    let view: { destroy(): void } | null = null;

    const extensions = [
      basicSetup,
      EditorView.editable.of(false),
      EditorState.readOnly.of(true),
      EditorView.lineWrapping,
    ];
    const diffConfig = { scanLimit: 1_000, timeout: 500 };
    const collapseUnchanged = { margin: 3, minSize: 8 };

    void import('@codemirror/merge')
      .then(({ MergeView, unifiedMergeView }) => {
        if (cancelled) return;
        try {
          if (isWide) {
            view = new MergeView({
              a: { doc: oldText, extensions },
              b: { doc: newText, extensions },
              parent: host,
              highlightChanges: true,
              gutter: true,
              revertControls: undefined,
              collapseUnchanged,
              diffConfig,
            });
            return;
          }

          view = new EditorView({
            doc: newText,
            extensions: [
              ...extensions,
              unifiedMergeView({
                original: oldText,
                highlightChanges: true,
                gutter: true,
                mergeControls: false,
                allowInlineDiffs: true,
                collapseUnchanged,
                diffConfig,
              }),
            ],
            parent: host,
          });
        } catch (err) {
          if (!cancelled) {
            setError(err instanceof Error ? err.message : String(err));
          }
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
        }
      });
    return () => {
      cancelled = true;
      view?.destroy();
    };
  }, [isWide, newText, oldText]);

  return (
    <div className={styles.codeMirrorDiffWrap}>
      <div ref={hostRef} className={styles.codeMirrorDiff} />
      {error && (
        <div className={styles.diffError}>Diff unavailable: {error}</div>
      )}
    </div>
  );
}

// 【補足】レビュー用ファイルツリーのノード。file があれば葉（ファイル）、無ければフォルダ。
interface FileTreeNode {
  name: string;
  path: string;
  file?: TurnOutputFileChange;
  children: FileTreeNode[];
}

// 【補足】ツリーの 1 ノードを再帰的に描画する。フォルダはボタンで開閉でき、深さ（depth）に応じて
// インデントと罫線位置（CSS カスタムプロパティ --tree-*-line-left）を計算する。
function TreeNode({
  node,
  depth,
  selectedPath,
}: {
  node: FileTreeNode;
  depth: number;
  selectedPath: string | null;
}) {
  const isFile = Boolean(node.file);
  const [isOpen, setIsOpen] = useState(true);
  const rowClassName = [
    styles.treeRow,
    isFile ? styles.treeFile : styles.treeFolder,
  ]
    .filter(Boolean)
    .join(' ');
  const rowStyle = {
    paddingLeft: 10 + depth * 18,
    '--tree-row-line-left': `${19 + Math.max(0, depth - 1) * 18}px`,
  } as CSSProperties;
  const childrenStyle = {
    '--tree-children-line-left': `${19 + depth * 18}px`,
  } as CSSProperties;
  const rowContent = (
    <>
      <span className={styles.treeTwisty}>
        {!isFile && (
          <span
            className={[
              styles.treeChevron,
              isOpen ? '' : styles.treeChevronClosed,
            ]
              .filter(Boolean)
              .join(' ')}
          >
            <TreeChevronIcon />
          </span>
        )}
      </span>
      <span className={styles.treeContent}>
        {isFile && (
          <span className={styles.fileIcon}>
            {fileExtensionLabel(node.path)}
          </span>
        )}
        <span className={styles.treeName}>{node.name}</span>
      </span>
      {node.file?.isArtifact && (
        <span className={styles.reviewBadge}>artifact</span>
      )}
    </>
  );

  return (
    <div className={styles.treeNode}>
      {isFile ? (
        <div
          className={rowClassName}
          data-selected={node.file?.path === selectedPath || undefined}
          data-depth={depth}
          style={rowStyle}
          title={node.path}
        >
          {rowContent}
        </div>
      ) : (
        <button
          type="button"
          className={rowClassName}
          data-depth={depth}
          style={rowStyle}
          title={node.path}
          aria-expanded={isOpen}
          onClick={() => setIsOpen((value) => !value)}
        >
          {rowContent}
        </button>
      )}
      {!isFile && isOpen && node.children.length > 0 && (
        <div className={styles.treeChildren} style={childrenStyle}>
          {node.children.map((child) => (
            <TreeNode
              key={child.path}
              node={child}
              depth={depth + 1}
              selectedPath={selectedPath}
            />
          ))}
        </div>
      )}
    </div>
  );
}

// 【補足】パスを「ディレクトリ部分＋ファイル名」で表示し、幅が足りなければ先頭側を ".../" で省略する。
// useLayoutEffect は描画（paint）前に同期実行されるため、省略前の長いパスが一瞬見えるのを防げる。
function PathText({ path, title }: { path: string; title?: string }) {
  const ref = useRef<HTMLSpanElement | null>(null);
  const [display, setDisplay] = useState(() => splitReviewPath(path));
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    const update = () => setDisplay(compactReviewPath(path, node));
    update();
    const observer = new ResizeObserver(update);
    observer.observe(node);
    return () => observer.disconnect();
  }, [path]);
  return (
    <span ref={ref} className={styles.reviewPath} title={title ?? path}>
      {display.prefix && (
        <span className={styles.pathPrefix}>{display.prefix}</span>
      )}
      <span className={styles.pathFileName}>{display.leaf}</span>
    </span>
  );
}

function splitReviewPath(path: string) {
  const slashIndex = path.lastIndexOf('/');
  return slashIndex < 0
    ? { prefix: '', leaf: path }
    : {
        prefix: path.slice(0, slashIndex + 1),
        leaf: path.slice(slashIndex + 1),
      };
}

// 【補足】文字幅の計測に使い回す canvas（モジュール単位のシングルトン）。
let measureCanvas: HTMLCanvasElement | null = null;

// 【補足】コンテナ幅に収まるようパスを短縮する。例: a/b/c/d/file.ts が入らなければ
// ".../c/d/" のようにファイル名に近いディレクトリから順に、入るだけ残す。
// ファイル名すら入らなければファイル名のみを返す。
function compactReviewPath(path: string, container: HTMLElement) {
  const full = splitReviewPath(path);
  const width = container.clientWidth;
  if (width <= 0) return full;
  const measure = createTextMeasurer(container);
  if (measure(path) <= width) return full;
  const parts = path.split('/').filter(Boolean);
  const leaf = parts.at(-1) ?? path;
  const fileWidth = measure(leaf);
  if (parts.length <= 1 || fileWidth + measure('.../') > width) {
    return { prefix: '', leaf };
  }
  let prefix = '.../';
  for (let dirCount = 1; dirCount < parts.length; dirCount++) {
    const dirs = parts.slice(parts.length - 1 - dirCount, -1);
    const candidate = `.../${dirs.join('/')}/`;
    if (measure(candidate) + fileWidth > width) break;
    prefix = candidate;
  }
  return { prefix, leaf };
}

// 【補足】要素の計算済みフォントを canvas 2D コンテキストに設定し、文字列の描画幅（px）を返す関数を作る。
// `??=` は「左辺が null/undefined のときだけ代入」する演算子。canvas が使えない環境では 1 文字 8px で概算する。
function createTextMeasurer(element: HTMLElement) {
  measureCanvas ??= document.createElement('canvas');
  const context = measureCanvas.getContext('2d');
  const style = window.getComputedStyle(element);
  if (context) {
    context.font = [
      style.fontStyle,
      style.fontVariant,
      style.fontWeight,
      style.fontSize,
      style.fontFamily,
    ].join(' ');
  }
  return (text: string) => context?.measureText(text).width ?? text.length * 8;
}

function FolderIcon() {
  return (
    <svg
      className={styles.toolbarIcon}
      viewBox="0 0 24 24"
      fill="none"
      focusable="false"
      aria-hidden="true"
    >
      <path
        d="M3.5 7.5h6l1.6 2h9.4v8.2a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2V7.5Z"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinejoin="round"
      />
      <path
        d="M3.5 7.5V5.8a1.5 1.5 0 0 1 1.5-1.5h4l1.8 2.1h7.2a1.5 1.5 0 0 1 1.5 1.5v1.6"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function FolderOpenIcon() {
  return (
    <svg
      className={styles.toolbarIcon}
      viewBox="0 0 24 24"
      fill="none"
      focusable="false"
      aria-hidden="true"
    >
      <path
        d="M3.5 8.2V5.8A1.5 1.5 0 0 1 5 4.3h4l1.8 2.1h7.2a1.5 1.5 0 0 1 1.5 1.5v1.4"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinejoin="round"
      />
      <path
        d="M4.8 19.7h12.9a2 2 0 0 0 1.9-1.4l2-7H6.4l-2.8 7.1a.9.9 0 0 0 1.2 1.3Z"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function ChevronIcon() {
  return (
    <svg
      className={styles.chevronIcon}
      viewBox="0 0 16 16"
      fill="none"
      focusable="false"
      aria-hidden="true"
    >
      <path
        d="m6 4 4 4-4 4"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function TreeChevronIcon() {
  return (
    <svg
      className={styles.treeChevronIcon}
      viewBox="0 0 16 16"
      fill="none"
      focusable="false"
      aria-hidden="true"
    >
      <path
        d="m4 6 4 4 4-4"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

// 【補足】変更ファイル一覧（フラットなパス群）から階層ツリーを組み立てる。パスはワークスペース相対に
// 変換してから "/" で分割し、途中のフォルダノードを必要に応じて作成、末尾ノードに change を結び付ける。
function buildFileTree(
  changes: readonly TurnOutputFileChange[],
  workspaceCwd?: string,
): FileTreeNode {
  const root: FileTreeNode = { name: '', path: '', children: [] };
  for (const change of changes) {
    const parts = displayPath(change.path, workspaceCwd)
      .split('/')
      .filter(Boolean);
    let current = root;
    for (let index = 0; index < parts.length; index++) {
      const part = parts[index]!;
      const path = parts.slice(0, index + 1).join('/');
      let child = current.children.find((node) => node.name === part);
      if (!child) {
        child = { name: part, path, children: [] };
        current.children.push(child);
      }
      if (index === parts.length - 1) child.file = change;
      current = child;
    }
  }
  sortTree(root);
  return root;
}

// 【補足】フォルダを先、ファイルを後にし、同種内は名前順に再帰的に並べ替える。
function sortTree(node: FileTreeNode) {
  node.children.sort((left, right) => {
    if (Boolean(left.file) !== Boolean(right.file)) return left.file ? 1 : -1;
    return left.name.localeCompare(right.name);
  });
  for (const child of node.children) sortTree(child);
}

function fileName(value: string) {
  const parts = normalizePath(value).split('/').filter(Boolean);
  return parts.at(-1) ?? value;
}

// 【補足】ファイルアイコン位置に出す拡張子ラベル（例: TS, JSON）。未登録の拡張子は先頭 3 文字を大文字化し、
// 拡張子が無ければ "FILE" とする。
function fileExtensionLabel(value: string) {
  const name = fileName(value);
  const extension = name.includes('.')
    ? name.split('.').pop()?.toLowerCase()
    : '';
  if (!extension) return 'FILE';
  const labels: Record<string, string> = {
    css: 'CSS',
    html: 'HTML',
    js: 'JS',
    json: 'JSON',
    jsx: 'JSX',
    md: 'MD',
    ts: 'TS',
    tsx: 'TSX',
  };
  return labels[extension] ?? extension.slice(0, 3).toUpperCase();
}

// 【補足】成果物（artifact）1 件の詳細表示。WorkspaceArtifactLibraryPage.tsx からも使われる（export）。
// 成果物の種類に応じて表示を振り分ける（上から順に判定）:
// 1. Web プレビューのスナップショット → SavedWebPreview
// 2. コードレビュー成果物 → CodeReviewArtifactDetail（利用不可やワークスペース外ならエラー表示）
// 3. ワークスペース上のファイル → ダウンロード専用形式、または Office/PDF で現存しないものは
//    DownloadableWorkspaceArtifact、それ以外は WorkspaceFilePreview（HTML/Markdown/画像/ソース）
// 4. 上記以外 → メタデータ（種類・保存先・状態・URL など）の一覧表示
// URL は isSafeHref で安全なスキームか確認したうえでリンク化する（javascript: 等の防止）。
export function ArtifactDetail({
  artifact,
  sourceSessionId,
  workspaceActions,
  previewContent,
  onSnapshotSessionNotFound,
}: {
  artifact: DaemonSessionArtifact;
  sourceSessionId?: string;
  workspaceActions: ArtifactWorkspaceActions;
  previewContent?: string;
  onSnapshotSessionNotFound?: () => void;
}) {
  const { t } = useI18n();
  const openExternalLink = useExternalLinkOpener();
  const location = getArtifactLocation(artifact);
  const safeUrl = isSafeHref(artifact.url) ? artifact.url : undefined;
  const isAutomationSnapshot = isAutomationSnapshotArtifact(artifact);
  const isCodeReview = isCodeReviewArtifact(artifact);
  const canPreviewWorkspaceFile = canPreviewWorkspaceArtifact(artifact);
  const imageMimeType = getArtifactImageMimeType(artifact);

  if (isWebPreviewSnapshotArtifact(artifact)) {
    return (
      <SavedWebPreview
        artifact={artifact}
        sourceSessionId={sourceSessionId}
        onSessionNotFound={onSnapshotSessionNotFound}
      />
    );
  }

  if (isCodeReview) {
    if (artifact.status !== 'available') {
      return <CodeReviewUnavailable status={artifact.status} />;
    }
    if (!canPreviewWorkspaceFile || !artifact.workspacePath) {
      return <CodeReviewWorkspaceRequired />;
    }
    return (
      <CodeReviewArtifactDetail
        workspacePath={artifact.workspacePath}
        artifactVersion={getArtifactFreshnessKey(artifact)}
        workspaceActions={workspaceActions}
      />
    );
  }

  if (canPreviewWorkspaceFile && artifact.workspacePath) {
    if (
      isDownloadOnlyWorkspaceArtifact(artifact) ||
      ((isDocxFile(artifact.workspacePath, artifact.mimeType) ||
        isExcelFile(artifact.workspacePath, artifact.mimeType) ||
        isPdfArtifact(artifact)) &&
        artifact.status !== 'available' &&
        artifact.status !== 'changed')
    ) {
      return (
        <DownloadableWorkspaceArtifact
          artifact={artifact}
          workspaceActions={workspaceActions}
        />
      );
    }
    return (
      <WorkspaceFilePreview
        workspacePath={artifact.workspacePath}
        artifactVersion={getArtifactFreshnessKey(artifact)}
        workspaceActions={workspaceActions}
        previewContent={previewContent}
        previewSizeBytes={artifact.sizeBytes}
        previewMimeType={
          isPdfArtifact(artifact) ? 'application/pdf' : artifact.mimeType
        }
        imageMimeType={imageMimeType}
        previewKind={
          isHtmlArtifact(artifact)
            ? 'html'
            : isMarkdownArtifact(artifact)
              ? 'markdown'
              : imageMimeType
                ? 'image'
                : 'source'
        }
      />
    );
  }

  return (
    <div className={styles.detail}>
      <div className={styles.section}>
        <div className={styles.sectionTitle}>
          {isAutomationSnapshot ? 'Automation Snapshot' : 'Artifact'}
        </div>
        <div className={styles.fieldGrid}>
          <Field
            label="Type"
            value={artifactKindLabel(artifact.kind, artifact.workspacePath)}
          />
          <Field label="Storage" value={artifact.storage} />
          <Field label="Status" value={artifact.status} />
          <Field label="Source" value={artifact.source} />
          <Field label="Size" value={formatArtifactSize(artifact.sizeBytes)} />
          <Field label="Created" value={artifact.createdAt} />
          <Field label="Updated" value={artifact.updatedAt} />
          {artifact.toolName && (
            <Field label="Tool" value={artifact.toolName} />
          )}
          {artifact.toolCallId && (
            <Field label="Tool call" value={artifact.toolCallId} />
          )}
        </div>
      </div>

      {artifact.description && (
        <div className={styles.section}>
          <div className={styles.sectionTitle}>Description</div>
          <div className={styles.description}>{artifact.description}</div>
        </div>
      )}

      {isAutomationSnapshot && artifact.metadata && (
        <div className={styles.section}>
          <div className={styles.sectionTitle}>Details</div>
          <div className={styles.fieldGrid}>
            {metadataField(artifact.metadata, 'automationId', 'Automation ID')}
            {metadataField(artifact.metadata, 'schedule', 'Schedule')}
            {metadataField(artifact.metadata, 'timezone', 'Timezone')}
            {metadataField(artifact.metadata, 'status', 'Status')}
            {metadataField(artifact.metadata, 'nextRunAt', 'Next run')}
            {metadataField(artifact.metadata, 'prompt', 'Prompt')}
          </div>
        </div>
      )}

      {(location || safeUrl) && (
        <div className={styles.section}>
          <div className={styles.sectionTitle}>Location</div>
          {safeUrl ? (
            <div className={styles.locationRow}>
              <a
                className={styles.link}
                href={safeUrl}
                target="_blank"
                rel="noopener noreferrer"
                onClick={(event) => openExternalLink(event, safeUrl)}
              >
                {safeUrl}
              </a>
              <a
                className={styles.openButton}
                href={safeUrl}
                target="_blank"
                rel="noopener noreferrer"
                onClick={(event) => openExternalLink(event, safeUrl)}
              >
                {t('artifact.openLink')}
              </a>
            </div>
          ) : (
            <div className={styles.meta}>{location}</div>
          )}
        </div>
      )}
    </div>
  );
}

function CodeReviewUnavailable({ status }: { status: string }) {
  const { t } = useI18n();
  return (
    <div className={styles.previewError} role="alert">
      {t('codeReview.unavailable', { status })}
    </div>
  );
}

function CodeReviewWorkspaceRequired() {
  const { t } = useI18n();
  return (
    <div className={styles.previewError} role="alert">
      {t('codeReview.workspaceRequired')}
    </div>
  );
}

// 【補足】成果物が HTML / Markdown かを、kind・拡張子・MIME タイプのいずれかで判定する。
function isHtmlArtifact(artifact: DaemonSessionArtifact) {
  const path = artifact.workspacePath?.toLowerCase() ?? '';
  const mimeType = normalizeArtifactMimeType(artifact.mimeType);
  return (
    artifact.kind === 'html' ||
    path.endsWith('.html') ||
    path.endsWith('.htm') ||
    mimeType === 'text/html'
  );
}

function isMarkdownArtifact(artifact: DaemonSessionArtifact) {
  const path = artifact.workspacePath?.toLowerCase() ?? '';
  const mimeType = normalizeArtifactMimeType(artifact.mimeType);
  return (
    path.endsWith('.md') ||
    path.endsWith('.markdown') ||
    mimeType === 'text/markdown'
  );
}

// 【補足】プレビューできないファイル用の「ダウンロードのみ」画面。状態が available/changed 以外
// （削除済み等）ならボタンを無効化する。mountedRef でアンマウント後の setState を避ける。
// `Pick<T, 'a' | 'b'>` は型 T から指定プロパティだけを抜き出した型。
function DownloadableWorkspaceArtifact({
  artifact,
  workspaceActions,
}: {
  artifact: Pick<
    DaemonSessionArtifact,
    'kind' | 'workspacePath' | 'mimeType' | 'sizeBytes' | 'status'
  >;
  workspaceActions: ArtifactWorkspaceActions;
}) {
  const { t } = useI18n();
  const [error, setError] = useState<string | null>(null);
  const [downloading, setDownloading] = useState(false);
  const mountedRef = useRef(true);
  const location = artifact.workspacePath;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const download = async () => {
    if (!artifact.workspacePath) return;
    setDownloading(true);
    setError(null);
    try {
      await downloadWorkspaceFile(
        workspaceActions,
        artifact.workspacePath,
        artifact.mimeType,
        () => !mountedRef.current,
      );
    } catch (err: unknown) {
      if (!mountedRef.current) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mountedRef.current) {
        setDownloading(false);
      }
    }
  };

  return (
    <div className={styles.detail}>
      <div className={styles.section}>
        <div className={styles.sectionTitle}>{t('common.download')}</div>
        <div className={styles.fieldGrid}>
          <Field
            label="Type"
            value={artifactKindLabel(artifact.kind, artifact.workspacePath)}
          />
          <Field label="Size" value={formatArtifactSize(artifact.sizeBytes)} />
          {location ? <Field label="Location" value={location} /> : null}
          {artifact.status !== 'available' && artifact.status !== 'changed' ? (
            <Field label="Status" value={artifact.status ?? 'missing'} />
          ) : null}
        </div>
        <div className={styles.downloadRow}>
          <button
            type="button"
            className={styles.downloadButton}
            onClick={() => {
              void download();
            }}
            disabled={
              downloading ||
              (artifact.status !== 'available' && artifact.status !== 'changed')
            }
          >
            {downloading ? t('common.downloading') : t('common.download')}
          </button>
        </div>
        {error && <div className={styles.previewError}>{error}</div>}
      </div>
    </div>
  );
}

// 【補足】'source' タブの中身。セッションが参照した情報源（SessionSource）を表示する。
// locator.type ごとの表示:
// - url: タイトル・説明・URL と「元のページを開く」リンク
// - attachment: セッションの添付ファイルを base64 で取得し Blob にしてプレビュー
// - workspace_file: ワークスペース上のファイルを WorkspaceFilePreview でプレビュー
// 安全のため、表示は `valid` が true のときだけ行う。条件は「タブの所有者（owner）が現在も有効」
// 「接続中セッションがタブの元セッションと同じ」「デーモンが session_sources 機能を持つ」
// 「ワークスペースが一致」など。セッション切替後に古いタブが別セッションのデータを読むのを防ぐ。
function SourceDetail({
  tab,
}: {
  tab: Extract<ArtifactPanelTab, { kind: 'source' }>;
}) {
  const { t } = useI18n();
  const connection = useConnection();
  const target = useArtifactWorkspaceTarget(tab.workspaceCwd);
  const workspaceActions = target?.actions;
  const openExternal = useExternalLinkOpener();
  const [attempt, setAttempt] = useState(0);
  const [data, setData] = useState<Blob>();
  const [error, setError] = useState<string>();
  const [downloadUrl, setDownloadUrl] = useState<string>();
  const source = tab.source;
  const locator = source.locator;
  const valid =
    tab.owner.isCurrent() &&
    connection.sessionId === tab.sourceSessionId &&
    connection.capabilities?.features.includes('session_sources') &&
    target?.workspaceId === tab.workspaceId &&
    (Boolean(target) ||
      (tab.workspaceCwd === undefined && locator.type !== 'workspace_file')) &&
    (locator.type !== 'workspace_file' ||
      source.workspaceCwd === connection.workspaceCwd);
  const path =
    locator.type === 'workspace_file'
      ? locator.workspacePath
      : locator.type === 'attachment'
        ? locator.attachmentId
        : '';
  const isPdf = isPdfArtifact({ workspacePath: path });
  const owner = tab.owner;
  const handlePreviewError = useCallback(
    (error: string) => {
      if (owner.isCurrent()) setError(error);
    },
    [owner],
  );
  // 【補足】PDF は範囲読み込みで stat/readFileBytes を何度も呼ぶため、各呼び出しの前後で
  // 所有者がまだ有効かを確認するラッパーを被せる。無効になっていればエラーにして読み込みを止める。
  const previewWorkspaceActions = useMemo(() => {
    if (!workspaceActions || !isPdf || locator.type !== 'workspace_file')
      return workspaceActions;
    const readWithOwner = async <T,>(read: () => Promise<T>): Promise<T> => {
      if (!owner.isCurrent()) throw new Error(t('sources.unavailable'));
      const result = await read();
      if (!owner.isCurrent()) throw new Error(t('sources.unavailable'));
      return result;
    };
    return {
      ...workspaceActions,
      stat: (path: string) => readWithOwner(() => workspaceActions.stat(path)),
      readFileBytes: (
        ...args: Parameters<ArtifactWorkspaceActions['readFileBytes']>
      ) => readWithOwner(() => workspaceActions.readFileBytes(...args)),
    };
  }, [workspaceActions, isPdf, locator.type, owner, t]);
  // 【補足】添付ファイルの読み込み。attempt を依存配列に含めているので「再試行」ボタンで再実行される。
  // atob() で base64 をバイナリ文字列に戻し、Uint8Array → Blob に変換する。
  useEffect(() => {
    let cancelled = false;
    setData(undefined);
    setError(undefined);
    setDownloadUrl(undefined);
    if (!valid || locator.type !== 'attachment') return;
    const load = async () => {
      const attachment = await tab.sessionActions.readAttachment(
        locator.attachmentId,
      );
      if (cancelled || !owner.isCurrent()) return;
      const bytes = Uint8Array.from(atob(attachment.data), (character) =>
        character.charCodeAt(0),
      );
      setData(new Blob([bytes], { type: attachment.mimeType }));
    };
    void load().catch((err: unknown) => {
      if (!cancelled && owner.isCurrent()) setError(extractErrorDetail(err));
    });
    return () => {
      cancelled = true;
    };
  }, [attempt, valid, locator, owner, tab.sessionActions]);
  if (valid && locator.type === 'url')
    return (
      <div className="flex flex-col gap-3 p-4">
        <h3>{source.title}</h3>
        {source.description && <p>{source.description}</p>}
        <p className="break-all text-sm text-muted-foreground">{locator.url}</p>
        {isSafeHref(locator.url) && (
          <a
            className="text-primary underline"
            href={locator.url}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(event) => openExternal(event, locator.url)}
          >
            {t('sources.openOriginal')}
          </a>
        )}
      </div>
    );
  if (!valid || (!target && locator.type !== 'attachment'))
    return (
      <div className={styles.empty} role="alert">
        {t('sources.unavailable')}
      </div>
    );
  const unsupported =
    locator.type === 'workspace_file' &&
    !isPdf &&
    isDownloadOnlyWorkspaceArtifact({ workspacePath: path });
  return (
    <div className="flex h-full min-h-0 flex-1 flex-col">
      <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-2">
        <span className="truncate text-xs text-muted-foreground" title={path}>
          {path}
        </span>
        <div className="flex shrink-0 items-center gap-1">
          {downloadUrl && (
            <Button variant="ghost" size="icon-sm" asChild>
              <a
                href={downloadUrl}
                download={source.title}
                aria-label={`Download ${source.title}`}
                title={t('common.download')}
              >
                <DownloadIcon />
              </a>
            </Button>
          )}
          {error && (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setAttempt((value) => value + 1)}
            >
              {t('common.retry')}
            </Button>
          )}
        </div>
      </div>
      {error ? (
        <div className={styles.previewError} role="alert">
          {error}
        </div>
      ) : unsupported ? (
        <div className="p-4">
          <p>{t('attachment.previewUnsupported')}</p>
          <Button
            onClick={() =>
              void downloadWorkspaceFile(
                workspaceActions!,
                path,
                'application/octet-stream',
                () => !tab.owner.isCurrent(),
              ).catch((err: unknown) => {
                if (tab.owner.isCurrent()) setError(extractErrorDetail(err));
              })
            }
          >
            {t('common.download')}
          </Button>
        </div>
      ) : locator.type === 'attachment' && !data ? (
        <div className={styles.empty} role="status">
          {t('common.loading')}
        </div>
      ) : data &&
        !isDocxFile(path, data.type) &&
        !isExcelFile(path, data.type) &&
        !isPdfArtifact({ workspacePath: path, mimeType: data.type }) &&
        !normalizeTextMediaType(data.type, path) ? (
        <SourceBlobPreview
          data={data}
          title={source.title}
          onDownloadUrl={setDownloadUrl}
          showDownload={false}
          image={
            Boolean(getImageMimeTypeFromPath(path)) &&
            data.type.startsWith('image/')
          }
        />
      ) : (
        <div className="relative min-h-0 flex-1 overflow-auto">
          <WorkspaceFilePreview
            key={attempt}
            workspacePath={path}
            workspaceActions={previewWorkspaceActions!}
            onLoadError={handlePreviewError}
            previewData={data}
            previewOnly={locator.type === 'attachment'}
            downloadName={
              locator.type === 'attachment' ? source.title : undefined
            }
            previewMimeType={data?.type}
            previewKind={
              /\.html?$/i.test(path) ||
              normalizeArtifactMimeType(data?.type) === 'text/html'
                ? 'source'
                : undefined
            }
          />
        </div>
      )}
    </div>
  );
}

// 【補足】Blob を object URL（blob:...）に変換して画像表示またはダウンロードリンクにする。
// URL.createObjectURL は明示的に解放しないとメモリリークするため、クリーンアップで revokeObjectURL する。
function SourceBlobPreview({
  data,
  title,
  image,
  onDownloadUrl,
  showDownload = true,
}: {
  data: Blob;
  title: string;
  image: boolean;
  onDownloadUrl?: (url: string) => void;
  showDownload?: boolean;
}) {
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    const objectUrl = URL.createObjectURL(data);
    setUrl(objectUrl);
    onDownloadUrl?.(objectUrl);
    return () => URL.revokeObjectURL(objectUrl);
  }, [data, onDownloadUrl]);
  return url ? (
    <div className={styles.imagePreviewWrap}>
      {image ? (
        <img className={styles.imagePreview} src={url} alt={title} />
      ) : (
        <UnsupportedAttachmentPreview
          name={title}
          mimeType={data.type}
          size={data.size}
        />
      )}
      {showDownload && (
        <a href={url} download={title} aria-label={`Download ${title}`}>
          <DownloadIcon />
        </a>
      )}
    </div>
  ) : null;
}

// 【補足】ファイルプレビューの振り分け役（このファイル内の各プレビューの入口）。判定順:
// 1. Word（docx）→ DocxPreview / 2. Excel → SpreadsheetPreview（壊れていればエラー＋ダウンロード）
// 3. 既に Blob（previewData）がある → AttachmentBlobPreview / 4. PDF → WorkspacePdfPreview
// 5. previewKind（未指定なら拡張子から推定）に応じて HTML / Markdown / 画像 / ソース（CodeMirror）
// artifactVersion はファイル内容の版を表すキーで、変わると各プレビューが読み込み直す。
function WorkspaceFilePreview({
  workspacePath,
  artifactVersion,
  workspaceActions,
  previewContent,
  previewSizeBytes,
  previewData,
  previewMimeType,
  imageMimeType,
  previewKind,
  previewOnly,
  onLoadError,
  sourceRenderer,
  downloadName,
}: {
  sourceRenderer?: (content: string) => ReactNode;
  downloadName?: string;
  workspacePath: string;
  artifactVersion?: string;
  workspaceActions: ArtifactWorkspaceActions;
  previewContent?: string;
  previewSizeBytes?: number;
  previewData?: Blob;
  previewMimeType?: string;
  imageMimeType?: string;
  previewKind?: 'html' | 'markdown' | 'image' | 'source';
  previewOnly?: boolean;
  onLoadError?: (error: string) => void;
}) {
  const { t } = useI18n();
  if (isDocxFile(workspacePath, previewMimeType || previewData?.type)) {
    return (
      <DocxPreview
        workspacePath={workspacePath}
        workspaceActions={workspaceActions}
        data={previewData}
        artifactVersion={artifactVersion}
        downloadName={downloadName}
      />
    );
  }
  if (isExcelFile(workspacePath, previewMimeType || previewData?.type)) {
    return (
      <ErrorBoundary
        resetKeys={[
          workspacePath,
          workspaceActions,
          previewData,
          artifactVersion,
        ]}
        fallback={
          <div>
            <div role="alert" className={styles.previewError}>
              {t('excel.invalid')}
            </div>
            {previewData ? (
              <SourceBlobPreview
                data={previewData}
                title={workspacePath.split(/[/\\]/).pop()!}
                image={false}
              />
            ) : workspaceActions ? (
              <DownloadableWorkspaceArtifact
                key={workspacePath}
                artifact={{
                  workspacePath,
                  kind: 'document',
                  mimeType: previewMimeType,
                  status: 'available',
                }}
                workspaceActions={workspaceActions}
              />
            ) : null}
          </div>
        }
      >
        <Suspense
          fallback={
            <div className={styles.empty} role="status">
              {t('common.loading')}
            </div>
          }
        >
          <SpreadsheetPreview
            workspacePath={workspacePath}
            workspaceActions={workspaceActions}
            data={previewData}
            artifactVersion={artifactVersion}
          />
        </Suspense>
      </ErrorBoundary>
    );
  }
  if (previewData) {
    return (
      <AttachmentBlobPreview
        workspacePath={workspacePath}
        workspaceActions={workspaceActions}
        data={previewData}
        mimeType={previewMimeType}
        previewKind={previewKind}
        onLoadError={onLoadError}
      />
    );
  }
  if (isPdfArtifact({ workspacePath, mimeType: previewMimeType })) {
    return (
      <WorkspacePdfPreview
        workspacePath={workspacePath}
        artifactVersion={artifactVersion}
        workspaceActions={workspaceActions}
        onLoadError={onLoadError}
      />
    );
  }
  const path = workspacePath.toLowerCase();
  const resolvedImageMimeType =
    imageMimeType ?? getImageMimeTypeFromPath(workspacePath);
  const resolvedPreviewKind =
    previewKind ??
    (path.endsWith('.html') || path.endsWith('.htm')
      ? 'html'
      : path.endsWith('.md') || path.endsWith('.markdown')
        ? 'markdown'
        : resolvedImageMimeType
          ? 'image'
          : 'source');
  if (resolvedPreviewKind === 'html') {
    return (
      <HtmlArtifactPreview
        workspacePath={workspacePath}
        artifactVersion={artifactVersion}
        workspaceActions={workspaceActions}
        previewContent={previewContent}
        previewSizeBytes={previewSizeBytes}
        previewOnly={previewOnly}
        onLoadError={onLoadError}
      />
    );
  }
  if (resolvedPreviewKind === 'markdown') {
    return (
      <MarkdownArtifactPreview
        workspacePath={workspacePath}
        artifactVersion={artifactVersion}
        workspaceActions={workspaceActions}
        previewContent={previewContent}
        previewSizeBytes={previewSizeBytes}
        previewOnly={previewOnly}
        onLoadError={onLoadError}
      />
    );
  }
  if (resolvedPreviewKind === 'image' && resolvedImageMimeType) {
    return (
      <ImageArtifactPreview
        workspacePath={workspacePath}
        artifactVersion={artifactVersion}
        workspaceActions={workspaceActions}
        mimeType={resolvedImageMimeType}
        onLoadError={onLoadError}
      />
    );
  }
  return (
    <FileArtifactPreview
      sourceRenderer={sourceRenderer}
      workspacePath={workspacePath}
      artifactVersion={artifactVersion}
      workspaceActions={workspaceActions}
      previewContent={previewContent}
      previewOnly={previewOnly}
      onLoadError={onLoadError}
    />
  );
}

// 【補足】メモリ上の Blob（添付ファイル等）のプレビュー。MIME タイプのパラメータ（; charset=...）を除いて正規化し、
// PDF → PdfAttachmentPreview、テキストとして扱えない → 非対応表示、テキスト → TextAttachmentPreview に振り分ける。
function AttachmentBlobPreview({
  workspacePath,
  workspaceActions,
  data,
  mimeType,
  previewKind,
  onLoadError,
}: {
  workspacePath: string;
  workspaceActions: ArtifactWorkspaceActions;
  data: Blob;
  mimeType?: string;
  previewKind?: 'html' | 'markdown' | 'image' | 'source';
  onLoadError?: (error: string) => void;
}) {
  const resolvedMimeType = (mimeType || data.type || 'application/octet-stream')
    .split(';', 1)[0]!
    .trim()
    .toLowerCase();
  if (isPdfArtifact({ workspacePath, mimeType: resolvedMimeType })) {
    return (
      <PdfAttachmentPreview
        data={data}
        mimeType="application/pdf"
        title={workspacePath}
      />
    );
  }
  if (!normalizeTextMediaType(resolvedMimeType, workspacePath)) {
    return (
      <UnsupportedAttachmentPreview
        name={workspacePath}
        mimeType={resolvedMimeType}
        size={data.size}
      />
    );
  }
  return (
    <TextAttachmentPreview
      workspacePath={workspacePath}
      workspaceActions={workspaceActions}
      data={data}
      previewKind={previewKind}
      onLoadError={onLoadError}
    />
  );
}

// 【補足】FileReader で Blob をテキストとして非同期に読み、読めたら previewOnly（ワークスペースから
// 読み直さない）で WorkspaceFilePreview に渡す。アンマウント時に読み込み中なら abort() する。
function TextAttachmentPreview({
  workspacePath,
  workspaceActions,
  data,
  previewKind,
  onLoadError,
}: {
  workspacePath: string;
  workspaceActions: ArtifactWorkspaceActions;
  data: Blob;
  previewKind?: 'html' | 'markdown' | 'image' | 'source';
  onLoadError?: (error: string) => void;
}) {
  const { t } = useI18n();
  const [content, setContent] = useState<string>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    const reader = new FileReader();
    setContent(undefined);
    setError(undefined);
    reader.onload = () => setContent(String(reader.result ?? ''));
    reader.onerror = () => {
      const message = t('attachment.readFailed');
      setError(message);
      onLoadError?.(message);
    };
    reader.readAsText(data);
    return () => {
      if (reader.readyState === FileReader.LOADING) reader.abort();
    };
  }, [data, onLoadError, t]);
  if (error) return <div className={styles.previewError}>{error}</div>;
  if (content === undefined) {
    return <div className={styles.empty}>{t('attachment.loadingFile')}</div>;
  }
  return (
    <WorkspaceFilePreview
      workspacePath={workspacePath}
      workspaceActions={workspaceActions}
      previewContent={content}
      previewSizeBytes={data.size}
      previewOnly
      previewKind={previewKind}
    />
  );
}

// 【補足】ワークスペース上の PDF のプレビュー。
// 1. まず stat でサイズを確認。4 MiB 以上かつ上限（MAX_WORKSPACE_FILE_BLOB_BYTES）以下なら
//    範囲読み込み版（WorkspacePdfRangePreview。PDF.js の PDFDataRangeTransport で必要な
//    バイト範囲だけを読む）を使う。
// 2. それ以外、またはユーザーが「全体を開く」を選んだ場合は全体を Blob として読み、
//    ブラウザ内蔵の PDF ビューア（PdfAttachmentPreview）で表示する。
// request オブジェクト（パス・actions・版・試行回数）を useMemo で作り、結果に紐づけて保持する。
// 結果の request が現在の request と同一のときだけ表示に使うことで、古い読み込み結果を無視する。
function WorkspacePdfPreview({
  workspacePath,
  artifactVersion,
  workspaceActions,
  onLoadError,
}: {
  workspacePath: string;
  artifactVersion?: string;
  workspaceActions: ArtifactWorkspaceActions;
  onLoadError?: (error: string) => void;
}) {
  const { t } = useI18n();
  const [attempt, setAttempt] = useState(0);
  const request = useMemo(
    () => ({ workspacePath, workspaceActions, artifactVersion, attempt }),
    [workspacePath, workspaceActions, artifactVersion, attempt],
  );
  const [fullPreviewRequest, setFullPreviewRequest] =
    useState<typeof request>();
  const [result, setResult] = useState<
    { request: typeof request } & (
      | { kind: 'range'; initialStat: DaemonFileStat }
      | { kind: 'native'; data: Blob }
      | { kind: 'error'; message: string }
    )
  >();
  const fullPreviewRequested = fullPreviewRequest === request;
  useEffect(() => {
    let cancelled = false;
    setResult(undefined);
    const { workspacePath, workspaceActions } = request;
    const load = async () => {
      const initialStat = await workspaceActions.stat(workspacePath);
      if (cancelled) return;
      if (
        !fullPreviewRequested &&
        initialStat.type === 'file' &&
        initialStat.sizeBytes >= MIN_PDF_RANGE_PREVIEW_BYTES &&
        initialStat.sizeBytes <= MAX_WORKSPACE_FILE_BLOB_BYTES
      ) {
        setResult({ request, kind: 'range', initialStat });
        return;
      }
      const data = await readWorkspaceFileAsBlob(
        workspaceActions.readFileBytes,
        workspacePath,
        'application/pdf',
        {
          statFile: workspaceActions.stat,
          initialStat,
          isCancelled: () => cancelled,
        },
      );
      if (!cancelled) setResult({ request, kind: 'native', data });
    };
    void load().catch((err: unknown) => {
      if (cancelled) return;
      const message = extractErrorDetail(err);
      setResult({ request, kind: 'error', message });
      onLoadError?.(message);
    });
    return () => {
      cancelled = true;
    };
  }, [request, fullPreviewRequested, onLoadError]);
  const preview = result?.request === request ? result : undefined;
  if (preview?.kind === 'error') {
    return (
      <div className={styles.empty}>
        <div role="alert" className={styles.previewError}>
          {preview.message}
        </div>
        <Button onClick={() => setAttempt((value) => value + 1)}>
          {t('common.retry')}
        </Button>
      </div>
    );
  }
  const loading = (
    <div className={styles.empty} role="status">
      {t('attachment.loadingPreview')}
    </div>
  );
  if (preview?.kind === 'range' && !fullPreviewRequested) {
    const openFull = () => setFullPreviewRequest(request);
    return (
      <ErrorBoundary
        label="workspace PDF preview"
        fallback={(error) => (
          <div className={styles.empty}>
            <div role="alert" className={styles.previewError}>
              {t('artifact.previewFailed', {
                message: extractErrorDetail(error),
              })}
            </div>
            <Button onClick={openFull}>{t('pdf.openFull')}</Button>
          </div>
        )}
      >
        <Suspense fallback={loading}>
          <WorkspacePdfRangePreview
            workspacePath={workspacePath}
            workspaceActions={workspaceActions}
            initialStat={preview.initialStat}
            onOpenFull={openFull}
          />
        </Suspense>
      </ErrorBoundary>
    );
  }
  return preview?.kind === 'native' ? (
    <PdfAttachmentPreview
      data={preview.data}
      mimeType="application/pdf"
      title={workspacePath}
    />
  ) : (
    loading
  );
}

// 【補足】PDF Blob を object URL にして iframe で表示する（ブラウザ内蔵ビューア）。
// MIME タイプが違う Blob は application/pdf で包み直す。navigator.pdfViewerEnabled が false の
// ブラウザ（内蔵ビューア無効）では「プレビュー非対応」と表示し、ダウンロードのみ提供する。
function PdfAttachmentPreview({
  data,
  mimeType,
  title,
}: {
  data: Blob;
  mimeType: string;
  title: string;
}) {
  const { t } = useI18n();
  const [src, setSrc] = useState<string>();
  useEffect(() => {
    const objectUrl = URL.createObjectURL(
      data.type === mimeType ? data : new Blob([data], { type: mimeType }),
    );
    setSrc(objectUrl);
    return () => URL.revokeObjectURL(objectUrl);
  }, [data, mimeType]);
  return src ? (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex justify-end border-b border-border p-1">
        <Button variant="ghost" size="sm" asChild>
          <a
            href={src}
            download={fileName(title)}
            aria-label={`Download ${fileName(title)}`}
          >
            <DownloadIcon aria-hidden="true" />
            {t('common.download')}
          </a>
        </Button>
      </div>
      {navigator.pdfViewerEnabled === false ? (
        <div className={styles.empty}>{t('attachment.previewUnsupported')}</div>
      ) : (
        <iframe
          className={`${styles.pdfAttachmentPreview} min-h-0 flex-1`}
          src={src}
          title={`Preview ${title}`}
        />
      )}
    </div>
  ) : (
    <div className={styles.empty}>{t('attachment.loadingPreview')}</div>
  );
}

// 【補足】プレビューできない形式の表示（アイコン・MIME タイプ・サイズのみ）。
function UnsupportedAttachmentPreview({
  name,
  mimeType,
  size,
}: {
  name: string;
  mimeType: string;
  size: number;
}) {
  const { t } = useI18n();
  return (
    <div className={styles.unsupportedAttachmentPreview}>
      <FileTypeIcon name={name} mimeType={mimeType} aria-hidden="true" />
      <div>{t('attachment.previewUnsupported')}</div>
      <div className={styles.unsupportedAttachmentMeta}>
        {mimeType} · {formatArtifactSize(size)}
      </div>
    </div>
  );
}

// 【補足】ワークスペース上の画像を readWorkspaceFileAsBlob（チャンク分割でバイト列を取得）で読み、
// object URL にして <img> 表示する。artifactVersion が変わると読み直し、古い URL は解放する。
function ImageArtifactPreview({
  workspacePath,
  artifactVersion,
  workspaceActions,
  mimeType,
  onLoadError,
}: {
  workspacePath: string;
  artifactVersion?: string;
  workspaceActions: ArtifactWorkspaceActions;
  mimeType: string;
  onLoadError?: (error: string) => void;
}) {
  const [src, setSrc] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    let objectUrl: string | undefined;
    setSrc(null);
    setError(null);
    readWorkspaceFileAsBlob(
      (filePath, opts) => workspaceActions.readFileBytes(filePath, opts),
      workspacePath,
      mimeType,
      {
        statFile: (filePath) => workspaceActions.stat(filePath),
        isCancelled: () => cancelled,
      },
    )
      .then((blob) => {
        if (cancelled) return;
        objectUrl = URL.createObjectURL(blob);
        setSrc(objectUrl);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        const message = err instanceof Error ? err.message : String(err);
        setError(message);
        onLoadError?.(message);
      });
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [artifactVersion, mimeType, onLoadError, workspaceActions, workspacePath]);

  return (
    <div className={styles.imagePreviewWrap}>
      {src ? (
        <>
          <img
            className={styles.imagePreview}
            src={src}
            alt={fileName(workspacePath)}
          />
          <a
            className={styles.imageDownloadButton}
            href={src}
            download={fileName(workspacePath)}
            aria-label={`Download ${fileName(workspacePath)}`}
            title="Download"
          >
            <DownloadIcon size={16} strokeWidth={1.8} />
          </a>
        </>
      ) : !error ? (
        <div className={styles.empty}>Loading image...</div>
      ) : null}
      {error && <div className={styles.previewError}>{error}</div>}
    </div>
  );
}

// 【補足】テキストファイルの内容を取得するカスタムフック（use で始まる関数は React のフック規約）。
// 手順:
// 1. previewContent があればまずそれを表示。previewOnly ならワークスペースから読まずに終了。
// 2. stat でディレクトリでないこと・サイズ上限（maxPreviewBytes）以内であることを確認。
// 3. readWorkspaceFile で先頭 256 KiB を読む。
// 4. 切り詰められていた（truncated）場合は readWorkspaceFileAsBlob で全体を読み直し、
//    ファイルのエンコーディングで TextDecoder によりデコードする。
// cancelled フラグで、依存値が変わった後やアンマウント後に届いた結果を捨てる。
function useWorkspaceFileContent({
  workspacePath,
  artifactVersion,
  workspaceActions,
  previewContent,
  previewOnly,
  onLoadError,
  maxPreviewBytes,
}: {
  workspacePath: string;
  artifactVersion?: string;
  workspaceActions: ArtifactWorkspaceActions;
  previewContent?: string;
  previewOnly?: boolean;
  onLoadError?: (error: string) => void;
  maxPreviewBytes?: number;
}) {
  const { t } = useI18n();
  const [content, setContent] = useState<string | null>(previewContent ?? null);
  const [sizeBytes, setSizeBytes] = useState<number>();
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setContent(previewContent ?? null);
    setError(null);
    setSizeBytes(undefined);
    if (previewOnly) return undefined;
    workspaceActions
      .stat(workspacePath)
      .then((stat) => {
        if (cancelled) return;
        if (stat.type === 'directory') {
          throw new Error('Directories cannot be opened as artifacts.');
        }
        if (maxPreviewBytes !== undefined && stat.sizeBytes > maxPreviewBytes)
          throw new Error(t('files.sourceTooLarge'));
        return workspaceActions.readWorkspaceFile(workspacePath, {
          maxBytes: 256 * 1024,
        });
      })
      .then(async (file) => {
        if (cancelled || !file || !file.truncated) return file;
        const blob = await readWorkspaceFileAsBlob(
          (filePath, opts) => workspaceActions.readFileBytes(filePath, opts),
          workspacePath,
          'application/octet-stream',
          {
            statFile: (filePath) => workspaceActions.stat(filePath),
            isCancelled: () => cancelled,
            maxBytes: maxPreviewBytes,
          },
        );
        return {
          sizeBytes: blob.size,
          content: new TextDecoder(file.encoding || 'utf-8').decode(
            await blob.arrayBuffer(),
          ),
        };
      })
      .then((file) => {
        if (cancelled || !file) return;
        setSizeBytes(file.sizeBytes);
        setContent(file.content);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        const message = err instanceof Error ? err.message : String(err);
        setError(message);
        onLoadError?.(message);
      });
    return () => {
      cancelled = true;
    };
  }, [
    artifactVersion,
    previewContent,
    previewOnly,
    onLoadError,
    workspaceActions,
    workspacePath,
    maxPreviewBytes,
    t,
  ]);

  return { content, error, sizeBytes };
}

// 【補足】HTML ファイルのプレビュー。内容を取得し、大きい文書なら LargeDocumentPreview 経由で
// 「ソース表示を既定、必要なら全体をレンダリング」に切り替える。レンダリングは RenderedHtmlPreview。
function HtmlArtifactPreview({
  workspacePath,
  artifactVersion,
  workspaceActions,
  previewContent,
  previewSizeBytes,
  previewOnly,
  onLoadError,
}: {
  workspacePath: string;
  artifactVersion?: string;
  workspaceActions: ArtifactWorkspaceActions;
  previewContent?: string;
  previewSizeBytes?: number;
  previewOnly?: boolean;
  onLoadError?: (error: string) => void;
}) {
  const { content, error, sizeBytes } = useWorkspaceFileContent({
    workspacePath,
    artifactVersion,
    workspaceActions,
    previewContent,
    previewOnly,
    onLoadError,
  });

  return (
    <div className={styles.htmlPreviewWrap}>
      {content === null ? (
        !error && <div className={styles.empty}>Loading preview...</div>
      ) : (
        <LargeDocumentPreview
          content={content}
          sizeBytes={sizeBytes ?? previewSizeBytes}
          workspacePath={workspacePath}
          workspaceActions={workspaceActions}
        >
          {() => (
            <RenderedHtmlPreview
              content={content}
              workspacePath={workspacePath}
            />
          )}
        </LargeDocumentPreview>
      )}
      {error && <div className={styles.previewError}>{error}</div>}
    </div>
  );
}

// 【補足】HTML を安全に描画する。loadArtifactPreviewDocument（artifactUtils.ts）が CSP 付きの
// ラッパー文書を生成し、それを iframe の srcDoc に入れる。
// セキュリティ: sandbox="allow-scripts" のみ許可（allow-same-origin が無いので、iframe 内のスクリプトは
// 親ページの Cookie/DOM/ストレージにアクセスできない）。referrerPolicy="no-referrer" でリファラも送らない。
// AbortController で、内容が変わった・アンマウントされた場合に進行中の生成結果を破棄する。
function RenderedHtmlPreview({
  content,
  workspacePath,
}: {
  content: string;
  workspacePath: string;
}) {
  const title = `Preview ${workspacePath}`;
  const { t } = useI18n();
  const [document, setDocument] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    setDocument(null);
    setError(null);
    void loadArtifactPreviewDocument(content, title, controller.signal).then(
      (document) => {
        if (!controller.signal.aborted) setDocument(document);
      },
      (error: unknown) => {
        if (!controller.signal.aborted) setError(extractErrorDetail(error));
      },
    );
    return () => controller.abort();
  }, [content, title]);
  if (error)
    return (
      <div className={styles.previewError}>
        {t('artifact.previewFailed', { message: error })}
      </div>
    );
  if (document === null)
    return <div className={styles.empty}>{t('attachment.loadingPreview')}</div>;
  return (
    <iframe
      className={styles.htmlPreview}
      referrerPolicy="no-referrer"
      sandbox="allow-scripts"
      srcDoc={document}
      title={title}
    />
  );
}

// 【補足】ソースコード表示。sourceRenderer（ファイルブラウザから渡される Pierre プレビュー）があれば
// それで描画し、無ければ CodeMirror の読み取り専用エディタを host 要素に直接生成する。
// sourceRenderer 使用時は 4 MiB を上限とし、超えるファイルは「大きすぎる」エラーにする。
function FileArtifactPreview({
  workspacePath,
  artifactVersion,
  workspaceActions,
  previewContent,
  previewOnly,
  onLoadError,
  sourceRenderer,
}: {
  sourceRenderer?: (content: string) => ReactNode;
  workspacePath: string;
  artifactVersion?: string;
  workspaceActions: ArtifactWorkspaceActions;
  previewContent?: string;
  previewOnly?: boolean;
  onLoadError?: (error: string) => void;
}) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [renderError, setRenderError] = useState<string | null>(null);
  const { content, error } = useWorkspaceFileContent({
    workspacePath,
    artifactVersion,
    workspaceActions,
    previewContent,
    previewOnly,
    onLoadError,
    maxPreviewBytes: sourceRenderer ? 4 * 1024 * 1024 : undefined,
  });

  useEffect(() => {
    const host = hostRef.current;
    if (!host || content === null) return;
    host.replaceChildren();
    setRenderError(null);
    let view: EditorView;
    try {
      view = new EditorView({
        doc: content,
        extensions: [
          basicSetup,
          EditorView.editable.of(false),
          EditorState.readOnly.of(true),
          EditorView.lineWrapping,
        ],
        parent: host,
      });
    } catch (err) {
      setRenderError(err instanceof Error ? err.message : String(err));
      return undefined;
    }
    return () => view.destroy();
  }, [content, sourceRenderer]);

  return (
    <div className={styles.filePreviewWrap}>
      {content === null ? (
        !error && <div className={styles.empty}>Loading file...</div>
      ) : sourceRenderer ? (
        <div className={styles.codeMirrorFile}>{sourceRenderer(content)}</div>
      ) : (
        <div ref={hostRef} className={styles.codeMirrorFile} />
      )}
      {(error || renderError) && (
        <div className={styles.previewError}>{error || renderError}</div>
      )}
    </div>
  );
}

// 【補足】1 MiB を超える HTML/Markdown は、重いレンダリングを避けるため既定でソース表示にし、
// ボタンで全体レンダリング（children()）と切り替えられるようにする。小さい文書はそのまま children() を描画。
// children を「要素」ではなく「要素を返す関数（render prop）」で受け取るのは、必要になるまで生成しないため。
function LargeDocumentPreview({
  content,
  sizeBytes,
  workspacePath,
  workspaceActions,
  children,
}: {
  content: string;
  sizeBytes?: number;
  workspacePath: string;
  workspaceActions: ArtifactWorkspaceActions;
  children: () => ReactNode;
}) {
  const { t } = useI18n();
  const [renderedContent, setRenderedContent] = useState<string | null>(null);
  const large = useMemo(
    () =>
      (sizeBytes ?? new TextEncoder().encode(content).byteLength) > 1024 * 1024,
    [content, sizeBytes],
  );
  if (!large) return children();
  const rendered = renderedContent === content;
  return (
    <div className="absolute inset-3 flex min-h-0 flex-col gap-2">
      <div className="flex shrink-0 items-center gap-2 text-sm text-muted-foreground">
        <span>{t('artifact.longDocument')}</span>
        <Button
          className="ml-auto shrink-0"
          variant="outline"
          size="sm"
          onClick={() => setRenderedContent(rendered ? null : content)}
        >
          {t(rendered ? 'artifact.showSource' : 'artifact.renderFullPreview')}
        </Button>
      </div>
      <div className="relative min-h-0 flex-1 overflow-auto">
        {rendered ? (
          children()
        ) : (
          <FileArtifactPreview
            workspacePath={workspacePath}
            workspaceActions={workspaceActions}
            previewContent={content}
            previewOnly
          />
        )}
      </div>
    </div>
  );
}

// 【補足】Markdown ファイルのプレビュー。HtmlArtifactPreview と同じ流れで、描画は Markdown コンポーネント。
function MarkdownArtifactPreview({
  workspacePath,
  artifactVersion,
  workspaceActions,
  previewContent,
  previewSizeBytes,
  previewOnly,
  onLoadError,
}: {
  workspacePath: string;
  artifactVersion?: string;
  workspaceActions: ArtifactWorkspaceActions;
  previewContent?: string;
  previewSizeBytes?: number;
  previewOnly?: boolean;
  onLoadError?: (error: string) => void;
}) {
  const { content, error, sizeBytes } = useWorkspaceFileContent({
    workspacePath,
    artifactVersion,
    workspaceActions,
    previewContent,
    previewOnly,
    onLoadError,
  });

  return (
    <div className={styles.htmlPreviewWrap}>
      {content === null ? (
        !error && <div className={styles.empty}>Loading preview...</div>
      ) : (
        <LargeDocumentPreview
          content={content}
          sizeBytes={sizeBytes ?? previewSizeBytes}
          workspacePath={workspacePath}
          workspaceActions={workspaceActions}
        >
          {() => (
            <div className={styles.markdownPreviewWrap}>
              <Markdown content={content} />
            </div>
          )}
        </LargeDocumentPreview>
      )}
      {error && <div className={styles.previewError}>{error}</div>}
    </div>
  );
}

// 【補足】ラベルと値の 1 行（グリッドの 2 セル）。値が空なら何も出さない。
// metadataField は成果物メタデータの任意キーを文字列化して Field で表示する補助関数。
function Field({ label, value }: { label: string; value?: string }) {
  if (!value) return null;
  return (
    <>
      <span className={styles.fieldLabel}>{label}</span>
      <span className={styles.fieldValue}>{value}</span>
    </>
  );
}

function metadataField(
  metadata: NonNullable<DaemonSessionArtifact['metadata']>,
  key: string,
  label: string,
) {
  const value = metadata[key];
  if (value === undefined || value === null || value === '') return null;
  return <Field key={key} label={label} value={String(value)} />;
}
