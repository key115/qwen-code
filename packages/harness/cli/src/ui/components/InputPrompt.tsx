/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { useThemeRevision } from '../hooks/useThemeRevision.js';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useState,
  useRef,
  useMemo,
} from 'react';
import { Box, Text, type DOMElement } from 'ink';
import {
  SuggestionsDisplay,
  MAX_SUGGESTIONS_TO_SHOW,
  MAX_WIDTH,
  type SuggestionsDisplayProps,
} from './SuggestionsDisplay.js';
import { theme, resolveThemeColor } from '../semantic-colors.js';
import { useInputHistory } from '../hooks/useInputHistory.js';
import { escapeAtSymbols } from '../utils/atMentionUtils.js';
import {
  type TextBuffer,
  expandPastePlaceholders,
  getTransformUnderCursor,
} from './shared/text-buffer.js';
import {
  cpSlice,
  cpLen,
  toCodePoints,
  cpIndexToOffset,
  containsControlCharacters,
} from '../utils/textUtils.js';
import chalk from 'chalk';
import stringWidth from 'string-width';
import { useShellHistory } from '../hooks/useShellHistory.js';
import { useHistorySearch } from '../hooks/useHistorySearch.js';
import {
  useCommandCompletion,
  CompletionMode,
} from '../hooks/useCommandCompletion.js';
import { useNextActionSuggestions } from '../hooks/useNextActionSuggestions.js';
import { type Key } from '../hooks/useKeypress.js';
import { shouldSubmitFastReturnAfterInsertable } from '../contexts/KeypressContext.js';
import { useRegisterKeyboardContext } from '../contexts/KeyboardContextRegistry.js';
import {
  useRegisterActionHandlers,
  useRegisterFallbackHandler,
} from '../contexts/ActionHandlerRegistry.js';
import { Command } from '../key/keyMatchers.js';
import type {
  CommandContext,
  SlashCommand,
  SlashCommandSource,
} from '../commands/types.js';
import {
  runLogger,
  type Config,
  type PermissionMode,
  type PastedContent,
  permissionModeColor,
  isVisionSupportedModel,
  findStandaloneUltracodeRanges,
  type UltracodeKeywordRange,
} from '@qwen-code/core';
import {
  parseInputForHighlighting,
  parseSegmentsFromTokens,
} from '../utils/highlight.js';
import {
  isAutoExecutableCommand,
  isSlashCommand,
} from '../utils/commandUtils.js';
import { parseSlashCommand } from '../../utils/commands.js';
import { SCREEN_READER_USER_PREFIX } from '../textConstants.js';
import { useUIState } from '../contexts/UIStateContext.js';
import { useModel } from '../contexts/ConfigContext.js';
import { useInputState } from '../contexts/InputContext.js';
import {
  appEvents,
  AppEvent,
  TransientMessageType,
} from '../../utils/events.js';
import { useSettingsStore } from '../contexts/SettingsContext.js';
import { StreamingState } from '../types.js';
import { useUIActions } from '../contexts/UIActionsContext.js';
import { useIsHelpDismissKey } from '../utils/shortcutsHelp.js';
import { useRepeatedKeyPress } from '../hooks/useRepeatedKeyPress.js';
import { usePasteExpansion } from '../hooks/usePasteExpansion.js';
import {
  useClipboardPaste,
  insertPastedImageFilePaths,
} from '../hooks/useClipboardPaste.js';
import {
  extractPastedImagePaths,
  mayContainPastedFilePaths,
} from '../utils/clipboardUtils.js';
import {
  hasPendingClipboardImages,
  materializePendingClipboardImages,
} from '../utils/clipboardImageCapture.js';
import {
  useKeyBindingConfig,
  useKeyMatchers,
} from '../hooks/useKeyMatchers.js';
import { formatCommand } from '../key/keybindingUtils.js';
import { useVim } from '../hooks/vim.js';
import { resolveColor } from '../themes/color-utils.js';
import { useDeclaredCursor } from '../../ink/hooks/use-declared-cursor.js';
import { InputFrame } from './shared/InputFrame.js';
import {
  useSpellcheckHighlights,
  splitTextBySpellcheckSpans,
} from '../hooks/useSpellcheckHighlights.js';
import type { WorkflowKeywordStatus } from './StatusRow.js';
import {
  getLocalizedPermissionModeTitle,
  useI18nService,
} from '../i18n/index.js';

/**
 * Convert a hex color string to an SGR foreground color escape sequence.
 * Emits SET codes only (no close/reset) so the tokenizer tracks continuous style.
 */
// 16進表記の色を、前景色を設定する SGR エスケープシーケンスに変換する。
// トークナイザーが色の継続を追えるよう、色を設定するコードだけを出力する。
function hexToSgrFg(hex: string): string {
  const [r, g, b] = hexToRgb(hex);
  return `\x1b[38;2;${r};${g};${b}m`;
}

/**
 * Convert a hex color string to an SGR background color escape sequence.
 * Emits SET codes only (no close/reset) so the tokenizer tracks continuous style.
 */
// 16進表記の色を、背景色を設定する SGR エスケープシーケンスに変換する。
// トークナイザーが色の継続を追えるよう、色を設定するコードだけを出力する。
function hexToSgrBg(hex: string): string {
  const [r, g, b] = hexToRgb(hex);
  return `\x1b[48;2;${r};${g};${b}m`;
}

/**
 * Parse a hex color string (#RGB or #RRGGBB) to [R, G, B] values.
 */
// 3桁または6桁の16進色から、赤・緑・青の値を取り出す。
function hexToRgb(hex: string): [number, number, number] {
  let h = hex.replace('#', '');
  if (h.length === 3) {
    h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
  }
  return [
    parseInt(h.substring(0, 2), 16),
    parseInt(h.substring(2, 4), 16),
    parseInt(h.substring(4, 6), 16),
  ];
}

/**
 * Returns if the terminal can be trusted to handle paste events atomically
 * rather than potentially sending multiple paste events separated by line
 * breaks which could trigger unintended command execution.
 */
// 端末が貼り付けを1つのイベントとして扱えるかを判定する。
// 貼り付けが改行で区切られた複数イベントとして届くと、意図せずコマンドが実行される可能性がある。
export function isTerminalPasteTrusted(
  kittyProtocolSupported: boolean,
): boolean {
  // Ideally we could trust all VSCode family terminals as well but it appears
  // we cannot as Cursor users on windows reported being impacted by this
  // issue (https://github.com/google-gemini/gemini-cli/issues/3763).
  // VS Code 系の端末を一律に信頼するのは避ける。
  // Windows の Cursor で同じ問題に遭遇した報告があるため。
  return kittyProtocolSupported;
}

export interface InputPromptProps {
  onSubmit: (
    value: string,
    imagePastedContents: Record<number, PastedContent>,
    preExpansionText?: string,
    slashCommandSource?: SlashCommandSource,
    suppressWorkflowKeyword?: boolean,
  ) => Promise<boolean> | boolean | void;
  onClearScreen: () => void;
  config: Config;
  slashCommands: readonly SlashCommand[];
  slashCommandCatalogReady?: boolean;
  commandContext: CommandContext;
  placeholder?: string;
  focus?: boolean;
  setShellModeActive: (value: boolean) => void;
  permissionMode: PermissionMode;
  onEscapePromptChange?: (showPrompt: boolean) => void;
  onDoubleEscapeEmpty?: () => void;
  onSuggestionsVisibilityChange?: (visible: boolean) => void;
  onFooterSuggestionsChange?: (
    suggestions: SuggestionsDisplayProps | null,
  ) => void;
  onFooterSuggestionsRelease?: () => void;
  onHistoryDownOverflow?: () => boolean;
  onWorkflowKeywordStatusChange?: (
    status: WorkflowKeywordStatus | null,
  ) => void;
  setQueueErrorMessage: (message: string | null) => void;
  streamingState: StreamingState;
  popAllMessages?: () => string | undefined;
  onQueueMessage?: (
    message: string,
    options?: {
      pastedContents?: Record<number, PastedContent>;
      preExpansionText?: string;
      suppressWorkflowKeyword?: boolean;
    },
  ) => void;
  suggestionsPosition?: 'above' | 'below' | 'footer';
}

// The input content, input container, and input suggestions list may have different widths
// 入力する本文、入力欄の外枠、入力候補の一覧では、使える幅が異なる場合がある。
export const calculatePromptWidths = (mainContentWidth: number) => {
  const FRAME_PADDING_AND_BORDER = 4; // Border (2) + padding (2)（左右の枠線に合計2桁、内側の余白に合計2桁を使う。）
  const PROMPT_PREFIX_WIDTH = 2; // '> ' or '! '（通常入力またはシェル入力の記号と、その後の空白。）

  const FRAME_OVERHEAD = FRAME_PADDING_AND_BORDER + PROMPT_PREFIX_WIDTH;
  const suggestionsWidth = Math.max(20, mainContentWidth);

  return {
    inputWidth: Math.max(mainContentWidth - FRAME_OVERHEAD, 1),
    containerWidth: mainContentWidth,
    suggestionsWidth,
    frameOverhead: FRAME_OVERHEAD,
  } as const;
};

const DOUBLE_TAB_CLEAN_UI_TOGGLE_WINDOW_MS = 350;

/**
 * Attempt to toggle expansion of a paste placeholder in the buffer.
 * Returns true if a toggle action was performed or hint was shown, false otherwise.
 */
// バッファ内の貼り付けの仮表示を展開または折りたたむ。
// 切り替えたか操作ヒントを表示した場合は true、それ以外は false を返す。
export function tryTogglePasteExpansion(buffer: TextBuffer): boolean {
  if (!buffer.pastedContent || Object.keys(buffer.pastedContent).length === 0) {
    return false;
  }

  const [row, col] = buffer.cursor;

  // 1. Check if cursor is on or immediately after a collapsed placeholder
  // まず、カーソルが折りたたみ中の仮表示の上か、その直後にあるかを調べる。
  const transform = getTransformUnderCursor(
    row,
    col,
    buffer.transformationsByLine,
    { includeEdge: true },
  );
  if (transform?.type === 'paste' && transform.id) {
    buffer.togglePasteExpansion(transform.id, row, col);
    return true;
  }

  // 2. Check if cursor is inside an expanded paste region — collapse it
  // 次に、カーソルが展開済みの貼り付け範囲内にあれば折りたたむ。
  const expandedId = buffer.getExpandedPasteAtLine(row);
  if (expandedId) {
    buffer.togglePasteExpansion(expandedId, row, col);
    return true;
  }

  // 3. Placeholders exist but cursor isn't on one — don't consume the key.
  // This allows Ctrl+O to bubble up to AppContainer's fold toggle (SHOW_MORE_LINES).
  // 仮表示があってもカーソルがそこにないときは、キーをここで消費しない。
  // Ctrl+O が AppContainer の折りたたみ切り替え操作 SHOW_MORE_LINES に届くようにする。
  return false;
}

function getSingleLineCoalescedSubmitText(sequence: string): string | null {
  const suffix = sequence.endsWith('\r\n')
    ? '\r\n'
    : sequence.endsWith('\r')
      ? '\r'
      : null;

  if (!suffix) {
    return null;
  }

  const text = sequence.slice(0, -suffix.length);

  // Control characters mean this is an escape sequence the parser did not
  // recognize, not typed text — submitting it would send invisible bytes as a
  // message (the emptiness guards downstream all use trim(), which keeps them).
  // 制御文字を含む入力は、通常の打鍵ではなくパーサーが認識できなかったエスケープシーケンスを表す。
  // 後続の空入力判定が使う trim() では取り除けないため、そのまま送ると見えないバイト列がメッセージになってしまう。
  if (
    !text ||
    text.endsWith('\\') ||
    /[\r\n]/.test(text) ||
    containsControlCharacters(text)
  ) {
    return null;
  }

  return text;
}

function previewSingleLineInsert(buffer: TextBuffer, text: string): string {
  const lines = buffer.lines.length > 0 ? [...buffer.lines] : [''];
  const [cursorRow, cursorCol] = buffer.cursor;
  const row = Math.min(Math.max(cursorRow, 0), lines.length - 1);
  const line = lines[row] ?? '';
  const col = Math.min(Math.max(cursorCol, 0), cpLen(line));

  lines[row] = cpSlice(line, 0, col) + text + cpSlice(line, col);

  return lines.join('\n');
}

function getKeywordRangesByLine(
  lines: readonly string[],
  ranges: readonly UltracodeKeywordRange[],
): Map<number, UltracodeKeywordRange[]> {
  const byLine = new Map<number, UltracodeKeywordRange[]>();
  let lineStart = 0;
  lines.forEach((line, lineIndex) => {
    const lineLength = cpLen(line);
    const lineRanges = ranges
      .filter(
        (range) =>
          range.start >= lineStart && range.end <= lineStart + lineLength,
      )
      .map((range) => ({
        start: range.start - lineStart,
        end: range.end - lineStart,
      }));
    if (lineRanges.length > 0) byLine.set(lineIndex, lineRanges);
    lineStart += lineLength + 1;
  });
  return byLine;
}

function splitRunByKeywordRanges(
  text: string,
  transformedStart: number,
  transformedToLogicalMap: readonly number[] | undefined,
  ranges: readonly UltracodeKeywordRange[],
): Array<{ text: string; keyword: boolean }> {
  if (ranges.length === 0 || text.length === 0) {
    return [{ text, keyword: false }];
  }
  const result: Array<{ text: string; keyword: boolean }> = [];
  for (const [offset, char] of toCodePoints(text).entries()) {
    const transformedOffset = transformedStart + offset;
    const logicalOffset =
      transformedToLogicalMap?.[transformedOffset] ?? transformedOffset;
    const keyword = ranges.some(
      (range) => logicalOffset >= range.start && logicalOffset < range.end,
    );
    const previous = result.at(-1);
    if (previous?.keyword === keyword) {
      previous.text += char;
    } else {
      result.push({ text: char, keyword });
    }
  }
  return result;
}

export const InputPrompt: React.FC<InputPromptProps> = ({
  onSubmit,
  onClearScreen: _onClearScreen,
  config,
  slashCommands,
  slashCommandCatalogReady = true,
  commandContext,
  placeholder = '  Type your message or @path/to/file',
  focus = true,
  setShellModeActive,
  permissionMode,
  onEscapePromptChange,
  onDoubleEscapeEmpty,
  onSuggestionsVisibilityChange,
  onFooterSuggestionsChange,
  onFooterSuggestionsRelease,
  onHistoryDownOverflow,
  onWorkflowKeywordStatusChange,
  setQueueErrorMessage,
  streamingState,
  popAllMessages,
  onQueueMessage,
  suggestionsPosition = 'below',
}) => {
  useThemeRevision();
  const i18n = useI18nService();
  const inputState = useInputState();
  const {
    buffer,
    userMessages,
    shellModeActive,
    inputWidth,
    suggestionsWidth,
    stash,
  } = inputState;
  const { toggleStash, markRestorePending } = stash;
  const isHelpDismissKey = useIsHelpDismissKey();
  const keyMatchers = useKeyMatchers();
  const keyBindingConfig = useKeyBindingConfig();
  const { settings: settingsState } = useSettingsStore();
  const settings = settingsState.merged;
  const { setShortcutsHelpVisible, sendQueuedNow } = useUIActions();
  const {
    terminalWidth,
    shortcutsHelpVisible,
    activeShellId,
    modelNextActionSuggestions,
    currentModel,
    hasSessionBinding,
    isModelTurnActive,
    sessionName,
  } = useUIState();
  const listedModel = useModel(config, currentModel);
  const [suppressCompletion, setSuppressCompletion] = useState(false);
  const [suppressWorkflowKeyword, setSuppressWorkflowKeyword] = useState(false);
  const workflowKeywordRanges = useMemo(
    () =>
      !shellModeActive &&
      config.getWorkflowKeywordTriggerEnabled() &&
      config.isWorkflowToolAvailable()
        ? findStandaloneUltracodeRanges(buffer.text)
        : [],
    [buffer.text, config, shellModeActive],
  );
  const workflowKeywordRangesByLine = useMemo(
    () => getKeywordRangesByLine(buffer.lines, workflowKeywordRanges),
    [buffer.lines, workflowKeywordRanges],
  );
  const hasWorkflowKeyword = workflowKeywordRanges.length > 0;
  const workflowKeywordToggleHint =
    formatCommand(Command.WORKFLOW_KEYWORD_TOGGLE, keyBindingConfig) || 'Alt+W';
  useEffect(() => {
    if (!hasWorkflowKeyword && suppressWorkflowKeyword) {
      setSuppressWorkflowKeyword(false);
    }
  }, [hasWorkflowKeyword, suppressWorkflowKeyword]);
  useEffect(() => {
    onWorkflowKeywordStatusChange?.(
      hasWorkflowKeyword
        ? {
            suppressed: suppressWorkflowKeyword,
            shortcut: workflowKeywordToggleHint,
          }
        : null,
    );
  }, [
    hasWorkflowKeyword,
    onWorkflowKeywordStatusChange,
    suppressWorkflowKeyword,
    workflowKeywordToggleHint,
  ]);
  useEffect(
    () => () => {
      onWorkflowKeywordStatusChange?.(null);
    },
    [onWorkflowKeywordStatusChange],
  );
  const { handlePress: registerPlainTabPress, resetCount: resetPlainTabPress } =
    useRepeatedKeyPress({
      windowMs: DOUBLE_TAB_CLEAN_UI_TOGGLE_WINDOW_MS,
    });
  const [showEscapePrompt, setShowEscapePrompt] = useState(false);
  const { handlePress: handleEscPress, resetCount: resetEscapeState } =
    useRepeatedKeyPress({
      windowMs: 500,
      onRepeat: (count) => {
        if (count === 1) {
          setShowEscapePrompt(true);
        } else if (count === 2) {
          resetEscapeState();
          onFooterSuggestionsRelease?.();
          if (buffer.text.length > 0) {
            buffer.setText('');
            resetCompletionState();
            inputHistory.resetHistoryNav();
          } else {
            onDoubleEscapeEmpty?.();
          }
        }
      },
      onReset: () => setShowEscapePrompt(false),
    });
  const { isRecentPaste, markUnsafePaste } = usePasteExpansion();
  const innerBoxRef = useRef<DOMElement>(null);
  const hasUserNavigatedSuggestions = useRef(false);

  const [expandedSuggestionIndex, setExpandedSuggestionIndex] =
    useState<number>(-1);
  const [footerSuggestionsReservedHeight, setFooterSuggestionsReservedHeight] =
    useState(0);
  const shellHistory = useShellHistory(config.getProjectRoot(), config.storage);
  const shellHistoryData = shellHistory.history;

  const reverseSearch = useHistorySearch(buffer, shellHistoryData);
  const reverseSearchActive = reverseSearch.active;
  const reverseSearchCompletion = reverseSearch.completion;

  const reversedUserMessages = useMemo(
    () => [...userMessages].reverse(),
    [userMessages],
  );
  const commandSearch = useHistorySearch(buffer, reversedUserMessages);
  const commandSearchActive = commandSearch.active;
  const commandSearchCompletion = commandSearch.completion;

  const completion = useCommandCompletion({
    buffer,
    cwd: config.getTargetDir(),
    slashCommands,
    slashCommandCatalogReady,
    commandContext,
    reverseSearchActive,
    commandSearchActive,
    shellModeActive,
    config,
    active: !suppressCompletion,
    // A session binding bypasses the local attachment pipeline, so peer
    // tokens remain disabled on that path.
    // セッションの関連付けを使う経路はローカルの添付処理を通らないため、ピアを表すトークンはこの経路では無効にする。
    peerMentionsEnabled: !hasSessionBinding,
  });

  const resetCompletionState = completion.resetCompletionState;
  const resetReverseSearchCompletionState =
    reverseSearchCompletion.resetCompletionState;
  const resetCommandSearchCompletionState =
    commandSearchCompletion.resetCompletionState;

  const getActiveCompletion = useCallback(() => {
    if (commandSearchActive) return commandSearchCompletion;
    if (reverseSearchActive) return reverseSearchCompletion;
    return completion;
  }, [
    commandSearchActive,
    commandSearchCompletion,
    reverseSearchActive,
    reverseSearchCompletion,
    completion,
  ]);

  const activeCompletion = getActiveCompletion();
  const shouldShowSuggestions = activeCompletion.showSuggestions;

  const { forceShowShellSuggestions, setForceShowShellSuggestions } =
    completion;
  const promptCompletion = completion.promptCompletion;
  const nextActionSuggestions = useNextActionSuggestions({
    buffer,
    modelSuggestions: modelNextActionSuggestions,
    active:
      !suppressCompletion &&
      focus &&
      streamingState === StreamingState.Idle &&
      !shellModeActive &&
      !reverseSearchActive &&
      !commandSearchActive &&
      !promptCompletion.text &&
      !(completion.showSuggestions && shouldShowSuggestions),
  });
  const recordNextActionSubmission = nextActionSuggestions.recordSubmission;
  const beginNextActionSubmission = nextActionSuggestions.beginSubmission;
  const resolveFailedNextActionSubmission =
    nextActionSuggestions.resolveFailedSubmission;

  // ESC handling for next-action suggestions. revertNextActionOnEscape is
  // the exact-match-guarded low-level check; ESC routes go through
  // revertNextActionWithVim (defined after useVim), which defers the revert
  // while vim is in INSERT mode so that press keeps its INSERT → NORMAL job.
  // 次の操作候補に対する Esc の処理。
  // revertNextActionOnEscape は入力と採用した候補の完全一致を確認する。
  // キー操作は下の revertNextActionWithVim を経由し、Vim の INSERT 中は取り消しを保留して、その Esc を NORMAL への復帰に使う。
  const revertNextActionOnEscape = useCallback((): boolean => {
    if (
      !focus ||
      streamingState !== StreamingState.Idle ||
      reverseSearchActive ||
      commandSearchActive ||
      // While the completion dropdown is open, ESC closes it and keeps the
      // text; the revert is offered on the next ESC once it is closed.
      // 補完の一覧が開いている間の Esc は一覧だけを閉じ、入力済みの本文は残す。
      // 一覧を閉じた後の次の Esc で候補の採用を取り消せる。
      (completion.showSuggestions && shouldShowSuggestions)
    ) {
      return false;
    }
    return nextActionSuggestions.revertAccept();
  }, [
    focus,
    nextActionSuggestions,
    streamingState,
    reverseSearchActive,
    commandSearchActive,
    completion.showSuggestions,
    shouldShowSuggestions,
  ]);

  const dismissNextActionOnEscape = useCallback((): boolean => {
    if (!nextActionSuggestions.isVisible) {
      return false;
    }
    nextActionSuggestions.clear();
    return true;
  }, [nextActionSuggestions]);

  const showCursor = focus;

  // Track the last time the user manually scrolled.
  // We avoid re-pinning if they scrolled within the last 3 seconds — they're
  // actively reading, not lost.
  // ユーザーが最後に手動でスクロールした時間を保持する。
  // 直近3秒以内に移動していれば履歴を読んでいるとみなし、末尾へ戻さない。
  const lastUserScrollTsRef = useRef(0);
  const prevTextRef = useRef(buffer.text);
  const clipboardImageSubmitPendingRef = useRef(false);
  // Latest buffer for async submission boundaries: the buffer memo captured
  // by handleSubmitAndClear's closure goes stale across its awaits, so
  // restore decisions must read the live object through this ref.
  // 非同期の送信処理中に最新の入力バッファを参照するための ref。
  // handleSubmitAndClear が取り込んだバッファは await の間に古くなるため、入力を復元するかはこの ref から現在の状態を読んで決める。
  const liveBufferRef = useRef(buffer);
  liveBufferRef.current = buffer;
  // Input and Enter can share a React batch. Only preview inserts that have
  // not appeared in a new buffer yet; fast-return text was already dispatched.
  // 入力と Enter は同じ React の更新単位にまとまることがある。
  // まだ新しいバッファに現れていない挿入だけを先に考慮する。
  // 短い間隔の Enter と判定された文字列はすでに処理に渡されている。
  const pendingInsertRef = useRef<{
    buffer: TextBuffer;
    text: string;
  } | null>(null);

  useEffect(() => {
    const handleUserScroll = () => {
      lastUserScrollTsRef.current = Date.now();
    };
    appEvents.on(AppEvent.UserScrolled, handleUserScroll);
    return () => {
      appEvents.off(AppEvent.UserScrolled, handleUserScroll);
    };
  }, []);

  // Only scroll to bottom on the empty→non-empty transition (i.e. user starts
  // typing into a fresh prompt), and only if they haven't manually scrolled
  // within the repin window. Typing snaps you back to bottom once, but
  // continuous typing doesn't repeatedly force scroll recalculation.
  // 空の入力欄で入力を始めたときに1回だけ、かつ直近に手動スクロールしていなければ末尾に移る。
  // 入力を続けている間は、打鍵のたびにスクロールの再計算を強制しない。
  const RECENT_SCROLL_REPIN_WINDOW_MS = 3000;
  useEffect(() => {
    const wasEmpty = prevTextRef.current === '';
    const isNonEmpty = buffer.text !== '';
    if (
      wasEmpty &&
      isNonEmpty &&
      Date.now() - lastUserScrollTsRef.current >= RECENT_SCROLL_REPIN_WINDOW_MS
    ) {
      appEvents.emit(AppEvent.ScrollToBottom);
    }
    prevTextRef.current = buffer.text;
  }, [buffer.text]);

  // Notify parent component about escape prompt state changes
  // Esc の操作案内の状態が変わったことを親に通知する。
  useEffect(() => {
    if (onEscapePromptChange) {
      onEscapePromptChange(showEscapePrompt);
    }
  }, [showEscapePrompt, onEscapePromptChange]);

  const pendingSlashCommandSourceRef = useRef<SlashCommandSource>('typed');

  const handleSubmitAndClear = useCallback(
    async (submittedValue: string) => {
      const slashCommandSource = pendingSlashCommandSourceRef.current;
      pendingSlashCommandSourceRef.current = 'typed';
      const workflowKeywordSuppressedAtSubmit =
        suppressWorkflowKeyword &&
        findStandaloneUltracodeRanges(submittedValue).length > 0;
      let processedValue = submittedValue;
      if (buffer.pastedContent) {
        processedValue = expandPastePlaceholders(
          processedValue,
          buffer.pastedContent,
        );
      }

      if (clipboardImageSubmitPendingRef.current) {
        return;
      }

      // Snapshot the composer text before the clipboard await: keystrokes
      // that land while a pending image capture materializes belong to the
      // user's next draft, not to this submission.
      // クリップボードから画像を取得する前に、入力済みの本文を保存する。
      // 取得を待つ間に打ち込まれた文字は今回の送信に混ぜず、次の下書きとして扱う。
      const textAtSubmit = liveBufferRef.current.text;

      let imagePastedContents = { ...buffer.imagePastedContent };
      clipboardImageSubmitPendingRef.current = true;
      try {
        imagePastedContents =
          await materializePendingClipboardImages(imagePastedContents);
      } catch (error) {
        const message =
          error instanceof Error
            ? error.message
            : 'Failed to read clipboard image.';
        appEvents.emit(AppEvent.TransientMessage, {
          message,
          type: TransientMessageType.Warning,
        });
        return;
      } finally {
        clipboardImageSubmitPendingRef.current = false;
      }

      if (shellModeActive) {
        shellHistory.addCommandToHistory(processedValue);
      }
      // Clear the buffer and completion state *before* calling onSubmit to
      // prevent stale input from remaining visible while the command executes.
      // This is critical for commands like /compact where InputPrompt stays
      // mounted (via isCompacting) — unlike other commands that unmount/remount
      // and get a fresh state automatically.
      // Mark a submission of the accepted suggestion (armed → submitting)
      // before the programmatic clear below, so a failed submit can re-arm
      // the ESC revert while user-edited text stays non-revertable.
      // コマンドの実行中に古い入力が見え続けないよう、onSubmit を呼ぶ前にバッファと補完の状態を消去する。
      // 特に /compact では isCompacting により InputPrompt のマウントが続き、他のコマンドのような再マウントによる初期化がない。
      // 採用した候補を送信するときは消去前に状態を送信中へ移す。
      // 送信に失敗した場合だけ Esc で取り消せる状態に戻せるようにし、ユーザー自身が編集した文は取り消しの対象にしない。
      beginNextActionSubmission();
      // Capture what the clear below actually removes: the closure's buffer
      // is stale after the clipboard await above. That await also keeps the
      // composer live, so the buffer may already hold changes typed during
      // the capture — clearing would silently destroy them on a successful
      // submit. The submission keeps the snapshot taken at Enter and the
      // buffer keeps what the user sees.
      // 消去の対象には、画像の取得後に実際にバッファにある内容を使う。
      // 先に保存した参照は await の間に古くなり、その間も入力欄で編集できるので、無条件に消すと送信成功時に追加入力を失う。
      // 送信には Enter 時点の本文を使い、画面で編集された下書きはバッファに残す。
      const bufferAtClear = liveBufferRef.current;
      const draftedDuringCapture =
        bufferAtClear.text !== textAtSubmit && bufferAtClear.text !== '';
      const previousText = textAtSubmit;
      if (!draftedDuringCapture) {
        // Clear through the same object the identity guard below compares
        // against, so "the buffer at clear time" is one coherent reference.
        // 消去時のバッファを一意に比較できるよう、下の同一性判定と同じオブジェクトを通じて消去する。
        bufferAtClear.setText('');
      }
      resetCompletionState();
      resetReverseSearchCompletionState();

      // Only restore the buffer if onSubmit signals rejection (returns false).
      // Pass the pre-expansion text (with paste placeholders) so @ reference
      // parsing only applies to user-typed content, not expanded paste data.
      // onSubmit が false を返して送信を拒否したときだけ入力を復元する。
      // @ 参照をユーザーが入力した部分だけで解析するため、貼り付けの仮表示を展開する前の本文を渡す。
      const preExpansionText =
        processedValue !== submittedValue ? submittedValue : undefined;
      const restoreFailedSubmission = () => {
        // Keep a draft the user typed while the submission was pending:
        // either during the clipboard capture (the buffer was never
        // cleared) or after the programmatic clear. The latter implies at
        // least one re-render since the clear (buffer memo recreated) AND
        // non-empty text; right after the clear and before any re-render
        // the ref still shows the stale pre-clear object, which must not
        // count as a draft.
        // 画像取得中に入力してバッファに残っていた文も、自動消去後に新たに入力した文も次の下書きとして保つ。
        // 後者と判断するには、消去後に再描画されてバッファの参照が変わり、本文が空でないことが必要。
        // 消去直後で再描画前の ref に残る古い値を新しい下書きと取り違えない。
        const liveBuffer = liveBufferRef.current;
        if (
          draftedDuringCapture ||
          (liveBuffer !== bufferAtClear && liveBuffer.text !== '')
        ) {
          // Keep the draft and pass null so this accept can never re-arm:
          // a draft that happens to match the accepted text (e.g. recalled
          // from history) must not become ESC-revertable, or ESC would
          // clear text the user typed themselves. Resolving also keeps the
          // state machine out of a stuck 'submitting'.
          // 編集中の下書きを保持し、null を渡して候補の取り消しを再び有効にしない。
          // 履歴から呼び出すなどして下書きが候補と偶然同じ文になっても、Esc でユーザー自身の入力を消さないため。
          // 送信中の状態もここで終了させる。
          resolveFailedNextActionSubmission(null);
          return;
        }
        liveBuffer.setText(previousText);
        // Only a submission that began from armed re-arms the ESC revert.
        // Esc で候補の採用を取り消せる状態に戻すのは、その状態から送信を始めた場合だけ。
        resolveFailedNextActionSubmission(previousText);
      };
      let result: boolean | void;
      try {
        result = workflowKeywordSuppressedAtSubmit
          ? await onSubmit(
              processedValue,
              imagePastedContents,
              preExpansionText,
              slashCommandSource,
              true,
            )
          : await onSubmit(
              processedValue,
              imagePastedContents,
              preExpansionText,
              slashCommandSource,
            );
      } catch (error) {
        restoreFailedSubmission();
        // useInputHistory intentionally does not return the submission
        // Promise, so this boundary must handle rejected submissions itself.
        // useInputHistory は意図的に送信の Promise を返さないため、送信が失敗して拒否された場合はここで処理する。
        runLogger.error('Error submitting input:', error);
        return;
      }
      if (result === false) {
        restoreFailedSubmission();
        return;
      }
      recordNextActionSubmission(processedValue);
      // Arm the stash restore only once the submission is known to have gone
      // through: a rejected submit puts the original text back, and that draft
      // must win over the stash.
      // 送信が受理されたと分かってから、一時保管した下書きの復元を有効にする。
      // 拒否された場合は送信前の入力が戻るので、そちらを優先する。
      markRestorePending();
      setSuppressWorkflowKeyword(false);
    },
    [
      buffer,
      onSubmit,
      resetCompletionState,
      shellModeActive,
      shellHistory,
      resetReverseSearchCompletionState,
      recordNextActionSubmission,
      beginNextActionSubmission,
      resolveFailedNextActionSubmission,
      markRestorePending,
      suppressWorkflowKeyword,
    ],
  );

  const customSetTextAndResetCompletionSignal = useCallback(
    (newText: string, cursorPosition?: 'start' | 'end' | number) => {
      buffer.setText(newText, cursorPosition);
      setSuppressCompletion(true);
    },
    [buffer, setSuppressCompletion],
  );

  const inputHistory = useInputHistory({
    userMessages,
    onSubmit: handleSubmitAndClear,
    isActive:
      (!(completion.showSuggestions && shouldShowSuggestions) ||
        completion.suggestions.length === 1) &&
      !shellModeActive,
    currentQuery: buffer.text,
    currentCursorOffset: buffer.getOffset(),
    onChange: customSetTextAndResetCompletionSignal,
  });

  const isSlashInput = useCallback(
    (value: string): boolean => {
      const trimmed = value.trim();
      return isSlashCommand(trimmed, {
        isKnownCommand: Boolean(
          parseSlashCommand(trimmed, slashCommands).commandToExecute,
        ),
        commandCatalogReady: slashCommandCatalogReady,
      });
    },
    [slashCommands, slashCommandCatalogReady],
  );

  const handleSubmit = useCallback(
    (
      submittedValue: string,
      slashCommandSource: SlashCommandSource = 'typed',
    ) => {
      const trimmedMessage = submittedValue.trim();
      const isSlash = isSlashInput(trimmedMessage);
      pendingSlashCommandSourceRef.current = isSlash
        ? slashCommandSource
        : 'typed';
      const isSafeConcurrent =
        isSlash &&
        parseSlashCommand(trimmedMessage, slashCommands).commandToExecute
          ?.isSafeConcurrent;

      // Block all submissions while a foreground user shell command is running
      // ユーザーのシェルコマンドがフォアグラウンドで動作している間は送信を受け付けない。
      if (activeShellId) {
        if (isSafeConcurrent) {
          handleSubmitAndClear(trimmedMessage).catch((error) => {
            runLogger.error('Error handling slash command:', error);
          });
          return;
        }
        setQueueErrorMessage('A shell command is currently running');
        pendingSlashCommandSourceRef.current = 'typed';
        return;
      }

      const isShell = shellModeActive;
      if (
        (isSlash || isShell) &&
        streamingState === StreamingState.Responding
      ) {
        if (isSafeConcurrent) {
          handleSubmitAndClear(trimmedMessage).catch((error) => {
            runLogger.error('Error handling slash command:', error);
          });
          return;
        }
        setQueueErrorMessage(
          `${isShell ? 'Shell' : 'Slash'} commands cannot be queued`,
        );
        pendingSlashCommandSourceRef.current = 'typed';
        return;
      }
      inputHistory.handleSubmit(trimmedMessage);
    },
    [
      activeShellId,
      inputHistory,
      shellModeActive,
      streamingState,
      setQueueErrorMessage,
      slashCommands,
      handleSubmitAndClear,
      isSlashInput,
    ],
  );

  const {
    handleInput: vimHandleInput,
    mode: vimMode,
    vimModeEnabled,
    resetEscapeHistory: resetVimEscapeHistory,
  } = useVim(buffer, handleSubmit);

  // Both ESC gesture counters (vim's double-ESC and the prompt's own) are
  // cleared together whenever the UI consumes an ESC, so the press cannot
  // seed or complete a gesture the user did not aim at.
  // 画面が Esc を処理したら、Vim の Esc 2回押しと入力欄独自のカウンターを両方消去する。
  // その入力で意図しないジェスチャーを始めたり完了させたりしないため。
  const clearEscapeGestures = useCallback(() => {
    resetVimEscapeHistory();
    resetEscapeState();
  }, [resetVimEscapeHistory, resetEscapeState]);

  // Reverts a just-accepted next-action suggestion on ESC. While vim is in
  // INSERT mode the revert is deferred: that ESC belongs to the INSERT →
  // NORMAL transition (same deferral pattern as the completion dropdown in
  // revertNextActionOnEscape); from NORMAL mode the next press reverts.
  // Esc で直前に採用した次の操作候補を取り消す。
  // Vim の INSERT モードでは候補一覧を開いている場合と同様に取り消しを保留し、まず NORMAL への遷移に使う。
  // NORMAL になってからの次の Esc で候補を取り消す。
  const revertNextActionWithVim = useCallback(
    (key: Key): boolean => {
      if (vimModeEnabled && vimMode === 'INSERT') {
        return false;
      }
      if (!revertNextActionOnEscape()) {
        return false;
      }
      // Cursor/history navigation can suppress completions without changing
      // the accepted text. A successful revert owns that stale suppression:
      // the now-empty prompt should show the restored Next actions again.
      // カーソル移動や履歴の移動では、採用した本文が同じでも補完が抑制されることがある。
      // 取り消しに成功したら古い抑制も解除し、空になった入力欄で次の操作候補を再表示する。
      setSuppressCompletion(false);
      // The revert cleared the buffer; mirror the double-ESC clear path so
      // completion state and history navigation don't stay mid-flight.
      // 取り消しでバッファが空になったため、Esc 2回押しで消去した場合と同じく、補完と履歴移動も途中の状態に残さない。
      resetCompletionState();
      inputHistory.resetHistoryNav();
      // Forward the consumed ESC so vim also cancels a half-typed operator,
      // then clear both ESC gesture counters so this press seeds no
      // double-ESC that would swallow the user's next one.
      // 処理済みの Esc を Vim にも渡して入力途中の操作を取り消し、その後で両方の Esc カウンターを戻す。
      // ユーザーが次に押した Esc を、意図せず2回押しとして消費するのを防ぐ。
      vimHandleInput?.(key);
      clearEscapeGestures();
      return true;
    },
    [
      vimModeEnabled,
      vimMode,
      revertNextActionOnEscape,
      setSuppressCompletion,
      resetCompletionState,
      inputHistory,
      vimHandleInput,
      clearEscapeGestures,
    ],
  );

  // The single next-action ESC contract shared by every route that owns the
  // key (Chat fallback and chat:escape): revert a just-accepted suggestion
  // first (deferred while vim is in INSERT mode), otherwise dismiss a
  // visible list — both before vim sees the key. Keeping the order in one
  // place stops the routes from drifting apart.
  // Esc を受けるチャットのフォールバックと chat:escape で判定を共用する。
  // まず直前に採用した候補を取り消し、Vim の INSERT 中ならその取り消しは保留する。
  // 次に候補一覧が見えていれば閉じ、いずれも Vim にキーを渡す前に処理する。
  // 優先順位を1箇所にまとめて経路による違いを防ぐ。
  const tryNextActionEscape = useCallback(
    (key: Key): boolean => {
      if (revertNextActionWithVim(key)) {
        return true;
      }
      // A visible Next list owns ESC before Vim, but the consumed key is
      // still forwarded so vim leaves INSERT or cancels a half-typed
      // operator; clearing the gesture counters afterwards keeps this press
      // from completing or seeding a double-ESC (same order as the revert
      // branch above).
      // 次の操作候補が見えていれば Esc を Vim より先に使って一覧を閉じ、同じ入力を Vim にも渡す。
      // INSERT を抜けたり途中の操作を取り消したりできるようにするため。
      // 候補の取り消しと同じく、最後にカウンターを消し、この打鍵が Esc 2回押しに数えられないようにする。
      if (dismissNextActionOnEscape()) {
        vimHandleInput?.(key);
        clearEscapeGestures();
        return true;
      }
      return false;
    },
    [
      revertNextActionWithVim,
      dismissNextActionOnEscape,
      vimHandleInput,
      clearEscapeGestures,
    ],
  );

  // Effect to reset completion if history navigation just occurred and set the text
  // 履歴の項目へ移動した直後に補完をリセットし、入力欄にその文を設定する。
  useEffect(() => {
    if (suppressCompletion) {
      resetCompletionState();
      resetReverseSearchCompletionState();
      resetCommandSearchCompletionState();
      setExpandedSuggestionIndex(-1);
    }
  }, [
    suppressCompletion,
    buffer.text,
    resetCompletionState,
    setSuppressCompletion,
    resetReverseSearchCompletionState,
    resetCommandSearchCompletionState,
    setExpandedSuggestionIndex,
  ]);

  // Helper function to handle loading queued messages into input
  // Returns true if we should continue with input history navigation
  // キューのメッセージを入力欄へ戻す処理。
  // 続いて入力履歴をたどる必要がある場合は true を返す。
  const tryLoadQueuedMessages = useCallback(() => {
    if (buffer.text.trim() === '' && popAllMessages) {
      const allMessages = popAllMessages();
      if (allMessages) {
        buffer.setText(allMessages);
        return true;
      } else {
        // No queued messages, proceed with input history
        // キューが空なので入力履歴の移動に進む。
        inputHistory.navigateUp();
      }
      return true; // We handled the up arrow key（上キーの処理はここで完了している。）
    }
    return false;
  }, [buffer, popAllMessages, inputHistory]);

  // Handle clipboard pasting. Alt+V is image-only so Windows terminals do not
  // need to route image paste through the general text/OSC52 flow.
  // クリップボードから貼り付ける。
  // Windows 端末が画像をテキストや OSC52 共通の経路に通さず貼り付けられるよう、Alt+V は画像専用にする。
  const handleClipboardPaste = useClipboardPaste({ buffer, config });
  const handleClipboardImagePaste = useCallback(() => {
    void handleClipboardPaste({ imageOnly: true });
  }, [handleClipboardPaste]);

  const [isExternalEditorActive, setIsExternalEditorActive] = useState(false);
  const externalEditorBusyRef = useRef(false);
  const handleExternalEditor = useCallback(async () => {
    // A second full session on the same buffer would share one hint and one
    // input lock, and the first Closed event would unlock input while the
    // second editor is still open. During a GUI session this is unreachable —
    // KeypressContext intercepts the relaunch key at the lock and reopens the
    // window itself — but the terminal path never locks, so this stays as the
    // last line of defence.
    // 同じバッファで複数の編集セッションを開始すると、ヒントと入力ロックを共有し、最初の終了通知でもう一方の編集中にロックが解除されてしまう。
    // GUI エディターでは KeypressContext が再起動キーをロック時点で受けて同じウィンドウを再表示するが、端末エディターはロックを取らないため、ここでも多重起動を防ぐ。
    if (externalEditorBusyRef.current) {
      return;
    }
    externalEditorBusyRef.current = true;
    setIsExternalEditorActive(true);
    try {
      await buffer.openInExternalEditor();
    } finally {
      externalEditorBusyRef.current = false;
      setIsExternalEditorActive(false);
    }
  }, [buffer]);

  // Determines whether ESC should bypass local handlers (including vim) and
  // propagate to the Global app:escape handler for stream cancellation.
  // ストリーミングの中止に使う Esc を、Vim などのローカルなハンドラーを通さず、グローバルの app:escape に渡すか判断する。
  const shouldEscapeDelegateToApp = useCallback((): boolean => {
    const isVimInsertMode = vimModeEnabled && vimMode === 'INSERT';
    const hasLocalEscapeHandler =
      isVimInsertMode ||
      reverseSearchActive ||
      commandSearchActive ||
      completion.completionMode !== CompletionMode.IDLE ||
      completion.showSuggestions ||
      shouldShowSuggestions ||
      shellModeActive;
    const isGenerating = streamingState !== StreamingState.Idle;
    return Boolean(activeShellId) || (!hasLocalEscapeHandler && isGenerating);
  }, [
    vimModeEnabled,
    vimMode,
    reverseSearchActive,
    commandSearchActive,
    completion.completionMode,
    completion.showSuggestions,
    shouldShowSuggestions,
    shellModeActive,
    streamingState,
    activeShellId,
  ]);

  /**
   * Queue the composer draft for the next turn (Tab, and send-now before it
   * interrupts). Paste placeholders are expanded and image attachments ride
   * along, the same payload a normal submit would carry.
   *
   * - 'blank': whitespace-only draft, cleared without queueing.
   * - 'rejected': nothing was queued (slash/shell input, an image still being
   *   captured, or no queue available); the draft stays for the user.
   * - 'queued': the draft is in the queue and the composer is cleared.
   */
  // 次のターン用に入力中の文をキューへ入れる。
  // Tab のほか、即時送信で割り込む前にも使う。
  // 通常の送信と同様、貼り付け内容を展開して画像も添える。
  // blank は空白だけの下書きをキューに入れず消去した状態。
  // rejected はスラッシュコマンド、シェル入力、取得中の画像、キューが使えない場合などに下書きを残した状態。
  // queued はキューに追加して入力欄を空にした状態。
  const queueDraft = useCallback((): 'queued' | 'rejected' | 'blank' => {
    const text = buffer.text;
    const trimmed = text.trim();
    if (!trimmed) {
      buffer.setText('');
      return 'blank';
    }
    if (isSlashInput(trimmed) || shellModeActive) {
      setQueueErrorMessage(
        `${shellModeActive ? 'Shell' : 'Slash'} commands cannot be queued`,
      );
      return 'rejected';
    }
    if (!onQueueMessage) {
      return 'rejected';
    }
    // A pasted clipboard image has no bytes until its capture lands; queueing
    // it now would send an empty attachment.
    // クリップボードの画像は取得完了まで実データがないため、先にキューへ入れると空の添付ファイルが送られてしまう。
    if (hasPendingClipboardImages(buffer.imagePastedContent)) {
      setQueueErrorMessage('Image is still being captured, try again');
      return 'rejected';
    }

    const expanded =
      Object.keys(buffer.pastedContent).length > 0
        ? expandPastePlaceholders(text, buffer.pastedContent)
        : text;
    const options: {
      pastedContents?: Record<number, PastedContent>;
      preExpansionText?: string;
      suppressWorkflowKeyword?: boolean;
    } = {};
    if (Object.keys(buffer.imagePastedContent).length > 0) {
      options.pastedContents = { ...buffer.imagePastedContent };
    }
    if (expanded !== text) {
      options.preExpansionText = text;
    }
    if (suppressWorkflowKeyword && hasWorkflowKeyword) {
      options.suppressWorkflowKeyword = true;
    }
    if (Object.keys(options).length > 0) {
      onQueueMessage(expanded, options);
    } else {
      onQueueMessage(expanded);
    }

    buffer.setText('');
    setSuppressWorkflowKeyword(false);
    resetCompletionState();
    resetReverseSearchCompletionState();
    promptCompletion.clear();
    markRestorePending();
    return 'queued';
  }, [
    buffer,
    isSlashInput,
    shellModeActive,
    setQueueErrorMessage,
    onQueueMessage,
    suppressWorkflowKeyword,
    hasWorkflowKeyword,
    resetCompletionState,
    resetReverseSearchCompletionState,
    promptCompletion,
    markRestorePending,
  ]);

  const tryPrefillModelSuggestion = useCallback(
    (index: number): boolean => {
      const { isArgumentCompletion, leafCommand } =
        completion.slashCompletionRange;
      if (!isArgumentCompletion || leafCommand?.name !== 'model') {
        return false;
      }
      const completedText = completion.getCompletedText(
        completion.suggestions[index],
      );
      // Model selection is a two-step interaction: accept the highlighted
      // candidate, then submit. A complete model name must still execute.
      // モデル選択は、候補を確定してから送信する2段階。
      // モデル名を完全に入力した場合も実行できるようにする。
      if (!completedText || completedText.trim() === buffer.text.trim()) {
        return false;
      }
      completion.handleAutocomplete(index);
      hasUserNavigatedSuggestions.current = false;
      setExpandedSuggestionIndex(-1);
      return true;
    },
    [buffer.text, completion],
  );

  const handleInput = useCallback(
    (key: Key) => {
      const pendingInsert = pendingInsertRef.current;
      pendingInsertRef.current = null;
      const singleLineSubmitText =
        key.insertable && key.name !== 'paste'
          ? getSingleLineCoalescedSubmitText(key.sequence)
          : null;
      const rememberPendingInsert = () => {
        if (
          shouldSubmitFastReturnAfterInsertable(key) &&
          !key.alt &&
          !key.ctrl &&
          !key.cmd
        ) {
          pendingInsertRef.current = {
            buffer,
            text:
              (pendingInsert?.buffer === buffer ? pendingInsert.text : '') +
              key.sequence,
          };
        }
      };
      // Determine if this keypress is a history navigation command
      // このキー入力が履歴を移動する操作かどうかを調べる。
      const isHistoryUp =
        !shellModeActive &&
        (keyMatchers[Command.HISTORY_UP](key) ||
          (keyMatchers[Command.NAVIGATION_UP](key) &&
            (buffer.allVisualLines.length === 1 ||
              (buffer.visualCursor[0] === 0 && buffer.visualScrollRow === 0))));
      const isHistoryDown =
        !shellModeActive &&
        (keyMatchers[Command.HISTORY_DOWN](key) ||
          (keyMatchers[Command.NAVIGATION_DOWN](key) &&
            (buffer.allVisualLines.length === 1 ||
              buffer.visualCursor[0] === buffer.allVisualLines.length - 1)));

      const isHistoryNav = isHistoryUp || isHistoryDown;
      const isCursorMovement =
        keyMatchers[Command.MOVE_LEFT](key) ||
        keyMatchers[Command.MOVE_RIGHT](key) ||
        keyMatchers[Command.MOVE_UP](key) ||
        keyMatchers[Command.MOVE_DOWN](key) ||
        keyMatchers[Command.MOVE_WORD_LEFT](key) ||
        keyMatchers[Command.MOVE_WORD_RIGHT](key) ||
        keyMatchers[Command.HOME](key) ||
        keyMatchers[Command.END](key);

      const isSuggestionsNav =
        shouldShowSuggestions &&
        (keyMatchers[Command.COMPLETION_UP](key) ||
          keyMatchers[Command.COMPLETION_DOWN](key) ||
          keyMatchers[Command.EXPAND_SUGGESTION](key) ||
          keyMatchers[Command.COLLAPSE_SUGGESTION](key) ||
          keyMatchers[Command.ACCEPT_SUGGESTION](key));

      // Reset completion suppression if the user performs any action other than
      // history navigation or cursor movement.
      // We explicitly skip this if we are currently navigating suggestions.
      // 履歴移動とカーソル移動以外の操作をしたら、補完の抑制をリセットする。
      // 入力候補そのものを移動しているときはリセットしない。
      if (!isSuggestionsNav) {
        setSuppressCompletion(
          isHistoryNav || isCursorMovement || keyMatchers[Command.ESCAPE](key),
        );
        hasUserNavigatedSuggestions.current = false;

        if (key.name !== 'tab') {
          setForceShowShellSuggestions(false);
        }
      }

      // TODO(jacobr): this special case is likely not needed anymore.
      // We should probably stop supporting paste if the InputPrompt is not
      // focused.
      /// We want to handle paste even when not focused to support drag and drop.
      // ドラッグ＆ドロップに対応するため、入力欄にフォーカスがないときも貼り付けを処理している。
      // この特別扱いが今も必要か、フォーカス時だけにできないかは検討事項。
      if (!focus && key.name !== 'paste') {
        return false;
      }

      // Handle escape to close shortcuts panel first, before letting it bubble
      // up for cancellation. This ensures pressing Escape once closes the panel,
      // and pressing again cancels the operation.
      // Esc は先にショートカットパネルを閉じるために使う。
      // 1回目でパネルを閉じ、もう1回押したときに操作を取り消せるようにする。
      if (shortcutsHelpVisible && key.name === 'escape') {
        setShortcutsHelpVisible(false);
        return true;
      }

      const isGenerating =
        streamingState === StreamingState.Responding ||
        streamingState === StreamingState.WaitingForConfirmation;

      const isQueueMessageKey = keyMatchers[Command.QUEUE_MESSAGE](key);
      const isPlainTab =
        key.name === 'tab' && !key.shift && !key.alt && !key.ctrl && !key.cmd;
      const nextActionsActive = nextActionSuggestions.isVisible;
      const hasTabCompletionInteraction =
        (completion.showSuggestions && shouldShowSuggestions) ||
        Boolean(promptCompletion.text) ||
        nextActionsActive ||
        reverseSearchActive ||
        commandSearchActive;

      if (
        isGenerating &&
        isQueueMessageKey &&
        !hasTabCompletionInteraction &&
        buffer.text.trim().length > 0
      ) {
        queueDraft();
        resetPlainTabPress();
        return true;
      }

      // Send-now (Ctrl+Enter by default, shared with NEWLINE): queue the
      // draft, then interrupt the running model turn so the queue goes out as
      // the next turn. Only without a session binding while a local model
      // turn is responding — slash commands can respond without a model turn,
      // and a permission prompt owns the keyboard. Every other state falls
      // through so the same key still inserts a newline below.
      // 即時送信は既定で改行と同じ Ctrl+Enter を使い、下書きをキューへ入れてから現在のモデルのターンに割り込み、次のターンとして送る。
      // セッションの関連付けがなくローカルのモデルが応答中の場合だけ実行する。
      // スラッシュコマンドにはモデルのターンを伴わない応答があり、権限確認中は確認画面が入力を受ける。
      // それ以外は下の処理に渡し、同じキーで改行できるようにする。
      if (
        streamingState === StreamingState.Responding &&
        isModelTurnActive &&
        !hasSessionBinding &&
        !reverseSearchActive &&
        !commandSearchActive &&
        keyMatchers[Command.SEND_NOW](key)
      ) {
        if (buffer.text.length > 0 && queueDraft() === 'rejected') {
          return true;
        }
        sendQueuedNow();
        return true;
      }

      if (isPlainTab && shellModeActive) {
        resetPlainTabPress();
        if (!shouldShowSuggestions) {
          setSuppressCompletion(false);
          if (promptCompletion.text) {
            promptCompletion.accept();
            return true;
          } else if (
            completion.suggestions.length > 0 &&
            !forceShowShellSuggestions
          ) {
            setForceShowShellSuggestions(true);
            return true;
          }
        }
      } else if (isPlainTab) {
        if (nextActionsActive) {
          resetPlainTabPress();
          if (nextActionSuggestions.accept(0)) {
            return true;
          }
        } else if (!hasTabCompletionInteraction) {
          if (registerPlainTabPress() === 2) {
            // toggleCleanUiDetailsVisible();
            resetPlainTabPress();
            return true;
          }
        } else {
          resetPlainTabPress();
        }
      } else {
        resetPlainTabPress();
      }

      if (key.name === 'paste') {
        if (shortcutsHelpVisible) {
          setShortcutsHelpVisible(false);
        }
        // Guard window: treat any Enter within 40ms as a pasted newline.
        // Uses a ref so the guard is visible synchronously even when
        // PASTE_END + Enter land in the same discreteUpdates batch.
        // 40ミリ秒以内の Enter は貼り付けた改行として扱う。
        // PASTE_END と Enter が同じ discreteUpdates のまとまりで届いても即座に判定できるよう、ref に保持する。
        markUnsafePaste();

        let pasteSequence = key.sequence || '';

        // macOS Cmd+V of a clipboard image often arrives from the terminal as
        // an empty bracketed paste. Probe the system clipboard for an image
        // without disturbing regular text/path paste handling.
        // macOS でクリップボード画像を Cmd+V すると、端末から中身が空の括弧付き貼り付けイベントが届く場合がある。
        // 通常のテキストやパスの貼り付けに影響を与えず、システムのクリップボードに画像があるか調べる。
        if (process.platform === 'darwin' && pasteSequence.length === 0) {
          void handleClipboardPaste({
            imageOnly: true,
            silentIfNoImage: true,
          });
          return true;
        }

        // When pasting into an empty buffer, detect leading "!" to enter shell mode
        // (matches the typed-"!" behavior).
        // 空の入力欄への貼り付けでは、手入力時と同様、先頭が ! ならシェルモードに入る。
        if (buffer.text === '' && pasteSequence.startsWith('!')) {
          setShellModeActive(true);
          pasteSequence = pasteSequence.slice(1); // Strip the "!" prefix（先頭の ! を取り除く。）
          if (pasteSequence.length === 0) {
            // Pasted just "!" — activate shell mode, nothing else to insert
            // 貼り付けたのが ! だけならシェルモードに入り、本文は挿入しない。
            return true;
          }
        }

        const sequenceToInsert = settings.ui?.escapePastedAtSymbols
          ? escapeAtSymbols(pasteSequence)
          : pasteSequence;
        const insertPasteAsText = () => {
          buffer.handleInput({
            ...key,
            sequence: sequenceToInsert,
          });
        };

        // Dragged/pasted image file paths are consumed in place as inline
        // [Image #N] PastedContent. The path stays out of the prompt and image
        // preparation starts in the background, matching clipboard-image paste.
        // Requires a vision-capable model; otherwise fall back to the normal
        // @-mention rewrite below.
        //
        // Image routing is purely syntactic here. Readability and decoding are
        // resolved behind the stable placeholder by the async image pipeline.
        // ドラッグまたは貼り付けで入力した画像ファイルのパスは、対応モデルならその位置に [Image #N] の仮表示を挿入して PastedContent として扱う。
        // パスを本文に残さず、クリップボードの画像と同じくバックグラウンドで準備を始める。
        // 画像非対応モデルでは通常の @ 参照に変換する。
        // この時点ではパスの形式だけを調べ、実際に読めるかとデコード結果は、仮表示を保持したまま非同期の画像処理で確定する。
        if (
          !shellModeActive &&
          (!currentModel || isVisionSupportedModel(listedModel)) &&
          mayContainPastedFilePaths(pasteSequence)
        ) {
          const pastedImageSplit = extractPastedImagePaths(pasteSequence);
          if (pastedImageSplit) {
            insertPastedImageFilePaths(
              buffer,
              pastedImageSplit.imagePaths,
              pastedImageSplit.otherPaths,
            );
            return true;
          }
        }

        insertPasteAsText();

        return true;
      }

      if (shortcutsHelpVisible && isHelpDismissKey(key)) {
        setShortcutsHelpVisible(false);
      }

      if (shortcutsHelpVisible) {
        if (key.sequence === '?' && key.insertable) {
          setShortcutsHelpVisible(false);
          buffer.handleInput(key);
          return true;
        }
        // Escape is handled earlier to ensure it closes the panel before
        // potentially cancelling an operation
        // 操作を取り消す前にパネルを閉じられるよう、Esc はこれより前で処理する。
        if (key.name === 'backspace' || key.sequence === '\b') {
          setShortcutsHelpVisible(false);
          return true;
        }
        if (key.insertable) {
          setShortcutsHelpVisible(false);
        }
      }

      if (
        key.sequence === '?' &&
        key.insertable &&
        !shortcutsHelpVisible &&
        buffer.text.length === 0
      ) {
        setShortcutsHelpVisible(true);
        return true;
      }

      // Reset ESC count and hide prompt on any non-ESC key
      // Esc 以外のキーが押されたら、Esc の回数をリセットして操作案内を隠す。
      if (key.name !== 'escape') {
        resetEscapeState();
      }

      if (keyMatchers[Command.ESCAPE](key) && shouldEscapeDelegateToApp()) {
        return false;
      }

      // A single ESC undoes a just-accepted next-action suggestion (deferred
      // until vim reaches NORMAL mode) or dismisses a visible preview —
      // both before vim gets the key.
      // Esc 1回で直前に採用した操作候補を取り消すか、表示中のプレビューを閉じる。
      // どちらも Vim にキーを渡す前に判定するが、採用の取り消しは Vim が NORMAL に戻るまで保留する。
      if (keyMatchers[Command.ESCAPE](key) && tryNextActionEscape(key)) {
        return true;
      }

      if (
        !(vimMode === 'INSERT' && singleLineSubmitText) &&
        vimHandleInput &&
        vimHandleInput(key)
      ) {
        if (vimMode === 'INSERT') {
          rememberPendingInsert();
        }
        return true;
      }

      // Ctrl+O to expand/collapse paste placeholders
      // Ctrl+O で貼り付けた内容の仮表示を展開または折りたたむ。
      if (keyMatchers[Command.EXPAND_PASTE](key)) {
        const handled = tryTogglePasteExpansion(buffer);
        if (handled) return true;
      }

      if (
        key.insertable &&
        key.sequence.startsWith('!') &&
        buffer.text === '' &&
        !(completion.showSuggestions && shouldShowSuggestions)
      ) {
        setShellModeActive(!shellModeActive);
        const remainingInput = key.sequence.slice(1);
        if (remainingInput.length > 0) {
          buffer.handleInput({ ...key, sequence: remainingInput });
        } else {
          buffer.setText(''); // Clear the '!' from input（入力欄から ! を消す。）
        }
        return true;
      }

      if (keyMatchers[Command.ESCAPE](key)) {
        if (reverseSearchActive) {
          reverseSearch.cancel();
          setExpandedSuggestionIndex(-1);
          return true;
        }
        if (commandSearchActive) {
          commandSearch.cancel();
          setExpandedSuggestionIndex(-1);
          return true;
        }

        if (completion.showSuggestions && shouldShowSuggestions) {
          completion.resetCompletionState();
          setExpandedSuggestionIndex(-1);
          resetEscapeState();
          onFooterSuggestionsRelease?.();
          return true;
        }

        if (promptCompletion.text) {
          promptCompletion.clear();
          resetEscapeState();
          return true;
        }

        if (shellModeActive) {
          // Let app:escape handle abort when a command is running.
          // コマンド実行中の中止は app:escape に任せる。
          if (activeShellId) {
            return false;
          }
          setShellModeActive(false);
          resetEscapeState();
          return true;
        }

        // If we're generating and no local overlay consumed Escape, let it
        // propagate to the global cancellation handler.
        // 生成中にローカルのパネルが Esc を使わなかったら、グローバルの中止ハンドラーに渡す。
        if (isGenerating) {
          return false;
        }

        handleEscPress();
        return true;
      }

      // NOTE: CLEAR_SCREEN (ctrl+l) handling removed — context routing now maps
      // ctrl+l to app:toggleBackgroundShellList via cross-context cascade to Global.
      // The old clear-screen behavior is superseded by the context binding system.
      // 以前の Ctrl+L による画面消去の処理は取り除いた。
      // 現在はコンテキスト間で Global までキー割り当てをたどり、app:toggleBackgroundShellList を実行する。

      if (shellModeActive && keyMatchers[Command.REVERSE_SEARCH](key)) {
        reverseSearch.enter();
        return true;
      }

      if (reverseSearchActive || commandSearchActive) {
        const search = commandSearchActive ? commandSearch : reverseSearch;
        const sc = search.completion;
        const {
          activeSuggestionIndex,
          navigateUp,
          navigateDown,
          showSuggestions,
          suggestions,
        } = sc;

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
            if (suggestions[activeSuggestionIndex].label.length >= MAX_WIDTH) {
              setExpandedSuggestionIndex(-1);
              return true;
            }
          }
          if (keyMatchers[Command.EXPAND_SUGGESTION](key)) {
            if (suggestions[activeSuggestionIndex].label.length >= MAX_WIDTH) {
              setExpandedSuggestionIndex(activeSuggestionIndex);
              return true;
            }
          }
          if (keyMatchers[Command.ACCEPT_SUGGESTION_REVERSE_SEARCH](key)) {
            search.finish({ autocomplete: true });
            return true;
          }
        }

        if (keyMatchers[Command.SUBMIT_REVERSE_SEARCH](key)) {
          const textToSubmit = search.resolveSubmitText();
          handleSubmit(textToSubmit);
          search.finish();
          return true;
        }

        // Prevent up/down from falling through to regular history navigation
        // 上下キーがそのまま通常の履歴移動にも伝わらないようにする。
        if (
          keyMatchers[Command.NAVIGATION_UP](key) ||
          keyMatchers[Command.NAVIGATION_DOWN](key)
        ) {
          return true;
        }
      }

      // If the command is a perfect match, pressing enter should execute it.
      // We prioritize execution unless the user is explicitly selecting a different suggestion.
      // 入力がコマンドと完全一致しているときの Enter は実行を優先する。
      // ただし、ユーザーが別の候補を明示的に選んでいるときはその選択を尊重する。
      if (
        completion.isPerfectMatch &&
        keyMatchers[Command.SUBMIT](key) &&
        !isRecentPaste() &&
        (!(completion.showSuggestions && shouldShowSuggestions) ||
          (completion.activeSuggestionIndex <= 0 &&
            !hasUserNavigatedSuggestions.current))
      ) {
        handleSubmit(buffer.text);
        return true;
      }

      // Newline insertion
      // 改行を挿入する。
      if (keyMatchers[Command.NEWLINE](key)) {
        buffer.newline();
        return true;
      }

      if (completion.showSuggestions && shouldShowSuggestions) {
        if (completion.suggestions.length > 1) {
          if (keyMatchers[Command.COMPLETION_UP](key)) {
            completion.navigateUp();
            hasUserNavigatedSuggestions.current = true;
            setExpandedSuggestionIndex(-1); // Reset expansion when navigating（候補を移動するときは展開状態を戻す。）
            return true;
          }
          if (keyMatchers[Command.COMPLETION_DOWN](key)) {
            completion.navigateDown();
            hasUserNavigatedSuggestions.current = true;
            setExpandedSuggestionIndex(-1); // Reset expansion when navigating（候補を移動するときは展開状態を戻す。）
            return true;
          }
        }

        if (keyMatchers[Command.ACCEPT_SUGGESTION](key)) {
          const isEnterKey = key.name === 'enter' && !key.ctrl;
          if (completion.suggestions.length > 0) {
            const targetIndex =
              completion.activeSuggestionIndex === -1
                ? 0 // Default to the first if none is active（選択中の候補がなければ先頭を使う。）
                : completion.activeSuggestionIndex;

            if (targetIndex < completion.suggestions.length) {
              const suggestion = completion.suggestions[targetIndex];

              if (isEnterKey && shellModeActive) {
                if (hasUserNavigatedSuggestions.current) {
                  completion.handleAutocomplete(
                    completion.activeSuggestionIndex,
                  );
                  setExpandedSuggestionIndex(-1);
                  hasUserNavigatedSuggestions.current = false;
                  return true;
                }
                completion.resetCompletionState();
                setExpandedSuggestionIndex(-1);
                hasUserNavigatedSuggestions.current = false;
                if (buffer.text.trim()) {
                  handleSubmit(buffer.text);
                }
                return true;
              }

              if (isEnterKey && isSlashInput(buffer.text)) {
                if (suggestion.submitValue) {
                  setExpandedSuggestionIndex(-1);
                  handleSubmit(suggestion.submitValue.trim(), 'menu');
                  return true;
                }

                if (tryPrefillModelSuggestion(targetIndex)) {
                  return true;
                }

                const {
                  isArgumentCompletion,
                  leafCommand,
                  completionStart,
                  completionEnd,
                } = completion.slashCompletionRange;

                // Argument completion with a typed partial argument
                // (completionStart < completionEnd): Enter submits exactly
                // what the user typed unless they explicitly navigated to a
                // suggestion (mirrors shell-mode Enter). The auto-highlighted
                // first row must not hijack a plain Enter — e.g.
                // `/add-dir D:\foo` should submit D:\foo, not the first
                // directory suggestion. When the argument position is empty
                // (completionStart === completionEnd) the existing
                // auto-execute/autocomplete behavior is preserved.
                // 引数を途中まで入力して補完候補が出ても、ユーザーが自分で候補へ移動していなければ、Enter では入力した文字列をそのまま送る。
                // シェルモードと同じく、自動で強調された先頭のディレクトリに入力パスを置き換えない。
                // 引数をまだ入力していない場合は従来の自動実行・自動補完を保つ。
                if (
                  isArgumentCompletion &&
                  !hasUserNavigatedSuggestions.current &&
                  completionStart < completionEnd
                ) {
                  completion.resetCompletionState();
                  setExpandedSuggestionIndex(-1);
                  hasUserNavigatedSuggestions.current = false;
                  if (buffer.text.trim()) {
                    handleSubmit(buffer.text);
                  }
                  return true;
                }

                if (
                  isArgumentCompletion &&
                  isAutoExecutableCommand(leafCommand)
                ) {
                  // isArgumentCompletion guarantees leafCommand exists
                  // isArgumentCompletion が真なら末端の leafCommand が存在する。
                  const completedText = completion.getCompletedText(suggestion);
                  if (completedText) {
                    setExpandedSuggestionIndex(-1);
                    hasUserNavigatedSuggestions.current = false;
                    handleSubmit(completedText.trim(), 'menu');
                    return true;
                  }
                } else if (!isArgumentCompletion) {
                  // Existing logic for command name completion
                  // コマンド名を補完する既存の処理。
                  const command =
                    completion.getCommandFromSuggestion(suggestion);

                  // Only auto-execute if the command has no completion function
                  // (i.e., it doesn't require an argument to be selected)
                  // 引数を選ぶ必要がなく、補完関数がないコマンドだけを自動実行する。
                  if (
                    command &&
                    isAutoExecutableCommand(command) &&
                    !command.completion
                  ) {
                    const completedText =
                      completion.getCompletedText(suggestion);

                    if (completedText) {
                      setExpandedSuggestionIndex(-1);
                      handleSubmit(completedText.trim(), 'menu');
                      return true;
                    }
                  }
                }
              }

              // Default behavior: auto-complete to prompt box
              // For Tab: always autocomplete the text into the input
              // For Enter + AT mode: autocomplete into input (don't submit)
              // For Enter + other modes: submit the completed text directly
              // 既定では候補の文字列を入力欄に補う。
              // Tab は常に入力欄への補完、@ 参照モードの Enter も入力欄への補完、それ以外のモードの Enter は補完した文字列の送信に使う。
              if (isEnterKey) {
                if (completion.completionMode === CompletionMode.AT) {
                  // AT mode: insert into buffer, let user keep editing
                  // @ 参照モードではバッファに挿入し、その後も入力を続けられるようにする。
                  completion.handleAutocomplete(targetIndex);
                  setExpandedSuggestionIndex(-1);
                  return true;
                }
                const completedText = completion.getCompletedText(suggestion);
                completion.resetCompletionState();
                setExpandedSuggestionIndex(-1);
                if (completedText && completedText.trim()) {
                  handleSubmit(completedText.trim(), 'menu');
                }
                return true;
              }

              completion.handleAutocomplete(targetIndex);
              // Accepting a completion swaps in a whole new suggestion list
              // (often a new command level) whose index is reset to 0, so the
              // previous level's navigation state must not carry over — it
              // would make the next Enter look "explicitly selected".
              // 補完を確定すると、たとえば下位のコマンドに移った先の、新しい候補一覧が先頭選択で表示される。
              // 前の一覧で手動選択した状態を引き継ぐと、次の Enter も明示的な選択による確定と誤判定されるため、移動の記録を戻す。
              hasUserNavigatedSuggestions.current = false;
              setExpandedSuggestionIndex(-1); // Reset expansion after selection（候補を選択した後は展開状態を戻す。）
            }
          }
          // Only swallow key when suggestions exist or it's Tab (prevent tab insertion).
          // Let Enter fall through to submission when no suggestions to accept.
          // 候補があるか、タブ文字の挿入を防ぐために Tab を受けた場合だけ、この場でキーを処理する。
          // 採用できる候補がないときの Enter は送信処理に渡す。
          if (completion.suggestions.length > 0 || key.name === 'tab') {
            return true;
          }
        }
      }

      // Handle Tab key for command ghost text acceptance
      // Tab でコマンドの薄い補完表示を採用する操作。
      if (
        key.name === 'tab' &&
        !key.shift &&
        !(completion.showSuggestions && shouldShowSuggestions) &&
        promptCompletion.text
      ) {
        promptCompletion.accept();
        return true;
      }

      if (!shellModeActive) {
        if (keyMatchers[Command.REVERSE_SEARCH](key)) {
          commandSearch.enter();
          return true;
        }

        if (isHistoryUp) {
          if (
            !inputHistory.isNavigatingHistory &&
            keyMatchers[Command.NAVIGATION_UP](key) &&
            buffer.visualCursor[1] > 0
          ) {
            buffer.move('home');
            return true;
          }
          // Check for queued messages first when input is empty
          // If no queued messages, inputHistory.navigateUp() is called inside tryLoadQueuedMessages
          // 入力が空なら、まずキューにメッセージがあるかを調べる。
          // なければ tryLoadQueuedMessages の中で inputHistory.navigateUp() が呼ばれる。
          if (tryLoadQueuedMessages()) {
            return true;
          }
          // Only navigate history if popAllMessages doesn't exist
          // popAllMessages が提供されていない場合だけ、ここから入力履歴を移動する。
          inputHistory.navigateUp();
          return true;
        }
        if (isHistoryDown) {
          if (
            keyMatchers[Command.NAVIGATION_DOWN](key) &&
            buffer.visualCursor[1] <
              cpLen(buffer.allVisualLines[buffer.visualCursor[0]] || '')
          ) {
            buffer.move('end');
            return true;
          }
          if (inputHistory.navigateDown()) {
            return true;
          }
          // At bottom of history — let the composer hand focus to a lower
          // overlay such as AgentSessionRail when one is available.
          // 履歴の末尾では、AgentSessionRail など入力欄の下にフォーカスを受け取る画面があれば Composer から移せるようにする。
          if (onHistoryDownOverflow?.()) {
            return true;
          }
          return false;
        }
      } else {
        // Shell History Navigation
        // シェルの入力履歴を移動する。
        if (keyMatchers[Command.NAVIGATION_UP](key)) {
          if (
            (buffer.allVisualLines.length === 1 ||
              (buffer.visualCursor[0] === 0 && buffer.visualScrollRow === 0)) &&
            buffer.visualCursor[1] > 0
          ) {
            buffer.move('home');
            return true;
          }
          const prevCommand = shellHistory.getPreviousCommand();
          if (prevCommand !== null) buffer.setText(prevCommand);
          return true;
        }
        if (keyMatchers[Command.NAVIGATION_DOWN](key)) {
          if (
            (buffer.allVisualLines.length === 1 ||
              buffer.visualCursor[0] === buffer.allVisualLines.length - 1) &&
            buffer.visualCursor[1] <
              cpLen(buffer.allVisualLines[buffer.visualCursor[0]] || '')
          ) {
            buffer.move('end');
            return true;
          }
          const nextCommand = shellHistory.getNextCommand();
          if (nextCommand !== null) buffer.setText(nextCommand);
          return true;
        }
      }

      if (singleLineSubmitText) {
        const nextText = previewSingleLineInsert(
          buffer,
          (pendingInsert?.buffer === buffer ? pendingInsert.text : '') +
            singleLineSubmitText,
        );
        if (nextText.trim()) {
          handleSubmit(nextText);
        }
        return true;
      }

      if (keyMatchers[Command.SUBMIT](key)) {
        if (isRecentPaste()) {
          buffer.newline();
          return true;
        }

        const textToSubmit =
          key.coalescedSubmitText && pendingInsert?.buffer === buffer
            ? previewSingleLineInsert(buffer, pendingInsert.text)
            : buffer.text;

        if (textToSubmit.trim()) {
          const [row, col] = buffer.cursor;
          const line = buffer.lines[row];
          const charBefore = col > 0 ? cpSlice(line, col - 1, col) : '';
          if (charBefore === '\\') {
            buffer.backspace();
            buffer.newline();
          } else {
            handleSubmit(textToSubmit);
          }
        }
        return true;
      }

      // NOTE: HOME/END, KILL_LINE_RIGHT/LEFT, and DELETE_WORD_BACKWARD handling
      // removed here — these are generic text-editing commands now handled by
      // buffer.handleInput (text-buffer.ts), so every TextInput surface gets
      // them, not just the main prompt. They are reached via the delegation to
      // buffer.handleInput below.
      // 行頭・行末への移動、カーソル左右の行削除、直前の単語の削除はいずれも共通のテキスト編集操作なので、下で text-buffer.ts の buffer.handleInput に渡す。
      // この入力欄だけでなく、すべての TextInput で同じ操作が使える。

      // External editor
      // 外部エディター
      if (keyMatchers[Command.OPEN_EXTERNAL_EDITOR](key)) {
        // eslint-disable-next-line @typescript-eslint/no-floating-promises
        handleExternalEditor();
        return true;
      }

      // Alt+V for image-only clipboard paste
      // Alt+V でクリップボードの画像だけを貼り付ける。
      if (keyMatchers[Command.PASTE_CLIPBOARD_IMAGE](key)) {
        handleClipboardImagePaste();
        return true;
      }

      // Application-level clipboard fallback where input.paste is configured.
      // Native Windows text paste is terminal-owned by default.
      // input.paste が設定されている場合の、アプリ側のクリップボード代替処理。
      if (keyMatchers[Command.PASTE_CLIPBOARD](key)) {
        // eslint-disable-next-line @typescript-eslint/no-floating-promises
        handleClipboardPaste();
        return true;
      }

      // Ctrl+B is handled by the conditionally registered Chat action while a
      // foreground execution exists. Otherwise this fallback interprets it as
      // MOVE_LEFT.
      // フォアグラウンドの処理があれば、その間だけ登録する Chat 操作が Ctrl+B を受け取る。
      // それ以外ではこのフォールバックがカーソルを左へ移動する。

      // NOTE: CLEAR_INPUT (ctrl+c) handling removed — the Chat:edit:clear action
      // handler now handles this. It clears buffer + resets completion, returns false
      // to cascade to Global:app:interrupt for quit counting.
      // Ctrl+C による入力消去は Chat:edit:clear に移した。
      // バッファを消去して補完をリセットした後に false を返し、終了要求の回数を扱う Global:app:interrupt にも入力を伝える。

      // Exit shell mode on backspace when input is empty
      // 入力欄が空の状態で Backspace を押したら、シェルモードを終了する。
      if (
        shellModeActive &&
        buffer.text === '' &&
        keyMatchers[Command.DELETE_CHAR_LEFT](key)
      ) {
        setShellModeActive(false);
        return true;
      }

      // Fall back to the text buffer's default input handling for all other keys
      // その他のキーはテキストバッファの標準の入力処理に任せる。
      const handled = buffer.handleInput(key);

      if (handled) {
        rememberPendingInsert();
        // Clear completion affordances when user types regular characters.
        // 通常の文字を入力し始めたら、補完の表示を消す。
        if (
          promptCompletion.text &&
          key.insertable &&
          !key.alt &&
          !key.ctrl &&
          !key.cmd
        ) {
          promptCompletion.clear();
          setExpandedSuggestionIndex(-1);
        }
        if (
          nextActionsActive &&
          key.insertable &&
          !key.alt &&
          !key.ctrl &&
          !key.cmd
        ) {
          nextActionSuggestions.clear();
        }
      }
      return handled;
    },
    [
      focus,
      activeShellId,
      buffer,
      completion,
      setForceShowShellSuggestions,
      shellModeActive,
      setShellModeActive,
      inputHistory,
      handleSubmit,
      shellHistory,
      reverseSearch,
      handleClipboardImagePaste,
      handleClipboardPaste,
      handleExternalEditor,
      currentModel,
      listedModel,
      resetEscapeState,
      vimHandleInput,
      vimMode,
      reverseSearchActive,
      isRecentPaste,
      markUnsafePaste,
      commandSearchActive,
      commandSearch,
      shortcutsHelpVisible,
      setShortcutsHelpVisible,
      tryLoadQueuedMessages,
      onFooterSuggestionsRelease,
      onHistoryDownOverflow,
      streamingState,
      handleEscPress,
      registerPlainTabPress,
      resetPlainTabPress,
      shouldShowSuggestions,
      forceShowShellSuggestions,
      keyMatchers,
      isHelpDismissKey,
      settings,
      shouldEscapeDelegateToApp,
      promptCompletion,
      nextActionSuggestions,
      tryNextActionEscape,
      isSlashInput,
      queueDraft,
      isModelTurnActive,
      hasSessionBinding,
      sendQueuedNow,
      tryPrefillModelSuggestion,
    ],
  );

  // ─── Keyboard Context Registration (Phase 1) ───
  // Chat context is now managed centrally by useAppFocusContextSync() in AppContainer.
  // Only non-managed contexts are registered here.
  // キーボードコンテキストの登録（第1段階）。
  // Chat コンテキストは AppContainer の useAppFocusContextSync() で一元管理するため、ここにはそこで管理しないコンテキストだけを登録する。
  useRegisterKeyboardContext(
    'Autocomplete',
    shouldShowSuggestions && completion.suggestions.length > 1,
  );
  useRegisterKeyboardContext('HistorySearch', reverseSearchActive);
  useRegisterKeyboardContext('CommandSearch', commandSearchActive);

  // ─── Autocomplete Action Handlers (Phase 2, Step 2.5) ───
  // 自動補完の操作ハンドラー（第2段階、手順2.5）
  const autocompleteActive =
    shouldShowSuggestions && completion.suggestions.length > 1;
  useRegisterActionHandlers(
    'Autocomplete',
    {
      'suggest:focusPrevious': () => {
        completion.navigateUp();
        hasUserNavigatedSuggestions.current = true;
        setExpandedSuggestionIndex(-1);
        return true;
      },
      'suggest:focusNext': () => {
        completion.navigateDown();
        hasUserNavigatedSuggestions.current = true;
        setExpandedSuggestionIndex(-1);
        return true;
      },
      'suggest:accept': (key) => {
        const isEnterKey = key.name === 'enter' && !key.ctrl;

        // Enter on a fully-typed runnable command (e.g. `/plugins `) belongs to
        // the command itself, not to the auto-highlighted first subcommand.
        // Returning false hands the key back to context routing, which walks on
        // to Chat's `enter → input:submit` binding; no handler is registered for
        // it, so the Chat fallback runs handleInput and its perfect-match fast
        // path owns the decision. Keeping that decision in one place is the
        // point — this handler is a near-copy of handleInput, and the rule was
        // previously only in the copy that never ran for multi-suggestion
        // dropdowns. NOTE: registering a real 'input:submit' action handler for
        // Chat would intercept before the fallback and silently break this.
        // Tab is unaffected: it still completes the highlighted row.
        // /plugins のように実行可能なコマンドを入力し終えた状態の Enter は、先頭のサブコマンドへの自動補完ではなくコマンドの実行に使う。
        // false を返すと、Chat の Enter に割り当てた input:submit には専用ハンドラーがないため、フォールバックの handleInput が完全一致の判定を行う。
        // 以前は似た分岐の片方にしか判定がなく、複数の候補を開いていると機能しなかった。
        // Chat に input:submit のハンドラーを登録するとフォールバックに届かなくなる点に注意。
        // Tab では従来どおり選択中の候補を補完する。
        if (
          isEnterKey &&
          completion.slashCompletionRange.isCompletedRunnableCommand &&
          completion.activeSuggestionIndex <= 0 &&
          !hasUserNavigatedSuggestions.current
        ) {
          return false;
        }

        if (completion.suggestions.length > 0) {
          const targetIndex =
            completion.activeSuggestionIndex === -1
              ? 0
              : completion.activeSuggestionIndex;

          if (targetIndex < completion.suggestions.length) {
            const suggestion = completion.suggestions[targetIndex];

            if (isEnterKey && shellModeActive) {
              if (hasUserNavigatedSuggestions.current) {
                completion.handleAutocomplete(completion.activeSuggestionIndex);
                setExpandedSuggestionIndex(-1);
                hasUserNavigatedSuggestions.current = false;
                return true;
              }
              completion.resetCompletionState();
              setExpandedSuggestionIndex(-1);
              hasUserNavigatedSuggestions.current = false;
              if (buffer.text.trim()) {
                handleSubmit(buffer.text);
              }
              return true;
            }

            if (isEnterKey && isSlashInput(buffer.text)) {
              if (suggestion.submitValue) {
                setExpandedSuggestionIndex(-1);
                handleSubmit(suggestion.submitValue.trim(), 'menu');
                return true;
              }

              if (tryPrefillModelSuggestion(targetIndex)) {
                return true;
              }

              const {
                isArgumentCompletion,
                leafCommand,
                completionStart,
                completionEnd,
              } = completion.slashCompletionRange;

              // Argument completion with a typed partial argument: Enter
              // submits exactly what the user typed unless they explicitly
              // navigated to a suggestion (mirrors shell-mode Enter and the
              // handleInput branch above). Empty argument position keeps the
              // existing auto-execute/autocomplete behavior.
              // 引数補完で入力途中の文字があれば、明示的に候補へ移動していない限り、Enter は入力した内容をそのまま送る。
              // 上の handleInput およびシェルモードの Enter と同じ扱い。
              // 引数が空なら既存の自動実行・自動補完に従う。
              if (
                isArgumentCompletion &&
                !hasUserNavigatedSuggestions.current &&
                completionStart < completionEnd
              ) {
                completion.resetCompletionState();
                setExpandedSuggestionIndex(-1);
                hasUserNavigatedSuggestions.current = false;
                if (buffer.text.trim()) {
                  handleSubmit(buffer.text);
                }
                return true;
              }

              if (
                isArgumentCompletion &&
                isAutoExecutableCommand(leafCommand)
              ) {
                const completedText = completion.getCompletedText(suggestion);
                if (completedText) {
                  setExpandedSuggestionIndex(-1);
                  hasUserNavigatedSuggestions.current = false;
                  handleSubmit(completedText.trim(), 'menu');
                  return true;
                }
              } else if (!isArgumentCompletion) {
                const command = completion.getCommandFromSuggestion(suggestion);
                if (
                  command &&
                  isAutoExecutableCommand(command) &&
                  !command.completion
                ) {
                  const completedText = completion.getCompletedText(suggestion);
                  if (completedText) {
                    setExpandedSuggestionIndex(-1);
                    handleSubmit(completedText.trim(), 'menu');
                    return true;
                  }
                }
              }
            }

            if (isEnterKey) {
              if (completion.completionMode === CompletionMode.AT) {
                // AT mode: insert into buffer, let user keep editing
                // @ 参照モードではバッファに挿入し、引き続きユーザーが編集できるようにする。
                completion.handleAutocomplete(targetIndex);
                setExpandedSuggestionIndex(-1);
                return true;
              }
              const completedText = completion.getCompletedText(suggestion);
              completion.resetCompletionState();
              setExpandedSuggestionIndex(-1);
              if (completedText && completedText.trim()) {
                handleSubmit(completedText.trim(), 'menu');
              }
              return true;
            }

            completion.handleAutocomplete(targetIndex);
            // Mirrors handleInput: the accepted completion produces a fresh
            // suggestion list, so the old navigation state is stale.
            // handleInput と同じく、補完の確定で新しい候補一覧に変わるため、元の一覧での移動状態を引き継がない。
            hasUserNavigatedSuggestions.current = false;
            setExpandedSuggestionIndex(-1);
          }
        }
        return true;
      },
      'suggest:expand': () => {
        const { suggestions, activeSuggestionIndex } = completion;
        if (
          activeSuggestionIndex >= 0 &&
          activeSuggestionIndex < suggestions.length &&
          suggestions[activeSuggestionIndex].label.length >= MAX_WIDTH
        ) {
          setExpandedSuggestionIndex(activeSuggestionIndex);
          return true;
        }
        return true;
      },
      'suggest:collapse': () => {
        const { suggestions, activeSuggestionIndex } = completion;
        if (
          activeSuggestionIndex >= 0 &&
          activeSuggestionIndex < suggestions.length &&
          suggestions[activeSuggestionIndex].label.length >= MAX_WIDTH
        ) {
          setExpandedSuggestionIndex(-1);
          return true;
        }
        return true;
      },
      'basic:cancel': () => {
        // ESC while the dropdown is open closes it and keeps the text; a
        // just-accepted suggestion stays revertable on the next ESC
        // (revertNextActionOnEscape declines while suggestions show).
        // 補完の一覧を開いているときの Esc は一覧だけを閉じ、本文を残す。
        // revertNextActionOnEscape は候補一覧の表示中には処理しないため、直前に採用した候補は次の Esc で取り消せる。
        completion.resetCompletionState();
        setExpandedSuggestionIndex(-1);
        onFooterSuggestionsRelease?.();
        return true;
      },
    },
    autocompleteActive,
  );

  // ─── HistorySearch Action Handlers (Phase 2, Step 2.9) ───
  // 履歴検索の操作ハンドラー（第2段階、手順2.9）
  useRegisterActionHandlers(
    'HistorySearch',
    {
      'history:search:next': () =>
        // Ctrl+R cycles to next match (already in search mode)
        // 検索モード中の Ctrl+R は次の一致箇所へ移動する。
        true, // handled by existing search logic in handleInput（handleInput の既存の検索処理で扱う。）
      'history:search:accept': () => {
        reverseSearch.finish({ autocomplete: true });
        return true;
      },
      'history:search:submit': () => {
        const textToSubmit = reverseSearch.resolveSubmitText();
        handleSubmit(textToSubmit);
        reverseSearch.finish();
        return true;
      },
      'history:search:cancel': () => {
        reverseSearch.cancel();
        setExpandedSuggestionIndex(-1);
        return true;
      },
    },
    reverseSearchActive,
  );

  // ─── CommandSearch Action Handlers (Phase 2, Step 2.9) ───
  // コマンド検索の操作ハンドラー（第2段階、手順2.9）
  useRegisterActionHandlers(
    'CommandSearch',
    {
      'suggest:focusPrevious': () => {
        if (commandSearchCompletion.showSuggestions) {
          commandSearchCompletion.navigateUp();
          return true;
        }
        return true; // Prevent falling through to history nav（そのまま履歴移動にも伝わるのを防ぐ。）
      },
      'suggest:focusNext': () => {
        if (commandSearchCompletion.showSuggestions) {
          commandSearchCompletion.navigateDown();
          return true;
        }
        return true;
      },
      'suggest:accept': () => {
        commandSearch.finish({ autocomplete: true });
        return true;
      },
      'basic:cancel': () => {
        commandSearch.cancel();
        setExpandedSuggestionIndex(-1);
        return true;
      },
    },
    commandSearchActive,
  );

  // ─── Chat Action Handlers (Phase 3) ───
  // Dedicated action handlers for critical Chat keys that need explicit
  // cascading behavior (returning false to let the next context handle).
  // チャットの操作ハンドラー（第3段階）。
  // 次のコンテキストにも処理させる必要がある重要なキーを専用のハンドラーで受け、必要に応じて false を返す。
  useRegisterActionHandlers(
    'Chat',
    {
      'chat:escape': (_key: Key) => {
        // ESC handling extracted from handleInput so the context routing system
        // dispatches it directly (rather than relying on the Chat fallback, which
        // is blocked when Global's app:escape handler exists).
        // Esc を handleInput から切り出し、コンテキストの振り分けから直接呼べるようにした。
        // Global に app:escape のハンドラーがある場合、Chat のフォールバックには届かないため。

        // Mirror the handleInput focus guard: an unfocused prompt must not
        // consume ESC (single or double press) — cascade to the overlay /
        // Global layers instead of clearing the composer behind the user.
        // handleInput と同じく、入力欄にフォーカスがなければ Esc の1回押しも2回押しも使わない。
        // 背後で下書きを消去せず、手前の画面や Global に伝える。
        if (!focus) {
          return false;
        }

        if (shouldEscapeDelegateToApp()) {
          return false;
        }

        // A single ESC undoes a just-accepted next-action suggestion
        // (deferred until vim reaches NORMAL mode) or dismisses a visible
        // Next list — both before vim gets the key.
        // Esc を1回押すと、直前に採用した操作候補を取り消すか、表示中の候補一覧を閉じる。
        // Vim がキーを受け取る前に判定し、採用の取り消しは NORMAL に戻るまで保留する。
        if (tryNextActionEscape(_key)) {
          return true;
        }

        // Vim INSERT → NORMAL: when vim is in INSERT mode, ESC should transition
        // to NORMAL mode rather than triggering chat escape/rewind behavior.
        // vimHandleInput returns true if vim consumed the key (INSERT→NORMAL).
        // Vim の INSERT 中の Esc は NORMAL に戻るために使い、チャットの取り消しや巻き戻しは始めない。
        // Vim がこの遷移にキーを使ったときは vimHandleInput が true を返す。
        if (vimHandleInput && vimHandleInput(_key)) {
          return true;
        }

        // Cancel reverse search
        // 履歴の逆方向検索を取り消す。
        if (reverseSearchActive) {
          reverseSearch.cancel();
          setExpandedSuggestionIndex(-1);
          return true;
        }
        // Cancel command search
        // コマンドの検索を取り消す。
        if (commandSearchActive) {
          commandSearch.cancel();
          setExpandedSuggestionIndex(-1);
          return true;
        }
        // Dismiss the inline ghost. A visible dropdown owns ESC first, but
        // otherwise this has to run before the reset below: that branch is
        // unconditionally true on a slash line (completionMode !== IDLE), so it
        // would swallow ESC while leaving the ghost on screen. Sits after
        // shouldEscapeDelegateToApp() so ESC during generation still cancels.
        // 行内の薄い補完表示を閉じる。
        // 候補一覧が見えていればそちらが先だが、スラッシュコマンドの行では下のリセット条件が常に成立するので、その前に消さないと Esc が消費されても表示が残る。
        // 生成中の Esc は中止に使えるよう、この処理は shouldEscapeDelegateToApp() の後に置く。
        if (
          !(completion.showSuggestions && shouldShowSuggestions) &&
          promptCompletion.text
        ) {
          promptCompletion.clear();
          resetEscapeState();
          return true;
        }
        // Dismiss autocomplete suggestions.
        // Use completionMode !== IDLE as the primary guard because it is
        // computed synchronously (useMemo) from the buffer text, whereas
        // showSuggestions depends on derived state that may lag behind due
        // to async useEffect chains in the completion hooks. This ensures
        // ESC always closes visible suggestions before cascading to
        // app:escape for stream cancellation.
        // Exception: while the agent is responding, a slash line keeps
        // completionMode non-IDLE purely from the buffer text — even after
        // the dropdown was dismissed — so treating that as a local ESC
        // handler would swallow every subsequent ESC and leave the running
        // task uncancellable until the user clears the input. While
        // responding, only actually visible suggestions may own ESC;
        // otherwise the key falls through to the app:escape cascade below.
        // 自動補完の候補を閉じる。
        // showSuggestions は非同期の effect による更新が遅れることがあるため、通常はバッファの文面から同期計算する completionMode で判定し、生成を取り消す前に開いている一覧を閉じる。
        // ただし応答中は、スラッシュコマンドの行であるだけで、一覧を閉じても completionMode が IDLE に戻らない。
        // ここで続けて Esc を使い切ると、入力を消去するまで実行中のタスクを中止できないため、応答中に Esc を消費するのは候補が実際に見えている場合だけとし、その他は app:escape へ渡す。
        const suggestionsVisible =
          completion.showSuggestions || shouldShowSuggestions;
        if (
          (completion.completionMode !== CompletionMode.IDLE ||
            suggestionsVisible) &&
          (streamingState === StreamingState.Idle || suggestionsVisible)
        ) {
          completion.resetCompletionState();
          setExpandedSuggestionIndex(-1);
          resetEscapeState();
          onFooterSuggestionsRelease?.();
          return true;
        }
        // Exit shell mode
        // シェルモードを終了する。
        if (shellModeActive) {
          // Let app:escape handle abort when a command is running.
          // コマンド実行中の中止は app:escape に任せる。
          if (activeShellId) {
            return false;
          }
          setShellModeActive(false);
          resetEscapeState();
          return true;
        }
        // If streaming, cascade to Global app:escape for cancellation
        // ストリーミング中は、取り消しを行う Global の app:escape に入力を渡す。
        if (streamingState !== StreamingState.Idle) {
          return false;
        }
        // Double-press ESC → rewind (or clear buffer)
        // Esc を2回押すと、巻き戻すかバッファを消去する。
        handleEscPress();
        return true;
      },
      'chat:workflowKeywordToggle': () => {
        if (!focus || !hasWorkflowKeyword) return false;
        setSuppressWorkflowKeyword((current) => !current);
        return true;
      },
      'edit:deleteLeft': (key: Key) => {
        const isBackspace =
          key.name === 'backspace' ||
          key.sequence === '\b' ||
          key.sequence === '\x7f';
        if (
          focus &&
          isBackspace &&
          !suppressWorkflowKeyword &&
          workflowKeywordRanges.some(
            (range) => range.end === buffer.getOffset(),
          )
        ) {
          setSuppressWorkflowKeyword(true);
          return true;
        }
        return false;
      },
      'edit:clear': (key: Key) => {
        // Ctrl+C: clear buffer + reset completion + reset history nav, then
        // return false so the event cascades to Global:app:interrupt for quit counting.
        // Ctrl+C でバッファを消去し、補完と履歴移動をリセットする。
        // その後 false を返し、終了操作を数える Global:app:interrupt にも入力を渡す。
        buffer.handleInput(key);
        resetCompletionState();
        inputHistory.resetHistoryNav();
        onFooterSuggestionsRelease?.();
        return false; // cascade to Global:app:interrupt（Global:app:interrupt に入力を渡す。）
      },
      'input:paste': () => {
        void handleClipboardPaste();
        return true;
      },
      'input:pasteImage': () => {
        handleClipboardImagePaste();
        return true;
      },
      'input:stash': () => {
        // Mirror the chat:escape focus guard: an unfocused prompt must not
        // rearrange the composer behind the user.
        // chat:escape と同じくフォーカスを確認し、他の画面を操作しているユーザーの背後で下書きを移動しない。
        if (!focus) {
          return false;
        }
        const result = toggleStash();
        // Nothing to stash and nothing to bring back: stay silent and let the
        // key cascade, exactly as it did before this binding existed.
        // 保管する下書きも取り出す下書きもなければ通知せず、このキー割り当てがなかったときと同じく次のコンテキストに入力を渡す。
        if (result === 'noop') {
          return false;
        }
        resetCompletionState();
        resetReverseSearchCompletionState();
        inputHistory.resetHistoryNav();
        return true;
      },
    },
    true,
  );

  // ─── Chat Fallback Handler (Phase 2, Step 2.6) ───
  // The Chat context's handleInput is too complex to split into individual
  // action handlers (side effects, state machines, paste handling, etc.).
  // We register the existing handleInput as a fallback so the context routing
  // system can delegate to it for any key not handled by a more specific context.
  //
  // IMPORTANT: The legacy useKeypress(handleInput) is REMOVED because it caused
  // double execution — when the Chat fallback called handleInput which returned
  // false (e.g. Ctrl+C CLEAR_INPUT), context routing fell through to legacy,
  // causing handleInput to fire twice. Now the Chat fallback is the ONLY path.
  //
  // When handleInput returns false (e.g. Ctrl+C: buffer cleared but needs to
  // bubble for quit counting), context routing falls through to legacy handlers
  // that are still registered at lower priorities (e.g. AppContainer quit at 50).
  // Chat のフォールバック（第2段階、手順2.6）。
  // handleInput は副作用、状態遷移、貼り付けなど多くの処理を扱うため、個々のハンドラーに分割せず、専用のコンテキストで扱わなかったキーを受け取る。
  // 以前の useKeypress(handleInput) も登録すると、Ctrl+C などで false を返した後に古い経路でも handleInput が呼ばれて二重に動くため、登録先はこのフォールバックに一本化した。
  // false を返した場合は、終了回数を数える優先度50の AppContainer など、より低い優先度で残っているハンドラーへ渡る。
  useRegisterFallbackHandler(
    'Chat',
    useCallback(
      (key: Key) => handleInput(key) || false,
      [handleInput],
    ),
    true,
  );

  // Legacy suggest FocusZone removed — now handled by Autocomplete context
  // action handlers (suggest:focusPrevious, suggest:focusNext, etc.) registered above.
  // 以前の候補用 FocusZone は削除し、上で登録した Autocomplete コンテキストの suggest:focusPrevious、suggest:focusNext などの操作ハンドラーで扱う。

  const [cursorVisualRowAbsolute, cursorVisualColAbsolute] =
    buffer.visualCursor;

  // Spell checking is for prose the user is composing. Shell commands, history
  // search and the external editor's placeholder are either
  // not prose or not settled enough to judge, and underlines are noise to a
  // screen reader.
  // スペルチェックはユーザーが執筆中の文章にだけ適用する。
  // シェルコマンド、履歴の検索語、外部エディター用の仮表示は文章ではないか入力が確定しておらず、下線はスクリーンリーダーにも余分な情報になる。
  const { spansByLine: spellcheckSpansByLine, color: spellcheckColor } =
    useSpellcheckHighlights({
      buffer,
      active:
        focus &&
        !shellModeActive &&
        !reverseSearchActive &&
        !commandSearchActive &&
        !isExternalEditorActive &&
        !config.getScreenReader(),
      settings: settingsState,
    });

  // Declare the terminal cursor position so the OS IME candidate window
  // follows the text caret (critical for CJK input methods).
  // 端末のカーソル位置を OS に伝え、IME の候補ウィンドウが入力位置に追従できるようにする。
  // CJK の入力で特に重要。
  const cursorLineText =
    buffer.viewportVisualLines[
      cursorVisualRowAbsolute - buffer.visualScrollRow
    ] ?? '';
  const inputCursorRef = useDeclaredCursor({
    line: cursorVisualRowAbsolute - buffer.visualScrollRow,
    column: stringWidth(cpSlice(cursorLineText, 0, cursorVisualColAbsolute)),
    active: Boolean(showCursor),
  });

  const getGhostTextLines = useCallback(() => {
    if (
      !promptCompletion.text ||
      !buffer.text ||
      !promptCompletion.text.startsWith(buffer.text)
    ) {
      return { inlineGhost: '', additionalLines: [] };
    }

    const ghostSuffix = promptCompletion.text.slice(buffer.text.length);
    if (!ghostSuffix) {
      return { inlineGhost: '', additionalLines: [] };
    }

    const currentLogicalLine = buffer.lines[buffer.cursor[0]] || '';
    const cursorCol = buffer.cursor[1];

    const textBeforeCursor = cpSlice(currentLogicalLine, 0, cursorCol);
    const usedWidth = stringWidth(textBeforeCursor);
    const remainingWidth = Math.max(0, inputWidth - usedWidth);

    const ghostTextLinesRaw = ghostSuffix.split('\n');
    const firstLineRaw = ghostTextLinesRaw.shift() || '';

    let inlineGhost = '';
    let remainingFirstLine = '';

    if (stringWidth(firstLineRaw) <= remainingWidth) {
      inlineGhost = firstLineRaw;
    } else {
      const words = firstLineRaw.split(' ');
      let currentLine = '';
      let wordIdx = 0;
      for (const word of words) {
        const prospectiveLine = currentLine ? `${currentLine} ${word}` : word;
        if (stringWidth(prospectiveLine) > remainingWidth) {
          break;
        }
        currentLine = prospectiveLine;
        wordIdx++;
      }
      inlineGhost = currentLine;
      if (words.length > wordIdx) {
        remainingFirstLine = words.slice(wordIdx).join(' ');
      }
    }

    const linesToWrap = [];
    if (remainingFirstLine) {
      linesToWrap.push(remainingFirstLine);
    }
    linesToWrap.push(...ghostTextLinesRaw);
    const remainingGhostText = linesToWrap.join('\n');

    const additionalLines: string[] = [];
    if (remainingGhostText) {
      const textLines = remainingGhostText.split('\n');
      for (const textLine of textLines) {
        const words = textLine.split(' ');
        let currentLine = '';

        for (const word of words) {
          const prospectiveLine = currentLine ? `${currentLine} ${word}` : word;
          const prospectiveWidth = stringWidth(prospectiveLine);

          if (prospectiveWidth > inputWidth) {
            if (currentLine) {
              additionalLines.push(currentLine);
            }

            let wordToProcess = word;
            while (stringWidth(wordToProcess) > inputWidth) {
              let part = '';
              const wordCP = toCodePoints(wordToProcess);
              let partWidth = 0;
              let splitIndex = 0;
              for (let i = 0; i < wordCP.length; i++) {
                const char = wordCP[i];
                const charWidth = stringWidth(char);
                if (partWidth + charWidth > inputWidth) {
                  break;
                }
                part += char;
                partWidth += charWidth;
                splitIndex = i + 1;
              }
              additionalLines.push(part);
              wordToProcess = cpSlice(wordToProcess, splitIndex);
            }
            currentLine = wordToProcess;
          } else {
            currentLine = prospectiveLine;
          }
        }
        if (currentLine) {
          additionalLines.push(currentLine);
        }
      }
    }

    return { inlineGhost, additionalLines };
  }, [
    promptCompletion.text,
    buffer.text,
    buffer.lines,
    buffer.cursor,
    inputWidth,
  ]);

  const { inlineGhost, additionalLines } = getGhostTextLines();

  // Names a mid-prompt `/token` may resolve to, so the highlighter can accent
  // a real command without accenting ordinary paths like `ls /usr/bin`.
  // 入力の途中にあるスラッシュ付きの語が実際のコマンド名として解決できるかを調べるための名前一覧。
  // ls /usr/bin のような通常のパスまで強調するのを防ぐ。
  const knownCommandNames = useMemo(() => {
    const names = new Set<string>();
    for (const cmd of slashCommands) {
      if (cmd.hidden) continue;
      names.add(cmd.name);
      if (cmd.displayName) names.add(cmd.displayName);
      for (const alt of cmd.altNames ?? []) names.add(alt);
    }
    return names;
  }, [slashCommands]);

  const terminalBg = theme.background.primary || 'black';

  // The canonical input frame is transparent, so cursor highlighting always
  // uses the terminal surface and restores the terminal default background.
  // 標準の入力枠は透明なので、カーソルを強調するときは端末の背景を使い、後で端末の既定背景色に戻す。
  const cursorSurfaceColor = useMemo(
    () => resolveColor(terminalBg) || terminalBg,
    [terminalBg],
  );

  // Helper: highlight a character for cursor display by explicitly setting
  // fg=boxBg and bg=textColor, avoiding SGR 7 inverse ambiguity.
  // Uses raw SGR codes so the tokenizer correctly assigns per-cell styles and
  // restores either the painted input surface or the terminal default.
  // カーソル位置の文字を強調するため、前景色に枠の背景色、背景色に文字色を明示し、SGR 7 の反転時の曖昧さを避ける。
  // SGR を直接組み立てるとトークナイザーがセルごとに装飾を割り当てられ、描画後は入力欄の背景色または端末の既定色に戻せる。
  const highlightCursor = useCallback(
    (char: string, textColor: string): string => {
      if (
        !cursorSurfaceColor ||
        !cursorSurfaceColor.startsWith('#') ||
        !textColor.startsWith('#')
      ) {
        // Fallback: colors are not hex (e.g. ansi theme uses Ink names like
        // 'black', 'magenta'), so raw SGR truecolor codes won't work.
        // Use simple inverse which works everywhere, even if imperfect.
        // ANSI テーマの black や magenta などの色名では、RGB の SGR シーケンスを直接作れない。
        // その場合は完全に同じ色にならなくても広く使える単純な反転表示に戻す。
        return chalk.inverse(char);
      }
      // Build raw SGR sequences so the tokenizer sees a clean transition:
      //   normal -> cursor colors -> input surface/default background.
      // 通常の色、カーソルの色、入力面または端末既定の背景色の順に切り替わったことをトークナイザーが認識できるよう、SGR の列を直接組み立てる。
      const cursorFg = hexToSgrFg(cursorSurfaceColor);
      const cursorBg = hexToSgrBg(textColor);
      const restoreFg = hexToSgrFg(textColor);
      const restoreBg = '\x1b[49m';
      return `${cursorBg}${cursorFg}${char}${restoreBg}${restoreFg}`;
    },
    [cursorSurfaceColor],
  );

  // Build viewport lines synchronously — like cc's Cursor.render() approach.
  // text-buffer already slices visual lines to the viewport (viewportVisualLines)
  // and tracks scroll position (visualScrollRow). No VirtualizedList needed.
  // CC の Cursor.render() と同じ発想で、表示領域の各行を同期的に組み立てる。
  // text-buffer が折り返した行を viewportVisualLines に切り出し、visualScrollRow にスクロール位置を持つため、VirtualizedList は不要。
  const renderVisualLine = useCallback(
    (lineText: string, absoluteVisualIdx: number): React.ReactNode => {
      const mapEntry = buffer.visualToLogicalMap[absoluteVisualIdx];
      if (!mapEntry) return <Text key={`vl-${absoluteVisualIdx}`}> </Text>;

      const isOnCursorLine =
        focus && absoluteVisualIdx === cursorVisualRowAbsolute;
      const renderedLine: React.ReactNode[] = [];
      const [logicalLineIdx] = mapEntry;
      const logicalLine = buffer.lines[logicalLineIdx] || '';
      const transformations =
        buffer.transformationsByLine[logicalLineIdx] ?? [];
      const tokens = parseInputForHighlighting(
        logicalLine,
        logicalLineIdx,
        transformations,
        focus && buffer.cursor[0] === logicalLineIdx
          ? buffer.cursor[1]
          : undefined,
        knownCommandNames,
      );
      const visualStartCol =
        buffer.visualToTransformedMap[absoluteVisualIdx] ?? 0;
      const visualEndCol = visualStartCol + cpLen(lineText);
      const segments = parseSegmentsFromTokens(
        tokens,
        visualStartCol,
        visualEndCol,
      );
      // Misspellings decorate prose only, so they are cut out of the plain
      // runs and never touch a command, an @ reference, or a placeholder.
      // スペルミスの装飾は通常の文章にだけ付ける。
      // 平文の部分から対象範囲を切り出し、コマンド、@ 参照、仮表示には重ねない。
      const spellSpans = spellcheckSpansByLine.get(logicalLineIdx) ?? [];
      let charCount = 0;
      segments.forEach((seg, segIdx) => {
        const color =
          seg.type === 'command' || seg.type === 'file' || seg.type === 'paste'
            ? theme.text.accent
            : theme.text.primary;
        const runs =
          seg.type === 'default' && spellSpans.length > 0
            ? splitTextBySpellcheckSpans(
                seg.text,
                visualStartCol + charCount,
                buffer.transformedToLogicalMaps[logicalLineIdx],
                spellSpans,
              )
            : [{ text: seg.text, misspelled: false }];

        runs.forEach((run, runIdx) => {
          const keywordRuns = splitRunByKeywordRanges(
            run.text,
            visualStartCol + charCount,
            buffer.transformedToLogicalMaps[logicalLineIdx],
            workflowKeywordRangesByLine.get(logicalLineIdx) ?? [],
          );
          keywordRuns.forEach((keywordRun, keywordRunIdx) => {
            const runLen = cpLen(keywordRun.text);
            let display = keywordRun.text;
            const runColor = keywordRun.keyword
              ? suppressWorkflowKeyword
                ? theme.text.secondary
                : theme.text.accent
              : run.misspelled
                ? spellcheckColor
                : color;
            if (isOnCursorLine) {
              const relCol = cursorVisualColAbsolute;
              const runStart = charCount;
              const runEnd = runStart + runLen;
              // The word under the cursor is never marked, so the cursor cell
              // and an underlined run cannot land on each other.
              // カーソルがある単語には印を付けず、カーソルのセルとスペルチェックの下線が重ならないようにする。
              if (relCol >= runStart && relCol < runEnd) {
                const charToHighlight = cpSlice(
                  display,
                  relCol - runStart,
                  relCol - runStart + 1,
                );
                const highlighted = showCursor
                  ? highlightCursor(charToHighlight, runColor ?? color)
                  : charToHighlight;
                display =
                  cpSlice(display, 0, relCol - runStart) +
                  highlighted +
                  cpSlice(display, relCol - runStart + 1);
              }
              charCount = runEnd;
            } else {
              charCount += runLen;
            }
            renderedLine.push(
              <Text
                key={`token-${segIdx}-${runIdx}-${keywordRunIdx}`}
                color={runColor}
                underline={run.misspelled || undefined}
              >
                {display}
              </Text>,
            );
          });
        });
      });

      const currentLineGhost = isOnCursorLine ? inlineGhost : '';
      const argHint =
        isOnCursorLine &&
        cursorVisualColAbsolute === cpLen(lineText) &&
        !currentLineGhost &&
        completion.commandArgumentHint
          ? // A hint authored as `argument-hint: " <file>"` keeps its leading
            // space (the frontmatter parser trims before unquoting), which
            // would leave a stray gap column after the cursor cell. A hint
            // that is only whitespace normalizes to '' and still gets the
            // plain end-of-line cursor below.
            // argument-hint の引用符の内側にある先頭の空白は、frontmatter パーサーが引用符を外す前に両端を整えるため残る。
            // そのままではカーソルの後に余計な1桁ができる。
            // 空白だけのヒントは空文字列に正規化し、下の通常の行末カーソルを表示する。
            completion.commandArgumentHint.trimStart()
          : '';
      if (
        isOnCursorLine &&
        cursorVisualColAbsolute === cpLen(lineText) &&
        !currentLineGhost
      ) {
        renderedLine.push(
          <Text key={`cursor-end-${cursorVisualColAbsolute}`}>
            {showCursor ? highlightCursor(' ', theme.text.primary) : ' '}
          </Text>,
        );
      }
      // The cursor sits *on* the ghost's first character rather than in a
      // blank cell before it — a leading blank would push the whole suggestion
      // one column to the right of where the text will actually land.
      // カーソルを候補の先頭文字に重ねる。
      // その前に空のセルを置くと、補完するときの実際の開始位置より候補全体が1桁右へずれてしまう。
      const cursorOnGhost = Boolean(
        focus &&
          isOnCursorLine &&
          showCursor &&
          cursorVisualColAbsolute === cpLen(lineText) &&
          currentLineGhost,
      );
      const ghostHead = cursorOnGhost ? cpSlice(currentLineGhost, 0, 1) : '';
      const ghostTail = cursorOnGhost
        ? cpSlice(currentLineGhost, 1)
        : currentLineGhost;
      return (
        <Box height={1} key={`vl-${absoluteVisualIdx}`}>
          <Text
            terminalCursorFocus={showCursor && isOnCursorLine}
            terminalCursorPosition={cpIndexToOffset(
              lineText,
              cursorVisualColAbsolute,
            )}
          >
            {renderedLine}
            {cursorOnGhost && highlightCursor(ghostHead, theme.text.primary)}
            {ghostTail && <Text color={theme.text.secondary}>{ghostTail}</Text>}
            {argHint && <Text color={theme.text.secondary}>{argHint}</Text>}
          </Text>
        </Box>
      );
    },
    [
      buffer.visualToLogicalMap,
      buffer.lines,
      buffer.transformationsByLine,
      buffer.cursor,
      buffer.visualToTransformedMap,
      buffer.transformedToLogicalMaps,
      focus,
      cursorVisualRowAbsolute,
      cursorVisualColAbsolute,
      showCursor,
      inlineGhost,
      completion.commandArgumentHint,
      highlightCursor,
      knownCommandNames,
      spellcheckSpansByLine,
      spellcheckColor,
      workflowKeywordRangesByLine,
      suppressWorkflowKeyword,
    ],
  );

  // Cursor visibility is now handled synchronously by text-buffer's scrollRowState
  // (see text-buffer.ts lines 2958-2970). No async scroll sync needed.
  // カーソルを表示範囲に収める処理は text-buffer の scrollRowState が同期的に行うため、非同期のスクロール位置合わせは不要。

  useEffect(() => {
    if (onSuggestionsVisibilityChange) {
      onSuggestionsVisibilityChange(shouldShowSuggestions);
    }
  }, [shouldShowSuggestions, onSuggestionsVisibilityChange]);

  const showYoloStyling = !shellModeActive && permissionMode === 'yolo';

  const permissionColor = permissionModeColor(permissionMode);
  const modeColor = permissionColor.startsWith('#')
    ? permissionColor
    : resolveThemeColor(permissionColor);

  let statusColor: string | undefined;
  let statusText = '';
  if (shellModeActive) {
    statusColor = theme.ui.symbol;
    statusText = i18n.get('status.shellModeAria');
  } else if (permissionMode !== 'default') {
    statusColor = modeColor;
    statusText = getLocalizedPermissionModeTitle(permissionMode, i18n.get);
  }

  const suggestionsMode =
    completion.completionMode === CompletionMode.AT ||
    completion.completionMode === CompletionMode.SHELL
      ? 'reverse'
      : isSlashInput(buffer.text) &&
          !buffer.text.includes(' ') &&
          !reverseSearchActive &&
          !commandSearchActive
        ? 'slash'
        : 'reverse';
  const renderSuggestionsInFooter =
    suggestionsPosition === 'footer' && shouldShowSuggestions;
  const showSuggestionsSeparator = !renderSuggestionsInFooter;
  // Ratcheting this height prevents suggestion filtering from shrinking the prompt
  // without adding extra blank footer rows.
  // 候補の絞り込みで高さを縮めないように保ち、入力欄が縮むのを防ぐ。
  // フッターに余分な空行を取る必要はない。
  const currentSuggestionsHeight =
    shouldShowSuggestions && activeCompletion.suggestions.length > 0
      ? Math.min(activeCompletion.suggestions.length, MAX_SUGGESTIONS_TO_SHOW) +
        (showSuggestionsSeparator ? 1 : 0)
      : 0;
  const reservedSuggestionsHeight = renderSuggestionsInFooter
    ? Math.max(footerSuggestionsReservedHeight, currentSuggestionsHeight)
    : undefined;

  useEffect(() => {
    if (!renderSuggestionsInFooter) {
      setFooterSuggestionsReservedHeight(0);
      return;
    }
    setFooterSuggestionsReservedHeight((prev) =>
      Math.max(prev, currentSuggestionsHeight),
    );
  }, [currentSuggestionsHeight, renderSuggestionsInFooter]);

  const suggestionsDisplayProps =
    useMemo<SuggestionsDisplayProps | null>(() => {
      if (!shouldShowSuggestions) {
        return null;
      }

      return {
        suggestions: activeCompletion.suggestions,
        activeIndex: activeCompletion.activeSuggestionIndex,
        isLoading: activeCompletion.isLoadingSuggestions,
        width: suggestionsWidth,
        reservedHeight: reservedSuggestionsHeight,
        scrollOffset: activeCompletion.visibleStartIndex,
        userInput: buffer.text,
        mode: suggestionsMode,
        expandedIndex: expandedSuggestionIndex,
        showSeparator: showSuggestionsSeparator,
      };
    }, [
      activeCompletion.activeSuggestionIndex,
      activeCompletion.isLoadingSuggestions,
      activeCompletion.suggestions,
      activeCompletion.visibleStartIndex,
      buffer.text,
      expandedSuggestionIndex,
      reservedSuggestionsHeight,
      shouldShowSuggestions,
      showSuggestionsSeparator,
      suggestionsMode,
      suggestionsWidth,
    ]);

  useLayoutEffect(() => {
    if (!onFooterSuggestionsChange) {
      return;
    }

    onFooterSuggestionsChange(
      renderSuggestionsInFooter ? suggestionsDisplayProps : null,
    );
  }, [
    onFooterSuggestionsChange,
    renderSuggestionsInFooter,
    suggestionsDisplayProps,
  ]);

  useEffect(
    () => () => {
      onFooterSuggestionsChange?.(null);
    },
    [onFooterSuggestionsChange],
  );

  const inlineSuggestionsNode =
    suggestionsDisplayProps && !renderSuggestionsInFooter ? (
      <Box>
        <SuggestionsDisplay {...suggestionsDisplayProps} />
      </Box>
    ) : null;
  const inlineSuggestionsPosition =
    suggestionsPosition === 'footer' ? 'below' : suggestionsPosition;

  // Shared prompt prefix element
  // 共通の入力プロンプトの接頭辞
  const promptPrefix = (
    <>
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
      ) : showYoloStyling ? (
        '*'
      ) : (
        '>'
      )}{' '}
    </>
  );

  // The next action is a preview until Tab accepts it. Keep it out of the
  // text buffer so Enter cannot submit it and typing starts the user's draft.
  // Ink wraps the preview, including CJK text, within the input frame.
  // 次の操作は Tab で採用するまでプレビューとして表示し、バッファには入れない。
  // Enter で誤って送信されず、文字を打てばユーザー自身の下書きが始まる。
  // プレビューは CJK 文字を含め、Ink が入力枠の幅で折り返す。
  const emptyInputHint = nextActionSuggestions.isVisible
    ? nextActionSuggestions.suggestions[0]?.text || placeholder
    : placeholder;

  // Shared input content element
  // 共通の入力本文の表示要素
  const defaultInputContent =
    buffer.text.length === 0 && emptyInputHint ? (
      <Box ref={inputCursorRef} width="100%">
        {showCursor ? (
          <Text
            wrap="wrap"
            terminalCursorFocus={showCursor}
            terminalCursorPosition={0}
          >
            {highlightCursor(
              cpSlice(emptyInputHint, 0, 1),
              theme.text.secondary,
            )}
            <Text color={theme.text.secondary}>{cpSlice(emptyInputHint, 1)}</Text>
          </Text>
        ) : (
          <Text color={theme.text.secondary}>{emptyInputHint}</Text>
        )}
      </Box>
    ) : (
      <Box
        ref={inputCursorRef}
        flexDirection="column"
        height={Math.min(buffer.viewportHeight, buffer.allVisualLines.length)}
        width="100%"
      >
        {buffer.viewportVisualLines.map((lineText, viewportIdx) => {
          const absoluteVisualIdx = buffer.visualScrollRow + viewportIdx;
          return renderVisualLine(lineText, absoluteVisualIdx);
        })}
        {additionalLines.map((ghostLine, index) => {
          const padding = Math.max(0, inputWidth - stringWidth(ghostLine));
          return (
            <Box height={1} key={`ghost-${index}`}>
              <Text color={theme.text.secondary}>
                {ghostLine}
                {' '.repeat(padding)}
              </Text>
            </Box>
          );
        })}
      </Box>
    );

  // While an external editor owns the prompt, replace the input with a hint.
  // Terminal editors clear the screen, so this is really for GUI editors, where
  // the terminal keeps rendering normally while the user edits elsewhere and
  // KeypressContext's input lock makes the prompt deaf to everything but the
  // two escape hatches named here.
  // 外部エディターが入力を受け持つ間は入力欄に案内を表示する。
  // 端末エディターは画面を消去するため、主に、別のウィンドウで編集している間も端末の描画が続く GUI エディター向け。
  // 入力ロック中は KeypressContext が、ここで案内する2つの操作以外を入力欄に渡さない。
  const inputContent = isExternalEditorActive ? (
    <Box ref={inputCursorRef}>
      <Text color={theme.text.secondary}>
        Save and close editor to continue · ctrl+x reopen · ctrl+c ×2 quit
      </Text>
    </Box>
  ) : (
    defaultInputContent
  );

  return (
    <>
      {inlineSuggestionsPosition === 'above' && inlineSuggestionsNode}
      <InputFrame active width={terminalWidth} title={sessionName}>
        <Text
          color={statusColor ?? theme.text.accent}
          aria-label={statusText || undefined}
        >
          {promptPrefix}
        </Text>
        <Box flexGrow={1} flexDirection="column" ref={innerBoxRef}>
          {inputContent}
        </Box>
      </InputFrame>
      {inlineSuggestionsPosition === 'below' && inlineSuggestionsNode}
    </>
  );
};
