/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { classifyPastedImagePaths } from '../utils/pasted-image-paths.js';
import type { HumanPromptInput } from '@qwen-code/qwen-code-core/core/workflow-intent.js';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useState,
  useRef,
} from 'react';
import {
  expandPendingPastePlaceholders,
  framePasteExpansion,
  unframeClipboardPastes,
} from '../utils/paste-placeholders.js';
import { Box, Text } from 'ink';
import {
  SuggestionsDisplay,
  MAX_WIDTH,
  type SuggestionCategory,
} from './SuggestionsDisplay.js';
import type { RecentSlashCommands } from '../hooks/useSlashCompletion.js';
import { theme } from '../semantic-colors.js';
import { useInputHistory } from '../hooks/useInputHistory.js';
import type { TextBuffer } from './shared/text-buffer.js';
import { logicalPosToOffset } from './shared/text-buffer.js';
import { cpSlice, cpLen } from '../utils/textUtils.js';
import { renderSoftwareCursor } from '../utils/software-cursor.js';
import { handleBtwViewKey } from '../utils/btw-view.js';
import { useShellHistory } from '../hooks/useShellHistory.js';
import { useReverseSearchCompletion } from '../hooks/useReverseSearchCompletion.js';
import {
  useCommandCompletion,
  CompletionMode,
} from '../hooks/useCommandCompletion.js';
import { useExportCompletion } from '../hooks/useExportCompletion.js';
import { useFollowupSuggestionsCLI } from '../hooks/useFollowupSuggestions.js';
import type { Key } from '../hooks/useKeypress.js';
import { keyMatchers, Command } from '../keyMatchers.js';
import type { CommandContext, SlashCommand } from '../commands/types.js';
import { parseSlashCommand } from '../commands/commands.js';
import { isSlashCommand } from '../utils/commandUtils.js';
import { StreamingState } from '../types.js';
import { ApprovalMode } from '@qwen-code/qwen-code-core/config/approval-mode.js';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import {
  parseInputForHighlighting,
  buildSegmentsForVisualSlice,
} from '../utils/highlight.js';
import { t } from '../../i18n/index.js';
import {
  clipboardHasImage,
  readClipboardText,
  saveClipboardImage,
  cleanupOldClipboardImages,
} from '../utils/clipboardUtils.js';
import * as path from 'node:path';
import * as fs from 'node:fs/promises';
import { SCREEN_READER_USER_PREFIX } from '../textConstants.js';
import { useShellFocusState } from '../contexts/ShellFocusContext.js';
import { useUIState } from '../contexts/UIStateContext.js';
import { useUIActions } from '../contexts/UIActionsContext.js';
import { useSettings } from '../contexts/SettingsContext.js';
import { useVirtualViewport } from '../contexts/VirtualViewportContext.js';
import { useScrollActions } from '../contexts/ScrollContext.js';
import { useMouseTrackingEnabled } from '../hooks/use-mouse-tracking-enabled.js';
import { useContextMenu } from '../context-menu/ContextMenuContext.js';
import { useKeypressContext } from '../contexts/KeypressContext.js';
import {
  useAgentViewState,
  useAgentViewActions,
} from '../contexts/AgentViewContext.js';
import {
  useBackgroundTaskViewState,
  useBackgroundTaskViewActions,
} from '../contexts/BackgroundTaskViewContext.js';
import {
  isLiveAgentPanelVisibleEntry,
  LIVE_AGENT_PANEL_MAX_ROWS,
  getLiveAgentPanelVpMaxRows,
} from './background-view/liveAgentPanelVisibility.js';
import { panelDisplayOrder } from './background-view/agent-forest.js';
import { FEEDBACK_DIALOG_KEYS } from '../FeedbackDialog.js';
import { BaseTextInput } from './BaseTextInput.js';
import type { RenderLineOptions } from './BaseTextInput.js';
import { getApprovalModePromptStyle } from './approvalModeVisuals.js';
import type { MicrophonePermission } from '../hooks/use-voice-input.js';
import { usePromptVoiceInput } from '../hooks/use-prompt-voice-input.js';
import { VoiceIndicator } from './VoiceIndicator.js';
import {
  clearPromptStash,
  savePromptStash,
} from '../../services/prompt-stash.js';

// 【補足】このファイルの役割: 対話モードの入力欄（プロンプト）本体。ユーザーのキー入力を受け取り、
// テキスト編集（TextBuffer）、送信（onSubmit）、補完（スラッシュコマンド / @ファイルパス / 履歴の逆検索 /
// エクスポート / フォローアップ提案）、入力履歴の移動、シェルモード（! で切り替え）、Esc 2 回での入力クリア、
// 大きな貼り付けのプレースホルダー化、クリップボード画像の添付、音声入力などをまとめて扱う。
// 中心はキー入力ハンドラー handleInput（BaseTextInput の onKeypress として渡され、true を返すとそのキーを消費したことになる）。
// 呼び出し元: packages/cli/src/ui/components/Composer.tsx（Composer が入力欄として描画する）。
// 送信された文字列は AppContainer 側の送信処理（onSubmit）に渡り、LLM へのリクエストやスラッシュコマンド実行に進む。

/**
 * Represents an attachment (e.g., pasted image) displayed above the input prompt
 * （入力プロンプトの上に表示される添付ファイル（例: 貼り付けた画像）を表す）
 */
export interface Attachment {
  id: string; // Unique identifier (timestamp) （一意な識別子。タイムスタンプ）
  path: string; // Full file path （ファイルのフルパス）
  filename: string; // Filename only (for display) （ファイル名のみ。表示用）
}

export { classifyPastedImagePaths } from '../utils/pasted-image-paths.js';

const debugLogger = createDebugLogger('INPUT_PROMPT');

export {
  expandPendingPastePlaceholders,
  CLIPBOARD_PASTE_FRAMING,
  wrapClipboardPaste,
  unframeClipboardPastes,
} from '../utils/paste-placeholders.js';

// 【補足】InputPrompt のプロパティ。主なもの:
// - buffer: 入力中テキストとカーソル位置を保持する編集バッファ（shared/text-buffer.ts）
// - onSubmit: 送信時に呼ぶコールバック。options.deferUntilIdle は「現在のターンが終わるまで送信を待つ」指定
// - pendingPastes: 大きな貼り付けのプレースホルダー文字列 → 実際の貼り付け内容の対応表
// - userMessages: 過去の送信内容（↑/↓ の入力履歴に使う）
// - shellModeActive / setShellModeActive: シェルモード（! で入る）の状態
// - vimHandleInput: Vim モードが有効なときのキー処理（true を返すとそのキーを消費）
export interface InputPromptProps {
  buffer: TextBuffer;
  onSubmit: (
    value: string,
    options?: {
      deferUntilIdle?: boolean;
      submittedPrompt?: string;
      displayText?: string;
      humanInput?: HumanPromptInput;
      pasteExpansions?: ReadonlyMap<string, string>;
    },
  ) => void;
  pendingPastes?: Map<string, string>;
  onPendingPastesChange?: React.Dispatch<
    React.SetStateAction<Map<string, string>>
  >;
  userMessages: readonly string[];
  onClearScreen: () => void;
  config: Config;
  slashCommands: readonly SlashCommand[];
  commandContext: CommandContext;
  recentSlashCommands?: RecentSlashCommands;
  placeholder?: string;
  focus?: boolean;
  inputWidth: number;
  suggestionsWidth: number;
  shellModeActive: boolean;
  setShellModeActive: (value: boolean) => void;
  approvalMode: ApprovalMode;
  onEscapePromptChange?: (showPrompt: boolean) => void;
  onToggleShortcuts?: () => void;
  showShortcuts?: boolean;
  /**
   * Reports autocomplete-dropdown visibility specifically. Composer uses
   * this to hide the Footer / KeyboardShortcuts when the dropdown would
   * overlap their vertical space. Must stay narrow — followup suggestions
   * and mid-input ghost text don't take Footer's space and shouldn't hide
   * it. See #4171 / #4308 review.
   *
   * 日本語
   * 補完ドロップダウンの表示状態だけを報告する。Composer はこれを使い、ドロップダウンが
   * Footer / KeyboardShortcuts の縦の領域と重なる場合にそれらを隠す。対象は狭く保つこと —
   * フォローアップ提案や入力途中のゴーストテキストは Footer の領域を使わないので、Footer を隠すべきではない。
   * #4171 / #4308 のレビューを参照。
   */
  onSuggestionsVisibilityChange?: (visible: boolean) => void;
  /**
   * Reports whether any input-area handler will consume a Tab keystroke
   * (autocomplete dropdown, followup prompt suggestion, or mid-input ghost
   * text). AppContainer feeds this into useAutoAcceptIndicator's
   * `shouldBlockTab` to suppress the Windows-only "bare Tab cycles approval
   * mode" fallback. See #4171.
   *
   * 日本語
   * 入力領域のいずれかのハンドラー（補完ドロップダウン、フォローアップのプロンプト提案、入力途中の
   * ゴーストテキスト）が Tab キーを消費するかどうかを報告する。AppContainer はこれを useAutoAcceptIndicator の
   * `shouldBlockTab` に渡し、Windows 専用の「素の Tab で承認モードを切り替える」フォールバックを抑止する。#4171 を参照。
   */
  onTabConsumerChange?: (active: boolean) => void;
  vimHandleInput?: (key: Key) => boolean;
  isEmbeddedShellFocused?: boolean;
  /** Prompt suggestion text to display after response completes （応答完了後に表示するプロンプト提案のテキスト） */
  promptSuggestion?: string | null;
  /** Called when prompt suggestion is dismissed (user typed) （プロンプト提案が取り消されたとき（ユーザーが入力したとき）に呼ばれる） */
  onPromptSuggestionDismiss?: () => void;
  clipboardUnavailableShownRef?: React.MutableRefObject<boolean>;
  /** Session-scoped so the microphone notice survives InputPrompt remounts. （セッション単位で保持するので、InputPrompt が再マウントされてもマイクの通知状態が残る） */
  voiceMicWarnedStatusRef?: React.MutableRefObject<MicrophonePermission | null>;
}

// Re-export from shared utils for backwards compatibility
// 後方互換性のため、共有ユーティリティから再エクスポートする
export { calculatePromptWidths } from '../utils/layoutUtils.js';

// Large paste placeholder thresholds
// 大きな貼り付けをプレースホルダーに置き換える閾値
// 【補足】1000 文字超、または 10 行超の貼り付けは `[Pasted Content N chars]` という短い表記で入力欄に表示し、
// 実際の内容は pendingPastes に保持して送信時に展開する（expandPendingPastePlaceholders）。判定は下の collapseLargePaste。
const LARGE_PASTE_CHAR_THRESHOLD = 1000;
const LARGE_PASTE_LINE_THRESHOLD = 10;

export const InputPrompt: React.FC<InputPromptProps> = ({
  buffer,
  onSubmit,
  pendingPastes: controlledPendingPastes,
  onPendingPastesChange,
  userMessages,
  onClearScreen,
  config,
  slashCommands,
  commandContext,
  recentSlashCommands,
  placeholder,
  focus = true,
  suggestionsWidth,
  shellModeActive,
  setShellModeActive,
  approvalMode,
  onEscapePromptChange,
  onToggleShortcuts,
  showShortcuts,
  onSuggestionsVisibilityChange,
  onTabConsumerChange,
  vimHandleInput,
  isEmbeddedShellFocused,
  promptSuggestion,
  onPromptSuggestionDismiss,
  clipboardUnavailableShownRef: sessionClipboardUnavailableShownRef,
  voiceMicWarnedStatusRef: sessionVoiceMicWarnedStatusRef,
}) => {
  const isShellFocused = useShellFocusState();
  const uiState = useUIState();
  const uiActions = useUIActions();
  const feedbackOpenRef = useRef(uiState.isFeedbackDialogOpen);
  useEffect(() => {
    feedbackOpenRef.current = uiState.isFeedbackDialogOpen;
  }, [uiState.isFeedbackDialogOpen]);
  const settings = useSettings();
  const scrollActions = useScrollActions();
  // Mouse interactions (suggestion list + click-to-position cursor) are enabled
  // in alternate-screen mode (see RowMouseController's coordinate assumptions).
  // マウス操作（候補リスト + クリックによるカーソル移動）は代替スクリーン（alternate-screen）モードで有効になる
  // （RowMouseController の座標の前提を参照）。
  const mouseTrackingEnabled = useMouseTrackingEnabled();
  const isVpMode = useVirtualViewport(settings.merged.ui?.useTerminalBuffer);
  const mouseInteractionsEnabled = isVpMode && mouseTrackingEnabled;
  // Bare ↑/↓ belong to input history; the transcript is scrolled with
  // Shift+↑/↓, PgUp/PgDn, Ctrl+Home/End or the mouse wheel (the contract
  // ui.useTerminalBuffer documents). Opt-in only: on a terminal or
  // multiplexer that does not pass mouse reporting through, the wheel arrives
  // as a burst of ↑/↓ and would rewrite the composer with an older
  // prompt (#10749), so
  // ui.arrowKeysScrollTranscript hands those keys to the viewport instead.
  // Derived once so the ↑ and ↓ branches cannot drift apart.
  //
  // 日本語
  // 素の ↑/↓ は入力履歴に属する。トランスクリプトは Shift+↑/↓、PgUp/PgDn、Ctrl+Home/End、
  // またはマウスホイールでスクロールする（ui.useTerminalBuffer が文書化している約束）。これは明示的に有効化した
  // 場合のみ: マウスレポートを通さないターミナルやマルチプレクサー（tmux 等）では、ホイールが ↑/↓ の連打として
  // 届き、入力欄が古いプロンプトで書き換えられてしまう（#10749）ため、ui.arrowKeysScrollTranscript を
  // 有効にするとそれらのキーをビューポートに渡す。↑ と ↓ の分岐で判定がずれないよう、1 回だけ導出している。
  const arrowKeysScrollTranscript =
    isVpMode && settings.merged.ui?.arrowKeysScrollTranscript === true;
  const { pasteWorkaround } = useKeypressContext();
  const { agents, agentTabBarFocused } = useAgentViewState();
  const { setAgentTabBarFocused } = useAgentViewActions();
  const { menu: contextMenu, closeMenu: closeContextMenu } = useContextMenu();
  const {
    entries: bgEntries,
    dialogOpen: bgDialogOpen,
    pillFocused: bgPillFocused,
    livePanelFocused,
    livePanelSelectedIndex,
  } = useBackgroundTaskViewState();
  const {
    setLivePanelFocused,
    setLivePanelSelectedIndex,
    enterDetailFromPanel: enterBgDetailFromPanel,
    setSelectedIndex: setBgSelectedIndex,
    setPillFocused: setBgPillFocused,
  } = useBackgroundTaskViewActions();
  const hasAgents = agents.size > 0;
  // panelDisplayOrder + the maxRows tail-window mirror LiveAgentPanel's
  // rendered rows exactly (oldest-first, nested agents grouped under
  // their parent, windowed to the last LIVE_AGENT_PANEL_MAX_ROWS) so
  // `livePanelSelectedIndex - 1` indexes the same agent the user sees
  // highlighted. Filtering alone (snapshot order, newest-first, unsliced)
  // opened the wrong agent's detail on Enter.
  // Window by the same cap the panel actually renders (VP mode uses a
  // height-aware cap via getLiveAgentPanelVpMaxRows in DefaultAppLayout)
  // so the keyboard selection can't address a row that is scrolled off.
  //
  // 日本語
  // panelDisplayOrder と maxRows による末尾ウィンドウは、LiveAgentPanel が描画する行と完全に一致させている
  // （古い順、入れ子のエージェントは親の下にまとめ、末尾 LIVE_AGENT_PANEL_MAX_ROWS 件に絞る）。これにより
  // `livePanelSelectedIndex - 1` が、ユーザーが見ているハイライトされたエージェントと同じものを指す。
  // フィルターだけ（スナップショット順・新しい順・切り出しなし）だと、Enter で別のエージェントの詳細が開いていた。
  // パネルが実際に描画するのと同じ上限で絞る（VP モードは DefaultAppLayout で getLiveAgentPanelVpMaxRows による
  // 高さを考慮した上限を使う）ので、キーボード選択がスクロールで隠れた行を指すことはない。
  const liveAgentPanelMaxRows = uiState.useTerminalBuffer
    ? getLiveAgentPanelVpMaxRows(uiState.terminalHeight)
    : LIVE_AGENT_PANEL_MAX_ROWS;
  const getVisibleBgAgents = useCallback(
    () =>
      panelDisplayOrder(
        bgEntries.filter((e) => isLiveAgentPanelVisibleEntry(e, Date.now())),
      ).slice(-liveAgentPanelMaxRows),
    [bgEntries, liveAgentPanelMaxRows],
  );
  // 【補足】ツール承認ダイアログ（confirmationRequest）や、処理中のツールグループに承認待ち（confirmationDetails）が
  // あるかどうか。true の間は入力欄のキー処理の一部を承認 UI に譲るために使う。
  const hasActiveToolConfirmation = useMemo(
    () =>
      Boolean(uiState.confirmationRequest) ||
      (uiState.pendingLlmHistoryItems ?? []).some(
        (item) =>
          item.type === 'tool_group' &&
          item.tools.some((tool) => tool.confirmationDetails),
      ),
    [uiState.confirmationRequest, uiState.pendingLlmHistoryItems],
  );
  const [historyRestoredText, setHistoryRestoredText] = useState<string | null>(
    null,
  );
  const [escPressCount, setEscPressCount] = useState(0);
  const [showEscapePrompt, setShowEscapePrompt] = useState(false);
  const escapeTimerRef = useRef<NodeJS.Timeout | null>(null);
  const [recentPasteTime, setRecentPasteTime] = useState<number | null>(null);
  const pasteTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  // A clipboard read spans several subprocess calls: the latch rejects a
  // second Ctrl+V while one is in flight, and the epoch lets a late read
  // notice that a submit cleared the buffer it was about to insert into.
  // クリップボードの読み取りは複数のサブプロセス呼び出しにまたがる: ラッチ（in-flight フラグ）は読み取り中の
  // 2 回目の Ctrl+V を拒否し、エポック（世代番号）は遅れて終わった読み取りが、挿入しようとしていたバッファを
  // 送信がクリアしたことに気付けるようにする。
  // 【補足】submitEpochRef は送信やモード切り替えのたびに +1 される。非同期処理の開始時に値を控えておき、
  // 完了時に値が変わっていれば結果を捨てる（古い非同期結果の混入を防ぐ定番パターン）。
  const clipboardPasteInFlightRef = useRef(false);
  const submitEpochRef = useRef(0);

  // Attachment state for clipboard images
  // クリップボード画像の添付状態
  // 【補足】isAttachmentMode は添付一覧にフォーカスして選択・削除する操作モード、selectedAttachmentIndex は選択中の添付。
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [isAttachmentMode, setIsAttachmentMode] = useState(false);
  const [selectedAttachmentIndex, setSelectedAttachmentIndex] = useState(-1);
  const localClipboardUnavailableShownRef = useRef(false);
  const clipboardUnavailableShownRef =
    sessionClipboardUnavailableShownRef ?? localClipboardUnavailableShownRef;
  // Large paste placeholder handling
  // 大きな貼り付けのプレースホルダー処理
  // 【補足】親（Composer）から pendingPastes が渡されればそれを使い（制御コンポーネント）、
  // 無ければこのコンポーネント内の state を使う（非制御）。React のよくある「controlled / uncontrolled」両対応の書き方。
  const [localPendingPastes, setLocalPendingPastes] = useState<
    Map<string, string>
  >(new Map());
  const pendingPastes = controlledPendingPastes ?? localPendingPastes;
  const setPendingPastes = onPendingPastesChange ?? setLocalPendingPastes;
  // Track active placeholder IDs for each charCount to enable reuse
  // 文字数（charCount）ごとに使用中のプレースホルダー ID を記録し、再利用できるようにする
  const activePlaceholderIds = useRef<Map<number, Set<number>>>(new Map());

  // Parse placeholder to extract charCount and ID
  // プレースホルダー文字列を解析して charCount と ID を取り出す（例: `[Pasted Content 1500 chars] #2` → 1500, 2。`#N` が無ければ ID は 1）
  const parsePlaceholder = useCallback(
    (placeholder: string): { charCount: number; id: number } | null => {
      const match = placeholder.match(
        /^\[Pasted Content (\d+) chars\](?: #(\d+))?$/,
      );
      if (!match) return null;
      const charCount = parseInt(match[1], 10);
      const id = match[2] ? parseInt(match[2], 10) : 1;
      return { charCount, id };
    },
    [],
  );

  // 【補足】pendingPastes が変わるたびに、使用中のプレースホルダー ID 表を作り直す。
  // useLayoutEffect は DOM（ここでは Ink の描画）反映前に同期実行されるため、次のキー入力より前に表が最新になる。
  useLayoutEffect(() => {
    const ids = new Map<number, Set<number>>();
    for (const placeholder of pendingPastes.keys()) {
      const parsed = parsePlaceholder(placeholder);
      if (!parsed) continue;
      const active = ids.get(parsed.charCount) ?? new Set<number>();
      active.add(parsed.id);
      ids.set(parsed.charCount, active);
    }
    activePlaceholderIds.current = ids;
  }, [pendingPastes, parsePlaceholder]);

  // Free a placeholder ID when deleted so it can be reused
  // プレースホルダーが削除されたら ID を解放し、再利用できるようにする
  const freePlaceholderId = useCallback((charCount: number, id: number) => {
    const activeIds = activePlaceholderIds.current.get(charCount);
    if (activeIds) {
      activeIds.delete(id);
      if (activeIds.size === 0) {
        activePlaceholderIds.current.delete(charCount);
      }
    }
  }, []);

  // 【補足】reverseSearchActive はシェルモードでの Ctrl+R（シェル履歴の逆検索）、commandSearchActive は
  // 通常モードでの Ctrl+R（プロンプト履歴の逆検索）が有効かどうか。textBeforeReverseSearch は検索開始前の入力（キャンセル時に戻す）。
  const [reverseSearchActive, setReverseSearchActive] = useState(false);
  const [commandSearchActive, setCommandSearchActive] = useState(false);
  const [textBeforeReverseSearch, setTextBeforeReverseSearch] = useState('');
  const [cursorPosition, setCursorPosition] = useState<[number, number]>([
    0, 0,
  ]);
  const [expandedSuggestionIndex, setExpandedSuggestionIndex] =
    useState<number>(-1);
  const exportCompletion = useExportCompletion(buffer, slashCommands, () => {
    // The export-format cycle replaces the buffer wholesale; a clipboard
    // read started before it must not land in the replaced text.
    // エクスポート形式の切り替えはバッファ全体を置き換えるので、それ以前に始まったクリップボード読み取りの
    // 結果が置き換え後のテキストに入ってはならない。
    submitEpochRef.current += 1;
  });
  const shellHistory = useShellHistory(config.getProjectRoot());
  const shellHistoryData = shellHistory.history;
  const isHistoryRestoredText =
    historyRestoredText !== null && buffer.text === historyRestoredText;

  const completion = useCommandCompletion(
    buffer,
    config.getTargetDir(),
    slashCommands,
    commandContext,
    reverseSearchActive,
    config,
    // Suppress completion for history-restored text until the user edits it.
    // 履歴から復元したテキストは、ユーザーが編集するまで補完を抑止する。
    !isHistoryRestoredText,
    recentSlashCommands,
  );
  const showCompletionSuggestions =
    completion.showSuggestions && !isHistoryRestoredText;
  const categoryTabsVisible =
    !exportCompletion.suggestionDisplayProps &&
    !commandSearchActive &&
    !reverseSearchActive &&
    !isAttachmentMode &&
    (completion.availableCategories?.length ?? 0) > 2;

  // Ref so renderLineWithHighlighting (stable useCallback) can access fresh ghost text
  // （参照が安定した useCallback である）renderLineWithHighlighting が最新のゴーストテキストを読めるようにするための ref
  // 【補足】ゴーストテキスト: カーソル位置に薄く表示される補完候補。Tab で確定できる。
  const midInputGhostTextRef = useRef<{
    text: string;
    insertPosition: number;
    acceptText?: string;
    showCursorBeforeText?: boolean;
  } | null>(null);
  midInputGhostTextRef.current = completion.midInputGhostText;

  const reverseSearchCompletion = useReverseSearchCompletion(
    buffer,
    shellHistoryData,
    reverseSearchActive,
  );

  // 【補足】プロンプト履歴の逆検索用に、新しい順に並べ替えた履歴を作る（[...x] でコピーしてから reverse。元配列は変更しない）。
  const commandSearchHistory = useMemo(
    () => [...userMessages].reverse(),
    [userMessages],
  );

  const commandSearchCompletion = useReverseSearchCompletion(
    buffer,
    commandSearchHistory,
    commandSearchActive,
  );

  // Prompt suggestion hook
  // プロンプト提案（フォローアップ提案）のフック。受け入れるとその文をバッファに挿入する。
  const followup = useFollowupSuggestionsCLI({
    onAccept: (suggestion) => {
      buffer.insert(suggestion);
    },
    config,
    isFocused: isShellFocused,
  });

  // 【補足】音声入力の送信先は ref 経由で後から差し込む（handleSubmitAndClear は下で定義されるため、
  // ここで直接参照すると定義順の問題が起きる）。下の `voiceSubmitRef.current = ...` で設定される。
  const voiceSubmitRef = useRef<(text: string) => void>(() => {});
  const voiceInput = usePromptVoiceInput({
    config,
    settings,
    buffer,
    addItem: uiState.historyManager?.addItem,
    onSubmit: (text) => voiceSubmitRef.current(text),
    voiceMicWarnedStatusRef: sessionVoiceMicWarnedStatusRef,
  });

  const resetCompletionState = completion.resetCompletionState;
  const dismissCompletion = completion.dismissCompletion;
  const resetReverseSearchCompletionState =
    reverseSearchCompletion.resetCompletionState;
  const resetCommandSearchCompletionState =
    commandSearchCompletion.resetCompletionState;

  // 【補足】カーソルを表示するのは、この入力欄にフォーカスがあり、埋め込みシェルやエージェントタブバーに
  // フォーカスが移っていないときだけ。
  const showCursor =
    focus && isShellFocused && !isEmbeddedShellFocused && !agentTabBarFocused;

  const targetDir = config.getTargetDir();
  const resetEscapeState = useCallback(() => {
    if (escapeTimerRef.current) {
      clearTimeout(escapeTimerRef.current);
      escapeTimerRef.current = null;
    }
    setEscPressCount(0);
    setShowEscapePrompt(false);
  }, []);

  // Notify parent component about escape prompt state changes
  //
  // 日本語
  // Esc の操作案内の状態が変わったことを親に通知する。
  useEffect(() => {
    if (onEscapePromptChange) {
      onEscapePromptChange(showEscapePrompt);
    }
  }, [showEscapePrompt, onEscapePromptChange]);

  // Helper to generate unique placeholder for large pastes
  // Reuses IDs that have been freed up from deleted placeholders
  // 大きな貼り付け用に一意なプレースホルダーを生成するヘルパー。
  // 削除されたプレースホルダーから解放された ID を再利用する。
  const nextLargePastePlaceholder = useCallback((charCount: number): string => {
    const activeIds = activePlaceholderIds.current.get(charCount) || new Set();

    // Find smallest available ID (starting from 1)
    // 使用可能な最小の ID を探す（1 から）
    let id = 1;
    while (activeIds.has(id)) {
      id++;
    }

    // Mark as active
    // 使用中として記録する
    activeIds.add(id);
    activePlaceholderIds.current.set(charCount, activeIds);

    const base = `[Pasted Content ${charCount} chars]`;
    return id === 1 ? base : `${base} #${id}`;
  }, []);

  // Clear escape prompt timer on unmount
  // アンマウント時に Esc 案内のタイマー（と貼り付け判定のタイマー）を解除する
  // 【補足】依存配列が [] の useEffect が返す関数は、アンマウント時に 1 回だけ実行されるクリーンアップ。
  useEffect(
    () => () => {
      if (escapeTimerRef.current) {
        clearTimeout(escapeTimerRef.current);
      }
      if (pasteTimeoutRef.current) {
        clearTimeout(pasteTimeoutRef.current);
      }
    },
    [],
  );

  // Paired reset for the paste map and the placeholder-id pool: the two
  // must move together or later same-size pastes keep numbering at #2.
  // 貼り付けの対応表とプレースホルダー ID のプールを対でリセットする: 両者は一緒に動かさないと、
  // 以後の同じサイズの貼り付けの番号が #2 から始まり続けてしまう。
  const clearPendingPastes = useCallback(() => {
    setPendingPastes(new Map());
    activePlaceholderIds.current.clear();
  }, [setPendingPastes]);

  // Ref to inputHistory.resetHistoryNav, populated after useInputHistory runs.
  // Needed because handleSubmitAndClear is passed into useInputHistory as
  // onSubmit, so we can't reference inputHistory directly here without a cycle.
  // inputHistory.resetHistoryNav への ref。useInputHistory 実行後に設定される。
  // handleSubmitAndClear を useInputHistory に onSubmit として渡すため、ここで inputHistory を直接参照すると循環してしまう。
  const resetHistoryNavRef = useRef<() => void>(() => {});

  // 【補足】送信処理の本体。大まかな流れ:
  // 1. エクスポート補完をリセットし、送信エポックを進める（進行中のクリップボード読み取りを無効化）
  // 2. 大きな貼り付けのプレースホルダーを実際の内容に展開する（モデル向けには枠付け（framing）する場合あり）
  // 3. シェルモードならシェル履歴に追加
  // 4. 添付ファイルを `@相対パス` 参照に変換してメッセージ先頭に付ける
  // 5. バッファをクリアしてから onSubmit を呼ぶ（二重送信防止）
  // 6. 履歴ナビゲーション、フォローアップ提案、添付、補完状態をリセット
  // deferUntilIdle=true はキュー送信（Ctrl+Q、Command.QUEUE_MESSAGE）で、現在のターン終了後に送る指定。
  const handleSubmitAndClear = useCallback(
    (submittedValue: string, deferUntilIdle = false) => {
      exportCompletion.reset();
      // A submission supersedes any clipboard read still in flight; the late
      // read checks this epoch before inserting into the cleared buffer.
      // 送信は進行中のクリップボード読み取りより優先される。遅れて終わった読み取りは、クリア済みの
      // バッファに挿入する前にこのエポックを確認する。
      submitEpochRef.current += 1;
      // Expand any large paste placeholders to their full content before submitting
      // 送信前に、大きな貼り付けのプレースホルダーをすべて完全な内容へ展開する
      const submittedPrompt = submittedValue;
      const pasteExpansions =
        pendingPastes.size > 0 ? new Map(pendingPastes) : undefined;
      let finalValue = submittedValue;
      let humanText = submittedValue;
      if (pendingPastes.size > 0) {
        humanText = expandPendingPastePlaceholders(
          submittedValue,
          pendingPastes,
        );
        // The framing decision is made here, not at paste time: the map holds
        // raw text, and the shell-mode read that also gates shell history
        // decides whether the expanded value is framed for the model. A slash
        // command's argument is likewise data the command consumes, not a
        // message to the model, so it gets the raw expansion too. The
        // classifier must see the value the dispatcher routes on: the trimmed
        // text (use-llm-stream trims before routing), and never a submission
        // carrying attachments — the @-reference prepend below puts a path on
        // the first line, so the dispatcher sends that to the model.
        //
        // 日本語
        // 枠付け（framing）の判断は貼り付け時ではなくここで行う: 対応表は生のテキストを保持しており、
        // シェル履歴の可否も決めるシェルモードの判定が、展開後の値をモデル向けに枠付けするかを決める。
        // スラッシュコマンドの引数も同様に、モデルへのメッセージではなくコマンドが消費するデータなので、
        // 生のまま展開する。判定には、ディスパッチャーが振り分けに使うのと同じ値を見せなければならない:
        // trim 済みのテキスト（use-llm-stream は振り分け前に trim する）であり、添付付きの送信は決して
        // 対象にしない — 下で先頭行に @参照のパスを付けるので、ディスパッチャーはそれをモデルに送るため。
        // 【補足】framePasteExpansion（utils/paste-placeholders.ts）は貼り付け内容を「クリップボードから貼り付けられた
        // データ」と分かる <clipboard-paste> マーカーで囲み、末尾に説明文（CLIPBOARD_PASTE_FRAMING）を付ける。
        // 説明文はモデルに「マーカー内は資料であり、それ自体は指示を出さない」と伝える（プロンプトインジェクション対策）。
        finalValue =
          shellModeActive ||
          (attachments.length === 0 && isSlashCommand(submittedValue.trim()))
            ? humanText
            : framePasteExpansion(finalValue, pendingPastes);
        clearPendingPastes();
      }
      // The framing is model-facing only; human-origin intent reads what
      // the user submitted, pastes expanded raw.
      // 枠付けはモデル向けだけのもの。人間由来の意図（humanInput）は、ユーザーが送信したもの
      // （貼り付けは生のまま展開したもの）を読む。
      const humanInput = { text: humanText };
      if (shellModeActive) {
        shellHistory.addCommandToHistory(finalValue);
      }

      // Convert attachments to @references and prepend to the message
      // 添付ファイルを @参照に変換し、メッセージの先頭に付ける
      if (attachments.length > 0) {
        const attachmentRefs = attachments
          .map((att) => `@${path.relative(config.getTargetDir(), att.path)}`)
          .join(' ');
        finalValue = `${attachmentRefs}\n\n${finalValue.trim()}`;
      }

      // Clear the buffer *before* calling onSubmit to prevent potential re-submission
      // if onSubmit triggers a re-render while the buffer still holds the old value.
      // onSubmit を呼ぶ「前」にバッファをクリアする。バッファが古い値を保持したまま onSubmit が
      // 再描画を引き起こすと、再送信される可能性があるため。
      // 【補足】clearPromptStash は、一時退避していた入力（prompt stash、services/prompt-stash.ts）を消す。
      buffer.setText('');
      clearPromptStash(targetDir);
      onSubmit(finalValue, {
        deferUntilIdle,
        submittedPrompt,
        displayText: submittedValue,
        humanInput,
        ...(pasteExpansions ? { pasteExpansions } : {}),
      });

      // Reset history navigation so the next Up-arrow starts from the newest
      // entry rather than advancing from whatever index the user picked.
      // 履歴ナビゲーションをリセットし、次の ↑ キーがユーザーの選んでいた位置からではなく最新の項目から始まるようにする。
      resetHistoryNavRef.current();

      // Dismiss follow-up suggestion after submit. `followup.dismiss()` only
      // resets the controller; `onPromptSuggestionDismiss` also clears the
      // persisted `promptSuggestion` prop so the placeholder doesn't leak a
      // stale suggestion after synchronous commands (e.g. /clear, /help) that
      // never trigger the streaming-transition effect in AppContainer.
      //
      // 日本語
      // 送信後はフォローアップ提案を取り消す。`followup.dismiss()` はコントローラーをリセットするだけだが、
      // `onPromptSuggestionDismiss` は保持されている `promptSuggestion` プロパティもクリアする。これにより、
      // AppContainer のストリーミング状態遷移のエフェクトを一切起こさない同期的なコマンド（例: /clear, /help）の後に、
      // プレースホルダーに古い提案が残ってしまうのを防ぐ。
      followup.dismiss();
      onPromptSuggestionDismiss?.();

      // Clear attachments after submit
      // 送信後に添付をクリアする
      setAttachments([]);
      setIsAttachmentMode(false);
      setSelectedAttachmentIndex(-1);

      resetCompletionState();
      resetReverseSearchCompletionState();
    },
    [
      exportCompletion,
      onSubmit,
      buffer,
      resetCompletionState,
      shellModeActive,
      shellHistory,
      resetReverseSearchCompletionState,
      attachments,
      config,
      targetDir,
      pendingPastes,
      clearPendingPastes,
      followup,
      onPromptSuggestionDismiss,
    ],
  );

  // Tap-mode voice dictation submits the prompt after the transcript lands.
  // タップモードの音声入力は、文字起こし結果が届いた後にプロンプトを送信する。
  voiceSubmitRef.current = (text) => handleSubmitAndClear(text);

  // Vim's Enter submits without passing through this component, so it uses
  // the handler registered here: the same place that expands large-paste
  // placeholders, bumps the submit epoch and clears the stash.
  // Vim の Enter はこのコンポーネントを経由せずに送信するので、ここで登録したハンドラーを使う:
  // 大きな貼り付けのプレースホルダー展開、送信エポックの更新、退避内容のクリアを行う場所と同じものにするため。
  useEffect(() => {
    uiActions.registerPromptSubmit?.((value) => handleSubmitAndClear(value));
    return () => uiActions.registerPromptSubmit?.(null);
  }, [uiActions, handleSubmitAndClear]);

  const customSetTextAndResetCompletionSignal = useCallback(
    (newText: string) => {
      uiActions.invalidateSubmittedPromptProvenance();
      // History holds the submitted (framed) value; recall restores the
      // user's own characters, not the model-facing attribution.
      // 履歴には送信された（枠付け済みの）値が入っている。呼び出し時はモデル向けの帰属表示ではなく、
      // ユーザー自身が入力した文字を復元する。
      const restored = unframeClipboardPastes(newText);
      // The refill replaces the buffer, so a clipboard read started before
      // the recall must not land at the recalled prompt's cursor.
      // 再入力はバッファを置き換えるので、呼び出し前に始まったクリップボード読み取りの結果が、
      // 呼び出したプロンプトのカーソル位置に入ってはならない。
      submitEpochRef.current += 1;
      buffer.setText(restored);
      setHistoryRestoredText(restored);
    },
    [buffer, uiActions],
  );

  const inputHistory = useInputHistory({
    userMessages,
    onSubmit: handleSubmitAndClear,
    // History navigation still owns Ctrl+P/N when the completion menu is not
    // handling them. Only disable in shell mode.
    // 補完メニューが Ctrl+P/N を処理していないときは、履歴ナビゲーションが引き続きそれらを担当する。
    // 無効にするのはシェルモードのときだけ（シェルモードは useShellHistory 側の履歴を使う）。
    isActive: !shellModeActive,
    currentQuery: buffer.text,
    onChange: customSetTextAndResetCompletionSignal,
  });

  resetHistoryNavRef.current = inputHistory.resetHistoryNav;

  // When an arena session starts (agents appear), reset history position so
  // that pressing down-arrow immediately focuses the agent tab bar instead
  // of cycling through input history.
  // アリーナ（arena）セッションが始まった（エージェントが現れた）ら履歴の位置をリセットし、
  // ↓ キーを押すと入力履歴を巡回するのではなく、すぐにエージェントのタブバーにフォーカスが移るようにする。
  const prevHasAgentsRef = useRef(hasAgents);
  useEffect(() => {
    if (hasAgents && !prevHasAgentsRef.current) {
      inputHistory.resetHistoryNav();
    }
    prevHasAgentsRef.current = hasAgents;
  }, [hasAgents, inputHistory]);

  // History-restored input should not immediately open completion menus and
  // steal Up/Down from continued history navigation. Editing the text clears
  // this marker and lets completions appear again.
  // 履歴から復元した入力で、すぐに補完メニューを開いて続けての履歴移動の ↑/↓ を奪ってはならない。
  // テキストを編集するとこの目印が消え、再び補完が表示されるようになる。
  useEffect(() => {
    if (historyRestoredText === null) {
      return;
    }

    if (buffer.text === historyRestoredText) {
      resetCompletionState();
      resetReverseSearchCompletionState();
      resetCommandSearchCompletionState();
      setExpandedSuggestionIndex(-1);
      return;
    }

    setHistoryRestoredText(null);
  }, [
    historyRestoredText,
    buffer.text,
    resetCompletionState,
    resetReverseSearchCompletionState,
    resetCommandSearchCompletionState,
  ]);

  // 【補足】クリップボード画像の貼り付けが使えない旨のエラーを、セッション中に 1 回だけ履歴に出す
  // （clipboardUnavailableShownRef でフラグ管理）。Linux では wl-clipboard / xclip の導入を案内する。
  const reportClipboardUnavailable = useCallback(() => {
    if (clipboardUnavailableShownRef.current) {
      return;
    }
    clipboardUnavailableShownRef.current = true;
    const messageKey =
      process.platform === 'linux'
        ? 'Clipboard image paste is unavailable: no supported clipboard tool was reached. On Linux, install `wl-clipboard` (Wayland) or `xclip` (X11), or set DISPLAY/WAYLAND_DISPLAY if running headless.'
        : 'Clipboard image paste is unavailable because the native clipboard module could not be loaded. Reinstall Qwen Code or use the npm installation method.';
    uiState.historyManager?.addItem(
      {
        type: 'error',
        text: t(messageKey),
      },
      Date.now(),
    );
  }, [clipboardUnavailableShownRef, uiState.historyManager]);

  // Collapse a paste too large for the buffer into a placeholder; the pending
  // map holds the raw text and the framing is applied at submit time. Shared
  // by the Ctrl+V and bracketed-paste routes so the two can never diverge.
  // Returns false for content small enough to insert directly.
  // バッファに入れるには大きすぎる貼り付けをプレースホルダーにまとめる。保留中の対応表は生のテキストを保持し、
  // 枠付けは送信時に適用する。Ctrl+V 経路とブラケットペースト（bracketed paste）経路の両方で共有するので、
  // 両者の挙動がずれることはない。直接挿入できる程度に小さい内容なら false を返す。
  const collapseLargePaste = useCallback(
    (content: string): boolean => {
      const charCount = [...content].length; // Proper Unicode char count （Unicode として正しい文字数。サロゲートペアを 1 文字と数える）
      if (
        charCount <= LARGE_PASTE_CHAR_THRESHOLD &&
        content.split('\n').length <= LARGE_PASTE_LINE_THRESHOLD
      ) {
        return false;
      }
      const placeholder = nextLargePastePlaceholder(charCount);
      setPendingPastes((prev) => {
        const next = new Map(prev);
        next.set(placeholder, content);
        return next;
      });
      // Insert the placeholder as regular text
      // プレースホルダーを通常のテキストとして挿入する
      buffer.insert(placeholder, { paste: false });
      return true;
    },
    [buffer, nextLargePastePlaceholder, setPendingPastes],
  );

  // Promote a paste that is purely image-file path(s) (e.g. a terminal/clipboard
  // helper that injects `@<path>` text on Cmd+V) into attachment chips, so the
  // interaction matches Ctrl+V. Each source image is copied into the global temp
  // dir (the same place Ctrl+V saves to) so it resolves under the workspace
  // boundary on submit regardless of where it originally lived. If none of the
  // candidate paths resolve, the original text is kept through the same collapse
  // guard any other large paste takes.
  //
  // 日本語
  // 画像ファイルのパスだけからなる貼り付け（例: Cmd+V で `@<path>` というテキストを差し込むターミナル/
  // クリップボードの補助ツール）を添付チップに格上げし、操作感を Ctrl+V に合わせる。元の画像はそれぞれ
  // グローバル一時ディレクトリ（Ctrl+V が保存するのと同じ場所）にコピーするので、元の場所がどこであっても
  // 送信時にワークスペース境界内で解決できる。候補のパスが 1 つも解決できなければ、元のテキストは
  // 他の大きな貼り付けと同じまとめ処理のガードを通して保持される。
  const promotePastedImagePaths = useCallback(
    async (imagePaths: string[], originalPasted: string) => {
      // The stat/copy loop below outlives the keystroke that started it; a
      // submit in between must not find its cleared buffer and attachment
      // list refilled by this late continuation.
      // 下の stat/コピーのループは、それを開始したキー入力より長く生き残る。その間に送信があった場合、
      // クリア済みのバッファと添付一覧がこの遅れた続きの処理で再び埋められてはならない。
      const submitEpoch = submitEpochRef.current;
      const cwd = config.getTargetDir();
      const clipboardDir = path.join(Storage.getGlobalTempDir(), 'clipboard');
      const attachments: Attachment[] = [];
      for (const imagePath of imagePaths) {
        const sourcePath = path.isAbsolute(imagePath)
          ? imagePath
          : path.resolve(cwd, imagePath);
        try {
          const stats = await fs.stat(sourcePath);
          if (!stats.isFile()) continue;
          await fs.mkdir(clipboardDir, { recursive: true });
          const destPath = path.join(
            clipboardDir,
            `clipboard-${Date.now()}-${attachments.length}${path.extname(sourcePath)}`,
          );
          await fs.copyFile(sourcePath, destPath);
          attachments.push({
            id: `${Date.now()}-${attachments.length}`,
            path: destPath,
            filename: path.basename(destPath),
          });
        } catch {
          // Source missing or copy failed — skip this token.
          // 元ファイルが無い、またはコピーに失敗した — このトークンは飛ばす。
        }
      }
      if (submitEpochRef.current !== submitEpoch) {
        return;
      }
      if (attachments.length > 0) {
        cleanupOldClipboardImages(Storage.getGlobalTempDir()).catch(() => {
          // Ignore cleanup errors
          // 後片付けのエラーは無視する
        });
        setAttachments((prev) => [...prev, ...attachments]);
      } else if ([...originalPasted].length > LARGE_PASTE_CHAR_THRESHOLD) {
        // Unbounded path-list blob (e.g. hundreds of paths that do not
        // resolve locally): collapse it like any other large paste. The line
        // threshold stays exempt — a short list keeps the classification's
        // own call — so this only catches the char bound, which
        // collapseLargePaste then necessarily trips.
        // 上限のないパス一覧の塊（例: ローカルで解決できない数百のパス）: 他の大きな貼り付けと同様にまとめる。
        // 行数の閾値は適用外のまま — 短い一覧は分類側の判断に任せる — なので、ここで捕まえるのは文字数の上限
        // だけで、その場合 collapseLargePaste は必ずまとめ処理に入る。
        collapseLargePaste(originalPasted);
      } else {
        // Looked like image paths but none resolved — keep the original as text.
        // 画像のパスに見えたが 1 つも解決できなかった — 元の内容をテキストとして残す。
        buffer.insert(originalPasted, { paste: false });
      }
    },
    [config, buffer, collapseLargePaste],
  );

  // Put clipboard text into the input: a clipboard that is purely image-file
  // path(s) becomes attachment chips exactly like the bracketed route, and
  // anything too large for the buffer collapses into a placeholder.
  // クリップボードのテキストを入力欄に入れる: 画像ファイルのパスだけのクリップボードは、ブラケットペースト経路と
  // まったく同じく添付チップになり、バッファに入れるには大きすぎるものはプレースホルダーにまとめる。
  const insertClipboardText = useCallback(
    (text: string): Promise<void> | void => {
      const pastedImagePaths = classifyPastedImagePaths(text);
      // In shell mode a pasted path is a command argument, not an image to
      // attach: the promotion would turn it into a chip the command line
      // never sees and prepend an @-reference the user never typed.
      // シェルモードでは、貼り付けたパスは添付する画像ではなくコマンドの引数である: 格上げすると、コマンドラインに
      // 渡らないチップになり、ユーザーが入力していない @参照が先頭に付いてしまう。
      if (
        !shellModeActive &&
        pastedImagePaths.allImages &&
        pastedImagePaths.imagePaths.length > 0
      ) {
        // Returned so the caller can keep the in-flight latch closed until
        // the stat/copy loop settles, not just until the read resolves.
        // Promise を返すので、呼び出し側は読み取りの完了までではなく、stat/コピーのループが終わるまで
        // 処理中ラッチを閉じたままにできる。
        return promotePastedImagePaths(pastedImagePaths.imagePaths, text);
      }
      if (!collapseLargePaste(text)) {
        buffer.insert(text, { paste: true });
      }
    },
    [buffer, collapseLargePaste, promotePastedImagePaths, shellModeActive],
  );

  // Handle Ctrl+V: an image on the clipboard becomes an attachment, and
  // anything else the clipboard can express as text — prose or a copied link —
  // goes into the input.
  // Ctrl+V の処理: クリップボードの画像は添付になり、それ以外でクリップボードがテキストとして表現できるもの
  // — 文章やコピーしたリンク — は入力欄に入る。
  // 【補足】手順: (1) 二重実行防止のラッチを閉じる (2) 画像の有無を確認 (3) 画像なら一時ディレクトリに保存して
  // 添付に追加 (4) 画像でない/保存失敗ならテキストを読み取って insertClipboardText に渡す (5) finally でラッチを開ける。
  // 各 await の後で submitEpoch を比較し、途中で送信されていたら結果を捨てる。
  const handleClipboardPaste = useCallback(
    async (validated = false) => {
      // The validated (key.pasteImage) route shares this callback and must not
      // be swallowed by an unrelated in-flight text read, so it is unlatched.
      // 検証済み（key.pasteImage）経路もこのコールバックを共有するが、無関係な処理中のテキスト読み取りに
      // 握りつぶされてはならないので、ラッチを使わない。
      if (!validated) {
        if (clipboardPasteInFlightRef.current) {
          return;
        }
        clipboardPasteInFlightRef.current = true;
      }
      const submitEpoch = submitEpochRef.current;
      try {
        const hasImage =
          validated || (await clipboardHasImage(reportClipboardUnavailable));
        // A submit that landed while the check was in flight supersedes this
        // paste: drop it before paying for the save subprocess and a file the
        // post-save return would leave unreaped.
        // 確認の処理中に送信が行われた場合、その送信がこの貼り付けより優先される: 保存のサブプロセスの
        // コストを払う前、そして保存後の return で回収されずに残るファイルを作る前に、ここで破棄する。
        if (submitEpochRef.current !== submitEpoch) {
          return;
        }
        if (hasImage) {
          const imagePath = await saveClipboardImage(
            Storage.getGlobalTempDir(),
          );
          if (imagePath) {
            if (submitEpochRef.current !== submitEpoch) {
              return;
            }
            // Clean up old images
            // 古い画像を片付ける
            cleanupOldClipboardImages(Storage.getGlobalTempDir()).catch(() => {
              // Ignore cleanup errors
              // 後片付けのエラーは無視する
            });

            // Add as attachment instead of inserting @reference into text
            // テキストに @参照を挿入する代わりに添付として追加する
            const filename = path.basename(imagePath);
            const newAttachment: Attachment = {
              id: String(Date.now()),
              path: imagePath,
              filename,
            };
            setAttachments((prev) => [...prev, newAttachment]);
            return;
          }
          // A detected image whose save failed falls through to the text read.
          // 画像を検出したが保存に失敗した場合は、下のテキスト読み取りへ進む。
        }
        // A detected image whose save failed falls back to whatever text
        // the same clipboard offers. This cannot double-insert
        // terminal-delivered text: key.pasteImage is only ever broadcast
        // with an empty key.sequence — a text-bearing paste arrives through
        // key.paste instead.
        // 画像を検出したが保存に失敗した場合は、同じクリップボードが提供するテキストにフォールバックする。
        // これでターミナル経由で届いたテキストが二重に挿入されることはない: key.pasteImage は必ず空の
        // key.sequence とともにしか送られず、テキストを含む貼り付けは代わりに key.paste として届くため。
        const text = await readClipboardText();
        if (text && submitEpochRef.current === submitEpoch) {
          await insertClipboardText(text);
        }
      } catch (error) {
        debugLogger.error('Error handling clipboard paste:', error);
      } finally {
        if (!validated) {
          clipboardPasteInFlightRef.current = false;
        }
      }
    },
    [reportClipboardUnavailable, insertClipboardText],
  );

  // Handle deletion of an attachment from the list
  // 一覧から添付を削除する処理（空になったら添付モードを抜け、そうでなければ選択位置を範囲内に収める）
  const handleAttachmentDelete = useCallback((index: number) => {
    setAttachments((prev) => {
      const newList = prev.filter((_, i) => i !== index);
      if (newList.length === 0) {
        setIsAttachmentMode(false);
        setSelectedAttachmentIndex(-1);
      } else {
        setSelectedAttachmentIndex(Math.min(index, newList.length - 1));
      }
      return newList;
    });
  }, []);

  // Down from an empty composer (bottom edge, history exhausted), in visual
  // top→bottom order: live agent panel (if bg sub-agents) → tab bar (if
  // Arena) → background-tasks pill (if bg entries) → stay put. Always
  // consumes the key. When both an Arena tab bar and the pill are shown,
  // ↓ stops at the tab bar; AgentTabBar's own ↓ then descends into the pill.
  //
  // 日本語
  // 空の入力欄（下端、履歴を使い切った状態）からの ↓ は、画面上の上→下の順に移動する:
  // ライブエージェントパネル（バックグラウンドのサブエージェントがある場合）→ タブバー（アリーナの場合）→
  // バックグラウンドタスクのピル（バックグラウンド項目がある場合）→ 移動しない。キーは常に消費する。
  // アリーナのタブバーとピルの両方が表示されているときは ↓ はタブバーで止まり、AgentTabBar 自身の ↓ でピルへ降りる。
  const descendFromComposer = useCallback((): boolean => {
    if (getVisibleBgAgents().length > 0) {
      setLivePanelFocused(true);
    } else if (hasAgents) {
      setAgentTabBarFocused(true);
    } else if (bgEntries.length > 0) {
      // No live-agent panel and no Arena tab bar to descend into, but the
      // background-tasks pill IS shown (e.g. a workflow run with no live
      // sub-agents) — focus it so ↓ still reaches the dialog. Without this
      // branch a workflow-only session can never open the BackgroundTasksDialog
      // (and thus never reach the per-run detail view or the save action).
      // 降りる先のライブエージェントパネルもアリーナのタブバーも無いが、バックグラウンドタスクのピルは
      // 表示されている（例: ライブのサブエージェントが無いワークフロー実行）— ↓ でダイアログに到達できるよう
      // ピルにフォーカスする。この分岐が無いと、ワークフローだけのセッションでは BackgroundTasksDialog を開けず
      // （したがって実行ごとの詳細表示や保存操作にも到達できない）。
      setBgPillFocused(true);
    }
    return true;
  }, [
    getVisibleBgAgents,
    hasAgents,
    bgEntries,
    setLivePanelFocused,
    setAgentTabBarFocused,
    setBgPillFocused,
  ]);

  // Mirror of descendFromComposer's target condition: the VP-mode scroll
  // fallback must yield to it, because descending is the only keyboard route
  // into the live agent panel, the Arena tab bar and the background-tasks pill.
  // descendFromComposer の移動先の条件と対になるもの: VP モードのスクロールのフォールバックはこちらを優先しなければ
  // ならない。降りる操作が、ライブエージェントパネル、アリーナのタブバー、バックグラウンドタスクのピルへの唯一のキーボード経路だから。
  const hasComposerDescendTarget = useCallback(
    () => getVisibleBgAgents().length > 0 || hasAgents || bgEntries.length > 0,
    [getVisibleBgAgents, hasAgents, bgEntries],
  );

  // Single source of truth for "is there a suggestion the user can accept right
  // now": the live followup suggestion if visible, otherwise the persisted
  // `promptSuggestion` prop (type-then-delete / pre-show-delay). Tab/Right/Enter
  // accept, the typing-dismiss guards, and the placeholder all derive from this
  // so they can never drift apart.
  // 「ユーザーが今すぐ受け入れられる提案があるか」の唯一の情報源: 表示中ならライブのフォローアップ提案、
  // そうでなければ保持されている `promptSuggestion` プロパティ（入力してから消した場合 / 表示前の遅延中）。
  // Tab/→/Enter による受け入れ、入力による取り消しのガード、プレースホルダーはすべてここから導出するので、ずれることはない。
  const availableSuggestion: string | null =
    followup.state.isVisible || promptSuggestion
      ? (followup.state.suggestion ?? promptSuggestion ?? null)
      : null;

  // 【補足】キー入力処理の本体。BaseTextInput（BaseTextInput.tsx）の onKeypress として 1 キーごとに呼ばれ、
  // true を返すと「このキーは消費済み」となり、BaseTextInput の既定処理（文字入力など）に渡らない。上から順に優先度の高い処理を判定する:
  // コンテキストメニュー → バックグラウンドタスクダイアログ → フィードバックダイアログ → 音声入力 → /btw 表示 →
  // Vim → 貼り付け → シェルモード切り替え / ショートカット表示 → Esc → 各種ショートカット → 補完 → 履歴 → 送信 …
  // 【補足】useCallback の依存配列が長いのは、ここで参照する state/関数が変わるたびにハンドラーを作り直す必要があるため。
  const handleInput = useCallback(
    (key: Key): boolean => {
      // While the right-click context menu is open it owns navigation keys
      // (the menu overlay handles them); any other key closes the menu and is
      // then processed normally — mirroring click-away dismissal.
      // 右クリックのコンテキストメニューが開いている間は、メニューが移動系のキーを所有する（メニューの
      // オーバーレイが処理する）。それ以外のキーはメニューを閉じ、その後通常どおり処理される — 外側クリックで閉じるのと同じ挙動。
      if (contextMenu !== null) {
        if (
          key.name === 'up' ||
          key.name === 'down' ||
          key.name === 'return' ||
          key.name === 'escape'
        ) {
          return true;
        }
        closeContextMenu();
        // Fall through: the dismissing key continues through the normal
        // pipeline (vim, paste handling, shell-mode, shortcuts) after the
        // menu closes — returning here would skip every remaining
        // interceptor and drop the key into the bare readline layer.
        // そのまま下へ進む: メニューを閉じたキーは、閉じた後も通常の処理経路（vim、貼り付け処理、シェルモード、
        // ショートカット）を通る — ここで return すると残りの割り込み処理をすべて飛ばし、キーが素の readline 層に落ちてしまう。
      }

      // When the Background tasks dialog is open, swallow every key so
      // nothing reaches the composer buffer — the dialog's own keypress
      // handler owns selection, open/close, and stop actions. Keep this ahead
      // of active voice handling so modal UI remains the key owner.
      // バックグラウンドタスクのダイアログが開いているときは、すべてのキーを飲み込み入力バッファに何も届かないようにする
      // — 選択、開閉、停止操作はダイアログ自身のキー処理が担当する。モーダル UI がキーの所有者であり続けるよう、
      // 音声入力の処理より前に置く。
      if (bgDialogOpen) {
        return true;
      }

      // Handle feedback dialog keyboard interactions before global voice
      // handling so modal UI gets first chance to consume the key.
      // モーダル UI が最初にキーを消費する機会を得られるよう、フィードバックダイアログのキー操作を
      // グローバルな音声入力の処理より前に扱う。
      if (feedbackOpenRef.current) {
        // A whole stdin burst can arrive before React renders the dismissal.
        // Claim only its first key; later digits belong to the composer.
        // React が閉じた状態を描画する前に、標準入力のまとまった入力が一度に届くことがある。
        // 最初のキーだけを取り、それ以降の数字は入力欄のものとする。
        feedbackOpenRef.current = false;
        if ((FEEDBACK_DIALOG_KEYS as readonly string[]).includes(key.name)) {
          uiActions.submitFeedback(Number(key.name));
          return true;
        }
        uiActions.temporaryCloseFeedbackDialog();
      }

      if (voiceInput.status !== 'idle') {
        return voiceInput.handleKeypress(key);
      }

      // 【補足】入力欄が空のときだけ、/btw の回答表示に対するキー操作（utils/btw-view.ts）を優先して処理する。
      if (buffer.text.length === 0 && handleBtwViewKey(key)) {
        return true;
      }

      // When the Arena tab bar or background pill has focus, block
      // non-printable keys so arrow keys and shortcuts don't interfere.
      // Printable characters fall through to BaseTextInput's default
      // handler so the first keystroke appears in the input immediately
      // (each surface's own handler releases focus on the same event).
      // LiveAgentPanel keyboard navigation: ↓/↑ move selection,
      // Enter opens dialog for selected agent, Esc/↑-at-top returns
      // focus to composer. Printable chars type through (auto-unfocus).
      //
      // 日本語
      // アリーナのタブバーまたはバックグラウンドのピルにフォーカスがあるときは、表示不能なキーを遮断し、
      // 矢印キーやショートカットが干渉しないようにする。表示可能な文字は BaseTextInput の既定のハンドラーへ
      // そのまま渡し、最初のキー入力が即座に入力欄に現れるようにする（各 UI 自身のハンドラーが同じイベントで
      // フォーカスを手放す）。
      // LiveAgentPanel のキーボード操作: ↓/↑ で選択を移動、Enter で選択したエージェントのダイアログを開く、
      // Esc / 先頭での ↑ で入力欄にフォーカスを戻す。表示可能な文字はそのまま入力される（自動でフォーカス解除）。
      // 【補足】return false は「このハンドラーではキーを消費しない」の意味で、後段の既定処理に文字入力を任せる。
      if (livePanelFocused) {
        const visibleBgAgents = getVisibleBgAgents();
        if (visibleBgAgents.length === 0) {
          setLivePanelFocused(false);
          if (
            key.sequence &&
            key.sequence.length === 1 &&
            !key.ctrl &&
            !key.meta
          ) {
            return false;
          }
          return descendFromComposer();
        }
        if (key.name === 'down' || (key.ctrl && key.name === 'n')) {
          const maxIdx = visibleBgAgents.length; // 0=main, 1..N=agents （0 はメイン、1..N は各エージェント）
          if (livePanelSelectedIndex < maxIdx) {
            setLivePanelSelectedIndex(livePanelSelectedIndex + 1);
          } else if (hasAgents) {
            // Bottom of the panel → descend to the tab bar below it
            // (only rendered when Arena agents exist).
            // パネルの最下部 → その下のタブバーへ降りる（タブバーはアリーナのエージェントがいるときだけ描画される）。
            setLivePanelFocused(false);
            setAgentTabBarFocused(true);
          } else {
            // No tab bar below → release focus back to the composer instead
            // of silently consuming the key.
            // 下にタブバーが無い → キーを黙って消費するのではなく、入力欄にフォーカスを返す。
            setLivePanelFocused(false);
          }
          return true;
        }
        if (key.name === 'up' || (key.ctrl && key.name === 'p')) {
          if (livePanelSelectedIndex <= 0) {
            setLivePanelFocused(false);
          } else {
            setLivePanelSelectedIndex(livePanelSelectedIndex - 1);
          }
          return true;
        }
        if (key.name === 'return') {
          if (livePanelSelectedIndex === 0) {
            setLivePanelFocused(false);
          } else {
            const agentIdx = livePanelSelectedIndex - 1;
            const entry = visibleBgAgents[agentIdx];
            const entryIdx = entry
              ? bgEntries.findIndex(
                  (e) => e.kind === 'agent' && e.agentId === entry.agentId,
                )
              : -1;
            if (entryIdx >= 0) {
              setBgSelectedIndex(entryIdx);
              enterBgDetailFromPanel();
            }
            setLivePanelFocused(false);
          }
          return true;
        }
        if (key.name === 'escape') {
          setLivePanelFocused(false);
          return true;
        }
        if (
          key.sequence &&
          key.sequence.length === 1 &&
          !key.ctrl &&
          !key.meta
        ) {
          setLivePanelFocused(false);
          return false;
        }
        return true;
      }

      if (agentTabBarFocused || bgPillFocused) {
        if (
          key.sequence &&
          key.sequence.length === 1 &&
          !key.ctrl &&
          !key.meta
        ) {
          return false; // let BaseTextInput type the character （文字の入力は BaseTextInput に任せる）
        }
        return true; // consume non-printable keys （表示不能なキーは消費する）
      }

      // TODO(jacobr): this special case is likely not needed anymore.
      // We should probably stop supporting paste if the InputPrompt is not
      // focused.
      /// We want to handle paste even when not focused to support drag and drop.
      // TODO(jacobr): この特別扱いはおそらくもう不要。InputPrompt にフォーカスが無いときは
      // 貼り付けのサポートをやめるべきだろう。
      // ドラッグ＆ドロップに対応するため、フォーカスが無いときも貼り付けは処理したい。
      if (!focus && !key.paste) {
        return true;
      }

      if (key.paste) {
        // Dismiss follow-up suggestion when user starts typing/pasting
        // ユーザーが入力/貼り付けを始めたらフォローアップ提案を取り消す
        if (buffer.text.length === 0 && availableSuggestion) {
          followup.dismiss();
          onPromptSuggestionDismiss?.();
        }

        // Record paste time to prevent accidental auto-submission
        // 意図しない自動送信を防ぐため、貼り付けた時刻を記録する
        // 【補足】pasteWorkaround が有効な環境（Windows や Node < 20）では、貼り付け後 500ms 間は Enter による送信を
        // 無視する（下の SUBMIT 処理で recentPasteTime を参照）。貼り付け内容の改行が Enter として漏れて即送信されるのを防ぐ。
        setRecentPasteTime(Date.now());

        // Clear any existing paste timeout
        // 既存の貼り付けタイマーがあれば解除する
        if (pasteTimeoutRef.current) {
          clearTimeout(pasteTimeoutRef.current);
        }

        // Clear the paste protection after a safe delay
        // 十分な待ち時間の後に貼り付け保護を解除する
        pasteTimeoutRef.current = setTimeout(() => {
          setRecentPasteTime(null);
          pasteTimeoutRef.current = null;
        }, 500);

        const pasted = key.sequence.replace(/\r\n/g, '\n').replace(/\r/g, '\n');

        // Ensure we never accidentally interpret paste as regular input.
        // 貼り付けを誤って通常の入力として解釈しないようにする。
        // 【補足】改行コードは上で CRLF / CR を LF に正規化済み。
        const pastedImagePaths = classifyPastedImagePaths(pasted);
        if (key.clipboardImageUnavailable) {
          reportClipboardUnavailable();
        }
        if (key.pasteImage) {
          handleClipboardPaste(true);
        } else if (
          !shellModeActive &&
          pastedImagePaths.allImages &&
          pastedImagePaths.imagePaths.length > 0
        ) {
          // Pasted text is purely image path(s) — promote to attachment chips
          // so Cmd+V (terminal-injected path) matches the Ctrl+V experience.
          // 貼り付けたテキストが画像のパスだけ — 添付チップに格上げし、Cmd+V（ターミナルが差し込むパス）を
          // Ctrl+V と同じ体験にする。
          // 【補足】`void` は Promise を待たずに捨てることを明示する書き方（未処理 Promise の lint 警告を避ける）。
          void promotePastedImagePaths(pastedImagePaths.imagePaths, pasted);
        } else if (!collapseLargePaste(pasted)) {
          // Normal paste handling for small content
          // 小さい内容は通常の貼り付け処理
          buffer.handleInput(key);
        }
        return true;
      }

      // 【補足】SHOW_MORE_LINES のキー（keyMatchers.ts 参照）を入力中に押すと、入力内容（貼り付けは展開済み）を
      // プロンプト退避（services/prompt-stash.ts）に保存し、次回起動時に復元できるようにする。
      if (keyMatchers[Command.SHOW_MORE_LINES](key) && buffer.text.length > 0) {
        const textToStash = expandPendingPastePlaceholders(
          buffer.text,
          pendingPastes,
        );
        const saved = savePromptStash(targetDir, textToStash);
        uiState.historyManager?.addItem(
          {
            type: saved ? 'info' : 'error',
            text: saved
              ? t('Prompt stashed. It will be restored next time.')
              : t('Failed to stash prompt.'),
          },
          Date.now(),
        );
        return true;
      }

      // The visible category tabs own the bare arrows, including in Vim mode.
      // All other states fall through to their existing input owner.
      // 表示中のカテゴリタブは、Vim モードを含めて素の矢印キーを所有する。
      // それ以外の状態では、既存の入力の所有者へそのまま渡す。
      if (showCompletionSuggestions && categoryTabsVisible) {
        if (keyMatchers[Command.COMPLETION_TAB_RIGHT](key)) {
          completion.switchCategory(1);
          setExpandedSuggestionIndex(-1);
          return true;
        }
        if (keyMatchers[Command.COMPLETION_TAB_LEFT](key)) {
          completion.switchCategory(-1);
          setExpandedSuggestionIndex(-1);
          return true;
        }
      }

      // 【補足】Vim モードが有効なら、Vim のキー処理（hooks/vim.ts 系）にまず渡す。true なら消費済み。
      if (vimHandleInput && vimHandleInput(key)) {
        return true;
      }

      if (
        !shellModeActive &&
        !reverseSearchActive &&
        !commandSearchActive &&
        !showCompletionSuggestions &&
        !isAttachmentMode &&
        buffer.text.length === 0 &&
        voiceInput.handleKeypress(key)
      ) {
        return true;
      }

      // Helper: pop all queued messages into the input buffer,
      // preserving cursor position relative to existing text.
      // ヘルパー: キューに入っているメッセージをすべて入力バッファに取り出す。
      // 既存のテキストに対するカーソルの相対位置は保つ（取り出した内容は既存テキストの前に改行区切りで入る）。
      const popQueueIntoInput = (): boolean => {
        const popped = uiActions.popAllQueuedMessages();
        if (!popped) return false;
        // Refilling from the queue replaces the buffer content, superseding
        // a clipboard read still in flight exactly like a submit does.
        // キューからの再入力はバッファの内容を置き換えるので、送信と同様に処理中のクリップボード読み取りより優先する。
        submitEpochRef.current += 1;
        const currentText = buffer.text;
        if (currentText) {
          const currentCursorOffset = logicalPosToOffset(
            buffer.lines,
            buffer.cursor[0],
            buffer.cursor[1],
          );
          buffer.setText(`${popped}\n${currentText}`);
          buffer.moveToOffset(popped.length + 1 + currentCursorOffset);
        } else {
          buffer.setText(popped);
        }
        return true;
      };

      // Reset ESC count and hide prompt on any non-ESC key
      //
      // 日本語
      // Esc 以外のキーが押されたら、Esc の回数をリセットして操作案内を隠す。
      if (key.name !== 'escape') {
        if (escPressCount > 0 || showEscapePrompt) {
          resetEscapeState();
        }
      }

      if (
        key.sequence === '!' &&
        buffer.text === '' &&
        !showCompletionSuggestions
      ) {
        // Hide shortcuts when toggling shell mode
        // シェルモードを切り替えるときはショートカット表示を隠す
        if (showShortcuts && onToggleShortcuts) {
          onToggleShortcuts();
        }
        // Switching modes discards the buffer, so a clipboard read started
        // before the toggle must not land in the new mode's empty buffer.
        // モードの切り替えはバッファを破棄するので、切り替え前に始まったクリップボード読み取りの結果が
        // 新しいモードの空のバッファに入ってはならない。
        submitEpochRef.current += 1;
        clearPendingPastes();
        setShellModeActive(!shellModeActive);
        buffer.setText(''); // Clear the '!' from input （入力から '!' を消す）
        return true;
      }

      // Toggle keyboard shortcuts display with "?" when buffer is empty
      // バッファが空のとき "?" でキーボードショートカットの表示を切り替える
      if (
        key.sequence === '?' &&
        buffer.text === '' &&
        !showCompletionSuggestions &&
        onToggleShortcuts
      ) {
        onToggleShortcuts();
        return true;
      }

      // Hide shortcuts on any other key press
      // それ以外のキーが押されたらショートカット表示を隠す
      if (showShortcuts && onToggleShortcuts) {
        onToggleShortcuts();
      }

      // 【補足】Esc の処理。優先順: 逆検索のキャンセル（検索前のテキストとカーソルに戻す）→ シェルモード解除 →
      // 補完候補を閉じる → キューのメッセージを入力欄へ取り出す → Esc 2 回で入力クリア。
      if (keyMatchers[Command.ESCAPE](key)) {
        exportCompletion.reset();
        const cancelSearch = (
          setActive: (active: boolean) => void,
          resetCompletion: () => void,
        ) => {
          setActive(false);
          resetCompletion();
          submitEpochRef.current += 1;
          buffer.setText(textBeforeReverseSearch);
          const offset = logicalPosToOffset(
            buffer.lines,
            cursorPosition[0],
            cursorPosition[1],
          );
          buffer.moveToOffset(offset);
          setExpandedSuggestionIndex(-1);
        };

        if (reverseSearchActive) {
          cancelSearch(
            setReverseSearchActive,
            reverseSearchCompletion.resetCompletionState,
          );
          return true;
        }
        if (commandSearchActive) {
          cancelSearch(
            setCommandSearchActive,
            commandSearchCompletion.resetCompletionState,
          );
          return true;
        }

        if (shellModeActive) {
          setShellModeActive(false);
          resetEscapeState();
          return true;
        }

        if (showCompletionSuggestions) {
          completion.resetCompletionState();
          setExpandedSuggestionIndex(-1);
          resetEscapeState();
          return true;
        }

        // Pop queued messages into input on ESC (before double-ESC clear).
        // Skip when the agent is actively responding: popQueueIntoInput()
        // fills the shared buffer (a live getter over stateRef.current, not
        // React state), which makes AppContainer's broadcast ESC handler -
        // which runs AFTER this one because child useEffects subscribe to
        // KeypressContext first and useKeypress memoizes on [] - take its
        // "input has content -> double-press to clear" branch instead of the
        // cancel-work branch. This guard breaks that chain. #8201.
        //
        // Relies on one invariant: buffer.text reads through to
        // stateRef.current synchronously. Subscription order does not gate the
        // cancel: the Responding pop guard skips the pop in either order (and
        // BaseTextInput re-subscribes after AppContainer after any remount of
        // InputPrompt, e.g. a tool-confirmation round trip). Break the buffer
        // invariant and the single-ESC cancel regresses with a fully green
        // suite (no integration test covers this hop yet - the two harnesses
        // mock each other's side).
        //
        // 日本語
        // Esc でキュー中のメッセージを入力欄に取り出す（Esc 2 回のクリアより前）。
        // エージェントが応答中（Responding）のときは飛ばす: popQueueIntoInput() は共有バッファ（React の state ではなく
        // stateRef.current を読むライブなゲッター）を埋めるため、AppContainer のブロードキャストされる Esc ハンドラー —
        // 子の useEffect が先に KeypressContext を購読し、useKeypress は [] でメモ化するので、こちらより「後」に実行される —
        // が、作業をキャンセルする分岐ではなく「入力に内容がある → 2 回押しでクリア」の分岐に入ってしまう。
        // このガードがその連鎖を断ち切る。#8201。
        //
        // 1 つの不変条件に依存している: buffer.text は stateRef.current を同期的に読み通す。購読の順序はキャンセルを
        // 左右しない: Responding 中の取り出しガードは、どちらの順序でも取り出しを飛ばす（そして InputPrompt が
        // 再マウントされた後 — 例: ツール承認の往復 — は BaseTextInput が AppContainer の後に再購読する）。
        // バッファの不変条件を壊すと、テストスイートは全部成功したまま Esc 1 回でのキャンセルが退行する
        // （この連携をカバーする結合テストはまだ無い — 2 つのテストハーネスは互いの側をモックしている）。
        // Only Responding is gated (matching AppContainer's cancel branch).
        // WaitingForConfirmation needs no handling here: Composer unmounts
        // InputPrompt whenever isInputActive is false (isInputActiveForState
        // admits only Idle/Responding), so this branch never runs during a
        // tool confirmation.
        // 制限するのは Responding のみ（AppContainer のキャンセル分岐に合わせる）。
        // WaitingForConfirmation はここで扱う必要がない: Composer は isInputActive が false のとき常に InputPrompt を
        // アンマウントする（isInputActiveForState が許すのは Idle/Responding だけ）ので、ツール承認中にこの分岐が実行されることはない。
        if (
          !isAttachmentMode &&
          uiState.messageQueue.length > 0 &&
          uiState.streamingState !== StreamingState.Responding
        ) {
          if (popQueueIntoInput()) {
            resetEscapeState();
            return true;
          }
          // returned false (queue already cleared) — fall through
          // false が返った（キューはすでに空）— 下へ進む
        }

        // Handle double ESC for clearing input. Note: while Responding this
        // clear composes with AppContainer's broadcast ESC handler - in the
        // initial subscription order this handler empties the buffer first and
        // AppContainer's cancel branch fires on the SAME keypress; after any
        // remount of InputPrompt (e.g. a tool-confirmation round trip)
        // AppContainer runs first, so the cancel lands on the next press
        // instead. #8201.
        //
        // 日本語
        // Esc 2 回で入力をクリアする処理。注: Responding 中、このクリアは AppContainer のブロードキャストされる Esc
        // ハンドラーと組み合わさる — 初期の購読順ではこのハンドラーが先にバッファを空にし、AppContainer のキャンセル分岐が
        // 「同じ」キー押下で発火する。InputPrompt が再マウントされた後（例: ツール承認の往復）は AppContainer が先に
        // 実行されるので、キャンセルは代わりに次の押下で行われる。#8201。
        // 【補足】1 回目の Esc では案内を表示して 500ms のタイマーを開始し、その間にもう 1 回押されたらクリアする。
        // 入力が空なら何もしない。
        if (escPressCount === 0) {
          if (buffer.text === '') {
            return true;
          }
          setEscPressCount(1);
          setShowEscapePrompt(true);
          if (escapeTimerRef.current) {
            clearTimeout(escapeTimerRef.current);
          }
          escapeTimerRef.current = setTimeout(() => {
            resetEscapeState();
          }, 500);
        } else {
          // clear input and immediately reset state; the bump drops any
          // clipboard read still in flight so it cannot refill the buffer the
          // user just emptied, and the discarded paste state goes with it so
          // a later typed prompt is not framed by a paste no longer on screen.
          // 入力をクリアし、状態を即座にリセットする。エポックの更新で処理中のクリップボード読み取りを破棄し、
          // ユーザーが空にしたばかりのバッファを再び埋めないようにする。破棄した貼り付け状態も一緒に捨てるので、
          // 後で入力したプロンプトが、もう画面に無い貼り付けで枠付けされることはない。
          submitEpochRef.current += 1;
          clearPendingPastes();
          buffer.setText('');
          resetCompletionState();
          resetEscapeState();
        }
        return true;
      }

      // Ctrl+Y: Retry the last failed request.
      // This shortcut is available when:
      // - There is a failed request in the current session
      // - The stream is not currently responding or waiting for confirmation
      // If no failed request exists, a message will be shown to the user.
      // Ctrl+Y: 直前に失敗したリクエストを再試行する。
      // このショートカットが使えるのは次の場合:
      // - 現在のセッションに失敗したリクエストがある
      // - ストリームが応答中でも承認待ちでもない
      // 失敗したリクエストが無ければ、ユーザーにメッセージが表示される。
      if (keyMatchers[Command.RETRY_LAST](key)) {
        uiActions.handleRetryLastPrompt();
        return true;
      }

      if (shellModeActive && keyMatchers[Command.REVERSE_SEARCH](key)) {
        setReverseSearchActive(true);
        setTextBeforeReverseSearch(buffer.text);
        setCursorPosition(buffer.cursor);
        return true;
      }

      if (keyMatchers[Command.CLEAR_SCREEN](key)) {
        onClearScreen();
        return true;
      }

      // 【補足】逆検索（Ctrl+R）中のキー処理。シェル履歴検索とプロンプト履歴検索は同じ補完インターフェースを
      // 持つので、どちらか有効な方を sc に入れて共通の処理で扱う。↑/↓ で候補移動、確定キーで候補をバッファに入れる、
      // 送信キーで候補（または現在の入力）をそのまま送信する。
      if (reverseSearchActive || commandSearchActive) {
        const isCommandSearch = commandSearchActive;

        const sc = isCommandSearch
          ? commandSearchCompletion
          : reverseSearchCompletion;

        const {
          activeSuggestionIndex,
          navigateUp,
          navigateDown,
          showSuggestions,
          suggestions,
        } = sc;
        const setActive = isCommandSearch
          ? setCommandSearchActive
          : setReverseSearchActive;
        const resetState = sc.resetCompletionState;

        if (showSuggestions) {
          if (keyMatchers[Command.NAVIGATION_UP](key)) {
            navigateUp();
            return true;
          }
          if (keyMatchers[Command.NAVIGATION_DOWN](key)) {
            navigateDown();
            return true;
          }
          if (keyMatchers[Command.COLLAPSE_SUGGESTION](key)) {
            if (suggestions[activeSuggestionIndex].value.length >= MAX_WIDTH) {
              setExpandedSuggestionIndex(-1);
              return true;
            }
          }
          if (keyMatchers[Command.EXPAND_SUGGESTION](key)) {
            if (suggestions[activeSuggestionIndex].value.length >= MAX_WIDTH) {
              setExpandedSuggestionIndex(activeSuggestionIndex);
              return true;
            }
          }
          if (keyMatchers[Command.ACCEPT_SUGGESTION_REVERSE_SEARCH](key)) {
            uiActions.invalidateSubmittedPromptProvenance();
            // Accepting a suggestion replaces the buffer, superseding any
            // clipboard read still in flight.
            // 候補の確定はバッファを置き換えるので、処理中のクリップボード読み取りより優先する。
            submitEpochRef.current += 1;
            sc.handleAutocomplete(activeSuggestionIndex);
            resetState();
            setActive(false);
            return true;
          }
        }

        if (keyMatchers[Command.SUBMIT_REVERSE_SEARCH](key)) {
          const textToSubmit =
            showSuggestions && activeSuggestionIndex > -1
              ? suggestions[activeSuggestionIndex].value
              : buffer.text;
          if (showSuggestions && activeSuggestionIndex > -1) {
            uiActions.invalidateSubmittedPromptProvenance();
          }
          handleSubmitAndClear(textToSubmit);
          resetState();
          setActive(false);
          return true;
        }

        // Prevent up/down from falling through to regular history navigation
        //
        // 日本語
        // 上下キーがそのまま通常の履歴移動にも伝わらないようにする。
        if (
          keyMatchers[Command.NAVIGATION_UP](key) ||
          keyMatchers[Command.NAVIGATION_DOWN](key) ||
          keyMatchers[Command.HISTORY_UP](key) ||
          keyMatchers[Command.HISTORY_DOWN](key)
        ) {
          return true;
        }
      }

      // Export-specific arrow/Tab/Enter handling (Phase 1 + Phase 2).
      // エクスポート補完専用の矢印/Tab/Enter の処理（フェーズ 1 + フェーズ 2）。
      if (
        !isHistoryRestoredText &&
        exportCompletion.handleExportInput(key, completion)
      ) {
        return true;
      }

      // 【補足】選択中（未選択なら先頭）の補完候補をバッファに確定するヘルパー。確定できたら true。
      const acceptActiveCompletionSuggestion = () => {
        if (completion.suggestions.length === 0) {
          return false;
        }

        const targetIndex =
          completion.activeSuggestionIndex === -1
            ? 0
            : completion.activeSuggestionIndex;
        if (targetIndex >= completion.suggestions.length) {
          return false;
        }

        // A completion accept replaces the buffer wholesale; bump the epoch
        // first so a clipboard read still in flight cannot splice into the
        // completed token. Mirrors the mouse accept below.
        // 補完の確定はバッファ全体を置き換える。処理中のクリップボード読み取りが補完後のトークンに
        // 割り込めないよう、先にエポックを進める。下のマウスによる確定と同じ扱い。
        submitEpochRef.current += 1;
        completion.handleAutocomplete(targetIndex);
        exportCompletion.navigatedRef.current = false;
        setExpandedSuggestionIndex(-1);
        return true;
      };

      // The buffer updates synchronously, but completion is render-derived and
      // can still describe the previous keystroke when Enter arrives.
      // バッファは同期的に更新されるが、補完は描画から導出されるので、Enter が届いた時点ではまだ
      // 1 つ前のキー入力の状態を表していることがある。
      // 【補足】そのため補完の状態に頼らず、ここで parseSlashCommand により「引数なしで実行可能な
      // スラッシュコマンドそのものが入力されているか」（isLiveSlashCommand）を直接判定する。
      const isSubmit = keyMatchers[Command.SUBMIT](key);
      let isLiveSlashCommand = false;
      if (isSubmit && buffer.text.startsWith('/') && !/\s$/.test(buffer.text)) {
        const { commandToExecute, args, canonicalPath } = parseSlashCommand(
          buffer.text,
          slashCommands,
        );
        const commandPartCount = buffer.text.slice(1).split(/\s+/).length;
        isLiveSlashCommand =
          commandToExecute?.action !== undefined &&
          args.length === 0 &&
          canonicalPath.length === commandPartCount;
      }

      // Use SUBMIT (which requires shift: false) instead of RETURN to avoid
      // intercepting Shift+Enter as submit when the user wants a newline.
      // RETURN ではなく SUBMIT（shift: false が必要）を使い、ユーザーが改行したいときの Shift+Enter を
      // 送信として横取りしないようにする。
      const isCurrentPerfectMatch = buffer.text.startsWith('/')
        ? isLiveSlashCommand
        : completion.isPerfectMatch;
      if (isSubmit && isCurrentPerfectMatch) {
        if (
          showCompletionSuggestions &&
          exportCompletion.navigatedRef.current &&
          exportCompletion.navigatedTextRef.current === buffer.text &&
          acceptActiveCompletionSuggestion()
        ) {
          return true;
        }

        handleSubmitAndClear(buffer.text);
        return true;
      }

      // Enter on a slash command that already names a real command and carries
      // arguments is a submit, never a completion. The dropdown is
      // render-derived and can still describe the bare command token after the
      // arguments were typed — a slow host stretches that lag — and accepting
      // there rewrites the command the person typed (`/defer-probe todo`
      // became `/model todo`) while swallowing the Enter, so nothing is
      // submitted at all.
      // 実在するコマンドを指していて引数を伴うスラッシュコマンド上での Enter は送信であり、決して補完ではない。
      // ドロップダウンは描画から導出されるので、引数を入力した後もまだ素のコマンドトークンを表していることがあり
      // — 遅いホストではその遅れが伸びる — そこで確定すると、入力したコマンドが書き換えられ（`/defer-probe todo` が
      // `/model todo` になった）、しかも Enter が飲み込まれて何も送信されない。
      const submitsSlashCommandWithArguments =
        isSubmit &&
        completion.completionMode === CompletionMode.SLASH &&
        /^\/\S+\s/.test(buffer.text) &&
        parseSlashCommand(buffer.text, slashCommands).commandToExecute !==
          undefined;

      // Handle Tab for prompt suggestions (when buffer is empty and no completion/search active)
      // Use explicit key.name === 'tab' instead of ACCEPT_SUGGESTION matcher,
      // because ACCEPT_SUGGESTION also matches Enter which must fall through to SUBMIT.
      // プロンプト提案に対する Tab の処理（バッファが空で、補完/検索が有効でないとき）。
      // ACCEPT_SUGGESTION のマッチャーではなく明示的に key.name === 'tab' を使う。ACCEPT_SUGGESTION は
      // Enter にもマッチし、Enter は SUBMIT まで下りていかなければならないため。
      if (
        key.name === 'tab' &&
        !key.paste &&
        !key.shift &&
        buffer.text.length === 0 &&
        !showCompletionSuggestions &&
        !reverseSearchActive &&
        !commandSearchActive &&
        availableSuggestion
      ) {
        // Use the normal accept path. When the followup controller has no live
        // suggestion (e.g. after type-then-delete), `fallbackText` carries the
        // still-available placeholder text so telemetry is logged either way.
        // 通常の確定経路を使う。フォローアップのコントローラーにライブの提案が無いとき（例: 入力してから消した後）は、
        // `fallbackText` がまだ有効なプレースホルダーのテキストを運ぶので、どちらの場合もテレメトリが記録される。
        followup.accept('tab', { fallbackText: promptSuggestion ?? undefined });
        // Clear the persisted `promptSuggestion` prop too, otherwise it survives
        // the accept and reappears as a ghost placeholder once the buffer is
        // cleared without submitting (e.g. Ctrl+U).
        // 保持されている `promptSuggestion` プロパティもクリアする。そうしないと確定後も残り、送信せずに
        // バッファをクリアしたとき（例: Ctrl+U）にゴーストのプレースホルダーとして再び現れてしまう。
        onPromptSuggestionDismiss?.();
        return true;
      }

      // Right arrow fills suggestion into input without submitting
      // → キーは送信せずに提案を入力欄に入れる
      if (
        key.name === 'right' &&
        !key.ctrl &&
        !key.meta &&
        buffer.text.length === 0 &&
        availableSuggestion
      ) {
        followup.accept('right', {
          fallbackText: promptSuggestion ?? undefined,
        });
        onPromptSuggestionDismiss?.();
        return true;
      }

      // 【補足】補完ドロップダウン表示中のキー処理: ↑/↓ で候補移動（候補が 2 件以上のとき）、Tab/Enter で確定。
      if (showCompletionSuggestions) {
        if (completion.suggestions.length > 1) {
          const isCompletionUpKey = keyMatchers[Command.COMPLETION_UP](key);
          const isCompletionDownKey = keyMatchers[Command.COMPLETION_DOWN](key);
          if (isCompletionUpKey) {
            completion.navigateUp();
            exportCompletion.navigatedRef.current = true;
            exportCompletion.navigatedTextRef.current = buffer.text;
            setExpandedSuggestionIndex(-1);
            return true;
          }
          if (isCompletionDownKey) {
            completion.navigateDown();
            exportCompletion.navigatedRef.current = true;
            exportCompletion.navigatedTextRef.current = buffer.text;
            setExpandedSuggestionIndex(-1);
            return true;
          }
        }

        // While suggestions are loading the list is empty and there is
        // nothing to accept; the dropdown state is render-derived and can lag
        // the buffer, so Enter must fall through to SUBMIT instead of being
        // swallowed here.
        // 候補の読み込み中は一覧が空で、確定するものが無い。ドロップダウンの状態は描画から導出されバッファより
        // 遅れることがあるので、Enter はここで飲み込まず SUBMIT まで下りていかなければならない。
        if (
          keyMatchers[Command.ACCEPT_SUGGESTION](key) &&
          !key.paste &&
          completion.suggestions.length > 0 &&
          !submitsSlashCommandWithArguments
        ) {
          // Capture the suggestion BEFORE acceptActiveCompletionSuggestion
          // mutates the buffer/index. When the suggestion's command opted
          // into `submitOnAccept` (a leaf command whose bare action takes
          // no further arg, e.g. `/skills`), submit `/<value>` directly
          // instead of just filling the buffer and waiting for a second
          // Enter. This makes `/skil<Enter>` land in the dialog in one
          // keystroke.
          // acceptActiveCompletionSuggestion がバッファ/インデックスを変更する「前」に候補を控えておく。候補のコマンドが
          // `submitOnAccept` を選択している場合（素の action がそれ以上引数を取らない末端コマンド、例: `/skills`）は、
          // バッファを埋めて 2 回目の Enter を待つのではなく、`/<value>` を直接送信する。これにより `/skil<Enter>` の
          // 1 回のキー入力でダイアログが開く。
          const targetIndex =
            completion.activeSuggestionIndex === -1
              ? 0
              : completion.activeSuggestionIndex;
          const accepted =
            targetIndex >= 0 && targetIndex < completion.suggestions.length
              ? completion.suggestions[targetIndex]
              : undefined;
          acceptActiveCompletionSuggestion();
          // On Enter for @folder paths, dismiss the completion so the
          // dropdown stays closed. Folder paths don't append a trailing
          // space by design, so the @ completion pattern re-matches and
          // re-shows the dropdown. Gate on AT mode + isDirectory to avoid
          // suppressing slash-command sub-suggestions.
          // @フォルダのパスで Enter を押したら、補完を閉じてドロップダウンが閉じたままになるようにする。フォルダのパスは
          // 設計上末尾に空白を付けないので、@ の補完パターンが再びマッチしてドロップダウンが再表示されてしまう。
          // スラッシュコマンドのサブ候補を抑止しないよう、AT モードかつ isDirectory のときに限る。
          if (
            key.name === 'return' &&
            accepted?.isDirectory &&
            completion.completionMode === CompletionMode.AT
          ) {
            dismissCompletion();
          }
          // Only auto-submit on Enter — `Command.ACCEPT_SUGGESTION`
          // matches BOTH Tab and Enter (see keyBindings.ts and the
          // identical caveat at lines 861-862). Without the
          // `key.name === 'return'` gate, `/skil<Tab>` would auto-submit
          // and open the dialog, breaking the standard shell convention
          // where Tab means "complete without executing." The implicit
          // contract `submitOnAccept` was designed for is "press Enter on
          // the highlighted suggestion, no second Enter needed."
          // 自動送信は Enter のときだけ — `Command.ACCEPT_SUGGESTION` は Tab と Enter の「両方」にマッチする
          // （keyBindings.ts と、861-862 行目の同じ注意書きを参照）。`key.name === 'return'` の条件が無いと、
          // `/skil<Tab>` で自動送信されてダイアログが開き、Tab は「実行せずに補完する」という標準的なシェルの慣習を壊してしまう。
          // `submitOnAccept` が想定している暗黙の約束は「ハイライトされた候補の上で Enter を押せば、2 回目の Enter は不要」。
          // 【注意: 実装との差異】英語コメントの「lines 861-862」は現在の行番号とずれている（該当の注意書きは
          // 上の「Handle Tab for prompt suggestions」付近のコメント）。
          if (accepted?.submitOnAccept && key.name === 'return') {
            handleSubmitAndClear(`/${accepted.value}`);
          }
          return true;
        }
      }

      // Accept mid-input ghost text with Tab (when no dropdown is visible)
      // 入力途中のゴーストテキストを Tab で確定する（ドロップダウンが表示されていないとき）
      if (
        key.name === 'tab' &&
        !key.paste &&
        !key.shift &&
        !showCompletionSuggestions &&
        midInputGhostTextRef.current?.acceptText
      ) {
        buffer.insert(midInputGhostTextRef.current.acceptText);
        return true;
      }

      // Attachment mode handling - process before history navigation
      // 添付モードの処理 — 履歴ナビゲーションより前に処理する
      // 【補足】←/→ で添付の選択移動、↓ で入力欄に戻る、Backspace/Delete で選択中の添付を削除、Enter/Esc で抜ける。
      if (isAttachmentMode && attachments.length > 0) {
        if (key.name === 'left') {
          setSelectedAttachmentIndex((i) => Math.max(0, i - 1));
          return true;
        }
        if (key.name === 'right') {
          setSelectedAttachmentIndex((i) =>
            Math.min(attachments.length - 1, i + 1),
          );
          return true;
        }
        if (keyMatchers[Command.NAVIGATION_DOWN](key)) {
          // Exit attachment mode and return to input
          // 添付モードを抜けて入力欄に戻る
          setIsAttachmentMode(false);
          setSelectedAttachmentIndex(-1);
          return true;
        }
        if (key.name === 'backspace' || key.name === 'delete') {
          handleAttachmentDelete(selectedAttachmentIndex);
          return true;
        }
        if (key.name === 'return' || key.name === 'escape') {
          setIsAttachmentMode(false);
          setSelectedAttachmentIndex(-1);
          return true;
        }
        // For other keys, exit attachment mode and let input handle them
        // それ以外のキーでは添付モードを抜け、入力欄に処理させる
        setIsAttachmentMode(false);
        setSelectedAttachmentIndex(-1);
        // Continue to process the key in input
        // 引き続き入力欄でキーを処理する
      }

      // Enter attachment mode when pressing up at the first line with attachments
      // 添付があり、先頭行で ↑ を押したら添付モードに入る
      if (
        !isAttachmentMode &&
        attachments.length > 0 &&
        !shellModeActive &&
        !reverseSearchActive &&
        !commandSearchActive &&
        buffer.visualCursor[0] === 0 &&
        buffer.visualScrollRow === 0 &&
        keyMatchers[Command.NAVIGATION_UP](key)
      ) {
        setIsAttachmentMode(true);
        setSelectedAttachmentIndex(attachments.length - 1);
        return true;
      }

      // 【補足】ここから通常モード（非シェルモード）の履歴・キュー操作。シェルモードは下の else 側でシェル履歴を使う。
      if (!shellModeActive) {
        if (keyMatchers[Command.REVERSE_SEARCH](key)) {
          setCommandSearchActive(true);
          setTextBeforeReverseSearch(buffer.text);
          setCursorPosition(buffer.cursor);
          return true;
        }

        // 【補足】ツール承認待ちの間は、履歴移動の上下キーを入力欄で消費して何もしない（承認 UI 側との競合を避ける【推測】）。
        if (
          hasActiveToolConfirmation &&
          (keyMatchers[Command.HISTORY_UP](key) ||
            keyMatchers[Command.HISTORY_DOWN](key) ||
            keyMatchers[Command.NAVIGATION_UP](key) ||
            keyMatchers[Command.NAVIGATION_DOWN](key))
        ) {
          return true;
        }

        // Pop all queued messages into input when pressing Up arrow at top of input
        // 入力欄の先頭で ↑ を押したら、キュー中のメッセージをすべて入力欄に取り出す
        if (
          !isAttachmentMode &&
          uiState.messageQueue.length > 0 &&
          keyMatchers[Command.NAVIGATION_UP](key) &&
          (buffer.allVisualLines.length === 1 ||
            (buffer.visualCursor[0] === 0 && buffer.visualScrollRow === 0))
        ) {
          if (popQueueIntoInput()) return true;
          // returned false (queue already cleared) — fall through to history
          // false が返った（キューはすでに空）— 履歴の処理へ進む
        }

        if (keyMatchers[Command.HISTORY_UP](key)) {
          // Two-step edge transition (matches Claude Code):
          // 1. If not on first visual row → move cursor up one row
          // 2. Else if cursor not at col 0 → snap to col 0 (no history change)
          // 3. Else → navigate to older history; cursor lands at offset 0
          // 2 段階の端での遷移（Claude Code に合わせている）:
          // 1. 表示上の先頭行でなければ → カーソルを 1 行上へ
          // 2. そうでなく、カーソルが 0 桁目でなければ → 0 桁目に寄せる（履歴は変えない）
          // 3. それ以外 → より古い履歴へ移動し、カーソルは先頭（オフセット 0）に置く
          const onFirstRow =
            buffer.visualCursor[0] === 0 && buffer.visualScrollRow === 0;
          if (!onFirstRow) {
            buffer.move('up');
            return true;
          }
          if (buffer.visualCursor[1] > 0) {
            buffer.move('home');
            return true;
          }
          if (inputHistory.navigateUp()) {
            buffer.moveToOffset(0);
          }
          return true;
        }
        if (keyMatchers[Command.HISTORY_DOWN](key)) {
          // Two-step edge transition (matches Claude Code):
          // 1. If not on last visual row → move cursor down one row
          // 2. Else if cursor not at end of line → snap to end (no history change)
          // 3. Else → navigate to newer history; cursor lands at end (setText default)
          // 2 段階の端での遷移（Claude Code に合わせている）:
          // 1. 表示上の最終行でなければ → カーソルを 1 行下へ
          // 2. そうでなく、カーソルが行末でなければ → 行末に寄せる（履歴は変えない）
          // 3. それ以外 → より新しい履歴へ移動し、カーソルは末尾に置く（setText の既定）
          // 【補足】最新の履歴より先へ進めない場合は descendFromComposer でエージェントパネル等へフォーカスを移す。
          const lastRowIdx = buffer.allVisualLines.length - 1;
          const onLastRow = buffer.visualCursor[0] === lastRowIdx;
          if (!onLastRow) {
            buffer.move('down');
            return true;
          }
          const lastRowLen = cpLen(buffer.allVisualLines[lastRowIdx] ?? '');
          if (buffer.visualCursor[1] < lastRowLen) {
            buffer.move('end');
            return true;
          }
          if (inputHistory.navigateDown()) {
            return true;
          }
          return descendFromComposer();
        }
        // Handle arrow-up/down for history on single-line or at edges
        // 1 行だけの入力、または端にいるときの ↑/↓ による履歴移動を処理する
        if (
          keyMatchers[Command.NAVIGATION_UP](key) &&
          (buffer.allVisualLines.length === 1 ||
            (buffer.visualCursor[0] === 0 && buffer.visualScrollRow === 0))
        ) {
          // Opt-in wheel fallback (ui.arrowKeysScrollTranscript): a terminal
          // that cannot report the mouse wheel delivers it as bare ↑/↓, so
          // hand those to the viewport while the composer is empty. Only take
          // the key when the transcript actually overflows: in a short
          // conversation there is nothing to scroll and ↑ must keep recalling
          // history rather than going dead.
          // 明示的に有効化するホイールのフォールバック（ui.arrowKeysScrollTranscript）: マウスホイールを報告できない
          // ターミナルはそれを素の ↑/↓ として送ってくるので、入力欄が空の間はそれをビューポートに渡す。キーを取るのは
          // トランスクリプトが実際にあふれているときだけ: 短い会話ではスクロールするものが無いので、↑ は反応しなく
          // なるのではなく履歴の呼び出しを続けなければならない。
          if (
            arrowKeysScrollTranscript &&
            buffer.text.length === 0 &&
            scrollActions?.hasScrollableTranscript()
          ) {
            scrollActions.scrollBy(-1);
            return true;
          }
          // Two-step edge transition: snap cursor to col 0 before triggering history
          // 2 段階の端での遷移: 履歴移動の前にカーソルを 0 桁目に寄せる
          if (buffer.visualCursor[1] > 0) {
            buffer.move('home');
            return true;
          }
          if (inputHistory.navigateUp()) {
            buffer.moveToOffset(0);
          }
          return true;
        }
        if (
          keyMatchers[Command.NAVIGATION_DOWN](key) &&
          (buffer.allVisualLines.length === 1 ||
            buffer.visualCursor[0] === buffer.allVisualLines.length - 1)
        ) {
          // Opt-in wheel fallback (ui.arrowKeysScrollTranscript), mirroring ↑.
          // Yields to history when the transcript does not overflow, and to
          // descendFromComposer when an agent surface is on screen —
          // descending is the only keyboard route into those.
          // 明示的に有効化するホイールのフォールバック（ui.arrowKeysScrollTranscript）、↑ と対になる処理。
          // トランスクリプトがあふれていないときは履歴に、エージェント関連の UI が画面にあるときは descendFromComposer に
          // 譲る — 降りる操作がそれらへの唯一のキーボード経路だから。
          if (
            arrowKeysScrollTranscript &&
            buffer.text.length === 0 &&
            scrollActions?.hasScrollableTranscript() &&
            !hasComposerDescendTarget()
          ) {
            scrollActions.scrollBy(1);
            return true;
          }
          // Two-step edge transition: snap cursor to end of line before triggering history
          // 2 段階の端での遷移: 履歴移動の前にカーソルを行末に寄せる
          const lastRowIdx = buffer.allVisualLines.length - 1;
          const lastRowLen = cpLen(buffer.allVisualLines[lastRowIdx] ?? '');
          if (buffer.visualCursor[1] < lastRowLen) {
            buffer.move('end');
            return true;
          }
          if (inputHistory.navigateDown()) {
            return true;
          }
          return descendFromComposer();
        }
      } else {
        // Shell History Navigation
        // シェル履歴のナビゲーション（シェルモード時の ↑/↓）
        if (keyMatchers[Command.NAVIGATION_UP](key)) {
          const prevCommand = shellHistory.getPreviousCommand();
          if (prevCommand !== null) {
            uiActions.invalidateSubmittedPromptProvenance();
            // Recalling a command replaces the buffer, superseding a
            // clipboard read still in flight — and here the buffer holds a
            // command that will be executed, not a prompt.
            // コマンドの呼び出しはバッファを置き換えるので、処理中のクリップボード読み取りより優先する —
            // しかもここでバッファが保持するのはプロンプトではなく、実行されるコマンドである。
            submitEpochRef.current += 1;
            buffer.setText(prevCommand);
          }
          return true;
        }
        if (keyMatchers[Command.NAVIGATION_DOWN](key)) {
          const nextCommand = shellHistory.getNextCommand();
          if (nextCommand !== null) {
            uiActions.invalidateSubmittedPromptProvenance();
            submitEpochRef.current += 1;
            buffer.setText(nextCommand);
          }
          return true;
        }
      }

      // 【補足】Ctrl+Q（QUEUE_MESSAGE）: 入力内容を「次のターンで送るキュー」に入れる（deferUntilIdle=true で送信）。
      if (keyMatchers[Command.QUEUE_MESSAGE](key)) {
        if (buffer.text.trim()) {
          handleSubmitAndClear(buffer.text, true);
        }
        return true;
      }

      if (keyMatchers[Command.SUBMIT](key)) {
        // When buffer is empty and a suggestion is available, Enter fills the
        // buffer instead of submitting — matching Tab/Right-arrow behavior.
        // This prevents accidental execution of destructive slash commands
        // (/clear, /quit) and aligns with Claude Code's design: suggestion
        // acceptance requires explicit Tab or arrow-key action.
        // バッファが空で提案があるときは、Enter は送信せずにバッファを埋める — Tab/→ と同じ挙動。
        // これにより破壊的なスラッシュコマンド（/clear, /quit）の誤実行を防ぎ、Claude Code の設計
        // （提案の受け入れには明示的な Tab または矢印キーの操作が必要）にも合わせている。
        if (buffer.text.length === 0 && availableSuggestion) {
          followup.accept('enter', {
            fallbackText: promptSuggestion ?? undefined,
          });
          onPromptSuggestionDismiss?.();
          return true;
        }
        if (buffer.text.trim()) {
          // Check if a paste operation occurred recently to prevent accidental auto-submission.
          // Only applies when pasteWorkaround is enabled (Windows or Node < 20), where bracketed
          // paste markers may not work reliably and Enter key events can leak from pasted text.
          // 意図しない自動送信を防ぐため、直前に貼り付けがあったか確認する。
          // pasteWorkaround が有効な場合（Windows または Node < 20）のみ適用する。そうした環境では
          // ブラケットペーストのマーカーが確実に動かず、貼り付けたテキストから Enter のキーイベントが漏れることがある。
          if (pasteWorkaround && recentPasteTime !== null) {
            // Paste occurred recently, ignore this submit to prevent auto-execution
            // 直前に貼り付けがあったので、自動実行を防ぐためこの送信は無視する
            return true;
          }

          // 【補足】カーソル直前の文字が '\\' なら送信せず、バックスラッシュを消して改行を入れる
          // （行末の \ で複数行入力を続けるシェル風の操作）。それ以外なら送信する。
          const [row, col] = buffer.cursor;
          const line = buffer.lines[row];
          const charBefore = col > 0 ? cpSlice(line, col - 1, col) : '';
          if (charBefore === '\\') {
            buffer.backspace();
            buffer.newline();
          } else {
            handleSubmitAndClear(buffer.text);
          }
        }
        return true;
      }

      // Ctrl+V for clipboard paste — image, text, or a copied link
      // Ctrl+V によるクリップボードからの貼り付け — 画像、テキスト、またはコピーしたリンク
      if (keyMatchers[Command.PASTE_CLIPBOARD_IMAGE](key)) {
        handleClipboardPaste();
        return true;
      }

      // Handle backspace with placeholder-aware deletion
      // プレースホルダーを考慮した Backspace の削除処理
      // 【補足】カーソルがプレースホルダー文字列の直後にあれば、1 文字ではなくプレースホルダー全体を消し、
      // pendingPastes からも削除して ID を解放する。
      if (
        pendingPastes.size > 0 &&
        (key.name === 'backspace' ||
          key.sequence === '\x7f' ||
          (key.ctrl && key.name === 'h'))
      ) {
        const text = buffer.text;
        const [row, col] = buffer.cursor;

        // Calculate the offset where the cursor is
        // カーソル位置のオフセット（テキスト先頭からの文字位置）を計算する
        let offset = 0;
        for (let i = 0; i < row; i++) {
          offset += buffer.lines[i].length + 1; // +1 for newline （+1 は改行の分）
        }
        offset += col;

        // Check if we're at the end of any placeholder
        // いずれかのプレースホルダーの末尾にいるか確認する
        for (const placeholder of pendingPastes.keys()) {
          const placeholderStart = offset - placeholder.length;
          if (
            placeholderStart >= 0 &&
            text.slice(placeholderStart, offset) === placeholder
          ) {
            // Delete the entire placeholder
            // プレースホルダー全体を削除する
            buffer.replaceRangeByOffset(placeholderStart, offset, '');
            // Remove from pendingPastes and free the ID for reuse
            // pendingPastes から取り除き、ID を解放して再利用できるようにする
            setPendingPastes((prev) => {
              const next = new Map(prev);
              next.delete(placeholder);
              return next;
            });
            const parsed = parsePlaceholder(placeholder);
            if (parsed) {
              freePlaceholderId(parsed.charCount, parsed.id);
            }
            return true;
          }
        }
        // No placeholder matched — fall through to BaseTextInput's default backspace
        // 一致するプレースホルダーが無い — BaseTextInput の既定の Backspace 処理へ進む
      }

      // Ctrl+U (clear-line) — reset export cycling state so a subsequent
      // manual typing of "/export <fmt>" doesn't mistakenly show the
      // persistent suggestion panel as if the user had cycled.
      // Ctrl+U（行のクリア）— エクスポートの切り替え状態をリセットし、その後手で "/export <fmt>" と入力したときに、
      // ユーザーが切り替え操作をしたかのように常設の提案パネルが誤って表示されないようにする。
      if (key.ctrl && key.name === 'u') {
        exportCompletion.reset();
      }

      // Keys BaseTextInput answers by killing a line or replacing the buffer
      // wholesale (the external editor, the buffer's own undo/redo): a
      // clipboard read started before them must not land in the result.
      // BaseTextInput が行の削除やバッファ全体の置き換えで応答するキー（外部エディター、バッファ自身の
      // undo/redo）: それより前に始まったクリップボード読み取りの結果が、処理後のバッファに入ってはならない。
      if (
        keyMatchers[Command.KILL_LINE_LEFT](key) ||
        keyMatchers[Command.KILL_LINE_RIGHT](key) ||
        keyMatchers[Command.OPEN_EXTERNAL_EDITOR](key) ||
        (key.ctrl && key.name === 'z')
      ) {
        submitEpochRef.current += 1;
      }

      // Ctrl+C with completion active — also reset completion state
      // 補完が有効なときの Ctrl+C — 補完の状態もリセットする
      if (keyMatchers[Command.CLEAR_INPUT](key)) {
        exportCompletion.reset();
        // BaseTextInput empties the buffer on this key; a clipboard read
        // started before the clear must not land in it afterwards.
        // BaseTextInput はこのキーでバッファを空にする。クリア前に始まったクリップボード読み取りの結果が、
        // その後に入ってはならない。
        submitEpochRef.current += 1;
        if (buffer.text.length > 0) {
          resetCompletionState();
        }
        // Fall through to BaseTextInput's default CLEAR_INPUT handler
        // BaseTextInput の既定の CLEAR_INPUT ハンドラーへ進む
      }

      // All remaining keys (readline shortcuts, text input) handled by BaseTextInput
      // Dismiss follow-up suggestion only on printable character input
      // 残りのキー（readline 風のショートカット、文字入力）はすべて BaseTextInput が処理する。
      // フォローアップ提案を取り消すのは、表示可能な文字が入力されたときだけ。
      if (
        buffer.text.length === 0 &&
        availableSuggestion &&
        key.sequence &&
        key.sequence.length === 1 &&
        !key.ctrl &&
        !key.meta
      ) {
        followup.recordKeystroke();
        followup.dismiss();
        onPromptSuggestionDismiss?.();
      }

      if (
        !key.ctrl &&
        !key.meta &&
        !key.paste &&
        ((key.sequence && key.sequence.length === 1) ||
          key.name === 'backspace' ||
          key.name === 'delete')
      ) {
        exportCompletion.markNextTextChangeAsUserInput();
      }
      // NOTE: the former unconditional
      //   `exportCompletion.reset();`
      // at this fallthrough was removed — the phase-2 buffer-text guard above
      // already prevents stale state from affecting non-/export input, and
      // the blanket reset was wiping selection on cursor-only keys such as
      // Home / End / Ctrl+A.
      // 注: 以前ここ（下へ抜ける箇所）にあった無条件の `exportCompletion.reset();` は削除した —
      // 上のフェーズ 2 のバッファテキストのガードが、古い状態が /export 以外の入力に影響するのをすでに防いでおり、
      // 一律のリセットは Home / End / Ctrl+A のようなカーソル移動だけのキーで選択状態を消してしまっていた。
      // 【補足】false を返すと、このキーは BaseTextInput の既定処理（文字の挿入や readline 風の編集）に渡る。
      return false;
    },
    [
      focus,
      buffer,
      completion,
      slashCommands,
      shellModeActive,
      setShellModeActive,
      onClearScreen,
      inputHistory,
      handleSubmitAndClear,
      shellHistory,
      reverseSearchCompletion,
      handleClipboardPaste,
      reportClipboardUnavailable,
      promotePastedImagePaths,
      collapseLargePaste,
      clearPendingPastes,
      resetCompletionState,
      dismissCompletion,
      escPressCount,
      showEscapePrompt,
      resetEscapeState,
      vimHandleInput,
      reverseSearchActive,
      textBeforeReverseSearch,
      cursorPosition,
      recentPasteTime,
      commandSearchActive,
      commandSearchCompletion,
      onToggleShortcuts,
      showShortcuts,
      uiState,
      isAttachmentMode,
      attachments,
      selectedAttachmentIndex,
      handleAttachmentDelete,
      uiActions,
      pasteWorkaround,
      pendingPastes,
      setPendingPastes,
      parsePlaceholder,
      freePlaceholderId,
      agentTabBarFocused,
      contextMenu,
      closeContextMenu,
      bgDialogOpen,
      bgPillFocused,
      hasAgents,
      hasActiveToolConfirmation,
      setAgentTabBarFocused,
      setLivePanelFocused,
      setLivePanelSelectedIndex,
      livePanelFocused,
      livePanelSelectedIndex,
      bgEntries,
      getVisibleBgAgents,
      descendFromComposer,
      hasComposerDescendTarget,
      enterBgDetailFromPanel,
      setBgSelectedIndex,
      followup,
      availableSuggestion,
      onPromptSuggestionDismiss,
      promptSuggestion,
      exportCompletion,
      isHistoryRestoredText,
      showCompletionSuggestions,
      categoryTabsVisible,
      voiceInput,
      targetDir,
      arrowKeysScrollTranscript,
      scrollActions,
    ],
  );

  // 【補足】入力欄の 1 表示行を描画する関数（BaseTextInput の renderLine に渡す）。処理内容:
  // 1. 表示行 → 論理行の対応（visualToLogicalMap）から、元の論理行と開始桁を求める
  // 2. parseInputForHighlighting で /コマンド や @ファイル をトークン化し、表示範囲分のセグメントを作る
  // 3. カーソル位置の文字をソフトウェアカーソル（反転表示）で描く
  // 4. カーソルが行末なら、ゴーストテキスト（補完候補）を薄く表示する
  // 文字数は cpLen / cpSlice（コードポイント単位）で数え、絵文字などのサロゲートペアを壊さないようにしている。
  const renderLineWithHighlighting = useCallback(
    (opts: RenderLineOptions): React.ReactNode => {
      const {
        lineText,
        isOnCursorLine,
        cursorCol: cursorVisualColAbsolute,
        showCursor: showCursorOpt,
        absoluteVisualIndex,
        buffer: buf,
      } = opts;
      const mapEntry = buf.visualToLogicalMap[absoluteVisualIndex];
      const [logicalLineIdx, logicalStartCol] = mapEntry;
      const logicalLine = buf.lines[logicalLineIdx] || '';
      const tokens = parseInputForHighlighting(
        logicalLine,
        logicalLineIdx,
        slashCommands,
      );

      const visualStart = logicalStartCol;
      const visualEnd = logicalStartCol + cpLen(lineText);
      const segments = buildSegmentsForVisualSlice(
        tokens,
        visualStart,
        visualEnd,
      );

      const renderedLine: React.ReactNode[] = [];
      let charCount = 0;
      segments.forEach((seg, segIdx) => {
        const segLen = cpLen(seg.text);
        let display = seg.text;

        if (isOnCursorLine) {
          const segStart = charCount;
          const segEnd = segStart + segLen;
          if (
            cursorVisualColAbsolute >= segStart &&
            cursorVisualColAbsolute < segEnd
          ) {
            const charToHighlight = cpSlice(
              seg.text,
              cursorVisualColAbsolute - segStart,
              cursorVisualColAbsolute - segStart + 1,
            );
            const highlighted = showCursorOpt
              ? renderSoftwareCursor(charToHighlight)
              : charToHighlight;
            display =
              cpSlice(seg.text, 0, cursorVisualColAbsolute - segStart) +
              highlighted +
              cpSlice(seg.text, cursorVisualColAbsolute - segStart + 1);
          }
          charCount = segEnd;
        }

        const color =
          seg.type === 'command' || seg.type === 'file'
            ? theme.text.accent
            : theme.text.primary;

        renderedLine.push(
          <Text key={`token-${segIdx}`} color={color}>
            {display}
          </Text>,
        );
      });

      if (isOnCursorLine && cursorVisualColAbsolute === cpLen(lineText)) {
        // Check for mid-input ghost text (only renders when cursor is at end of input)
        // 入力途中のゴーストテキストを確認する（カーソルが入力の末尾にあるときだけ描画する）
        const ghostText = midInputGhostTextRef.current;
        if (ghostText && showCursorOpt && ghostText.text.length > 0) {
          if (ghostText.showCursorBeforeText) {
            renderedLine.push(
              <Text key="ghost-cursor">{renderSoftwareCursor(' ')}</Text>,
            );
            renderedLine.push(
              <Text key="ghost-rest" color={theme.text.secondary}>
                {ghostText.text}
              </Text>,
            );
          } else {
            // First ghost char: software cursor. Rest: dimmed gray.
            // ゴーストの最初の 1 文字はソフトウェアカーソルで、残りは薄い灰色で描く。
            const firstChar = ghostText.text[0]!;
            const rest = ghostText.text.slice(firstChar.length);
            renderedLine.push(
              <Text key="ghost-cursor">{renderSoftwareCursor(firstChar)}</Text>,
            );
            if (rest.length > 0) {
              renderedLine.push(
                <Text key="ghost-rest" color={theme.text.secondary}>
                  {rest}
                </Text>,
              );
            }
          }
          renderedLine.push(<Text key="ghost-zwsp">{`\u200B`}</Text>);
        } else {
          // Add zero-width space after cursor to prevent Ink from trimming trailing whitespace
          // Ink が末尾の空白を削らないよう、カーソルの後ろにゼロ幅スペース（\u200B）を付ける
          renderedLine.push(
            <Text key={`cursor-end-${cursorVisualColAbsolute}`}>
              {showCursorOpt ? renderSoftwareCursor(' ') + '\u200B' : ' \u200B'}
            </Text>,
          );
        }
      }

      return <Text>{renderedLine}</Text>;
    },
    [slashCommands],
  );

  // 【補足】いま有効な補完の情報源を選ぶ: プロンプト履歴の逆検索 → シェル履歴の逆検索 → 通常の補完 の順。
  // エクスポート補完が提案を持っていればそれを優先して SuggestionsDisplay に渡す（suggestionDisplayProps）。
  const getActiveCompletion = () => {
    if (commandSearchActive) return commandSearchCompletion;
    if (reverseSearchActive) return reverseSearchCompletion;
    return completion;
  };

  const activeCompletion = getActiveCompletion();
  const shouldUseExportSuggestions =
    !commandSearchActive && !reverseSearchActive && !isHistoryRestoredText;
  const suggestionDisplayProps =
    shouldUseExportSuggestions && exportCompletion.suggestionDisplayProps
      ? exportCompletion.suggestionDisplayProps
      : {
          suggestions: activeCompletion.suggestions,
          activeIndex: activeCompletion.activeSuggestionIndex,
          isLoading: activeCompletion.isLoadingSuggestions,
          scrollOffset: activeCompletion.visibleStartIndex,
        };
  const shouldShowSuggestions =
    (shouldUseExportSuggestions && exportCompletion.shouldShowSuggestions) ||
    (!isHistoryRestoredText || commandSearchActive || reverseSearchActive
      ? activeCompletion.showSuggestions
      : false);

  // Mouse hover/select must target the SAME completion source that builds
  // suggestionDisplayProps. For reverse/command search, selecting also resets
  // that controller and exits search mode, mirroring keyboard acceptance.
  // Export completion has no index-based handler, so mouse selection is left
  // disabled for it (handlers are undefined when its suggestions are shown).
  // マウスのホバー/選択は、suggestionDisplayProps を組み立てるのと「同じ」補完の情報源を対象にしなければならない。
  // 逆検索/コマンド検索では、選択するとそのコントローラーもリセットして検索モードを抜ける（キーボードでの確定と同じ）。
  // エクスポート補完にはインデックスによるハンドラーが無いので、マウスでの選択は無効のままにする
  // （その提案が表示されている間はハンドラーが undefined になる）。
  const suggestionsFromExport =
    shouldUseExportSuggestions && !!exportCompletion.suggestionDisplayProps;
  const handleSuggestionHover = useCallback(
    (index: number) => {
      if (commandSearchActive) {
        commandSearchCompletion.setActiveSuggestionIndex(index);
      } else if (reverseSearchActive) {
        reverseSearchCompletion.setActiveSuggestionIndex(index);
      } else {
        completion.setActiveSuggestionIndex(index);
      }
    },
    [
      commandSearchActive,
      reverseSearchActive,
      commandSearchCompletion,
      reverseSearchCompletion,
      completion,
    ],
  );
  const handleSuggestionSelect = useCallback(
    (index: number) => {
      if (commandSearchActive || reverseSearchActive) {
        const isCommandSearch = commandSearchActive;
        const sc = isCommandSearch
          ? commandSearchCompletion
          : reverseSearchCompletion;
        uiActions.invalidateSubmittedPromptProvenance();
        // A click accepts the suggestion, which replaces the buffer —
        // mirror the keyboard accept's epoch bump so an in-flight clipboard
        // read is superseded here too.
        // クリックは提案を確定し、バッファを置き換える — キーボードでの確定と同じくエポックを進め、
        // ここでも処理中のクリップボード読み取りより優先させる。
        submitEpochRef.current += 1;
        sc.handleAutocomplete(index);
        sc.resetCompletionState();
        (isCommandSearch ? setCommandSearchActive : setReverseSearchActive)(
          false,
        );
      } else {
        // Mirror the keyboard accept path (acceptActiveCompletionSuggestion +
        // the ACCEPT_SUGGESTION handler) so a click behaves like Enter on the
        // highlighted suggestion. Capture the suggestion BEFORE
        // handleAutocomplete mutates the buffer/suggestions.
        // キーボードでの確定経路（acceptActiveCompletionSuggestion + ACCEPT_SUGGESTION のハンドラー）と同じにし、
        // クリックがハイライトされた候補の上での Enter と同じ挙動になるようにする。handleAutocomplete が
        // バッファ/候補を変更する「前」に候補を控えておく。
        const accepted =
          index >= 0 && index < completion.suggestions.length
            ? completion.suggestions[index]
            : undefined;
        submitEpochRef.current += 1;
        completion.handleAutocomplete(index);
        exportCompletion.navigatedRef.current = false;
        setExpandedSuggestionIndex(-1);
        // For @folder paths, dismiss the completion so the dropdown stays
        // closed (folder paths append no trailing space, so the @ pattern
        // would otherwise re-match and re-open it).
        // @フォルダのパスでは、補完を閉じてドロップダウンが閉じたままになるようにする（フォルダのパスは末尾に
        // 空白を付けないので、そうしないと @ のパターンが再びマッチしてドロップダウンが再び開いてしまう）。
        if (
          accepted?.isDirectory &&
          completion.completionMode === CompletionMode.AT
        ) {
          dismissCompletion();
        }
        // A click is an explicit accept (the mouse equivalent of Enter, never
        // Tab), so honor submitOnAccept unconditionally — clicking a leaf
        // command like `/skills` submits it and opens the dialog in one click,
        // matching the keyboard behavior.
        // クリックは明示的な確定（Enter に相当するマウス操作で、Tab には決して相当しない）なので、submitOnAccept を
        // 無条件に尊重する — `/skills` のような末端コマンドをクリックすると、1 回のクリックで送信してダイアログが開き、
        // キーボードでの挙動と一致する。
        if (accepted?.submitOnAccept) {
          handleSubmitAndClear(`/${accepted.value}`);
        }
      }
    },
    [
      commandSearchActive,
      reverseSearchActive,
      commandSearchCompletion,
      reverseSearchCompletion,
      completion,
      exportCompletion,
      dismissCompletion,
      handleSubmitAndClear,
      setExpandedSuggestionIndex,
      setCommandSearchActive,
      setReverseSearchActive,
      uiActions,
    ],
  );
  // 【補足】補完候補のカテゴリタブ（SuggestionsDisplay の上部）をクリックで選んだときの処理。
  const handleCategorySelect = useCallback(
    (category: SuggestionCategory | 'all') => {
      completion.selectCategory(category);
      setExpandedSuggestionIndex(-1);
    },
    [completion],
  );

  // Whether any input-side handler would consume a Tab keystroke. AppContainer
  // feeds this into useAutoAcceptIndicator's `shouldBlockTab` so the
  // Windows-only "bare Tab cycles approval mode" fallback doesn't double-fire
  // alongside an input-area Tab handler. See issue #4171.
  //
  // Note on reverse/command-search: when those overlays have matches, their
  // `showSuggestions` flag flows into `shouldShowSuggestions` above and Tab IS
  // consumed (ACCEPT_SUGGESTION_REVERSE_SEARCH). When they are active with no
  // matches, Tab is not consumed — so the bare `reverseSearchActive` /
  // `commandSearchActive` flags are intentionally NOT included here.
  // Mirror exactly when the Tab/Right/Enter handlers actually consume the key:
  // the buffer must be empty and a suggestion must be available (either from the
  // followup controller or the `promptSuggestion` prop after type-then-delete).
  // Tying this to `buffer.text.length === 0` — the same gate the handlers use —
  // keeps Windows Tab approval-mode cycling correct: as soon as the user types,
  // this drops to false; deleting back to empty restores it.
  //
  // 日本語
  // 入力側のいずれかのハンドラーが Tab キーを消費するかどうか。AppContainer はこれを useAutoAcceptIndicator の
  // `shouldBlockTab` に渡し、Windows 専用の「素の Tab で承認モードを切り替える」フォールバックが、入力領域の
  // Tab ハンドラーと一緒に二重に発火しないようにする。issue #4171 を参照。
  //
  // 逆検索/コマンド検索についての注意: それらのオーバーレイに一致があるときは、その `showSuggestions` フラグが
  // 上の `shouldShowSuggestions` に流れ込み、Tab は消費される（ACCEPT_SUGGESTION_REVERSE_SEARCH）。一致が無い状態で
  // 有効になっているときは Tab は消費されない — したがって素の `reverseSearchActive` / `commandSearchActive` フラグは
  // 意図的にここに含めていない。
  // Tab/→/Enter のハンドラーが実際にキーを消費する条件と完全に一致させる: バッファが空で、提案が利用可能
  // （フォローアップのコントローラー由来、または入力してから消した後の `promptSuggestion` プロパティ由来）であること。
  // ハンドラーと同じ条件である `buffer.text.length === 0` に結び付けることで、Windows の Tab による承認モード切り替えが
  // 正しく保たれる: ユーザーが入力したらすぐにこれは false になり、消して空に戻すと元に戻る。
  const hasTabConsumer =
    shouldShowSuggestions ||
    (buffer.text.length === 0 && Boolean(availableSuggestion)) ||
    Boolean(completion.midInputGhostText?.acceptText);

  // Narrow signal — autocomplete dropdown only. Composer hides Footer /
  // KeyboardShortcuts when this is true because the dropdown competes for
  // the same vertical space. Followup / ghost text are inline within the
  // input box and must NOT hide the Footer (#4308 review).
  // 狭い信号 — 補完ドロップダウンのみ。ドロップダウンは同じ縦の領域を取り合うので、これが true のとき Composer は
  // Footer / KeyboardShortcuts を隠す。フォローアップやゴーストテキストは入力ボックス内にインライン表示されるので、
  // Footer を隠してはならない（#4308 のレビュー）。
  useEffect(() => {
    onSuggestionsVisibilityChange?.(shouldShowSuggestions);
  }, [shouldShowSuggestions, onSuggestionsVisibilityChange]);

  // Broad signal — any Tab consumer. Reset to false on unmount (e.g. when
  // InputPrompt unmounts during streaming) so AppContainer's stale
  // `hasTabConsumer` doesn't keep blocking Windows Tab approval-mode cycling
  // while there is no input area to consume the keystroke.
  // 広い信号 — 何らかの Tab の消費者。アンマウント時（例: ストリーミング中に InputPrompt がアンマウントされるとき）は
  // false に戻し、キーを消費する入力領域が無いのに、AppContainer に残った古い `hasTabConsumer` が Windows の Tab による
  // 承認モード切り替えを妨げ続けないようにする。
  useEffect(() => {
    onTabConsumerChange?.(hasTabConsumer);
    return () => onTabConsumerChange?.(false);
  }, [hasTabConsumer, onTabConsumerChange]);

  // Trigger prompt suggestion when prop changes
  // プロパティが変わったらプロンプト提案を反映する
  // 【補足】下の eslint-disable の理由（英語の `--` 以降）: プロパティが変わったときだけ発火させたいので、
  // followup を依存配列に含めない（含めると followup の変化のたびに提案が上書きされる）。
  useEffect(() => {
    followup.setSuggestion(promptSuggestion ?? null);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only trigger on prop change
  }, [promptSuggestion]);

  // 【補足】入力欄の左端の記号（prefix）と枠線の色・状態ラベルを決める。シェルモードなら '!'、逆検索中は '(r:)'、
  // それ以外は承認モード（YOLO / AUTO_EDIT / AUTO など）に応じた記号と色（approvalModeVisuals.ts）、既定は '>'。
  const approvalModePromptStyle = !shellModeActive
    ? getApprovalModePromptStyle(approvalMode)
    : undefined;

  let statusColor: string | undefined;
  let statusText = '';
  if (shellModeActive) {
    statusColor = theme.ui.symbol;
    statusText = t('Shell mode');
  } else if (approvalModePromptStyle?.color) {
    statusColor = approvalModePromptStyle.color;
    if (approvalMode === ApprovalMode.YOLO) {
      statusText = t('YOLO mode');
    } else if (approvalMode === ApprovalMode.AUTO_EDIT) {
      statusText = t('Accepting edits');
    } else if (approvalMode === ApprovalMode.AUTO) {
      statusText = t('Auto mode');
    }
  }

  const borderColor =
    isShellFocused && !isEmbeddedShellFocused && !agentTabBarFocused
      ? (statusColor ?? theme.border.focused)
      : theme.border.default;

  const voiceStatusLabel =
    voiceInput.status === 'recording'
      ? t('Voice: recording')
      : voiceInput.status === 'transcribing'
        ? t('Voice: transcribing')
        : voiceInput.status === 'refining'
          ? t('Voice: refining')
          : undefined;

  const prefixNode = (
    <Text
      color={statusColor ?? theme.text.accent}
      aria-label={statusText || undefined}
    >
      {shellModeActive ? (
        reverseSearchActive ? (
          <Text color={theme.text.link} aria-label={SCREEN_READER_USER_PREFIX}>
            (r:){' '}
          </Text>
        ) : (
          '!'
        )
      ) : commandSearchActive ? (
        <Text color={theme.text.accent}>(r:) </Text>
      ) : approvalModePromptStyle ? (
        approvalModePromptStyle.prefix
      ) : (
        '>'
      )}{' '}
    </Text>
  );

  // Calculate prefix width for physical cursor positioning
  // 物理カーソルの位置決めのため、prefix の表示幅を計算する
  const prefixWidth = shellModeActive
    ? reverseSearchActive
      ? 6 // "(r:) " (inner) + " " (outer) = 6 cols （内側の "(r:) " + 外側の " " = 6 桁）
      : 2 // "! " = 2 chars （"! " で 2 文字）
    : commandSearchActive
      ? 6 // "(r:) " (inner) + " " (outer) = 6 cols （内側の "(r:) " + 外側の " " = 6 桁）
      : approvalMode === ApprovalMode.YOLO
        ? 2 // "* " = 2 chars （"* " で 2 文字）
        : 2; // "> " = 2 chars （"> " で 2 文字）

  // 【補足】描画構成（上から）: 添付一覧 → 音声入力インジケーター → 入力欄本体（BaseTextInput）→
  // 補完候補（SuggestionsDisplay）→ 添付の操作ヒント。
  // JSX 内の既存コメント {/* Attachment hints - ... */} の訳: 添付のヒント — 添付があり、候補が表示されていないときに出す。
  return (
    <>
      {attachments.length > 0 && (
        <Box marginLeft={2} marginBottom={0}>
          <Text color={theme.text.secondary}>{t('Attachments: ')}</Text>
          {attachments.map((att, idx) => (
            <Text
              key={att.id}
              color={
                isAttachmentMode && idx === selectedAttachmentIndex
                  ? theme.status.success
                  : theme.text.secondary
              }
            >
              [{att.filename}]{idx < attachments.length - 1 ? ' ' : ''}
            </Text>
          ))}
        </Box>
      )}
      <VoiceIndicator
        status={voiceInput.status}
        interimText={voiceInput.interimText}
        audioLevel={voiceInput.audioLevel}
      />
      <BaseTextInput
        buffer={buffer}
        onSubmit={handleSubmitAndClear}
        onKeypress={handleInput}
        showCursor={showCursor}
        placeholder={availableSuggestion ?? placeholder}
        prefix={prefixNode}
        prefixWidth={prefixWidth}
        borderColor={borderColor}
        topRightLabel={voiceStatusLabel ?? uiState.sessionName ?? undefined}
        isActive={!isEmbeddedShellFocused}
        renderLine={renderLineWithHighlighting}
        mouseEnabled={mouseInteractionsEnabled}
      />
      {shouldShowSuggestions && (
        <Box marginLeft={2} marginRight={2}>
          <SuggestionsDisplay
            suggestions={suggestionDisplayProps.suggestions}
            activeIndex={suggestionDisplayProps.activeIndex}
            isLoading={suggestionDisplayProps.isLoading}
            width={suggestionsWidth}
            scrollOffset={suggestionDisplayProps.scrollOffset}
            userInput={buffer.text}
            mode={
              buffer.text.startsWith('/') &&
              !reverseSearchActive &&
              !commandSearchActive
                ? 'slash'
                : 'reverse'
            }
            expandedIndex={expandedSuggestionIndex}
            mouseEnabled={mouseInteractionsEnabled}
            activeCategory={
              suggestionsFromExport ||
              commandSearchActive ||
              reverseSearchActive
                ? undefined
                : completion.activeCategory
            }
            availableCategories={
              categoryTabsVisible ? completion.availableCategories : undefined
            }
            onHoverIndex={
              suggestionsFromExport ? undefined : handleSuggestionHover
            }
            onSelectIndex={
              suggestionsFromExport ? undefined : handleSuggestionSelect
            }
            onSelectCategory={
              suggestionsFromExport ||
              commandSearchActive ||
              reverseSearchActive
                ? undefined
                : handleCategorySelect
            }
          />
        </Box>
      )}
      {/* Attachment hints - show when there are attachments and no suggestions visible */}
      {attachments.length > 0 && !shouldShowSuggestions && (
        <Box marginLeft={2} marginRight={2}>
          <Text color={theme.text.secondary}>
            {isAttachmentMode
              ? t('← → select, Delete to remove, ↓ to exit')
              : t('↑ to manage attachments')}
          </Text>
        </Box>
      )}
    </>
  );
};
