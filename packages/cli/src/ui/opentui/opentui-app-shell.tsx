/* eslint-disable react/no-unknown-property */
/** @jsxImportSource @opentui/react */
/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * OpenTUI app shell — the backend composition root (Batch 5).
 *
 * It assembles the four pieces the migration design names for this batch —
 * command bridge (host + dispatcher + gateway), dialog mount, error boundary —
 * and wires the composer to the slash dispatcher. Input submitted through the
 * composer is routed through the gateway: a slash command is dispatched and its
 * {@link OpenTuiDispatchOutcome} applied (a dialog request opens
 * {@link OpenTuiDialogMount}; a quit reaches the entry), while a plain prompt or
 * a `submit_prompt` outcome is handed to the live-turn seam.
 *
 * What it deliberately does NOT do (owned by the renderer-bootstrap batch, and
 * each one is an explicitly-named seam so nothing is silently dropped):
 *  - rendering the live transcript (`renderMain`): the shell holds no streaming
 *    model — folding `livePromptEvents` into visible rows is the view layer's
 *    job, and it needs the real OpenTUI renderer to be verifiable;
 *  - driving a model turn (`onSubmitPrompt`) and the tool-approval UI;
 *  - session-switch transcript replay (`onTranscriptReset`), Vim owner
 *    (`onToggleVim`), and session stats (`getSessionStats`, a provider read).
 *
 * Not the ink `AppContainer`: there is no provider tree to build here — the
 * OpenTUI widgets are prop-driven and read keys through `@opentui/react`.
 *
 * 日本語
 * OpenTUI のアプリシェル。バックエンドの合成ルート（composition root、Batch 5）。
 *
 * 移行設計がこのバッチ向けに挙げている部品（コマンドブリッジ（ホスト + ディスパッチャー +
 * ゲートウェイ）、ダイアログ表示、エラーバウンダリ）を組み立て、入力欄（composer）を
 * スラッシュコマンドのディスパッチャーへ配線する。入力欄から送信された入力はゲートウェイを
 * 経由して振り分けられる。スラッシュコマンドならディスパッチされ、その
 * {@link OpenTuiDispatchOutcome} が適用される（ダイアログ要求なら {@link OpenTuiDialogMount}
 * を開き、終了要求ならエントリーへ届く）。通常のプロンプトや `submit_prompt` の結果は、
 * ライブターン（モデル応答の実行）の接合点へ渡される。
 *
 * 意図的に行わないこと（レンダラー起動バッチが担当し、何も黙って落ちないよう、それぞれ
 * 名前付きの接合点として明示している）:
 *  - ライブトランスクリプトの描画（`renderMain`）: シェルはストリーミングのモデルを持たない。
 *    `livePromptEvents` を表示行へ畳み込むのはビュー層の仕事であり、検証には本物の
 *    OpenTUI レンダラーが必要になる
 *  - モデルのターンの駆動（`onSubmitPrompt`）とツール承認 UI
 *  - セッション切り替え時のトランスクリプト再生（`onTranscriptReset`）、Vim の所有者
 *    （`onToggleVim`）、セッション統計（`getSessionStats`、プロバイダーからの読み出し）
 *
 * ink の `AppContainer` ではない。ここで組み立てるプロバイダーツリーは無く、OpenTUI の
 * ウィジェットは props 駆動で、キー入力は `@opentui/react` 経由で読む。
 *
 * 【補足】このファイルの役割: OpenTUI 版 UI のルートコンポーネント OpenTuiApp を提供する。
 * packages/cli/src/ui/opentui/start-opentui-ui.tsx から `<OpenTuiApp ... />` として描画され、
 * モデル実行（ライブターン）・トランスクリプト・Vim などの実体は、そこから props の
 * コールバック（onSubmitPrompt / onTranscriptEvent / onToggleVim 等）として注入される。
 * 主な責務:
 *   1. OpenTuiAppHost（opentui-host.ts）とスラッシュコマンドのディスパッチャー/ゲートウェイの構築
 *   2. 入力の振り分け（スラッシュコマンド / `!` シェルモード / 通常プロンプト / キュー投入）
 *   3. モーダル確認（シェルコマンド確認・汎用 Yes/No・ツール実行承認・MCP/フック承認）の管理
 *   4. 承認モードの切り替えと、AUTO 系モードへの移行時の保留中ツール呼び出しの自動承認
 *   5. 画面レイアウト（バナー / トランスクリプト / ダイアログ / 入力欄 / フッター）の組み立て
 * Java でいえば、DI コンテナで部品を束ねるアプリケーションのエントリー Controller に近い。
 */

import type { RestoreToolResponseBinding } from '../utils/restore-tool-response.js';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type RefObject,
} from 'react';
import {
  ApprovalMode,
  ToolConfirmationOutcome,
  runOutsideAgentContext,
  type Config,
  type Logger,
} from '@qwen-code/qwen-code-core';
import { AuthType } from '@qwen-code/qwen-code-core/utils/auth-type.js';
import type { PartListUnion } from '@google/genai';
import { MessageSenderType } from '@qwen-code/qwen-code-core/core/logger.js';
import type { LoadedSettings } from '../../config/settings.js';
import type { MicrophonePermission } from '../hooks/use-voice-input.js';
import type { VimMode } from '../contexts/VimModeContext.js';
import type { ExtensionRefreshState } from '../../config/extension-refresh-state.js';
import type { SlashCommand } from '../commands/types.js';
import type { SessionStatsState } from '../contexts/SessionContext.js';
import { useWorktreeSession } from '../hooks/useWorktreeSession.js';
import { useGitBranchName } from '../hooks/useGitBranchName.js';
import { useStatusLineState } from '../hooks/useStatusLine.js';
import { useSubscriptionCommandVisibility } from '../hooks/use-subscription-command-visibility.js';
import { isNarrowWidth } from '../utils/isNarrowWidth.js';
import {
  MessageType,
  StreamingState,
  type HistoryItem,
  type ConfirmationRequest,
  type HistoryItemWithoutId,
} from '../types.js';
import {
  CONTEXT_FILES_ANNOUNCEMENT_PREFIX,
  consumesContextAnnouncementLatch,
  isContextFilesAnnouncement,
} from '../utils/commandUtils.js';
import type { OpenTuiRuntime } from './opentui-runtime.js';
import type { OpenTuiDialogRequest } from './commands-registry.js';
import type { OpenTuiStreamEvent } from './event-adapter.js';
import type { ShellConfirmationResolution } from './commands-context.js';
import {
  nextApprovalMode,
  selectAutoApprovals,
  type WaitingCallInfo,
} from './live-session.js';
import {
  goalOwnsSessionTurns,
  type ForegroundShellOwner,
  type OpenTuiLiveTurn,
  type OpenTuiSubmitOptions,
} from './live-turn.js';
import {
  restoreInputSubmissions,
  returnToComposer,
  type OpenTuiInputSubmission,
  type OpenTuiCancelSettled,
  type OpenTuiComposerSlot,
} from './input-submission.js';
import { rewindSession } from '../utils/session-rewind.js';
import { isRewindableUserTurn } from '../utils/historyMapping.js';
import { expandCollapsedHistory } from '../utils/resumeHistoryUtils.js';
import { projectItemToStreamEvent } from './item-projection.js';
import {
  rewindBoundaryHistory,
  type LiveHistoryItem,
} from './live-session-model.js';
import type { RestoreOption } from './session-rewind.js';
import { realUserPromptTexts } from '../utils/historyUtils.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import { t } from '../../i18n/index.js';
import { requestConsentOrFail } from '../../commands/extensions/consent.js';
import { emitAutoModeEntryNotices } from '../hooks/useAutoAcceptIndicator.js';
import { OpenTuiAppHost } from './opentui-host.js';
import { executeUserShell } from './shell-mode.js';
import { STATUS_INDICATOR_WIDTH } from './messages.js';
import { useKeyboard, useTerminalDimensions } from '@opentui/react';
import type {
  KeyEvent,
  BoxRenderable,
  ScrollBoxRenderable,
} from '@opentui/core';
import { Command, matchesCommand, toOriginalKey } from './key-map.js';
import { keyToAnsi } from '../hooks/keyToAnsi.js';
import {
  normalizeQuitSubmission,
  OpenTuiSlashGateway,
} from './slash-gateway.js';
import {
  OpenTuiSlashDispatcher,
  type OpenTuiDispatchOutcome,
} from './commands-dispatch.js';
import { isExitInProgress } from './exit-lifecycle.js';
import { getInteractiveModSession } from '../../services/interactive-mod-session.js';
import { injectCapturedInput } from './early-input.js';
import { OpenTuiErrorBoundary } from './opentui-error-boundary.js';
import { OpenTuiDialogMount } from './opentui-dialog-mount.js';
import { OpenTuiInputPrompt, type InputPromptProps } from './input-prompt.js';
import { OpenTuiBanner } from './opentui-header.js';
import { OpenTuiFooter, OpenTuiLoadingIndicator } from './opentui-footer.js';
import { OpenTuiQueuedMessageDisplay } from './queued-message.js';
import { OpenTuiModBand } from './mod-band.js';
import { useModBand } from '../hooks/use-mod-band.js';
import { modBandMaxRows } from '../utils/mod-band-tree.js';
import {
  OpenTuiActionConfirmation,
  OpenTuiMcpApprovalDialog,
  OpenTuiProjectHooksApprovalDialog,
  OpenTuiShellConfirmation,
  OpenTuiToolConfirmation,
} from './dialogs-confirm.js';
import { useMcpApproval } from '../hooks/useMcpApproval.js';
import { useProjectHooksApproval } from '../hooks/use-project-hooks-approval.js';
import { dialogAreaWidth } from './dialogs-shared.js';
import { sanitizeTerminalText } from '../utils/textUtils.js';
import { C } from './theme.js';
import {
  ExtensionSettingInput,
  ExtensionPluginChoice,
} from './ExtensionAcquisition.js';
import {
  getDialogMaxHeight,
  STATIC_EXTRA_HEIGHT,
} from '../utils/layoutUtils.js';

const debugLogger = createDebugLogger('OPEN_TUI_APP');

export interface OpenTuiAppProps {
  screenReader?: boolean;
  config: Config;
  settings: LoadedSettings;
  logger: Logger | null;
  startupHistory?: HistoryItem[];
  /** Preloaded slash registry; when omitted the shell loads it on mount. （事前に読み込んだスラッシュコマンド一覧。省略時はシェルがマウント時に読み込む） */
  commands?: readonly SlashCommand[];
  /** Shared with the entry's keyboard exit guard. （エントリー側のキーボード終了ガードと共有する） */
  slashGateway?: OpenTuiSlashGateway;
  /** Owned by a Batch-6 stats provider; commands read it through the host. （Batch 6 の統計プロバイダーが所有する。コマンドはホスト経由で読む） */
  getSessionStats: () => SessionStatsState;
  /** Reactive provider snapshot; the getter remains for imperative commands. （再描画に反応するプロバイダーのスナップショット。命令的に読むコマンド向けに上の getter も残している） */
  sessionStats?: SessionStatsState;
  /** Runtime sidecar, created by the entry and passed straight through. （実行時サイドカー。エントリーが生成し、そのまま受け渡される） */
  runtime?: OpenTuiRuntime;
  extensionRefreshState?: ExtensionRefreshState;
  /**
   * Dialog auto-opened at boot (U-6). Ink auto-opens the auth dialog from the
   * unauthenticated initial state (useAuth) and the one-shot startup
   * authError (useInitializationAuthError); here the entry computes that once
   * and every later setDialog stays slash-dispatch owned.
   *
   * 日本語
   * 起動時に自動で開くダイアログ（U-6）。Ink は未認証の初期状態（useAuth）や起動時 1 回だけの
   * authError（useInitializationAuthError）から認証ダイアログを自動で開く。ここではエントリーが
   * それを 1 回だけ計算し、以降の setDialog はすべてスラッシュコマンドのディスパッチが担う。
   */
  initialDialog?: OpenTuiDialogRequest | null;

  // --- seams owned by the renderer / entry layer ---------------------------
  // --- レンダラー / エントリー層が所有する接合点 ---
  /** Renders the transcript + status line (needs the real OpenTUI renderer). （トランスクリプトとステータス行を描画する。本物の OpenTUI レンダラーが必要） */
  renderMain?: (shell?: {
    owner: ForegroundShellOwner | null;
    focused: boolean;
  }) => ReactNode;
  /** Current live prompts; the shell combines persisted input history. （現在のライブなプロンプト一覧。シェルが永続化済みの入力履歴と結合する） */
  userMessages?: readonly string[];
  historyItems?: readonly LiveHistoryItem[];
  isCurrentHistory?: (snapshot: readonly LiveHistoryItem[]) => boolean;
  onRewindTranscript?: (
    userId: string,
  ) => readonly LiveHistoryItem[] | undefined;
  /**
   * Runs a model turn for a plain prompt or a `submit_prompt` outcome. A
   * composer prompt passes its pasted image paths as a second, structured
   * argument: turning them into image parts (ink: attachments) belongs to the
   * entry layer, so the shell must not flatten them into the prompt text. A
   * `submit_prompt` outcome's per-turn options travel in the third argument.
   *
   * 日本語
   * 通常のプロンプト、または `submit_prompt` の結果に対してモデルのターンを実行する。
   * 入力欄からのプロンプトは、貼り付けられた画像のパスを構造化された第 2 引数として渡す。
   * それを画像パート（ink でいう添付）に変換するのはエントリー層の役目なので、シェルは
   * それをプロンプト本文に平坦化してはならない。`submit_prompt` の結果が持つターンごとの
   * オプションは第 3 引数で渡る。
   * 【補足】戻り値 boolean はターンを開始できたかどうか。PartListUnion は @google/genai の
   * 型で、文字列またはテキスト/画像などのパート配列を表す。
   */
  onSubmitPrompt?: (
    content: PartListUnion,
    imagePaths?: readonly string[],
    options?: OpenTuiSubmitOptions,
  ) => boolean;
  onScheduleTool?: (
    name: string,
    args: Record<string, unknown>,
    restoreResponseBinding?: RestoreToolResponseBinding,
  ) => boolean;
  /**
   * Runs the next prompt a Mod submitted with `$.prompt.submit` as a turn of
   * its own; false when none could start.
   *
   * 日本語
   * Mod が `$.prompt.submit` で送信した次のプロンプトを、独立したターンとして実行する。
   * 1 つも開始できなかった場合は false を返す。
   */
  onRunModPrompt?: () => boolean;
  onRetryPrompt?: () => void;
  onInputProcessed?: () => void;
  /** Reaches the entry after `/quit`; receives the closing history rows. （`/quit` の後にエントリーへ届く。終了時に表示する履歴行を受け取る） */
  onQuit?: (
    messages: readonly HistoryItem[],
    invocationItemId?: number,
  ) => void;
  /** Replays a transcript batch (session switch / resume). （トランスクリプトの一括イベントを再生する。セッション切り替え / 再開用） */
  onTranscriptReset?: (events: OpenTuiStreamEvent[]) => void;
  /**
   * Folds one projected host-history event into the live transcript
   * (U-28 project-on-write); wired to the live turn's `applyEvent`.
   *
   * 日本語
   * ホスト履歴から投影したイベント 1 件をライブトランスクリプトへ畳み込む（U-28: 書き込み時に
   * 投影する方式）。ライブターンの `applyEvent` に配線される。
   */
  onTranscriptEvent?: (
    event: OpenTuiStreamEvent,
  ) => readonly LiveHistoryItem[] | void;
  /**
   * Re-keys UI-side session state (chat id + stats) after core rotates the
   * session. `/resume` and `/branch` treat this call as their commit point, so
   * the shell reports a notice when no owner is wired rather than leaving the
   * new transcript keyed to the old session.
   *
   * 日本語
   * コアがセッションを切り替えた後、UI 側のセッション状態（チャット ID + 統計）のキーを
   * 付け替える。`/resume` と `/branch` はこの呼び出しをコミット点として扱うので、所有者が
   * 配線されていない場合、シェルは新しいトランスクリプトを古いセッションに紐付けたままに
   * せず、通知を出す。
   */
  onStartNewSession?: (sessionId: string) => void;
  /** Vim-mode toggle owner (VimModeProvider in the entry layer). （Vim モード切り替えの所有者。エントリー層の VimModeProvider） */
  onToggleVim?: () => Promise<boolean>;
  vimMode?: VimMode;
  /**
   * Reserved slot for the update-notification banner (parity gap G-3). Holds
   * the same shape as ink's `updateInfo.message`; the update-check wiring
   * that populates it lands with a later batch, so the layout stays fixed.
   *
   * 日本語
   * 更新通知バナー用に確保した枠（パリティギャップ G-3）。ink の `updateInfo.message` と
   * 同じ形を持つ。これを埋める更新チェックの配線は後のバッチで入るため、レイアウトは
   * 固定のままにしている。
   */
  updateNotice?: string | null;
  /**
   * Armed two-press quit warning from the entry layer's exit guard. ink paints
   * it in the footer's own hint slot, so it travels there rather than into the
   * transcript region.
   *
   * 日本語
   * エントリー層の終了ガードからの、2 回押し終了の警告（1 回目が押された状態）。ink はこれを
   * フッター自身のヒント欄に描くので、トランスクリプト領域ではなくそちらへ渡す。
   */
  exitHint?: string | null;

  // --- Batch 6: live-turn + confirmation wiring ---------------------------
  // --- Batch 6: ライブターン + 確認ダイアログの配線 ---
  /** A live model turn is in flight (composer Esc interrupts, footer spins). （モデルのライブターンが実行中。入力欄の Esc で中断でき、フッターのスピナーが回る） */
  streaming?: boolean;
  /** Live output-character count behind the indicator's token estimate. （インジケーターの推定トークン数の元になる、出力文字数のライブ値） */
  streamingCharsRef?: RefObject<number>;
  /** False while waiting on the API (↑), true once content arrives (↓). （API の応答待ち中は false（↑）、内容が届き始めたら true（↓）） */
  isReceivingContent?: boolean;
  /** Aborts the in-flight turn (Esc while streaming). （実行中のターンを中断する。ストリーミング中の Esc） */
  onInterrupt?: (onSettled?: OpenTuiCancelSettled) => void;
  approvalMode?: ApprovalMode;
  /** Mid-turn queued prompts (queue rows + badge + Esc pop-back). （ターン途中でキューに積まれたプロンプト。キュー行 + バッジ表示 + Esc での取り戻し） */
  messageQueue?: readonly string[];
  onPopQueue?: () => OpenTuiInputSubmission | null;
  /**
   * Scheduler calls parked in `awaiting_approval`. The shell renders the
   * first one as a modal dialog; settlement flows through the call's own
   * `onConfirm` and is reported back via {@link onToolCallSettled}.
   *
   * 日本語
   * `awaiting_approval`（承認待ち）で止まっているスケジューラーのツール呼び出し。シェルは
   * 先頭の 1 件をモーダルダイアログとして描画する。決着は呼び出し自身の `onConfirm` を通じて行われ、
   * {@link onToolCallSettled} で報告される。
   */
  waitingToolCalls?: readonly WaitingCallInfo[];
  foregroundShellControl?: Pick<
    OpenTuiLiveTurn,
    | 'foregroundShell'
    | 'promoteShellToBackground'
    | 'writeShellInput'
    | 'resizeShell'
    | 'scrollShell'
  >;
  /** Drops a waiting call after its dialog settled. （ダイアログが決着した後、その承認待ち呼び出しを一覧から外す） */
  onToolCallSettled?: (callId: string) => void;
  /** U-10 parity: the entry logs/echoes render crashes (error boundary). （U-10 パリティ: 描画時のクラッシュをエントリーが記録/再出力する（エラーバウンダリ経由）） */
  onRenderError?: (error: Error) => void;
  vim?: InputPromptProps['vim'];
  /** Entry-owned composer buffer handle (early-input injection). （エントリーが所有する入力欄バッファのハンドル。起動直後の先行入力の注入に使う） */
  composerHandle?: OpenTuiComposerSlot;
  /** U-7: finished follow-up suggestion, shown as the ghost placeholder. （U-7: 生成済みのフォローアップ提案。薄い文字のプレースホルダーとして表示する） */
  promptSuggestion?: string | null;
  /** U-7: clears the published suggestion (accept/typing/submit). （U-7: 公開済みの提案を消す。採用 / 入力開始 / 送信時） */
  onPromptSuggestionDismiss?: () => void;
  /** U-7/R2-2: aborts the suggestion without clearing it (typing path). （U-7/R2-2: 提案の生成を中断するが、消去はしない。入力中の経路） */
  onPromptSuggestionAbort?: () => void;
}

// 【補足】以下は画面に積まれるモーダル確認の種類。ConfirmationModal はユニオン型で、
// kind フィールド（'shell' / 'action' / 'setting'（拡張機能の設定入力）/ 'choice'
// （プラグイン選択））で判別する。
//   - ShellModal: シェルコマンド実行の確認（resolve に結果を渡して Promise を決着させる）
//   - ActionModal: 汎用の Yes/No 確認
//   - SettingModal / ChoiceModal: ExtensionAcquisition.tsx のコンポーネントの props 型から
//     `Parameters<typeof F>[0]['permission']` で取り出した型（関数の第 1 引数の型を流用）
// id はモーダルごとの連番で、どの要求への応答かを識別する。
interface ShellModal {
  kind: 'shell';
  id: number;
  commands: readonly string[];
  resolve: (resolution: ShellConfirmationResolution) => void;
}

interface ActionModal {
  kind: 'action';
  id: number;
  prompt: ReactNode;
  allowHistoryScroll?: boolean;
  resolve: (confirmed: boolean) => void;
}

type SettingModal = Parameters<typeof ExtensionSettingInput>[0]['permission'];
type ChoiceModal = Parameters<typeof ExtensionPluginChoice>[0]['permission'];
type ConfirmationModal = ShellModal | ActionModal | SettingModal | ChoiceModal;

// 【補足】OpenTuiApp 本体。数百行にわたる関数コンポーネントで、前半はフックによる状態・
// コールバックの定義、後半は JSX でのレイアウト構築になっている。主な状態:
//   - dialog: 開いているスラッシュコマンド由来のダイアログ（null なら無し）
//   - modals: 積まれているモーダル確認（先頭が表示される）
//   - shellModeActive: `!` シェルモードの ON/OFF
//   - currentApprovalMode: 表示用にローカル保持する承認モード
export function OpenTuiApp(props: OpenTuiAppProps) {
  const {
    config,
    settings,
    logger,
    commands,
    slashGateway,
    getSessionStats,
    extensionRefreshState,
    renderMain,
    onSubmitPrompt,
    onRunModPrompt,
    onQuit,
    onTranscriptReset,
    onTranscriptEvent,
    onInputProcessed,
    onRewindTranscript,
    isCurrentHistory,
    onScheduleTool,
    onStartNewSession,
    onToggleVim,
    updateNotice,
    exitHint,
    streaming,
    streamingCharsRef,
    isReceivingContent,
    onInterrupt,
    approvalMode,
    messageQueue,
    onPopQueue,
    waitingToolCalls,
    onToolCallSettled,
    onRenderError,
    promptSuggestion,
    onPromptSuggestionDismiss,
    onPromptSuggestionAbort,
  } = props;

  const [dialog, setDialog] = useState<OpenTuiDialogRequest | null>(
    props.initialDialog ?? null,
  );
  const [noticeText, setNoticeText] = useState<string | null>(null);
  const [commandList, setCommandList] = useState<readonly SlashCommand[]>(
    commands ?? [],
  );
  const presentedCommands = useSubscriptionCommandVisibility(
    commandList,
    config,
  );

  const notify = useCallback((text: string) => setNoticeText(text), []);

  // U-33: `!` shell mode (ink shellModeActive parity). The state lives here
  // with the submit routing; the composer only renders the chrome and the
  // toggle. Every running command's controller is kept so quit (and unmount)
  // can kill all of them — a single slot would orphan an older command.
  // U-33: `!` シェルモード（ink の shellModeActive と同等）。状態は送信の振り分けと一緒に
  // ここに置き、入力欄は見た目と切り替え操作だけを描画する。実行中の各コマンドの
  // AbortController をすべて保持しておき、終了時（およびアンマウント時）に全部を停止できる
  // ようにする。1 つ分の枠しかないと、古いコマンドが置き去り（孤児プロセス）になってしまう。
  const [shellModeActive, setShellModeActive] = useState(false);
  const shellControllersRef = useRef<Set<AbortController>>(new Set());
  const { width: terminalWidth, height: terminalHeight } =
    useTerminalDimensions();
  const modBand = useModBand(config);
  // ink renders every dialog inside a region of exactly this height, clipped,
  // with the composer swapped out (`DefaultAppLayout`'s dialog wrapper) — in
  // ink's default state: its show-more-lines key lifts `constrainHeight`, which
  // drops both the height and the clip, while this port keeps the region fixed
  // in every state (recorded as a divergence in the parity design doc). The
  // clip reaches content that shrinks with the region; a child that holds its
  // own size paints past the bottom edge instead of being cut. A
  // content-height region bottom-anchors the popup instead: the transcript
  // keeps the free rows above it, so the box sits lower than ink's and a
  // dialog ink stretches to fill the viewport stays short.
  // ink はすべてのダイアログを、ちょうどこの高さの領域内に切り詰めて描画し、その間は入力欄を
  // 外す（`DefaultAppLayout` のダイアログ用ラッパー）。これは ink の既定状態での話で、ink の
  // 「さらに行を表示」キーは `constrainHeight` を解除して高さ制限と切り詰めの両方を外すが、
  // この移植版はどの状態でも領域を固定している（パリティ設計文書に差異として記録済み）。
  // 切り詰めが効くのは領域に合わせて縮む内容であり、自分の大きさを保つ子要素は切られずに
  // 下端を越えて描画される。内容の高さに合わせた領域にすると、ポップアップは代わりに下端に
  // 寄せられる。トランスクリプトがその上の空き行を保持するので、ボックスは ink より下に位置し、
  // ink ならビューポートいっぱいに伸ばすダイアログも短いままになる。
  const dialogRegionHeight = getDialogMaxHeight(
    terminalHeight,
    STATIC_EXTRA_HEIGHT,
  );
  const toggleShellMode = useCallback(
    () => setShellModeActive((active) => !active),
    [],
  );
  // ink's Composer hides the footer while the completion list is open; the
  // list lives inside the composer, so its visibility is lifted here.
  // ink の Composer は補完候補リストが開いている間フッターを隠す。リストは入力欄の内部にある
  // ので、その表示状態をここ（親）へ引き上げている（React の「状態のリフトアップ」）。
  const [showSuggestions, setShowSuggestions] = useState(false);
  const subscriptionActive =
    config.getAuthType() === AuthType.QWEN_SUBSCRIPTION;
  const onSuggestionsVisibilityChange = useCallback(
    (visible: boolean) => setShowSuggestions(visible),
    [],
  );
  // ink's useAutoAcceptIndicator holds the mode locally so a cycle repaints at
  // once — the `approvalMode` prop is only re-read when the entry re-renders —
  // and keeps re-syncing from it so a change made elsewhere (`/plan`, the
  // approval-mode dialog) still lands. Both routes funnel through
  // adoptApprovalMode so entering AUTO explains itself either way.
  // ink の useAutoAcceptIndicator はモードをローカルに保持して、切り替えをすぐに再描画する
  // （`approvalMode` prop はエントリーが再描画されたときにしか読み直されないため）。同時に
  // その prop から再同期し続けるので、別の場所（`/plan` や承認モードダイアログ）での変更も
  // 反映される。どちらの経路も adoptApprovalMode を通るので、AUTO に入ったときはどちらでも
  // その旨の説明が表示される。
  const [currentApprovalMode, setCurrentApprovalMode] = useState(approvalMode);
  useEffect(() => {
    setCurrentApprovalMode(approvalMode);
  }, [approvalMode]);
  // emitAutoModeEntryNotices only ever adds INFO rows.
  // emitAutoModeEntryNotices が追加するのは INFO 行だけである。
  const addInfoItem = useCallback(
    (item: HistoryItemWithoutId) => {
      if (item.type === MessageType.INFO) {
        onTranscriptEvent?.({ type: 'info', text: item.text });
      }
    },
    [onTranscriptEvent],
  );
  const adoptApprovalMode = useCallback(
    (next: ApprovalMode) => {
      setCurrentApprovalMode(next);
      // Both of ink's routes guard the notices on "was not already AUTO". A
      // rotation can never re-enter AUTO, but the dialog can — it opens with
      // the current mode already selected, so Enter re-picks it and would
      // reprint the stripped-rules notice, the one part of the entry notices
      // that is not idempotent.
      // ink のどちらの経路も、通知を「元々 AUTO ではなかった」場合に限っている。巡回切り替えで
      // AUTO に再突入することはないが、ダイアログではありうる。ダイアログは現在のモードを選択
      // した状態で開くので、Enter で同じモードを選び直すと、ルールを外した旨の通知
      // （AUTO 移行時の通知のうち唯一冪等でない部分）が再表示されてしまう。
      if (
        next === ApprovalMode.AUTO &&
        currentApprovalMode !== ApprovalMode.AUTO
      ) {
        emitAutoModeEntryNotices({ config, settings, addItem: addInfoItem });
      }
      // ink's handleApprovalModeChange pairs the switch with releasing what is
      // already parked: entering an auto-approving mode confirms those calls
      // instead of leaving a dialog up over a mode that would not have asked.
      // ink の handleApprovalModeChange は、モードの切り替えと同時に既に保留中のものを解放する。
      // 自動承認するモードに入ったら、そのモードなら確認を求めなかったはずの呼び出しの上に
      // ダイアログを出したままにせず、それらを承認する。
      // 【補足】selectAutoApprovals（live-session.ts）が新モードで自動承認される呼び出しを選び、
      // それぞれ ProceedOnce（今回のみ許可）で onConfirm する。失敗は .catch で握りつぶす。
      for (const call of selectAutoApprovals(next, waitingToolCalls ?? [])) {
        void call.confirmationDetails
          .onConfirm(ToolConfirmationOutcome.ProceedOnce)
          .catch(() => {});
        onToolCallSettled?.(call.callId);
      }
    },
    [
      config,
      settings,
      addInfoItem,
      currentApprovalMode,
      waitingToolCalls,
      onToolCallSettled,
    ],
  );
  // 【補足】Shift+Tab での承認モード巡回。config.setApprovalMode は条件によって例外を投げる
  // （信頼されていないフォルダーや session-agents のセッションで特権モードへ切り替えようとした
  // 場合など。packages/core/src/config/config.ts 参照）ので、
  // そのメッセージを INFO 行として表示して中断する。
  const cycleApprovalMode = useCallback(() => {
    const next = nextApprovalMode(config.getApprovalMode());
    try {
      config.setApprovalMode(next);
    } catch (e) {
      addInfoItem({ type: MessageType.INFO, text: (e as Error).message });
      return;
    }
    adoptApprovalMode(next);
  }, [config, addInfoItem, adoptApprovalMode]);
  // ink announces AUTO on mount too, so `--approval-mode auto` and
  // `tools.approvalMode: "auto"` do not open a session silently in AUTO. The
  // keypress and dialog routes above never fire for a mode set before start.
  // ink はマウント時にも AUTO を告知するので、`--approval-mode auto` や
  // `tools.approvalMode: "auto"` でセッションが黙って AUTO のまま始まることはない。
  // 上のキー操作とダイアログの経路は、起動前に設定されたモードに対しては発火しない。
  useEffect(() => {
    if (approvalMode === ApprovalMode.AUTO) {
      emitAutoModeEntryNotices({ config, settings, addItem: addInfoItem });
    }
    // Intentionally mount-only, as in ink; later entries go through
    // adoptApprovalMode.
    // ink と同様に意図的にマウント時のみ。以降の AUTO への移行は adoptApprovalMode を通る。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // 【補足】`!` シェルモードで入力されたコマンドを実行する。処理の流れ:
  //   1. AbortController を作って実行中集合に登録（終了時に一括停止できるように）
  //   2. 入力をログへ記録（logger.logMessage）し、その間に中断やセッション切り替えが
  //      起きていれば実行しない
  //   3. executeUserShell（./shell-mode.ts）で実行し、出力イベントを emit でトランスクリプトへ流す
  //   4. 予期しない例外はエラー行として表示し、finally で集合から外して保留キューの処理を再開させる
  // `(async () => { ... })()` は即時実行の非同期関数（IIFE）で、Promise を返す。
  const runShellCommand = useCallback(
    (command: string) => {
      const emit = onTranscriptEvent;
      if (!emit) return;
      const controller = new AbortController();
      shellControllersRef.current.add(controller);
      const sessionId = config.getSessionId();
      onInputProcessed?.();
      return (async () => {
        await logger?.logMessage(MessageSenderType.USER, command);
        if (controller.signal.aborted || sessionId !== config.getSessionId())
          return;
        return executeUserShell(
          config,
          command,
          emit,
          controller.signal,
          // The `!` row renders behind the 2-col input indicator, and the child
          // runs over that inner width (ink parity: it also passes the raw
          // terminal width to its `!` child — no SHELL_WIDTH_FRACTION here,
          // which only reaches the model-driven tool).
          // `!` の行は 2 桁の入力インジケーターの後ろに描画され、子プロセスはその内側の幅で
          // 動く（ink と同等: ink も `!` の子プロセスに端末の生の幅を渡す。SHELL_WIDTH_FRACTION
          // はここでは使わない。それはモデルが駆動するツールにだけ適用される）。
          {
            width: Math.max(terminalWidth - STATUS_INDICATOR_WIDTH, 10),
            height: terminalHeight,
          },
        );
      })()
        .catch((error: unknown) => {
          // executeUserShell reports its own failures; this guards the seam
          // itself so a rejection can neither strand the controller in the
          // gate set nor escape the fire-and-forget call sites (R5-7).
          // executeUserShell は自身の失敗を自分で報告する。ここは接合点そのものを守るためのもので、
          // reject によって AbortController がゲート用の集合に取り残されることも、投げっぱなしの
          // 呼び出し元へ例外が漏れ出すことも防ぐ（R5-7）。
          emit({
            type: 'error',
            text: `An unexpected error occurred: ${
              error instanceof Error ? error.message : String(error)
            }`,
          });
        })
        .finally(() => {
          shellControllersRef.current.delete(controller);
          // The drain also waits for the shell lane, so a command finishing has
          // to re-arm it for anything queued while the command held the gate.
          // 保留キューの排出処理はシェルのレーンの完了も待つので、コマンドが終わったら、
          // そのコマンドがゲートを握っている間にキューへ積まれたもののために排出を再始動させる。
          // 【補足】setDeferredRevision は後方で宣言される state。値を 1 増やすことで
          // 排出処理の useEffect を再実行させる「きっかけ用カウンタ」として使っている。
          setDeferredRevision((revision) => revision + 1);
        });
    },
    [
      config,
      logger,
      onInputProcessed,
      onTranscriptEvent,
      terminalWidth,
      terminalHeight,
    ],
  );

  // A render teardown (error bailout, unmount) must not leave `!` children
  // running with no transcript to report into.
  // 描画の後始末（エラーによる中断やアンマウント）で、報告先のトランスクリプトが無いまま
  // `!` の子プロセスが動き続けることがあってはならない。
  // 【補足】useEffect の第 1 引数が「クリーンアップ関数を返す関数」で、依存配列が空なので
  // アンマウント時に 1 回だけ全コントローラーを abort する。
  useEffect(
    () => () => {
      for (const controller of shellControllersRef.current) {
        controller.abort();
      }
    },
    [],
  );

  // U-9: the shell owns the settings sub-dialog routing (ink DialogManager
  // parity: ui.theme/editor/model rows open their dialogs; anything else
  // closes) and the composer fill the arena picker relies on.
  // U-9: 設定画面のサブダイアログの振り分けはシェルが担う（ink の DialogManager と同等:
  // ui.theme / editor / model の行はそれぞれのダイアログを開き、それ以外は閉じる）。arena の
  // 選択画面が依存する「入力欄への流し込み」もここで提供する。
  const handleSelectSetting = useCallback((name: string) => {
    if (name === 'ui.theme') setDialog({ dialog: 'theme' });
    else if (name === 'general.preferredEditor')
      setDialog({ dialog: 'editor' });
    else if (name === 'fastModel') setDialog({ dialog: 'model', mode: 'fast' });
    else if (name === 'visionModel')
      setDialog({ dialog: 'model', mode: 'vision' });
    else setDialog(null);
  }, []);

  const fillComposer = useCallback(
    (text: string) => {
      // The picker unmounts the prompt before remounting it, so the handle
      // is briefly absent; the injector polls until it reattaches.
      // 選択画面は入力欄をいったんアンマウントしてから再マウントするので、ハンドルが一瞬
      // 存在しない。注入処理は再接続されるまでポーリングで待つ。
      injectCapturedInput(() => props.composerHandle?.current ?? null, text);
    },
    [props.composerHandle],
  );

  // Modal confirmation bridge (Batch 6): presentShell/presentAction enqueue
  // a dialog and hand back the promise that its resolution settles. Both
  // functions stay referentially stable (U-8) — they only touch setState and
  // a sequence ref, never per-render state.
  // モーダル確認のブリッジ（Batch 6）: presentShell / presentAction はダイアログをキューに
  // 積み、その決着で解決される Promise を返す。どちらの関数も参照が安定している（U-8）。
  // 触るのは setState と連番用の ref だけで、描画ごとの state には触れないからである。
  // 【補足】ownedActionModals は、中断シグナルや isCurrent を持つアクション確認の管理用集合。
  // 毎回の描画後に isCurrent() が false になったものを取り消し、アンマウント時には全部破棄する。
  // 「new Promise((resolve) => ...) で resolve をモーダルに保存し、ユーザー操作時に呼ぶ」ことで、
  // 呼び出し側は `await presentShell(...)` のようにダイアログの結果を待てる。
  const [modals, setModals] = useState<readonly ConfirmationModal[]>([]);
  const modalSeq = useRef(0);
  const ownedActionModals = useRef(
    new Set<{
      cancel: () => void;
      dispose: () => void;
      isCurrent?: () => boolean;
    }>(),
  );
  useEffect(() => {
    for (const owned of [...ownedActionModals.current]) {
      if (owned.isCurrent?.() === false) owned.cancel();
    }
  });
  useEffect(
    () => () => {
      for (const owned of [...ownedActionModals.current]) owned.dispose();
    },
    [],
  );
  const confirmations = useMemo(
    () => ({
      presentShell: (commandsToRun: readonly string[]) =>
        new Promise<ShellConfirmationResolution>((resolve) => {
          modalSeq.current += 1;
          setModals((prev) => [
            ...prev,
            {
              kind: 'shell',
              id: modalSeq.current,
              commands: commandsToRun,
              resolve,
            },
          ]);
        }),
      // 【補足】presentChoice / presentSetting / presentAction は共通の型の処理:
      //   1. 既に中断済みなら即 reject（action は false で resolve）
      //   2. finish() は 1 回だけ有効（settled フラグ）。abort リスナーと管理集合から外し、
      //      remove=true ならモーダル一覧からも消して Promise を決着させる
      //   3. AbortSignal の 'abort' イベントで自動的に取り消す（{ once: true } で 1 回限り）
      //   4. dispose（アンマウント時）は setState せずに決着だけさせる（remove=false）
      presentChoice: (
        marketplace: ChoiceModal['marketplace'],
        signal: AbortSignal,
      ) =>
        new Promise<string>((resolve, reject) => {
          if (signal.aborted) {
            reject(new Error(t('Plugin selection cancelled.')));
            return;
          }
          const id = ++modalSeq.current;
          let settled = false;
          const finish = (value: string | null, remove = true) => {
            if (settled) return;
            settled = true;
            signal.removeEventListener('abort', abort);
            ownedActionModals.current.delete(lifetime);
            if (remove) setModals((prev) => prev.filter((m) => m.id !== id));
            if (value !== null && !signal.aborted) resolve(value);
            else reject(new Error(t('Plugin selection cancelled.')));
          };
          const abort = () => finish(null);
          const lifetime = {
            cancel: abort,
            dispose: () => finish(null, false),
          };
          signal.addEventListener('abort', abort, { once: true });
          ownedActionModals.current.add(lifetime);
          setModals((prev) => [
            ...prev,
            {
              kind: 'choice',
              id,
              marketplace,
              resolve: (value) => finish(value),
              cancel: abort,
            },
          ]);
        }),
      presentSetting: (setting: SettingModal['setting'], signal: AbortSignal) =>
        new Promise<string>((resolve, reject) => {
          if (signal.aborted) {
            reject(new Error(t('Setting input cancelled')));
            return;
          }
          const id = ++modalSeq.current;
          let settled = false;
          const finish = (value: string | null, remove = true) => {
            if (settled) return;
            settled = true;
            signal.removeEventListener('abort', abort);
            ownedActionModals.current.delete(lifetime);
            if (remove) setModals((prev) => prev.filter((m) => m.id !== id));
            if (value !== null && !signal.aborted) resolve(value);
            else reject(new Error(t('Setting input cancelled')));
          };
          const abort = () => finish(null);
          const lifetime = {
            cancel: abort,
            dispose: () => finish(null, false),
          };
          signal.addEventListener('abort', abort, { once: true });
          ownedActionModals.current.add(lifetime);
          setModals((prev) => [
            ...prev,
            {
              kind: 'setting',
              id,
              setting,
              resolve: (value) => finish(value),
              cancel: abort,
            },
          ]);
        }),
      presentAction: (
        prompt: ReactNode,
        options?: Pick<
          ConfirmationRequest,
          'signal' | 'isCurrent' | 'allowHistoryScroll'
        >,
      ) =>
        new Promise<boolean>((resolve) => {
          const signal = options?.signal;
          const isCurrent = options?.isCurrent;
          if (signal?.aborted || isCurrent?.() === false) {
            resolve(false);
            return;
          }
          const id = ++modalSeq.current;
          let settled = false;
          const finish = (confirmed: boolean, remove = true) => {
            if (settled) return;
            settled = true;
            signal?.removeEventListener('abort', abort);
            ownedActionModals.current.delete(lifetime);
            if (remove) setModals((prev) => prev.filter((m) => m.id !== id));
            resolve(confirmed && !signal?.aborted && isCurrent?.() !== false);
          };
          const abort = () => finish(false);
          const lifetime = {
            cancel: abort,
            dispose: () => finish(false, false),
            isCurrent,
          };
          if (signal || isCurrent) {
            signal?.addEventListener('abort', abort, { once: true });
            ownedActionModals.current.add(lifetime);
          }
          setModals((prev) => [
            ...prev,
            {
              kind: 'action',
              id,
              prompt,
              allowHistoryScroll: options?.allowHistoryScroll,
              resolve: (confirmed) => finish(confirmed),
            },
          ]);
        }),
    }),
    [],
  );

  // 【補足】拡張機能マネージャー（core 側）に、インストール時の同意確認・設定値入力・
  // プラグイン選択の UI を登録する。core は UI を知らないので、コールバックを注入する形
  // （依存性逆転）。クリーンアップで AbortController を abort し、表示中の確認を取り消す。
  useEffect(() => {
    const manager = config.getExtensionManager();
    const controller = new AbortController();
    manager.setRequestConsent((options) => {
      if (controller.signal.aborted)
        return Promise.reject(
          new Error(t('Extension installation cancelled.')),
        );
      return requestConsentOrFail(
        (description) =>
          confirmations.presentAction(
            <text fg={C.text}>{sanitizeTerminalText(description)}</text>,
            {
              signal: controller.signal,
              isCurrent: () => !controller.signal.aborted,
            },
          ),
        options,
      );
    });
    manager.setRequestSetting((setting) =>
      confirmations.presentSetting(setting, controller.signal),
    );
    manager.setRequestChoicePlugin((marketplace) =>
      confirmations.presentChoice(marketplace, controller.signal),
    );
    return () => controller.abort();
  }, [config, confirmations]);

  // 【補足】キューの先頭のモーダルだけを表示する（FIFO）。
  const activeModal = modals[0] ?? null;
  const closeShellModal = useCallback(
    (modal: ShellModal, resolution: ShellConfirmationResolution) => {
      setModals((prev) => prev.filter((m) => m.id !== modal.id));
      modal.resolve(resolution);
    },
    [],
  );
  const closeActionModal = useCallback(
    (modal: ActionModal, confirmed: boolean) => {
      modal.resolve(confirmed);
    },
    [],
  );

  const activeToolCall = waitingToolCalls?.[0] ?? null;

  // ink drives the gated-server approval queue from a renderer-agnostic hook at
  // app level; without it a `.mcp.json` checked into the project is never
  // offered here and its servers stay silently disconnected.
  // ink は、承認が必要な（ゲートされた）MCP サーバーの承認キューを、アプリレベルでレンダラー
  // 非依存のフックから駆動している。これが無いと、プロジェクトにコミットされた `.mcp.json` が
  // ここで提示されることはなく、そのサーバーは黙って未接続のままになる。
  // 【補足】hooksApproval も同様に、プロジェクト定義のフック（.qwen 配下の設定）の実行承認を扱う。
  const mcpApproval = useMcpApproval(config);
  const hooksApproval = useProjectHooksApproval(config, settings, (notice) =>
    onTranscriptEvent?.(notice),
  );

  // 【補足】フォアグラウンドシェル（モデルが実行中の対話的シェルコマンド）へのキー入力の
  // フォーカス管理。ダイアログ/確認/シェルモードのいずれかが出ている間（shellBlocked）は
  // フォーカスを与えない。shellFocus は callId・pid・turn の 3 つが現在のシェルと一致する
  // 場合だけ有効とみなし、別のシェルに入れ替わったらフォーカスを解除する。
  const shellControl = props.foregroundShellControl;
  const foregroundShell = shellControl?.foregroundShell;
  const [shellFocus, setShellFocus] = useState<ForegroundShellOwner | null>(
    null,
  );
  const shellBlocked = Boolean(
    dialog ||
      activeModal ||
      activeToolCall ||
      mcpApproval.isMcpApprovalDialogOpen ||
      hooksApproval.isProjectHooksApprovalDialogOpen ||
      shellModeActive,
  );
  const shellFocused =
    !shellBlocked &&
    !!foregroundShell &&
    shellFocus?.callId === foregroundShell.callId &&
    shellFocus.pid === foregroundShell.pid &&
    shellFocus.turn === foregroundShell.turn;
  useEffect(() => {
    if (!shellFocused) setShellFocus(null);
  }, [shellFocused]);

  const controlsRef = useRef<BoxRenderable | null>(null);
  const historyScrollRef = useRef<ScrollBoxRenderable | null>(null);
  const [controlsHeight, setControlsHeight] = useState(0);
  // 【補足】シェルの疑似端末（pty）サイズ: 幅は端末幅の 89%、高さは下部の操作領域
  // （controlsHeight）と余白 10 行を除いた分。変化したら core のシェル実行設定と、実行中の
  // シェルの両方へ反映する。
  const shellColumns = Math.max(1, Math.floor(terminalWidth * 0.89));
  const shellRows = Math.max(1, terminalHeight - controlsHeight - 10);
  const resizeShell = shellControl?.resizeShell;
  const hasShellControl = Boolean(shellControl);
  const shellCallId = foregroundShell?.callId;
  const shellPid = foregroundShell?.pid;
  const shellTurn = foregroundShell?.turn;
  useEffect(() => {
    if (!hasShellControl) return;
    config.setShellExecutionConfig({
      ...config.getShellExecutionConfig(),
      terminalWidth: shellColumns,
      terminalHeight: shellRows,
    });
  }, [config, hasShellControl, shellColumns, shellRows]);
  useEffect(() => {
    if (
      shellCallId !== undefined &&
      shellPid !== undefined &&
      shellTurn !== undefined
    )
      resizeShell?.(
        { callId: shellCallId, pid: shellPid, turn: shellTurn },
        shellColumns,
        shellRows,
      );
  }, [shellCallId, shellPid, shellTurn, resizeShell, shellColumns, shellRows]);

  // 【補足】フォアグラウンドシェル向けのキー処理。true を返すとキーを消費済みとする。
  //   - バックグラウンド化コマンド: シェルをバックグラウンドへ回してフォーカス解除
  //   - フォーカス切り替えコマンド: シェル入力へのフォーカスを ON/OFF
  //   - フォーカス中: Ctrl+Shift+↑↓ はスクロール、それ以外は keyToAnsi で ANSI シーケンスに
  //     変換してシェルの標準入力へ書き込む（書き込み失敗時はフォーカス解除）
  // 終了・思考表示切替・Shift+Tab は書き込んだ上で false を返し、アプリ側の処理にも回す。
  const handleShellKey = (key: KeyEvent): boolean => {
    if (key.eventType === 'release' || shellBlocked || !shellControl)
      return false;
    if (
      matchesCommand(Command.PROMOTE_SHELL_TO_BACKGROUND, key) &&
      shellControl.promoteShellToBackground()
    ) {
      setShellFocus(null);
      return true;
    }
    if (
      matchesCommand(Command.TOGGLE_SHELL_INPUT_FOCUS, key) &&
      foregroundShell
    ) {
      setShellFocus(shellFocused ? null : foregroundShell);
      return true;
    }
    if (!shellFocused || !foregroundShell) return false;
    // Ink's global exit/cancel guard runs before terminal input.
    // Ink ではグローバルな終了/キャンセルのガードが端末入力より先に動く。
    if (
      matchesCommand(Command.QUIT, key) ||
      (matchesCommand(Command.EXIT, key) &&
        !props.composerHandle?.current?.getText())
    )
      return false;
    if (key.ctrl && key.shift && (key.name === 'up' || key.name === 'down')) {
      shellControl.scrollShell(foregroundShell, key.name === 'up' ? -1 : 1);
    } else {
      const sequence = keyToAnsi(toOriginalKey(key));
      if (sequence && !shellControl.writeShellInput(foregroundShell, sequence))
        setShellFocus(null);
    }
    return !(
      matchesCommand(Command.EXIT, key) ||
      matchesCommand(Command.TOGGLE_THINKING_EXPANDED, key) ||
      (key.name === 'tab' && key.shift && !key.ctrl)
    );
  };
  const handleShellPaste = (text: string): boolean => {
    if (!shellFocused || !foregroundShell || !shellControl) return false;
    if (!shellControl.writeShellInput(foregroundShell, text))
      setShellFocus(null);
    return true;
  };

  // Shift+Tab lives here, not in the composer: ink mounts useAutoAcceptIndicator
  // at App level (disabled only for the agent-tab view), so it still cycles
  // while a dialog or a confirmation has the composer unmounted. The composer
  // keeps only the Windows bare-Tab fallback — the one route that has to know
  // whether Tab was already spent on a completion.
  // Shift+Tab の処理は入力欄ではなくここに置く。ink は useAutoAcceptIndicator をアプリレベルで
  // マウントしている（エージェントタブ表示のときだけ無効）ので、ダイアログや確認のせいで
  // 入力欄がアンマウントされている間も巡回できる。入力欄に残しているのは Windows 用の
  // Tab のみのフォールバックだけである。これは Tab が既に補完で使われたかを知る必要がある
  // 唯一の経路だからである。
  // 【補足】このグローバルなキーハンドラーは上から順に:
  //   1. スクリーンリーダー時/履歴閲覧可能な確認の表示中: ↑↓/PageUp/PageDown/Home/End で
  //      履歴をスクロール
  //   2. フォアグラウンドシェルにフォーカス中ならシェルへ転送
  //   3. 以降、承認モード巡回（Shift+Tab）などのアプリ全体のショートカット
  // preventDefault / stopPropagation で、消費したキーが入力欄など他のハンドラーへ届かないようにする。
  useKeyboard((key: KeyEvent) => {
    const historyScroll = historyScrollRef.current;
    const reviewingHistory =
      activeModal?.kind === 'action' && activeModal.allowHistoryScroll;
    if (
      (props.screenReader || reviewingHistory) &&
      historyScroll &&
      key.eventType !== 'release' &&
      !shellFocused &&
      !dialog &&
      (!activeModal || reviewingHistory) &&
      !activeToolCall &&
      !mcpApproval.isMcpApprovalDialogOpen &&
      !hooksApproval.isProjectHooksApprovalDialogOpen
    ) {
      let consumed = true;
      if (matchesCommand(Command.SCROLL_UP, key)) historyScroll.scrollBy(-1);
      else if (matchesCommand(Command.SCROLL_DOWN, key))
        historyScroll.scrollBy(1);
      else if (matchesCommand(Command.PAGE_UP, key))
        historyScroll.scrollBy(-Math.max(1, historyScroll.viewport.height));
      else if (matchesCommand(Command.PAGE_DOWN, key))
        historyScroll.scrollBy(Math.max(1, historyScroll.viewport.height));
      else if (matchesCommand(Command.SCROLL_HOME, key))
        historyScroll.scrollTo(0);
      else if (matchesCommand(Command.SCROLL_END, key))
        historyScroll.scrollTo(historyScroll.scrollHeight);
      else consumed = false;
      if (consumed) {
        key.preventDefault();
        key.stopPropagation();
        return;
      }
    }
    if (shellFocused && handleShellKey(key)) {
      key.preventDefault();
      key.stopPropagation();
      return;
    }
    const { name, shift, ctrl } = toOriginalKey(key);
    // 【補足】モデル応答中でも何かのダイアログ表示中でもないときに Esc / Ctrl+C が押されたら、
    // 実行中の `!` シェルコマンドをすべて中断する。
    if (
      key.eventType !== 'release' &&
      !streaming &&
      !dialog &&
      !activeModal &&
      !activeToolCall &&
      !mcpApproval.isMcpApprovalDialogOpen &&
      !hooksApproval.isProjectHooksApprovalDialogOpen &&
      (name === 'escape' || (name === 'c' && ctrl))
    ) {
      for (const controller of shellControllersRef.current) {
        controller.abort();
      }
    }
    if (name !== 'tab' || !shift || ctrl) return;
    key.preventDefault();
    cycleApprovalMode();
  });

  // ink AppContainer's contextFilesAnnouncedRef: the context-file set is
  // announced once per session, on the first submission that reaches a model.
  // ink の AppContainer の contextFilesAnnouncedRef と同じ: コンテキストファイル（QWEN.md 等）の
  // 一覧は、モデルに届く最初の送信時に、セッションごとに 1 回だけ告知する。
  // 【補足】起動時の履歴に既に告知があれば、告知済みとして始める。
  const contextFilesAnnouncedRef = useRef(
    props.startupHistory?.some(isContextFilesAnnouncement) ?? false,
  );

  // 【補足】OpenTuiAppHost に渡す OpenTuiTranscriptController の実装。実体はエントリーから
  // 注入された onTranscriptReset / onTranscriptEvent への橋渡し。リセット時は再生される
  // イベントの中に告知があるかどうかで、告知済みフラグも付け直す。
  const transcript = useMemo(() => {
    const reset = (events: OpenTuiStreamEvent[]) => {
      contextFilesAnnouncedRef.current = events.some(
        isContextFilesAnnouncement,
      );
      onTranscriptReset?.(events);
    };
    return {
      reset,
      // /clear semantics: a fresh transcript — the live turn's reset with an
      // empty batch (it also drops a stray steering queue).
      // /clear の意味論: まっさらなトランスクリプト。空の一括でライブターンをリセットする
      // （取り残されたステアリング用のキューも破棄される）。
      clear: () => reset([]),
      append: (event: OpenTuiStreamEvent) => onTranscriptEvent?.(event),
    };
  }, [onTranscriptReset, onTranscriptEvent]);

  // 【補足】「xxxRef.current = xxx」を描画ごとに行うのは、useMemo / useCallback で一度だけ
  // 作るオブジェクトやコールバックから、常に最新の props を読むための定番パターン
  // （クロージャが古い値を捕まえたままになる「stale closure」問題の回避）。
  const loggerRef = useRef(logger);
  loggerRef.current = logger;
  const historyItemsRef = useRef(props.historyItems);
  historyItemsRef.current = props.historyItems;
  const rewindIdleRef = useRef(!streaming);
  rewindIdleRef.current = !streaming;
  const rewindInjectionRef = useRef<(() => void) | null>(null);
  useEffect(() => () => rewindInjectionRef.current?.(), []);
  const voiceMicWarnedStatusRef = useRef<MicrophonePermission | null>(null);
  // 【補足】コマンド実行の状態を持つ OpenTuiAppHost（opentui-host.ts）を生成する。useMemo で
  // 依存値が変わらない限り同じインスタンスを使い回す。`get logger()` はゲッターなので、
  // ホストは参照のたびに loggerRef 経由で最新の logger を読む。
  const host = useMemo(
    () =>
      new OpenTuiAppHost({
        config,
        settings,
        startupHistory: props.startupHistory,
        get logger() {
          return loggerRef.current;
        },
        transcript,
        confirmations,
        onChange: () => {},
        toggleVimEnabled: () => onToggleVim?.() ?? Promise.resolve(false),
        reloadCommands: () => reloadRef.current?.() ?? undefined,
        startNewSession: (sessionId: string) => {
          if (onStartNewSession) onStartNewSession(sessionId);
          else notify('Session state was not re-keyed for the new session.');
        },
        getSessionStats,
      }),
    [
      config,
      settings,
      props.startupHistory,
      transcript,
      confirmations,
      onStartNewSession,
      notify,
      onToggleVim,
      getSessionStats,
    ],
  );

  // Re-render whenever the host's command state changes.
  // ホストのコマンド状態が変わるたびに再描画する。
  // 【補足】useSyncExternalStore(subscribe, getSnapshot) は React 外のストアを購読するフック。
  // getSnapshot の値（host.getVersion()）が変わると再描画される。戻り値は使っていない。
  useSyncExternalStore(
    useCallback((cb) => host.subscribe(cb), [host]),
    useCallback(() => host.getVersion(), [host]),
  );

  // 【補足】/rewind（会話の巻き戻し）の実行。指定したユーザー発言の時点まで会話（と、
  // option によってはファイル変更）を戻す。処理の流れ:
  //   1. 前提確認: 対象が履歴にあり、アイドル状態で、スナップショットが最新であること
  //   2. rewindSession（../utils/session-rewind.ts）に、切り詰め時のコールバックを渡して実行。
  //      コールバック内でライブトランスクリプトを巻き戻し（onRewindTranscript）、ホスト側の
  //      履歴も対応する位置で切り詰め、巻き戻したプロンプト本文（draft）を受け取る
  //   3. 途中でセッションや履歴が変わっていない（current()）なら「巻き戻しました」の案内と
  //      結果メッセージを表示し、draft を入力欄へ戻して編集できるようにする
  //   4. 失敗時はエラー行を出し、最後に rewind ダイアログを閉じる
  // `isCurrentHistory!` の `!` は「undefined ではない」とする非 null アサーション。
  const rewind = useCallback(
    async (userId: string, option: RestoreOption) => {
      const snapshot = historyItemsRef.current;
      const index = snapshot?.findIndex((item) => item.id === userId) ?? -1;
      if (
        !snapshot ||
        index < 0 ||
        !rewindIdleRef.current ||
        !onRewindTranscript ||
        !onTranscriptEvent ||
        !isCurrentHistory?.(snapshot)
      )
        return;
      const sessionId = config.getSessionId();
      const request = dialogRef.current;
      let committedHost: readonly HistoryItem[] | undefined;
      let committedItems: readonly LiveHistoryItem[] | undefined;
      let rewoundDraft: string | undefined;
      const boundary = rewindBoundaryHistory(snapshot);
      const target = boundary.find((item) => item.id === index);
      if (!target) return;
      const current = () =>
        config.getSessionId() === sessionId &&
        isCurrentHistory!(committedItems ?? snapshot) &&
        (!committedHost || host.getHistory() === committedHost);
      try {
        const outcome = await rewindSession(
          config,
          boundary,
          target,
          option,
          (_truncated, draft) => {
            committedItems = onRewindTranscript!(userId);
            contextFilesAnnouncedRef.current =
              committedItems?.some(
                (item) =>
                  item.kind === 'info' &&
                  isContextFilesAnnouncement({ type: 'info', text: item.text }),
              ) ?? false;
            const hostHistory = host.getHistory();
            const firstRemovedHost = hostHistory.findIndex((item) =>
              snapshot.slice(index).some((live) => live.historyId === item.id),
            );
            const retainedHost = expandCollapsedHistory(
              hostHistory.slice(
                0,
                firstRemovedHost < 0 ? hostHistory.length : firstRemovedHost,
              ),
            );
            host.loadHistory(retainedHost);
            committedHost = retainedHost;
            rewoundDraft = draft;
            return (
              snapshot.filter(
                (item) => item.display?.kind !== 'collapse-summary',
              ).length - (committedItems?.length ?? 0)
            );
          },
          current,
        );
        if (!outcome.stale && current()) {
          if (committedItems)
            committedItems =
              onTranscriptEvent({
                type: 'info',
                text: t(
                  'Conversation rewound. Edit your prompt and press Enter to continue.',
                ),
              }) ?? committedItems;
          for (const message of outcome.messages) {
            const event = projectItemToStreamEvent(message, {});
            if (event) {
              const next = onTranscriptEvent(event);
              if (committedItems && next) committedItems = next;
            }
          }
          if (rewoundDraft !== undefined && current()) {
            rewindInjectionRef.current?.();
            rewindInjectionRef.current = injectCapturedInput(() => {
              const handle = props.composerHandle?.current;
              if (!handle) return null;
              return {
                setText: (text: string) => {
                  if (!current() || handle.getText()) return;
                  handle.invalidateImportedInput?.();
                  handle.setText(text);
                },
              };
            }, rewoundDraft);
          }
        }
      } catch (error) {
        if (current())
          host.addItem(
            {
              type: 'error',
              text: t('Rewind failed: {{error}}', {
                error: error instanceof Error ? error.message : String(error),
              }),
            },
            Date.now(),
          );
      } finally {
        setDialog((active) => (active === request ? null : active));
      }
    },
    [
      config,
      host,
      onRewindTranscript,
      isCurrentHistory,
      props.composerHandle,
      onTranscriptEvent,
    ],
  );

  // 【補足】ここからフッターのステータス行用の状態を集める（git worktree、ブランチ名、
  // 現在のモデル、ストリーミング状態）。useStatusLineState（../hooks/useStatusLine.ts）は
  // ink 版と共有のフックで、ユーザー定義のステータスラインコマンドの実行結果も含めて返す。
  const worktree = useWorktreeSession(config);
  const activeWorktree = worktree
    ? {
        slug: worktree.slug,
        path: worktree.worktreePath,
        branch: worktree.worktreeBranch,
        originalCwd: worktree.originalCwd,
        originalBranch: worktree.originalBranch,
        originalHeadCommit: worktree.originalHeadCommit,
      }
    : null;
  const branchName = useGitBranchName(config.getTargetDir());
  const [currentModel, setCurrentModel] = useState(() => config.getModel());
  useEffect(() => config.onModelChange(setCurrentModel), [config]);
  const statusLineState = {
    sessionStats: props.sessionStats ?? getSessionStats(),
    currentModel,
    branchName,
    activeWorktree,
    streamingState: props.waitingToolCalls?.length
      ? StreamingState.WaitingForConfirmation
      : streaming
        ? StreamingState.Responding
        : StreamingState.Idle,
  };
  const statusLine = useStatusLineState(
    {
      settings,
      config,
      state: statusLineState,
      terminalWidth,
      vimMode: props.vimMode,
    },
    isNarrowWidth(terminalWidth),
  );

  // Mirror the live-turn state onto the host so command gating (isIdle)
  // reflects an in-flight model turn, not just dispatcher processing.
  // ライブターンの状態をホストへ写し、コマンドの実行可否判定（isIdle）が、ディスパッチャーの
  // 処理中だけでなく実行中のモデルターンも反映するようにする。
  useEffect(() => {
    host.setStreaming(!!streaming);
  }, [host, streaming]);

  useEffect(() => {
    config.setWorkflowKeywordTriggerEnabled?.(
      settings.merged.ui?.disableWorkflowKeywordTrigger !== true,
    );
  }, [config, settings.merged.ui?.disableWorkflowKeywordTrigger]);

  // 【補足】スラッシュコマンドのゲートウェイ（slash-gateway.ts）。ディスパッチャーの初期化
  // （コマンド一覧の読み込み）が終わるまで入力を待たせる入口。エントリーから渡されれば共有する。
  const gateway = useMemo(
    () => slashGateway ?? new OpenTuiSlashGateway(),
    [slashGateway],
  );
  const reloadRef = useRef<(() => void | Promise<void>) | null>(null);
  // Slash and shell submissions held back while a model turn streams (ink's
  // message queue; a queued shell entry carries its routing so the drain
  // cannot be fooled by a mid-turn toggle).
  // モデルのターンがストリーミング中の間、保留しておくスラッシュコマンドとシェル入力
  // （ink のメッセージキュー相当。キューに入ったシェル入力は自分の振り分け先を保持するので、
  // ターン途中でシェルモードが切り替えられても排出処理が誤らない）。
  // 【補足】各要素: text=入力本文、shell=シェルコマンドか、prompt=通常プロンプトか、
  // imagePaths=貼り付け画像、options=ターンごとの送信オプション。
  const deferredCommandsRef = useRef<
    Array<{
      text: string;
      shell?: boolean;
      prompt?: boolean;
      imagePaths?: readonly string[];
      options?: OpenTuiSubmitOptions;
    }>
  >([]);
  // Push nonce for the drain (ink's queueDrainNonce). The queue itself stays a
  // ref so re-queueing behind a turn or a dialog does not re-trigger the
  // effect, but a push has to: the mid-turn gate awaits the registry, and a
  // verdict that lands after the idle edge would otherwise strand the command
  // until some future streaming transition.
  // 排出処理を起動するための値（ink の queueDrainNonce 相当）。キュー自体は ref のままにして、
  // ターンやダイアログの後ろへ積み直しても effect が再実行されないようにする。一方、追加時には
  // 再実行が必要になる。ターン途中のゲートはコマンド一覧（registry）の読み込みを待つので、
  // その判定がアイドルへの切り替わりより後に届くと、次にストリーミング状態が変わるまで
  // コマンドが取り残されてしまうからである。
  const [deferredRevision, setDeferredRevision] = useState(0);
  // 【補足】画面に表示するキュー = ライブターン側のキュー + ここで保留中の通常プロンプト。
  // popQueue（↑ や Esc での取り戻し）は両方を回収して入力欄へ戻す内容を作る。
  const deferredPrompts = deferredCommandsRef.current.filter(
    (entry) => entry.prompt,
  );
  const displayedQueue = [
    ...(messageQueue ?? []),
    ...deferredPrompts.map((entry) => entry.text),
  ];
  const queueLength = displayedQueue.length;
  const popQueue = useCallback((): OpenTuiInputSubmission | null => {
    const live = onPopQueue?.();
    const prompts = deferredCommandsRef.current.filter((entry) => entry.prompt);
    deferredCommandsRef.current = deferredCommandsRef.current.filter(
      (entry) => !entry.prompt,
    );
    setDeferredRevision((revision) => revision + 1);
    if (!live && prompts.length === 0) return null;
    return restoreInputSubmissions([
      ...(live ? [live] : []),
      ...prompts.map((entry) => ({
        ...entry.options,
        text: entry.text,
        imagePaths: entry.imagePaths,
      })),
    ]);
  }, [onPopQueue]);
  // 【補足】セッション ID が変わったら（/resume・/clear 等）、保留キューを破棄する。
  // 古いセッション向けの入力を新しいセッションで実行しないため。
  const queueSessionId = config.getSessionId();
  const queueSessionRef = useRef(queueSessionId);
  useEffect(() => {
    if (queueSessionRef.current === queueSessionId) return;
    queueSessionRef.current = queueSessionId;
    deferredCommandsRef.current = [];
    setDeferredRevision((revision) => revision + 1);
  }, [queueSessionId]);
  // Guards one drain instance at a time (R5-6).
  // 排出処理が同時に 1 つしか動かないようにするガード（R5-6）。
  const drainingRef = useRef(false);
  // Render-mirrored gate state for the drain's mid-loop re-check (R6-4): the
  // effect samples streaming/dialog once, but a canRunDuringStreaming dispatch
  // admitted during a shell entry's await window can open a dialog or start a
  // turn, and the entries behind it must wait like newly submitted ones.
  // 排出ループ途中の再確認（R6-4）のために、描画ごとに写し取るゲート状態。effect は
  // streaming / dialog を 1 回だけ読むが、シェル入力の await 中に許可された
  // canRunDuringStreaming のディスパッチがダイアログを開いたりターンを始めたりすることがあり、
  // その後ろの要素は新規に送信されたものと同様に待たなければならない。
  const streamingRef = useRef(streaming);
  useEffect(() => {
    streamingRef.current = streaming;
  }, [streaming]);
  const dialogRef = useRef(dialog);
  useEffect(() => {
    dialogRef.current = dialog;
  }, [dialog]);

  // 【補足】スラッシュコマンドのディスパッチャー（commands-dispatch.ts）を生成し、コマンド一覧を
  // 非同期に読み込んでからゲートウェイへ接続する。読み込み失敗時は gateway.failInit で
  // 待機中の入力にエラーを伝える。`disposed` フラグで、アンマウント後に state を更新しない。
  // reloadRef には「コマンド再読込」処理を入れ、拡張機能のインストール後などに host 経由で呼ばれる。
  useEffect(() => {
    const dispatcher = new OpenTuiSlashDispatcher(
      host,
      {
        config,
        settings,
        get logger() {
          return loggerRef.current;
        },
        extensionRefreshState,
        onInputProcessed,
      },
      commands ?? [],
    );
    reloadRef.current = async () => {
      await dispatcher.loadCommands();
      if (!disposed) setCommandList(dispatcher.commands);
    };
    let disposed = false;
    (async () => {
      try {
        if (!commands) await dispatcher.loadCommands();
        if (!disposed) {
          setCommandList(dispatcher.commands);
          gateway.attach(dispatcher);
        }
      } catch (error) {
        if (!disposed) gateway.failInit(error);
      }
    })();
    return () => {
      disposed = true;
      dispatcher.dispose();
    };
  }, [
    host,
    gateway,
    config,
    settings,
    commands,
    extensionRefreshState,
    onInputProcessed,
  ]);

  // 【補足】スラッシュコマンドのディスパッチ結果（OpenTuiDispatchOutcome）を適用する。
  // 戻り値は「入力を受け付けたか」。outcome.kind ごとに:
  //   - handled / refused: 処理済み / 拒否
  //   - open_dialog: ダイアログを開く（/rewind は条件付きで、IDE モードでは無効）
  //   - submit_prompt: コマンドが生成したプロンプトでモデルのターンを開始
  //   - schedule_tool: コマンドが要求したツール呼び出しをスケジューラーに登録
  //   - quit: キュー破棄・シェル停止・実行中ターンの中断の後、エントリーへ終了を伝える
  const applyOutcome = useCallback(
    (outcome: OpenTuiDispatchOutcome) => {
      switch (outcome.kind) {
        case 'handled':
          return true;
        case 'refused':
          return false;
        case 'open_dialog':
          if (outcome.request.dialog === 'rewind') {
            if (
              streaming ||
              !props.historyItems?.some((item) => item.kind === 'user')
            )
              return true;
            if (config.getIdeMode()) {
              host.addItem(
                { type: 'info', text: 'Rewind is disabled in IDE mode.' },
                Date.now(),
              );
              return true;
            }
          }
          // Read before the render that mounts the dialog, so a drain that
          // opened it sees the composer is about to unmount.
          // ダイアログをマウントする描画より前に読まれるよう、ここで先に ref を書き換える。
          // そうすれば、それを開いた排出処理が「入力欄がまもなくアンマウントされる」ことを把握できる。
          dialogRef.current = outcome.request;
          setDialog(outcome.request);
          return true;
        case 'submit_prompt':
          if (onSubmitPrompt)
            return onSubmitPrompt(outcome.content, undefined, {
              promptId: outcome.promptId,
              modelOverride: outcome.modelOverride,
              refreshContextFilesOnWrite: outcome.refreshContextFilesOnWrite,
              onComplete: outcome.onComplete,
              promptContext: outcome.promptContext,
              invocationEchoed: true,
            });
          notify('The live prompt turn is not wired in this shell.');
          return false;
        case 'schedule_tool':
          return outcome.restoreResponseBinding
            ? (onScheduleTool?.(
                outcome.toolName,
                outcome.toolArgs,
                outcome.restoreResponseBinding,
              ) ?? false)
            : (onScheduleTool?.(outcome.toolName, outcome.toolArgs) ?? false);
        case 'quit':
          // Clear both queues before interrupt creates the shell's idle edge.
          // The live turn also suppresses late restored steering after abort.
          // 中断（interrupt）がシェルのアイドル遷移を生む前に、両方のキューを空にする。
          // ライブターン側も、中断後に遅れて復元されるステアリング入力を抑止する。
          deferredCommandsRef.current = [];
          onPopQueue?.();
          // A running `!` shell command dies with the session too — every
          // one of them, not just the most recent.
          // 実行中の `!` シェルコマンドもセッションと一緒に終了させる。最新のものだけでなく全部。
          for (const controller of shellControllersRef.current) {
            controller.abort();
          }
          // ink's quit action cancels the ongoing request before the exit
          // drains, so a mid-turn /quit stops the stream instead of racing the
          // cleanup chain (recording flush, config.shutdown) against a turn
          // that is still writing. A no-op when nothing is in flight.
          // ink の終了アクションは、終了処理の排出より前に進行中のリクエストを取り消す。
          // そのためターン途中の /quit は、まだ書き込み中のターンと後始末の連鎖（記録の
          // フラッシュ、config.shutdown）を競合させず、ストリームを止める。実行中のものが
          // 無ければ何もしない。
          onInterrupt?.();
          if (outcome.invocationItemId === undefined) {
            onQuit?.(outcome.messages);
          } else {
            onQuit?.(outcome.messages, outcome.invocationItemId);
          }
          return true;
        default: {
          const exhaustive: never = outcome;
          return exhaustive;
        }
      }
    },
    [
      onSubmitPrompt,
      onQuit,
      onInterrupt,
      onPopQueue,
      notify,
      onScheduleTool,
      props.historyItems,
      streaming,
      config,
      host,
    ],
  );

  // The person's own command or `!` command lets the Mods' prompts start
  // turns again once it runs; a prompt does so when its turn starts (ink's
  // submitQuery), so input the shell refuses or only queues resets nothing.
  // A `?`-form counts once the dispatcher takes it, even when a Mod's hook
  // then drops it, as in ink.
  // 人間自身のコマンドや `!` コマンドは、実行された時点で Mod のプロンプトが再びターンを
  // 開始できるようにする。通常のプロンプトはターン開始時にそうなる（ink の submitQuery）ので、
  // シェルが拒否したりキューに積むだけだったりした入力は何もリセットしない。`?` 形式の入力は、
  // ディスパッチャーが受け取った時点で（その後 Mod のフックが破棄したとしても）数に入る。ink と同じ。
  // 【補足】Mod は利用者が導入する UI 拡張の仕組み（../../services/interactive-mod-session.ts）。
  // 【推測】Mod が自動送信するプロンプトが人間の入力なしに連続実行され続けないよう、
  // 人間の入力があったことを記録している。
  const notePersonPrompt = useCallback(
    () => getInteractiveModSession(config)?.notePersonPrompt(),
    [config],
  );

  // 【補足】入力欄からの送信を振り分ける中核処理。戻り値 true は「受け付けた（入力欄を空にしてよい）」。
  //   1. 画像添付の事前チェック（シェルモード中や他コマンド実行中は不可）
  //   2. normalizeQuitSubmission で終了系の入力を正規化
  //   3. ストリーミング中 / `!` コマンド実行中なら、ゲートで「今すぐ実行できるか」を判定し、
  //      できなければ deferredCommandsRef に積んで後で実行（保留キュー）
  //   4. gateway.dispatch でスラッシュコマンドとして処理を試みる
  //   5. スラッシュコマンドでなければ（outcome === false）、初回ならコンテキストファイルを告知し、
  //      シェルモードならシェル実行、それ以外は onSubmitPrompt でモデルのターンを開始
  //   6. スラッシュコマンドなら applyOutcome で結果を適用
  // 各 await の後で isExitInProgress() とセッション ID を確認し、待っている間に終了や
  // セッション切り替えが起きていたら何もしない。
  const submitInput = useCallback(
    async (
      text: string,
      imagePaths?: readonly string[],
      options?: OpenTuiSubmitOptions,
    ): Promise<boolean> => {
      const sessionId = config.getSessionId();
      const hasImages = !!imagePaths?.length;
      if (hasImages && shellModeActive) {
        notify(
          'Image attachments cannot be submitted in shell mode. Exit shell mode and try again.',
        );
        return false;
      }
      if (hasImages && gateway.isBusy()) {
        notify('A slash command is already running.');
        return false;
      }
      setNoticeText(null);
      // Ahead of the gate and the dispatch, exactly where ink's
      // handleFinalSubmit puts it: a quit has to be able to stop the stream, so
      // it must not be deferred behind the turn or reach the model as text.
      // ゲートとディスパッチより前、ink の handleFinalSubmit と全く同じ位置で行う。終了要求は
      // ストリームを止められなければならないので、ターンの後ろに保留されたり、テキストとして
      // モデルへ届いたりしてはならない。
      const submission = normalizeQuitSubmission(text);
      // ink parity (AppContainer.handleFinalSubmit): while a turn responds,
      // only a command that opted into canRunDuringStreaming runs now — the
      // rest wait for idle instead of racing the stream. A shell-mode
      // submission (non-slash) defers the same way, tagged so the drain
      // routes it back to the executor; the tag asks the dispatcher's own
      // admission rule, not a re-derived classifier, or a `?`-form the
      // dispatcher takes would run as a shell command. A running `!` command
      // holds the same gate (ink keeps isResponding for the whole execution):
      // a concurrent submission would race the command's LLM-history write
      // into a live turn's chat.
      // ink と同等（AppContainer.handleFinalSubmit）: ターンの応答中は、canRunDuringStreaming を
      // 宣言したコマンドだけが即座に実行され、それ以外はストリームと競合せずにアイドルを待つ。
      // シェルモードの送信（スラッシュでないもの）も同様に保留され、排出処理が実行器へ戻せるよう
      // 印が付けられる。その印は改めて導出した分類器ではなく、ディスパッチャー自身の受け入れ規則に
      // 問い合わせて決める。さもないと、ディスパッチャーが受け取る `?` 形式の入力がシェルコマンドと
      // して実行されてしまう。実行中の `!` コマンドも同じゲートを握る（ink は実行全体の間
      // isResponding を保持する）。同時に送信されると、コマンドによる LLM 履歴への書き込みが
      // ライブターンのチャットと競合するためである。
      if (streaming || shellControllersRef.current.size > 0) {
        const takesAsSlash =
          !hasImages && (await gateway.takesAsSlashCommand(submission));
        const shellEntry = shellModeActive && !takesAsSlash;
        // A plain prompt submitted while a `!` command runs must not start a
        // turn even when shell mode was toggled off meanwhile (Esc): the
        // command's completion injects LLM history between sends, and a
        // concurrent turn turns that write into a mid-turn addHistory
        // (R5-5). Ink holds the same gate via isResponding covering the
        // whole execution. Slash-form input is exempt — the dispatcher's own
        // admission rule (quit, canRunDuringStreaming, ?btw fork) decides.
        // `!` コマンドの実行中に送信された通常のプロンプトは、その間にシェルモードが（Esc で）
        // オフにされていても、ターンを開始してはならない。コマンドの完了処理は送信と送信の間に
        // LLM 履歴を挿入するので、同時にターンが動くとその書き込みがターン途中の addHistory に
        // なってしまう（R5-5）。Ink も実行全体を覆う isResponding で同じゲートを保持している。
        // スラッシュ形式の入力は対象外で、ディスパッチャー自身の受け入れ規則（quit、
        // canRunDuringStreaming、?btw の分岐）が判断する。
        const blockedByRunningShell =
          !takesAsSlash && shellControllersRef.current.size > 0;
        if (
          shellEntry ||
          blockedByRunningShell ||
          (!hasImages && (await gateway.mustDeferDuringStreaming(submission)))
        ) {
          if (isExitInProgress() || sessionId !== config.getSessionId())
            return false;
          if (shellEntry && !props.onTranscriptEvent) {
            notify('The shell command owner is not wired in this shell.');
            return false;
          }
          const command = submission.trim();
          deferredCommandsRef.current.push({
            text: command,
            shell: shellEntry,
            // The attachments ride the entry: the seam's contract keeps image
            // paths in the second, structured argument, so a prompt the
            // running-`!` gate held back must not lose them in the queue
            // (R5-5 fix-induced).
            // 添付はこの要素に載せて運ぶ。接合点の契約では画像パスは構造化された第 2 引数で
            // 渡すので、実行中 `!` のゲートが保留したプロンプトがキューの中でそれを失っては
            // ならない（R5-5 の修正に伴うもの）。
            ...(blockedByRunningShell && !shellEntry
              ? { prompt: true, imagePaths, options }
              : {}),
            // A `?`-form input keeps what the composer showed, so the hooks
            // hear its pastes expanded and a refusal hands it back collapsed.
            // `?` 形式の入力は入力欄に表示されていた内容を保持する。そうすればフックは貼り付けを
            // 展開した形で受け取り、拒否されたときは折りたたんだ形で入力欄へ戻せる。
            ...(!shellEntry && !blockedByRunningShell ? { options } : {}),
          });
          setDeferredRevision((revision) => revision + 1);
          notify(
            `Queued ${command} — it will run when the current response ends.`,
          );
          return true;
        }
      }
      if (isExitInProgress() || sessionId !== config.getSessionId())
        return false;
      // 【補足】画像付きの入力はスラッシュコマンドになりえないので、ディスパッチせず
      // 「コマンドではない（outcome: false）」とみなす。`as const` はリテラル型に固定する指定。
      const settlement = hasImages
        ? { kind: 'settled' as const, outcome: false as const }
        : await gateway.dispatch(
            submission,
            {
              displayText: options?.displayText,
              pasteExpansions: options?.pasteExpansions,
            },
            notePersonPrompt,
          );
      if (settlement.kind === 'rejected') {
        notify(settlement.reason);
        return false;
      }
      if (settlement.outcome === false) {
        // ink order (use-llm-stream): slash commands dispatch first; a
        // shell-mode submission runs only when dispatch did not claim it.
        // ink と同じ順序（use-llm-stream）: スラッシュコマンドを先にディスパッチし、シェルモードの
        // 送信はディスパッチが引き受けなかった場合にだけ実行する。
        const query = text.trim();
        // ink AppContainer's one-shot context-files announcement. The latch is
        // consulted before the shell-mode intercept because the shared helper
        // is what decides whether the submission reaches the model, and it
        // needs shellModeActive to decide.
        // ink の AppContainer の、1 回限りのコンテキストファイル告知。このラッチ（一度きりの
        // フラグ）はシェルモードの横取りより前に参照する。送信がモデルに届くかどうかを決めるのは
        // 共有ヘルパーであり、その判断に shellModeActive が必要だからである。
        if (
          !contextFilesAnnouncedRef.current &&
          consumesContextAnnouncementLatch(query, {
            shellModeActive,
            slashCommands: commandList,
          })
        ) {
          const contextFilePaths = config.getContextFilePaths();
          if (contextFilePaths.length > 0) {
            contextFilesAnnouncedRef.current = true;
            addInfoItem({
              type: MessageType.INFO,
              text: `${CONTEXT_FILES_ANNOUNCEMENT_PREFIX} ${contextFilePaths.join(', ')}`,
            });
          }
        }
        if (shellModeActive && query) {
          notePersonPrompt();
          const started = runShellCommand(query);
          if (!started)
            notify('The shell command owner is not wired in this shell.');
          return started !== undefined;
        }
        if (!onSubmitPrompt) {
          notify('The live prompt turn is not wired in this shell.');
          return false;
        }
        // The raw typed text is both the prompt and the `UserPromptSubmit`
        // provenance; `@path` expansion happens where the prompt enters the
        // stream (live-session), so text queued mid-turn expands too.
        // 入力された生のテキストが、プロンプトそのものであり `UserPromptSubmit`（フック）の
        // 出所情報でもある。`@path` の展開はプロンプトがストリームに入る箇所（live-session）で
        // 行うので、ターン途中でキューに入ったテキストも展開される。
        if (isExitInProgress() || sessionId !== config.getSessionId())
          return false;
        return onSubmitPrompt(query, imagePaths, {
          ...options,
          submittedPrompt: options?.submittedPrompt ?? (query || undefined),
        });
      }
      return applyOutcome(settlement.outcome);
    },
    [
      gateway,
      onSubmitPrompt,
      applyOutcome,
      notify,
      streaming,
      shellModeActive,
      runShellCommand,
      config,
      commandList,
      addInfoItem,
      props.onTranscriptEvent,
      notePersonPrompt,
    ],
  );

  // Composer submissions still being routed: the gate awaits the command
  // registry and the dispatch before any turn starts, so a Mod's prompt must
  // not take the idle moment from under them.
  // まだ振り分け中の入力欄からの送信の数。ゲートはターン開始前にコマンド一覧とディスパッチを
  // 待つので、その間のアイドルの瞬間を Mod のプロンプトに横取りさせてはならない。
  const submittingRef = useRef(0);
  // Re-runs the drain of the Mods' prompts below.
  // 下の、Mod のプロンプトの排出処理を再実行させるための値。
  const [modPromptRevision, setModPromptRevision] = useState(0);
  const onSubmit = useCallback(
    async (
      text: string,
      imagePaths?: readonly string[],
      options?: OpenTuiSubmitOptions,
    ): Promise<boolean> => {
      submittingRef.current += 1;
      try {
        return await submitInput(text, imagePaths, options);
      } finally {
        submittingRef.current -= 1;
        // Only a Mod's prompt waiting on this submission needs the re-run.
        // 再実行が必要なのは、この送信を待っている Mod のプロンプトがある場合だけ。
        if (getInteractiveModSession(config)?.hasSubmittedPrompts)
          setModPromptRevision((revision) => revision + 1);
      }
    },
    [config, submitInput],
  );

  // Runs the commands the mid-turn gate held back, in submission order, once
  // the turn ends and no dialog owns the UI (ink's shouldDrainMessageQueue
  // gates the drain on both).
  // ターン途中のゲートが保留したコマンドを、ターンが終わり、どのダイアログも UI を占有して
  // いなくなった時点で、送信順に実行する（ink の shouldDrainMessageQueue も両方を条件にしている）。
  // 【補足】依存配列（後方）に streaming / dialog / deferredRevision などを持ち、それらが
  // 変わるたびにこの effect が再実行されて排出を試みる。
  useEffect(() => {
    // Nothing queued may run behind an exit either way: the exits that bypass
    // this shell's quit branch (Ctrl+C/Ctrl+D double press, render-error
    // bailout) never clear this ref, so the drain itself must consult the
    // shared exit latch — at the edge and between dispatches, since the exit
    // can start while an earlier command is still awaiting its outcome.
    // いずれにせよ、終了処理の後ろで保留中のものを実行してはならない。このシェルの quit 分岐を
    // 通らない終了（Ctrl+C / Ctrl+D の 2 回押し、描画エラーによる中断）はこの ref を空にしない
    // ので、排出処理自身が共有の終了ラッチを確認しなければならない。確認は開始時と各ディスパッチの
    // 間の両方で行う。前のコマンドが結果を待っている間に終了が始まることがあるからである。
    if (isExitInProgress()) return;
    // A running `!` command holds the same gate as a live turn: entries queued
    // behind it must wait for it to end (its own finally re-arms this drain).
    // 実行中の `!` コマンドはライブターンと同じゲートを握る。その後ろに積まれた要素は終了を
    // 待たなければならない（コマンド自身の finally がこの排出処理を再始動させる）。
    if (
      streaming ||
      dialog ||
      shellControllersRef.current.size > 0 ||
      deferredCommandsRef.current.length === 0
    ) {
      return;
    }
    // One drain at a time: a re-arm that lands mid-drain (a shell entry's own
    // finally bumps the revision) must be a no-op, not a second instance
    // racing the first on the gateway's single busy slot — the loser's
    // command would be dropped with a busy rejection (R5-6). The queue is a
    // ref, so the release below bumps the revision or entries queued behind
    // a live drain strand.
    // 排出は同時に 1 つだけ。排出の途中で届いた再始動（シェル入力自身の finally がリビジョンを
    // 上げる）は何もしないようにしなければならない。2 つ目のインスタンスがゲートウェイの唯一の
    // 処理中枠を最初のものと奪い合うと、負けた側のコマンドが「処理中」として拒否され失われる
    // （R5-6）。キューは ref なので、下の解放処理でリビジョンを上げないと、排出中に後ろへ
    // 積まれた要素が取り残される。
    if (drainingRef.current) return;
    drainingRef.current = true;
    const drainSessionId = config.getSessionId();
    const pending = deferredCommandsRef.current;
    deferredCommandsRef.current = [];
    void (async () => {
      // A holdsUi pause re-queues the remainder for the turn/dialog it waits
      // for; re-arming here would drain it before that owner even starts.
      // holdsUi による一時停止では、残りを待ち対象のターン/ダイアログのために積み直す。
      // ここで再始動させると、その所有者が始まる前に排出してしまう。
      let paused = false;
      // Refused `?`-form inputs go back to the composer together, in the
      // order they were sent.
      // 拒否された `?` 形式の入力は、送信された順にまとめて入力欄へ戻す。
      const refused: OpenTuiInputSubmission[] = [];
      try {
        for (const [i, entry] of pending.entries()) {
          if (isExitInProgress() || drainSessionId !== config.getSessionId())
            return;
          // Re-read the gate after the previous iteration's await (R6-4): the
          // re-queue mirrors the holdsUi branch — paused, no re-arm — so the
          // dep change that closed the gate is what resumes the batch.
          // 前回の反復の await の後でゲートを読み直す（R6-4）。積み直しは holdsUi の分岐と同じく
          // 一時停止・再始動なしとし、ゲートを閉じた依存値の変化が残りの再開のきっかけになる。
          if (
            streamingRef.current ||
            dialogRef.current ||
            shellControllersRef.current.size > 0
          ) {
            deferredCommandsRef.current.unshift(...pending.slice(i));
            paused = true;
            return;
          }
          if (entry.shell) {
            notePersonPrompt();
            await runShellCommand(entry.text);
            continue;
          }
          if (entry.prompt) {
            // A plain prompt the running-`!` gate held back (R5-5). Routed
            // straight to the seam: dispatch would answer outcome=false and
            // the drain drops that silently.
            // 実行中 `!` のゲートが保留した通常のプロンプト（R5-5）。接合点へ直接回す。
            // ディスパッチすると outcome=false が返り、排出処理はそれを黙って捨ててしまうため。
            if (!onSubmitPrompt) {
              notify('The live prompt turn is not wired in this shell.');
              deferredCommandsRef.current.unshift(...pending.slice(i));
              paused = true;
              return;
            }
            const accepted = onSubmitPrompt(entry.text, entry.imagePaths, {
              ...entry.options,
              submittedPrompt:
                entry.options?.submittedPrompt ?? (entry.text || undefined),
            });
            if (!accepted) {
              deferredCommandsRef.current.unshift(...pending.slice(i));
              paused = true;
              notify(
                'Queued prompt was not accepted. Press Up to restore it and retry.',
              );
              return;
            }
            // The turn it starts owns the drain until it ends, exactly like a
            // dispatched submit_prompt outcome below.
            // それが開始したターンが終わるまで、そのターンが排出の主導権を持つ。下の、
            // ディスパッチされた submit_prompt の結果と全く同じ扱い。
            if (i + 1 < pending.length) {
              deferredCommandsRef.current.unshift(...pending.slice(i + 1));
              paused = true;
            }
            return;
          }
          const settlement = await gateway.dispatch(
            entry.text,
            {
              displayText: entry.options?.displayText,
              pasteExpansions: entry.options?.pasteExpansions,
            },
            notePersonPrompt,
          );
          if (settlement.kind === 'rejected') {
            notify(settlement.reason);
            continue;
          }
          if (settlement.outcome === false) continue;
          const outcome = settlement.outcome;
          if (outcome.kind === 'refused') {
            // A queued `?`-form input the Mods refused, or one cancelled while
            // they heard it, has left the composer, so it goes back there.
            // Mod に拒否された、あるいは Mod が受け取っている間に取り消された、キュー内の
            // `?` 形式の入力は、既に入力欄から消えているので入力欄へ戻す。
            refused.push({
              text: entry.text,
              displayText: entry.options?.displayText,
              pasteExpansions: entry.options?.pasteExpansions,
              submittedPrompt: entry.options?.submittedPrompt,
              humanInput: entry.options?.humanInput,
              hasUnknownInput: entry.options?.hasUnknownInput,
            });
            continue;
          }
          applyOutcome(outcome);
          // A submit_prompt outcome starts a turn and an open_dialog outcome
          // takes the UI over, so the commands behind either wait for that turn
          // to end or that dialog to close rather than racing the stream or
          // overwriting the dialog with a second setDialog().
          // submit_prompt の結果はターンを開始し、open_dialog の結果は UI を占有するので、
          // その後ろのコマンドは、ストリームと競合したり 2 度目の setDialog() でダイアログを
          // 上書きしたりせず、そのターンの終了かダイアログが閉じるのを待つ。
          const holdsUi =
            outcome.kind === 'open_dialog' ||
            (outcome.kind === 'submit_prompt' && !!onSubmitPrompt);
          if (holdsUi && i + 1 < pending.length) {
            deferredCommandsRef.current.unshift(...pending.slice(i + 1));
            paused = true;
            return;
          }
        }
      } finally {
        if (refused.length && props.composerHandle)
          returnToComposer(
            props.composerHandle,
            restoreInputSubmissions(refused),
            { unmounting: dialogRef.current !== null },
          );
        drainingRef.current = false;
        // Entries that arrived mid-drain strand unless the completion re-arms
        // the drain (the queue is a ref; a push alone triggers nothing) — but
        // a holdsUi pause must not re-arm, or the remainder runs before the
        // turn/dialog it waits for even starts (R5-6).
        // 排出の途中に届いた要素は、完了時に排出を再始動させないと取り残される（キューは ref
        // なので、追加しただけでは何も起動しない）。ただし holdsUi による一時停止のときは
        // 再始動してはならない。さもないと、待っているターン/ダイアログが始まる前に残りが
        // 実行されてしまう（R5-6）。
        if (!paused) setDeferredRevision((revision) => revision + 1);
      }
    })();
  }, [
    streaming,
    dialog,
    deferredRevision,
    gateway,
    notify,
    applyOutcome,
    onSubmitPrompt,
    runShellCommand,
    config,
    props.composerHandle,
    notePersonPrompt,
  ]);

  // A Mod's own prompts (`$.prompt.submit`) run each as a turn of its own
  // once the session is idle: after the person's queued input, and not
  // while a dialog owns the UI, a `!` command runs, a submission or command
  // is still being routed, or a Goal owns the session's turns.
  // Mod 自身のプロンプト（`$.prompt.submit`）は、セッションがアイドルになったときに 1 件ずつ
  // 独立したターンとして実行する。人間がキューに積んだ入力の後で行い、ダイアログが UI を
  // 占有している間、`!` コマンドの実行中、送信やコマンドがまだ振り分け中の間、
  // Goal（目標駆動の自動実行）がセッションのターンを握っている間は実行しない。
  useEffect(
    () =>
      getInteractiveModSession(config)?.subscribePrompts(() =>
        setModPromptRevision((revision) => revision + 1),
      ),
    [config],
  );
  // A Goal lets go of the session's turns on its own schedule, after the
  // session is already idle, so the drain hears the Goal too.
  // Goal はセッションが既にアイドルになった後、自分の都合でセッションのターンを手放すので、
  // 排出処理は Goal の変化も購読する。
  const goalSessionId = config.getSessionId();
  useEffect(() => {
    try {
      return config.getGoalRuntime().subscribe(() => {
        if (getInteractiveModSession(config)?.hasSubmittedPrompts)
          setModPromptRevision((revision) => revision + 1);
      });
    } catch {
      // The Goal runtime is optional (early initialization, persistence off).
      // Goal ランタイムは任意（初期化の早い段階や、永続化が無効な場合は存在しない）。
      return undefined;
    }
  }, [config, goalSessionId]);
  useEffect(() => {
    if (
      !onRunModPrompt ||
      isExitInProgress() ||
      streaming ||
      dialog ||
      shellControllersRef.current.size > 0 ||
      deferredCommandsRef.current.length > 0 ||
      drainingRef.current ||
      submittingRef.current > 0 ||
      gateway.isBusy() ||
      !getInteractiveModSession(config)?.hasSubmittedPrompts ||
      goalOwnsSessionTurns(config)
    )
      return;
    // As ink's drain (#7156): this effect can run in a commit that batched a
    // subagent's progress update made inside its agent frame, and the turn,
    // with everything it starts, would then resolve the subagent's model.
    // ink の排出処理と同様（#7156）: この effect は、サブエージェントが自身のエージェント
    // フレーム内で行った進捗更新をまとめたコミットの中で実行されることがあり、その場合
    // ターン（とそれが開始するすべて）がサブエージェントのモデルを解決してしまう。
    // 【補足】runOutsideAgentContext（packages/core/src/agents/runtime/agent-context.ts）は、
    // AsyncLocalStorage で保持している「現在のエージェント」フレームを外した状態でコールバックを
    // 実行し、config.getModel() などがメインセッションの設定を返すようにする。
    runOutsideAgentContext(() => onRunModPrompt());
  }, [
    streaming,
    dialog,
    deferredRevision,
    modPromptRevision,
    gateway,
    onRunModPrompt,
    config,
  ]);

  // 【補足】入力欄の ↑ で呼び出す入力履歴を作る。今回の入力（新しい順に並べ替え）と、
  // logger が保存している過去セッションの入力を結合し、Set で重複を除いてから時系列順に戻す。
  const hostHistory = host.getHistory();
  const sessionId = config.getSessionId();
  const [pastMessages, setPastMessages] = useState<readonly string[]>([]);
  useEffect(() => {
    let current = true;
    void (logger?.getPreviousUserMessages() ?? Promise.resolve([])).then(
      (past) => {
        if (current) setPastMessages(past);
      },
      (error: unknown) =>
        debugLogger.debug('Could not load input history', error),
    );
    return () => {
      current = false;
    };
  }, [logger, sessionId, hostHistory]);
  const userMessages = useMemo(() => {
    const typed = props.userMessages ?? realUserPromptTexts(hostHistory);
    return [...new Set([...typed].reverse().concat(pastMessages))].reverse();
  }, [props.userMessages, hostHistory, pastMessages]);

  // 【補足】以下の JSX 内にある英語の {/* */} コメントの訳（JSX 内には追記できないためここに記す）:
  // (1) スクロール領域（scrollbox）について: 流れていく内容はすべてここに置き、これが ink の
  //     <Static> の代替画面（alt-screen）版になる。列の高さは端末で制限されるので、この領域は
  //     会話の末尾だけを保持し、ユーザーが最下部からスクロールして離れるまで最終行に固定される。
  //     `focusable={false}` にしているのは、ここではスクロール領域が入力対象ではないため。
  //     @opentui はマウスの左ボタン押下時に最初のフォーカス可能な祖先へ自動でフォーカスを移し、
  //     その ScrollBox は既定でフォーカス可能なので、会話をクリックする（トランスクリプトの
  //     画面で最も自然な操作）と、フォーカスが入力欄のエディターから外れ、誰も戻さなかった
  //     （`focused` prop は変わらないので reconciler は何もしない）。するとエディターは表示可能な
  //     文字キーは受け取り続ける（入力欄自身のグローバルハンドラーが渡す）ものの、フォーカス中の
  //     エディターだけが扱うキーをすべて失い、カーソルが動かなくなり、貼り付けもバッファに
  //     届かなくなった。ink もマウスの報告を解析するが、それは各表示部が購読したハンドラーに
  //     渡され、自分の行に対して当たり判定するだけで、どれも入力欄のフォーカス（React の prop）
  //     を書き換えられないので、クリックしても何も変わらない。
  // (2) スクロール領域の下の操作部（chrome）は縮まないよう固定しなければならない。そうしないと
  //     Yoga（レイアウトエンジン）がスクロール領域の内容の高さを列全体に配分し、入力欄の枠の
  //     3 行が 1 行に押し潰されて 3 回重ね描きされてしまう。
  // (3) ツール確認の下の余白: ink の Composer の marginTop 相当で、確認ダイアログ自身の下側の
  //     パディングと待機中の行との間に空行を 1 行入れる。
  // (4) 終了警告とフッター: 2 回押し終了の警告が出ている間はフッターを強制的にマウントする。
  //     ダイアログは入力欄をアンマウントするので Ctrl+C を横取りするものが無く、アプリレベルの
  //     ガードが作動する。ここでフッターを隠すと「もう一度押すと終了する」と伝える唯一の行が
  //     消えてしまう。警告が設定されている間、フッターはその行だけを返すので、他には何も出ない。
  // 【補足】レイアウト全体: エラーバウンダリ > 縦並びの box（端末の高さ）>
  //   [スクロール領域: バナー / トランスクリプト（renderMain）/ 更新通知 / 一時通知]
  //   [操作部: MCP 承認 > フック承認 > ツール確認 > モーダル確認 > ダイアログ > 入力欄 の
  //    優先順で 1 つだけ表示 + フッター]
  // 操作部の id（'screen-reader-dialog' / 'screen-reader-composer'）のうち 'screen-reader-dialog' は、
  // screen-reader-presentation.ts が findDescendantById で探し、ダイアログの開閉をスクリーンリーダー
  // 向け出力で告知するのに使う。
  return (
    <OpenTuiErrorBoundary
      recordForExitEcho
      onError={(error) => onRenderError?.(error)}
    >
      <box flexDirection="column" height={terminalHeight} flexShrink={0}>
        {/* Everything that flows lives here, and it is the alt-screen stand-in
            for ink's <Static>: the column is bounded by the terminal, so the
            region keeps only the tail of the conversation, pinned to its last
            row until the user scrolls away from the bottom.

            `focusable={false}` because a scroll region is not an input target
            here. @opentui auto-focuses the first focusable ancestor under a
            left mouse-down, and its ScrollBox is focusable by default, so
            clicking the conversation — the most natural gesture on a page of
            transcript — moved the focus off the composer's editor and nothing
            moved it back: `focused` is unchanged so the reconciler skips it.
            The editor then kept the printable keys (the composer's own global
            handler feeds them) but lost every key only the focused editor
            handles: the caret stopped moving, and a paste no longer reached
            the buffer. ink parses mouse reports too, but only into handlers a
            surface subscribes to and hit-tests against its own rows, and none
            of them can write the composer's focus — that is a React prop — so
            a click there changes nothing. */}
        <scrollbox
          ref={(el) => {
            historyScrollRef.current = el as ScrollBoxRenderable | null;
          }}
          flexGrow={1}
          flexShrink={1}
          minHeight={0}
          stickyScroll
          stickyStart="bottom"
          focusable={false}
        >
          <OpenTuiBanner config={config} settings={settings} />
          {renderMain
            ? renderMain({
                owner: foregroundShell ?? null,
                focused: shellFocused,
              })
            : null}
          {!dialog &&
          !activeModal &&
          !activeToolCall &&
          !mcpApproval.isMcpApprovalDialogOpen &&
          !hooksApproval.isProjectHooksApprovalDialogOpen &&
          updateNotice ? (
            <text>{updateNotice}</text>
          ) : null}
          {noticeText ? <text>{noticeText}</text> : null}
        </scrollbox>
        {/* The chrome below the scroll region must be locked against shrinking:
            Yoga otherwise spreads the scroll region's content height over the
            column and squeezes the composer's three border rows into one row
            painted three times. */}
        <box
          id={
            dialog ||
            activeModal ||
            activeToolCall ||
            (mcpApproval.isMcpApprovalDialogOpen &&
              mcpApproval.currentMcpApproval) ||
            (hooksApproval.isProjectHooksApprovalDialogOpen &&
              hooksApproval.pendingProjectHooks)
              ? 'screen-reader-dialog'
              : 'screen-reader-composer'
          }
          flexDirection="column"
          flexShrink={0}
          ref={(el) => {
            controlsRef.current = el as BoxRenderable | null;
          }}
          onSizeChange={() =>
            setControlsHeight(controlsRef.current?.height ?? 0)
          }
        >
          {mcpApproval.isMcpApprovalDialogOpen &&
          mcpApproval.currentMcpApproval ? (
            // ink ranks the gated-server approval above both the shell and the
            // tool confirmation, so it takes the slot outright.
            // ink は、ゲートされた MCP サーバーの承認をシェル確認やツール確認より上位に置くので、
            // この枠を無条件で占有する。
            <OpenTuiMcpApprovalDialog
              key={`mcp-${mcpApproval.currentMcpApproval.name}`}
              server={mcpApproval.currentMcpApproval}
              pendingServers={mcpApproval.pendingMcpApprovals}
              remaining={mcpApproval.mcpApprovalRemaining}
              onSelect={mcpApproval.handleMcpApprovalSelect}
            />
          ) : hooksApproval.isProjectHooksApprovalDialogOpen &&
            hooksApproval.pendingProjectHooks ? (
            <OpenTuiProjectHooksApprovalDialog
              key="project-hooks-approval"
              lines={hooksApproval.pendingProjectHooks.lines}
              availableTerminalHeight={dialogRegionHeight}
              onSelect={hooksApproval.handleProjectHooksApprovalSelect}
            />
          ) : activeToolCall ? (
            <box key="tool-confirm-area" flexDirection="column">
              <OpenTuiToolConfirmation
                key={activeToolCall.callId}
                call={activeToolCall}
                config={config}
                onSettled={() => onToolCallSettled?.(activeToolCall.callId)}
              />
              {/* ink's Composer marginTop: one blank between the confirmation's
                own bottom padding and the waiting row. */}
              <box marginTop={1}>
                <OpenTuiLoadingIndicator
                  screenReader={props.screenReader}
                  streaming={Boolean(streaming)}
                  waiting
                />
              </box>
            </box>
          ) : activeModal ? (
            activeModal.kind === 'choice' ? (
              <ExtensionPluginChoice
                key={`choice-${activeModal.id}`}
                permission={activeModal}
                width={Math.max(0, terminalWidth - 4)}
                height={dialogRegionHeight}
              />
            ) : activeModal.kind === 'setting' ? (
              <ExtensionSettingInput
                key={`setting-${activeModal.id}`}
                permission={activeModal}
                width={Math.max(0, terminalWidth - 4)}
                height={dialogRegionHeight}
              />
            ) : activeModal.kind === 'shell' ? (
              <OpenTuiShellConfirmation
                key={`shell-${activeModal.id}`}
                commands={activeModal.commands}
                onResolve={(resolution) =>
                  closeShellModal(activeModal, resolution)
                }
              />
            ) : (
              <OpenTuiActionConfirmation
                key={`action-${activeModal.id}`}
                prompt={activeModal.prompt}
                onResolve={(confirmed) =>
                  closeActionModal(activeModal, confirmed)
                }
              />
            )
          ) : dialog ? (
            // ink's layout wraps every popup in a two-column margin and caps its
            // width, so a dialog's border runs from column 2 to column 97 instead
            // of spanning the terminal. The confirmations stay outside: their
            // body reads the terminal width to estimate line wrapping.
            //
            // The keys on this branch and the composer's are load-bearing: both
            // are a `<box>` in the same slot, so without them React reuses one
            // instance and diffs props — and @opentui's margin/width setters
            // ignore the `null` its reconciler passes for a removed prop, leaving
            // the previous branch's layout stuck on the node.
            //
            // ink のレイアウトはすべてのポップアップを左右 2 桁の余白で包み、幅に上限を設けるので、
            // ダイアログの枠は端末幅いっぱいではなく 2 桁目から 97 桁目までになる。確認ダイアログは
            // この外に置く。その本文は行の折り返しを見積もるために端末幅を読むからである。
            //
            // この分岐と入力欄の分岐に付けた key は重要な役割を持つ。どちらも同じ位置にある
            // `<box>` なので、key が無いと React は 1 つのインスタンスを使い回して props の差分を
            // 取る。そして @opentui の margin/width のセッターは、削除された prop に対して
            // reconciler が渡す `null` を無視するので、前の分岐のレイアウトがノードに残ってしまう。
            <box
              key="dialog-area"
              flexDirection="column"
              marginLeft={2}
              width={dialogAreaWidth(terminalWidth)}
              height={dialogRegionHeight}
              overflow="hidden"
            >
              <OpenTuiDialogMount
                extensionRefreshState={extensionRefreshState}
                key={dialog.dialog}
                request={dialog}
                host={host}
                config={config}
                settings={settings}
                commands={presentedCommands}
                onClose={() => {
                  if (dialog.dialog === 'auth') {
                    setCurrentModel(config.getModel());
                  }
                  setDialog(null);
                }}
                notify={notify}
                fillInput={fillComposer}
                onSelectSetting={handleSelectSetting}
                onRestartRequest={() =>
                  applyOutcome({ kind: 'quit', messages: [] })
                }
                onApprovalModeChanged={adoptApprovalMode}
                availableTerminalHeight={dialogRegionHeight}
                statusLineState={statusLineState}
                rewindTurns={rewindBoundaryHistory(
                  props.historyItems ?? [],
                ).flatMap((boundary) => {
                  const item = props.historyItems?.[boundary.id];
                  return item?.kind === 'user' && isRewindableUserTurn(boundary)
                    ? [item]
                    : [];
                })}
                onRewind={(turn, option) => rewind(turn.id, option)}
              />
            </box>
          ) : (
            <box key="composer" flexDirection="column" marginTop={1}>
              <OpenTuiLoadingIndicator
                screenReader={props.screenReader}
                streaming={Boolean(streaming) && !shellFocused}
                streamingCharsRef={streamingCharsRef}
                isReceivingContent={isReceivingContent}
              />
              <OpenTuiQueuedMessageDisplay messageQueue={displayedQueue} />
              <OpenTuiModBand
                band={modBand}
                maxRows={modBandMaxRows(terminalHeight)}
              />
              <OpenTuiInputPrompt
                screenReader={props.screenReader}
                placeholder={
                  subscriptionActive
                    ? '  ' + t('Type your request, or /usage')
                    : undefined
                }
                onSubmit={onSubmit}
                onNotice={notify}
                voice={{
                  settings,
                  voiceMicWarnedStatusRef,
                  addItem: (item, at) => host.addItem(item, at),
                }}
                preferredEditor={settings.merged.general?.preferredEditor}
                topRightLabel={host.sessionName ?? undefined}
                userMessages={userMessages}
                config={config}
                focus={!shellFocused}
                onShellKey={handleShellKey}
                onShellPaste={handleShellPaste}
                streaming={streaming}
                onInterrupt={onInterrupt}
                onRetry={
                  props.onRetryPrompt
                    ? () => {
                        if (shellControllersRef.current.size > 0) return;
                        if (gateway.isBusy()) {
                          notify('A slash command is already running.');
                          return;
                        }
                        props.onRetryPrompt?.();
                      }
                    : undefined
                }
                onRewind={() => {
                  if (
                    !config.getIdeMode() &&
                    props.historyItems?.some((item) => item.kind === 'user')
                  )
                    setDialog({ dialog: 'rewind' });
                }}
                onCancelCommand={() => {
                  if (!gateway.isBusy()) return false;
                  gateway.cancel();
                  return true;
                }}
                approvalMode={currentApprovalMode}
                queueLength={queueLength}
                onPopQueue={popQueue}
                composerHandle={props.composerHandle}
                vim={props.vim}
                promptSuggestion={promptSuggestion}
                onPromptSuggestionDismiss={onPromptSuggestionDismiss}
                onPromptSuggestionAbort={onPromptSuggestionAbort}
                shellModeActive={shellModeActive}
                onToggleShellMode={toggleShellMode}
                onSuggestionsVisibilityChange={onSuggestionsVisibilityChange}
                onCycleApprovalMode={cycleApprovalMode}
              />
            </box>
          )}
          {/* An armed quit warning forces the footer to mount: a dialog unmounts
            the composer, so nothing intercepts Ctrl+C and the app-level guard
            still arms — hiding the footer here would drop the only row telling
            the user that a second press exits. With the warning set the footer
            returns just that row, so nothing else appears. */}
          {exitHint ||
          (!dialog &&
            !activeModal &&
            !activeToolCall &&
            !mcpApproval.isMcpApprovalDialogOpen &&
            !hooksApproval.isProjectHooksApprovalDialogOpen &&
            !showSuggestions) ? (
            <OpenTuiFooter
              screenReader={props.screenReader}
              config={config}
              settings={settings}
              statusLine={statusLine}
              sessionStats={statusLineState.sessionStats}
              activeWorktree={activeWorktree}
              streaming={Boolean(streaming)}
              approvalMode={currentApprovalMode}
              queueLength={queueLength}
              shellModeActive={shellModeActive}
              exitHint={exitHint}
              vimMode={props.vimMode}
            />
          ) : null}
        </box>
      </box>
    </OpenTuiErrorBoundary>
  );
}
