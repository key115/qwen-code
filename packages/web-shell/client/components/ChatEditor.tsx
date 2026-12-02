// 【補足】このファイルの役割: Web Shell のチャット入力欄（コンポーザー / composer）本体。
// テキスト入力（デスクトップは CodeMirror、タッチ端末は素の textarea）、送信/停止ボタン、
// スラッシュコマンド（/）メニュー、@ メンション、ファイル添付・ドラッグ&ドロップ・アップロード、
// 音声入力、フォローアップ提案、そしてツールバー（承認モード、Plan、ワークフロー、モデル選択、
// 推論レベル、コンテキスト使用量リング、Git ブランチ、ワークスペース、幅切替）をまとめて描画する。
// 入力状態・送信ロジックの中核は ../hooks/useComposerCore.ts の useComposerCore() に委譲し、
// このファイルは主に UI レイアウトとツールバー/ポップオーバーの制御を担う。
// 主な利用元: ../chat-core/ChatSurface.tsx（メインチャット面）、./managed/WorkspaceBindingCreator.tsx。
// 公開する型 ComposerToolbarAction は ../App.tsx や ./ChatPane.tsx からも参照される。
import {
  ModelRefreshControl,
  ModelRefreshError,
  type ModelRefreshState,
} from './ModelRefreshControl';
import {
  forwardRef,
  memo,
  useImperativeHandle,
  useId,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type {
  CSSProperties,
  ComponentProps,
  ReactNode,
  RefObject,
  DragEvent as ReactDragEvent,
  ChangeEvent as ReactChangeEvent,
  MouseEvent as ReactMouseEvent,
  PointerEvent as ReactPointerEvent,
} from 'react';
import { Tooltip as TooltipPrimitive } from 'radix-ui';
import { useOptionalComposerWorkspace } from '../hooks/useComposerWorkspace.js';
import type { CommandInfo } from '../adapters/types';
import type { AtMentionWorkspaceActions } from '../hooks/useAtMentionSources';
import { EXECUTION_APPROVAL_MODES } from '../utils/planMode';
import type { AttachmentPreviewRequest } from '../adapters/messageTypes';
import type { UseDaemonFollowupSuggestionReturn } from '@qwen-code/web-shell/daemon-react-sdk';
import type {
  DaemonSessionGroupPresetColor,
  DaemonWorkspaceGitStatus,
  ReasoningSelection,
} from '@qwen-code/sdk/daemon';
import type { CommandDisplayCategoryOrder } from '../utils/commandDisplay';
import type {
  SkillInfo,
  SlashArgumentCompleter,
} from '../completions/slashCompletion';
import { useI18n } from '../i18n';
import type {
  DaemonReasoningControls,
  DaemonWorkflowMode,
  DaemonWorkflowModeStatus,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { useWebShellPortalRoot } from '../portalRoot';
import { useTheme } from '../themeContext';
import type {
  WebShellModelPickerContext,
  WebShellModelPickerItemContext,
  WebShellModelPickerOptions,
} from '../model-picker';
import {
  isModelPickerOverlayEvent,
  ModelPickerContent,
  useModelPickerOverlays,
} from './ModelPickerContent';
import {
  useWebShellCustomization,
  type WebShellComposerInput,
  type WebShellComposerTag,
  type WebShellComposerTagIconMap,
  type WebShellAtProvider,
  type WebShellBuiltinAtProvidersConfig,
} from '../customization';
import {
  useComposerCore,
  type ComposerSubmitMetadata,
  type EditorHandle,
  type SlashMenuState,
  getComposerTagDisplay,
  getComposerTagLabel,
  getComposerTagValue,
  getFollowupCompletion,
} from '../hooks/useComposerCore';
import { AtMentionPanel } from './AtMentionPanel';
import {
  useFileUpload,
  type FileUploadItem,
  type UseFileUploadOptions,
} from '../hooks/useFileUpload';
import { fileReferenceInsertText } from '../hooks/useAtMentionMenu';
import { AddMenu } from './composer/AddMenu';
import { computePrependSkillTransaction } from './composer/prependSkillInvocation';
import { cssUrlVar } from '../utils/cssUrlVar';
import { getShadowAwareActiveElement } from '../utils/dom';
import { POPOVER_MIN_HEIGHT, popoverTopEdge } from '../utils/popoverRoom';
import {
  isCoarsePointerDevice,
  MODEL_SHEET_QUERY,
} from '../hooks/useIsTouchComposer';
import { useIsLargeScreen } from '../hooks/useIsLargeScreen';
import {
  getComposerTagIconUrl,
  isBuiltinComposerTagIconUrl,
  isPreviewableFileComposerTag,
} from '../utils/composerTag';
import { isSafeImageSrc } from './messages/Markdown';
import { ModeIcon } from './ModeIcon';
import { getWorkflowModeControlState } from './workflow-mode-control-state';
import { planSlashSectionRows } from '../utils/slashSectionPlan';
import { getModelDisplayName } from '../utils/modelDisplay';
import { getContextUsageLevel } from '../utils/contextUsage';
import { pastedTextTitle } from '../utils/largePaste';
import type { ContextCompressionControls } from '../hooks/useContextUsageControls';
import { ContextUsagePopover } from './ContextUsagePopover';
import { UnavailableModelTooltip } from './UnavailableModelTooltip';
import type {
  WebShellUnavailableModel,
  WebShellUnavailableModelTooltipMount,
} from '../unavailableModels';
import { appendUnavailableComposerModels } from '../utils/composerModels';
import type { VoiceButtonHandle } from '../voice/VoiceButton';
import type {
  VoiceStatusRevision,
  VoiceWorkspaceTarget,
} from '../voice/voice-workspace-target';
import {
  GitBranchChipContent,
  GitBranchIndicator,
  gitBranchAriaLabel,
} from './GitBranchIndicator';
import { GitModePopover, type SessionGitIntent } from './GitModePopover';
import type { BranchPickerPreservedState } from './BranchPickerPopover';
import type { ComposerIntegrations } from './composer/composer-integrations';
import { WorkspaceIndicator } from './WorkspaceIndicator';
import {
  ArrowDownIcon,
  ArrowRightIcon,
  ArrowUpIcon,
  BlocksIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ChevronUpIcon,
  GitBranchIcon,
  PanelBottomCloseIcon,
  Settings2Icon,
  FolderClosedIcon,
  HistoryIcon,
  KeyboardIcon,
  Maximize2Icon,
  LoaderCircleIcon,
  SlashIcon,
  TextCursorInputIcon,
  UploadIcon,
  XIcon,
} from 'lucide-react';
import { FileTypeIcon } from './FileTypeIcon';
import { FileAttachmentContent } from './FileAttachmentContent';
import {
  WorkspaceSelector,
  type WorkspaceSelectorOption,
} from './WorkspaceSelector';
import {
  Popover,
  PopoverAnchor,
  PopoverContent,
  PopoverTrigger,
} from './ui/popover';
import { Drawer, DrawerContent, DrawerTitle, DrawerTrigger } from './ui/drawer';
import { Input } from './ui/input';
import { Button } from './ui/button';
import { Switch } from './ui/switch';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from './ui/dialog';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from './ui/tooltip';
import {
  filterToolbarDropdownItems,
  getToolbarExpansionBudget,
  getToolbarItemVisibilityWithHysteresis,
  resolveToolbarModelLabel,
  type ToolbarDropdownItem,
} from './toolbarDropdown';
import styles from './ChatEditor.module.css';
import popoverStyles from './GitModePopover.module.css';

// 【補足】ドロップ確認ダイアログに一覧表示するファイル行の上限（それ以上は省略表示）。
const MAX_DROP_DIALOG_ROWS = 100;

// 【補足】ツールバーに表示できる操作の識別子を列挙した文字列リテラルのユニオン型。
// Java の enum に近いが、実体は単なる文字列なので実行時コストがない。
// ホスト（App.tsx / ChatPane.tsx）は visibleToolbarActions でこの中から表示対象を選ぶ。
export type ComposerToolbarAction =
  | 'approvalMode'
  | 'plan'
  | 'workflowMode'
  | 'contextUsage'
  | 'gitBranch'
  | 'model'
  | 'commands'
  | 'files'
  | 'widthMode'
  | 'voice'
  | 'workspace'
  // Like Plan, addMenu is only shown when explicitly listed by the host.
  // Plan と同様、addMenu はホストが明示的に列挙したときだけ表示される。
  | 'addMenu';

// Dropped folders surface in `dataTransfer.files` as 0-byte Files; only the
// items API can tell them apart, and folder uploads are out of scope.
//
// 日本語
// ドロップされたフォルダは `dataTransfer.files` 上では 0 バイトの File として現れ、
// 区別できるのは items API（webkitGetAsEntry）だけ。フォルダのアップロードは対象外なので除外する。
// 【補足】ドラッグ&ドロップされた DataTransfer から「ファイルだけ」の配列を取り出す。
// items が使えない環境では files をそのまま返すフォールバックになる。
function collectDroppedFiles(dataTransfer: DataTransfer): File[] {
  const items = dataTransfer.items;
  if (!items || items.length === 0) {
    return Array.from(dataTransfer.files);
  }
  const files: File[] = [];
  for (const item of Array.from(items)) {
    if (item.kind !== 'file') continue;
    if (item.webkitGetAsEntry?.()?.isDirectory) continue;
    const file = item.getAsFile();
    if (file) files.push(file);
  }
  return files;
}

// 【補足】モバイル（タッチ）レイアウト時のコンポーザー幅区分。幅に応じて
// コンテキスト系チップ（ワークスペース/Git）の配置を切り替えるために使う。
type MobileComposerLayoutTier = 'narrow' | 'medium' | 'wide';

const MOBILE_CONTEXT_INLINE_MIN_WIDTH = 420;
const MOBILE_CONTEXT_WIDE_MIN_WIDTH = 560;

function resolveMobileLayoutTier(width: number): MobileComposerLayoutTier {
  if (width >= MOBILE_CONTEXT_WIDE_MIN_WIDTH) return 'wide';
  if (width >= MOBILE_CONTEXT_INLINE_MIN_WIDTH) return 'medium';
  return 'narrow';
}

// 【補足】visibleToolbarActions 未指定時に既定で有効なツールバー操作。
// `as const` で各要素をリテラル型に固定し、`satisfies` で「ComposerToolbarAction の配列として
// 正しいか」だけを型検査する（Java のキャストと違い、推論された狭い型はそのまま保たれる）。
// 'files' と 'addMenu' は含まれないため、ホストが明示しない限り表示されない。
const ACTIVE_TOOLBAR_ACTIONS = [
  'approvalMode',
  'plan',
  'workflowMode',
  'commands',
  'contextUsage',
  'gitBranch',
  'model',
  'widthMode',
  'voice',
  'workspace',
] as const satisfies readonly ComposerToolbarAction[];
const ACTIVE_TOOLBAR_ACTION_SET = new Set<ComposerToolbarAction>(
  ACTIVE_TOOLBAR_ACTIONS,
);

// 【補足】ChatEditor コンポーネントのプロパティ（props）。ほぼすべて任意（`?`）で、
// ホスト（ChatSurface.tsx など）が持つセッション状態・コールバックを受け取る。
// onSubmit が false を返すと送信は受理されなかった扱いになり、useComposerCore 側で
// commitAccepted()（入力欄のクリア確定）が呼ばれないため下書きが残る。
interface ChatEditorProps {
  onSubmit: (
    text: string,
    images?: import('../adapters/promptTypes').PromptImage[],
    files?: import('../adapters/promptTypes').PromptFile[],
    commitAccepted?: import('../hooks/useComposerCore').ComposerSubmitCommit,
    metadata?: ComposerSubmitMetadata,
  ) => boolean | void;
  onInputTextChange?: (text: string) => void;
  onAttachmentsChange?: (hasAttachments: boolean) => void;
  btwEnabled?: boolean;
  onCycleMode?: () => void;
  cycleModeOnTab?: boolean;
  onToggleShortcuts?: () => void;
  onCancel?: () => void;
  isRunning?: boolean;
  isPreparing?: boolean;
  /** First Esc armed a cancel — the send button shows an "Esc to stop" hint. （1 回目の Esc でキャンセルが予約された状態。送信ボタンに「Esc で停止」のヒントを出す） */
  cancelArmed?: boolean;
  disabled?: boolean;
  /** Keep the editor editable but reject every submit path. （編集は可能なまま、すべての送信経路を拒否する） */
  submitDisabled?: boolean;
  placeholderText?: string;
  commands: CommandInfo[];
  skills?: SkillInfo[];
  onSkillsOpenChange?: (open: boolean) => void;
  skillsLoading?: boolean;
  skillsLoadError?: boolean;
  skillsLoaded?: boolean;
  slashCommandCategoryOrder?: CommandDisplayCategoryOrder;
  /** Completes arguments the static subcommand trees cannot (`/send`). （静的なサブコマンド木では補完できない引数（`/send` など）を補完する関数） */
  slashArgumentCompleter?: SlashArgumentCompleter;
  autoSubmitSlashCommands?: boolean;
  queuedMessages?: string[];
  onPopQueuedMessages?: () => boolean;
  onClearQueuedMessages?: () => boolean;
  currentMode?: string;
  availableModes?: readonly string[];
  planMode?: boolean;
  modeControlsDisabled?: boolean;
  planControlsDisabled?: boolean;
  onTogglePlan?: () => void;
  sessionWorkflowEnabled?: boolean;
  currentModel?: string;
  modelControlsDisabled?: boolean;
  gitBranch?: string;
  /** Service-owned Git control in the workspace row below the composer. （コンポーザー下のワークスペース行に置く、サービス側所有の Git コントロール） */
  gitContextControl?: ReactNode;
  /** Whether the session is in a worktree (styles the git chip purple). （セッションが worktree 内か。true なら Git チップを紫にする） */
  gitWorktree?: boolean;
  /** Git working directory for worktree sessions; targets git operations. （worktree セッションの Git 作業ディレクトリ。Git 操作の対象になる） */
  gitCwd?: string;
  /** Git mode intent for the empty-state composer chip (branch/worktree selection). （空状態のコンポーザーチップで選ぶ Git モードの意図：ブランチ/worktree の選択） */
  gitModeIntent?: SessionGitIntent;
  /** Callback when the user changes the git mode intent via the composer chip popover. （チップのポップオーバーで Git モード意図を変更したときのコールバック） */
  onGitModeIntentChange?: (intent: SessionGitIntent) => void;
  /** Effective repository-relative worktree root directory (default `.qwen/worktrees`). （リポジトリ相対の実効 worktree ルート。既定は `.qwen/worktrees`） */
  gitWorktreeRoot?: string;
  /** Enriched working-tree summary (dirty / ahead-behind / stash / operation). （作業ツリーの詳細サマリ：未コミット変更 / ahead-behind / stash / 進行中操作） */
  gitStatus?: DaemonWorkspaceGitStatus;
  /** Opens the working-tree Changes dialog; makes the git chip clickable. （作業ツリーの変更ダイアログを開く。指定すると Git チップがクリック可能になる） */
  onOpenGitDiff?: () => void;
  /** Opens the commit dialog. （コミットダイアログを開く） */
  onOpenCommit?: () => void;
  /** Opens the worktree manager. （worktree 管理画面を開く） */
  onOpenWorktrees?: () => void;
  /** Opens the commit history graph. （コミット履歴グラフを開く） */
  onOpenLog?: () => void;
  /** "Create branch here" for the session's detached managed worktree. （セッションの detached な管理 worktree 上で「ここにブランチを作成」する） */
  onCreateWorktreeBranch?: (name: string) => Promise<void>;
  /** "Hand off" between the session's worktree and the local checkout. （セッションの worktree とローカルチェックアウトの間で作業を引き継ぐ） */
  onHandoff?: (to: 'local' | 'worktree') => Promise<void>;
  /** Workspace name shown in the pane composer's `workspace` toolbar chip. （ペイン用コンポーザーの `workspace` ツールバーチップに出すワークスペース名） */
  workspaceName?: string;
  /** Full workspace cwd, used as the chip's tooltip. （ワークスペースの完全な cwd。チップのツールチップに使う） */
  workspaceTitle?: string;
  /**
   * Stable per-workspace accent color for the chip, so it stays distinguishable
   * from other panes' chips even when it collapses to an icon on a narrow split.
   *
   * 日本語
   * ワークスペースごとに固定のアクセントカラー。狭い分割表示でチップがアイコンだけに
   * 縮んでも、他ペインのチップと見分けられるようにする。
   */
  workspaceColor?: DaemonSessionGroupPresetColor;
  chatWidthMode?: '1000' | 'wide';
  showChatWidthToggle?: boolean;
  visibleToolbarActions?: readonly ComposerToolbarAction[];
  liveVoicePortalContainer?: HTMLElement | null;
  /**
   * Where the composer's context chips (workspace selector, git branch) land.
   * `toolbar` (default) keeps both in the composer toolbar. `below` moves both
   * to the row directly under the composer box. `header` leaves the workspace
   * to the chat header, which shows it as a leading icon, and keeps git in the
   * toolbar.
   *
   * 日本語
   * コンポーザーのコンテキストチップ（ワークスペース選択、Git ブランチ）の配置先。
   * `toolbar`（既定）は両方をツールバーに置く。`below` は両方をコンポーザー枠の直下の行へ移す。
   * `header` はワークスペースをチャットヘッダー（先頭アイコンとして表示）に任せ、Git はツールバーに残す。
   */
  contextChipPlacement?: 'toolbar' | 'below' | 'header';
  /** Current context-window occupancy for the `contextUsage` toolbar ring. （`contextUsage` リング用の現在のコンテキストウィンドウ使用トークン数） */
  tokenCount?: number;
  contextWindow?: number;
  /** Keep Context Usage available before a restored session reports usage. （復元セッションが使用量を報告する前でもコンテキスト使用量を表示しておく） */
  contextUsageAlwaysVisible?: boolean;
  /** Explicit observation state permits zero; omission keeps legacy inference. （明示的に「観測済み」なら 0 も有効値として扱う。省略時は従来の推定ロジックのまま） */
  contextUsageKnown?: boolean;
  /** Show the context-usage breakdown, exactly like typing /context. （/context と入力したのと同じくコンテキスト使用量の内訳を表示する） */
  onShowContextUsage?: () => void;
  onOpenContextUsage?: () => void;
  contextUsageControls?: ContextCompressionControls;
  modelRefresh?: ModelRefreshState;
  modelPickerScope?: Pick<
    WebShellModelPickerContext,
    'sessionId' | 'workspaceId' | 'workspaceCwd' | 'daemonBaseUrl'
  >;
  availableModels?: Array<{ id: string; label?: string }>;
  unavailableModels?: readonly WebShellUnavailableModel[];
  mountUnavailableModelTooltip?: WebShellUnavailableModelTooltipMount;
  onSelectMode?: (mode: string) => void;
  onSelectModel?: (model: string) => void;
  workflowMode?: DaemonWorkflowMode;
  workflowModeStatus?: DaemonWorkflowModeStatus;
  workflowModePending?: boolean;
  onWorkflowModeChange?: (requested: boolean) => void;
  reasoning?: DaemonReasoningControls;
  onSelectReasoningEffort?: (
    value: ReasoningSelection,
    source?: 'toggle',
  ) => Promise<void> | void;
  workspaces?: WorkspaceSelectorOption[];
  selectedWorkspaceCwd?: string;
  workspaceSelectionDisabled?: boolean;
  workspaceSelectorAlwaysVisible?: boolean;
  workspaceMenuItems?: ReactNode;
  onSelectWorkspace?: (workspaceCwd: string | undefined) => void;
  /** Host-aware variant; see WorkspaceSelector. （ホストを考慮する版。WorkspaceSelector を参照） */
  onSelectHostedWorkspace?: (
    hostOrigin: string,
    workspaceCwd: string | undefined,
  ) => void;
  scratchWorkspaceSupported?: boolean;
  existingFolderWorkspaceSupported?: boolean;
  standaloneTargetSupported?: boolean;
  selectedStandaloneTarget?: boolean;
  onSelectStandaloneTarget?: () => void;
  workspaceMutationBusy?: boolean;
  onCreateScratchWorkspace?: () => void;
  onOpenExistingWorkspace?: () => void;
  atWorkspaceCwd?: string;
  composerScopeKey?: string;
  disableLegacyHistoryFallback?: boolean;
  shellModeEnabled?: boolean;
  workspaceFeaturesEnabled?: boolean;
  fileReferenceActions?: AtMentionWorkspaceActions;
  fileUploadTarget?: UseFileUploadOptions & {
    createReference(path: string): WebShellComposerTag;
  };
  persistFileReferences?: boolean;
  attachmentsEnabled?: boolean;
  onChatWidthModeChange?: (mode: '1000' | 'wide') => void;
  onFocusFooter?: () => boolean;
  dialogOpen?: boolean;
  followupState?: UseDaemonFollowupSuggestionReturn['followupState'];
  onAcceptFollowup?: UseDaemonFollowupSuggestionReturn['onAcceptFollowup'];
  onDismissFollowup?: UseDaemonFollowupSuggestionReturn['onDismissFollowup'];
  sessionId?: string;
  sessionName?: string;
  composerInput?: WebShellComposerInput;
  composerInputVersion?: number;
  builtinAtProviders?: WebShellBuiltinAtProvidersConfig;
  atProviders?: readonly WebShellAtProvider[];
  composerTagIcons?: WebShellComposerTagIconMap;
  voiceTarget?: VoiceWorkspaceTarget;
  voiceStatusRevision?: VoiceStatusRevision;
  composerIntegrations?: ComposerIntegrations;
  onImageIngestionNotice?: (tone: 'warning' | 'error', message: string) => void;
  /** Click a pasted image in the composer to preview it in the right panel. （コンポーザー内の貼り付け画像をクリックすると右パネルでプレビューする） */
  onImagePreview?: (src: string, alt?: string) => void;
  onAttachmentPreview?: (file: AttachmentPreviewRequest) => void;
  compactOverlays?: boolean;
}

// 【補足】CodeMirror（デスクトップ用エディタ）に渡すテーマ定義。キーは CodeMirror の
// クラスセレクタ（`&` はエディタのルート要素）。色はすべて CSS 変数経由にして、
// Web Shell のテーマ（ライト/ダーク）やホスト側のカスタマイズに追従させている。
// useComposerCore() に editorTheme として渡され、EditorView.theme() で適用される。
const CHAT_EDITOR_THEME = {
  '&': {
    fontSize: '14px',
    background: 'transparent',
    border: 'none',
  },
  '&.cm-focused': {
    outline: 'none',
  },
  '.cm-scroller': {
    maxHeight: 'var(--chat-editor-input-max-height, 300px)',
    overflowX: 'hidden',
    overflowY: 'auto',
  },
  '.cm-content': {
    padding: '0',
    fontFamily: 'var(--font-sans, system-ui, sans-serif)',
    color: 'var(--chat-editor-text-primary, #e0e0e0)',
    caretColor: 'var(--chat-editor-accent-color, #4a9eff)',
    fontSize: '14px',
    lineHeight: '1.6',
  },
  '.cm-line': {
    padding: '0',
  },
  '.cm-placeholder': {
    color: 'var(--chat-editor-text-dimmed, #666)',
  },
  '.cm-followup-ghost': {
    color: 'var(--chat-editor-text-dimmed, #666)',
    opacity: '0.72',
    pointerEvents: 'none',
    userSelect: 'none',
  },
  '.cm-selectionBackground, &.cm-focused .cm-selectionBackground': {
    backgroundColor: 'var(--chat-editor-selection-bg) !important',
  },
  '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground': {
    backgroundColor: 'var(--chat-editor-selection-bg) !important',
  },
  '&.cm-focused .cm-content ::selection': {
    backgroundColor: 'var(--chat-editor-selection-bg)',
    color: 'var(--chat-editor-selection-color)',
  },
  '.cm-content ::selection': {
    backgroundColor: 'var(--chat-editor-selection-bg)',
    color: 'var(--chat-editor-selection-color)',
  },
  '.cm-cursor': {
    borderLeftColor: 'var(--chat-editor-accent-color, #4a9eff)',
    borderLeftWidth: '2px',
  },
};

// 【補足】添付ファイルのバイト数を B / KB / MB の表示文字列に整形する。
function formatAttachmentSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

// 【補足】入力欄の上部に並ぶ「タグ」（@ファイル参照やホスト定義タグなど）1 個分の表示。
// onActivate があればクリック/Enter/Space で起動でき（プレビュー等）、onRemove があれば × ボタンを出す。
// tooltip が null/undefined 以外ならツールチップ（Radix Tooltip）で包む。
function TopComposerTag({
  tag,
  content,
  tooltip,
  onActivate,
  onRemove,
}: {
  tag: WebShellComposerTag;
  content: ReactNode;
  tooltip: ReactNode | null | undefined;
  onActivate?: (anchorRect: DOMRectReadOnly) => void;
  onRemove?: () => void;
}) {
  const anchorRef = useRef<HTMLSpanElement>(null);
  const portalRoot = useWebShellPortalRoot();
  const hasTooltip = tooltip !== undefined && tooltip !== null;
  const tagContent = (
    <span
      className={styles.tagContent}
      data-web-shell-composer-tag-trigger
      role={onActivate ? 'button' : undefined}
      tabIndex={onActivate || hasTooltip ? 0 : undefined}
      onClick={(event) => {
        if (!onActivate) return;
        event.stopPropagation();
        onActivate(
          anchorRef.current?.getBoundingClientRect() ??
            event.currentTarget.getBoundingClientRect(),
        );
      }}
      onKeyDown={(event) => {
        if (!onActivate) return;
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        onActivate(
          anchorRef.current?.getBoundingClientRect() ??
            event.currentTarget.getBoundingClientRect(),
        );
      }}
    >
      {content}
    </span>
  );
  const tagElement = (
    <span
      ref={anchorRef}
      className={`${styles.tag}${isPreviewableFileComposerTag(tag) ? ` ${styles.fileTag}` : ''}`}
      data-web-shell-composer-tag
    >
      {hasTooltip ? (
        <TooltipPrimitive.Trigger asChild>
          {tagContent}
        </TooltipPrimitive.Trigger>
      ) : (
        tagContent
      )}
      {onRemove && (
        <button
          type="button"
          className={styles.tagRemove}
          aria-label={`Remove ${getComposerTagDisplay(tag)}`}
          onMouseDown={(event) => event.preventDefault()}
          onClick={(event) => {
            event.stopPropagation();
            onRemove();
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter' || event.key === ' ') {
              event.stopPropagation();
              return;
            }
            if (event.key !== 'Backspace' && event.key !== 'Delete') return;
            event.preventDefault();
            event.stopPropagation();
            onRemove();
          }}
        >
          ×
        </button>
      )}
    </span>
  );

  if (!hasTooltip) return tagElement;

  return (
    <TooltipPrimitive.Root disableHoverableContent={false}>
      {tagElement}
      <TooltipPrimitive.Portal container={portalRoot ?? undefined}>
        <TooltipPrimitive.Content
          className={styles.tagTooltip}
          data-web-shell-composer-tag-tooltip
          sideOffset={6}
          collisionPadding={8}
          avoidCollisions
        >
          {tooltip}
        </TooltipPrimitive.Content>
      </TooltipPrimitive.Portal>
    </TooltipPrimitive.Root>
  );
}

function SendIcon() {
  return (
    <svg
      className={styles.sendIcon}
      viewBox="0 0 20 20"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
    >
      <path
        d="M10 15.5v-11M5.5 9 10 4.5 14.5 9"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function StopIcon() {
  return <span className={styles.stopIcon} aria-hidden="true" />;
}

function LoadingIcon() {
  return <span className={styles.loadingIcon} aria-hidden="true" />;
}

// 【補足】入力欄のフォーカス・キー入力に応じて枠を光らせる「グロー」演出を DOM に直接取り付ける。
// React の state を使わず CSS カスタムプロパティ（--dac-glow-on / --dac-glow-pulse）を
// requestAnimationFrame で毎フレーム書き換えることで、再レンダリングを起こさずにアニメーションする。
//   - focus: グローを 220ms のイーズアウトで 1 へ、blur: 0 へ
//   - keydown: パルスを 1 にし、100ms 後から 300ms かけて 0 へ減衰。650ms 入力が無ければ data-dac-typing を外す
// 戻り値はクリーンアップ関数（リスナー解除・タイマー/rAF キャンセル）で、useEffect の戻り値として使う想定。
function attachComposerGlow(glowRootEl: HTMLElement, inputEl: HTMLElement) {
  let glowRaf: number | undefined;
  let pulseRaf: number | undefined;
  let pulseDecayTimer: number | undefined;
  let typingTimer: number | undefined;
  let glowCurrent = 0;
  let pulseCurrent = 0;

  const apply = (on: number, pulse: number) => {
    glowRootEl.style.setProperty('--dac-glow-on', on.toFixed(4));
    glowRootEl.style.setProperty('--dac-glow-pulse', pulse.toFixed(4));
  };

  const animateGlow = (target: number) => {
    if (glowRaf !== undefined) window.cancelAnimationFrame(glowRaf);
    const start = glowCurrent;
    const diff = target - start;
    if (Math.abs(diff) < 0.001) {
      glowCurrent = target;
      apply(target, pulseCurrent);
      return;
    }
    const t0 = performance.now();
    const tick = (now: number) => {
      const t = Math.min((now - t0) / 220, 1);
      glowCurrent = start + diff * (1 - (1 - t) ** 2);
      apply(glowCurrent, pulseCurrent);
      glowRaf = t < 1 ? window.requestAnimationFrame(tick) : undefined;
    };
    glowRaf = window.requestAnimationFrame(tick);
  };

  const animatePulseDecay = () => {
    if (pulseRaf !== undefined) window.cancelAnimationFrame(pulseRaf);
    const start = pulseCurrent;
    const t0 = performance.now();
    const tick = (now: number) => {
      const t = Math.min((now - t0) / 300, 1);
      pulseCurrent = start * (1 - t);
      apply(glowCurrent, pulseCurrent);
      pulseRaf = t < 1 ? window.requestAnimationFrame(tick) : undefined;
    };
    pulseRaf = window.requestAnimationFrame(tick);
  };

  const setTyping = (on: boolean) => {
    if (on) glowRootEl.setAttribute('data-dac-typing', '');
    else glowRootEl.removeAttribute('data-dac-typing');
  };

  const onFocus = () => animateGlow(1);
  const onBlur = () => {
    animateGlow(0);
    setTyping(false);
    if (typingTimer !== undefined) window.clearTimeout(typingTimer);
  };
  const onKeydown = () => {
    if (pulseRaf !== undefined) window.cancelAnimationFrame(pulseRaf);
    if (pulseDecayTimer !== undefined) window.clearTimeout(pulseDecayTimer);
    pulseCurrent = 1;
    apply(glowCurrent, 1);
    pulseDecayTimer = window.setTimeout(animatePulseDecay, 100);
    setTyping(true);
    if (typingTimer !== undefined) window.clearTimeout(typingTimer);
    typingTimer = window.setTimeout(() => setTyping(false), 650);
  };

  inputEl.addEventListener('focus', onFocus);
  inputEl.addEventListener('blur', onBlur);
  inputEl.addEventListener('keydown', onKeydown);
  if (document.activeElement === inputEl) animateGlow(1);

  return () => {
    if (glowRaf !== undefined) window.cancelAnimationFrame(glowRaf);
    if (pulseRaf !== undefined) window.cancelAnimationFrame(pulseRaf);
    if (pulseDecayTimer !== undefined) window.clearTimeout(pulseDecayTimer);
    if (typingTimer !== undefined) window.clearTimeout(typingTimer);
    inputEl.removeEventListener('focus', onFocus);
    inputEl.removeEventListener('blur', onBlur);
    inputEl.removeEventListener('keydown', onKeydown);
    apply(0, 0);
    setTyping(false);
  };
}

function WidthModeIcon({ mode }: { mode: '1000' | 'wide' }) {
  if (mode === 'wide') {
    return (
      <svg viewBox="0 0 1024 1024" aria-hidden="true">
        <path
          d="M550.012 486.537a8.16 8.16 0 0 1 8.17-8.17h305.36l-111.88-111.89c-3.19-3.19-3.19-8.4 0-11.59l25.08-25.08c3.19-3.19 8.4-3.19 11.59 0l168.61 168.6c3.19 3.19 3.19 8.4 0 11.59l-164.47 168.67c-3.19 3.19-8.4 3.19-11.59 0l-25.61-25.61c-3.19-3.19-3.19-8.4 0-11.59l106.58-110.78-303.62 0.11c-4.52 0-8.23-3.71-8.23-8.23v-36.03z"
          fill="currentColor"
          transform="translate(-483.41 0)"
        />
        <path
          d="M473.532 524.327a8.16 8.16 0 0 1-8.17 8.17h-305.36l111.88 111.88c3.19 3.19 3.19 8.4 0 11.59l-25.09 25.09c-3.19 3.19-8.4 3.19-11.59 0l-168.6-168.61c-3.19-3.19-3.19-8.4 0-11.59l164.47-168.67c3.19-3.19 8.4-3.19 11.59 0l25.61 25.61c3.19 3.19 3.19 8.4 0 11.59l-106.59 110.78 303.62-0.11c4.52 0 8.23 3.71 8.23 8.23v36.04z"
          fill="currentColor"
          transform="translate(483.41 0)"
        />
      </svg>
    );
  }

  return (
    <svg viewBox="0 0 1024 1024" aria-hidden="true">
      <path
        d="M473.532 524.327a8.16 8.16 0 0 1-8.17 8.17h-305.36l111.88 111.88c3.19 3.19 3.19 8.4 0 11.59l-25.09 25.09c-3.19 3.19-8.4 3.19-11.59 0l-168.6-168.61c-3.19-3.19-3.19-8.4 0-11.59l164.47-168.67c3.19-3.19 8.4-3.19 11.59 0l25.61 25.61c3.19 3.19 3.19 8.4 0 11.59l-106.59 110.78 303.62-0.11c4.52 0 8.23 3.71 8.23 8.23v36.04zM550.012 486.537a8.16 8.16 0 0 1 8.17-8.17h305.36l-111.88-111.89c-3.19-3.19-3.19-8.4 0-11.59l25.08-25.08c3.19-3.19 8.4-3.19 11.59 0l168.61 168.6c3.19 3.19 3.19 8.4 0 11.59l-164.47 168.67c-3.19 3.19-8.4 3.19-11.59 0l-25.61-25.61c-3.19-3.19-3.19-8.4 0-11.59l106.58-110.78-303.62 0.11c-4.52 0-8.23-3.71-8.23-8.23v-36.03z"
        fill="currentColor"
      />
    </svg>
  );
}

const CONTEXT_RING_RADIUS = 6;
const CONTEXT_RING_CIRCUMFERENCE = 2 * Math.PI * CONTEXT_RING_RADIUS;

// The arc is visually capped at 100%; the numeric label keeps reporting
// real overflow.
// 円弧の見た目は 100% で頭打ちにするが、数値ラベルは実際の超過分をそのまま表示し続ける。
// 【補足】コンテキスト使用率を SVG の円リングで描画する。strokeDashoffset で塗り長さを調整し、
// getContextUsageLevel() の結果に応じて警告色/エラー色のクラスを付ける。
function ContextUsageRing({ pct }: { pct: number }) {
  const capped = Math.min(pct, 100);
  const level = getContextUsageLevel(pct);
  const valueClass =
    level === 'error'
      ? `${styles.contextRingValue} ${styles.contextRingValueError}`
      : level === 'warning'
        ? `${styles.contextRingValue} ${styles.contextRingValueWarning}`
        : styles.contextRingValue;
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <circle
        cx="8"
        cy="8"
        r={CONTEXT_RING_RADIUS}
        fill="none"
        strokeWidth="2.5"
        className={styles.contextRingTrack}
      />
      <circle
        cx="8"
        cy="8"
        r={CONTEXT_RING_RADIUS}
        fill="none"
        strokeWidth="2.5"
        strokeLinecap="round"
        strokeDasharray={CONTEXT_RING_CIRCUMFERENCE}
        strokeDashoffset={CONTEXT_RING_CIRCUMFERENCE * (1 - capped / 100)}
        transform="rotate(-90 8 8)"
        className={valueClass}
      />
    </svg>
  );
}

function ModelIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path
        d="M12 3.5 19.4 7.8v8.4L12 20.5l-7.4-4.3V7.8L12 3.5Z"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinejoin="round"
      />
      <path
        d="m8.2 9.7 3.8 2.2 3.8-2.2M12 11.9v4.4"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

// 【補足】ツールバーのポップオーバー（モード選択・モデル選択など）に並ぶ 1 行分のデータ。
// `extends` は Java のインターフェース継承と同様に、id/label 等の基本フィールドへ表示用の任意項目を足す。
interface DropdownItem extends ToolbarDropdownItem {
  description?: string;
  icon?: ReactNode;
  disabled?: boolean;
  tooltip?: string;
  danger?: boolean;
}

function CheckIcon() {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path
        d="m3 8.3 3.1 3.1L13 4.6"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function LockIcon() {
  return (
    <svg
      viewBox="0 0 16 16"
      aria-hidden="true"
      data-web-shell-unavailable-model-lock=""
    >
      <rect
        x="3.5"
        y="7"
        width="9"
        height="7"
        rx="1.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
      />
      <path
        d="M5.5 7V5.2a2.5 2.5 0 0 1 5 0V7"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
      />
    </svg>
  );
}

// 【補足】承認モード ID（plan / default / auto-edit / auto / yolo）を i18n ラベルに変換する。
// 未知の ID はそのまま返す（`??` は左辺が null/undefined のときだけ右辺を使う演算子）。
function getModeLabel(modeId: string, t: (key: string) => string): string {
  const labels: Record<string, string> = {
    plan: t('mode.label.plan'),
    default: t('mode.label.default'),
    'auto-edit': t('mode.label.auto-edit'),
    auto: t('mode.label.auto'),
    yolo: t('mode.label.yolo'),
  };
  return labels[modeId] ?? modeId;
}

function getModeListLabel(modeId: string, t: (key: string) => string): string {
  const labels: Record<string, string> = {
    plan: t('mode.listLabel.plan'),
    default: t('mode.listLabel.default'),
    'auto-edit': t('mode.listLabel.auto-edit'),
    auto: t('mode.listLabel.auto'),
    yolo: t('mode.listLabel.yolo'),
  };
  return labels[modeId] ?? getModeLabel(modeId, t);
}

// 【補足】Omit<T, K> は T から K のプロパティを除いた型を作るユーティリティ型。
// overlayContainer は ToolbarPopover 内部で useModelPickerOverlays() により用意するため、呼び出し側からは渡さない。
type ModelPickerContext = Omit<WebShellModelPickerContext, 'overlayContainer'>;

// 【補足】ToolbarPopover 内の 1 行（ボタン）。通常はラベル・説明・チェック印を描画するが、
// ホストが modelPicker.displayContentByModelId でモデルごとの独自表示を登録していれば
// ModelPickerContent でそれを差し込む（customActive=true の間はネイティブ表示の title 等を抑止）。
// disabled（利用不可モデル）の行はロックアイコンを出し、UnavailableModelTooltip で理由を説明する。
function ToolbarDropdownRow({
  item,
  activeId,
  hasRichItems,
  hasCheckItems,
  onSelect,
  itemTooltipMount,
  itemTooltipSide,
  modelPicker,
  pickerContext,
  overlayRoot,
}: {
  item: DropdownItem;
  activeId: string;
  hasRichItems: boolean;
  hasCheckItems: boolean;
  onSelect: (id: string) => void;
  itemTooltipMount?: WebShellUnavailableModelTooltipMount;
  itemTooltipSide?: ComponentProps<typeof UnavailableModelTooltip>['side'];
  modelPicker?: WebShellModelPickerOptions;
  pickerContext?: ModelPickerContext;
  overlayRoot: HTMLElement | null;
}) {
  const [rowElement, setRowElement] = useState<HTMLButtonElement | null>(null);
  const [customActive, setCustomActive] = useState(false);
  const selected = item.id === activeId && !item.disabled;
  const entries = modelPicker?.displayContentByModelId;
  const mount =
    entries && Object.hasOwn(entries, item.id) ? entries[item.id] : undefined;
  const context = useMemo(
    () =>
      pickerContext && rowElement
        ? {
            ...pickerContext,
            model: {
              id: item.id,
              label: item.label,
              disabled: Boolean(item.disabled),
              tooltip: item.tooltip,
            },
            isSelected: selected,
            rowElement,
          }
        : undefined,
    [
      pickerContext,
      rowElement,
      item.id,
      item.label,
      item.disabled,
      item.tooltip,
      selected,
    ],
  );
  const nativeContent = hasCheckItems ? (
    <>
      {hasRichItems && (
        <span className={styles.dropdownItemIcon}>{item.icon}</span>
      )}
      <span className={styles.dropdownItemContent}>
        <span className={styles.dropdownItemLabel}>{item.label}</span>
        {item.description && (
          <span className={styles.dropdownItemDesc}>{item.description}</span>
        )}
      </span>
    </>
  ) : (
    item.label
  );
  const button = (
    <button
      ref={setRowElement}
      type="button"
      className={`${styles.dropdownItem} ${selected ? styles.dropdownItemActive : ''} ${item.danger ? styles.dropdownItemDanger : ''} ${customActive ? styles.modelPickerRow : ''}`}
      title={item.disabled || customActive ? undefined : item.label}
      aria-label={customActive ? item.label : undefined}
      aria-disabled={item.disabled || undefined}
      data-disabled={item.disabled ? '' : undefined}
      data-web-shell-unavailable-model={item.disabled ? '' : undefined}
      data-model-id={item.id}
      onClick={(event) => {
        if (item.disabled) {
          event.preventDefault();
          event.stopPropagation();
          return;
        }
        if (!event.defaultPrevented) onSelect(item.id);
      }}
    >
      {context && (mount || customActive) ? (
        <ModelPickerContent<WebShellModelPickerItemContext>
          mount={mount}
          context={context}
          overlayRoot={overlayRoot}
          revision={entries}
          fallback={nativeContent}
          className={styles.modelPickerContent}
          onActiveChange={setCustomActive}
        />
      ) : (
        nativeContent
      )}
      {hasCheckItems && (
        <span className={styles.dropdownItemCheck}>
          {item.disabled ? <LockIcon /> : selected ? <CheckIcon /> : null}
        </span>
      )}
    </button>
  );
  return item.disabled ? (
    <UnavailableModelTooltip
      enabled={!customActive}
      model={{ id: item.id, label: item.label, tooltip: item.tooltip }}
      mount={itemTooltipMount}
      side={itemTooltipSide}
    >
      {button}
    </UnavailableModelTooltip>
  ) : (
    button
  );
}

// 【補足】ツールバーのボタンから開く汎用ポップオーバー（承認モード選択、モデル選択など）。
// 画面幅/ポインタ種別に応じて 2 通りの見た目を持つ:
//   1. デスクトップ: Radix Popover。submenu 指定時はモデル一覧を右側のサブポップオーバーに出す
//   2. タッチ/狭い画面（mobileSheet）: 画面下からせり上がる Drawer（ボトムシート）
// 検索欄（searchable）、ホスト提供のモデルピッカーヘッダー、フォーカス復帰の制御もここで行う。
function ToolbarPopover({
  open,
  items,
  activeId,
  onOpenChange,
  onSelect,
  trigger,
  tooltip,
  showCheck = false,
  searchable = false,
  searchLabel,
  noResultsLabel,
  searchAction,
  searchStatus,
  header,
  submenu,
  compact = false,
  modePopover = false,
  itemTooltipMount,
  modelPicker,
  pickerContext,
}: {
  open: boolean;
  items: DropdownItem[];
  activeId: string;
  onOpenChange: (open: boolean) => void;
  onSelect: (id: string, source?: 'sheet') => void;
  trigger: ReactNode;
  tooltip?: ReactNode;
  showCheck?: boolean;
  searchable?: boolean;
  searchLabel?: string;
  noResultsLabel?: (query: string) => string;
  searchAction?: ReactNode;
  searchStatus?: ReactNode;
  header?: ReactNode;
  submenu?: {
    triggerLabel: string;
    triggerAriaLabel: string;
    sectionLabel: string;
  };
  compact?: boolean;
  modePopover?: boolean;
  itemTooltipMount?: WebShellUnavailableModelTooltipMount;
  modelPicker?: WebShellModelPickerOptions;
  pickerContext?: ModelPickerContext;
}) {
  const { t } = useI18n();
  const [searchQuery, setSearchQuery] = useState('');
  const [submenuOpen, setSubmenuOpen] = useState(false);
  // Touch and narrow viewports have no room beside the popover for the model
  // list, so the whole control becomes a bottom sheet with inline sections.
  // タッチ端末や狭いビューポートではポップオーバーの横にモデル一覧を出す余地がないため、
  // コントロール全体をセクションを内包したボトムシートにする（モード選択ポップオーバーは対象外）。
  const mobileSheet = useIsLargeScreen(MODEL_SHEET_QUERY) && !modePopover;
  const [collisionBoundary, setCollisionBoundary] =
    useState<HTMLElement | null>(null);
  const selectionRef = useRef(false);
  const handoffRef = useRef(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const submenuTriggerRef = useRef<HTMLButtonElement>(null);
  const sheetBodyRef = useRef<HTMLDivElement>(null);
  const sheetListRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const returningFromSubmenuRef = useRef(false);
  const scopeKey = JSON.stringify([
    pickerContext?.sessionId,
    pickerContext?.workspaceId,
    pickerContext?.workspaceCwd,
    pickerContext?.daemonBaseUrl,
  ]);
  const overlayRoot = useModelPickerOverlays(
    Boolean(modelPicker) && open && (!submenu || submenuOpen),
  );
  const isHostOverlayEvent = (event: Event) =>
    isModelPickerOverlayEvent(overlayRoot, event);
  const hasRichItems = items.some((item) => item.description || item.icon);
  const visibleItems = searchable
    ? filterToolbarDropdownItems(items, searchQuery)
    : items;

  useEffect(() => {
    if (!open) {
      setSearchQuery('');
      setSubmenuOpen(false);
      returningFromSubmenuRef.current = false;
    }
  }, [open]);

  useEffect(() => {
    if (mobileSheet) {
      // Focus non-input containers so touch interaction never opens the
      // software keyboard, while keyboard and screen-reader focus stays in
      // the dialog and enters the expanded list.
      // 入力欄ではないコンテナにフォーカスを当てることで、タッチ操作でソフトウェアキーボードが
      // 開かないようにしつつ、キーボード/スクリーンリーダーのフォーカスはダイアログ内に留めて
      // 展開した一覧へ入れるようにする。
      if (open && submenuOpen) {
        sheetListRef.current?.focus();
      } else if (open && returningFromSubmenuRef.current) {
        returningFromSubmenuRef.current = false;
        submenuTriggerRef.current?.focus();
      } else if (open) {
        // The Drawer portal mounts after this effect on the initial opening.
        // If no submenu state changed, focus its body once that mount commits.
        // 初回オープン時は Drawer のポータルがこの effect より後にマウントされる。
        // サブメニューの状態が変わっていなければ、マウント確定後（マイクロタスク）に本体へフォーカスする。
        queueMicrotask(() => {
          if (!submenuOpen) sheetBodyRef.current?.focus();
        });
      }
      return;
    }
    if (open && submenuOpen) {
      searchInputRef.current?.focus();
      return;
    }
    if (open && returningFromSubmenuRef.current) {
      returningFromSubmenuRef.current = false;
      submenuTriggerRef.current?.focus();
    }
  }, [open, submenuOpen, mobileSheet]);

  const hasCheckItems = hasRichItems || showCheck;
  const pickerHeader = pickerContext && modelPicker?.mountHeader && (
    <ModelPickerContent
      key={scopeKey}
      mount={modelPicker.mountHeader}
      context={pickerContext}
      overlayRoot={overlayRoot}
      revision={modelPicker}
      className={styles.modelPickerContent}
    />
  );
  const dropdownItems = (
    <div
      className={`${styles.dropdownList} ${
        hasRichItems
          ? styles.dropdownRich
          : showCheck
            ? styles.dropdownCheck
            : ''
      } ${searchable ? styles.dropdownListConstrained : ''}`}
    >
      {mobileSheet && pickerHeader}
      {visibleItems.map((item) => (
        <ToolbarDropdownRow
          key={JSON.stringify([scopeKey, item.id])}
          item={item}
          activeId={activeId}
          hasRichItems={hasRichItems}
          hasCheckItems={hasCheckItems}
          onSelect={(id) => {
            selectionRef.current = true;
            if (mobileSheet) {
              // Keep the sheet open so reasoning controls stay reachable;
              // only the floating model card collapses on selection.
              // シートは開いたままにして推論（reasoning）設定に引き続き触れられるようにする。
              // 選択時に閉じるのは浮いているモデル一覧カードだけ。
              returningFromSubmenuRef.current = true;
              setSubmenuOpen(false);
              setSearchQuery('');
              onSelect(id, 'sheet');
              return;
            }
            onSelect(id);
          }}
          itemTooltipMount={itemTooltipMount}
          itemTooltipSide={mobileSheet ? 'top' : undefined}
          modelPicker={modelPicker}
          pickerContext={pickerContext}
          overlayRoot={overlayRoot}
        />
      ))}
      {visibleItems.length === 0 && noResultsLabel && (
        <div className={styles.dropdownEmpty} role="status">
          {noResultsLabel(searchQuery)}
        </div>
      )}
    </div>
  );
  // iOS zooms the page when a focused field is under 16px. The sheet also
  // opens on landscape tablets, which still match the Input's md: shrink to
  // text-sm, so the touch field holds text-base at every breakpoint. The
  // sheet doubles as the popover in narrow desktop windows, where a mouse
  // wants the compact field and its spell-check, so gate on the pointer too.
  // iOS はフォーカスされた入力欄の文字が 16px 未満だとページをズームしてしまう。シートは横向きの
  // タブレットでも開き、そこでは Input の md: ブレークポイントで text-sm に縮むので、タッチ用の
  // 欄はどのブレークポイントでも text-base を保つ。一方シートは狭いデスクトップウィンドウでも
  // ポップオーバー代わりになり、マウス操作ではコンパクトな欄とスペルチェックが望ましいため、
  // ポインタ種別（coarse = タッチ）でも判定する。
  const touchSearchField = mobileSheet && isCoarsePointerDevice();
  const searchInput = searchable ? (
    <Input
      ref={searchInputRef}
      type="search"
      value={searchQuery}
      aria-label={searchLabel}
      placeholder={searchLabel}
      autoComplete="off"
      className={
        touchSearchField ? 'h-11 min-h-11 text-base md:text-base' : undefined
      }
      autoCapitalize={touchSearchField ? 'off' : undefined}
      autoCorrect={touchSearchField ? 'off' : undefined}
      spellCheck={touchSearchField ? false : undefined}
      enterKeyHint={touchSearchField ? 'search' : undefined}
      onChange={(event) => setSearchQuery(event.target.value)}
      onKeyDown={(event) => {
        if (!submenu || event.key !== 'ArrowLeft' || searchQuery) return;
        event.preventDefault();
        returningFromSubmenuRef.current = true;
        setSubmenuOpen(false);
      }}
    />
  ) : null;
  const searchableItems = (
    <>
      {!mobileSheet && pickerHeader}
      {searchable &&
        (searchAction ? (
          <div className={styles.dropdownSearch}>
            <div className={styles.dropdownSearchRow}>
              {searchInput}
              {searchAction}
            </div>
            {searchStatus}
          </div>
        ) : (
          searchInput
        ))}
      {dropdownItems}
    </>
  );

  if (mobileSheet) {
    return (
      <Drawer
        open={open}
        onOpenChange={onOpenChange}
        shouldScaleBackground={false}
      >
        <DrawerTrigger ref={triggerRef} asChild>
          {trigger}
        </DrawerTrigger>
        <DrawerContent
          aria-describedby={undefined}
          data-web-shell-model-sheet
          className="pb-[max(1rem,env(safe-area-inset-bottom))]"
          onClick={(event) => event.stopPropagation()}
          onOpenAutoFocus={(event) => event.preventDefault()}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            triggerRef.current?.focus();
          }}
          onEscapeKeyDown={(event) => {
            if (isHostOverlayEvent(event)) event.preventDefault();
          }}
          onPointerDownOutside={(event) => {
            if (isHostOverlayEvent(event.detail.originalEvent)) {
              event.preventDefault();
            }
          }}
          onInteractOutside={(event) => {
            if (isHostOverlayEvent(event.detail.originalEvent)) {
              event.preventDefault();
            }
          }}
        >
          <DrawerTitle className="sr-only">
            {submenu?.sectionLabel ?? t('model.select')}
          </DrawerTitle>
          <div
            ref={sheetBodyRef}
            tabIndex={-1}
            className={`min-h-0 px-3 outline-none ${submenu ? 'overflow-y-auto' : 'flex flex-col overflow-clip'}`}
            data-vaul-no-drag
          >
            {header}
            {!submenu && searchableItems}
          </div>
          {submenu && (
            <div className="relative px-3">
              <button
                type="button"
                ref={submenuTriggerRef}
                className={`${styles.dropdownItem} ${styles.sheetSectionRow}`}
                data-web-shell-model-submenu-trigger
                aria-expanded={submenuOpen}
                aria-label={submenu.triggerAriaLabel}
                onClick={() => {
                  if (submenuOpen) returningFromSubmenuRef.current = true;
                  setSubmenuOpen((value) => !value);
                  setSearchQuery('');
                }}
              >
                <span>{submenu.sectionLabel}</span>
                <span className={styles.sheetSectionValue}>
                  <span title={submenu.triggerLabel}>
                    {submenu.triggerLabel}
                  </span>
                  {submenuOpen ? (
                    <ChevronUpIcon aria-hidden="true" />
                  ) : (
                    <ChevronDownIcon aria-hidden="true" />
                  )}
                </span>
              </button>
              {submenuOpen && (
                <div
                  ref={sheetListRef}
                  tabIndex={-1}
                  data-web-shell-model-sheet-list
                  className="absolute inset-x-3 bottom-[calc(100%+8px)] flex max-h-[60vh] flex-col overflow-clip rounded-xl border bg-popover p-2 shadow-lg outline-none"
                  data-vaul-no-drag
                  onClick={(event) => event.stopPropagation()}
                >
                  {searchableItems}
                </div>
              )}
            </div>
          )}
          <div className="px-3 pt-2">
            <Button
              className="w-full"
              data-web-shell-model-sheet-done
              onClick={() => onOpenChange(false)}
            >
              {t('common.done')}
            </Button>
          </div>
        </DrawerContent>
      </Drawer>
    );
  }

  return (
    <Popover
      open={open}
      onOpenChange={(nextOpen) => {
        if (nextOpen) {
          selectionRef.current = false;
          handoffRef.current = false;
          setCollisionBoundary(
            triggerRef.current?.closest<HTMLElement>('[data-web-shell-root]') ??
              null,
          );
        }
        onOpenChange(nextOpen);
      }}
    >
      {tooltip ? (
        <TooltipProvider delayDuration={300}>
          <Tooltip>
            <TooltipTrigger asChild>
              <PopoverTrigger ref={triggerRef} asChild>
                {trigger}
              </PopoverTrigger>
            </TooltipTrigger>
            <TooltipContent side="top">{tooltip}</TooltipContent>
          </Tooltip>
        </TooltipProvider>
      ) : (
        <PopoverTrigger ref={triggerRef} asChild>
          {trigger}
        </PopoverTrigger>
      )}
      <PopoverContent
        side="top"
        align="start"
        collisionPadding={8}
        collisionBoundary={collisionBoundary ?? undefined}
        data-web-shell-toolbar-popover
        data-web-shell-compact-overlay={compact ? '' : undefined}
        data-web-shell-reasoning-popover={submenu ? '' : undefined}
        data-web-shell-mode-popover={modePopover ? '' : undefined}
        onClick={(event) => event.stopPropagation()}
        onEscapeKeyDown={(event) => {
          if (isHostOverlayEvent(event)) event.preventDefault();
        }}
        onOpenAutoFocus={(event) => {
          if (!submenu) return;
          event.preventDefault();
          submenuTriggerRef.current?.focus();
        }}
        onPointerDownOutside={(event) => {
          if (isHostOverlayEvent(event.detail.originalEvent)) {
            event.preventDefault();
            return;
          }
          const target = event.target;
          if (!(target instanceof Element)) return;
          if (target.closest('[data-web-shell-toolbar-popover-trigger]')) {
            handoffRef.current = true;
          }
          if (target.closest('[data-web-shell-unavailable-model-tooltip]')) {
            event.preventDefault();
          }
        }}
        onInteractOutside={(event) => {
          if (isHostOverlayEvent(event.detail.originalEvent)) {
            event.preventDefault();
            return;
          }
          const target = event.target;
          if (
            target instanceof Element &&
            target.closest('[data-web-shell-unavailable-model-tooltip]')
          ) {
            event.preventDefault();
          }
        }}
        onCloseAutoFocus={(event) => {
          if (handoffRef.current) {
            event.preventDefault();
            handoffRef.current = false;
            return;
          }
          if (
            document.activeElement instanceof HTMLElement &&
            document.activeElement.closest('[data-web-shell-toolbar-popover]')
          ) {
            event.preventDefault();
            return;
          }
          if (!selectionRef.current) return;
          event.preventDefault();
          selectionRef.current = false;
        }}
      >
        {submenu ? (
          <>
            {header}
            <div className={styles.dropdownSubmenuSection}>
              <div className={styles.reasoningSectionTitle}>
                {submenu.sectionLabel}
              </div>
              <Popover
                open={submenuOpen}
                onOpenChange={(nextOpen) => {
                  setSubmenuOpen(nextOpen);
                  if (!nextOpen) setSearchQuery('');
                }}
              >
                <PopoverTrigger asChild>
                  <button
                    type="button"
                    ref={submenuTriggerRef}
                    className={`${styles.dropdownItem} ${styles.dropdownSubmenuTrigger}`}
                    data-web-shell-model-submenu-trigger
                    aria-haspopup="dialog"
                    aria-expanded={submenuOpen}
                    aria-label={submenu.triggerAriaLabel}
                    onKeyDown={(event) => {
                      if (event.key !== 'ArrowRight') return;
                      event.preventDefault();
                      setSubmenuOpen(true);
                    }}
                  >
                    <span title={submenu.triggerLabel}>
                      {submenu.triggerLabel}
                    </span>
                    <ChevronRightIcon aria-hidden="true" />
                  </button>
                </PopoverTrigger>
                <PopoverContent
                  side="right"
                  align="end"
                  alignOffset={-10}
                  sideOffset={15}
                  collisionPadding={8}
                  collisionBoundary={collisionBoundary ?? undefined}
                  data-web-shell-toolbar-popover
                  data-web-shell-model-submenu
                  onClick={(event) => event.stopPropagation()}
                  onEscapeKeyDown={(event) => {
                    if (isHostOverlayEvent(event)) event.preventDefault();
                  }}
                  onPointerDownOutside={(event) => {
                    if (isHostOverlayEvent(event.detail.originalEvent)) {
                      event.preventDefault();
                      return;
                    }
                    const target = event.target;
                    if (
                      target instanceof Element &&
                      target.closest(
                        '[data-web-shell-unavailable-model-tooltip]',
                      )
                    ) {
                      event.preventDefault();
                    }
                  }}
                  onInteractOutside={(event) => {
                    if (isHostOverlayEvent(event.detail.originalEvent)) {
                      event.preventDefault();
                      return;
                    }
                    const target = event.target;
                    if (
                      target instanceof Element &&
                      target.closest(
                        '[data-web-shell-unavailable-model-tooltip]',
                      )
                    ) {
                      event.preventDefault();
                    }
                  }}
                >
                  {searchableItems}
                </PopoverContent>
              </Popover>
            </div>
          </>
        ) : (
          <>
            {header}
            {searchableItems}
          </>
        )}
      </PopoverContent>
    </Popover>
  );
}

// 【補足】モデル選択ポップオーバーのヘッダーに出す推論（reasoning / thinking）設定 UI。
// 「思考」スイッチと、モデルが対応していれば推論強度（effort）の選択ボタン群を描画する。
// busy フラグで非同期の onSelect 実行中の二重操作を防ぐ。
function ModelReasoningControls({
  reasoning,
  onSelect,
}: {
  reasoning: DaemonReasoningControls;
  onSelect?: (
    value: ReasoningSelection,
    source?: 'toggle',
  ) => Promise<void> | void;
}) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  const hasEffortOptions = reasoning.efforts.length > 0;
  const select = async (value: ReasoningSelection, source?: 'toggle') => {
    if (busy || !onSelect) return;
    setBusy(true);
    try {
      if (source) await onSelect(value, source);
      else await onSelect(value);
    } catch {
      // The owning surface reports action errors.
      // 操作エラーは呼び出し元（所有する画面）が報告するので、ここでは握りつぶす。
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={styles.reasoningOptions} data-web-shell-model-reasoning>
      <div className={styles.reasoningSectionTitle}>
        {t('reasoning.options')}
      </div>
      <div className={styles.reasoningThinkingRow} data-web-shell-thinking-row>
        <span>{t('reasoning.thinking')}</span>
        <Switch
          checked={reasoning.enabled}
          disabled={
            busy ||
            !onSelect ||
            reasoning.canDisable === false ||
            (!reasoning.enabled && reasoning.canEnable === false)
          }
          aria-label={t('reasoning.thinking')}
          data-web-shell-thinking-toggle
          onCheckedChange={(enabled) =>
            void select(
              enabled
                ? (reasoning.enableValue ??
                    reasoning.defaultEffort ??
                    'default')
                : 'none',
              'toggle',
            )
          }
        />
      </div>
      {hasEffortOptions ? (
        <>
          <div className={styles.reasoningDivider} />
          <div className={styles.reasoningSectionTitle}>
            {t('reasoning.effort')}
          </div>
          {reasoning.efforts.map((effort) => (
            <button
              key={effort}
              type="button"
              className={`${styles.reasoningEffortRow}${
                reasoning.effort === effort
                  ? ` ${styles.reasoningEffortRowActive}`
                  : ''
              }`}
              aria-pressed={reasoning.effort === effort}
              data-web-shell-effort={effort}
              disabled={!reasoning.enabled || busy || !onSelect}
              onClick={() => void select(effort)}
            >
              <span>{t(`reasoning.effort.${effort}`)}</span>
              <span className={styles.dropdownItemCheck}>
                {reasoning.effort === effort ? <CheckIcon /> : null}
              </span>
            </button>
          ))}
        </>
      ) : null}
    </div>
  );
}

// 【補足】スラッシュメニューの 1 項目について、一覧に出すラベル（menuLabel）と
// ホバー詳細に出すラベル（detailLabel）、拡張機能名（extensionName）を決める純粋関数。
// プラグイン由来のスキル/コマンド名 `ext:name` から `ext:` 接頭辞を取り除き、拡張名は別欄に表示する。
function resolveSlashItemDisplay(
  item: SlashMenuState['items'][number],
  menuKind: SlashMenuState['kind'],
  commandsByName: ReadonlyMap<string, CommandInfo>,
  skillsByName: ReadonlyMap<string, SkillInfo>,
): {
  menuLabel: string;
  detailLabel: string;
  extensionName?: string;
} {
  if (menuKind === 'subcommand' && item.type !== 'skill') {
    return {
      menuLabel: item.label,
      detailLabel: item.label,
    };
  }
  const name = item.type === 'skill' ? item.label : item.id;
  const skill = skillsByName.get(name);
  const isSkill =
    Boolean(skill) || item.type === 'skill' || item.category === 'skill';
  const rawExtensionName =
    skill?.extensionName ??
    (isSkill &&
    commandsByName.get(name)?.source === 'plugin-command' &&
    name.includes(':')
      ? name.slice(0, name.indexOf(':'))
      : undefined);
  const extensionName = rawExtensionName?.trim() || undefined;
  const prefix = extensionName ? `${extensionName}:` : undefined;

  let detailLabel = isSkill ? name : item.label;
  if (
    prefix &&
    detailLabel.startsWith(prefix) &&
    detailLabel.length > prefix.length
  ) {
    detailLabel = detailLabel.slice(prefix.length);
  }

  let menuLabel = item.label;
  if (prefix) {
    if (
      menuLabel.startsWith(`/${prefix}`) &&
      menuLabel.length > prefix.length + 1
    ) {
      menuLabel = `/${menuLabel.slice(prefix.length + 1)}`;
    } else if (
      menuLabel.startsWith(prefix) &&
      menuLabel.length > prefix.length
    ) {
      menuLabel = menuLabel.slice(prefix.length);
    }
  }

  return { menuLabel, detailLabel, extensionName };
}

// 【補足】`/` 入力時に入力欄の上に開くスラッシュコマンド/スキル一覧パネル。
// Radix Popover を入力欄（anchorRef）に仮想アンカーして表示し、デスクトップではホバーした
// 項目の説明を別ポップオーバー（hoverDetail）で横に出す。モバイルでは visualViewport を見て
// ソフトキーボードに隠れないよう最大高さを調整する。選択状態（selectedIndex）や確定処理は
// useComposerCore() 側の SlashMenuState と onSelect/onAccept に委ねる。
function SlashCommandPanel({
  menu,
  commands,
  skills,
  loading,
  loadError,
  anchorRef,
  panelRef,
  detailRef,
  compact,
  mobile,
  onPanelInteractStart,
  onPanelInteractEnd,
  onClose,
  onSelect,
  onAccept,
}: {
  menu: SlashMenuState;
  commands: CommandInfo[];
  skills: SkillInfo[];
  loading?: boolean;
  loadError?: boolean;
  anchorRef: RefObject<HTMLElement | null>;
  panelRef: RefObject<HTMLDivElement | null>;
  detailRef: RefObject<HTMLDivElement | null>;
  compact?: boolean;
  mobile?: boolean;
  onPanelInteractStart?: () => void;
  onPanelInteractEnd?: () => void;
  onClose: () => void;
  onSelect: (index: number) => boolean;
  onAccept: (index?: number) => boolean;
}) {
  const { t } = useI18n();
  const stacked = Boolean(compact || mobile);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const listRef = useRef<HTMLDivElement>(null);
  const hoverAnchorRef = useRef<HTMLButtonElement>(null);
  const [collisionBoundary, setCollisionBoundary] =
    useState<HTMLElement | null>(null);
  const [viewportMaxHeight, setViewportMaxHeight] = useState<
    number | undefined
  >(undefined);
  const [hoverDetail, setHoverDetail] = useState<{
    label: string;
    extensionName?: string;
    detail?: string;
    side: 'top' | 'right' | 'bottom' | 'left';
  } | null>(null);
  const skillsByName = useMemo(() => {
    const map = new Map<string, SkillInfo>();
    for (const skill of skills) {
      if (!map.has(skill.name)) map.set(skill.name, skill);
    }
    return map;
  }, [skills]);
  const commandsByName = useMemo(() => {
    const map = new Map<string, CommandInfo>();
    for (const command of commands) {
      if (!map.has(command.name)) map.set(command.name, command);
    }
    return map;
  }, [commands]);

  useEffect(() => {
    const item = itemRefs.current[menu.selectedIndex];
    if (!item) return;
    if (mobile) {
      const list = listRef.current;
      if (!list || list.clientHeight === 0) return;
      const listRect = list.getBoundingClientRect();
      const itemRect = item.getBoundingClientRect();
      if (itemRect.top < listRect.top) {
        list.scrollTop += itemRect.top - listRect.top;
      } else if (itemRect.bottom > listRect.bottom) {
        list.scrollTop += itemRect.bottom - listRect.bottom;
      }
      return;
    }
    item.scrollIntoView({
      block: 'nearest',
    });
  }, [menu.items, menu.selectedIndex, mobile]);

  useEffect(() => {
    setHoverDetail(null);
  }, [menu.items]);

  useLayoutEffect(() => {
    setCollisionBoundary(
      anchorRef.current?.closest<HTMLElement>('[data-web-shell-root]') ?? null,
    );
  }, [anchorRef]);

  const updateViewportMaxHeight = useCallback(() => {
    if (!mobile) {
      setViewportMaxHeight(undefined);
      return;
    }
    const anchor = anchorRef.current;
    const vv = window.visualViewport;
    if (!anchor || !vv) {
      setViewportMaxHeight(undefined);
      return;
    }
    const rect = anchor.getBoundingClientRect();
    if (rect.height === 0 && rect.top === 0) {
      setViewportMaxHeight(undefined);
      return;
    }
    // On iOS Safari the virtual keyboard overlays the layout viewport and
    // shifts visualViewport.offsetTop; cap the menu to the visible room
    // above the composer so the top Skills rows stay on screen.
    // iOS Safari では仮想キーボードがレイアウトビューポートに重なり、visualViewport.offsetTop を
    // ずらす。メニューの高さをコンポーザー上側の見えている領域に制限し、上端のスキル行が画面内に残るようにする。
    const visibleAbove = rect.top - Math.max(0, vv.offsetTop);
    const next = Math.max(POPOVER_MIN_HEIGHT, Math.floor(visibleAbove - 24));
    setViewportMaxHeight((prev) => (prev === next ? prev : next));
  }, [anchorRef, mobile]);

  useLayoutEffect(() => {
    if (!mobile) {
      setViewportMaxHeight(undefined);
      return;
    }
    if (anchorRef.current) {
      updateViewportMaxHeight();
    }
  }, [anchorRef, mobile, updateViewportMaxHeight]);

  useEffect(() => {
    if (!mobile) return;
    updateViewportMaxHeight();
    const vv = window.visualViewport;
    vv?.addEventListener('resize', updateViewportMaxHeight);
    vv?.addEventListener('scroll', updateViewportMaxHeight);
    window.addEventListener('resize', updateViewportMaxHeight);
    const anchor = anchorRef.current;
    const observer =
      anchor && typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(updateViewportMaxHeight)
        : null;
    if (anchor && observer) observer.observe(anchor);
    return () => {
      vv?.removeEventListener('resize', updateViewportMaxHeight);
      vv?.removeEventListener('scroll', updateViewportMaxHeight);
      window.removeEventListener('resize', updateViewportMaxHeight);
      observer?.disconnect();
    };
  }, [anchorRef, mobile, updateViewportMaxHeight]);

  // 【補足】IME 変換中（isComposing / keyCode 229）の Escape は変換の取り消しであり、メニューを
  // 閉じる操作ではない。そこでキャプチャ段階で event.key を一時的に 'Process' に偽装し、
  // Radix 等の Escape ハンドラーに無視させる。同じイベントの bubble 完了後に once リスナーで元に戻す。
  useEffect(() => {
    const preserveImeEscape = (event: KeyboardEvent) => {
      if (
        event.key !== 'Escape' ||
        (!event.isComposing && event.keyCode !== 229)
      ) {
        return;
      }
      Object.defineProperty(event, 'key', {
        configurable: true,
        value: 'Process',
      });
      window.addEventListener(
        'keydown',
        (currentEvent) => {
          if (currentEvent === event) Reflect.deleteProperty(event, 'key');
        },
        { once: true },
      );
    };
    window.addEventListener('keydown', preserveImeEscape, { capture: true });
    return () => {
      window.removeEventListener('keydown', preserveImeEscape, {
        capture: true,
      });
    };
  }, []);

  const rowPlans = planSlashSectionRows(menu.items, menu.kind);

  return (
    <>
      <Popover
        open
        onOpenChange={(open) => {
          if (!open) onClose();
        }}
      >
        <PopoverAnchor
          virtualRef={
            anchorRef as RefObject<{ getBoundingClientRect(): DOMRect }>
          }
        />
        <PopoverContent
          ref={panelRef}
          side="top"
          align="start"
          alignOffset={stacked ? 0 : 16}
          sideOffset={stacked ? 6 : 8}
          avoidCollisions={compact}
          collisionPadding={stacked ? 8 : 12}
          collisionBoundary={collisionBoundary ?? undefined}
          className="duration-0 data-open:animate-none data-closed:animate-none"
          role={menu.items.length > 0 ? 'listbox' : undefined}
          data-web-shell-slash-menu
          data-web-shell-compact-overlay={stacked ? '' : undefined}
          data-web-shell-mobile-slash-menu={mobile ? '' : undefined}
          onOpenAutoFocus={(event) => event.preventDefault()}
          onCloseAutoFocus={(event) => event.preventDefault()}
          onInteractOutside={(event) => {
            const target = event.target;
            if (
              target instanceof Node &&
              (anchorRef.current?.contains(target) ||
                detailRef.current?.contains(target))
            ) {
              event.preventDefault();
            }
          }}
          onPointerDown={() => onPanelInteractStart?.()}
          onPointerUp={() => onPanelInteractEnd?.()}
          onPointerCancel={() => onPanelInteractEnd?.()}
          onTouchStart={() => onPanelInteractStart?.()}
          onTouchEnd={() => onPanelInteractEnd?.()}
          onTouchCancel={() => onPanelInteractEnd?.()}
          onMouseDown={(event) => {
            onPanelInteractStart?.();
            event.preventDefault();
          }}
          onMouseUp={() => onPanelInteractEnd?.()}
          onClick={(event) => event.stopPropagation()}
          onMouseLeave={(event) => {
            const nextTarget = event.relatedTarget;
            if (
              nextTarget instanceof Node &&
              detailRef.current?.contains(nextTarget)
            ) {
              return;
            }
            setHoverDetail(null);
          }}
        >
          <div
            className={styles.slashPanel}
            style={
              viewportMaxHeight !== undefined
                ? ({
                    '--slash-panel-viewport-max-height': `${viewportMaxHeight}px`,
                  } as CSSProperties)
                : undefined
            }
          >
            {menu.items.length === 0 && (loading || loadError) && (
              <div
                role="status"
                className="px-3 py-2 text-xs text-muted-foreground"
              >
                {t(loading ? 'common.loading' : 'composerAdd.loadError')}
              </div>
            )}
            <div className={styles.slashPanelBody}>
              <div
                ref={listRef}
                className={styles.slashList}
                onScroll={() => setHoverDetail(null)}
              >
                {menu.items.map((item, index) => {
                  const plan = rowPlans[index];
                  const display = resolveSlashItemDisplay(
                    item,
                    menu.kind,
                    commandsByName,
                    skillsByName,
                  );
                  return (
                    <div
                      key={`${item.id}:${index}`}
                      className={styles.slashEntry}
                    >
                      {plan.showHeader && (
                        <>
                          {plan.showDivider && (
                            <div className={styles.slashSection} />
                          )}
                          <div className={styles.slashSectionHeader}>
                            <span>{item.section}</span>
                            {plan.count > 0 ? (
                              <span className={styles.slashSectionCount}>
                                {plan.count}
                              </span>
                            ) : null}
                          </div>
                        </>
                      )}
                      <button
                        ref={(node) => {
                          itemRefs.current[index] = node;
                        }}
                        type="button"
                        role="option"
                        aria-selected={index === menu.selectedIndex}
                        data-has-description={item.detail ? '' : undefined}
                        className={`${styles.slashItem} ${
                          index === menu.selectedIndex
                            ? styles.slashItemActive
                            : ''
                        }`}
                        onMouseEnter={(event) => {
                          if (mobile) return;
                          onSelect(index);
                          const detail = item.detail?.trim()
                            ? item.detail
                            : undefined;
                          if ((!detail && !display.extensionName) || stacked) {
                            setHoverDetail(null);
                            return;
                          }
                          hoverAnchorRef.current = event.currentTarget;
                          const rowRect =
                            event.currentTarget.getBoundingClientRect();
                          const boundaryRect =
                            collisionBoundary?.getBoundingClientRect();
                          const left = boundaryRect?.left ?? 0;
                          const right =
                            boundaryRect?.right ?? window.innerWidth;
                          const top = boundaryRect?.top ?? 0;
                          const bottom =
                            boundaryRect?.bottom ?? window.innerHeight;
                          const detailWidth = Math.min(320, right - left - 24);
                          const side =
                            right - rowRect.right >= detailWidth + 8
                              ? 'right'
                              : rowRect.left - left >= detailWidth + 8
                                ? 'left'
                                : rowRect.top - top >= bottom - rowRect.bottom
                                  ? 'top'
                                  : 'bottom';
                          setHoverDetail({
                            label: display.detailLabel,
                            extensionName: display.extensionName,
                            detail,
                            side,
                          });
                        }}
                        onMouseDown={(event) => {
                          onPanelInteractStart?.();
                          event.preventDefault();
                          event.stopPropagation();
                        }}
                        onClick={(event) => {
                          event.preventDefault();
                          event.stopPropagation();
                          onAccept(index);
                        }}
                      >
                        <span className={styles.slashCommand}>
                          {display.menuLabel}
                          {item.argumentHint && (
                            <span className={styles.slashArgumentHint}>
                              {' '}
                              {item.argumentHint}
                            </span>
                          )}
                        </span>
                        {item.detail && (
                          <span className={styles.slashDescription}>
                            {item.detail}
                          </span>
                        )}
                      </button>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
        </PopoverContent>
      </Popover>
      <Popover
        open={!stacked && Boolean(hoverDetail)}
        onOpenChange={(open) => {
          if (!open) setHoverDetail(null);
        }}
      >
        <PopoverAnchor
          virtualRef={
            hoverAnchorRef as RefObject<{ getBoundingClientRect(): DOMRect }>
          }
        />
        {hoverDetail && (
          <PopoverContent
            ref={detailRef}
            side={hoverDetail.side}
            align="start"
            sideOffset={8}
            collisionPadding={12}
            collisionBoundary={collisionBoundary ?? undefined}
            className="duration-0 data-open:animate-none data-closed:animate-none"
            data-web-shell-slash-detail
            onOpenAutoFocus={(event) => event.preventDefault()}
            onCloseAutoFocus={(event) => event.preventDefault()}
            onMouseLeave={(event) => {
              const nextTarget = event.relatedTarget;
              if (
                nextTarget instanceof Node &&
                panelRef.current?.contains(nextTarget)
              ) {
                return;
              }
              setHoverDetail(null);
            }}
          >
            <div className={styles.slashDetail}>
              <div className={styles.slashDetailCommand}>
                {hoverDetail.label}
              </div>
              {hoverDetail.extensionName && (
                <div className={styles.slashDetailExtension}>
                  <span className={styles.slashDetailExtensionLabel}>
                    <BlocksIcon
                      className={styles.slashDetailExtensionIcon}
                      aria-hidden="true"
                    />
                    {t('skills.extension')}
                  </span>
                  <span className={styles.slashDetailExtensionName}>
                    {hoverDetail.extensionName}
                  </span>
                </div>
              )}
              {hoverDetail.detail && (
                <div className={styles.slashDetailText}>
                  {hoverDetail.detail}
                </div>
              )}
            </div>
          </PopoverContent>
        )}
      </Popover>
    </>
  );
}

// 【補足】コンポーザー本体のコンポーネント。
// memo() は props が変わらない限り再レンダリングを省く（親のチャット画面は頻繁に更新されるため）。
// forwardRef() で親から ref を受け取り、useImperativeHandle で EditorHandle（focus や挿入などの
// 命令的 API）を公開する。Java で言えば「外部から呼べるメソッドを持つ UI 部品」に近い。
// 処理の大まかな流れ:
//   1. props とホストのカスタマイズ（useWebShellCustomization）を読み、アップロード先を解決
//   2. useComposerCore() で入力欄・送信・スラッシュ/@ メニュー・履歴などの状態を構築
//   3. 音声入力、ドラッグ&ドロップ、追加メニュー、モード/モデル/推論/Plan/ワークフローの各コントロールを準備
//   4. デスクトップ/タッチ/シンプル表示に応じたレイアウトで JSX を返す
export const ChatEditor = memo(
  forwardRef<EditorHandle, ChatEditorProps>(function ChatEditor(props, ref) {
    const {
      onSubmit,
      onInputTextChange,
      onAttachmentsChange,
      btwEnabled = false,
      onCycleMode,
      cycleModeOnTab = false,
      onToggleShortcuts,
      onCancel,
      isRunning = false,
      isPreparing = false,
      cancelArmed = false,
      disabled = false,
      submitDisabled = false,
      placeholderText = 'Type a message...',
      commands,
      skills = [],
      onSkillsOpenChange,
      skillsLoading = false,
      skillsLoadError = false,
      skillsLoaded = false,
      slashCommandCategoryOrder,
      slashArgumentCompleter,
      autoSubmitSlashCommands = false,
      queuedMessages = [],
      onPopQueuedMessages,
      currentMode = 'default',
      availableModes = EXECUTION_APPROVAL_MODES,
      planMode = false,
      modeControlsDisabled = false,
      planControlsDisabled = modeControlsDisabled,
      onTogglePlan,
      currentModel = '',
      modelControlsDisabled = false,
      gitBranch,
      gitContextControl,
      gitWorktree,
      gitCwd,
      gitModeIntent,
      onGitModeIntentChange,
      gitWorktreeRoot,
      gitStatus,
      onOpenGitDiff,
      onOpenCommit,
      onOpenWorktrees,
      onOpenLog,
      onCreateWorktreeBranch,
      onHandoff,
      workspaceName,
      workspaceTitle,
      workspaceColor,
      chatWidthMode = '1000',
      showChatWidthToggle = true,
      visibleToolbarActions,
      liveVoicePortalContainer,
      contextChipPlacement = 'toolbar',
      tokenCount = 0,
      contextWindow = 0,
      contextUsageAlwaysVisible = false,
      contextUsageKnown,
      onShowContextUsage,
      onOpenContextUsage,
      contextUsageControls,
      modelRefresh,
      modelPickerScope,
      availableModels = [],
      unavailableModels,
      mountUnavailableModelTooltip,
      onSelectMode,
      onSelectModel,
      workflowMode,
      workflowModeStatus,
      workflowModePending,
      onWorkflowModeChange,
      reasoning,
      onSelectReasoningEffort,
      workspaces,
      selectedWorkspaceCwd,
      workspaceSelectionDisabled = false,
      workspaceSelectorAlwaysVisible = false,
      workspaceMenuItems,
      onSelectWorkspace,
      onSelectHostedWorkspace,
      scratchWorkspaceSupported = false,
      existingFolderWorkspaceSupported = false,
      standaloneTargetSupported = false,
      selectedStandaloneTarget = false,
      onSelectStandaloneTarget,
      workspaceMutationBusy = false,
      onCreateScratchWorkspace,
      onOpenExistingWorkspace,
      atWorkspaceCwd,
      composerScopeKey,
      disableLegacyHistoryFallback,
      shellModeEnabled = true,
      workspaceFeaturesEnabled = true,
      fileReferenceActions,
      fileUploadTarget,
      persistFileReferences,
      attachmentsEnabled = workspaceFeaturesEnabled,
      onChatWidthModeChange,
      onFocusFooter,
      dialogOpen = false,
      followupState,
      onAcceptFollowup,
      onDismissFollowup,
      sessionId,
      sessionName,
      composerInput,
      composerInputVersion,
      builtinAtProviders,
      atProviders,
      composerTagIcons,
      voiceTarget,
      voiceStatusRevision,
      composerIntegrations,
      onImageIngestionNotice,
      onImagePreview,
      onAttachmentPreview,
      compactOverlays = false,
    } = props;

    const {
      renderComposerToolbarStart: ToolbarStart,
      renderComposerToolbarEnd: ToolbarEnd,
      renderComposerToolbarRight: ToolbarRight,
      hostOwnsAddMenu = false,
      renderComposerTag,
      renderComposerTagTooltip,
      onComposerTagClick,
      parseUserMessageContent,
      builtinAtProviders: contextBuiltinAtProviders,
      atProviders: contextAtProviders,
      fileUploadEnabled,
      fileUploadDirectory,
      fileDropAction,
      composerVariant = 'default',
      composerGlowEnabled = true,
      modelPicker,
    } = useWebShellCustomization();
    const [advancedMode, setAdvancedMode] = useState(false);
    const simpleVariantEnabled = composerVariant === 'simple';
    const isSimple = simpleVariantEnabled && !advancedMode;
    // At-mention provider props win when set (main composer). Split-view
    // ChatPane omits them and falls back to the App-level customization
    // context. (Unlike the providers, file upload control comes ONLY from
    // the customization context — no prop override exists.)
    // @ メンションのプロバイダーは props が指定されていればそれを優先する（メインのコンポーザー）。
    // 分割表示の ChatPane は props を省略し、App レベルのカスタマイズコンテキストにフォールバックする。
    // （プロバイダーと違い、ファイルアップロードの制御はカスタマイズコンテキストからのみ来る。props での上書き手段は無い。）
    const resolvedBuiltinAtProviders =
      builtinAtProviders ?? contextBuiltinAtProviders;
    const resolvedAtProviders = atProviders ?? contextAtProviders;

    // File-upload picker. The @ panel's "Upload file" item reports the browsed
    // directory; we click a hidden <input type="file"> so the browser treats it
    // as part of the user gesture, then upload into that directory.
    // ファイルアップロード用ピッカー。@ パネルの「ファイルをアップロード」項目が閲覧中のディレクトリを通知し、
    // こちらは非表示の <input type="file"> をクリックする（ブラウザにユーザー操作の一部と見なさせるため）。
    // その後、そのディレクトリへアップロードする。
    // 【補足】ブラウザはユーザー操作（クリック等）の延長でないとファイル選択ダイアログを開かせない。
    const fileInputRef = useRef<HTMLInputElement | null>(null);
    const uploadPickerTargetRef = useRef('.');
    const uploadPickerTargetKeyRef = useRef('');
    const uploadPickerRestoreRef = useRef<(() => void) | undefined>(undefined);

    // Resolve the upload target BEFORE useComposerCore so the @ panel's upload
    // item can be capability-gated (hidden on daemons without the feature).
    // useComposerCore より先にアップロード先を解決しておくことで、@ パネルのアップロード項目を
    // デーモンの機能（capability）で出し分けられる（機能のないデーモンでは非表示）。
    // 【補足】解決順序:
    //   1. ホスト設定で fileUploadEnabled === false なら無効
    //   2. props の fileUploadTarget.client があればそれを使う（Managed 等の明示ターゲット）
    //   3. デーモンが workspace_file_upload 機能を持つことが前提
    //   4. atWorkspaceCwd 指定時はそのワークスペース（一意かつ信頼済み）、無ければ primary ワークスペース
    // 信頼（trusted）されていないワークスペースへの書き込みを防ぐセキュリティ上のチェックでもある。
    const uploadWorkspace = useOptionalComposerWorkspace();
    const uploadTarget = useMemo(() => {
      // The host switch also applies to an explicitly scoped Managed target;
      // daemon targets require their own capability and trust checks below.
      // ホスト側のスイッチは明示的にスコープされた Managed ターゲットにも適用される。
      // デーモンのターゲットは下で独自の機能チェックと信頼チェックを要する。
      if (fileUploadEnabled === false) return undefined;
      if (fileUploadTarget?.client) return fileUploadTarget;
      if (!uploadWorkspace || !workspaceFeaturesEnabled) return undefined;
      const features = uploadWorkspace.capabilities?.features ?? [];
      if (!features.includes('workspace_file_upload')) return undefined;
      if (atWorkspaceCwd) {
        if (!features.includes('workspace_qualified_rest_core'))
          return undefined;
        // The selected workspace must be present exactly once and trusted.
        // 選択中のワークスペースはちょうど 1 件存在し、かつ信頼済みでなければならない。
        const matches = (uploadWorkspace.capabilities?.workspaces ?? []).filter(
          (w) => w.cwd === atWorkspaceCwd,
        );
        if (matches.length !== 1 || matches[0].trusted === false)
          return undefined;
        return {
          client: uploadWorkspace.client.workspaceByCwd(atWorkspaceCwd),
          targetKey: atWorkspaceCwd,
          createReference: undefined,
        };
      }
      const primaryMatches = (
        uploadWorkspace.capabilities?.workspaces ?? []
      ).filter((workspace) => workspace.primary);
      if (primaryMatches.length !== 1 || primaryMatches[0].trusted !== true)
        return undefined;
      return {
        client: uploadWorkspace.client,
        targetKey: '<primary>',
        createReference: undefined,
      };
    }, [
      uploadWorkspace,
      atWorkspaceCwd,
      fileUploadEnabled,
      fileUploadTarget,
      workspaceFeaturesEnabled,
    ]);
    const uploadEnabled = uploadTarget !== undefined;
    const maxUploadBytes =
      fileUploadTarget?.maxBytes ??
      uploadWorkspace?.capabilities?.limits?.maxWorkspaceFileUploadBytes ??
      50 * 1024 * 1024;
    const uploadTargetKey = `${sessionId ?? '<no-session>'}:${
      uploadTarget?.targetKey ?? '<none>'
    }`;
    const [pendingDropFiles, setPendingDropFiles] = useState<File[] | null>(
      null,
    );
    // 【補足】pendingDropFiles は「添付するかアップロードするか」をユーザーに尋ねる確認ダイアログ用の
    // 一時保持。前提（無効化、ターゲット、添付可否、ドロップ時の既定動作）が変わったら破棄する。
    useLayoutEffect(() => {
      setPendingDropFiles(null);
    }, [disabled, uploadTargetKey, attachmentsEnabled, fileDropAction]);

    // -- File upload ----------------------------------------------------------
    // The hook's cancel/reset granularity includes the session: ChatEditor is
    // shared across sessions (a switch swaps the doc in the same EditorView),
    // so an upload that survives a same-workspace session switch would append
    // its @file reference to the other session's draft.
    // フックのキャンセル/リセット単位にはセッションも含める。ChatEditor は複数セッションで共有され
    // （切り替えると同じ EditorView 内でドキュメントだけが差し替わる）、同じワークスペース内の
    // セッション切り替えを生き延びたアップロードが、別セッションの下書きに @file 参照を追記してしまうため。
    // 【補足】そのため targetKey は `${sessionId}:${ワークスペース}` の形で作っている（uploadTargetKey）。
    const fileUpload = useFileUpload({
      client: uploadTarget?.client,
      maxBytes: maxUploadBytes,
      targetKey: uploadTargetKey,
    });

    const triggerFilePicker = useCallback(
      (targetDir: string, restoreQuery?: () => void) => {
        uploadPickerTargetRef.current = targetDir;
        uploadPickerTargetKeyRef.current = uploadTargetKey;
        uploadPickerRestoreRef.current = restoreQuery;
        fileInputRef.current?.click();
      },
      [uploadTargetKey],
    );

    // A pending picker restore belongs to the CURRENT target's draft. Flush
    // it before a target change (session switch, capability flip) persists or
    // replaces the doc: afterwards the editor holds another draft, and the
    // layout effect runs before the composer's passive session-swap effect
    // saves the outgoing draft. Also covers the picker being torn down while
    // the OS dialog is open — no cancel/change event will ever arrive.
    // 保留中のピッカー復元処理は「現在の」ターゲットの下書きに属する。ターゲット変更（セッション切替、
    // 機能フラグの変化）でドキュメントが保存・置換される前に実行しておく。変更後のエディタは別の下書きを
    // 持っており、かつこのレイアウトエフェクトは、出ていく下書きを保存するコンポーザーの受動的な
    // セッション切替エフェクト（useEffect）より先に走るため。OS のダイアログが開いたままピッカーが
    // 破棄された場合（cancel/change イベントが二度と来ない）もこれでカバーする。
    // 【補足】restore は @ パネルが削除した入力中のクエリ文字列を元に戻す関数。
    useLayoutEffect(() => {
      const restore = uploadPickerRestoreRef.current;
      uploadPickerRestoreRef.current = undefined;
      restore?.();
    }, [uploadTargetKey]);

    // 【補足】タグのクリック処理。プレビュー可能なファイルタグなら右パネルでの添付プレビューを要求し、
    // その後ホスト定義の onComposerTagClick にも通知する。
    const handleComposerTagClick = useCallback(
      (info: Parameters<NonNullable<typeof onComposerTagClick>>[0]) => {
        if (isPreviewableFileComposerTag(info.tag)) {
          onAttachmentPreview?.({
            name: info.tag.value.split(/[\\/]/).pop() ?? info.tag.value,
            workspacePath: info.tag.value,
          });
        }
        onComposerTagClick?.(info);
      },
      [onAttachmentPreview, onComposerTagClick],
    );

    const [voiceActive, setVoiceActive] = useState(false);
    const voiceButtonRef = useRef<VoiceButtonHandle>(null);
    // Assigned below once insertVoiceText exists; useComposerCore awaits it
    // before a user-initiated submit so dictation lands in the sent message.
    // insertVoiceText ができた後（下のほう）で代入される。useComposerCore はユーザー操作による送信の前に
    // これを await し、音声入力（ディクテーション）の内容が送信メッセージに入るようにする。
    const prepareVoiceSubmitRef = useRef<() => Promise<void>>(async () => {});
    // 【補足】コンポーザーの中核状態を生成する。エディタ（CodeMirror またはモバイル用 textarea）、
    // 送信、スラッシュ/@ メニュー、入力履歴、画像/ファイル添付、フォローアップ提案などを
    // まとめて管理し、戻り値 core から状態・ハンドラー・ref を取り出して以降の UI で使う。
    // 定義は ../hooks/useComposerCore.ts。
    const core = useComposerCore({
      onSubmit,
      // Only install the finalizer while a capture is active (voiceActive
      // stays true through transcribing), so plain typed sends keep the
      // synchronous submit path.
      // 録音中（文字起こし中も voiceActive は true のまま）だけ確定処理（finalizer）を差し込む。
      // こうすることで普通にタイプした送信は同期的な送信経路のままになる。
      prepareSubmit: voiceActive
        ? () => prepareVoiceSubmitRef.current()
        : undefined,
      onInputTextChange,
      onCycleMode,
      cycleModeOnTab,
      onToggleShortcuts,
      disabled,
      submitDisabled,
      fileDragEnabled: attachmentsEnabled,
      placeholderText,
      commands,
      skills,
      allowEmptySlashMenu:
        Boolean(onSkillsOpenChange) &&
        (!skillsLoaded || skillsLoading || skillsLoadError),
      slashCommandCategoryOrder,
      slashArgumentCompleter,
      autoSubmitSlashCommands,
      queuedMessages,
      onPopQueuedMessages,
      currentMode,
      onFocusFooter,
      dialogOpen: dialogOpen || pendingDropFiles !== null,
      followupState,
      onAcceptFollowup,
      onDismissFollowup,
      sessionId,
      sessionName,
      composerInput,
      composerInputVersion,
      builtinAtProviders: resolvedBuiltinAtProviders,
      atProviders: resolvedAtProviders,
      atWorkspaceCwd,
      composerScopeKey,
      disableLegacyHistoryFallback:
        disableLegacyHistoryFallback ?? composerScopeKey === 'standalone',
      shellModeEnabled,
      attachmentsEnabled,
      workspaceFeaturesEnabled,
      fileReferenceActions,
      persistFileReferences,
      composerTagIcons,
      parseUserMessageContent,
      renderComposerTag,
      renderComposerTagTooltip,
      onComposerTagClick,
      onFileTagClick: handleComposerTagClick,
      onImageIngestionNotice,
      onFileUploadRequest: uploadEnabled ? triggerFilePicker : undefined,
      workspaceUploadBusy: fileUpload.isBusy,
      editorTheme: CHAT_EDITOR_THEME,
    });

    const { t, language } = useI18n();
    const theme = useTheme();
    const composerId = useId();
    const pickerContext = useMemo<ModelPickerContext>(
      () => ({
        composerId,
        sessionId: modelPickerScope?.sessionId,
        workspaceId: modelPickerScope?.workspaceId,
        workspaceCwd: modelPickerScope?.workspaceCwd,
        daemonBaseUrl: modelPickerScope?.daemonBaseUrl,
        currentModelId: currentModel || undefined,
        language,
        theme,
      }),
      [
        composerId,
        modelPickerScope?.sessionId,
        modelPickerScope?.workspaceId,
        modelPickerScope?.workspaceCwd,
        modelPickerScope?.daemonBaseUrl,
        currentModel,
        language,
        theme,
      ],
    );

    // 【補足】親が持つ ref に core.handle（EditorHandle: focus/挿入/テキスト取得など）を公開する。
    useImperativeHandle(ref, () => core.handle, [core.handle]);

    const addComposerTags = core.addTags;
    const clearImageDragState = core.clearImageDragState;
    const focusComposer = core.focus;
    const getComposerText = core.getText;
    const insertComposerText = core.insertText;
    const ingestFiles = core.ingestFiles;
    // 【補足】アップロード完了後に、そのファイルへの @ 参照タグを入力欄の末尾に挿入する。
    // ホストが createReference を用意していればそれでタグを作り、無ければ標準の file タグを作る。
    const insertUploadReference = useCallback(
      (path: string) => {
        const serialized = fileReferenceInsertText(path).trim();
        addComposerTags(
          [
            uploadTarget?.createReference?.(path) ?? {
              id: `file:${serialized}`,
              kind: 'file',
              value: path,
              serialized,
            },
          ],
          { placement: 'inline', position: 'end' },
        );
      },
      [addComposerTags, uploadTarget],
    );
    // 【補足】アップロード項目の状態（pending/uploading/done/error）を表示用文字列に変換する。
    // switch がユニオン型の全ケースを網羅しているため、TypeScript は戻り値漏れを指摘しない。
    const uploadStatusText = (upload: FileUploadItem): string => {
      switch (upload.status) {
        case 'pending':
          return t('composer.upload.pending');
        case 'uploading':
          return `${t('composer.upload.uploading')} ${Math.round(
            upload.progress * 100,
          )}%`;
        case 'done':
          return upload.resultPath !== undefined &&
            upload.resultPath !== upload.targetPath
            ? `${t('composer.upload.renamed')} ${upload.resultPath}`
            : t('composer.upload.done');
        case 'error':
          return (
            upload.error ??
            (upload.errorCode === 'tooLarge'
              ? t('composer.upload.error.tooLarge', {
                  limit: `${Math.round(maxUploadBytes / (1024 * 1024))} MiB`,
                })
              : upload.errorCode === 'noDaemon'
                ? t('composer.upload.error.noDaemon')
                : upload.errorCode === 'tooManyFiles'
                  ? t('composer.upload.error.tooManyFiles', {
                      count: upload.skippedCount ?? 0,
                    })
                  : t('composer.upload.error'))
          );
      }
    };
    const [uploadDragActive, setUploadDragActive] = useState(false);
    const uploadDragDepthRef = useRef(0);
    // 【補足】ドロップでアップロードするか。添付機能が無効、またはドロップ既定動作が 'attach' 以外のときに有効。
    // dragenter/dragleave は子要素の出入りでも発火するため、深さカウンタ（uploadDragDepthRef）で
    // 実際にコンポーザー外へ出たかを判定してハイライト表示を管理する。
    const uploadDropEnabled =
      uploadEnabled && (!attachmentsEnabled || fileDropAction !== 'attach');
    const handleUploadDragEnter = useCallback(
      (event: ReactDragEvent<HTMLDivElement>) => {
        if (
          !uploadDropEnabled ||
          disabled ||
          !event.dataTransfer.types.includes('Files')
        )
          return;
        event.preventDefault();
        uploadDragDepthRef.current += 1;
        setUploadDragActive(true);
      },
      [uploadDropEnabled, disabled],
    );
    const handleUploadDragOver = useCallback(
      (event: ReactDragEvent<HTMLDivElement>) => {
        if (
          !uploadDropEnabled ||
          disabled ||
          !event.dataTransfer.types.includes('Files')
        )
          return;
        event.preventDefault();
      },
      [uploadDropEnabled, disabled],
    );
    const handleUploadDragLeave = useCallback(() => {
      if (uploadDragDepthRef.current === 0) return;
      uploadDragDepthRef.current = Math.max(0, uploadDragDepthRef.current - 1);
      if (uploadDragDepthRef.current === 0) setUploadDragActive(false);
    }, []);
    const clearUploadDragState = useCallback(() => {
      uploadDragDepthRef.current = 0;
      setUploadDragActive(false);
    }, []);
    // Shell regions outside the drop-handling surface (e.g. the upload
    // strip) must still cancel file drags; an uncancelled drop navigates
    // the tab to the file, tearing down the SPA mid-turn.
    // ドロップ処理を担う領域の外にあるシェル部分（アップロード状況の帯など）でもファイルのドラッグを
    // キャンセルしなければならない。キャンセルされないドロップはタブがそのファイルへ遷移してしまい、
    // 応答の途中で SPA が破棄されてしまう。
    const cancelShellFileDrag = useCallback(
      (event: ReactDragEvent<HTMLDivElement>) => {
        if (event.dataTransfer.types.includes('Files')) event.preventDefault();
      },
      [],
    );
    // `uploadFiles` is a stable callback from the hook; depend on it (not the
    // freshly-created `fileUpload` object) so these handlers are not rebuilt
    // on every render.
    // `uploadFiles` はフックが返す安定したコールバック。毎回新しく作られる `fileUpload` オブジェクトではなく
    // こちらに依存させることで、下のハンドラーが毎レンダリングで作り直されないようにする。
    const uploadFiles = fileUpload.uploadFiles;
    // 【補足】ファイルドロップの振り分け:
    //   - ファイル以外（テキスト等）や、アップロード不可/0 件 → 既存の画像・添付処理（core 側）に委ねる
    //   - 確認ダイアログ表示中、または無効化中 → ドロップを握りつぶす（ブラウザ遷移防止）
    //   - fileDropAction が 'upload' → ワークスペースへアップロード、'attach' → 添付として取り込む
    //   - それ以外（未指定）→ pendingDropFiles に保持して確認ダイアログを出す
    const handleUploadDrop = useCallback(
      (event: ReactDragEvent<HTMLDivElement>) => {
        if (!event.dataTransfer.types.includes('Files')) {
          core.imageTransferHandlers.onDropCapture(event);
          return;
        }
        const files = collectDroppedFiles(event.dataTransfer);
        uploadDragDepthRef.current = 0;
        setUploadDragActive(false);
        if (pendingDropFiles !== null) {
          event.preventDefault();
          event.stopPropagation();
          return;
        }
        if (disabled) {
          // Cancel the drop itself; otherwise the browser navigates the tab
          // to the dropped file, tearing down the Web Shell SPA mid-turn.
          // ドロップ自体はキャンセルする。そうしないとブラウザがタブをドロップされたファイルへ遷移させ、
          // 応答の途中で Web Shell の SPA が破棄されてしまう。
          event.preventDefault();
          return;
        }
        if (!uploadEnabled || files.length === 0) {
          if (attachmentsEnabled) {
            core.imageTransferHandlers.onDropCapture(event);
          } else {
            event.preventDefault();
          }
          return;
        }
        clearImageDragState();
        event.preventDefault();
        event.stopPropagation();
        if (!attachmentsEnabled || fileDropAction === 'upload') {
          uploadFiles(files, fileUploadDirectory ?? '.', insertUploadReference);
          focusComposer();
        } else if (fileDropAction === 'attach') {
          ingestFiles(files);
          focusComposer();
        } else {
          setPendingDropFiles(files);
        }
      },
      [
        core.imageTransferHandlers,
        clearImageDragState,
        disabled,
        attachmentsEnabled,
        fileDropAction,
        focusComposer,
        fileUploadDirectory,
        ingestFiles,
        insertUploadReference,
        uploadFiles,
        pendingDropFiles,
        uploadEnabled,
      ],
    );
    const referenceDroppedFiles = useCallback(() => {
      if (!pendingDropFiles) return;
      ingestFiles(pendingDropFiles);
      setPendingDropFiles(null);
    }, [ingestFiles, pendingDropFiles]);
    const uploadDroppedFiles = useCallback(() => {
      if (!pendingDropFiles) return;
      uploadFiles(
        pendingDropFiles,
        fileUploadDirectory ?? '.',
        insertUploadReference,
      );
      setPendingDropFiles(null);
    }, [
      fileUploadDirectory,
      insertUploadReference,
      pendingDropFiles,
      uploadFiles,
    ]);
    // -- Composer add menu (`+`) ---------------------------------------------
    // -- コンポーザーの追加メニュー（`+`） --
    // 【補足】ファイル添付/アップロード、参照挿入、スキルの先頭挿入、/btw 化、Plan やワークフローの切替を
    // まとめたメニュー（./composer/AddMenu.tsx）。シンプル表示か、ホストが 'addMenu' を列挙したときに出す。
    const showAddMenuAction =
      !hostOwnsAddMenu &&
      (isSimple || visibleToolbarActions?.includes('addMenu'));
    const getAddMenuWorkspaceActions = useCallback(
      () => core.workspaceActionsRef.current,
      [core.workspaceActionsRef],
    );
    const handleAddMenuFiles = useCallback(
      (files: File[], destination: 'attach' | 'upload') => {
        if (destination === 'upload') {
          if (!uploadEnabled) return;
          uploadFiles(files, fileUploadDirectory ?? '.', insertUploadReference);
        } else {
          ingestFiles(files);
        }
        focusComposer();
      },
      [
        fileUploadDirectory,
        focusComposer,
        ingestFiles,
        insertUploadReference,
        uploadEnabled,
        uploadFiles,
      ],
    );
    const handleAddMenuInsertReference = useCallback(
      async (tag: WebShellComposerTag) => {
        const actions = core.workspaceActionsRef.current;
        try {
          if (tag.kind === 'file' && actions?.prepareFileReference) {
            tag = await actions.prepareFileReference(tag);
            if (core.workspaceActionsRef.current !== actions) return;
          }
        } catch {
          return;
        }
        addComposerTags([tag], { placement: 'inline', position: 'end' });
        const view = core.viewRef.current;
        if (view) {
          view.dispatch({
            selection: { anchor: view.state.doc.length },
            scrollIntoView: true,
          });
        }
        focusComposer();
      },
      [addComposerTags, core.viewRef, core.workspaceActionsRef, focusComposer],
    );
    const handleAddMenuPrependSkill = useCallback(
      (invocation: string) => {
        const view = core.viewRef.current;
        const spec = computePrependSkillTransaction(
          view ? view.state.doc.toString() : core.getText(),
          invocation,
        );
        if (!spec) return focusComposer();
        if (view) {
          view.dispatch(spec);
          view.focus();
        } else {
          core.mobileComposer?.textareaRef.current?.setSelectionRange(0, 0);
          core.insertText(spec.changes.insert);
        }
      },
      [core, focusComposer],
    );
    // 【補足】入力中のテキストを `/btw ...`（メインの会話に影響しない、ちょっとした横道の質問。packages/cli/src/ui/commands/btwCommand.ts 参照）に変換する。
    // 既に /btw で始まっていれば表記だけ正規化する。シェルモードや添付がある場合などは何もしない。
    const handleAddMenuBtw = () => {
      if (
        !btwEnabled ||
        disabled ||
        isPreparing ||
        core.shellMode ||
        core.pendingImageBatchCount > 0 ||
        core.handle.hasAttachments()
      ) {
        return;
      }
      const text = core.getText();
      const prefix = /^\s*\/btw(?=\s|$)/i;
      const nextText = prefix.test(text)
        ? text.replace(prefix, '/btw')
        : `/btw ${text}`;
      if (nextText !== text) core.setText(nextText);
      focusComposer();
    };
    const handleUploadPickerChange = useCallback(
      (event: ReactChangeEvent<HTMLInputElement>) => {
        const files = Array.from(event.target.files ?? []);
        const targetDir = uploadPickerTargetRef.current;
        const capturedKey = uploadPickerTargetKeyRef.current;
        const restore = uploadPickerRestoreRef.current;
        uploadPickerRestoreRef.current = undefined;
        event.target.value = '';
        // Only upload if the target workspace is unchanged since the picker
        // opened; otherwise a stale directory path would land in the newly
        // selected workspace (the hook's generation cancel only clears items
        // already queued, not this fresh call).
        // ピッカーを開いてからターゲットのワークスペースが変わっていない場合だけアップロードする。
        // 変わっていると古いディレクトリパスが新しく選ばれたワークスペースに書き込まれてしまう
        // （フックの世代キャンセルは既にキューにある項目を消すだけで、この新規呼び出しは止めない）。
        if (
          files.length > 0 &&
          capturedKey !== '' &&
          capturedKey === uploadTargetKey
        ) {
          const queued = uploadFiles(files, targetDir, insertUploadReference);
          if (queued === 0) {
            // Every chosen file was rejected locally (e.g. all oversized):
            // the picker closed without any upload, so give the query back.
            // 選んだファイルがすべてローカルで拒否された（例: 全部サイズ超過）。何もアップロードせずに
            // ピッカーが閉じた扱いなので、クエリ文字列を戻す。
            restore?.();
          }
        } else {
          // The @ panel deleted the mention query before opening the picker.
          // A blocked or empty selection must give it back, like the native
          // cancel path does, instead of silently eating the typed text.
          // @ パネルはピッカーを開く前にメンションのクエリを削除している。ブロックされた選択や空の選択では、
          // ネイティブのキャンセル経路と同じくそれを戻さなければならない（入力した文字を黙って消さないため）。
          restore?.();
        }
      },
      [uploadFiles, insertUploadReference, uploadTargetKey],
    );
    useEffect(() => {
      // React only wires `cancel` on <dialog>; the file input needs a native
      // listener. `cancel` does not bubble, so delegation cannot see it.
      // React は `cancel` イベントを <dialog> にしか結び付けないため、ファイル入力にはネイティブの
      // リスナーが必要。`cancel` はバブリングしないので、React のイベント委譲では捕捉できない。
      const input = fileInputRef.current;
      if (!uploadEnabled || !input) return;
      const onCancel = () => {
        const restore = uploadPickerRestoreRef.current;
        uploadPickerRestoreRef.current = undefined;
        restore?.();
      };
      input.addEventListener('cancel', onCancel);
      return () => input.removeEventListener('cancel', onCancel);
    }, [uploadEnabled]);

    useEffect(() => {
      if (!uploadDragActive) return;
      window.addEventListener('dragend', clearUploadDragState);
      window.addEventListener('blur', clearUploadDragState);
      return () => {
        window.removeEventListener('dragend', clearUploadDragState);
        window.removeEventListener('blur', clearUploadDragState);
      };
    }, [clearUploadDragState, uploadDragActive]);
    useEffect(() => {
      if (disabled || !uploadDropEnabled) clearUploadDragState();
    }, [clearUploadDragState, disabled, uploadDropEnabled]);

    useEffect(() => {
      onAttachmentsChange?.(core.hasAttachments);
    }, [core.hasAttachments, onAttachmentsChange]);

    const planDescriptionId = useId();
    const workflowChipDescriptionId = useId();
    const workflowSwitchDescriptionId = useId();
    // 【補足】承認モード選択ポップオーバーの行一覧。EXECUTION_APPROVAL_MODES の順序を保ったまま
    // availableModes に含まれるものだけを残す。yolo（全自動承認）は危険表示（danger）にする。
    const modeItems = useMemo<DropdownItem[]>(
      () =>
        EXECUTION_APPROVAL_MODES.filter((id) =>
          availableModes.includes(id),
        ).map((id) => ({
          id,
          label: getModeListLabel(id, t),
          description: t(`mode.desc.${id}`),
          icon: <ModeIcon mode={id} />,
          danger: id === 'yolo',
        })),
      [availableModes, t],
    );
    const modeItemIds = modeItems.map((item) => item.id).join(',');
    const [modeDropdownOpen, setModeDropdownOpen] = useState(false);
    // Focus held by the mode control is recorded rather than read back: the
    // trigger is natively disabled the moment the list empties or the
    // controls lock, and a focused element blurs to the body there and then,
    // as does a popover row whose row unmounts. Any focus inside the control
    // sets this; a blur that lands on another element ends the ownership, one
    // that lands nowhere (the body) does not.
    // モードコントロールがフォーカスを持っていたことは、後から読み取るのではなく記録しておく。
    // 一覧が空になる、またはコントロールがロックされた瞬間にトリガーはネイティブに disabled になり、
    // フォーカス中の要素はその場で body へ blur してしまう（行がアンマウントされたポップオーバー行も同様）。
    // コントロール内のどこかにフォーカスが入ればこれを立てる。別の要素へ移る blur は所有を終わらせるが、
    // 行き先の無い blur（body へ落ちる）は終わらせない。
    const modeControlHadFocusRef = useRef(false);
    // The control's last focused element — the trigger or a popover row. A
    // changed row set is not itself a loss: a widening, or a narrowing that
    // kept this element, takes nothing the user had, and handing off there
    // would steal focus back to the composer from wherever it landed.
    // コントロール内で最後にフォーカスされた要素（トリガーかポップオーバーの行）。行の集合が変わっただけでは
    // フォーカス喪失とはみなさない。行が増えた場合や、この要素を残したまま減った場合はユーザーから何も
    // 奪っておらず、そこで引き継ぎを行うと、フォーカスがどこにあろうとコンポーザーへ奪い返してしまうため。
    const modeControlFocusedElementRef = useRef<HTMLElement | null>(null);
    const previousModeItemIdsRef = useRef(modeItemIds);
    // 【補足】モードコントロールが消えた/無効化された/フォーカス中の行が消えたときのフォーカス引き継ぎ。
    // フォーカスが body に落ちると次の Tab がページ先頭からやり直しになるため、
    //   1. 入力欄が有効かつマウス等の精密ポインタなら入力欄へ
    //   2. そうでなければツールバー内の有効な別コントロールへ
    //   3. それも無ければ（入力欄が有効なら）入力欄へ
    // の順で移す。ユーザーが意図的に別の場所へ移したフォーカスは奪わない。
    useEffect(() => {
      const rowsChanged = previousModeItemIdsRef.current !== modeItemIds;
      previousModeItemIdsRef.current = modeItemIds;
      const gone = modeControlsDisabled || availableModes.length === 0;
      const focusedElement = modeControlFocusedElementRef.current;
      const focusedElementLost =
        focusedElement !== null && !focusedElement.isConnected;
      if (!gone && (!rowsChanged || !focusedElementLost)) return;
      // A narrowing keeps the picker open; only an empty or locked control
      // closes it.
      // 行が減っただけならピッカーは開いたまま。空になったかロックされたときだけ閉じる。
      if (gone) setModeDropdownOpen(false);
      const hadFocus = modeControlHadFocusRef.current;
      const toolbar = toolbarLeadingRef.current;
      const doc = toolbar?.ownerDocument;
      const active = getShadowAwareActiveElement(toolbar);
      if (active !== null && active !== doc?.body && active.isConnected) {
        // Focus that is anywhere but lost is somewhere the user put it. The
        // handoff takes it only from this instance's own mode control — the
        // picker's rows are portaled, so toolbar containment can never vouch
        // for them, but the recorded element can: only focus inside this
        // control sets it, and another instance's row can never match it —
        // and only once the control is gone: a row that survived a narrowing
        // and an enabled trigger both keep their focus.
        // 失われていないフォーカスは、ユーザーが置いた場所にある。引き継ぎがフォーカスを取るのは
        // このインスタンス自身のモードコントロールからだけ。ピッカーの行はポータル描画されるため
        // ツールバーに含まれるかでは判定できないが、記録した要素なら判定できる（このコントロール内の
        // フォーカスでしか記録されず、別インスタンスの行とは一致し得ない）。しかもコントロールが
        // 消えた後に限る。行が減っても生き残った行や、有効なトリガーはフォーカスを保持し続ける。
        if (!(active instanceof HTMLElement)) return;
        const inModeControl = active.closest(
          '[data-web-shell-mode-popover], [data-web-shell-mode-button]',
        );
        if (
          !gone ||
          !inModeControl ||
          (active !== modeControlFocusedElementRef.current &&
            toolbar?.contains(active) !== true)
        )
          return;
      } else if (!hadFocus) {
        // Nothing ties a body-level focus to this control without the record.
        // 記録が無ければ、body にあるフォーカスとこのコントロールを結び付けるものは何もない。
        return;
      }
      if (!disabled && !isCoarsePointerDevice()) {
        modeControlHadFocusRef.current = false;
        modeControlFocusedElementRef.current = null;
        focusComposer();
        return;
      }
      // The mode control itself is disabled, so it cannot be the target — and
      // nor can a disabled control beside it. With none focusable, the
      // enabled composer is still a better resting place than the body.
      // モードコントロール自体は無効化されているので移し先にはなれず、隣の無効なコントロールも同様。
      // フォーカス可能なものが無ければ、有効なコンポーザーのほうが body よりましな置き場所になる。
      const target = toolbar?.querySelector<HTMLElement>(
        '[data-web-shell-toolbar-popover-trigger]:not(:disabled), [data-web-shell-plan-button]:not(:disabled):not([aria-disabled])',
      );
      if (target) {
        modeControlHadFocusRef.current = false;
        modeControlFocusedElementRef.current = null;
        target.focus();
      } else if (!disabled) {
        modeControlHadFocusRef.current = false;
        modeControlFocusedElementRef.current = null;
        focusComposer();
      }
    }, [
      modeItemIds,
      availableModes.length,
      modeControlsDisabled,
      disabled,
      focusComposer,
    ]);
    const [modelDropdownOpen, setModelDropdownOpen] = useState(false);
    const mobileModelSheet = useIsLargeScreen(MODEL_SHEET_QUERY);
    useEffect(() => {
      // Model changes disable Sheet controls while it stays open for adjustments.
      // モデル変更中はシートのコントロールが無効になるが、調整のためシート自体は開いたままにする
      // （ポップオーバー表示のときだけ閉じる）。
      if (modelControlsDisabled && !mobileModelSheet)
        setModelDropdownOpen(false);
    }, [modelControlsDisabled, mobileModelSheet]);
    const [activeContextMenu, setActiveContextMenu] = useState<
      'workspace' | 'git' | 'branch' | null
    >(null);
    const [workspaceNewSubOpen, setWorkspaceNewSubOpen] = useState(false);
    const branchPickerPreservedStateRef =
      useRef<BranchPickerPreservedState | null>(null);
    const setContextMenuOpen = useCallback(
      (owner: 'workspace' | 'git' | 'branch', open: boolean) => {
        if (open) {
          setActiveContextMenu(owner);
          return;
        }
        setActiveContextMenu((current) => (current === owner ? null : current));
      },
      [],
    );
    // 【補足】空状態チップの Git モードポップオーバーで編集中の値（確定前の下書き）。
    // `as const` でリテラル型 'current' に固定し、ユニオン型の他の値と型が合うようにしている。
    const [gitModeDraft, setGitModeDraft] = useState({
      selectedMode: gitModeIntent?.mode ?? ('current' as const),
      branchName: gitModeIntent?.mode === 'branch' ? gitModeIntent.name : '',
    });
    const isMobile = Boolean(core.mobileComposer);
    // Touch-down blur guard shared by the mobile Send and Stop controls. Do
    // not dismiss the software keyboard between touch-down and click: the
    // resulting viewport resize would move the control out from under the same
    // tap before its click is dispatched (#12462).
    //
    // Gate it on the pointer that started the press, not the composer backend:
    // the history-search panel closes on an *unprevented* window `mousedown`
    // (useComposerCore's outside handler bails on `defaultPrevented`), so
    // swallowing a real mouse press would leave the panel open over the
    // just-sent draft. A finger always emits `touchstart` first — which closes
    // the panel — before the compatibility `mousedown`, so only touch presses
    // suppress the blur.
    //
    // 日本語
    // モバイルの送信ボタンと停止ボタンで共有する、タッチ押下時の blur 防止。タッチ押下からクリックまでの
    // 間にソフトウェアキーボードを閉じてはならない。閉じるとビューポートがリサイズされ、そのクリックが
    // 発火する前にボタンが指の下から移動してしまう（#12462）。
    //
    // 判定はコンポーザーの実装（CodeMirror/textarea）ではなく、押下を始めたポインタの種類で行う。
    // 履歴検索パネルは preventDefault されていない window の `mousedown` で閉じる（useComposerCore の
    // 外側クリック処理は `defaultPrevented` なら何もしない）ため、本物のマウス押下まで握りつぶすと
    // 送信したばかりの下書きの上にパネルが残ってしまう。指の場合は互換用の `mousedown` より先に必ず
    // `touchstart` が出て（そこでパネルが閉じる）、タッチ押下だけが blur を抑止する。
    const pressWasTouchRef = useRef(false);
    const touchDownGuard = {
      onTouchStart: () => {
        pressWasTouchRef.current = true;
      },
      onPointerDown: (event: ReactPointerEvent<HTMLButtonElement>) => {
        pressWasTouchRef.current = event.pointerType !== 'mouse';
      },
      onMouseDown: (event: ReactMouseEvent<HTMLButtonElement>) => {
        if (pressWasTouchRef.current) event.preventDefault();
      },
    };
    const [mobileFocused, setMobileFocused] = useState(false);
    const [expandedEditor, setExpandedEditor] = useState(false);
    const expandedSelectionRef = useRef<[number, number]>([0, 0]);
    const BranchPickerPopoverComponent =
      composerIntegrations?.BranchPickerPopover;
    const VoiceButtonComponent = composerIntegrations?.VoiceButton;
    const LiveVoiceButtonComponent = composerIntegrations?.LiveVoiceButton;

    const [liveVoiceOpen, setLiveVoiceOpen] = useState(false);
    const [liveVoiceSupported, setLiveVoiceSupported] = useState(false);
    useEffect(() => {
      if (!VoiceButtonComponent) {
        setVoiceActive(false);
      }
    }, [VoiceButtonComponent]);
    useEffect(() => {
      if (!LiveVoiceButtonComponent) {
        setLiveVoiceOpen(false);
        setLiveVoiceSupported(false);
      }
    }, [LiveVoiceButtonComponent]);
    useEffect(() => {
      setExpandedEditor(false);
    }, [sessionId, atWorkspaceCwd, disabled]);
    const containerRef = useRef<HTMLDivElement>(null);
    const slashPanelRef = useRef<HTMLDivElement>(null);
    const slashDetailRef = useRef<HTMLDivElement>(null);
    const atPanelRef = useRef<HTMLDivElement>(null);
    const toolbarRef = useRef<HTMLDivElement>(null);
    const toolbarLeadingRef = useRef<HTMLDivElement>(null);
    const toolbarRightRef = useRef<HTMLDivElement>(null);
    const toolbarStartRef = useRef<HTMLDivElement>(null);
    const toolbarEndRef = useRef<HTMLDivElement>(null);
    const toolbarRightCustomRef = useRef<HTMLDivElement>(null);
    const toolbarMeasurementsRef = useRef<HTMLDivElement>(null);
    const widthToggleRef = useRef<HTMLButtonElement>(null);
    const [widthToggleFits, setWidthToggleFits] = useState(false);
    const pendingVoiceInsertRef = useRef<{
      text: string;
      sessionId: string | undefined;
      workspaceCwd: string | undefined;
    } | null>(null);
    // 【補足】音声入力の文字起こし結果を入力欄へ挿入する。既存テキストの末尾が空白でなければ
    // 区切りの空白を足し、挿入後に末尾へ空白を付けて続けて話せるようにする。
    const insertVoiceText = useCallback(
      (text: string) => {
        const existing = getComposerText();
        const sep = existing && !/\s$/.test(existing) ? ' ' : '';
        insertComposerText(`${sep}${text} `);
        focusComposer();
      },
      [getComposerText, insertComposerText, focusComposer],
    );
    const insertVoiceTextRef = useRef(insertVoiceText);
    // Capture snapshots onInsert; use current state and reveal the editor
    // before insertion triggers focus and textarea sizing.
    // 音声キャプチャは onInsert を生成時点でスナップショットしてしまうため、ref 経由で常に最新の状態を使う。
    // シンプル表示で録音中なら、挿入がフォーカスや textarea のサイズ調整を引き起こす前にエディタを
    // 表示状態へ戻す（挿入は下の useLayoutEffect で、同じセッション/ワークスペースのときだけ行う）。
    insertVoiceTextRef.current = (text) => {
      if (isSimple && voiceActive) {
        pendingVoiceInsertRef.current = {
          text,
          sessionId,
          workspaceCwd: atWorkspaceCwd,
        };
        setVoiceActive(false);
      } else {
        insertVoiceText(text);
      }
    };
    // A send must include the active dictation: finalize the capture and
    // insert its transcript before the submit reads the draft. Insert
    // directly rather than through the deferred simple-mode path — the
    // submit follows in the same continuation, so there is no review step
    // that needs the editor revealed first.
    // 送信には進行中のディクテーションを含めなければならない。キャプチャを確定し、送信が下書きを読む前に
    // 文字起こしを挿入する。シンプル表示用の遅延経路ではなく直接挿入する。送信は同じ継続（await の後）で
    // 続くため、先にエディタを表示して確認させる段階が無いからだ。
    prepareVoiceSubmitRef.current = async () => {
      const text = await voiceButtonRef.current?.flush();
      const trimmed = text?.trim();
      if (trimmed) insertVoiceText(trimmed);
    };
    useLayoutEffect(() => {
      const pending = pendingVoiceInsertRef.current;
      if (voiceActive || !pending) return;
      pendingVoiceInsertRef.current = null;
      if (
        pending.sessionId === sessionId &&
        pending.workspaceCwd === atWorkspaceCwd
      ) {
        insertVoiceText(pending.text);
      }
    }, [voiceActive, sessionId, atWorkspaceCwd, insertVoiceText]);
    const [toolbarLabelVisibility, setToolbarLabelVisibility] = useState({
      workspaceSelect: false,
      workspace: false,
      gitBranchDetails: false,
      gitBranch: false,
      mode: false,
      plan: false,
      workflow: false,
      model: false,
    });
    const toolbarLabelVisibilityRef = useRef(toolbarLabelVisibility);
    toolbarLabelVisibilityRef.current = toolbarLabelVisibility;
    const [lastConfirmedModelLabel, setLastConfirmedModelLabel] = useState('');
    const slashMenu = core.slashMenu;
    const closeSlashMenu = core.closeSlashMenu;
    const atMenu = core.atMenu;
    const closeAtMenu = core.closeAtMenu;
    const hasSlashMenu = Boolean(slashMenu);
    const [skillSubmenuOpen, setSkillSubmenuOpen] = useState(false);
    const skillsOpen = hasSlashMenu || skillSubmenuOpen;
    useEffect(() => {
      onSkillsOpenChange?.(skillsOpen);
      return () => onSkillsOpenChange?.(false);
    }, [onSkillsOpenChange, skillsOpen]);
    const hasAtMenu = Boolean(atMenu);
    const editorViewRef = core.viewRef;
    const slashPanelPointerActiveRef = useRef(false);
    const slashPanelPointerTimerRef = useRef<number | null>(null);
    const clearSlashPanelPointerState = useCallback(() => {
      if (slashPanelPointerTimerRef.current !== null) {
        window.clearTimeout(slashPanelPointerTimerRef.current);
        slashPanelPointerTimerRef.current = null;
      }
      slashPanelPointerActiveRef.current = false;
    }, []);
    const markSlashPanelPointerStart = useCallback(() => {
      if (slashPanelPointerTimerRef.current !== null) {
        window.clearTimeout(slashPanelPointerTimerRef.current);
        slashPanelPointerTimerRef.current = null;
      }
      slashPanelPointerActiveRef.current = true;
    }, []);
    const markSlashPanelPointerEnd = useCallback(() => {
      if (slashPanelPointerTimerRef.current !== null) {
        window.clearTimeout(slashPanelPointerTimerRef.current);
      }
      // iOS Safari can blur the textarea between touchend and synthetic click;
      // keep the menu open across that brief gap so tapping a skill registers.
      // iOS Safari は touchend と合成 click の間に textarea を blur させることがある。その短い隙間も
      // メニューを開いたままにして、スキルのタップが確実に届くようにする（400ms の猶予）。
      slashPanelPointerTimerRef.current = window.setTimeout(() => {
        slashPanelPointerTimerRef.current = null;
        slashPanelPointerActiveRef.current = false;
      }, 400);
    }, []);
    useEffect(() => {
      if (!hasSlashMenu) {
        clearSlashPanelPointerState();
      }
    }, [clearSlashPanelPointerState, hasSlashMenu]);
    useEffect(() => clearSlashPanelPointerState, [clearSlashPanelPointerState]);

    // 【補足】スラッシュ/@ メニューが開いている間、コンポーザーやパネルの外側を押したら閉じる。
    useEffect(() => {
      if (!hasSlashMenu && !hasAtMenu) return;
      const onPointerOutside = (event: Event) => {
        const target = event.target;
        const container = containerRef.current;
        if (
          target instanceof Node &&
          container &&
          !container.contains(target) &&
          !slashPanelRef.current?.contains(target) &&
          !slashDetailRef.current?.contains(target) &&
          !atPanelRef.current?.contains(target)
        ) {
          closeSlashMenu();
          closeAtMenu();
        }
      };
      window.addEventListener('mousedown', onPointerOutside);
      window.addEventListener('touchstart', onPointerOutside);
      return () => {
        window.removeEventListener('mousedown', onPointerOutside);
        window.removeEventListener('touchstart', onPointerOutside);
      };
    }, [hasAtMenu, hasSlashMenu, closeAtMenu, closeSlashMenu]);

    useEffect(() => {
      if (!composerGlowEnabled) return undefined;
      const glowRoot = containerRef.current;
      const inputEl = editorViewRef.current?.contentDOM;
      if (!glowRoot || !inputEl) return undefined;
      return attachComposerGlow(glowRoot, inputEl);
    }, [composerGlowEnabled, editorViewRef]);

    // 【補足】ホストが visibleToolbarActions を指定した場合、そのうち ACTIVE_TOOLBAR_ACTION_SET に
    // 含まれるものだけの Set を作る。null は「指定なし＝全部表示」を意味する。
    const visibleActionSet = useMemo(() => {
      if (!visibleToolbarActions) return null;
      const activeActions = visibleToolbarActions.filter((action) =>
        ACTIVE_TOOLBAR_ACTION_SET.has(action),
      );
      return new Set(activeActions);
    }, [visibleToolbarActions]);
    const showToolbarAction = (action: ComposerToolbarAction) => {
      if (!visibleActionSet) return true;
      return visibleActionSet.has(action);
    };
    // A host with no details surface — the embedded side-task pane, which
    // already lives inside the right panel — keeps the transcript snapshot as
    // its only way to read the breakdown, and only that case advertises it.
    // 詳細表示面を持たないホスト（既に右パネル内にある埋め込みのサイドタスク用ペイン）では、
    // トランスクリプトへのスナップショット出力（/context 相当）が内訳を見る唯一の手段になる。
    // そのケースだけヒント（contextRingHint）を出す。
    const contextRingAction = onOpenContextUsage ?? onShowContextUsage;
    const contextRingHint = Boolean(onShowContextUsage) && !onOpenContextUsage;
    const knownContextUsage =
      contextUsageKnown ?? (contextWindow > 0 && tokenCount > 0);
    const showModeAction = showToolbarAction('approvalMode');
    const showPlanAction = Boolean(
      onTogglePlan && visibleActionSet?.has('plan'),
    );
    // Plan is chosen rarely, so its entry lives in the add menu and the toolbar
    // carries only a dismissible chip while Plan is on. A composer whose host
    // lists `plan` without `addMenu` has no menu to hold the entry and keeps
    // the toolbar switch.
    // Plan はめったに選ばれないので、項目は追加メニューに置き、Plan がオンの間だけツールバーに
    // 解除可能なチップを出す。ホストが `addMenu` を列挙せずに `plan` を列挙した場合は
    // 項目を置くメニューが無いので、ツールバーのスイッチを使い続ける。
    const showPlanInAddMenu = showPlanAction && Boolean(showAddMenuAction);
    const showPlanChip = showPlanInAddMenu && planMode;
    const showPlanSwitch = showPlanAction && !showPlanInAddMenu;
    const showPlanToolbarControl = showPlanChip || showPlanSwitch;
    // The chip is the one Plan control that unmounts when Plan turns off, and
    // it can do so while it holds keyboard focus: its own click cannot move
    // focus into an input that is disabled, and Plan can also end with no
    // click at all, when the host reports the mode changed. Focus would then
    // fall to the body and the next Tab would restart at the top of the page,
    // so it is handed on: to the input, or past a disabled one to a toolbar
    // control beside where the chip was.
    // チップは Plan がオフになるとアンマウントされる唯一の Plan コントロールであり、キーボードフォーカスを
    // 持ったままそうなり得る。自分のクリックでは無効化された入力欄へフォーカスを移せないし、ホストが
    // モード変更を通知してクリック無しで Plan が終わることもある。するとフォーカスは body に落ち、次の Tab が
    // ページ先頭から始まってしまう。そこでフォーカスを引き継ぐ: 入力欄へ、または入力欄が無効なら
    // チップがあった場所の隣のツールバーコントロールへ。
    const planChipHadFocusRef = useRef(false);
    const handOffChipFocus = useCallback(() => {
      const toolbar = toolbarLeadingRef.current;
      // Focus that is anywhere but lost is somewhere the user put it.
      // 失われていないフォーカスは、ユーザーが置いた場所にあるので触らない。
      const doc = toolbar?.ownerDocument;
      const active = getShadowAwareActiveElement(toolbar);
      if (active && active !== doc?.body) return;
      // Not the input on a coarse pointer: a focus outside a gesture claims
      // the active element there without opening the keyboard, and later taps
      // may then raise no keyboard at all, which is why the Composer gates its
      // own focus restoration the same way. A button has neither problem.
      // coarse ポインタ（タッチ）では入力欄にしない。ジェスチャー外のフォーカスはキーボードを開かずに
      // アクティブ要素だけを奪い、その後のタップでもキーボードが出なくなることがある。コンポーザー自身の
      // フォーカス復元も同じ条件で制限しているのはそのため。ボタンならどちらの問題も無い。
      if (!disabled && !isCoarsePointerDevice()) {
        focusComposer();
        return;
      }
      // The permission control is disabled for as long as a mode change is in
      // flight, which can outlast the chip; the model control never is.
      // 権限（承認モード）コントロールはモード変更が処理中の間ずっと無効で、それはチップより長く続き得る。
      // モデルコントロールは無効にならないので、こちらが最終的な受け皿になる。
      toolbar
        ?.querySelector<HTMLElement>(
          '[data-web-shell-mode-button]:not(:disabled), [data-web-shell-model-button]',
        )
        ?.focus();
    }, [disabled, focusComposer]);
    useLayoutEffect(() => {
      if (showPlanChip || !planChipHadFocusRef.current) return;
      planChipHadFocusRef.current = false;
      handOffChipFocus();
    }, [showPlanChip, handOffChipFocus]);
    // Workflow, like Plan, is toggled from the add menu, so the toolbar shows
    // a dismissible chip while the saved preference is on — including while
    // it cannot take effect, since that is when turning it off matters most.
    // A composer whose host takes the add menu away has no menu to hold the
    // entry and keeps a toolbar switch instead, so the saved preference can
    // still be turned both ways.
    // ワークフローも Plan と同様に追加メニューから切り替えるので、保存済みの設定がオンの間はツールバーに
    // 解除可能なチップを出す。設定が効果を持てない状態でも出す（そのときこそオフにできることが重要）。
    // ホストが追加メニューを取り除いた場合は項目を置くメニューが無いので、代わりにツールバーのスイッチを
    // 残し、保存済み設定をどちら向きにも切り替えられるようにする。
    const showWorkflowAction = showToolbarAction('workflowMode');
    const showWorkflowInAddMenu =
      showWorkflowAction && Boolean(showAddMenuAction);
    const workflowControl = showWorkflowAction
      ? getWorkflowModeControlState(
          {
            workflowMode,
            workflowModeStatus,
            workflowModePending,
            onWorkflowModeChange,
          },
          language,
        )
      : null;
    const showWorkflowChip =
      showWorkflowInAddMenu && Boolean(workflowControl?.mode?.requested);
    const showWorkflowSwitch =
      showWorkflowAction && !showWorkflowInAddMenu && workflowControl !== null;
    const workflowChipUnavailable =
      showWorkflowChip && workflowControl?.mode?.effective === false;
    const workflowChipTooltip = workflowControl
      ? workflowControl.disabled
        ? workflowControl.description
        : `${workflowControl.description} ${workflowControl.messages.clickToTurnOff}`
      : '';
    const workflowChipHadFocusRef = useRef(false);
    useLayoutEffect(() => {
      if (showWorkflowChip || !workflowChipHadFocusRef.current) return;
      workflowChipHadFocusRef.current = false;
      handOffChipFocus();
    }, [showWorkflowChip, handOffChipFocus]);
    const showModelAction = showToolbarAction('model');
    const showCommandAction = showToolbarAction('commands');
    // 【補足】モデル選択の行一覧。利用可能モデルの後ろに、利用不可モデル（ロック表示・選択不可）を連結する。
    // searchText にはラベルと ID の両方を入れ、どちらでも検索できるようにする。
    const modelItems = useMemo<DropdownItem[]>(
      () =>
        appendUnavailableComposerModels(availableModels, unavailableModels).map(
          (m) => ({
            id: m.id,
            label: getModelDisplayName(m.label || m.id),
            searchText: `${m.label ?? ''}\n${m.id}`,
            disabled: m.disabled,
            tooltip: m.tooltip,
          }),
        ),
      [availableModels, unavailableModels],
    );

    const handleModeSelect = useCallback(
      (modeId: string) => {
        if (modeControlsDisabled || !availableModes.includes(modeId)) return;
        onSelectMode?.(modeId);
        setModeDropdownOpen(false);
        core.focus();
      },
      [availableModes, onSelectMode, core, modeControlsDisabled],
    );

    // The add menu closes before this runs and leaves focus to the caller. The
    // entry is not selectable while mode controls are busy, and the host
    // rejects a toggle that races a mode transition.
    // 追加メニューはこれが走る前に閉じており、フォーカスの扱いは呼び出し元に任されている。モード
    // コントロールが処理中の間は項目を選べず、モード遷移と競合する切り替えはホスト側が拒否する。
    const handlePlanMenuToggle = useCallback(() => {
      if (planControlsDisabled) return;
      onTogglePlan?.();
      core.focus();
    }, [onTogglePlan, core, planControlsDisabled]);

    const handleModelSelect = useCallback(
      (modelId: string, source?: 'sheet') => {
        if (modelControlsDisabled) return;
        if (modelItems.some((item) => item.id === modelId && item.disabled)) {
          return;
        }
        onSelectModel?.(modelId);
        if (source === 'sheet') return;
        setModelDropdownOpen(false);
        core.focus();
      },
      [onSelectModel, core, modelControlsDisabled, modelItems],
    );
    const showCancelButton = isRunning && !core.hasContent;
    // While a dictation is active the send intent wins over the stop role:
    // on touch layouts Send is the only submit path, so the button must send
    // (queue) the dictation, not cancel the turn. The separate stop button
    // below stays reachable during dictation, and desktop keeps Escape.
    // ディクテーション中は「停止」より「送信」の意図を優先する。タッチレイアウトでは送信ボタンが唯一の
    // 送信経路なので、このボタンはターンを中断するのではなくディクテーションを送信（キュー投入）しなければ
    // ならない。別の停止ボタンはディクテーション中も押せ、デスクトップでは Escape も使える。
    const stopAffordance = showCancelButton && !voiceActive;
    // Stopping a running agent is unrelated to submit finalization: a voice
    // flush may hold submitPreparing for up to a minute, and the stop buttons
    // must stay usable throughout (mobile/simple have no other composer exit).
    // 実行中エージェントの停止は送信の確定処理とは無関係。音声の確定（flush）は submitPreparing を最大 1 分
    // 保持し得るが、その間も停止ボタンは使えなければならない（モバイル/シンプル表示には他に抜け道が無い）。
    const cancelPreparing = isPreparing || core.pendingImageBatchCount > 0;
    const composerPreparing = cancelPreparing || core.submitPreparing;
    // With an empty draft during a run the submit button doubles as the Stop
    // control; finalization must not take that affordance away.
    // 実行中に下書きが空なら、送信ボタンが停止ボタンを兼ねる。確定処理中の表示でその役割を奪ってはならない。
    const submitLoading = composerPreparing && !stopAffordance;

    const {
      searchMode,
      searchQuery,
      searchMatches,
      searchActiveIndex,
      searchInputRef,
      searchUiRef,
      closeSearch,
      restoreSearchMatch,
      handleSearchKeyDown,
      handleSearchInput,
      handleSearchCompositionEnd,
    } = core.searchState;

    // The panel opens upward from the composer; a soft keyboard can leave less
    // room above it than the panel needs, which would slide the search box
    // under the header. When the room is smaller than the panel, the panel
    // overlaps the top of the composer instead. The two custom properties are
    // written straight to the panel node: they change on every frame the
    // composer moves, and publishing them through state would re-render the
    // whole composer each time.
    // 入力履歴の検索パネルはコンポーザーから上向きに開く。ソフトキーボードのせいでパネルに必要な高さより
    // 上の余白が小さくなると、検索欄がヘッダーの下に潜り込んでしまう。余白がパネルより小さいときは、
    // 代わりにパネルがコンポーザーの上部に重なるようにする。2 つの CSS カスタムプロパティはパネルの DOM に
    // 直接書き込む。コンポーザーが動くたび毎フレーム変わる値なので、state 経由にするとコンポーザー全体が
    // その都度再レンダリングされてしまうため。
    useLayoutEffect(() => {
      const container = containerRef.current;
      if (!searchMode || !container) return undefined;
      // The panel is rendered in the same commit, so its ref is already
      // populated; capture the node because the panel never unmounts while
      // searchMode stays true.
      // パネルは同じコミットで描画されるので ref は既に入っている。searchMode が true の間パネルは
      // アンマウントされないので、ノードをここで捕まえておく。
      const panel = searchUiRef.current;
      if (!panel) return undefined;
      let frame: number | null = null;
      const update = () => {
        const room =
          container.getBoundingClientRect().top - popoverTopEdge(container) - 8;
        // The panel's height is content-driven — with no matches it is just
        // the search bar — so measure it instead of always charging the
        // minimum height. jsdom reports 0, hence the fallback.
        // パネルの高さは内容次第（一致なしなら検索バーだけ）なので、常に最小高さを見積もるのではなく実測する。
        // jsdom（テスト環境）は 0 を返すため、フォールバック値を使う。
        const panelHeight = panel.offsetHeight || POPOVER_MIN_HEIGHT;
        panel.style.setProperty(
          '--chat-editor-search-room',
          `${Math.max(panelHeight, room)}px`,
        );
        panel.style.setProperty(
          '--chat-editor-search-shift',
          `${Math.max(0, panelHeight - room)}px`,
        );
      };
      const scheduleUpdate = () => {
        if (frame !== null) return;
        frame = window.requestAnimationFrame(() => {
          frame = null;
          update();
        });
      };
      update();
      const resizeObserver = new ResizeObserver(scheduleUpdate);
      resizeObserver.observe(container);
      // The panel is absolutely positioned, so a change in match count does
      // not resize the container; observe it directly to re-fit.
      // パネルは絶対配置なので、一致件数が変わってもコンテナのサイズは変わらない。パネル自体を監視して再計算する。
      resizeObserver.observe(panel);
      window.addEventListener('resize', scheduleUpdate);
      window.addEventListener('scroll', scheduleUpdate, true);
      return () => {
        if (frame !== null) window.cancelAnimationFrame(frame);
        resizeObserver.disconnect();
        window.removeEventListener('resize', scheduleUpdate);
        window.removeEventListener('scroll', scheduleUpdate, true);
      };
    }, [searchMode, searchUiRef]);

    // 【補足】入力欄上部のタグ 1 個の中身を描画する。ホストの renderComposerTag が値を返せばそれを優先し、
    // 無ければアイコン（安全な URL のみ）＋ラベルの標準表示を組み立てる。
    const renderComposerTagContent = (tag: WebShellComposerTag) => {
      const custom = renderComposerTag?.({
        tag,
        placement: 'composer',
        readonly: false,
      });
      if (custom !== undefined && custom !== null) {
        return custom;
      }
      const rawTagLabel = getComposerTagLabel(tag);
      const tagValue = getComposerTagValue(tag);
      const tagLabel = tag.kind ? '' : rawTagLabel;
      const iconUrl =
        tag.icon ?? getComposerTagIconUrl(tag.kind, composerTagIcons);
      const safeIconUrl =
        iconUrl &&
        (isBuiltinComposerTagIconUrl(iconUrl) || isSafeImageSrc(iconUrl))
          ? iconUrl
          : undefined;
      if (!tagLabel && !tagValue) {
        return <span className={styles.tagLabel}>{tag.id}</span>;
      }
      return (
        <>
          {isPreviewableFileComposerTag(tag) &&
          !tag.icon &&
          safeIconUrl === getComposerTagIconUrl('file') ? (
            <FileTypeIcon
              name={tagValue}
              size={16}
              className={styles.fileTagIcon}
              aria-hidden="true"
            />
          ) : safeIconUrl ? (
            <span
              className={styles.tagIcon}
              style={cssUrlVar('--composer-tag-icon-url', safeIconUrl)}
              aria-hidden="true"
            />
          ) : null}
          {tagLabel && <span className={styles.tagLabel}>{tagLabel}</span>}
          {tagValue && <span className={styles.tagValue}>{tagValue}</span>}
        </>
      );
    };

    // Mode display label
    // モードの表示ラベル
    const modeLabel = getModeLabel(currentMode, t);
    const planLabel = t('mode.label.plan');
    const planTooltip = planMode
      ? t('plan.toggle.off', { mode: modeLabel })
      : t('plan.toggle.on');

    // 【補足】ツールバーに出すモデル名。availableModels のラベルを優先し、`qwen-route:`（ルーティング用の
    // 仮想モデル ID）はラベルが無ければ空文字にする。モデル一覧の再取得中などで一時的にラベルが空になっても
    // チップがちらつかないよう、resolveToolbarModelLabel() が最後に確定したラベル（lastConfirmedModelLabel）で補う。
    const currentModelLabel = currentModel
      ? (availableModels.find((model) => model.id === currentModel)?.label ??
        (currentModel.startsWith('qwen-route:')
          ? ''
          : getModelDisplayName(currentModel)))
      : '';
    const { modelLabel, modelLabelReady } = resolveToolbarModelLabel({
      currentModelLabel,
      lastConfirmedModelLabel,
    });
    const showReasoningOptions = Boolean(reasoning);
    const reasoningEffortLabel = reasoning
      ? reasoning.efforts.length > 0
        ? reasoning.effort !== 'none' && reasoning.effort !== 'default'
          ? t(`reasoning.effort.${reasoning.effort}`)
          : t('reasoning.thinking')
        : t('reasoning.thinking')
      : '';
    const modelChipLabel = showReasoningOptions
      ? `${modelLabel} · ${
          reasoning?.enabled ? reasoningEffortLabel : t('reasoning.thinkingOff')
        }`
      : modelLabel;
    const normalizedModelChipLabel = modelChipLabel.endsWith(' · ')
      ? modelLabel
      : modelChipLabel;
    const selectedWorkspace = workspaces?.find((entry) =>
      selectedWorkspaceCwd ? entry.cwd === selectedWorkspaceCwd : entry.primary,
    );
    const selectedWorkspaceLabel = selectedWorkspace?.label ?? '';
    const workspaceSelectVisible = Boolean(
      workspaces &&
        onSelectWorkspace &&
        showToolbarAction('workspace') &&
        (workspaceSelectorAlwaysVisible ||
          workspaceMenuItems ||
          workspaces.length > 1 ||
          scratchWorkspaceSupported ||
          existingFolderWorkspaceSupported ||
          (standaloneTargetSupported && onSelectStandaloneTarget)),
    );
    const workspaceIndicatorVisible = Boolean(
      workspaceName && showToolbarAction('workspace'),
    );
    const hasGitBranchControl =
      Boolean(gitModeIntent && onGitModeIntentChange) ||
      Boolean(BranchPickerPopoverComponent);
    const gitBranchVisible = Boolean(
      gitBranch && showToolbarAction('gitBranch') && hasGitBranchControl,
    );
    // Both chips say where the prompt goes rather than how it runs, so a caller
    // can move them out of the toolbar without touching their availability.
    // どちらのチップも「プロンプトをどう実行するか」ではなく「どこへ送るか」を示す。そのため呼び出し側は
    // 利用可否に手を触れずに、これらをツールバーの外へ移せる（contextChipPlacement）。
    const workspaceChipInToolbar =
      workspaceSelectVisible && contextChipPlacement === 'toolbar';
    const gitChipInToolbar =
      gitBranchVisible && contextChipPlacement !== 'below';
    const contextRowVisible =
      contextChipPlacement === 'below' &&
      (workspaceSelectVisible ||
        gitBranchVisible ||
        Boolean(gitContextControl));

    useLayoutEffect(() => {
      if (!currentModel && availableModels.length === 0) {
        setLastConfirmedModelLabel('');
      } else if (
        currentModelLabel &&
        currentModelLabel !== lastConfirmedModelLabel
      ) {
        setLastConfirmedModelLabel(currentModelLabel);
      }
    }, [
      currentModel,
      availableModels.length,
      currentModelLabel,
      lastConfirmedModelLabel,
    ]);

    const showWorkspaceSelectLabel =
      isMobile || toolbarLabelVisibility.workspaceSelect;
    const showWorkspaceLabel = isMobile || toolbarLabelVisibility.workspace;
    const showGitBranchLabel = isMobile || toolbarLabelVisibility.gitBranch;
    const showGitBranchDetails =
      isMobile ||
      (showGitBranchLabel && toolbarLabelVisibility.gitBranchDetails);
    const showModeLabel = toolbarLabelVisibility.mode;
    const showPlanLabel = toolbarLabelVisibility.plan;
    const showWorkflowLabel = toolbarLabelVisibility.workflow;
    const showModelLabel = toolbarLabelVisibility.model;
    // One renderer per chip so the toolbar, the row under the composer, and the
    // mobile row share them: the toolbar drops a label when its width budget is
    // tight, while the rows have a budget of their own and always keep it.
    // チップごとに描画関数を 1 つにして、ツールバー・コンポーザー下の行・モバイル用の行で共有する。
    // ツールバーは幅の予算が厳しいとラベルを落とすが、行のほうは独自の予算を持ち、常にラベルを残す。
    const renderWorkspaceSelector = (compact: boolean) =>
      workspaces && onSelectWorkspace ? (
        <WorkspaceSelector
          workspaces={workspaces}
          selectedWorkspaceCwd={selectedWorkspaceCwd}
          disabled={workspaceSelectionDisabled}
          busy={workspaceMutationBusy}
          alwaysVisible={workspaceSelectorAlwaysVisible}
          menuItems={workspaceMenuItems}
          scratchSupported={scratchWorkspaceSupported}
          existingFolderSupported={existingFolderWorkspaceSupported}
          standaloneSupported={standaloneTargetSupported}
          selectedStandalone={selectedStandaloneTarget}
          className={`${styles.toolBtn} ${styles.workspaceSelectTrigger} ${
            compact ? styles.workspaceSelectTriggerCompact : ''
          }`}
          onSelectWorkspace={onSelectWorkspace}
          onSelectHostedWorkspace={onSelectHostedWorkspace}
          contentSide={core.mobileComposer ? 'bottom' : 'top'}
          onSelectStandalone={onSelectStandaloneTarget}
          onCreateScratch={onCreateScratchWorkspace ?? (() => {})}
          onOpenExistingFolder={onOpenExistingWorkspace ?? (() => {})}
          open={activeContextMenu === 'workspace'}
          onOpenChange={(open) => setContextMenuOpen('workspace', open)}
          newWorkspaceOpen={workspaceNewSubOpen}
          onNewWorkspaceOpenChange={setWorkspaceNewSubOpen}
        />
      ) : null;
    const renderGitBranchChip = (compact: boolean, showDetails = true) =>
      gitBranch ? (
        gitModeIntent && onGitModeIntentChange ? (
          <GitModePopover
            branch={gitBranch}
            status={gitStatus}
            compact={compact}
            showDetails={showDetails}
            intent={gitModeIntent}
            onIntentChange={onGitModeIntentChange}
            worktreeRoot={gitWorktreeRoot}
            open={activeContextMenu === 'git'}
            onOpenChange={(open) => setContextMenuOpen('git', open)}
            draft={gitModeDraft}
            onDraftChange={setGitModeDraft}
          />
        ) : BranchPickerPopoverComponent ? (
          <BranchPickerPopoverComponent
            open={activeContextMenu === 'branch'}
            onOpenChange={(open) => setContextMenuOpen('branch', open)}
            preservedStateRef={branchPickerPreservedStateRef}
            workspaceCwd={selectedWorkspace?.cwd ?? ''}
            gitCwd={gitCwd}
            gitSessionId={gitCwd ? sessionId : undefined}
            status={gitStatus}
            onOpenDiff={onOpenGitDiff}
            onOpenCommit={onOpenCommit}
            onOpenWorktrees={onOpenWorktrees}
            onOpenLog={onOpenLog}
            onCreateWorktreeBranch={onCreateWorktreeBranch}
            onHandoff={onHandoff}
          >
            <button
              type="button"
              className={styles.gitBranchChipButton}
              aria-label={gitBranchAriaLabel(gitBranch, gitStatus, t)}
            >
              <GitBranchIndicator
                branch={gitBranch}
                status={gitStatus}
                compact={compact}
                showDetails={showDetails}
                worktree={gitWorktree}
              />
            </button>
          </BranchPickerPopoverComponent>
        ) : null
      ) : null;
    // 【補足】ツールバー幅計算用に、Git チップと同じ見た目の「計測用レプリカ」を描画する。
    // 非表示の計測領域（toolbarMeasurementsRef）に collapsed/label/expanded の各状態を並べ、
    // 実幅を測ってラベルを出せるかを判定するために使う（実物のポップオーバーは含めない）。
    const renderGitBranchMeasure = (
      compact: boolean,
      showDetails: boolean,
      measureKey: string,
    ) => {
      if (!gitBranch) return null;
      if (gitModeIntent && onGitModeIntentChange) {
        const isBranch = gitModeIntent.mode === 'branch';
        const isWorktree = gitModeIntent.mode === 'worktree';
        const label = isBranch
          ? `→ ${gitModeIntent.name}`
          : isWorktree
            ? t('gitMode.worktree')
            : gitBranch;
        return (
          <span
            data-toolbar-measure={measureKey}
            className={popoverStyles.wrap}
          >
            <span
              className={`${popoverStyles.chip} ${isBranch ? popoverStyles.chipBranch : ''} ${isWorktree ? popoverStyles.chipWorktree : ''} ${compact ? popoverStyles.chipCompact : ''}`}
            >
              <GitBranchChipContent
                branch={label}
                status={gitStatus}
                compact={compact}
                showDetails={showDetails}
                worktree={isWorktree}
              />
              <svg
                className={popoverStyles.chevron}
                viewBox="0 1 16 16"
                fill="currentColor"
                width={9}
                height={9}
                aria-hidden="true"
              >
                <path d="M4.427 7.427l3.396 3.396a.25.25 0 0 0 .354 0l3.396-3.396A.25.25 0 0 0 11.396 7H4.604a.25.25 0 0 0-.177.427Z" />
              </svg>
            </span>
            {(isBranch || isWorktree) && (
              <span className={popoverStyles.clearBtn}>✕</span>
            )}
          </span>
        );
      }
      return (
        <span
          data-toolbar-measure={measureKey}
          className={`${styles.gitBranchChip} ${
            compact ? styles.gitBranchChipCompact : ''
          }`}
        >
          <GitBranchChipContent
            branch={gitBranch}
            status={gitStatus}
            compact={compact}
            showDetails={showDetails}
            worktree={gitWorktree}
          />
        </span>
      );
    };
    const mobileVoiceActive = isMobile && voiceActive;
    const workspaceContextAvailable =
      !isSimple &&
      !mobileVoiceActive &&
      workspaceSelectVisible &&
      contextChipPlacement !== 'header';
    const gitModeContextAvailable =
      !isSimple &&
      !mobileVoiceActive &&
      gitBranchVisible &&
      Boolean(gitModeIntent && onGitModeIntentChange);
    const branchPickerContextAvailable =
      !isSimple &&
      !mobileVoiceActive &&
      gitBranchVisible &&
      !(gitModeIntent && onGitModeIntentChange) &&
      Boolean(BranchPickerPopoverComponent);

    // 【補足】ワークスペース/Git/ブランチの各メニューは同時に 1 つしか開かない（activeContextMenu）。
    // 開いているメニューのチップが表示条件を失ったら閉じ、関連するサブ状態もリセットする。
    useEffect(() => {
      if (activeContextMenu !== 'workspace') setWorkspaceNewSubOpen(false);
      if (activeContextMenu !== 'branch') {
        branchPickerPreservedStateRef.current = null;
      }
      if (
        (activeContextMenu === 'workspace' && !workspaceContextAvailable) ||
        (activeContextMenu === 'git' && !gitModeContextAvailable) ||
        (activeContextMenu === 'branch' && !branchPickerContextAvailable)
      ) {
        setActiveContextMenu(null);
      }
    }, [
      activeContextMenu,
      workspaceContextAvailable,
      gitModeContextAvailable,
      branchPickerContextAvailable,
    ]);
    // 【補足】モバイル時にコンポーザーの実幅を ResizeObserver で監視し、narrow/medium/wide を更新する。
    // 初期値は useState に関数を渡す遅延初期化（初回レンダリング時だけ評価される）で、SSR 等 window が
    // 無い環境では 'narrow' にする。
    const [mobileLayoutTier, setMobileLayoutTier] =
      useState<MobileComposerLayoutTier>(() =>
        typeof window !== 'undefined'
          ? resolveMobileLayoutTier(window.innerWidth)
          : 'narrow',
      );
    useLayoutEffect(() => {
      if (!isMobile || isSimple || mobileVoiceActive) return undefined;
      const container = containerRef.current;
      if (!container) return undefined;
      const update = () => {
        const measuredWidth = container.getBoundingClientRect().width;
        const effectiveWidth =
          measuredWidth > 0
            ? measuredWidth
            : typeof window !== 'undefined'
              ? window.innerWidth
              : 0;
        const next = resolveMobileLayoutTier(effectiveWidth);
        setMobileLayoutTier((current) => (current === next ? current : next));
      };
      update();
      const resizeObserver = new ResizeObserver(update);
      resizeObserver.observe(container);
      window.addEventListener('resize', update);
      return () => {
        resizeObserver.disconnect();
        window.removeEventListener('resize', update);
      };
    }, [isMobile, isSimple, mobileVoiceActive]);

    const mobileHasInlineContext =
      (contextChipPlacement !== 'header' &&
        (workspaceSelectVisible || workspaceIndicatorVisible)) ||
      gitBranchVisible ||
      Boolean(gitContextControl);
    const mobileHasBelowContext =
      contextChipPlacement === 'header'
        ? gitBranchVisible || Boolean(gitContextControl)
        : mobileHasInlineContext;
    const mobileContextRowVisible =
      isMobile &&
      !isSimple &&
      !mobileVoiceActive &&
      mobileLayoutTier !== 'narrow' &&
      mobileHasInlineContext;
    const mobileBelowContextRowVisible =
      isMobile &&
      !isSimple &&
      !mobileVoiceActive &&
      mobileLayoutTier === 'narrow' &&
      (!mobileFocused || activeContextMenu !== null) &&
      mobileHasBelowContext;
    // The workspace/Git row lives inside the capped box on wide/medium touch
    // layouts, so its measured height is added back to the cap.
    // wide/medium のタッチレイアウトでは、ワークスペース/Git の行は高さ上限付きの枠の内側にあるため、
    // 実測した行の高さを上限に足し戻す。
    const mobileContextRowRef = useRef<HTMLDivElement>(null);
    const [mobileContextRowHeight, setMobileContextRowHeight] =
      useState<number>();
    useLayoutEffect(() => {
      const row = mobileContextRowRef.current;
      if (!row) {
        setMobileContextRowHeight(undefined);
        return undefined;
      }
      const update = () => setMobileContextRowHeight(row.offsetHeight);
      update();
      const resizeObserver = new ResizeObserver(update);
      resizeObserver.observe(row);
      return () => resizeObserver.disconnect();
    }, [mobileContextRowVisible]);

    // 【補足】ツールバーのレスポンシブ制御。各チップの「ラベル付き/アイコンのみ」の幅差を計測用レプリカから
    // 求め、ツールバーの空き幅（getToolbarExpansionBudget）に収まる範囲でラベルを表示する。
    // 表示/非表示が境界で振動しないよう、ヒステリシス付き判定（getToolbarItemVisibilityWithHysteresis）を使う。
    // ResizeObserver でツールバーと計測要素を、MutationObserver でホスト提供のカスタム領域の変化を監視して再計算する。
    useLayoutEffect(() => {
      if (isSimple) return undefined;
      const toolbar = toolbarRef.current;
      const toolbarLeading = toolbarLeadingRef.current;
      const toolbarRight = toolbarRightRef.current;
      const measurements = toolbarMeasurementsRef.current;
      if (!toolbar || !toolbarLeading || !toolbarRight || !measurements) {
        return undefined;
      }

      const update = () => {
        const currentVisibility = toolbarLabelVisibilityRef.current;
        const measureWidth = (key: string) =>
          Math.ceil(
            measurements
              .querySelector<HTMLElement>(`[data-toolbar-measure="${key}"]`)
              ?.getBoundingClientRect().width ?? 0,
          );
        const expansionWidth = (id: string) =>
          Math.max(
            0,
            measureWidth(`${id}:expanded`) - measureWidth(`${id}:collapsed`),
          );
        const items = [
          ...(!isMobile && workspaceChipInToolbar
            ? [
                {
                  id: 'workspaceSelect',
                  expansionWidth: expansionWidth('workspaceSelect'),
                },
              ]
            : []),
          ...(!isMobile && workspaceIndicatorVisible
            ? [
                {
                  id: 'workspace',
                  expansionWidth: expansionWidth('workspace'),
                },
              ]
            : []),
          ...(!isMobile && gitChipInToolbar
            ? [
                {
                  id: 'gitBranchDetails',
                  expansionWidth: Math.max(
                    0,
                    measureWidth('gitBranch:expanded') -
                      measureWidth('gitBranch:label'),
                  ),
                },
                {
                  id: 'gitBranch',
                  expansionWidth: Math.max(
                    0,
                    measureWidth('gitBranch:label') -
                      measureWidth('gitBranch:collapsed'),
                  ),
                },
              ]
            : []),
          ...(showModeAction
            ? [
                {
                  id: 'mode',
                  expansionWidth: expansionWidth('mode'),
                },
              ]
            : []),
          ...(showPlanToolbarControl
            ? [{ id: 'plan', expansionWidth: expansionWidth('plan') }]
            : []),
          ...(showWorkflowChip || showWorkflowSwitch
            ? [{ id: 'workflow', expansionWidth: expansionWidth('workflow') }]
            : []),
          ...(showModelAction
            ? [
                {
                  id: 'model',
                  expansionWidth: expansionWidth('model'),
                  ready: modelLabelReady,
                },
              ]
            : []),
        ];
        const currentExpansionWidth = items.reduce(
          (total, item) =>
            total +
            (currentVisibility[item.id as keyof typeof currentVisibility]
              ? item.expansionWidth
              : 0),
          0,
        );
        const currentLeadingWidth = toolbarLeading.scrollWidth;
        const gap = Math.ceil(
          Number.parseFloat(getComputedStyle(toolbar).columnGap) || 0,
        );
        const toolbarWidth = Math.floor(toolbar.getBoundingClientRect().width);
        const rightGap =
          Number.parseFloat(getComputedStyle(toolbarRight).columnGap) || 0;
        const toggle = widthToggleRef.current;
        const toggleSpace = toggle
          ? toggle.getBoundingClientRect().width + rightGap
          : 0;
        const availableWidth = getToolbarExpansionBudget({
          toolbarWidth,
          leadingWidth: currentLeadingWidth,
          rightWidth: Math.ceil(
            toolbarRight.getBoundingClientRect().width - toggleSpace,
          ),
          currentExpansionWidth,
          gap,
        });
        const itemVisibility = getToolbarItemVisibilityWithHysteresis({
          availableWidth,
          items,
          currentVisibility,
          // Aggregate scrollWidth can differ from the sum of individually
          // rounded replicas by one pixel per item. Apply that slack only when
          // expanding so a collapsed/expanded pair cannot form a two-cycle.
          // 全体の scrollWidth は、個別に丸めたレプリカ幅の合計と項目ごとに 1px ずれることがある。
          // その余裕は展開時だけに適用し、折りたたみ/展開が交互に繰り返す 2 周期の振動を起こさないようにする。
          expansionMargin: items.length,
        });
        // Give labels first use of the space so the toggle cannot evict them.
        // 空き幅はまずラベルに使わせ、幅切替トグルがラベルを追い出さないようにする（残り 50px 以上でトグル表示）。
        const nextExpansionWidth = items.reduce(
          (total, item) =>
            total + (itemVisibility[item.id] ? item.expansionWidth : 0),
          0,
        );
        setWidthToggleFits(availableWidth - nextExpansionWidth >= 50);
        const next = {
          workspaceSelect: itemVisibility.workspaceSelect ?? false,
          workspace: itemVisibility.workspace ?? false,
          gitBranchDetails: itemVisibility.gitBranchDetails ?? false,
          gitBranch: itemVisibility.gitBranch ?? false,
          mode: itemVisibility.mode ?? false,
          plan: itemVisibility.plan ?? false,
          workflow: itemVisibility.workflow ?? false,
          model: itemVisibility.model ?? false,
        };
        const unchanged = Object.keys(next).every(
          (key) =>
            currentVisibility[key as keyof typeof currentVisibility] ===
            next[key as keyof typeof next],
        );
        if (unchanged) return;
        toolbarLabelVisibilityRef.current = next;
        setToolbarLabelVisibility(next);
      };

      update();
      const resizeObserver = new ResizeObserver(update);
      resizeObserver.observe(toolbar);
      resizeObserver.observe(toolbarRight);
      for (const child of measurements.children) {
        resizeObserver.observe(child);
      }
      const customToolbarRoots = [
        toolbarStartRef.current,
        toolbarEndRef.current,
        toolbarRightCustomRef.current,
      ].filter((element): element is HTMLDivElement => element !== null);
      const observeCustomToolbarContent = () => {
        for (const root of customToolbarRoots) {
          resizeObserver.observe(root);
          for (const child of root.children) {
            resizeObserver.observe(child);
          }
        }
      };
      observeCustomToolbarContent();
      const mutationObserver = new MutationObserver(() => {
        observeCustomToolbarContent();
        update();
      });
      for (const root of customToolbarRoots) {
        mutationObserver.observe(root, {
          attributes: true,
          characterData: true,
          childList: true,
          subtree: true,
        });
      }
      return () => {
        mutationObserver.disconnect();
        resizeObserver.disconnect();
      };
    }, [
      ToolbarEnd,
      ToolbarRight,
      ToolbarStart,
      disabled,
      gitBranch,
      gitChipInToolbar,
      gitModeIntent,
      gitWorktreeRoot,
      gitStatus,
      isRunning,
      modelLabelReady,
      isSimple,
      isMobile,
      modeLabel,
      planLabel,
      normalizedModelChipLabel,
      sessionName,
      showAddMenuAction,
      showModelAction,
      showModeAction,
      showPlanToolbarControl,
      showWorkflowChip,
      showWorkflowSwitch,
      workspaceChipInToolbar,
      workspaceIndicatorVisible,
      workspaceName,
      selectedWorkspaceLabel,
    ]);

    // One renderer per chip so the toolbar, the row under the composer, and the
    // mobile row share them. `inToolbar` also picks the visibility gate: a
    // placement that takes a chip out of the toolbar must not leave the toolbar
    // rendering it as well.
    // チップごとに描画関数を 1 つにして、ツールバー・コンポーザー下の行・モバイル用の行で共有する。
    // `inToolbar` は表示条件の選択にも使う。チップをツールバー外へ移す配置では、ツールバー側でも
    // 二重に描画してはならないため。
    const workspaceControls = (
      inToolbar: boolean,
      options?: { compactGit?: boolean; includeWorkspace?: boolean },
    ) => {
      const includeWorkspace = options?.includeWorkspace ?? true;
      return (
        <>
          {includeWorkspace &&
            (inToolbar ? workspaceChipInToolbar : workspaceSelectVisible) &&
            renderWorkspaceSelector(inToolbar && !showWorkspaceSelectLabel)}
          {includeWorkspace && workspaceIndicatorVisible && workspaceName && (
            <WorkspaceIndicator
              name={workspaceName}
              title={workspaceTitle ?? workspaceName}
              color={workspaceColor}
              compact={!showWorkspaceLabel}
              ariaLabel={t('workspace.paneLabel', {
                name: workspaceName,
              })}
            />
          )}
          {(inToolbar ? gitChipInToolbar : gitBranchVisible) &&
            renderGitBranchChip(
              options?.compactGit ?? (inToolbar && !showGitBranchLabel),
              inToolbar ? showGitBranchDetails : true,
            )}
          {!inToolbar && gitContextControl}
        </>
      );
    };

    // 【補足】`+` 追加メニュー（./composer/AddMenu.tsx）を描画する。モバイルではコマンド・履歴・シェル切替・
    // ライブ音声などのクイック操作もここに集約する（commandsOnly はコマンド系だけを出すモード）。
    // key にセッション/ワークスペース/無効状態を含め、それらが変わったらメニューの内部状態を作り直す。
    const renderAddMenu = () =>
      (showAddMenuAction ||
        (isMobile &&
          !hostOwnsAddMenu &&
          showCommandAction &&
          !core.shellMode)) && (
        <AddMenu
          simpleMode={isSimple}
          onOpenChange={(open) => {
            if (open) core.closeSlashMenu();
          }}
          key={JSON.stringify([sessionId, atWorkspaceCwd, Boolean(disabled)])}
          disabled={disabled}
          commandsOnly={!showAddMenuAction}
          mobileActions={
            isMobile
              ? {
                  commands,
                  categoryOrder: slashCommandCategoryOrder,
                  onHistory: core.searchState.openHistorySearch,
                  onToggleShell: () => {
                    core.toggleShellMode();
                    core.focus();
                  },
                  shellMode: core.shellMode,
                  onLiveVoice:
                    liveVoiceSupported &&
                    Boolean(LiveVoiceButtonComponent) &&
                    showToolbarAction('voice')
                      ? () => setLiveVoiceOpen(true)
                      : undefined,
                }
              : undefined
          }
          availabilityKey={JSON.stringify([
            core.workspaceActionsRef.current?.scopeKey,
            fileUploadEnabled === false,
            attachmentsEnabled,
            uploadEnabled,
            Boolean(
              core.workspaceActionsRef.current?.globWorkspace ??
                core.workspaceActionsRef.current?.listDirectory,
            ),
            Boolean(core.workspaceActionsRef.current?.loadExtensionsStatus),
            Boolean(core.workspaceActionsRef.current?.loadMcpStatus),
            Boolean(onSkillsOpenChange) || Boolean(skills?.length),
          ])}
          addFileAvailable={attachmentsEnabled}
          uploadAvailable={uploadEnabled}
          onAddFiles={handleAddMenuFiles}
          onFilePickerCancel={focusComposer}
          onInsertReference={handleAddMenuInsertReference}
          onPrependSkill={handleAddMenuPrependSkill}
          getWorkspaceActions={getAddMenuWorkspaceActions}
          skills={skills ?? []}
          onSkillsOpenChange={
            onSkillsOpenChange ? setSkillSubmenuOpen : undefined
          }
          skillsLoading={skillsLoading}
          skillsLoadError={skillsLoadError}
          skillsLoaded={skillsLoaded}
          workflow={
            showWorkflowInAddMenu
              ? {
                  workflowMode,
                  workflowModeStatus,
                  workflowModePending,
                  onWorkflowModeChange,
                }
              : undefined
          }
          btw={
            !isSimple && btwEnabled && !core.shellMode
              ? {
                  onSelect: handleAddMenuBtw,
                  disabledReason:
                    core.hasAttachments || core.pendingImageBatchCount > 0
                      ? t('composerAdd.btw.textOnly')
                      : isPreparing
                        ? t('common.loading')
                        : undefined,
                }
              : undefined
          }
          plan={
            showPlanInAddMenu
              ? {
                  checked: planMode,
                  disabled: planControlsDisabled,
                  onToggle: handlePlanMenuToggle,
                }
              : undefined
          }
        />
      );

    // 【補足】ツールバー左側（先頭側）の要素群: ホスト提供の ToolbarStart、`+` 追加メニュー、
    // ワークスペース/Git チップ、承認モード選択、Plan チップ/スイッチ、ワークフローチップ/スイッチ、
    // モデル選択（推論設定付き）、ホスト提供の ToolbarEnd。
    // 下の JSX 内コメント（Plan チップ内）の訳:
    // 閉じる印（×）はアイコン枠を共有し、ホバーかキーボードフォーカス時にだけアイコンと入れ替わる。
    // そのためマウス利用者には平常時 × が見えず、× が現れてもチップの幅は変わらない。
    const toolbarLeading = (
      <div
        ref={toolbarLeadingRef}
        className={styles.toolbarLeading}
        data-web-shell-toolbar-leading
      >
        {ToolbarStart && (
          <div ref={toolbarStartRef} className={styles.toolbarStart}>
            <ToolbarStart
              disabled={disabled}
              isRunning={isRunning}
              currentMode={currentMode}
              currentModel={currentModel}
              sessionName={sessionName}
            />
          </div>
        )}
        <div className={styles.toolbarLeft}>
          {renderAddMenu()}
          {!isMobile && workspaceControls(true)}
          {showModeAction && (
            <div
              className={`${styles.dropdownWrapper} ${
                showModeLabel ? '' : styles.dropdownWrapperCompact
              }`}
              onFocus={(event) => {
                modeControlHadFocusRef.current = true;
                if (event.target instanceof HTMLElement) {
                  modeControlFocusedElementRef.current = event.target;
                }
              }}
              onBlur={(event) => {
                // A blur that lands nowhere is the browser dropping a
                // disabled or unmounted control's focus to the body —
                // the loss the handoff above exists to catch.
                // 行き先の無い blur は、無効化またはアンマウントされたコントロールのフォーカスをブラウザが
                // body へ落としたもの。上のフォーカス引き継ぎが拾うべき喪失なので、記録は消さない。
                if (event.relatedTarget instanceof HTMLElement) {
                  modeControlHadFocusRef.current = false;
                  modeControlFocusedElementRef.current = null;
                }
              }}
            >
              <ToolbarPopover
                compact={compactOverlays}
                modePopover
                open={modeDropdownOpen}
                items={modeItems}
                activeId={currentMode}
                onOpenChange={(open) => {
                  setModeDropdownOpen(open);
                  if (open) setModelDropdownOpen(false);
                }}
                onSelect={handleModeSelect}
                tooltip={modeLabel}
                trigger={
                  <button
                    className={`${styles.toolBtn} ${styles.modeToolBtn} ${
                      showModeLabel ? '' : styles.toolBtnCompact
                    } ${
                      currentMode === 'yolo' ? styles.modeToolBtnDanger : ''
                    }`}
                    data-web-shell-mode-button
                    disabled={
                      modeControlsDisabled || availableModes.length === 0
                    }
                    data-web-shell-toolbar-popover-trigger
                    onClick={(e) => {
                      e.stopPropagation();
                      core.closeSlashMenu();
                      core.closeAtMenu();
                    }}
                    aria-label={t('status.mode')}
                  >
                    <span className={styles.toolBtnModeIcon}>
                      <ModeIcon mode={currentMode} />
                    </span>
                    {showModeLabel && (
                      <span className={styles.toolBtnText}>{modeLabel}</span>
                    )}
                    <span className={styles.toolBtnArrow}>
                      <ChevronDownIcon />
                    </span>
                  </button>
                }
              />
            </div>
          )}
          {showPlanChip && (
            <TooltipProvider delayDuration={300}>
              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    className={`${styles.toolBtn} ${styles.planChip}`}
                    data-web-shell-plan-control
                    data-web-shell-plan-button
                    data-web-shell-plan-chip
                    data-labelled={showPlanLabel ? '' : undefined}
                    // Always true, since the chip renders only while
                    // Plan is on; it is what tells a host reading
                    // these hooks that the control is pressed.
                    // チップは Plan がオンの間だけ描画されるので常に true。これらのフック（data 属性等）を
                    // 読むホストに、コントロールが押下状態であることを伝える。
                    aria-pressed={planMode}
                    aria-label={planLabel}
                    aria-describedby={planDescriptionId}
                    // Not the native attribute: both hosts go busy
                    // inside the chip's own click, and a focused button
                    // that becomes disabled loses focus to the body
                    // there and then.
                    // ネイティブの disabled 属性は使わない。どちらのホストもチップ自身のクリック処理の中で
                    // 処理中状態になり、フォーカス中のボタンが disabled になるとその場で body へフォーカスを失うため。
                    aria-disabled={planControlsDisabled || undefined}
                    onFocus={() => {
                      planChipHadFocusRef.current = true;
                    }}
                    onBlur={() => {
                      planChipHadFocusRef.current = false;
                    }}
                    onClick={() => {
                      // Inert while busy; the click still reaches the
                      // composer surface, as one on a bare part of the
                      // toolbar would.
                      // 処理中は何もしない。クリック自体はツールバーの空き部分をクリックしたときと同様に
                      // コンポーザー面まで届く。
                      if (planControlsDisabled) return;
                      onTogglePlan?.();
                      // The chip unmounts once Plan is off, so it
                      // hands focus on rather than dropping it to the
                      // body. The composer surface this click also
                      // reaches would focus too; asking here does not
                      // leave the handoff to that. Propagation is left
                      // alone so the surface still closes the
                      // permission and model menus and the touch
                      // quick actions, as it did for the switch this
                      // replaces.
                      // Plan がオフになるとチップはアンマウントされるので、フォーカスを body に落とさず引き継ぐ。
                      // このクリックが届くコンポーザー面もフォーカスするが、ここで明示的に要求して
                      // そちら任せにはしない。イベント伝播は止めないので、コンポーザー面は従来のスイッチと
                      // 同じく権限メニュー・モデルメニュー・タッチ用クイック操作を閉じる。
                      core.focus();
                    }}
                  >
                    {/* The close mark shares the icon slot and takes
                        it over on hover or keyboard focus, so a
                        mouse user sees no × at rest and the chip
                        keeps its width when the mark appears. */}
                    <span
                      className={`${styles.toolBtnModeIcon} ${styles.planChipIcon}`}
                    >
                      <ModeIcon mode="plan" />
                      <span className={styles.planChipClose} aria-hidden="true">
                        <XIcon size={12} strokeWidth={2} />
                      </span>
                    </span>
                    {showPlanLabel && (
                      <span className={styles.toolBtnText}>{planLabel}</span>
                    )}
                  </button>
                </TooltipTrigger>
                <span id={planDescriptionId} className="sr-only">
                  {planTooltip}
                </span>
                <TooltipContent side="top">{planTooltip}</TooltipContent>
              </Tooltip>
            </TooltipProvider>
          )}
          {showWorkflowChip && workflowControl && (
            <TooltipProvider delayDuration={300}>
              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    className={`${styles.toolBtn} ${styles.planChip} ${styles.workflowChip}`}
                    data-web-shell-workflow-chip
                    data-workflow-state={workflowControl.status}
                    data-unavailable={workflowChipUnavailable ? '' : undefined}
                    data-labelled={showWorkflowLabel ? '' : undefined}
                    aria-pressed
                    aria-label={workflowControl.messages.label}
                    aria-describedby={workflowChipDescriptionId}
                    aria-busy={workflowControl.pending || undefined}
                    // Not the native attribute, so focus survives the
                    // pending write the chip's own click starts.
                    // ネイティブの disabled 属性は使わない。チップ自身のクリックが始める保存処理の間もフォーカスを保つため。
                    aria-disabled={workflowControl.disabled || undefined}
                    onFocus={() => {
                      workflowChipHadFocusRef.current = true;
                    }}
                    onBlur={() => {
                      workflowChipHadFocusRef.current = false;
                    }}
                    onClick={() => {
                      if (workflowControl.disabled) return;
                      onWorkflowModeChange?.(false);
                    }}
                  >
                    <span
                      className={`${styles.toolBtnModeIcon} ${styles.planChipIcon}`}
                    >
                      <GitBranchIcon />
                      <span className={styles.planChipClose} aria-hidden="true">
                        <XIcon size={12} strokeWidth={2} />
                      </span>
                    </span>
                    {showWorkflowLabel && (
                      <span className={styles.toolBtnText}>Workflow</span>
                    )}
                  </button>
                </TooltipTrigger>
                <span id={workflowChipDescriptionId} className="sr-only">
                  {workflowChipTooltip}
                </span>
                <TooltipContent side="top">
                  {workflowChipTooltip}
                </TooltipContent>
              </Tooltip>
            </TooltipProvider>
          )}
          {showWorkflowSwitch && workflowControl && (
            <TooltipProvider delayDuration={300}>
              <Tooltip>
                <TooltipTrigger asChild>
                  <label
                    className={`${styles.toolBtn} ${styles.planControl}`}
                    data-web-shell-workflow-switch
                    data-workflow-state={workflowControl.status}
                    data-disabled={workflowControl.disabled ? '' : undefined}
                  >
                    {showWorkflowLabel ? (
                      <span className={styles.toolBtnText}>Workflow</span>
                    ) : (
                      <span className={styles.toolBtnModeIcon}>
                        <GitBranchIcon />
                      </span>
                    )}
                    <Switch
                      size="sm"
                      className="after:inset-x-0"
                      aria-label={workflowControl.messages.label}
                      aria-describedby={workflowSwitchDescriptionId}
                      checked={Boolean(workflowControl.mode?.requested)}
                      disabled={workflowControl.disabled}
                      onCheckedChange={(next) => onWorkflowModeChange?.(next)}
                    />
                  </label>
                </TooltipTrigger>
                <span id={workflowSwitchDescriptionId} className="sr-only">
                  {workflowControl.description}
                </span>
                <TooltipContent side="top">
                  {workflowControl.description}
                </TooltipContent>
              </Tooltip>
            </TooltipProvider>
          )}
          {showPlanSwitch && (
            <TooltipProvider delayDuration={300}>
              <Tooltip>
                <TooltipTrigger asChild>
                  <label
                    className={`${styles.toolBtn} ${styles.planControl}`}
                    data-web-shell-plan-control
                    data-disabled={planControlsDisabled ? '' : undefined}
                  >
                    {showPlanLabel ? (
                      <span className={styles.toolBtnText}>{planLabel}</span>
                    ) : (
                      <span className={styles.toolBtnModeIcon}>
                        <ModeIcon mode="plan" />
                      </span>
                    )}
                    <Switch
                      size="sm"
                      className="after:inset-x-0"
                      data-web-shell-plan-button
                      aria-label={planLabel}
                      aria-describedby={planDescriptionId}
                      checked={planMode}
                      disabled={planControlsDisabled}
                      onCheckedChange={onTogglePlan}
                    />
                  </label>
                </TooltipTrigger>
                <span id={planDescriptionId} className="sr-only">
                  {planTooltip}
                </span>
                <TooltipContent side="top">{planTooltip}</TooltipContent>
              </Tooltip>
            </TooltipProvider>
          )}
          {showModelAction && (
            <div
              className={`${styles.dropdownWrapper} ${
                showModelLabel ? '' : styles.dropdownWrapperCompact
              }`}
            >
              <ToolbarPopover
                compact={compactOverlays}
                open={modelDropdownOpen}
                items={modelItems}
                searchAction={
                  modelRefresh?.refresh ? (
                    <ModelRefreshControl state={modelRefresh} />
                  ) : undefined
                }
                searchStatus={<ModelRefreshError state={modelRefresh} />}
                activeId={currentModel}
                onOpenChange={(open) => {
                  setModelDropdownOpen(open);
                  if (open) {
                    setModeDropdownOpen(false);
                    void modelRefresh?.refreshLocal?.();
                  }
                }}
                onSelect={handleModelSelect}
                itemTooltipMount={mountUnavailableModelTooltip}
                modelPicker={modelPicker}
                pickerContext={pickerContext}
                tooltip={modelLabel}
                showCheck
                searchable
                searchLabel={t('common.search')}
                noResultsLabel={(query) => t('model.noMatch', { query })}
                submenu={
                  showReasoningOptions
                    ? {
                        triggerLabel: modelLabel,
                        triggerAriaLabel: `${t('model.select')}: ${modelLabel}`,
                        sectionLabel: t('model.section'),
                      }
                    : undefined
                }
                header={
                  showReasoningOptions && reasoning ? (
                    <ModelReasoningControls
                      reasoning={reasoning}
                      onSelect={onSelectReasoningEffort}
                    />
                  ) : undefined
                }
                trigger={
                  <button
                    className={`${styles.toolBtn} ${styles.modelToolBtn} ${
                      showModelLabel ? '' : styles.toolBtnCompact
                    }`}
                    data-web-shell-model-button
                    disabled={modelControlsDisabled}
                    data-web-shell-toolbar-popover-trigger
                    onClick={(e) => {
                      e.stopPropagation();
                      core.closeSlashMenu();
                      core.closeAtMenu();
                    }}
                    aria-label={`${t('model.select')}: ${normalizedModelChipLabel}`}
                    title={normalizedModelChipLabel}
                  >
                    <span className={styles.toolBtnModelIcon}>
                      <ModelIcon />
                    </span>
                    {showModelLabel && (
                      <span className={styles.toolBtnText}>
                        {normalizedModelChipLabel}
                      </span>
                    )}
                    <span className={styles.toolBtnArrow}>
                      <ChevronDownIcon />
                    </span>
                  </button>
                }
              />
            </div>
          )}
          {ToolbarEnd && (
            <div ref={toolbarEndRef} className={styles.toolbarEnd}>
              <ToolbarEnd
                disabled={disabled}
                isRunning={isRunning}
                currentMode={currentMode}
                currentModel={currentModel}
                sessionName={sessionName}
              />
            </div>
          )}
        </div>
      </div>
    );

    // 【補足】ツールバー右側の要素群: ホスト提供の ToolbarRight、チャット幅切替（空き幅があるときだけ）、
    // コンテキスト使用量リング（クリックで詳細/圧縮操作のポップオーバー）、`/` コマンドメニューボタン。
    const toolbarSecondary = (
      <>
        {ToolbarRight && (
          <div
            ref={toolbarRightCustomRef}
            className={styles.toolbarRightCustom}
            data-hide-during-mobile-voice
          >
            <ToolbarRight
              disabled={disabled}
              isRunning={isRunning}
              currentMode={currentMode}
              currentModel={currentModel}
              sessionName={sessionName}
            />
          </div>
        )}
        {!isMobile &&
          showChatWidthToggle &&
          widthToggleFits &&
          showToolbarAction('widthMode') && (
            <button
              ref={widthToggleRef}
              className={`${styles.toolBtn} ${styles.widthModeBtn}`}
              data-hide-during-mobile-voice
              onClick={(e) => {
                e.stopPropagation();
                onChatWidthModeChange?.(
                  chatWidthMode === 'wide' ? '1000' : 'wide',
                );
              }}
              disabled={!onChatWidthModeChange}
              aria-label={
                chatWidthMode === 'wide'
                  ? t('settings.option.ui.chatWidth.1000')
                  : t('settings.option.ui.chatWidth.wide')
              }
              title={
                chatWidthMode === 'wide'
                  ? t('settings.option.ui.chatWidth.1000')
                  : t('settings.option.ui.chatWidth.wide')
              }
              data-tooltip={
                chatWidthMode === 'wide'
                  ? t('settings.option.ui.chatWidth.1000')
                  : t('settings.option.ui.chatWidth.wide')
              }
            >
              <span className={styles.toolBtnIcon}>
                <WidthModeIcon mode={chatWidthMode} />
              </span>
            </button>
          )}
        {showToolbarAction('contextUsage') &&
          (contextUsageAlwaysVisible || knownContextUsage) && (
            <ContextUsagePopover
              key={sessionId}
              tokenCount={tokenCount}
              contextWindow={contextWindow}
              known={contextUsageKnown}
              controls={contextUsageControls}
              onOpenDetails={onOpenContextUsage}
              showSnapshotHint={contextRingHint}
            >
              <button
                className={`${styles.toolBtn} ${styles.contextUsageBtn}`}
                data-hide-during-mobile-voice
                data-web-shell-context-usage
                onClick={(e) => {
                  e.stopPropagation();
                  contextRingAction?.();
                }}
                disabled={!contextRingAction && contextUsageKnown === undefined}
                aria-label={
                  knownContextUsage
                    ? t('status.contextUsed', {
                        pct: ((tokenCount / contextWindow) * 100).toFixed(1),
                      })
                    : t('contextUsage.title')
                }
              >
                <span className={styles.toolBtnIcon}>
                  <ContextUsageRing
                    pct={
                      knownContextUsage ? (tokenCount / contextWindow) * 100 : 0
                    }
                  />
                </span>
                {knownContextUsage && (
                  <span
                    className={styles.contextUsagePercentage}
                    data-level={getContextUsageLevel(
                      (tokenCount / contextWindow) * 100,
                    )}
                    aria-hidden="true"
                  >
                    {((tokenCount / contextWindow) * 100).toFixed(1)}%
                  </span>
                )}
              </button>
            </ContextUsagePopover>
          )}
        {!isMobile && showCommandAction && (
          <button
            type="button"
            className={`${styles.toolBtn} ${styles.toolBtnCompact}`}
            data-web-shell-command-button
            aria-label={t('help.shortcut.commandMenu')}
            title={t('help.shortcut.commandMenu')}
            disabled={disabled}
            onClick={(event) => {
              event.stopPropagation();
              if (!core.openSlashMenu()) {
                core.insertText('/');
                core.focus();
              }
            }}
          >
            <span className={styles.toolBtnIcon}>
              <SlashIcon />
            </span>
          </button>
        )}
      </>
    );

    // 【補足】モバイルのシンプル表示 ⇔ 詳細表示（advancedMode）の切替ボタン。
    // シンプル表示へ戻るときはシェルモードも解除する。
    const modeToggle = isMobile && simpleVariantEnabled && (
      <button
        type="button"
        className={styles.toolBtn}
        data-hide-during-mobile-voice
        data-web-shell-composer-expand={isSimple ? '' : undefined}
        data-web-shell-composer-collapse={!isSimple ? '' : undefined}
        aria-label={t(
          isSimple
            ? 'composerMobile.advancedMode'
            : 'composerMobile.simpleMode',
        )}
        title={t(
          isSimple
            ? 'composerMobile.advancedMode'
            : 'composerMobile.simpleMode',
        )}
        onMouseDown={(event) => event.preventDefault()}
        onClick={(event) => {
          event.stopPropagation();
          if (!isSimple) core.setShellMode(false);
          setAdvancedMode((current) => !current);
          core.focus();
        }}
      >
        {isSimple ? <Settings2Icon /> : <PanelBottomCloseIcon />}
      </button>
    );

    // Touch accept fills the textarea without submitting (desktop Tab
    // semantics); Send with an empty input still submits the suggestion
    // directly. The chip bar is the single touch accept surface — its
    // content is its label — and it hides once the user starts typing.
    // タッチでの受け入れは送信せずに textarea へ提案を入れるだけ（デスクトップの Tab と同じ意味）。入力が空の
    // まま送信すれば提案を直接送信する。チップバーがタッチでの唯一の受け入れ口で（内容＝ラベル）、
    // ユーザーが入力を始めると隠れる。
    // 【補足】フォローアップ提案（followup suggestion）は、応答後に「次に送りそうな文」を LLM が予測したもの。
    const mobileFollowupSuggestion =
      !disabled &&
      core.mobileComposer &&
      core.mobileComposer.value === '' &&
      core.followupState?.isVisible &&
      core.followupState.suggestion
        ? core.followupState.suggestion
        : null;
    // The right key accepts on a typed prefix too, so its label follows the
    // same completion the key performs, not the empty-draft chip rule.
    // 右矢印キーは入力済みの接頭辞があっても提案を受け入れるので、そのラベルは空下書き用チップの規則ではなく、
    // キーが実際に行う補完と同じものに従う。
    const touchFollowupCompletionRaw =
      core.mobileComposer && core.followupState?.isVisible
        ? getFollowupCompletion(
            core.mobileComposer.value,
            core.followupState.suggestion,
          )
        : null;
    // Label only announces an accept when there is an actual remainder; an
    // exact-match draft falls through to the caret move, same as the key.
    // 実際に補完される残りがあるときだけ「受け入れ」とラベル表示する。提案と完全一致する下書きでは
    // キーと同様にカーソル移動として扱う。
    const touchFollowupCompletion =
      touchFollowupCompletionRaw &&
      core.mobileComposer &&
      touchFollowupCompletionRaw.length > core.mobileComposer.value.length
        ? touchFollowupCompletionRaw
        : null;

    // 【補足】入力欄（エディタ領域）とその下のツールバー（左: toolbarLeading、右: toolbarSecondary・
    // 音声ボタン・停止/送信ボタン）をまとめた JSX。シンプル表示では toolbarLeading を出さない。
    // 送信ボタンは状態により 3 役を兼ねる: 準備中（ローディング表示）/ 停止（実行中で下書きが空）/ 送信。
    const primaryInput = (
      <>
        <div className={styles.editorArea}>
          {core.shellMode && (
            <span className={styles.shellPrefix} aria-hidden="true">
              !
            </span>
          )}
          {core.mobileComposer ? (
            // Touch devices get a plain textarea instead of CodeMirror:
            // mobile virtual keyboards and IMEs interact poorly with the
            // contenteditable editor (#5958). Enter inserts a newline
            // natively; submission goes through the Send button.
            // タッチ端末では CodeMirror ではなく素の textarea を使う。モバイルの仮想キーボードや IME は
            // contenteditable ベースのエディタと相性が悪いため（#5958）。Enter はネイティブに改行を入れ、
            // 送信は送信ボタン経由で行う。
            <textarea
              ref={core.mobileComposer.textareaRef}
              className={styles.mobileTextarea}
              value={core.mobileComposer.value}
              onChange={core.mobileComposer.onChange}
              onCompositionStart={() => core.setComposing(true)}
              onCompositionEnd={() => core.setComposing(false)}
              onSelect={(event) => {
                core.resetVerticalColumn();
                core.mobileComposer?.onSelect?.(event);
              }}
              onKeyDown={core.mobileComposer.onKeyDown}
              onFocus={() => {
                clearSlashPanelPointerState();
                setMobileFocused(true);
              }}
              onBlur={(event) => {
                setMobileFocused(false);
                const nextTarget = event.relatedTarget;
                const keepSlashMenu =
                  slashPanelPointerActiveRef.current ||
                  (nextTarget instanceof Node &&
                    (slashPanelRef.current?.contains(nextTarget) ||
                      slashDetailRef.current?.contains(nextTarget)));
                core.mobileComposer?.onBlur(event, { keepSlashMenu });
              }}
              placeholder={core.mobileComposer.placeholder}
              disabled={core.disabled}
              rows={1}
              enterKeyHint="enter"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              data-web-shell-composer-editor
            />
          ) : (
            <div ref={core.containerRef} data-web-shell-composer-editor />
          )}
        </div>
        <div
          ref={toolbarRef}
          className={styles.toolbar}
          data-mobile-voice-active={mobileVoiceActive || undefined}
        >
          {!isSimple && toolbarLeading}
          <div
            ref={toolbarRightRef}
            className={styles.toolbarRight}
            data-web-shell-simple-idle={
              isSimple && !core.hasContent && !isRunning && !composerPreparing
                ? ''
                : undefined
            }
          >
            {isMobile &&
              !isSimple &&
              !mobileVoiceActive &&
              !showAddMenuAction &&
              shellModeEnabled && (
                <button
                  type="button"
                  className={styles.toolBtn}
                  disabled={disabled}
                  aria-label={t(
                    core.shellMode
                      ? 'quickActions.exitShellMode'
                      : 'quickActions.shellMode',
                  )}
                  title={t(
                    core.shellMode
                      ? 'quickActions.exitShellMode'
                      : 'quickActions.shellMode',
                  )}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={(event) => {
                    event.stopPropagation();
                    core.toggleShellMode();
                  }}
                >
                  <span aria-hidden="true">!</span>
                </button>
              )}
            {!isSimple && toolbarSecondary}
            {modeToggle}
            {showToolbarAction('voice') &&
              (LiveVoiceButtonComponent || VoiceButtonComponent) && (
                <>
                  {LiveVoiceButtonComponent && (
                    <LiveVoiceButtonComponent
                      portalContainer={liveVoicePortalContainer}
                      hideInactiveTrigger={
                        isSimple || (isMobile && Boolean(showAddMenuAction))
                      }
                      open={liveVoiceOpen}
                      onOpenChange={setLiveVoiceOpen}
                      onSupportedChange={setLiveVoiceSupported}
                      onRequestFocusFallback={() => {
                        containerRef.current
                          ?.querySelector<HTMLButtonElement>(
                            '[data-testid="composer-add-menu-trigger"]',
                          )
                          ?.focus();
                      }}
                    />
                  )}
                  {VoiceButtonComponent && (
                    <span
                      data-web-shell-simple-voice={isSimple ? '' : undefined}
                      hidden={
                        isSimple &&
                        (core.hasContent || isRunning || composerPreparing) &&
                        !voiceActive
                      }
                      style={{
                        // Inline display must not override [hidden] in simple mode.
                        // シンプル表示ではインラインの display 指定が [hidden] 属性を上書きしてはならない。
                        display: !isSimple ? 'contents' : undefined,
                      }}
                    >
                      <VoiceButtonComponent
                        ref={voiceButtonRef}
                        disabled={disabled}
                        onActiveChange={setVoiceActive}
                        target={voiceTarget}
                        statusRevision={voiceStatusRevision}
                        onInsert={(text) => insertVoiceTextRef.current(text)}
                      />
                    </span>
                  )}
                </>
              )}
            {(isMobile || isSimple) &&
              isRunning &&
              (core.hasContent || voiceActive) && (
                <button
                  type="button"
                  className={`${styles.sendBtn} ${styles.sendBtnRunning}`}
                  disabled={cancelPreparing || !onCancel}
                  data-web-shell-composer-stop
                  {...touchDownGuard}
                  aria-label={t('composerMobile.stop')}
                  onClick={(event) => {
                    event.stopPropagation();
                    onCancel?.();
                  }}
                >
                  <StopIcon />
                </button>
              )}
            <button
              className={
                submitLoading || stopAffordance
                  ? `${styles.sendBtn} ${styles.sendBtnRunning}${
                      cancelArmed ? ` ${styles.sendBtnArmed}` : ''
                    }`
                  : styles.sendBtn
              }
              disabled={
                submitLoading
                  ? true
                  : stopAffordance
                    ? !onCancel
                    : core.submitBlocked || (!core.hasContent && !voiceActive)
              }
              data-web-shell-composer-submit
              {...touchDownGuard}
              onClick={(e) => {
                e.stopPropagation();
                if (submitLoading) {
                  return;
                }
                if (stopAffordance) {
                  onCancel?.();
                  return;
                }
                core.submitText();
              }}
              aria-label={
                submitLoading
                  ? t('common.loading')
                  : stopAffordance
                    ? cancelArmed && !isMobile
                      ? t('stream.cancelArmed')
                      : t(isMobile ? 'composerMobile.stop' : 'stream.cancel')
                    : t('editor.send')
              }
              title={
                isRunning && cancelArmed && !isMobile
                  ? t('stream.cancelArmed')
                  : undefined
              }
            >
              {submitLoading ? (
                <LoadingIcon />
              ) : stopAffordance ? (
                cancelArmed && !isMobile ? (
                  <span className={styles.escLabel} aria-hidden="true">
                    Esc
                  </span>
                ) : (
                  <StopIcon />
                )
              ) : (
                <SendIcon />
              )}
            </button>
            <span role="status" aria-live="polite" className={styles.srOnly}>
              {isRunning && cancelArmed && !isMobile
                ? t('stream.cancelArmed')
                : ''}
            </span>
          </div>
        </div>
      </>
    );

    // 【補足】最終的なレイアウト。外側から順に:
    //   1. アップロード状況の帯（uploadStrip）
    //   2. コンポーザー本体の枠（container）: 隠しファイル入力、履歴検索パネル、画像サムネイル、タグ/添付ファイル、
    //      ドロップ中オーバーレイ、スラッシュ/@ パネル、モバイル用編集キー、フォローアップ提案、入力行、幅計測用レプリカ
    //   3. コンポーザー下のコンテキスト行（ワークスペース/Git）
    //   4. モバイルの全画面エディタダイアログ、ドロップ時の「参照/アップロード」選択ダイアログ
    // 下の JSX 内コメントの訳:
    //   - アップロード帯: スクリーンリーダー向けのライブリージョンは帯ごとに 1 つだけにし、完了/エラーという
    //     終端の遷移だけを流す。行ごとにすると 2% 以上の進捗のたびに読み上げられてしまうため。
    //   - 履歴ボタン: 上下の履歴呼び出しキーの隣に置く。追加メニューのドロワーでは全ての添付・参照ページの
    //     さらに下に埋もれてしまい、過去のプロンプトへの唯一の入口としては深すぎるため。
    //   - コンテキスト行: モバイルの音声モードではツールバーがマイクと送信だけになるので、この行も一緒に退く。
    //     wide/medium のタッチレイアウトではワークスペース/Git を編集キーと同じ行に置き、狭いスマートフォンでは
    //     入力欄からフォーカスが外れている間だけコンテキスト帯をコンポーザーの下に移して、6 キーの編集バーを
    //     必ず 1 行に収める。
    return (
      <div
        className={`${styles.editorShell} ${
          modeDropdownOpen || modelDropdownOpen
            ? styles.editorShellDropdownOpen
            : ''
        }`}
        data-composer
        data-web-shell-composer
        data-web-shell-composer-variant={isSimple ? 'simple' : 'default'}
        data-web-shell-simple-voice-active={
          isSimple && voiceActive ? '' : undefined
        }
        data-web-shell-mobile-composer={isMobile || undefined}
        data-web-shell-compact-composer={compactOverlays ? '' : undefined}
        onDragOver={cancelShellFileDrag}
        onDrop={cancelShellFileDrag}
      >
        {fileUpload.uploads.length > 0 && (
          <div className={styles.uploadStrip} data-web-shell-upload-strip>
            {/* One live region per strip, fed only by terminal transitions:
                per-row regions would announce every >=2% progress tick. */}
            <div className={styles.srOnly} role="status" aria-live="polite">
              {fileUpload.uploads
                .filter(
                  (upload) =>
                    upload.status === 'done' || upload.status === 'error',
                )
                .map(
                  (upload) =>
                    `${upload.file.name}: ${uploadStatusText(upload)}`,
                )
                .join(' \u2014 ')}
            </div>
            {fileUpload.uploads.map((upload) => {
              const busy =
                upload.status === 'pending' || upload.status === 'uploading';
              const previewable =
                Boolean(onAttachmentPreview) &&
                upload.status === 'done' &&
                Boolean(upload.resultPath);
              return (
                <div
                  key={upload.id}
                  className={styles.uploadRow}
                  data-status={upload.status}
                  data-previewable={previewable || undefined}
                >
                  <button
                    type="button"
                    className={styles.uploadRowPreview}
                    disabled={!previewable}
                    onClick={() =>
                      onAttachmentPreview?.({
                        name: upload.file.name,
                        workspacePath: upload.resultPath!,
                      })
                    }
                  >
                    <FileTypeIcon
                      name={upload.file.name}
                      mimeType={upload.file.type}
                      size={20}
                      className={styles.uploadRowIcon}
                      aria-hidden="true"
                    />
                    <span
                      className={styles.uploadRowName}
                      title={upload.file.name}
                    >
                      {upload.file.name}
                    </span>
                    <span className={styles.uploadRowStatus}>
                      {busy && (
                        <LoaderCircleIcon
                          className={styles.uploadRowSpinner}
                          aria-hidden="true"
                        />
                      )}
                      <span
                        className={styles.uploadRowStatusText}
                        title={uploadStatusText(upload)}
                      >
                        {uploadStatusText(upload)}
                      </span>
                    </span>
                  </button>
                  <button
                    type="button"
                    className={styles.uploadRowAction}
                    aria-label={
                      busy
                        ? t('composer.upload.cancel')
                        : t('composer.upload.dismiss')
                    }
                    onClick={(event) => {
                      event.stopPropagation();
                      fileUpload.removeUpload(upload.id);
                    }}
                  >
                    <XIcon aria-hidden="true" />
                  </button>
                </div>
              );
            })}
          </div>
        )}
        <div
          ref={containerRef}
          className={styles.container}
          style={
            mobileContextRowHeight === undefined
              ? undefined
              : ({
                  '--chat-editor-context-row-height': `${mobileContextRowHeight}px`,
                } as CSSProperties)
          }
          data-web-shell-composer-surface
          tabIndex={-1}
          data-at-panel-open={hasAtMenu || undefined}
          data-upload-drag-active={uploadDragActive || undefined}
          data-image-drag-active={
            (core.imageDragActive && !uploadDragActive) || undefined
          }
          aria-busy={core.pendingImageBatchCount > 0 || undefined}
          {...core.imageTransferHandlers}
          onDragEnter={handleUploadDragEnter}
          onDragOver={handleUploadDragOver}
          onDragLeave={handleUploadDragLeave}
          onDropCapture={handleUploadDrop}
          // Preserve the legacy marker for composers with the glow enabled.
          // グロー演出が有効なコンポーザーには、従来からのマーカー属性を残しておく。
          data-dac-glow={composerGlowEnabled || undefined}
          onClick={(event) => {
            setModeDropdownOpen(false);
            setModelDropdownOpen(false);
            if (
              event.target instanceof Element &&
              event.target.closest('[data-web-shell-mobile-editing-actions]')
            )
              return;
            core.focus();
          }}
        >
          {composerGlowEnabled && (
            <>
              <div className={styles.dacAura} aria-hidden="true" />
              <div className={styles.dacHalo} aria-hidden="true" />
            </>
          )}
          {uploadEnabled && (
            <input
              ref={fileInputRef}
              type="file"
              multiple
              className={styles.hiddenUploadInput}
              data-web-shell-upload-input
              onChange={handleUploadPickerChange}
              tabIndex={-1}
              aria-hidden="true"
            />
          )}
          {searchMode && (
            <div
              ref={searchUiRef}
              className={styles.searchPanel}
              onMouseDown={(event) => event.stopPropagation()}
              onClick={(event) => event.stopPropagation()}
            >
              <div className={styles.searchBar}>
                <span className={styles.searchLabel}>
                  {t(
                    isMobile ? 'composerMobile.history' : 'editor.searchLabel',
                  )}
                </span>
                <input
                  ref={searchInputRef}
                  className={styles.searchInput}
                  data-web-shell-composer-history-search
                  autoCapitalize="off"
                  autoCorrect="off"
                  spellCheck={false}
                  enterKeyHint="search"
                  value={searchQuery}
                  onChange={handleSearchInput}
                  onCompositionEnd={handleSearchCompositionEnd}
                  onKeyDown={handleSearchKeyDown}
                  placeholder={t('editor.searchPlaceholder')}
                />
                {isMobile && (
                  <button
                    type="button"
                    className={styles.toolBtn}
                    aria-label={t('common.close')}
                    onClick={() => closeSearch(true)}
                  >
                    <XIcon />
                  </button>
                )}
              </div>
              {searchMatches.length > 0 && (
                <div className={styles.searchResults}>
                  {searchMatches.map((match, matchIndex) => {
                    return (
                      <button
                        key={`${match}-${matchIndex}`}
                        type="button"
                        className={`${styles.searchResult} ${
                          matchIndex === searchActiveIndex
                            ? styles.searchResultActive
                            : ''
                        }`}
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={() => {
                          if (restoreSearchMatch) {
                            restoreSearchMatch(match);
                          } else {
                            core.replaceEditorText(match);
                          }
                          closeSearch(false);
                        }}
                      >
                        <span className={styles.searchResultMarker}>
                          {matchIndex === searchActiveIndex ? '›' : ''}
                        </span>
                        <span className={styles.searchResultText}>{match}</span>
                      </button>
                    );
                  })}
                </div>
              )}
              {searchMatches.length === 0 && (
                <div className={styles.searchEmpty}>
                  {t('editor.noHistory')}
                </div>
              )}
            </div>
          )}
          <div className={styles.content} data-web-shell-composer-content>
            {core.pastedImages.length > 0 && (
              <div className={styles.images} data-web-shell-composer-images>
                {core.pastedImages.map((img, i) => {
                  const src = `data:${img.media_type};base64,${img.data}`;
                  return (
                    <div key={i} className={styles.imageThumb}>
                      <img
                        src={src}
                        alt=""
                        onClick={
                          onImagePreview ? () => onImagePreview(src) : undefined
                        }
                      />
                      <button
                        type="button"
                        className={styles.imageRemove}
                        disabled={disabled}
                        onClick={(e) => {
                          e.stopPropagation();
                          if (disabled) return;
                          core.removeImage(i);
                        }}
                        aria-label="Remove image"
                      >
                        <svg
                          width="8"
                          height="8"
                          viewBox="0 0 10 10"
                          fill="none"
                          aria-hidden="true"
                        >
                          <path
                            d="M2 2l6 6M8 2l-6 6"
                            stroke="currentColor"
                            strokeWidth="1.5"
                            strokeLinecap="round"
                          />
                        </svg>
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
            {(core.composerTags.length > 0 || core.pastedFiles.length > 0) && (
              <div
                className={styles.attachments}
                data-web-shell-composer-attachments
              >
                {core.composerTags.length > 0 && (
                  <TooltipPrimitive.Provider
                    delayDuration={0}
                    disableHoverableContent={false}
                  >
                    <div className={styles.tags}>
                      {core.composerTags.map((tag) => {
                        const tagInfo = {
                          tag,
                          placement: 'composer' as const,
                          readonly: false,
                        };
                        let tooltip: ReactNode | null | undefined;
                        try {
                          tooltip = renderComposerTagTooltip?.(tagInfo);
                        } catch (error) {
                          console.warn(
                            '[WebShell] composer tag tooltip render failed',
                            error,
                          );
                        }
                        return (
                          <TopComposerTag
                            key={tag.id}
                            tag={tag}
                            content={renderComposerTagContent(tag)}
                            tooltip={tooltip}
                            onActivate={
                              onComposerTagClick ||
                              (isPreviewableFileComposerTag(tag) &&
                                onAttachmentPreview)
                                ? (anchorRect) =>
                                    handleComposerTagClick({
                                      ...tagInfo,
                                      anchorRect,
                                    })
                                : undefined
                            }
                            onRemove={
                              tag.removable !== false
                                ? () => {
                                    core.removeTopTag(tag.id);
                                    core.viewRef.current?.focus();
                                  }
                                : undefined
                            }
                          />
                        );
                      })}
                    </div>
                  </TooltipPrimitive.Provider>
                )}
                {core.pastedFiles.length > 0 && (
                  <div className={styles.files}>
                    {core.pastedFiles.map((file, i) => {
                      const foldedText = file.text;
                      // A folded paste is named after its own title, so the
                      // card renders that title; the name is the fallback for a
                      // paste with nothing to derive one from.
                      // 折りたたまれた貼り付けテキストは自身のタイトルで命名されるので、カードにはそのタイトルを出す。
                      // タイトルを導出できない貼り付けの場合はファイル名をフォールバックにする。
                      const title =
                        foldedText === undefined
                          ? file.name
                          : pastedTextTitle(foldedText, file.name);
                      const openPreview = () =>
                        onAttachmentPreview?.({
                          name: file.name,
                          mimeType: file.media_type,
                          ...(file.data ? { data: file.data } : {}),
                          ...(foldedText !== undefined
                            ? { text: foldedText }
                            : {}),
                        });
                      const removeButton = (
                        <button
                          type="button"
                          className={styles.fileChipRemove}
                          disabled={disabled}
                          onClick={(e) => {
                            e.stopPropagation();
                            if (disabled) return;
                            core.removeFile(i);
                          }}
                          aria-label={`Remove ${title}`}
                        >
                          <svg
                            width="8"
                            height="8"
                            viewBox="0 0 10 10"
                            fill="none"
                            aria-hidden="true"
                          >
                            <path
                              d="M2 2l6 6M8 2l-6 6"
                              stroke="currentColor"
                              strokeWidth="1.5"
                              strokeLinecap="round"
                            />
                          </svg>
                        </button>
                      );
                      if (foldedText === undefined) {
                        return (
                          <div
                            key={`${file.name}-${i}`}
                            className={`${styles.fileChip}${
                              onAttachmentPreview
                                ? ` ${styles.fileChipPreviewable}`
                                : ''
                            }`}
                          >
                            <button
                              type="button"
                              className={styles.fileChipPreview}
                              disabled={!onAttachmentPreview}
                              onClick={openPreview}
                            >
                              <FileAttachmentContent
                                name={file.name}
                                mimeType={file.media_type}
                              />
                            </button>
                            {removeButton}
                          </div>
                        );
                      }
                      // The size is omitted rather than derived from the text
                      // length, which would label characters as bytes.
                      // サイズは文字列長から算出せず省略する。そうすると文字数をバイト数として表示してしまうため。
                      const meta =
                        file.size === undefined
                          ? undefined
                          : formatAttachmentSize(file.size);
                      return (
                        <div
                          key={`${file.name}-${i}`}
                          className={`${styles.fileChip} ${styles.fileChipText}`}
                        >
                          <span className={styles.fileChipIcon}>
                            <FileTypeIcon
                              name={file.name}
                              mimeType={file.media_type}
                              size={24}
                              aria-hidden="true"
                            />
                          </span>
                          <span className={styles.fileChipBody}>
                            <button
                              type="button"
                              className={styles.fileChipTitle}
                              title={title}
                              disabled={!onAttachmentPreview}
                              onClick={openPreview}
                            >
                              {title}
                            </button>
                            <span className={styles.fileChipMeta}>
                              <button
                                type="button"
                                className={styles.fileChipExpand}
                                disabled={disabled}
                                onClick={() => {
                                  if (disabled) return;
                                  core.expandPastedText(i);
                                }}
                              >
                                {t('editor.pastedTextShowInEditor')}
                                <ChevronRightIcon
                                  size={12}
                                  aria-hidden="true"
                                />
                              </button>
                              {meta === undefined ? null : <span>{meta}</span>}
                            </span>
                          </span>
                          {removeButton}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
            {uploadDragActive && (
              <div
                className={styles.uploadDropOverlay}
                data-web-shell-upload-drop-overlay
              >
                <UploadIcon aria-hidden="true" />
                <span>{t('composer.upload.drop')}</span>
              </div>
            )}
            {core.slashMenu && (
              <SlashCommandPanel
                menu={core.slashMenu}
                commands={commands}
                skills={skills}
                loading={skillsLoading}
                loadError={skillsLoadError}
                anchorRef={containerRef}
                panelRef={slashPanelRef}
                detailRef={slashDetailRef}
                compact={compactOverlays}
                mobile={isMobile}
                onPanelInteractStart={markSlashPanelPointerStart}
                onPanelInteractEnd={markSlashPanelPointerEnd}
                onClose={core.closeSlashMenu}
                onSelect={core.selectSlashCompletion}
                onAccept={(index) => {
                  clearSlashPanelPointerState();
                  return core.acceptSlashCompletion(index, true);
                }}
              />
            )}
            {core.atMenu && (
              <AtMentionPanel
                menu={core.atMenu}
                anchorRef={containerRef}
                panelRef={atPanelRef}
                compact={compactOverlays}
                onSelect={core.selectAtCompletion}
                onAccept={core.acceptAtCompletion}
                onBack={() => {
                  const result = core.backAtCategories();
                  if (result === 'categories') {
                    window.setTimeout(() => core.focus(), 0);
                  }
                  return Boolean(result);
                }}
                onSearch={core.updateAtSearch}
                onSelectTab={core.selectAtTab}
              />
            )}
            {core.mobileComposer && !isSimple && !mobileVoiceActive && (
              <div
                className={styles.mobileEditingActions}
                data-web-shell-mobile-editing-actions
                data-mobile-layout={mobileLayoutTier}
              >
                {mobileContextRowVisible && (
                  <div
                    ref={mobileContextRowRef}
                    className={styles.mobileContextRow}
                  >
                    {workspaceControls(false, {
                      compactGit: mobileLayoutTier === 'medium',
                      includeWorkspace: contextChipPlacement !== 'header',
                    })}
                  </div>
                )}
                <div
                  className={styles.mobileEditingKeys}
                  data-web-shell-mobile-editing-keys
                >
                  <button
                    type="button"
                    className={`${styles.toolBtn} ${styles.mobileEditingActionBtn}`}
                    disabled={disabled}
                    aria-label={t('composerMobile.caretUp')}
                    title={t('composerMobile.caretUp')}
                    data-web-shell-mobile-caret-up
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => core.pressEditingKey('up')}
                  >
                    <ArrowUpIcon />
                  </button>
                  <button
                    type="button"
                    className={`${styles.toolBtn} ${styles.mobileEditingActionBtn}`}
                    disabled={disabled}
                    aria-label={t('composerMobile.caretDown')}
                    title={t('composerMobile.caretDown')}
                    data-web-shell-mobile-caret-down
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => core.pressEditingKey('down')}
                  >
                    <ArrowDownIcon />
                  </button>
                  <button
                    type="button"
                    className={`${styles.toolBtn} ${styles.mobileEditingActionBtn}`}
                    disabled={disabled}
                    aria-label={
                      touchFollowupCompletion
                        ? t('composerMobile.acceptFollowup')
                        : t('composerMobile.caretRight')
                    }
                    title={
                      touchFollowupCompletion
                        ? t('composerMobile.acceptFollowup')
                        : t('composerMobile.caretRight')
                    }
                    data-web-shell-mobile-caret-right
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => core.pressEditingKey('right')}
                  >
                    <ArrowRightIcon />
                  </button>
                  <button
                    type="button"
                    className={`${styles.toolBtn} ${styles.mobileEditingActionBtn}`}
                    disabled={disabled}
                    aria-label={t('composerMobile.insertSlash')}
                    title={t('composerMobile.insertSlash')}
                    data-web-shell-mobile-insert-slash
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => core.pressEditingKey('slash')}
                  >
                    <SlashIcon />
                  </button>
                  {/* Beside the Up/Down recall keys: the Add drawer buries
                      this below every attachment and reference page, which
                      is too deep for the only entry to past prompts. */}
                  <button
                    type="button"
                    className={`${styles.toolBtn} ${styles.mobileEditingActionBtn}`}
                    disabled={disabled}
                    aria-label={t('composerMobile.history')}
                    title={t('composerMobile.history')}
                    data-web-shell-mobile-history
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => core.searchState.openHistorySearch()}
                  >
                    <HistoryIcon />
                  </button>
                  <div className={styles.mobileEditingTail}>
                    <button
                      type="button"
                      className={`${styles.toolBtn} ${styles.mobileEditingActionBtn} ${
                        mobileFocused ? '' : styles.mobileKeyboardPlaceholder
                      }`}
                      disabled={!mobileFocused}
                      aria-hidden={!mobileFocused}
                      aria-label={t('composerMobile.hideKeyboard')}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => {
                        clearSlashPanelPointerState();
                        core.closeSlashMenu();
                        core.mobileComposer?.textareaRef.current?.blur();
                      }}
                    >
                      <KeyboardIcon />
                    </button>
                    <button
                      type="button"
                      className={`${styles.toolBtn} ${styles.mobileEditingActionBtn}`}
                      disabled={disabled}
                      aria-label={t('composerMobile.expand')}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => {
                        const textarea =
                          core.mobileComposer?.textareaRef.current;
                        expandedSelectionRef.current = [
                          textarea?.selectionStart ?? 0,
                          textarea?.selectionEnd ?? 0,
                        ];
                        core.closeSlashMenu();
                        setExpandedEditor(true);
                      }}
                    >
                      <Maximize2Icon />
                    </button>
                  </div>
                </div>
              </div>
            )}
            {mobileFollowupSuggestion && (
              <div
                className={styles.mobileFollowup}
                data-web-shell-mobile-followup
              >
                <button
                  type="button"
                  className={styles.mobileFollowupAccept}
                  data-web-shell-mobile-followup-accept
                  aria-label={`${t('composerMobile.acceptFollowup')}: ${mobileFollowupSuggestion}`}
                  title={t('composerMobile.acceptFollowup')}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => core.onAcceptFollowup('tab')}
                >
                  <TextCursorInputIcon
                    size={14}
                    strokeWidth={1.5}
                    aria-hidden="true"
                  />
                  <span className={styles.mobileFollowupText}>
                    {mobileFollowupSuggestion}
                  </span>
                </button>
                <button
                  type="button"
                  className={styles.toolBtn}
                  data-web-shell-mobile-followup-dismiss
                  aria-label={t('composerMobile.dismissFollowup')}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={(event) => {
                    // Dismissing must not bubble into the composer surface's
                    // focus handler: that would focus the empty textarea and
                    // pop the keyboard for a user who only ignored a hint.
                    // 却下操作をコンポーザー面のフォーカス処理へバブリングさせてはならない。そうすると空の textarea に
                    // フォーカスが当たり、ヒントを無視しただけのユーザーにキーボードが開いてしまう。
                    event.stopPropagation();
                    core.onDismissFollowup();
                  }}
                >
                  <XIcon />
                </button>
              </div>
            )}
            <div className={styles.inputRow}>
              {isSimple && renderAddMenu()}
              {primaryInput}
            </div>
            <div
              ref={toolbarMeasurementsRef}
              className={styles.toolbarMeasurements}
              aria-hidden="true"
            >
              {workspaceChipInToolbar && selectedWorkspace && (
                <>
                  <span
                    data-toolbar-measure="workspaceSelect:collapsed"
                    className={`${styles.toolBtn} ${styles.workspaceSelectTrigger} ${styles.workspaceSelectTriggerCompact}`}
                  >
                    <FolderClosedIcon size={16} strokeWidth={1.2} />
                    <span className={styles.toolBtnText}>
                      {selectedWorkspaceLabel}
                    </span>
                    <span className={styles.toolBtnArrow}>
                      <ChevronDownIcon />
                    </span>
                  </span>
                  <span
                    data-toolbar-measure="workspaceSelect:expanded"
                    className={`${styles.toolBtn} ${styles.workspaceSelectTrigger}`}
                  >
                    <FolderClosedIcon size={16} strokeWidth={1.2} />
                    <span className={styles.toolBtnText}>
                      {selectedWorkspaceLabel}
                    </span>
                    <span className={styles.toolBtnArrow}>
                      <ChevronDownIcon />
                    </span>
                  </span>
                </>
              )}
              {workspaceIndicatorVisible && workspaceName && (
                <>
                  <span
                    data-toolbar-measure="workspace:collapsed"
                    className={`${styles.workspaceChip} ${styles.workspaceChipCompact}`}
                  >
                    <span className={styles.workspaceChipIcon} />
                    <span className={styles.workspaceChipText}>
                      {workspaceName}
                    </span>
                  </span>
                  <span
                    data-toolbar-measure="workspace:expanded"
                    className={styles.workspaceChip}
                  >
                    <span className={styles.workspaceChipIcon} />
                    <span className={styles.workspaceChipText}>
                      {workspaceName}
                    </span>
                  </span>
                </>
              )}
              {gitChipInToolbar && gitBranch && (
                <>
                  {renderGitBranchMeasure(true, false, 'gitBranch:collapsed')}
                  {renderGitBranchMeasure(false, false, 'gitBranch:label')}
                  {renderGitBranchMeasure(false, true, 'gitBranch:expanded')}
                </>
              )}
              <span
                data-toolbar-measure="mode:collapsed"
                className={`${styles.toolBtn} ${styles.modeToolBtn} ${styles.toolBtnCompact}`}
              >
                <span className={styles.toolBtnModeIcon}>
                  <ModeIcon mode={currentMode} />
                </span>
                <span className={styles.toolBtnText}>{modeLabel}</span>
                <span className={styles.toolBtnArrow}>
                  <ChevronDownIcon />
                </span>
              </span>
              <span
                data-toolbar-measure="mode:expanded"
                className={`${styles.toolBtn} ${styles.modeToolBtn}`}
              >
                <span className={styles.toolBtnModeIcon}>
                  <ModeIcon mode={currentMode} />
                </span>
                <span className={styles.toolBtnText}>{modeLabel}</span>
                <span className={styles.toolBtnArrow}>
                  <ChevronDownIcon />
                </span>
              </span>
              {showPlanChip && (
                <>
                  <span
                    data-toolbar-measure="plan:collapsed"
                    className={`${styles.toolBtn} ${styles.planChip}`}
                  >
                    <span className={styles.toolBtnModeIcon}>
                      <ModeIcon mode="plan" />
                    </span>
                  </span>
                  <span
                    data-toolbar-measure="plan:expanded"
                    className={`${styles.toolBtn} ${styles.planChip}`}
                  >
                    <span className={styles.toolBtnModeIcon}>
                      <ModeIcon mode="plan" />
                    </span>
                    <span className={styles.toolBtnText}>{planLabel}</span>
                  </span>
                </>
              )}
              {showPlanSwitch && (
                <>
                  <span
                    data-toolbar-measure="plan:collapsed"
                    className={`${styles.toolBtn} ${styles.planControl}`}
                  >
                    <span className={styles.toolBtnModeIcon}>
                      <ModeIcon mode="plan" />
                    </span>
                    <Switch size="sm" tabIndex={-1} checked={planMode} />
                  </span>
                  <span
                    data-toolbar-measure="plan:expanded"
                    className={`${styles.toolBtn} ${styles.planControl}`}
                  >
                    <span className={styles.toolBtnText}>{planLabel}</span>
                    <Switch size="sm" tabIndex={-1} checked={planMode} />
                  </span>
                </>
              )}
              {showWorkflowChip && (
                <>
                  <span
                    data-toolbar-measure="workflow:collapsed"
                    className={`${styles.toolBtn} ${styles.planChip}`}
                  >
                    <span className={styles.toolBtnModeIcon}>
                      <GitBranchIcon />
                    </span>
                  </span>
                  <span
                    data-toolbar-measure="workflow:expanded"
                    className={`${styles.toolBtn} ${styles.planChip}`}
                  >
                    <span className={styles.toolBtnModeIcon}>
                      <GitBranchIcon />
                    </span>
                    <span className={styles.toolBtnText}>Workflow</span>
                  </span>
                </>
              )}
              {showWorkflowSwitch && (
                <>
                  <span
                    data-toolbar-measure="workflow:collapsed"
                    className={`${styles.toolBtn} ${styles.planControl}`}
                  >
                    <span className={styles.toolBtnModeIcon}>
                      <GitBranchIcon />
                    </span>
                    <Switch
                      size="sm"
                      tabIndex={-1}
                      checked={Boolean(workflowControl?.mode?.requested)}
                    />
                  </span>
                  <span
                    data-toolbar-measure="workflow:expanded"
                    className={`${styles.toolBtn} ${styles.planControl}`}
                  >
                    <span className={styles.toolBtnText}>Workflow</span>
                    <Switch
                      size="sm"
                      tabIndex={-1}
                      checked={Boolean(workflowControl?.mode?.requested)}
                    />
                  </span>
                </>
              )}
              <span
                data-toolbar-measure="model:collapsed"
                className={`${styles.toolBtn} ${styles.modelToolBtn} ${styles.toolBtnCompact}`}
              >
                <span className={styles.toolBtnModelIcon}>
                  <ModelIcon />
                </span>
                <span className={styles.toolBtnText}>
                  {normalizedModelChipLabel}
                </span>
                <span className={styles.toolBtnArrow}>
                  <ChevronDownIcon />
                </span>
              </span>
              <span
                data-toolbar-measure="model:expanded"
                className={`${styles.toolBtn} ${styles.modelToolBtn}`}
              >
                <span className={styles.toolBtnModelIcon}>
                  <ModelIcon />
                </span>
                <span className={styles.toolBtnText}>
                  {normalizedModelChipLabel}
                </span>
                <span className={styles.toolBtnArrow}>
                  <ChevronDownIcon />
                </span>
              </span>
            </div>
          </div>
        </div>
        {/* Mobile voice mode strips the toolbar down to the microphone and
            send, so the row follows it out of the way. Wide/medium touch
            layouts keep workspace/Git inline with the editing keys; narrow
            phones move the context strip below the composer while blurred so
            the 6-key editing bar stays strictly single-row. */}
        {((!isSimple && !isMobile && contextRowVisible && !mobileVoiceActive) ||
          mobileBelowContextRowVisible) && (
          <div
            className={styles.contextRow}
            data-web-shell-composer-context-row
          >
            {isMobile ? (
              workspaceControls(false, {
                includeWorkspace: contextChipPlacement !== 'header',
              })
            ) : (
              <>
                {workspaceSelectVisible && renderWorkspaceSelector(false)}
                {gitBranchVisible && renderGitBranchChip(false)}
                {gitContextControl}
              </>
            )}
          </div>
        )}
        {core.mobileComposer && (
          <Dialog open={expandedEditor} onOpenChange={setExpandedEditor}>
            <DialogContent
              className={styles.mobileExpandedEditor}
              aria-describedby={undefined}
              showCloseButton={false}
              data-web-shell-expanded-editor
              onOpenAutoFocus={(event) => {
                event.preventDefault();
                core.mobileComposer?.expandedTextareaRef.current?.focus();
                core.mobileComposer?.expandedTextareaRef.current?.setSelectionRange(
                  ...expandedSelectionRef.current,
                );
              }}
              onCloseAutoFocus={(event) => {
                event.preventDefault();
                if (disabled) {
                  if (document.activeElement === document.body)
                    containerRef.current?.focus();
                } else {
                  const textarea = core.mobileComposer?.textareaRef.current;
                  textarea?.focus();
                  textarea?.setSelectionRange(...expandedSelectionRef.current);
                }
              }}
            >
              <div className={styles.mobileExpandedHeader}>
                <DialogTitle>{t('composerMobile.expand')}</DialogTitle>
                <Button
                  variant="ghost"
                  className="size-11"
                  aria-label={t('composerMobile.hideKeyboard')}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() =>
                    core.mobileComposer?.expandedTextareaRef.current?.blur()
                  }
                >
                  <KeyboardIcon />
                </Button>
                <Button
                  variant="ghost"
                  className="min-h-11"
                  onClick={() => setExpandedEditor(false)}
                >
                  {t('composerMobile.done')}
                </Button>
              </div>
              <textarea
                ref={core.mobileComposer.expandedTextareaRef}
                value={core.mobileComposer.value}
                onChange={core.mobileComposer.onChange}
                onPasteCapture={core.imageTransferHandlers.onPasteCapture}
                onBlur={(event) => {
                  expandedSelectionRef.current = [
                    event.currentTarget.selectionStart,
                    event.currentTarget.selectionEnd,
                  ];
                  core.mobileComposer?.onBlur();
                }}
                disabled={core.disabled}
                onSelect={(event) => {
                  expandedSelectionRef.current = [
                    event.currentTarget.selectionStart,
                    event.currentTarget.selectionEnd,
                  ];
                  core.resetVerticalColumn();
                }}
                className={styles.mobileExpandedTextarea}
                aria-label={
                  mobileFollowupSuggestion ?? core.mobileComposer.placeholder
                }
                placeholder={
                  mobileFollowupSuggestion ?? core.mobileComposer.placeholder
                }
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
                enterKeyHint="enter"
              />
              {core.pastedImages.length + core.pastedFiles.length > 0 && (
                <div
                  role="status"
                  className="text-sm text-muted-foreground"
                  data-web-shell-expanded-attachments
                >
                  {t('composerMobile.attachments', {
                    count: core.pastedImages.length + core.pastedFiles.length,
                  })}
                </div>
              )}
              {isRunning && (
                <Button
                  variant="outline"
                  className="min-h-11"
                  disabled={cancelPreparing || !onCancel}
                  onClick={onCancel}
                >
                  {t('composerMobile.stop')}
                </Button>
              )}
            </DialogContent>
          </Dialog>
        )}
        <Dialog
          open={pendingDropFiles !== null}
          onOpenChange={(open) => {
            if (!open) setPendingDropFiles(null);
          }}
        >
          <DialogContent
            data-web-shell-drop-choice-dialog
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              core.focus();
            }}
          >
            <DialogHeader>
              <DialogTitle>
                {t('composer.dropChoice.title', {
                  count: pendingDropFiles?.length ?? 0,
                })}
              </DialogTitle>
              <DialogDescription>
                {t('composer.dropChoice.description')}
              </DialogDescription>
            </DialogHeader>
            <div className="max-h-32 overflow-auto rounded-lg border bg-background/70 px-3 py-2 text-xs">
              {pendingDropFiles
                ?.slice(0, MAX_DROP_DIALOG_ROWS)
                .map((file, index) => (
                  <div
                    key={`${file.name}:${file.size}:${index}`}
                    className="flex items-center justify-between gap-3"
                  >
                    <span className="min-w-0 truncate">{file.name}</span>
                    <span className="shrink-0 text-muted-foreground">
                      {formatAttachmentSize(file.size)}
                    </span>
                  </div>
                ))}
              {(pendingDropFiles?.length ?? 0) > MAX_DROP_DIALOG_ROWS && (
                <div className="pt-1 text-muted-foreground">
                  {t('composer.dropChoice.moreFiles', {
                    count:
                      (pendingDropFiles?.length ?? 0) - MAX_DROP_DIALOG_ROWS,
                  })}
                </div>
              )}
            </div>
            <DialogFooter>
              <DialogClose asChild>
                <Button variant="outline" data-drop-action="cancel">
                  {t('composer.dropChoice.cancel')}
                </Button>
              </DialogClose>
              <Button
                variant="outline"
                data-drop-action="upload"
                onClick={uploadDroppedFiles}
              >
                {t('composer.dropChoice.upload')}
              </Button>
              <Button
                data-drop-action="reference"
                onClick={referenceDroppedFiles}
              >
                {t('composer.dropChoice.reference')}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </div>
    );
  }),
);
