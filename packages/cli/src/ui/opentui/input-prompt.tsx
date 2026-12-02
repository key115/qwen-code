/* eslint-disable react/no-unknown-property */
/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */
/** @jsxImportSource @opentui/react */

/**
 * The real InputPrompt, ported from the ink composer
 * (packages/cli/src/ui/components/InputPrompt.tsx + BaseTextInput.tsx) onto
 * OpenTUI. Ink owns text, logical caret and undo; the native textarea renders
 * that buffer and supplies mouse/selection geometry. Everything the original
 * adds on top is ported here:
 *
 *  - appearance: the BaseTextInput chrome — a full-width top border line, a
 *    bottom border only, the approval-mode `>`/`*` prefix in its status
 *    color (theme.text.accent otherwise), the dim placeholder
 *    ("Type your message or @path/to/file"), and the SuggestionsDisplay
 *    dropdown below the box;
 *  - history: ↑/↓ (and Ctrl+P/N) walk the submitted prompts through the
 *    ported InputHistory with the original two-step edge transition;
 *  - completions: `/command` suggestions from the real interactive command
 *    registry and `@` suggestions from ink's own useAtCompletion — files,
 *    prior sessions, MCP references and extensions behind a category tab bar —
 *    with the original accept rules (Tab/Enter, trailing space, directory
 *    drill-in);
 *  - Esc: double-Esc clears the buffer (footer-style "Press Esc again to
 *    clear." hint surfaced via onEscapeArmedChange); while streaming Esc
 *    interrupts instead (in shell mode it exits the mode first, and also
 *    interrupts a live turn);
 *  - Enter submits to the parent (real client wiring), `\`+Enter continues
 *    the line, Shift+Enter inserts a newline.
 *
 * 日本語
 * 本物の InputPrompt を、ink の入力欄（composer）（packages/cli/src/ui/components/InputPrompt.tsx +
 * BaseTextInput.tsx）から OpenTUI へ移植したもの。テキスト・論理キャレット・undo は ink 側（useTextBuffer）が
 * 所有し、ネイティブの textarea はそのバッファを描画してマウス／選択範囲のジオメトリを提供する。
 * 元の実装が上乗せしている機能はすべてここに移植されている:
 *
 *  - 外観: BaseTextInput の枠 — 全幅の上罫線、下罫線のみ、承認モードの `>`/`*` 接頭辞をその状態色で
 *    （それ以外は theme.text.accent）、薄い色のプレースホルダー（"Type your message or @path/to/file"）、
 *    ボックスの下の SuggestionsDisplay ドロップダウン;
 *  - 履歴: ↑/↓（および Ctrl+P/N）で送信済みプロンプトを、移植した InputHistory を通して、元と同じ
 *    2 段階の端（edge）遷移でたどる;
 *  - 補完: 本物の対話コマンドレジストリからの `/command` 候補と、ink 自身の useAtCompletion による `@` 候補
 *    （ファイル、過去のセッション、MCP 参照、拡張機能をカテゴリーのタブバーで切り替え）を、元と同じ確定ルール
 *    （Tab/Enter、末尾スペース、ディレクトリへの掘り下げ）で扱う;
 *  - Esc: Esc 2 回でバッファをクリア（フッター風の "Press Esc again to clear." ヒントを onEscapeArmedChange で
 *    通知）。ストリーミング中は代わりに Esc が中断になる（シェルモードではまずモードを抜け、実行中のターンも中断する）;
 *  - Enter は親に送信する（実際のクライアント接続）。`\`+Enter で行を継続し、Shift+Enter で改行を挿入する。
 */

// 【補足】このファイルの役割: OpenTUI 版 TUI のメイン入力欄コンポーネント OpenTuiInputPrompt を定義する。
// opentui-app-shell.tsx の <OpenTuiInputPrompt> として描画され、送信は props.onSubmit 経由で
// opentui-app-shell.tsx の submitInput()（スラッシュコマンドやシェルモードはここで処理）→ onSubmitPrompt
// （start-opentui-ui.tsx の handleSubmitPrompt）→ live-turn.ts（LLM へのターン送信）へ渡る。
// 主な関連ファイル:
// - input-prompt-model.ts: 補完・ペースト・Esc などの純粋なロジック（テスト容易性のため分離）。
// - input-prompt-key.ts: キー入力のエディター操作への振り分け（handleEditorKey）。
// - text-buffer-view.ts: ink の TextBuffer を OpenTUI の textarea に投影する。
// - input-submission.ts: 送信内容の型と、キャンセル時の下書き復元。
// - key-map.ts: ink と共通のキーバインド判定。
// 状態の多くを useRef で保持しているのは、OpenTUI のキーイベントが 1 回のレンダー中に連続して届く
// （バッチ）ため、useState の値ではなく最新値を同期的に読む必要があるからである（batch-cursor.ts も同じ目的）。

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from 'react';
import {
  useKeyboard,
  useRenderer,
  useTerminalDimensions,
} from '@opentui/react';
import {
  handleEditorKey,
  isDeleteWordBackwardSequence,
  isPrintableKeyInput,
  isUnmodifiedBackspaceSequence,
} from './input-prompt-key.js';
import type { KeyEvent, PasteEvent, TextareaRenderable } from '@opentui/core';
import { decodePasteBytes } from '@opentui/core';
import { ApprovalMode, Storage, type Config } from '@qwen-code/qwen-code-core';
import {
  clipboardHasImage,
  saveClipboardImage,
  cleanupOldClipboardImages,
  readClipboardText,
} from '../utils/clipboardUtils.js';
import path from 'node:path';
import { copyFile, mkdir, stat, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { classifyPastedImagePaths } from '../utils/pasted-image-paths.js';
import { isSlashCommand } from '../utils/commandUtils.js';
import {
  framePasteExpansion,
  unframeClipboardPastes,
} from '../utils/paste-placeholders.js';
import { editTextInExternalEditor } from '../utils/external-editor.js';
import type { Key } from '../hooks/useKeypress.js';
import { useDoublePress } from '../hooks/useDoublePress.js';
import type { VimBuffer } from '../hooks/vim.js';
import {
  useTextBuffer,
  logicalPosToOffset,
  handleTextBufferInput,
} from '../components/shared/text-buffer.js';
import {
  projectTextBuffer,
  nativeOffsetToCodePoint,
  replaceNativeSelection,
} from './text-buffer-view.js';
import { createVimBuffer } from './vim-buffer.js';
import { useShellHistory } from '../hooks/useShellHistory.js';
import { useReverseSearchCompletion } from '../hooks/useReverseSearchCompletion.js';
import {
  allowEditorTypeInSandbox,
  isValidEditorType,
} from '@qwen-code/qwen-code-core/utils/editor.js';
import {
  restoreInputSubmissions,
  type OpenTuiRestoredDraft,
  type OpenTuiInputSubmission,
  type OpenTuiCancelSettled,
  type OpenTuiComposerSlot,
} from './input-submission.js';
import type { CommandContext, SlashCommand } from '../commands/types.js';
import type { RecentSlashCommand } from '../hooks/useSlashCompletion.js';
import {
  MAX_SUGGESTION_LABEL_WIDTH,
  normalizeDescription,
  prepareSuggestionLabel,
  type Suggestion,
} from '../utils/suggestions.js';
import {
  clipToWidth,
  cpLen,
  getCachedStringWidth,
  sanitizeTerminalLine,
  sanitizeTerminalText,
  stripUnsafeCharacters,
  toCodePoints,
  truncateToWidth,
} from '../utils/textUtils.js';
import { C } from './theme.js';
import { useBatchSafeCursor, useBatchSafeState } from './batch-cursor.js';
import { useFollowupSuggestionsCLI } from '../hooks/useFollowupSuggestions.js';
import { useAtCompletion } from '../hooks/useAtCompletion.js';
import { categoryLabel } from '../components/SuggestionsDisplay.js';
import { t } from '../../i18n/index.js';
import { InputHistory } from './input-history.js';
import {
  usePromptVoiceInput,
  type PromptVoiceInputOptions,
} from '../hooks/use-prompt-voice-input.js';
import { OpenTuiVoiceIndicator } from './OpenTuiVoiceIndicator.js';
import { Command, matchesCommand, toOriginalKey } from './key-map.js';
import { loadInteractiveCommands } from './slash-dispatch.js';
import { useSubscriptionCommandVisibility } from '../hooks/use-subscription-command-visibility.js';
import {
  CompletionMode,
  EscapeClearModel,
  MAX_SUGGESTIONS_TO_SHOW,
  applyCompletion,
  atCategoryTabs,
  commandCompletionItemsToSuggestions,
  decideSubmit,
  detectCompletionTarget,
  expandPendingPastePlaceholders,
  filterByCategory,
  freePastePlaceholderId,
  isLargePaste,
  isPerfectMatchForTarget,
  nextCategory,
  nextLargePastePlaceholder,
  normalizePastedText,
  parsePastePlaceholder,
  parseSlashCommandQuery,
  slashCommandPool,
  slashCompletionPositions,
  subcommandSuggestions,
  suggestionWindow,
  type CompletionCategory,
} from './input-prompt-model.js';

/**
 * Minimal CommandContext for argument completion (`command.completion`).
 * Same shape as the dispatcher's context; completion functions read
 * `services.config` (or nothing) and never drive UI.
 *
 * 日本語
 * 引数補完（`command.completion`）用の最小限の CommandContext。ディスパッチャーのコンテキストと同じ形で、
 * 補完関数は `services.config` だけを読む（または何も読まない）し、UI を操作することもない。
 */
// 【補足】UI 系の操作はすべて何もしないスタブ。`as unknown as CommandContext` で型を強制しているので、
// 補完関数が想定外のフィールドを読んだ場合はコンパイル時ではなく実行時に undefined となる点に注意。
function buildCompletionContext(
  config: Config | null,
  invocation: { raw: string; name: string; args: string },
): CommandContext {
  return {
    executionMode: 'interactive',
    invocation,
    services: { config, settings: null, logger: null },
    ui: {
      history: [],
      addItem: () => 0,
      clear: () => {},
      setDebugMessage: () => {},
      pendingItem: null,
      setPendingItem: () => {},
      btwItem: null,
      setBtwItem: () => {},
      cancelBtw: () => {},
      btwAbortControllerRef: { current: null },
      isIdleRef: { current: true },
      loadHistory: () => {},
      refreshStatic: () => {},
      toggleVimEnabled: async () => false,
      setGeminiMdFileCount: () => {},
      reloadCommands: () => {},
      setSessionName: () => {},
      extensionsUpdateState: new Map(),
      dispatchExtensionStateUpdate: () => {},
      addConfirmUpdateExtensionRequest: () => {},
    },
    session: {
      stats: {
        sessionId: '',
        sessionStartTime: new Date(),
        metrics: {},
        lastPromptTokenCount: 0,
        promptCount: 0,
      },
      sessionShellAllowlist: new Set<string>(),
    },
  } as unknown as CommandContext;
}

const DEFAULT_PLACEHOLDER = '  Type your message or @path/to/file';
const ESCAPE_ARM_HINT = 'Press Esc again to clear.';
const noPathInference = () => false;
/** Floor a described `@` row keeps for its description (ink parity). （説明付きの `@` 行が説明のために確保する最小幅（ink と同等）） */
const MIN_DESCRIPTION_WIDTH = 12;

/** Approval-mode chrome exactly like InputPrompt's statusColor/prefix. （承認モードに応じた枠の装飾。InputPrompt の statusColor/prefix とまったく同じ） */
function promptChrome(approvalMode: ApprovalMode | undefined): {
  prefix: string;
  color?: string;
} {
  switch (approvalMode) {
    case ApprovalMode.AUTO_EDIT:
      return { prefix: '>', color: C.warningDim };
    case ApprovalMode.AUTO:
      return { prefix: '>', color: C.purple };
    case ApprovalMode.YOLO:
      return { prefix: '*', color: C.errorDim };
    case ApprovalMode.PLAN:
    case ApprovalMode.DEFAULT:
      return { prefix: '>' };
    default:
      return { prefix: '>' };
  }
}

// 【補足】ApprovalMode（承認モード）はツール実行時にユーザー確認を求めるかの方針。AUTO_EDIT はファイル編集を自動承認、
// YOLO はすべて自動承認（危険なので赤系の色と `*` で目立たせる）、PLAN は計画のみで実行しない。

// 【補足】Attachment は貼り付けた画像などの添付ファイル。Draft は入力中の下書きに付随する状態で、
// pending は添付処理（クリップボード画像の保存など）の非同期 Promise、valid はセッション切り替え等で
// 無効化されたかどうかを表す。
type Attachment = { id: string; path: string; filename: string };
type Draft = {
  attachments: Attachment[];
  pending: Promise<void> | null;
  fallback: string[];
  valid: boolean;
};
const newDraft = (): Draft => ({
  attachments: [],
  pending: null,
  fallback: [],
  valid: true,
});

// 【補足】OpenTuiInputPrompt の props。opentui-app-shell.tsx が組み立てて渡す。
// onSubmit が false（または false に解決する Promise）を返すと送信は受理されなかったことを表し、
// submitDraft() は内容を入力欄へ戻す（restoreSubmission）。
export interface InputPromptProps {
  screenReader?: boolean;
  onSubmit: (
    text: string,
    imagePaths?: readonly string[],
    options?: Omit<OpenTuiInputSubmission, 'text' | 'imagePaths'>,
  ) => boolean | Promise<boolean>;
  onNotice?: (text: string) => void;
  preferredEditor?: string;
  voice?: Omit<PromptVoiceInputOptions, 'config' | 'buffer' | 'onSubmit'>;
  vim?: {
    buffer: RefObject<VimBuffer | null>;
    handleInput: (key: Key) => boolean;
    enabled: boolean;
  };
  /** Submitted prompts (chronological) feeding history navigation. （履歴ナビゲーションに使う送信済みプロンプト（時系列順）） */
  userMessages: readonly string[];
  config?: Config;
  /** Live agent turn in flight: Esc interrupts instead of clearing. （エージェントのターンが実行中: Esc はクリアではなく中断になる） */
  streaming?: boolean;
  /** Esc-while-streaming hook (aborts the live turn in the parent). （ストリーミング中の Esc 用フック（親で実行中のターンを中断する）） */
  onInterrupt?: (onSettled?: OpenTuiCancelSettled) => void;
  onCancelCommand?: () => boolean;
  onShellKey?: (key: KeyEvent) => boolean;
  onShellPaste?: (text: string) => boolean;
  onRetry?: () => void;
  onRewind?: () => void;
  approvalMode?: ApprovalMode;
  placeholder?: string;
  topRightLabel?: string;
  focus?: boolean;
  /** Reports the double-Esc armed state (the footer hint). （Esc 2 回押しの待機状態を通知する（フッターのヒント用）） */
  onEscapeArmedChange?: (armed: boolean) => void;
  /** Lets the parent read/clear the composer buffer (Ctrl+Q queue). （親が入力欄のバッファを読み書き・クリアできるようにする（Ctrl+Q のキュー用）） */
  composerHandle?: OpenTuiComposerSlot;
  /** Queued prompts awaiting the next turn (drives Esc/↑ pop-back parity). （次のターンを待つキュー中のプロンプト数（Esc/↑ での取り出しの ink 互換動作に使う）） */
  queueLength?: number;
  /** Returns editable queued payloads with their attachments and source. （キュー中の内容を、添付と元情報付きの編集可能な形で返す） */
  onPopQueue?: () => OpenTuiInputSubmission | null;
  /** Recently used slash commands feeding recency-weighted ranking. （最近使ったスラッシュコマンド。新しさで重み付けした順位付けに使う） */
  recentSlashCommands?: ReadonlyMap<string, RecentSlashCommand>;
  /** U-7: finished follow-up suggestion published by the entry layer. （U-7: エントリー層が公開した、生成完了済みのフォローアップ提案） */
  promptSuggestion?: string | null;
  /** U-7: clears the published suggestion (accept/typing/submit). （U-7: 公開済みの提案を消す（確定・入力・送信時）） */
  onPromptSuggestionDismiss?: () => void;
  /**
   * U-7/R2-2: aborts the suggestion without clearing it — typing over the
   * ghost keeps it restorable after type-then-delete (ink parity).
   *
   * 日本語
   * U-7/R2-2: 提案を消さずに中断する — ゴースト表示の上に入力しても、入力して消した後に復元できる（ink と同等）。
   */
  onPromptSuggestionAbort?: () => void;
  /** U-33: `!` shell mode is active (ink shellModeActive chrome parity). （U-33: `!` シェルモードが有効（ink の shellModeActive の装飾と同等）） */
  shellModeActive?: boolean;
  /** U-33: toggles shell mode (empty-buffer `!`, ink InputPrompt parity). （U-33: シェルモードを切り替える（空バッファでの `!`、ink の InputPrompt と同等）） */
  onToggleShellMode?: () => void;
  /**
   * Completion-dropdown visibility, lifted for the shell: ink's Composer hides
   * the footer while the suggestion list is open, and here the footer is a
   * sibling of the composer rather than a child of it.
   *
   * 日本語
   * 補完ドロップダウンの表示状態を、シェル（アプリ外枠）向けに持ち上げたもの。ink の Composer は候補リストが
   * 開いている間フッターを隠すが、ここではフッターは入力欄の子ではなく兄弟要素なので親に通知する必要がある。
   */
  onSuggestionsVisibilityChange?: (visible: boolean) => void;
  /**
   * Cycles the approval mode (ink `useAutoAcceptIndicator`). The shell owns
   * Shift+Tab itself, so this is only the Windows bare-Tab fallback — the one
   * route that has to stay here, because the composer is the only place that
   * knows whether Tab was already spent on a completion.
   *
   * 日本語
   * 承認モードを循環切り替えする（ink の `useAutoAcceptIndicator`）。Shift+Tab はシェル自身が扱うので、
   * これは Windows の素の Tab 用フォールバックだけである — ここに残す必要がある唯一の経路で、
   * Tab がすでに補完の確定に使われたかどうかを知っているのは入力欄だけだからである。
   */
  onCycleApprovalMode?: () => void;
}

// 【補足】React の関数コンポーネント。@opentui/react のレンダラーにより端末上に描画される
// （ファイル先頭の @jsxImportSource で JSX の変換先を OpenTUI に切り替えている）。
export function OpenTuiInputPrompt(props: InputPromptProps) {
  const {
    onSubmit,
    onNotice,
    userMessages,
    config,
    streaming = false,
    onInterrupt,
    onCancelCommand,
    approvalMode,
    placeholder = DEFAULT_PLACEHOLDER,
    topRightLabel,
    focus = true,
    onEscapeArmedChange,
    queueLength = 0,
    onPopQueue,
    recentSlashCommands,
    promptSuggestion,
    onPromptSuggestionDismiss,
    onPromptSuggestionAbort,
    shellModeActive = false,
    onToggleShellMode,
    onSuggestionsVisibilityChange,
    onCycleApprovalMode,
  } = props;

  const { width } = useTerminalDimensions();
  const renderer = useRenderer();
  // 【補足】「xxxRef.current = xxx」をレンダーごとに代入するパターンは、コールバック内から常に最新の props を
  // 読むためのもの（useCallback の依存配列を増やさずに済む）。
  const focusRef = useRef(focus);
  focusRef.current = focus;
  const shellModeRef = useRef(shellModeActive);
  shellModeRef.current = shellModeActive;
  const editorRef = useRef<TextareaRenderable | null>(null);
  const scrollCursorBefore = useRef<number | null>(null);
  const vimModeEnabled = props.vim?.enabled ?? false;
  const userMessagesRef = useRef(userMessages);
  userMessagesRef.current = userMessages;
  // Read through a ref inside refreshCompletion so recency updates never
  // widen the callback's dependency list (it stays keyed to config only).
  // refreshCompletion 内では ref 経由で読むので、使用履歴の更新でコールバックの依存リストが広がらない
  // （依存は config だけに保たれる）。
  const recentSlashCommandsRef = useRef(recentSlashCommands);
  recentSlashCommandsRef.current = recentSlashCommands;

  // 【補足】useRef + 初回だけ new する「遅延初期化」パターン。クラスのインスタンスをレンダーをまたいで 1 つだけ保持する。
  const historyRef = useRef<InputHistory | null>(null);
  if (!historyRef.current) {
    historyRef.current = new InputHistory(() => userMessagesRef.current);
  }
  const escapeRef = useRef<EscapeClearModel | null>(null);
  if (!escapeRef.current) {
    escapeRef.current = new EscapeClearModel();
  }

  // 【補足】テキストの実体は ink の useTextBuffer が持つ。textVersion はバッファ変更時に再レンダーを起こし、
  // 補完候補などの派生状態を再計算させるためのカウンター。
  const [textVersion, setTextVersion] = useState(0);
  const onBufferChange = useCallback(() => setTextVersion((v) => v + 1), []);
  const buffer = useTextBuffer({
    viewport: {
      width: editorRef.current?.width || Math.max(1, width - 2),
      height: 8,
    },
    onChange: onBufferChange,
    pasteHistory: {
      capture: () => pendingPastesRef.current,
      restore: (snapshot) => restorePasteMap(snapshot),
    },
    isValidPath: noPathInference,
    shellModeActive,
  });
  const bufferRef = useRef(buffer);
  bufferRef.current = buffer;
  const [logicalRow, logicalCol] = buffer.cursor;
  useEffect(() => {
    onBufferChange();
  }, [logicalRow, logicalCol, onBufferChange]);
  const replaceText = useCallback((text: string) => {
    editorRef.current?.clearSelection();
    bufferRef.current.setText(text);
  }, []);
  const insertText = useCallback((value: string) => {
    const text = stripUnsafeCharacters(value.replace(/\r\n?/g, '\n'));
    const editor = editorRef.current;
    if (!editor || !replaceNativeSelection(editor, bufferRef.current, text)) {
      bufferRef.current.insert(text);
    }
  }, []);
  // 【補足】Backspace の特殊処理: キャレットの直前が大きなペーストのプレースホルダー（例: "[Pasted Content 1200 chars]"）
  // なら、1 文字ずつではなくプレースホルダー全体を削除し、対応するペースト本文とプレースホルダー ID も解放する。
  const backspace = useCallback(() => {
    const editor = editorRef.current;
    if (editor && replaceNativeSelection(editor, bufferRef.current, '')) return;
    if (pendingPastesRef.current.size > 0) {
      const plainText = bufferRef.current.text;
      const codePoints = toCodePoints(plainText);
      const cursorCpOffset = logicalPosToOffset(
        bufferRef.current.lines,
        ...bufferRef.current.cursor,
      );
      for (const placeholder of pendingPastesRef.current.keys()) {
        const placeholderStart = cursorCpOffset - placeholder.length;
        if (
          placeholderStart >= 0 &&
          codePoints.slice(placeholderStart, cursorCpOffset).join('') ===
            placeholder
        ) {
          bufferRef.current.replaceRangeByOffset(
            placeholderStart,
            cursorCpOffset,
            '',
          );
          pendingPastesRef.current.delete(placeholder);
          const parsedPlaceholder = parsePastePlaceholder(placeholder);
          if (parsedPlaceholder) {
            freePastePlaceholderId(
              activePlaceholderIdsRef.current,
              parsedPlaceholder.charCount,
              parsedPlaceholder.id,
            );
          }
          return;
        }
      }
    }
    bufferRef.current.backspace();
  }, []);
  // 【補足】Vim モード用のバッファ。キー処理を handleTextBufferInput に通しつつ、挿入・削除・移動の各操作を
  // このコンポーネントの関数（ペーストのプレースホルダー処理やネイティブ選択範囲の置換を含む）へ転送する。
  const vimBuffer = useMemo(() => {
    const forwarding = createVimBuffer(() => bufferRef.current);
    forwarding.handleInput = (key) =>
      handleTextBufferInput(key, {
        insert: insertText,
        newline: () => insertText('\n'),
        backspace,
        del: () => {
          const editor = editorRef.current;
          if (!editor || !replaceNativeSelection(editor, bufferRef.current, ''))
            bufferRef.current.del();
        },
        move: (direction) => {
          editorRef.current?.clearSelection();
          bufferRef.current.move(direction);
        },
        deleteWordLeft: () => bufferRef.current.deleteWordLeft(),
        deleteWordRight: () => bufferRef.current.deleteWordRight(),
        undo: () => {
          editorRef.current?.clearSelection();
          bufferRef.current.undo();
        },
        redo: () => {
          editorRef.current?.clearSelection();
          bufferRef.current.redo();
        },
      });
    return forwarding;
  }, [insertText, backspace]);
  // 【補足】useLayoutEffect は描画前に同期的に走る副作用。バッファの内容をネイティブ textarea に投影し、
  // 画面のちらつき（古い内容の一瞬の表示）を防ぐ。
  useLayoutEffect(() => {
    if (props.vim) props.vim.buffer.current = vimBuffer;
    const editor = editorRef.current;
    if (editor) projectTextBuffer(editor, buffer, renderer.widthMethod);
    return () => {
      if (props.vim) props.vim.buffer.current = null;
    };
  }, [buffer, vimBuffer, props.vim, renderer]);
  const shellHistory = useShellHistory(
    config?.getProjectRoot?.() ?? process.cwd(),
  );
  const { addCommandToHistory } = shellHistory;
  const {
    value: searchActive,
    ref: searchActiveRef,
    setValue: setSearchActive,
  } = useBatchSafeState(false);
  const [expandedSearchIndex, setExpandedSearchIndex] = useState(-1);
  const commandHistory = useMemo(
    () => [...userMessages].reverse(),
    [userMessages],
  );
  const setSearchText = useCallback(
    (text: string) => {
      replaceText(shellModeActive ? text : unframeClipboardPastes(text));
      setTextVersion((v) => v + 1);
    },
    [replaceText, shellModeActive],
  );
  // 【補足】Ctrl+R の逆方向履歴検索（reverse search）。シェルモードではシェルコマンド履歴、通常時はプロンプト履歴を検索する。
  const search = useReverseSearchCompletion(
    { text: bufferRef.current.text, setText: setSearchText },
    shellModeActive ? shellHistory.history : commandHistory,
    searchActive,
  );
  const { resetCompletionState: resetSearchCompletion } = search;
  // Raw producer output. `suggestions` below is this list filtered to the
  // active `@` category tab, so navigation, acceptance and the visible window
  // all index the same rows the user sees (ink useCompletion).
  // 生成側の生の出力。下の `suggestions` はこのリストを現在の `@` カテゴリータブで絞り込んだもので、
  // ナビゲーション・確定・表示ウィンドウがすべてユーザーに見えている同じ行を指すようにしている（ink の useCompletion）。
  const [rawSuggestions, setRawSuggestions] = useState<readonly Suggestion[]>(
    [],
  );
  const {
    value: activeCategory,
    ref: activeCategoryRef,
    setValue: setActiveCategory,
  } = useBatchSafeState<CompletionCategory>('all');
  const categoryTabs = searchActive ? [] : atCategoryTabs(rawSuggestions);
  // Derived rather than corrected in an effect: a tab that a newer result set
  // no longer contains reads as 'all' for this render, which is ink's fallback.
  // effect で補正するのではなく導出する: 新しい結果集合にもう含まれないタブは、このレンダーでは 'all' として扱う。
  // これは ink のフォールバックと同じ。
  const atCategory = categoryTabs.includes(activeCategory)
    ? activeCategory
    : 'all';
  const suggestions = searchActive
    ? search.suggestions
    : filterByCategory(rawSuggestions, atCategory);
  const {
    cursor: completionIndex,
    cursorRef: activeIndexRef,
    setCursor: setActiveIndex,
  } = useBatchSafeCursor();
  const activeIndex = searchActive
    ? search.activeSuggestionIndex
    : completionIndex;
  const [loadingSuggestions, setLoadingSuggestions] = useState(false);
  const [escapeArmed, setEscapeArmed] = useState(false);
  const [rewindArmed, setRewindArmed] = useState(false);
  const rewindPress = useDoublePress(() => props.onRewind?.(), setRewindArmed);
  // 【補足】draftRef は現在の下書き（添付・非同期処理・有効フラグ）。claimedDraftRef は送信処理が
  // 引き取った下書き（添付処理の完了待ちや onSubmit の結果待ちの間だけセットされる）。セット中は二重送信を拒否し、
  // キャンセル時に中断したプロンプトを入力欄へ戻してよいかの判定にも使う。
  const draftRef = useRef<Draft>(newDraft());
  const claimedDraftRef = useRef<Draft | null>(null);
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const {
    value: selectedAttachment,
    ref: selectedAttachmentRef,
    setValue: setSelectedAttachment,
  } = useBatchSafeState(-1);
  const restoredProvenanceRef = useRef<{
    text: string;
    submittedPrompt: string;
  } | null>(null);
  const clipboardUnavailableShownRef = useRef(false);
  const showAttachments = useCallback(
    () => setAttachments([...draftRef.current.attachments]),
    [],
  );
  const completionModeRef = useRef<CompletionMode>(CompletionMode.IDLE);
  // History-restored text suppresses re-opening the dropdown, like the
  // original's isHistoryRestoredText.
  // 履歴から復元したテキストではドロップダウンを再表示しない。元の実装の isHistoryRestoredText と同じ。
  const historyRestoredTextRef = useRef<string | null>(null);
  const unknownHistoryInputRef = useRef(false);
  const restoredQueueDraftRef = useRef<OpenTuiRestoredDraft | null>(null);
  const dismissedUntilChangeRef = useRef<string | null>(null);
  const [commands, setCommands] = useState<readonly SlashCommand[]>([]);
  const presentedCommands = useSubscriptionCommandVisibility(
    commands,
    config ?? null,
  );
  const commandsRef = useRef(presentedCommands);
  useLayoutEffect(() => {
    commandsRef.current = presentedCommands;
  }, [presentedCommands]);
  // Query-relative replacement range for the current buffer's SLASH target.
  // The perfect-match verdict is deliberately not cached alongside it: Enter
  // recomputes that one from the buffer (see the Enter branch below).
  // 現在のバッファの SLASH（`/` コマンド）補完対象について、クエリ相対の置換範囲。
  // 完全一致かどうかの判定は意図的にここへ一緒にキャッシュしない: Enter のときにバッファから再計算する（下の Enter 分岐を参照）。
  const slashRangeRef = useRef<{ start: number; end: number } | null>(null);
  // Sequence guard for async argument completion (drops stale results).
  // 非同期の引数補完用のシーケンス番号ガード（古い結果を捨てる）。
  const slashSearchSeqRef = useRef(0);
  // The user navigated the dropdown with ↑/↓ (reset on recompute/accept):
  // with a perfect match AND navigation, Enter accepts the highlighted
  // suggestion instead of submitting the typed text (ink navigatedRef).
  // ユーザーが ↑/↓ でドロップダウンを操作したか（再計算・確定時にリセット）。完全一致「かつ」操作済みの場合、
  // Enter は入力済みテキストを送信する代わりにハイライト中の候補を確定する（ink の navigatedRef）。
  const suggestionNavigatedRef = useRef(false);
  // Large-paste collapsing: placeholder → full pasted text, restored on
  // submit (ink pendingPastes).
  // 大きなペーストの折りたたみ: プレースホルダー → ペーストされた全文。送信時に展開して戻す（ink の pendingPastes）。
  // 【補足】activePlaceholderIdsRef は「文字数ごとに使用中のプレースホルダー ID の集合」で、
  // 同じ文字数のペーストが複数あっても [Pasted Content 1200 chars] #2 のように ID で区別するために使う。
  const pendingPastesRef = useRef<Map<string, string>>(new Map());
  const activePlaceholderIdsRef = useRef<Map<number, Set<number>>>(new Map());
  // 【補足】Ctrl+R 検索を開始した時点の入力状態のスナップショット。検索中に Esc でキャンセルしたとき、
  // テキスト・キャレット・ペースト対応表などをこの状態に戻す（下の Ctrl+R / Esc の分岐を参照）。
  const searchSnapshot = useRef({
    text: '',
    offset: 0,
    provenance: restoredProvenanceRef.current,
    restoredDraft: restoredQueueDraftRef.current,
    unknownInput: false,
    historyText: historyRestoredTextRef.current,
    pasteExpansions: new Map<string, string>(),
    placeholderIds: new Map<number, Set<number>>(),
  });
  const invalidateImportedInput = useCallback(() => {
    restoredProvenanceRef.current = null;
    restoredQueueDraftRef.current = null;
    unknownHistoryInputRef.current = true;
  }, []);
  useLayoutEffect(
    () => () => {
      restoredQueueDraftRef.current = null;
    },
    [],
  );

  // U-7: follow-up suggestion lifecycle, shared with ink via the
  // renderer-neutral controller hook. Acceptance inserts into the composer
  // buffer (never submits — /clear must not fire on Enter).
  // U-7: フォローアップ提案のライフサイクル。レンダラー非依存のコントローラーフックを介して ink と共有している。
  // 確定すると入力欄のバッファに挿入する（送信はしない — Enter で /clear が発火してはならない）。
  // 【補足】フォローアップ提案とは、ターン完了後にモデルが生成する「次に打ちそうな入力」の候補で、
  // 入力欄にゴースト（薄い文字）として表示される。
  const {
    state: followupState,
    accept: acceptFollowup,
    dismiss: dismissFollowup,
    recordKeystroke: recordFollowupKeystroke,
    setSuggestion: setFollowupSuggestion,
  } = useFollowupSuggestionsCLI({
    config,
    isFocused: focus,
    onAccept: (suggestion) => {
      const el = editorRef.current;
      if (!el) return;
      insertText(suggestion);
      setTextVersion((v) => v + 1);
    },
  });
  useEffect(() => {
    setFollowupSuggestion(promptSuggestion ?? null);
  }, [setFollowupSuggestion, promptSuggestion]);
  // Single source of truth for "is there a suggestion the user can accept
  // right now" (ink availableSuggestion): the live controller suggestion if
  // visible, otherwise the persisted prop (pre-show delay / type-then-delete).
  // 「今ユーザーが確定できる提案があるか」の唯一の情報源（ink の availableSuggestion）。表示中ならコントローラーの
  // ライブな提案、そうでなければ保持されている prop（表示前の遅延中／入力して消した後）を使う。
  const availableSuggestion: string | null =
    followupState.isVisible || promptSuggestion
      ? (followupState.suggestion ?? promptSuggestion ?? null)
      : null;

  // 【補足】ペーストの対応表をスナップショットから丸ごと復元し、使用中のプレースホルダー ID も再構築する。
  // undo/redo（useTextBuffer の pasteHistory）やキューからの下書き復元で使う。
  const restorePasteMap = useCallback(
    (snapshot: ReadonlyMap<string, string>) => {
      const restored = new Map(snapshot);
      pendingPastesRef.current.clear();
      for (const [placeholder, body] of restored) {
        pendingPastesRef.current.set(placeholder, body);
      }
      activePlaceholderIdsRef.current.clear();
      for (const placeholder of restored.keys()) {
        const parsed = parsePastePlaceholder(placeholder);
        if (!parsed) continue;
        const ids =
          activePlaceholderIdsRef.current.get(parsed.charCount) ??
          new Set<number>();
        ids.add(parsed.id);
        activePlaceholderIdsRef.current.set(parsed.charCount, ids);
      }
    },
    [],
  );
  const restoreQueuedDraft = useCallback(
    (draft: OpenTuiRestoredDraft) => {
      restorePasteMap(draft.pasteExpansions ?? new Map());
      unknownHistoryInputRef.current = draft.hasUnknownInput;
      restoredQueueDraftRef.current = draft;
    },
    [restorePasteMap],
  );

  // Shell mode overrides the approval chrome (ink InputPrompt order: `!` wins
  // over the approval-mode prefix). The label itself lives in the footer, as
  // ink's ShellModeIndicator does.
  // シェルモードは承認モードの装飾より優先する（ink の InputPrompt の順序: `!` が承認モードの接頭辞に勝つ）。
  // ラベル自体は ink の ShellModeIndicator と同様にフッターにある。
  const chrome = searchActive
    ? { prefix: '(r:)', color: C.accent }
    : shellModeActive
      ? { prefix: '!', color: C.symbol }
      : promptChrome(approvalMode);
  const borderColor = focus
    ? (chrome.color ?? C.borderFocused)
    : C.borderDefault;

  // ── real command registry feeding /-completion ──────────────────────────
  // ── /-補完に供給する本物のコマンドレジストリ ──
  // 【補足】cancelled フラグは、非同期読み込みの完了前にアンマウント／config 変更が起きた場合に
  // 古い結果で state を更新しないためのクリーンアップ（AbortController を使わない簡易版）。
  useEffect(() => {
    let cancelled = false;
    loadInteractiveCommands(config ?? null)
      .then((commands) => {
        if (!cancelled) setCommands(commands);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [config]);

  // ── @-completion sources (files, sessions, MCP, extensions) ──────────────
  // ink's own hook, reused verbatim: it owns the FileSearch lifecycle and the
  // merge order (mcp → file → session). `refreshCompletion` publishes the
  // query; null disables the hook.
  // ── @-補完のソース（ファイル、セッション、MCP、拡張機能）──
  // ink 自身のフックをそのまま再利用する: FileSearch のライフサイクルとマージ順（mcp → file → session）を持つ。
  // `refreshCompletion` がクエリを公開し、null ならフックは無効になる。
  const projectRoot = config?.getTargetDir() ?? process.cwd();
  const [atQuery, setAtQuery] = useState<string | null>(null);
  // Both callbacks are gated on the mode ref: leaving AT makes the hook
  // dispatch RESET, and that flush lands after the render in which
  // refreshCompletion already published the slash list for the same keystroke.
  // 両方のコールバックはモードの ref で制限する: AT モードを抜けるとフックは RESET をディスパッチするが、
  // その反映は、同じキー入力で refreshCompletion がすでにスラッシュの候補一覧を公開したレンダーの後に届くため。
  const onAtSuggestions = useCallback(
    (next: Suggestion[]) => {
      if (completionModeRef.current !== CompletionMode.AT) return;
      setRawSuggestions(next);
      setActiveIndex(0);
    },
    [setActiveIndex],
  );
  const onAtLoading = useCallback((loading: boolean) => {
    if (completionModeRef.current !== CompletionMode.AT) return;
    setLoadingSuggestions(loading);
  }, []);
  useAtCompletion({
    enabled: atQuery !== null,
    pattern: atQuery ?? '',
    config: config ?? undefined,
    cwd: projectRoot,
    setSuggestions: onAtSuggestions,
    setIsLoadingSuggestions: onAtLoading,
  });

  // The completion target for the buffer as it stands right now. Read from the
  // editor, never from published state, so a key that lands before the
  // completion effect flushes still sees the text the user typed.
  // 現時点のバッファに対する補完対象。公開済みの state ではなくエディター（バッファ）から読むので、
  // 補完の effect が反映される前に届いたキーでも、ユーザーが入力したテキストが見える。
  const currentCompletionTarget = useCallback(() => {
    const el = editorRef.current;
    if (!el) return null;
    const text = bufferRef.current.text;
    const [row, col] = bufferRef.current.cursor;
    const lines = bufferRef.current.lines;
    return detectCompletionTarget(
      lines,
      row,
      col,
      text,
      logicalPosToOffset(lines, row, col),
      commandsRef.current,
    );
  }, []);

  // ── completion recomputation on every buffer/cursor change ──────────────
  // ── バッファ／カーソルが変わるたびに補完を再計算する ──
  // 【補足】処理の流れ:
  // 1. 補完対象が無い、履歴から復元したテキストのまま、またはユーザーが閉じたテキストのままなら、補完を閉じる。
  // 2. `@` なら useAtCompletion へクエリを渡すだけ（検索はフック側）。
  // 3. `/` なら、引数補完（コマンドの completion() を非同期で呼ぶ）、サブコマンド候補、コマンド名候補のいずれかを作る。
  const refreshCompletion = useCallback(() => {
    if (searchActiveRef.current) return;
    const el = editorRef.current;
    if (!el) return;
    const text = bufferRef.current.text;
    const target = currentCompletionTarget();

    const restored = historyRestoredTextRef.current;
    const suppressedByHistory = restored !== null && text === restored;
    const dismissed =
      dismissedUntilChangeRef.current !== null &&
      dismissedUntilChangeRef.current === text;

    if (!target || suppressedByHistory || dismissed) {
      completionModeRef.current = CompletionMode.IDLE;
      slashRangeRef.current = null;
      suggestionNavigatedRef.current = false;
      setAtQuery(null);
      setActiveCategory('all');
      setRawSuggestions([]);
      setActiveIndex(0);
      setLoadingSuggestions(false);
      return;
    }

    completionModeRef.current = target.mode;
    // Publishing the query is the whole AT branch: the hook does the search.
    // AT 分岐はクエリを公開するだけ: 検索はフックが行う。
    setAtQuery(target.mode === CompletionMode.AT ? target.query : null);
    // Any buffer change invalidates dropdown navigation (ink resets
    // navigatedRef when the query changes).
    // バッファが変わればドロップダウンの操作状態は無効になる（ink はクエリが変わると navigatedRef をリセットする）。
    suggestionNavigatedRef.current = false;

    if (target.mode === CompletionMode.SLASH) {
      // Mid-input / stacked-skill tokens complete against the filtered pool
      // (ink slashCommandsForCompletion parity); line-led commands see the
      // full registry.
      // 入力の途中やスキルを重ねたトークンは絞り込んだプールに対して補完する（ink の slashCommandsForCompletion と同等）。
      // 行頭のコマンドはレジストリ全体を見る。
      const pool = slashCommandPool(target, commandsRef.current);
      const parsed = parseSlashCommandQuery(target.query, pool);
      slashRangeRef.current = slashCompletionPositions(target.query, parsed);

      // Argument completion: the leaf command's async completion() supplies
      // the candidates (ink useCommandSuggestions), e.g. `/cd <path>`,
      // `/model <id>`, `/curator pin <dir>`.
      // 引数補完: 末端コマンドの非同期 completion() が候補を供給する（ink の useCommandSuggestions）。
      // 例: `/cd <path>`、`/model <id>`、`/curator pin <dir>`。
      // 【補足】seq を採番し、Promise の解決時に最新の seq と一致しなければ結果を捨てる（入力が進んだ後の古い応答対策）。
      const leaf = parsed.leafCommand;
      const complete = leaf?.completion;
      if (parsed.isArgumentCompletion && leaf && complete) {
        const seq = ++slashSearchSeqRef.current;
        setLoadingSuggestions(true);
        const context = buildCompletionContext(config ?? null, {
          raw: parsed.invocationRaw,
          name: leaf.name,
          args: parsed.argumentString,
        });
        void complete(context, parsed.argumentString)
          .then((results) => {
            if (slashSearchSeqRef.current !== seq) return;
            setRawSuggestions(
              commandCompletionItemsToSuggestions(results ?? []),
            );
            setActiveIndex(0);
          })
          .catch(() => {
            if (slashSearchSeqRef.current === seq) setRawSuggestions([]);
          })
          .finally(() => {
            if (slashSearchSeqRef.current === seq) setLoadingSuggestions(false);
          });
        return;
      }

      // Sub-command level: ranked candidates from the parsed command tree
      // (`/cmd ` → its subCommands, `/dir ad` → `add`), recency-weighted.
      // サブコマンドの階層: 解析済みのコマンドツリーから順位付けした候補（`/cmd ` → そのサブコマンド群、
      // `/dir ad` → `add`）。最近の使用で重み付けする。
      slashSearchSeqRef.current++;
      setRawSuggestions(
        subcommandSuggestions(parsed, recentSlashCommandsRef.current),
      );
      setActiveIndex(0);
      setLoadingSuggestions(false);
    }
  }, [
    config,
    currentCompletionTarget,
    setActiveCategory,
    setActiveIndex,
    searchActiveRef,
  ]);

  // 【補足】テキストが変わるたびに実行される effect。バッファが空になったら復元由来の情報やペースト対応表を捨て、
  // 補完を再計算する。
  useEffect(() => {
    const el = editorRef.current;
    if (!el || textVersion === 0) return;
    if (bufferRef.current.text.length === 0) {
      unknownHistoryInputRef.current = false;
      restoredQueueDraftRef.current = null;
      pendingPastesRef.current.clear();
      activePlaceholderIdsRef.current.clear();
    }
    // Any real edit that moves away from a restored history entry re-enables
    // completions, mirroring the original's historyRestoredText handling.
    // 復元された履歴エントリーから離れる実際の編集があれば補完を再度有効にする。元の historyRestoredText の扱いと同じ。
    if (
      historyRestoredTextRef.current !== null &&
      bufferRef.current.text !== historyRestoredTextRef.current
    ) {
      historyRestoredTextRef.current = null;
    }
    refreshCompletion();
  }, [textVersion, refreshCompletion]);

  // A finished command flips the recency map; re-rank an open dropdown the
  // way useCommandSuggestions re-runs when its recentCommands dep changes.
  // コマンドが完了すると使用履歴のマップが変わる。useCommandSuggestions が recentCommands 依存の変化で再実行されるのと
  // 同じように、開いているドロップダウンの順位を付け直す。
  useEffect(() => {
    refreshCompletion();
  }, [recentSlashCommands, presentedCommands, refreshCompletion]);

  const applyTextToEditor = useCallback(
    (line: string, cursorCol?: number) => {
      const el = editorRef.current;
      if (!el) return;
      const [row] = bufferRef.current.cursor;
      const lines = [...bufferRef.current.lines];
      lines[row] = line;
      replaceText(lines.join('\n'));
      bufferRef.current.moveToOffset(
        logicalPosToOffset(lines, row, cursorCol ?? cpLen(line)),
      );
      setTextVersion((v) => v + 1);
    },
    [replaceText],
  );

  // 【補足】下書きを完全に破棄する（Esc 2 回押しなど）。valid=false にすることで、進行中の非同期処理
  // （クリップボード画像の保存など）が完了しても古い下書きに書き込まないようにする。
  const clearDraft = useCallback(() => {
    setSearchActive(false);
    resetSearchCompletion();
    draftRef.current.valid = false;
    draftRef.current = newDraft();
    replaceText('');
    unknownHistoryInputRef.current = false;
    restoredQueueDraftRef.current = null;
    pendingPastesRef.current.clear();
    activePlaceholderIdsRef.current.clear();
    restoredProvenanceRef.current = null;
    setSelectedAttachment(-1);
    showAttachments();
    setTextVersion((v) => v + 1);
  }, [
    showAttachments,
    setSelectedAttachment,
    setSearchActive,
    resetSearchCompletion,
    replaceText,
  ]);

  const sessionId = config?.getSessionId?.();
  const sessionRef = useRef(sessionId);
  const cancelPendingRef = useRef(false);
  useLayoutEffect(() => {
    if (sessionRef.current !== sessionId) {
      // Session rotation invalidates asynchronous owners, while the mounted
      // editor keeps its visible text and its matching paste/source snapshot.
      // セッションの切り替えは非同期処理の所有者を無効にするが、マウント中のエディターは見えているテキストと、
      // それに対応するペースト／出所のスナップショットを保持し続ける。
      draftRef.current = newDraft();
      setSelectedAttachment(-1);
      showAttachments();
      cancelPendingRef.current = false;
      sessionRef.current = sessionId;
    }
    draftRef.current.valid = true;
    return () => {
      draftRef.current.valid = false;
      if (claimedDraftRef.current) claimedDraftRef.current.valid = false;
    };
  }, [sessionId, showAttachments, setSelectedAttachment]);

  // 【補足】送信内容（またはキャンセルで戻ってきたプロンプト）を入力欄に戻す。現在入力中のテキストがあれば、
  // それも OpenTuiInputSubmission に変換したうえで restoreInputSubmissions で「戻すもの → 現在の入力」の順に結合する。
  // 添付画像は先頭に追加し、キャレットは末尾へ移動する。
  // 呼び出し元: cancelTurn()、submitDraft() の失敗時、および composerHandle.restoreSubmission（start-opentui-ui.tsx）。
  const restoreSubmission = useCallback(
    (submission: OpenTuiInputSubmission, separator = '\n\n') => {
      const el = editorRef.current;
      if (!el) return;
      const current = bufferRef.current.text;
      const expandedCurrent = expandPendingPastePlaceholders(
        current,
        pendingPastesRef.current,
      );
      const restored = restoreInputSubmissions(
        [
          submission,
          ...(current
            ? [
                {
                  text:
                    shellModeRef.current ||
                    (draftRef.current.attachments.length +
                      (submission.imagePaths?.length ?? 0) ===
                      0 &&
                      isSlashCommand(current.trim()))
                      ? expandedCurrent
                      : framePasteExpansion(current, pendingPastesRef.current),
                  displayText: current,
                  submittedPrompt:
                    restoredProvenanceRef.current?.text === current
                      ? restoredProvenanceRef.current.submittedPrompt
                      : current,
                  humanInput: unknownHistoryInputRef.current
                    ? undefined
                    : { text: expandedCurrent },
                  hasUnknownInput: unknownHistoryInputRef.current,
                  pasteExpansions: new Map(pendingPastesRef.current),
                  restoredDraft: restoredQueueDraftRef.current ?? undefined,
                },
              ]
            : []),
        ],
        separator,
        pendingPastesRef.current,
      );
      const text = restored.text;
      replaceText(text);
      restoreQueuedDraft(restored.restoredDraft!);
      bufferRef.current.moveToOffset(cpLen(bufferRef.current.text));
      draftRef.current.attachments.unshift(
        ...(submission.imagePaths ?? []).map((imagePath) => ({
          id: randomUUID(),
          path: imagePath,
          filename: path.basename(imagePath),
        })),
      );
      restoredProvenanceRef.current =
        !current && submission.submittedPrompt !== undefined
          ? { text, submittedPrompt: submission.submittedPrompt }
          : null;
      showAttachments();
      setTextVersion((v) => v + 1);
    },
    [showAttachments, restoreQueuedDraft, replaceText],
  );

  // 【補足】実行中のターンを中断する（Esc）。onInterrupt（live-turn.ts の interrupt）にコールバックを渡し、
  // 中断が確定したら次のどちらかを行う:
  // - キュー中のメッセージがあれば、それを入力欄に戻す。
  // - 中断時点で入力欄が空で、その後も何も入力されていなければ、中断したプロンプト自体を戻して true を返す
  //   （live-turn 側はそれを受けてトランスクリプトからユーザー行を取り消す）。
  // セッションが切り替わっていたら何もしない。
  const cancelTurn = useCallback(() => {
    if (!onInterrupt || cancelPendingRef.current) return;
    const draft = draftRef.current;
    const empty =
      !bufferRef.current.text &&
      !draft.attachments.length &&
      !draft.pending &&
      !claimedDraftRef.current;
    const session = sessionRef.current;
    cancelPendingRef.current = true;
    onInterrupt((settlement) => {
      if (session !== sessionRef.current || !draftRef.current.valid)
        return undefined;
      cancelPendingRef.current = false;
      if (settlement.kind === 'reset') return undefined;
      const { queued, prompt } = settlement;
      const popped = onPopQueue?.();
      const pending = [queued, popped].filter((entry) => entry != null);
      if (pending.length) {
        restoreSubmission(restoreInputSubmissions(pending), '\n');
      } else if (
        empty &&
        prompt &&
        draft === draftRef.current &&
        draft.valid &&
        !bufferRef.current.text &&
        !draft.attachments.length &&
        !draft.pending &&
        !claimedDraftRef.current
      ) {
        restoreSubmission(prompt);
        return true;
      }
      return undefined;
    });
  }, [onInterrupt, onPopQueue, restoreSubmission]);

  // 【補足】入力欄の内容を送信する中核処理。
  // 1. claimedDraftRef に下書きを登録し（二重送信防止）、入力欄・補完・履歴カーソルなどを即座にリセットする。
  // 2. 添付処理（draft.pending）の完了を await する。
  // 3. 表示用テキスト、人間の入力（ペースト展開済み）、モデル用テキスト（ペーストを <clipboard-paste> で囲み説明文を付加）
  //    を作る。シェルモード、または添付なしのスラッシュコマンドではペーストの枠付けをしない。
  // 4. props.onSubmit を呼び、受理されなければ（false）または例外なら内容を入力欄に戻す。
  // 5. finally で claimedDraftRef を解放する。
  const submitDraft = useCallback(
    async (
      raw: string,
      deferUntilIdle = false,
      pastes = pendingPastesRef.current,
    ) => {
      const el = editorRef.current;
      if (!el || !raw.trim() || claimedDraftRef.current) return;
      const draft = draftRef.current;
      claimedDraftRef.current = draft;
      const submittedPrompt =
        restoredProvenanceRef.current?.text === raw
          ? restoredProvenanceRef.current.submittedPrompt
          : raw;
      const hasUnknownInput = unknownHistoryInputRef.current;
      const restoredDraft = restoredQueueDraftRef.current ?? undefined;
      draftRef.current = newDraft();
      replaceText('');
      unknownHistoryInputRef.current = false;
      restoredQueueDraftRef.current = null;
      pendingPastesRef.current = new Map();
      activePlaceholderIdsRef.current = new Map();
      restoredProvenanceRef.current = null;
      setSelectedAttachment(-1);
      showAttachments();
      historyRef.current?.reset();
      setSearchActive(false);
      resetSearchCompletion();
      historyRestoredTextRef.current = null;
      setRawSuggestions([]);
      setLoadingSuggestions(false);
      setTextVersion((v) => v + 1);
      dismissFollowup();
      onPromptSuggestionDismiss?.();
      let submission: OpenTuiInputSubmission | undefined;
      try {
        if (draft.pending) await draft.pending;
        if (!draft.valid) return;
        const displayText = [raw.trim(), ...draft.fallback]
          .filter(Boolean)
          .join('\n\n');
        const pasteExpansions = new Map(pastes);
        const humanText = expandPendingPastePlaceholders(displayText, pastes);
        const modelText =
          shellModeActive ||
          (draft.attachments.length === 0 && isSlashCommand(displayText.trim()))
            ? humanText
            : framePasteExpansion(displayText, pastes);
        submission = {
          text: modelText,
          imagePaths: draft.attachments.map((attachment) => attachment.path),
          submittedPrompt: [submittedPrompt, ...draft.fallback]
            .filter(Boolean)
            .join('\n\n'),
          deferUntilIdle,
          displayText,
          humanInput: hasUnknownInput
            ? undefined
            : {
                text: humanText,
              },
          hasUnknownInput,
          ...(pasteExpansions.size ? { pasteExpansions } : {}),
          ...(restoredDraft ? { restoredDraft } : {}),
        };
        if (shellModeActive && submission.imagePaths?.length === 0) {
          addCommandToHistory(submission.text);
        }
        const accepted = await onSubmit(
          submission.text,
          submission.imagePaths?.length ? submission.imagePaths : undefined,
          {
            submittedPrompt: submission.submittedPrompt,
            deferUntilIdle,
            displayText: submission.displayText,
            humanInput: submission.humanInput,
            hasUnknownInput: submission.hasUnknownInput,
            pasteExpansions: submission.pasteExpansions,
            restoredDraft: submission.restoredDraft,
          },
        );
        if (!accepted && draft.valid) restoreSubmission(submission);
      } catch (error) {
        if (draft.valid) {
          if (submission) restoreSubmission(submission);
          onNotice?.(error instanceof Error ? error.message : String(error));
        }
      } finally {
        if (claimedDraftRef.current === draft) claimedDraftRef.current = null;
      }
    },
    [
      onSubmit,
      onNotice,
      restoreSubmission,
      showAttachments,
      setSelectedAttachment,
      dismissFollowup,
      onPromptSuggestionDismiss,
      shellModeActive,
      addCommandToHistory,
      setSearchActive,
      resetSearchCompletion,
      replaceText,
    ],
  );

  // 【補足】親（start-opentui-ui.tsx）が保持する composerHandle スロットに、この入力欄の操作関数を登録する。
  // アンマウント時（ダイアログ表示など）は null に戻す。
  useEffect(() => {
    if (!props.composerHandle) return;
    props.composerHandle.current = {
      getText: () => bufferRef.current.text,
      setText: (text) => {
        replaceText(text);
      },
      cancelTurn,
      submitDraft,
      invalidateImportedInput,
      restoreSubmission: (submission) => restoreSubmission(submission, '\n'),
    };
    // A prompt handed back while a dialog had the composer unmounted.
    // ダイアログで入力欄がアンマウントされていた間に戻されたプロンプト（input-submission.ts の returnToComposer を参照）。
    const returned = props.composerHandle.returned;
    if (returned && editorRef.current) {
      props.composerHandle.returned = undefined;
      restoreSubmission(returned, '\n');
    }
    return () => {
      if (props.composerHandle) props.composerHandle.current = null;
    };
  }, [
    props.composerHandle,
    cancelTurn,
    submitDraft,
    invalidateImportedInput,
    replaceText,
    restoreSubmission,
  ]);

  // 【補足】補完候補を確定してテキストに反映する。applyCompletion（input-prompt-model.ts）が置換後の行と
  // キャレット位置を計算し、Enter での確定で即送信すべき場合（submitNow）はそのまま送信する。
  const acceptSuggestion = useCallback(
    (index: number, viaEnter: boolean): void => {
      const el = editorRef.current;
      const suggestion = suggestions[index];
      if (!el || !suggestion) return;
      const target = currentCompletionTarget();
      if (!target) return;
      const [cursorRow] = bufferRef.current.cursor;
      const lines = bufferRef.current.lines;
      suggestionNavigatedRef.current = false;
      const applied = applyCompletion(
        lines[cursorRow] ?? '',
        target,
        suggestion,
        viaEnter,
        target.mode === CompletionMode.SLASH
          ? (slashRangeRef.current ?? undefined)
          : undefined,
      );
      if (applied.submitNow) {
        void submitDraft(applied.submitNow);
        return;
      }
      // Directory accepts keep the dropdown closed until the query changes
      // (dismissCompletion), like the original.
      // ディレクトリを確定した場合は、元の実装と同様にクエリが変わるまでドロップダウンを閉じたままにする（dismissCompletion）。
      const apply = () => {
        applyTextToEditor(applied.line, applied.cursorCol);
        if (suggestion.isDirectory && target.mode === CompletionMode.AT) {
          dismissedUntilChangeRef.current = bufferRef.current.text;
        }
      };
      apply();
    },
    [suggestions, applyTextToEditor, submitDraft, currentCompletionTarget],
  );

  // 【補足】大きなペーストを "[Pasted Content N chars]" 形式のプレースホルダーに置き換え、本文は pastes マップに退避する。
  // 小さければ正規化したテキストをそのまま返す。
  const collapsePastedText = useCallback(
    (
      text: string,
      pastes: Map<string, string>,
      ids: Map<number, Set<number>>,
    ): string => {
      const normalized = normalizePastedText(text);
      if (!isLargePaste(normalized)) return normalized;
      const placeholder = nextLargePastePlaceholder(cpLen(normalized), ids);
      pastes.set(placeholder, normalized);
      return placeholder;
    },
    [],
  );

  // 【補足】非同期の貼り付け処理（クリップボード画像の保存、画像ファイルのコピーなど）を下書きに直列で積む。
  // - draft.pending に Promise チェーンをつなぐことで、複数の貼り付けが順番どおりに反映される。
  // - 処理中に下書きが破棄・送信されても（draft.valid=false）、結果は捨てられ古い下書きに書き込まない。
  // - 送信済みの下書きでは本文のフォールバックを draft.fallback に積み、submitDraft() がそれを本文末尾に付け足す。
  const queuePaste = useCallback(
    (
      operation: (
        notify: (text: string) => void,
        isCurrent: () => boolean,
      ) => Promise<{ paths: string[]; fallback?: string }>,
    ) => {
      const draft = draftRef.current;
      const pastes = pendingPastesRef.current;
      const ids = activePlaceholderIdsRef.current;
      const notify = (text: string) => {
        if (draft.valid) onNotice?.(text);
      };
      const result = operation(notify, () => draft.valid).catch(
        (error: unknown) => {
          if (draft.valid)
            onNotice?.(error instanceof Error ? error.message : String(error));
          return { paths: [] };
        },
      );
      const pending = (draft.pending ?? Promise.resolve()).then(async () => {
        const pasted = await result;
        if (!draft.valid) return;
        draft.attachments.push(
          ...pasted.paths.map((imagePath) => ({
            id: randomUUID(),
            path: imagePath,
            filename: path.basename(imagePath),
          })),
        );
        if ('fallback' in pasted && pasted.fallback) {
          const text = collapsePastedText(pasted.fallback, pastes, ids);
          if (draftRef.current === draft) {
            insertText(text);
            setTextVersion((v) => v + 1);
          } else draft.fallback.push(text);
        }
        if (draftRef.current === draft) showAttachments();
      });
      draft.pending = pending;
      void pending.finally(() => {
        if (draft.pending === pending) draft.pending = null;
      });
    },
    [onNotice, showAttachments, insertText, collapsePastedText],
  );

  // 【補足】クリップボードからの画像貼り付け（Ctrl+V 等）。画像があれば一時ディレクトリに保存して添付にし、
  // 無ければクリップボードのテキストをフォールバックとして貼り付ける。クリップボードツールが使えない旨の通知は 1 回だけ出す。
  const handleClipboardImage = useCallback(() => {
    queuePaste(async (notify, isCurrent) => {
      const reportUnavailable = () => {
        if (clipboardUnavailableShownRef.current) return;
        clipboardUnavailableShownRef.current = true;
        notify(
          t(
            process.platform === 'linux'
              ? 'Clipboard image paste is unavailable: no supported clipboard tool was reached. On Linux, install `wl-clipboard` (Wayland) or `xclip` (X11), or set DISPLAY/WAYLAND_DISPLAY if running headless.'
              : 'Clipboard image paste is unavailable because the native clipboard module could not be loaded. Reinstall Qwen Code or use the npm installation method.',
          ),
        );
      };
      const hasImage = await clipboardHasImage(reportUnavailable);
      if (!isCurrent()) return { paths: [] };
      if (hasImage) {
        const imagePath = await saveClipboardImage(Storage.getGlobalTempDir());
        if (imagePath) {
          cleanupOldClipboardImages(Storage.getGlobalTempDir()).catch(() => {});
          return { paths: [imagePath] };
        }
        notify('Could not save clipboard image. Paste the image again.');
      }
      if (!isCurrent()) return { paths: [] };
      const text = await readClipboardText();
      return { paths: [], ...(text ? { fallback: text } : {}) };
    });
  }, [queuePaste]);

  // 【補足】画像ファイルのパスだけが貼り付けられた場合（ファイルのドラッグ＆ドロップ等）、そのファイルを一時ディレクトリへ
  // コピーして添付に「昇格」させる。失敗したらコピー済みファイルを削除し、元のパス文字列をテキストとして残す。
  const promoteImagePaths = useCallback(
    (paths: string[], original: string) => {
      queuePaste(async (notify) => {
        const copied: string[] = [];
        try {
          const directory = path.join(Storage.getGlobalTempDir(), 'clipboard');
          await mkdir(directory, { recursive: true });
          for (const imagePath of paths) {
            const source = path.resolve(
              config?.getTargetDir() ?? process.cwd(),
              imagePath,
            );
            if (!(await stat(source)).isFile())
              throw new Error(`Not an image file: ${imagePath}`);
            const destination = path.join(
              directory,
              `clipboard-${randomUUID()}${path.extname(source)}`,
            );
            await copyFile(source, destination);
            copied.push(destination);
          }
          cleanupOldClipboardImages(Storage.getGlobalTempDir()).catch(() => {});
          return { paths: copied };
        } catch (error) {
          await Promise.all(copied.map((file) => unlink(file).catch(() => {})));
          notify(
            `Could not attach images; original paths kept: ${error instanceof Error ? error.message : String(error)}`,
          );
          return { paths: [], fallback: original };
        }
      });
    },
    [config, queuePaste],
  );

  const deleteSelectedAttachment = useCallback(() => {
    const selected = selectedAttachmentRef.current;
    if (selected < 0) return false;
    draftRef.current.attachments.splice(selected, 1);
    setSelectedAttachment(
      Math.min(selected, draftRef.current.attachments.length - 1),
    );
    showAttachments();
    return true;
  }, [selectedAttachmentRef, setSelectedAttachment, showAttachments]);

  // ── raw Backspace: consumed before parsed-key dispatch so legacy DEL/BS
  //    and unmodified kitty encodings delete exactly once via the editor API
  //    and never double-fire through the focused editor. Also owns the raw
  //    DELETE_WORD_BACKWARD byte (\x1f, MinTTY/legacy Ctrl+Backspace) and
  //    placeholder-aware backspace for collapsed large pastes ──────────────
  // ── 生の Backspace: 解析済みキーのディスパッチより前に消費する。これにより従来の DEL/BS や修飾なしの kitty
  //    エンコーディングがエディター API 経由でちょうど 1 回だけ削除され、フォーカス中のエディターを通じて二重に
  //    発火することがない。生の DELETE_WORD_BACKWARD バイト（\x1f、MinTTY や従来の Ctrl+Backspace）と、
  //    折りたたまれた大きなペーストのプレースホルダーを考慮した Backspace もここで扱う ──
  // 【補足】renderer.addInputHandler は、キーとして解析される前の生のバイト列を受け取るフック。true を返すと消費済みとなる。
  useLayoutEffect(() => {
    const onRawInput = (sequence: string): boolean => {
      if (!focus || vimModeEnabled) return false;
      if (isDeleteWordBackwardSequence(sequence)) {
        const el = editorRef.current;
        if (!el) return false;
        if (!replaceNativeSelection(el, bufferRef.current, ''))
          bufferRef.current.deleteWordLeft();
        setTextVersion((v) => v + 1);
        return true;
      }
      if (!isUnmodifiedBackspaceSequence(sequence)) return false;
      if (deleteSelectedAttachment()) return true;
      const el = editorRef.current;
      if (!el) return false;
      backspace();
      setTextVersion((v) => v + 1);
      return true;
    };
    renderer.addInputHandler(onRawInput);
    return () => renderer.removeInputHandler(onRawInput);
  }, [renderer, focus, deleteSelectedAttachment, vimModeEnabled, backspace]);

  // ── large-paste collapsing: bracketed pastes over the thresholds fold
  //    into a `[Pasted Content N chars]` placeholder (ink useBracketedPaste
  //    parity). Global keyInput paste listeners run BEFORE the focused
  //    editor's handler; preventDefault stops the raw insertion ───────────
  // ── 大きなペーストの折りたたみ: しきい値を超えるブラケットペーストは `[Pasted Content N chars]` の
  //    プレースホルダーに畳まれる（ink の useBracketedPaste と同等）。グローバルな keyInput の paste リスナーは
  //    フォーカス中のエディターのハンドラーより「前に」実行され、preventDefault で生の挿入を止める ──
  const onShellPaste = props.onShellPaste;
  useLayoutEffect(() => {
    const onPaste = (event: PasteEvent): void => {
      if (onShellPaste?.(decodePasteBytes(event.bytes))) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      if (!focus) return;
      const el = editorRef.current;
      if (!el) return;
      const pasted = normalizePastedText(decodePasteBytes(event.bytes));
      // Ink dismisses the follow-up ghost on paste too (key.paste, no
      // keystroke record): a paste into an empty buffer must not leave the
      // suggestion acceptable behind the inserted content.
      // ink も貼り付け時にフォローアップのゴーストを消す（key.paste、キー入力としては記録しない）:
      // 空のバッファへの貼り付けで、挿入した内容の裏に確定可能な提案を残してはならない。
      if (bufferRef.current.text.length === 0 && availableSuggestion) {
        dismissFollowup();
        onPromptSuggestionDismiss?.();
      }
      const classification = classifyPastedImagePaths(pasted);
      if (!shellModeActive && classification.allImages) {
        event.preventDefault();
        promoteImagePaths(classification.imagePaths, pasted);
        return;
      }
      event.preventDefault();
      insertText(
        collapsePastedText(
          pasted,
          pendingPastesRef.current,
          activePlaceholderIdsRef.current,
        ),
      );
      setTextVersion((v) => v + 1);
    };
    renderer.keyInput.on('paste', onPaste);
    return () => {
      renderer.keyInput.off('paste', onPaste);
    };
  }, [
    renderer,
    focus,
    // availableSuggestion/dismissFollowup/onPromptSuggestionDismiss are read
    // in the handler: resubscribe when they change or the closure goes stale.
    // availableSuggestion/dismissFollowup/onPromptSuggestionDismiss はハンドラー内で読むので、変わったら購読し直す。
    // そうしないとクロージャが古い値を見てしまう。
    availableSuggestion,
    dismissFollowup,
    onPromptSuggestionDismiss,
    promoteImagePaths,
    insertText,
    collapsePastedText,
    shellModeActive,
    onShellPaste,
  ]);

  // 【補足】外部エディター（$EDITOR や設定の preferredEditor）で入力内容を編集する（Ctrl+X）。
  // 手順: 1) 保留中の貼り付け処理の完了を待つ → 2) ペーストを展開した全文を渡す → 3) 起動直前に renderer.suspend() で
  // 端末を OpenTUI から解放する → 4) 編集結果を入力欄に反映 → 5) finally で renderer.resume() により端末を取り戻す。
  // editTextInExternalEditor は同期的にエディター終了まで待つ。editorRequestRef は多重起動を防ぐ。
  // サンドボックス内で許可されないエディター種別は使わない（allowEditorTypeInSandbox）。
  const editorRequestRef = useRef<Draft | null>(null);
  const openExternalEditor = useCallback(async () => {
    if (editorRequestRef.current) return;
    const draft = draftRef.current;
    editorRequestRef.current = draft;
    let suspended = false;
    try {
      while (draft.pending) await draft.pending;
      const el = editorRef.current;
      if (
        !el ||
        !focusRef.current ||
        !draft.valid ||
        draftRef.current !== draft
      )
        return;
      const before = expandPendingPastePlaceholders(
        bufferRef.current.text,
        pendingPastesRef.current,
      );
      const preferred = props.preferredEditor;
      const after = editTextInExternalEditor(before, {
        preferredEditor:
          preferred &&
          isValidEditorType(preferred) &&
          allowEditorTypeInSandbox(preferred)
            ? preferred
            : undefined,
        beforeLaunch: () => {
          suspended = true;
          renderer.suspend();
        },
      });
      if (
        draft.valid &&
        draftRef.current === draft &&
        editorRef.current === el &&
        after !== before
      ) {
        replaceText(after);
        bufferRef.current.moveToOffset(cpLen(bufferRef.current.text));
        restoredProvenanceRef.current = null;
        historyRestoredTextRef.current = null;
        setTextVersion((v) => v + 1);
      }
    } catch (error) {
      if (draft.valid && draftRef.current === draft) {
        onNotice?.(
          `Could not open external editor: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    } finally {
      if (editorRequestRef.current === draft) editorRequestRef.current = null;
      if (suspended) {
        try {
          renderer.resume();
        } catch (error) {
          onNotice?.(
            `Could not resume terminal: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
    }
  }, [props.preferredEditor, renderer, onNotice, replaceText]);

  // 【補足】音声入力。認識結果の確定時には submitDraft() で通常の送信と同じ経路に流す。
  const voiceInput = usePromptVoiceInput({
    ...props.voice,
    config,
    buffer,
    onSubmit: (text) => {
      invalidateImportedInput();
      void submitDraft(text);
    },
  });

  // ── keyboard: global handlers run BEFORE the focused editor, so
  //    preventDefault here keeps the editor from double-handling a key ─────
  // ── キーボード: グローバルハンドラーはフォーカス中のエディターより「前に」実行されるので、
  //    ここで preventDefault するとエディターが同じキーを二重処理しない ──
  // 【補足】以降の useKeyboard コールバックは、キーの優先順位に沿った長い if 連鎖になっている。概略:
  // シェルモードへの委譲 → 音声入力 → カテゴリータブ → Vim → 各種ショートカット（リトライ、Ctrl+R 検索、
  // 添付の選択、補完のナビゲーション／確定、履歴、Esc、送信／改行）→ 通常のテキスト編集。
  // 各分岐で key.preventDefault() を呼んで、そのキーを消費したことを示す。
  useKeyboard((key: KeyEvent) => {
    if (!focus || key.eventType === 'release') return;
    if (props.onShellKey?.(key)) {
      key.preventDefault();
      key.stopPropagation();
      return;
    }
    const el = editorRef.current;

    // Any non-Esc key disarms the double-Esc clear window.
    // Esc 以外のキーは、Esc 2 回押しによるクリアの待機状態を解除する。
    if (key.name !== 'escape' && escapeRef.current?.armed) {
      escapeRef.current.disarm();
      setEscapeArmed(false);
      onEscapeArmedChange?.(false);
    }

    if (!el) return;
    if (voiceInput.status !== 'idle') {
      if (voiceInput.handleKeypress(toOriginalKey(key))) {
        key.preventDefault();
      } else if (matchesCommand(Command.SUBMIT, key)) {
        key.preventDefault();
        void submitDraft(bufferRef.current.text);
      } else if (matchesCommand(Command.NEWLINE, key)) {
        key.preventDefault();
        bufferRef.current.newline();
        setTextVersion((v) => v + 1);
      } else if (
        handleEditorKey(el, bufferRef.current, key, true, props.screenReader)
      ) {
        setTextVersion((v) => v + 1);
      } else if (isPrintableKeyInput(key)) {
        insertText(key.sequence);
        setTextVersion((v) => v + 1);
        key.preventDefault();
      }
      return;
    }
    projectTextBuffer(el, bufferRef.current, renderer.widthMethod);
    // The visible category tabs own the bare arrows while they are up, exactly
    // as in ink — modifiers pinned false so Alt+arrow word movement and any
    // Ctrl+arrow terminal binding still reach the buffer.
    // 表示中のカテゴリータブは、ink とまったく同じく、表示されている間は修飾なしの矢印キーを専有する —
    // 修飾キーは false 固定で判定するので、Alt+矢印の単語移動や Ctrl+矢印の端末バインドは引き続きバッファへ届く。
    if (
      suggestions.length > 0 &&
      categoryTabs.length > 2 &&
      (key.name === 'left' || key.name === 'right') &&
      !key.shift &&
      !key.ctrl &&
      !key.meta
    ) {
      key.preventDefault();
      // From the raw state, not the derived tab: when a newer result set dropped
      // the active category, ink's step finds no index and lands on 'all'.
      // 導出したタブではなく生の状態から計算する: 新しい結果集合で現在のカテゴリーが消えた場合、
      // ink の移動処理はインデックスを見つけられず 'all' に着地するため。
      setActiveCategory(
        nextCategory(
          categoryTabs,
          activeCategoryRef.current,
          key.name === 'right' ? 1 : -1,
        ),
      );
      setActiveIndex(0);
      return;
    }

    const beforeVim = bufferRef.current.text;
    if (props.vim?.handleInput(toOriginalKey(key))) {
      el.clearSelection();
      if (bufferRef.current.text !== beforeVim)
        restoredProvenanceRef.current = null;
      key.preventDefault();
      setTextVersion((v) => v + 1);
      return;
    }
    if (
      !shellModeActive &&
      !searchActive &&
      suggestions.length === 0 &&
      selectedAttachmentRef.current < 0 &&
      bufferRef.current.text.length === 0 &&
      voiceInput.handleKeypress(toOriginalKey(key))
    ) {
      invalidateImportedInput();
      key.preventDefault();
      return;
    }
    if (matchesCommand(Command.RETRY_LAST, key)) {
      key.preventDefault();
      props.onRetry?.();
      return;
    }
    if (key.name === 'r' && key.ctrl) {
      key.preventDefault();
      if (!searchActiveRef.current || shellModeActive) {
        searchSnapshot.current = {
          text: bufferRef.current.text,
          offset: logicalPosToOffset(
            bufferRef.current.lines,
            ...bufferRef.current.cursor,
          ),
          provenance: restoredProvenanceRef.current,
          restoredDraft: restoredQueueDraftRef.current,
          unknownInput: unknownHistoryInputRef.current,
          historyText: historyRestoredTextRef.current,
          pasteExpansions: new Map(pendingPastesRef.current),
          placeholderIds: new Map(
            [...activePlaceholderIdsRef.current].map(([count, ids]) => [
              count,
              new Set(ids),
            ]),
          ),
        };
      }
      if (!searchActiveRef.current) {
        setSearchActive(true);
        setSelectedAttachment(-1);
        setExpandedSearchIndex(-1);
        completionModeRef.current = CompletionMode.IDLE;
        slashSearchSeqRef.current++;
        setAtQuery(null);
        setRawSuggestions([]);
        setLoadingSuggestions(false);
      }
      return;
    }
    if (searchActiveRef.current) {
      const item = search.suggestions[search.activeSuggestionIndex];
      if (key.name === 'escape') {
        key.preventDefault();
        setSearchActive(false);
        search.resetCompletionState();
        const snapshot = searchSnapshot.current;
        replaceText(snapshot.text);
        bufferRef.current.moveToOffset(snapshot.offset);
        restoredProvenanceRef.current = snapshot.provenance;
        restoredQueueDraftRef.current = snapshot.restoredDraft;
        unknownHistoryInputRef.current = snapshot.unknownInput;
        historyRestoredTextRef.current = snapshot.historyText;
        restorePasteMap(snapshot.pasteExpansions);
        activePlaceholderIdsRef.current.clear();
        for (const [count, ids] of snapshot.placeholderIds) {
          activePlaceholderIdsRef.current.set(count, new Set(ids));
        }
        dismissedUntilChangeRef.current = bufferRef.current.text;
        setTextVersion((v) => v + 1);
        return;
      }
      if (
        matchesCommand(Command.NAVIGATION_UP, key) ||
        matchesCommand(Command.NAVIGATION_DOWN, key)
      ) {
        key.preventDefault();
        if (matchesCommand(Command.NAVIGATION_UP, key)) search.navigateUp();
        else search.navigateDown();
        setExpandedSearchIndex(-1);
        return;
      }
      if (
        (matchesCommand(Command.COLLAPSE_SUGGESTION, key) ||
          matchesCommand(Command.EXPAND_SUGGESTION, key)) &&
        item &&
        item.value.length >= MAX_SUGGESTION_LABEL_WIDTH
      ) {
        key.preventDefault();
        setExpandedSearchIndex(
          matchesCommand(Command.EXPAND_SUGGESTION, key)
            ? search.activeSuggestionIndex
            : -1,
        );
        return;
      }
      // 【補足】検索結果の確定: Enter なら選んだ履歴をそのまま送信、Tab 等なら入力欄に入れて編集を続ける。
      const enter = matchesCommand(Command.SUBMIT_REVERSE_SEARCH, key);
      if (
        (matchesCommand(Command.ACCEPT_SUGGESTION_REVERSE_SEARCH, key) &&
          item) ||
        enter
      ) {
        key.preventDefault();
        const selected = item?.value ?? bufferRef.current.text;
        const value = shellModeActive
          ? selected
          : unframeClipboardPastes(selected);
        if (item) invalidateImportedInput();
        setSearchActive(false);
        search.resetCompletionState();
        if (enter) void submitDraft(value, false, item ? new Map() : undefined);
        else {
          replaceText(value);
          if (item) {
            pendingPastesRef.current.clear();
            activePlaceholderIdsRef.current.clear();
          }
          bufferRef.current.moveToOffset(cpLen(bufferRef.current.text));
          historyRestoredTextRef.current = value;
          setTextVersion((v) => v + 1);
        }
        return;
      }
      if (
        matchesCommand(Command.HISTORY_UP, key) ||
        matchesCommand(Command.HISTORY_DOWN, key)
      ) {
        key.preventDefault();
        return;
      }
    }
    if (key.ctrl && key.name === 'x') {
      setSelectedAttachment(-1);
      key.preventDefault();
      void openExternalEditor();
      return;
    }
    // 【補足】添付（画像）が選択されている間は、←/→ で選択移動、Delete/Backspace で削除、↓/Enter/Esc で選択解除する。
    const selected = selectedAttachmentRef.current;
    if (selected >= 0) {
      let handled = true;
      if (key.name === 'left' || key.name === 'right') {
        setSelectedAttachment(
          Math.max(
            0,
            Math.min(
              draftRef.current.attachments.length - 1,
              selected + (key.name === 'right' ? 1 : -1),
            ),
          ),
        );
      } else if (key.name === 'delete' || key.name === 'backspace') {
        deleteSelectedAttachment();
      } else if (
        key.name === 'down' ||
        key.name === 'return' ||
        key.name === 'escape'
      ) {
        setSelectedAttachment(-1);
      } else {
        setSelectedAttachment(-1);
        handled = false;
      }
      if (handled) {
        key.preventDefault();
        return;
      }
    }
    if (
      handleEditorKey(el, bufferRef.current, key, false, props.screenReader)
    ) {
      setTextVersion((v) => v + 1);
      return;
    }
    // 【補足】Ctrl+Q: 実行中のターンを中断せず、次のターン用にメッセージをキューへ積む（deferUntilIdle=true）。
    if (key.name === 'q' && key.ctrl) {
      key.preventDefault();
      void submitDraft(bufferRef.current.text, true);
      return;
    }

    // Force-capture Enter + printable keys at the global level so input works
    // even when the editor's native capture doesn't fire (focus quirks).
    // preventDefault keeps the focused editor from double-handling the key.
    // Enter と印字可能キーをグローバルレベルで強制的に捕捉し、エディターのネイティブな捕捉が発火しない場合
    // （フォーカスの癖）でも入力が機能するようにする。preventDefault でフォーカス中のエディターの二重処理を防ぐ。
    if (
      key.name === 'enter' ||
      key.name === 'return' ||
      key.name === 'kpenter'
    ) {
      // Original NEWLINE bindings: shift/ctrl/meta/cmd+enter insert a line
      // break instead of submitting.
      // 元の NEWLINE バインド: shift/ctrl/meta/cmd+Enter は送信せずに改行を挿入する。
      if (key.shift || key.ctrl || key.meta || key.super) {
        insertText('\n');
        setTextVersion((v) => v + 1);
        key.preventDefault();
        return;
      }

      // Completion dropdown open: Enter accepts the highlighted suggestion
      // into the input instead of submitting the partial text (ink parity —
      // prevents submitting half-typed commands like `/he`). Only a perfect
      // command match submits directly; if the user navigated away from the
      // highlighted default, Enter fills the navigated suggestion instead.
      //
      // The verdict is read from the buffer, never from the published
      // completion state: that state arrives from an effect one render behind
      // the keystrokes, and a streaming turn keeps the render loop busy enough
      // for Enter to land in the gap. Read stale, the accept path splices the
      // earlier prefix's highlighted row into the live buffer — `/quit` typed
      // mid-turn came out as `/model quit` and never quit. ink resolves the
      // same race in its InputPrompt; this is the OpenTUI half.
      //
      // 日本語
      // 補完ドロップダウンが開いている場合: Enter は途中までのテキストを送信せず、ハイライト中の候補を入力欄に確定する
      // （ink と同等 — `/he` のような打ちかけのコマンドの送信を防ぐ）。コマンドに完全一致した場合だけ直接送信する。
      // ユーザーがハイライトの既定位置から移動していた場合は、Enter は移動先の候補で埋める。
      //
      // 判定は公開済みの補完状態ではなくバッファから読む: その状態はキー入力より 1 レンダー遅れて effect から届き、
      // ストリーミング中のターンはレンダーループを十分に忙しくするので、その隙間に Enter が入りうる。古い状態を読むと、
      // 確定処理が以前のプレフィックスでハイライトされていた行をライブのバッファに継ぎ込んでしまう — ターン中に入力した
      // `/quit` が `/model quit` になり、終了しなかった。ink は同じ競合を自身の InputPrompt で解決しており、これは OpenTUI 側の対応。
      const showing = !searchActiveRef.current && suggestions.length > 0;
      const liveTarget = currentCompletionTarget();
      const isPerfectMatch =
        liveTarget !== null &&
        isPerfectMatchForTarget(liveTarget, commandsRef.current);
      if (showing && (!isPerfectMatch || suggestionNavigatedRef.current)) {
        key.preventDefault();
        acceptSuggestion(activeIndexRef.current, true);
        return;
      }

      // Ghost follow-up: an empty buffer with an available suggestion fills
      // the composer instead of submitting — Enter on "/clear" must fill,
      // not execute (ink SUBMIT parity).
      // ゴーストのフォローアップ提案: 空のバッファで提案がある場合、送信せずに入力欄を埋める —
      // "/clear" の上で Enter を押しても実行ではなく入力欄への挿入にならなければならない（ink の SUBMIT と同等）。
      if (bufferRef.current.text.length === 0 && availableSuggestion) {
        key.preventDefault();
        acceptFollowup('enter', {
          fallbackText: promptSuggestion ?? undefined,
        });
        onPromptSuggestionDismiss?.();
        return;
      }

      // decideSubmit owns the whitespace guard and the `\`+Enter
      // continuation: a trailing backslash before the caret is removed and
      // becomes a newline instead of submitting (ink InputPrompt parity).
      // decideSubmit が空白のみのガードと `\`+Enter の行継続を担う: キャレット直前の末尾バックスラッシュは削除され、
      // 送信ではなく改行になる（ink の InputPrompt と同等）。
      const decision = decideSubmit(
        bufferRef.current.text,
        logicalPosToOffset(
          bufferRef.current.lines,
          ...bufferRef.current.cursor,
        ),
      );
      if (decision.kind === 'noop') {
        key.preventDefault();
        return;
      }
      if (decision.kind === 'newline-continuation') {
        backspace();
        insertText('\n');
        setTextVersion((v) => v + 1);
        key.preventDefault();
        return;
      }

      void submitDraft(decision.text);
      key.preventDefault();
      return;
    }
    if (key.name === 'v' && (key.ctrl || key.super)) {
      // PASTE_CLIPBOARD_IMAGE parity (ctrl+v / cmd+v).
      // PASTE_CLIPBOARD_IMAGE と同等（ctrl+v / cmd+v）。
      key.preventDefault();
      void handleClipboardImage();
      return;
    }
    if (
      key.name === 'backspace' &&
      (key.ctrl || key.super || key.meta || key.option)
    ) {
      // DELETE_WORD_BACKWARD parity (keyBindings.ts: ctrl/command+backspace;
      // the legacy \x1f byte is consumed on the raw-input path). Kitty
      // encodings (CSI 127;5u …) parse into this modified-backspace key.
      // DELETE_WORD_BACKWARD と同等（keyBindings.ts: ctrl/command+backspace。従来の \x1f バイトは生入力の経路で消費済み）。
      // kitty のエンコーディング（CSI 127;5u …）はこの修飾付き backspace キーとして解析される。
      if (!replaceNativeSelection(el, bufferRef.current, ''))
        bufferRef.current.deleteWordLeft();
      setTextVersion((v) => v + 1);
      key.preventDefault();
      return;
    }
    // U-33: an empty-buffer `!` toggles shell mode instead of inserting
    // (ink InputPrompt parity — the character still inserts in a non-empty
    // buffer, so `echo hi!` is unaffected). The `suggestions.length === 0`
    // clause is ink's `!showCompletionSuggestions`: `!` must not flip the
    // mode while a stale completion dropdown is open and would consume the
    // next Enter/Tab.
    // U-33: 空のバッファでの `!` は挿入せずにシェルモードを切り替える（ink の InputPrompt と同等 — 空でないバッファでは
    // 文字として挿入されるので `echo hi!` には影響しない）。`suggestions.length === 0` の条件は ink の
    // `!showCompletionSuggestions` に相当する: 古い補完ドロップダウンが開いていて次の Enter/Tab を消費しそうな間は、
    // `!` でモードを反転させてはならない。
    if (
      key.sequence === '!' &&
      bufferRef.current.text.length === 0 &&
      suggestions.length === 0 &&
      onToggleShellMode
    ) {
      onToggleShellMode();
      key.preventDefault();
      return;
    }
    const printableKey =
      key.name === 'space' && !key.sequence ? { ...key, sequence: ' ' } : key;
    if (isPrintableKeyInput(printableKey)) {
      // Typing over a ghost suggestion aborts it (kills the in-flight publish,
      // keeps the suggestion restorable) but still inserts the character —
      // ink deliberately does NOT clear the persisted suggestion here.
      // ゴースト提案の上に入力するとそれを中断する（進行中の公開を止め、提案は復元可能なまま残す）が、文字は挿入する —
      // ink はここで保持中の提案を意図的に「消さない」。
      if (bufferRef.current.text.length === 0 && availableSuggestion) {
        recordFollowupKeystroke();
        dismissFollowup();
        onPromptSuggestionAbort?.();
      }
      insertText(printableKey.sequence);
      setTextVersion((v) => v + 1);
      key.preventDefault();
      return;
    }

    if (matchesCommand(Command.CLEAR_INPUT, key)) {
      // Parity with CLEAR_INPUT: a non-empty buffer is cleared first; the
      // app-level quit only fires on an empty prompt.
      // CLEAR_INPUT と同等: 空でないバッファはまずクリアされ、アプリレベルの終了は空のプロンプトでのみ発火する。
      // 【補足】Ctrl+C は QUIT と CLEAR_INPUT の両方に割り当てられている（key-map.ts の resolveCommands 参照）。
      // アプリ側（start-opentui-ui.tsx）の QUIT ハンドラーも preventDefault に関係なく同じキーを受け取り、
      // 終了ガード（短時間に 2 回押すと終了）を処理する。
      if (
        bufferRef.current.text.length > 0 ||
        draftRef.current.attachments.length > 0 ||
        draftRef.current.pending
      ) {
        clearDraft();
        key.preventDefault();
      }
      return;
    }

    if (key.name === 'escape') {
      key.preventDefault();
      // Ink parity (InputPrompt exits the mode with no streaming gate;
      // AppContainer's broadcast handler cancels the request on the same
      // keypress): Esc in shell mode leaves the mode first, and when a turn
      // is streaming it interrupts too — one keypress does both.
      // ink と同等（InputPrompt はストリーミングの有無に関係なくモードを抜け、AppContainer のブロードキャストハンドラーが
      // 同じキー押下でリクエストをキャンセルする）: シェルモードでの Esc はまずモードを抜け、ターンがストリーミング中なら
      // 中断もする — 1 回のキー押下で両方を行う。
      if (shellModeActive) {
        onToggleShellMode?.();
        if (streaming) cancelTurn();
        return;
      }
      if (streaming) {
        cancelTurn();
        return;
      }
      const commandCancelled = onCancelCommand?.() ?? false;
      if (commandCancelled) return;
      if (completionModeRef.current !== CompletionMode.IDLE) {
        completionModeRef.current = CompletionMode.IDLE;
        setRawSuggestions([]);
        setLoadingSuggestions(false);
        // Invalidate in-flight searches: an async resolution landing after
        // the Esc would otherwise re-populate the dismissed dropdown and
        // turn the next Enter into an accidental suggestion insert. The mode
        // ref flipped above is what drops the `@` ones — the shared hook's
        // callbacks are gated on it — and the counter covers slash argument
        // completion, which the port still drives itself.
        // 進行中の検索を無効化する: そうしないと Esc の後に届いた非同期の結果が閉じたドロップダウンを再び埋め、
        // 次の Enter が意図しない候補の挿入になってしまう。`@` の結果を捨てるのは上で切り替えたモードの ref
        // （共有フックのコールバックはそれで制限される）で、このカウンターはこの移植がまだ自前で駆動している
        // スラッシュの引数補完を対象とする。
        slashSearchSeqRef.current++;
        return;
      }
      // Pop queued prompts back into the composer before the double-Esc
      // clear (original parity; the streaming branch above already guards
      // the respond-cancel case).
      // Esc 2 回押しのクリアより先に、キュー中のプロンプトを入力欄に取り出す（元の実装と同等。
      // 応答のキャンセルのケースは上のストリーミング分岐ですでに処理済み）。
      if (queueLength > 0) {
        const popped = onPopQueue?.();
        if (popped) {
          restoreSubmission(popped, '\n');
          return;
        }
      }
      // 【補足】入力欄が空なら Esc 2 回押しで巻き戻し（rewind、以前のターンへ戻る UI）を開く。
      // 空でなければ EscapeClearModel で 1 回目は待機（arm）、短時間内の 2 回目でクリアする。
      if (!bufferRef.current.text && props.onRewind) {
        rewindPress();
        return;
      }
      const effect = escapeRef.current!.handleEscape(bufferRef.current.text);
      if (effect === 'arm') {
        setEscapeArmed(true);
        onEscapeArmedChange?.(true);
      } else if (effect === 'clear') {
        clearDraft();
        setEscapeArmed(false);
        onEscapeArmedChange?.(false);
      }
      return;
    }

    const navigationUp =
      (key.name === 'up' && !key.shift && !key.ctrl) ||
      (key.name === 'p' && !!key.ctrl);
    const navigationDown =
      (key.name === 'down' && !key.shift && !key.ctrl) ||
      (key.name === 'n' && !!key.ctrl);

    // Ink parity: shell mode owns Up/Down for shell-history recall, so the
    // prompt queue and chat history must stay untouched there — popping or
    // recalling would drop prompt context into a shell command line.
    // ink と同等: シェルモードでは Up/Down をシェル履歴の呼び出しが専有するので、プロンプトのキューやチャット履歴には
    // 触れてはならない — 取り出しや呼び出しをすると、プロンプトの文脈がシェルのコマンドラインに入ってしまう。
    const historyNavActive = !shellModeActive;

    const showing = !searchActiveRef.current && suggestions.length > 0;

    if (showing && suggestions.length > 1 && (navigationUp || navigationDown)) {
      key.preventDefault();
      // Navigation marks the dropdown as user-driven: with a perfect command
      // match, Enter then accepts the highlighted suggestion instead of
      // submitting the typed text (ink navigatedRef parity).
      // ナビゲーションによってドロップダウンを「ユーザー操作済み」とする: コマンドに完全一致していても、Enter は
      // 入力済みテキストの送信ではなくハイライト中の候補の確定になる（ink の navigatedRef と同等）。
      suggestionNavigatedRef.current = true;
      const prev = activeIndexRef.current;
      const last = suggestions.length - 1;
      let next: number;
      if (navigationUp) {
        next = prev <= 0 ? last : prev - 1;
      } else {
        next = prev >= last ? 0 : prev + 1;
      }
      setActiveIndex(next);
      return;
    }

    // 【補足】キャレットが最上段にあるときの ↑ は、添付（画像）の行へフォーカスを移す。
    if (
      selected < 0 &&
      !shellModeActive &&
      !searchActiveRef.current &&
      key.name === 'up' &&
      !key.ctrl &&
      !key.shift &&
      el.scrollY + el.visualCursor.visualRow === 0 &&
      draftRef.current.attachments.length > 0
    ) {
      setSelectedAttachment(draftRef.current.attachments.length - 1);
      key.preventDefault();
      return;
    }

    if (showing && key.name === 'tab' && !key.shift) {
      key.preventDefault();
      acceptSuggestion(activeIndexRef.current, false);
      return;
    }

    // Ghost follow-up accepts: Tab / Right fill an empty buffer without
    // submitting (ink parity — acceptance needs an explicit action, and
    // /clear or /quit must never execute by accident).
    // ゴーストのフォローアップ提案の確定: Tab / → は空のバッファを送信せずに埋める（ink と同等 — 確定には明示的な
    // 操作が必要で、/clear や /quit が誤って実行されることがあってはならない）。
    if (
      !showing &&
      key.name === 'tab' &&
      !key.shift &&
      bufferRef.current.text.length === 0 &&
      availableSuggestion
    ) {
      key.preventDefault();
      acceptFollowup('tab', { fallbackText: promptSuggestion ?? undefined });
      onPromptSuggestionDismiss?.();
      return;
    }

    // Windows cannot tell Shift+Tab from a bare Tab in some terminals, so there
    // a free Tab cycles the mode too (ink useAutoAcceptIndicator, #4171). Both
    // Tab consumers above return, which is why this needs no shouldBlockTab
    // guard of its own. A real Shift+Tab belongs to the shell: it has to keep
    // cycling while a dialog or a confirmation has this composer unmounted.
    // Windows の一部の端末では Shift+Tab と素の Tab を区別できないので、そこでは空いている Tab でもモードを循環させる
    // （ink の useAutoAcceptIndicator、#4171）。上の 2 つの Tab の消費者はどちらも return するので、ここに独自の
    // shouldBlockTab ガードは不要。本物の Shift+Tab はシェル（アプリ外枠）のもの: ダイアログや確認でこの入力欄が
    // アンマウントされている間も循環し続ける必要があるため。
    if (
      process.platform === 'win32' &&
      key.name === 'tab' &&
      !key.ctrl &&
      !key.meta &&
      !key.shift
    ) {
      key.preventDefault();
      onCycleApprovalMode?.();
      return;
    }

    if (
      key.name === 'right' &&
      !key.ctrl &&
      !key.meta &&
      bufferRef.current.text.length === 0 &&
      availableSuggestion
    ) {
      key.preventDefault();
      acceptFollowup('right', { fallbackText: promptSuggestion ?? undefined });
      onPromptSuggestionDismiss?.();
      return;
    }

    if (
      shellModeActive &&
      (key.name === 'up' || key.name === 'down') &&
      !key.ctrl &&
      !key.shift
    ) {
      key.preventDefault();
      const recalled =
        key.name === 'up'
          ? shellHistory.getPreviousCommand()
          : shellHistory.getNextCommand();
      if (recalled !== null) {
        replaceText(recalled);
        bufferRef.current.moveToOffset(cpLen(bufferRef.current.text));
        invalidateImportedInput();
        historyRestoredTextRef.current = recalled;
        setTextVersion((v) => v + 1);
      }
      return;
    }

    // Enter with the dropdown open is owned by the force-captured Enter
    // branch above (accept-unless-perfect-match); there is no separate path.
    // ドロップダウンが開いているときの Enter は、上の強制捕捉した Enter 分岐（完全一致以外は確定）が担う。別経路は無い。

    // Up at the top edge pops queued prompts into the composer (original).
    // 上端での Up はキュー中のプロンプトを入力欄に取り出す（元の実装と同じ）。
    if (historyNavActive && navigationUp && queueLength > 0) {
      const [row, col] = bufferRef.current.cursor;
      if (row === 0 && col === 0) {
        const popped = onPopQueue?.();
        if (popped) {
          restoreSubmission(popped, '\n');
          key.preventDefault();
          return;
        }
      }
    }

    // 【補足】↑/↓ の 2 段階の端（edge）遷移:
    // 1. 複数行の途中なら行移動。2. 最上行／最下行でもキャレットが先頭／末尾でなければ、まず先頭／末尾へ移動。
    // 3. すでに端にいる場合だけ、InputHistory で過去の送信済みプロンプトを呼び出す。
    if (historyNavActive && (navigationUp || navigationDown)) {
      key.preventDefault();
      const row = el.scrollY + el.visualCursor.visualRow;
      const lastRow = Math.max(0, el.editorView.getTotalVirtualLineCount() - 1);
      if (navigationUp && row > 0) {
        bufferRef.current.move('up');
        return;
      }
      if (navigationDown && row < lastRow) {
        bufferRef.current.move('down');
        return;
      }
      if (
        navigationUp &&
        logicalPosToOffset(
          bufferRef.current.lines,
          ...bufferRef.current.cursor,
        ) > 0
      ) {
        bufferRef.current.moveToOffset(0);
        return;
      }
      const end = cpLen(bufferRef.current.text);
      if (
        navigationDown &&
        logicalPosToOffset(
          bufferRef.current.lines,
          ...bufferRef.current.cursor,
        ) < end
      ) {
        bufferRef.current.moveToOffset(cpLen(bufferRef.current.text));
        return;
      }
      const historyValue = navigationUp
        ? historyRef.current!.navigateUp(bufferRef.current.text)
        : historyRef.current!.navigateDown();
      const recalled =
        historyValue === null || shellModeActive
          ? historyValue
          : unframeClipboardPastes(historyValue);
      if (recalled !== null) {
        restoredQueueDraftRef.current = null;
        unknownHistoryInputRef.current = recalled.length > 0;
        historyRestoredTextRef.current = recalled;
        restoredProvenanceRef.current = null;
        replaceText(recalled);
        if (navigationUp) bufferRef.current.moveToOffset(0);
        else bufferRef.current.moveToOffset(cpLen(bufferRef.current.text));
        setTextVersion((v) => v + 1);
      }
      return;
    }
    if (handleEditorKey(el, bufferRef.current, key, true, props.screenReader)) {
      setTextVersion((v) => v + 1);
    } else if (
      !key.ctrl &&
      !key.meta &&
      !key.super &&
      !key.hyper &&
      (key.name === 'space' || key.sequence?.charCodeAt(0) >= 32)
    ) {
      // A payload rejected by the input classifier must not mutate the view.
      // 入力分類器に拒否された内容でビューを変更してはならない。
      key.preventDefault();
    }
  });

  // Force the editor text color after mount (prop may not forward), max contrast.
  // マウント後にエディターの文字色を強制設定する（prop が転送されないことがあるため）。最大コントラスト。
  useEffect(() => {
    const el = editorRef.current as
      | (TextareaRenderable & { textColor?: string })
      | null;
    if (el) el.textColor = C.text;
  }, []);

  // Force Enter=submit after mount (override any default newline mapping).
  // マウント後に Enter=送信 を強制する（既定の改行の割り当てを上書きする）。
  useEffect(() => {
    const el = editorRef.current as
      | (TextareaRenderable & { keyBindings?: unknown })
      | null;
    if (el) {
      el.keyBindings = [
        { name: 'return', action: 'submit' },
        { name: 'kpenter', action: 'submit' },
        { name: 'return', shift: true, action: 'newline' },
        { name: 'return', ctrl: true, action: 'newline' },
        { name: 'return', meta: true, action: 'newline' },
      ];
    }
  }, []);

  // ── ここから描画用の値の計算 ──
  // 【補足】上罫線は「───── <ラベル> ──」の形で、右上に音声入力の状態またはトップラベル（topRightLabel）を埋め込む。
  // ラベルは端末に出力しても安全なよう sanitizeTerminalLine で制御文字を除去し、表示幅で切り詰める。
  const voiceStatusLabel =
    voiceInput.status === 'recording'
      ? t('Voice: recording')
      : voiceInput.status === 'transcribing'
        ? t('Voice: transcribing')
        : voiceInput.status === 'refining'
          ? t('Voice: refining')
          : undefined;
  const columns = Math.max(width, 1);
  const renderedLabel = truncateToWidth(
    sanitizeTerminalLine(voiceStatusLabel ?? topRightLabel ?? ''),
    columns - 5,
  );
  const labelWidth = renderedLabel
    ? getCachedStringWidth(renderedLabel) + 4
    : 0;
  const dashLine = '─'.repeat(columns - labelWidth);
  const topBorderLine = renderedLabel
    ? `${dashLine} ${renderedLabel} ──`
    : dashLine;
  const { visible, startIndex, hasMoreAbove, hasMoreBelow } = suggestionWindow(
    suggestions,
    activeIndex,
  );
  const showDropdown = searchActive
    ? search.showSuggestions
    : loadingSuggestions || (suggestions.length > 0 && visible.length > 0);
  useEffect(() => {
    onSuggestionsVisibilityChange?.(showDropdown);
  }, [showDropdown, onSuggestionsVisibilityChange]);

  // Slash rows share one half-width command column so their descriptions line
  // up. `@` rows share a column only when they carry a description — sessions,
  // MCP servers/resources and extensions do, plain file paths do not — so a
  // long path still takes the whole width instead of wrapping inside a column
  // sized for a shorter reference. The badge counts toward the column: ink
  // measures label + argumentHint + sourceBadge, so a `[Skill]` row fits the
  // column it was sized for. completionModeRef only ever changes inside
  // refreshCompletion, alongside the setRawSuggestions that re-renders this
  // block.
  //
  // 日本語
  // スラッシュ（`/`）の行は、説明が揃うよう半分幅のコマンド列を共有する。`@` の行は説明を持つ場合だけ列を共有する
  // — セッション・MCP サーバー／リソース・拡張機能は説明を持ち、単なるファイルパスは持たない — ので、長いパスは
  // 短い参照に合わせた列の中で折り返さず、幅全体を使える。バッジも列幅に含める: ink は label + argumentHint + sourceBadge
  // を測るので、`[Skill]` 行は合わせた列に収まる。completionModeRef が変わるのは refreshCompletion の中だけで、
  // それはこのブロックを再描画する setRawSuggestions と同時に起こる。
  // The column is sized from the text as it will paint: sanitized (the rows
  // below sanitize the hint and badge) and measured in display columns — a
  // raw `.length` charges ANSI escape bytes as columns and under-counts CJK,
  // so the two halves of the row would disagree.
  // 列幅は実際に描画されるテキストから求める: サニタイズ済み（下の行はヒントとバッジをサニタイズする）で、
  // 表示上の列数で測る — 生の `.length` は ANSI エスケープのバイトを列として数え、CJK（全角文字）を少なく数えるので、
  // 行の左右で食い違ってしまう。
  const fullLabelWidth = (s: Suggestion) =>
    getCachedStringWidth(
      sanitizeTerminalLine(
        [s.label ?? s.value, s.argumentHint, s.sourceBadge]
          .filter(Boolean)
          .join(' '),
      ),
    );
  const slashColumn = completionModeRef.current === CompletionMode.SLASH;
  // The half-width cap applies to ink's `contentWidth` — the row after the
  // 2-column active marker — not to the terminal width.
  // 半分幅の上限は ink の `contentWidth`（2 列の選択マーカーを除いた行幅）に対して適用し、端末幅には適用しない。
  const contentWidth = Math.max(columns - 2, 1);
  const describedLabelWidths = suggestions
    .filter((s) => s.description)
    .map(fullLabelWidth);
  const labelColumnWidth = slashColumn
    ? Math.min(
        Math.max(...suggestions.map(fullLabelWidth), 0),
        Math.floor(contentWidth * 0.5),
      )
    : describedLabelWidths.length > 0
      ? Math.min(
          Math.max(...describedLabelWidths),
          Math.max(contentWidth - MIN_DESCRIPTION_WIDTH - 2, 1),
        )
      : 0;
  // What a row actually has left for description text: the dropdown box sits
  // two columns in on each side, the active marker takes 2, and the description
  // pays a 2-column gutter. Over-allocating here does not clip — it wraps the
  // tail onto a second row and doubles the height.
  // 行が説明テキストに実際に使える幅: ドロップダウンのボックスは左右それぞれ 2 列内側にあり、選択マーカーが 2 列、
  // 説明は 2 列の余白を払う。ここで多く割り当てても切り詰められはしない — 末尾が 2 行目へ折り返し、行の高さが倍になる。
  const descriptionWidth = Math.max(columns - 8 - labelColumnWidth, 1);

  // 【補足】描画ツリーの構成（上から順に）:
  // 1. 添付ファイルの一覧（選択中は '>'、それ以外は 📎）
  // 2. 音声入力インジケーター
  // 3. 上罫線（スクリーンリーダー時はラベルのみ）
  // 4. 接頭辞（> / * / ! / (r:)）+ ネイティブの textarea（下罫線付き）。マウス操作でネイティブ側のカーソルが動いたら
  //    ink のバッファのキャレットを同期させる。
  // 5. 補完ドロップダウン（カテゴリータブ、▲▼ のスクロール表示、各候補行、件数表示）
  // 6. Esc 2 回押しのヒント、巻き戻しのヒント
  // 要素の id（'screen-reader-selected-...' など）は screen-reader-presentation.ts がスクリーンリーダー向けの
  // テキスト表現を組み立てる際に、選択中の要素を識別するために参照する。
  // textarea 内の英語コメントの訳:
  // - cursorStyle: ライブラリの既定は端末に点滅するブロックカーソルを要求する。ink は DECSCUSR を一切出さず、
  //   端末が点滅で消したキャレットはキャレットが無いように見えるので、形状を固定して点滅させない。
  // - keyBindings: 元の NEWLINE バインドには command+return も含まれる。
  // - 候補行の width: 属性を省略せず `"auto"` にしている。@opentui は削除された prop を null の代入でリセットするが、
  //   width のセッターは型ガードでそれを無視するので、一度スラッシュ補完をすると以降のすべての `@` 行でスラッシュ用の
  //   列幅が残ってしまうため。
  // - ラベル・ヒント・バッジを 1 つの text ではなく別々の flex の子にしているのは、ラベルが独自の文字単位の折り返しを保ち、
  //   ink の厳格な wrap-ansi と一致させるため。単語単位の折り返しだと `[` が単独の行に取り残される。
  // - マウスの scroll: バブリングしてきたイベントは、textarea のネイティブなビューポート／キャレット調整の後に届く。
  return (
    <box flexDirection="column">
      {attachments.length > 0 && (
        <box flexDirection="column" paddingLeft={2}>
          {attachments.map((a, index) => (
            <text
              key={a.id}
              id={
                index === selectedAttachment
                  ? 'screen-reader-selected-attachment'
                  : 'screen-reader-unselected-attachment'
              }
              fg={index === selectedAttachment ? C.accent : C.purple}
            >{`${index === selectedAttachment ? '>' : '📎'} ${a.filename}`}</text>
          ))}
        </box>
      )}
      <OpenTuiVoiceIndicator
        status={voiceInput.status}
        interimText={voiceInput.interimText}
        audioLevel={voiceInput.audioLevel}
        screenReader={props.screenReader}
      />
      <text fg={borderColor}>
        {props.screenReader ? renderedLabel : topBorderLine}
      </text>
      <box
        flexDirection="row"
        border={['bottom']}
        borderStyle="single"
        borderColor={borderColor}
        onMouse={(event) => {
          const editor = editorRef.current;
          if (!focus || !editor || event.target !== editor) return;
          if (event.type === 'scroll') {
            // Bubble follows the textarea's native viewport/caret adjustment.
            // バブリングは textarea のネイティブなビューポート／キャレット調整の後に続く。
            const before = scrollCursorBefore.current;
            scrollCursorBefore.current = null;
            if (before === null || before === editor.cursorOffset) return;
          } else if (!['down', 'drag', 'up'].includes(event.type)) return;
          bufferRef.current.moveToOffset(
            nativeOffsetToCodePoint(editor, editor.cursorOffset),
          );
        }}
      >
        <text fg={chrome.color ?? C.accent}>{chrome.prefix} </text>
        <textarea
          id="screen-reader-prompt"
          ref={(el) => {
            editorRef.current = el as TextareaRenderable | null;
          }}
          focused={focus}
          flexGrow={1}
          minHeight={1}
          maxHeight={8}
          placeholder={
            availableSuggestion ??
            (vimModeEnabled
              ? '  ' + t("Press 'i' for INSERT mode and 'Esc' for NORMAL mode.")
              : placeholder)
          }
          placeholderColor={C.dim}
          textColor={C.text}
          cursorColor={C.accent}
          // The library default asks the terminal for a blinking block. ink
          // never emits DECSCUSR, and a caret the terminal blinks away reads as
          // a missing caret, so pin the shape and keep it steady.
          // ライブラリの既定は端末に点滅ブロックを要求する。ink は DECSCUSR を出さず、点滅で消えたキャレットは
          // 無いように見えるので、形状を固定して点滅させない。
          cursorStyle={{ style: 'block', blinking: false }}
          selectionOccupancy="boundary"
          selectionBg={C.selectionBg}
          selectionFg={C.selectionFg}
          wrapMode="char"
          onSizeChange={() => setTextVersion((v) => v + 1)}
          onMouse={(event) => {
            if (event.type === 'scroll')
              scrollCursorBefore.current =
                editorRef.current?.cursorOffset ?? null;
          }}
          keyBindings={[
            { name: 'return', action: 'submit' },
            { name: 'return', shift: true, action: 'newline' },
            { name: 'return', ctrl: true, action: 'newline' },
            // The original NEWLINE binding includes command+return.
            // 元の NEWLINE バインドには command+return も含まれる。
            { name: 'return', meta: true, action: 'newline' },
            { name: 'linefeed', action: 'newline' },
            { name: 'kpenter', action: 'submit' },
          ]}
        />
      </box>
      {showDropdown && (
        <box flexDirection="column" marginLeft={2} marginRight={2}>
          {loadingSuggestions && <text fg={C.dim}>Loading suggestions...</text>}
          {categoryTabs.length > 2 && (
            <box flexDirection="row" marginBottom={1}>
              {categoryTabs.map((cat, i) => {
                const active = cat === atCategory;
                return (
                  <box key={cat} marginLeft={i === 0 ? 0 : 1}>
                    <text
                      id={
                        active
                          ? 'screen-reader-selected-category'
                          : 'screen-reader-unselected-category'
                      }
                      fg={active ? C.hover : C.dim}
                      bg={active ? C.accent : undefined}
                    >
                      {` ${categoryLabel(cat)} `}
                    </text>
                  </box>
                );
              })}
              <box marginLeft={2}>
                <text fg={C.dim}>{t('(←/→ to switch)')}</text>
              </box>
            </box>
          )}
          {hasMoreAbove && <text fg={C.text}>▲</text>}
          {visible.map((suggestion, index) => {
            const originalIndex = startIndex + index;
            const isActive = originalIndex === activeIndex;
            const color = isActive ? C.accent : C.dim;
            if (searchActive) {
              const label = suggestion.label ?? suggestion.value;
              const expanded = expandedSearchIndex === originalIndex;
              const { before, match, after } = prepareSuggestionLabel(
                label,
                suggestion.matchedIndex,
                bufferRef.current.text,
                expanded,
              );
              return (
                <box
                  key={`${suggestion.value}-${originalIndex}`}
                  id={
                    isActive
                      ? 'screen-reader-selected-suggestion'
                      : 'screen-reader-unselected-suggestion'
                  }
                  flexDirection="row"
                >
                  <box width={2} flexShrink={0}>
                    <text fg={color}>{isActive ? '> ' : '  '}</text>
                  </box>
                  <box flexShrink={1}>
                    <text fg={color} wrapMode="char">
                      {sanitizeTerminalText(before)}
                      {match ? (
                        <span fg={C.hover} bg={C.text}>
                          {sanitizeTerminalText(match)}
                        </span>
                      ) : null}
                      {sanitizeTerminalText(after)}
                    </text>
                  </box>
                  {isActive && label.length >= MAX_SUGGESTION_LABEL_WIDTH && (
                    <box width={3} flexShrink={0}>
                      <text fg={C.dim}>{expanded ? ' ← ' : ' → '}</text>
                    </box>
                  )}
                </box>
              );
            }
            // The row's one-physical-row charge covers the label too: like
            // the hint and badge, its bytes come from extensions/servers.
            // 行の「物理的に 1 行」という制約はラベルにも及ぶ: ヒントやバッジと同様、そのバイト列は拡張機能やサーバー由来である。
            const label = sanitizeTerminalLine(
              suggestion.label ?? suggestion.value,
            );
            const sharedColumn = slashColumn || !!suggestion.description;
            // ink truncates the hint and the badge (`wrap="truncate-end"`) in
            // the columns the label column leaves after the label. @opentui has
            // no truncate wrap mode, so an over-long hint wrapped onto a second
            // row and doubled the row height instead.
            // ink measures these with `string-width`, which reads an ANSI
            // sequence as zero-width in a whole string, and its terminal then
            // paints the colour. This renderer has no content-level ANSI
            // handling, so the same bytes would be charged against the budget
            // as five columns and cut mid-sequence; strip them instead.
            //
            // 日本語
            // ink はヒントとバッジを、ラベル列のうちラベルの後に残る幅で切り詰める（`wrap="truncate-end"`）。@opentui には
            // 切り詰めの折り返しモードが無いので、長すぎるヒントは 2 行目へ折り返し、行の高さを倍にしていた。
            // ink はこれらを `string-width` で測り、文字列全体の中の ANSI シーケンスを幅 0 として読み、端末が色を描く。
            // このレンダラーはコンテンツ内の ANSI を扱わないので、同じバイトが 5 列分として予算から差し引かれ、
            // シーケンスの途中で切られてしまう。代わりに取り除く。
            const hintText = suggestion.argumentHint
              ? ` ${sanitizeTerminalLine(suggestion.argumentHint)}`
              : '';
            const badgeText = suggestion.sourceBadge
              ? ` ${sanitizeTerminalLine(suggestion.sourceBadge)}`
              : '';
            // A row with no shared column has no description gutter to pay, so
            // its budget drops only the dropdown margins and the active marker:
            // columns - 6.
            // 共有列を持たない行は説明の余白を払う必要がないので、予算からはドロップダウンの余白と選択マーカーだけを引く:
            // columns - 6。
            const columnWidth = Math.max(
              0,
              sharedColumn ? labelColumnWidth : columns - 6,
            );
            // Yoga measures each tail item against the column, so an item
            // shrinks from a basis already capped at the column width rather
            // than from its full text width, and the overflow splits between
            // the two in proportion to those bases. Fitted against ink across 23
            // hint/badge/column combinations; shrinking from the uncapped width
            // hands the hint a larger share and eats the badge.
            // Yoga（OpenTUI が使うフレックスボックスのレイアウトエンジン）は各末尾要素を列に対して測るので、要素は全文の幅からではなく
            // 列幅で上限を付けた基準値（basis）から縮み、はみ出し分はその基準値の比率で 2 つに分配される。
            // ink と 23 通りのヒント／バッジ／列の組み合わせで突き合わせて調整した。上限なしの幅から縮めると、
            // ヒントの取り分が大きくなりバッジが食われる。
            const hintBasis = Math.min(
              getCachedStringWidth(hintText),
              columnWidth,
            );
            const badgeBasis = Math.min(
              getCachedStringWidth(badgeText),
              columnWidth,
            );
            const shrinkTotal = hintBasis + badgeBasis;
            const overflow =
              getCachedStringWidth(label) + shrinkTotal - columnWidth;
            const share = (basis: number) =>
              basis - (overflow * basis) / shrinkTotal;
            let hint = truncateToWidth(hintText, hintBasis);
            let badge = badgeText;
            if (overflow > 0 && shrinkTotal > 0) {
              // Yoga leaves both widths fractional and ink's renderer floors the
              // badge's start column, so the hint's own ellipsis is drawn one
              // column past the text it kept and the badge paints over it: what
              // survives is ceil(width - 1) plain columns. With no badge there
              // is nothing to paint over it and the ellipsis is its last column.
              // Yoga は両方の幅を小数のまま残し、ink のレンダラーはバッジの開始列を切り捨てるので、ヒント自身の省略記号は
              // 残したテキストの 1 列先に描かれ、バッジがその上を塗りつぶす: 残るのは ceil(width - 1) 列の素のテキスト。
              // バッジが無ければ上から塗るものが無いので、省略記号が最後の列になる。
              hint = badgeText
                ? clipToWidth(hintText, Math.ceil(share(hintBasis) - 1))
                : truncateToWidth(hintText, Math.floor(share(hintBasis)));
              badge = truncateToWidth(badgeText, Math.ceil(share(badgeBasis)));
            }
            // 【補足】下の JSX 内コメント "Separate flex children…" の訳: ラベル・ヒント・バッジは 1 つの text ではなく
            // 別々の flex の子にする。ラベルが独自の文字単位の折り返しを保ち ink の厳格な wrap-ansi と一致させるため。
            // 単語単位の折り返しだと `[` が単独の行に取り残される。
            return (
              <box
                key={`${suggestion.value}-${originalIndex}`}
                id={
                  isActive
                    ? 'screen-reader-selected-suggestion'
                    : 'screen-reader-unselected-suggestion'
                }
                flexDirection="row"
              >
                <box width={2} flexShrink={0}>
                  <text fg={color}>{isActive ? '> ' : '  '}</text>
                </box>
                <box
                  flexShrink={sharedColumn ? 0 : 1}
                  // `"auto"` rather than omitting the attribute: @opentui resets
                  // a removed prop by assigning null, which its width setter
                  // type-guards away, so the slash column would stay stuck on
                  // every `@` row after one slash completion.
                  // 属性を省略せず `"auto"` にする: @opentui は削除された prop を null の代入でリセットするが、width のセッターは
                  // 型ガードでそれを無視するので、1 回スラッシュ補完をした後のすべての `@` 行でスラッシュ列が残ってしまう。
                  width={sharedColumn ? labelColumnWidth : 'auto'}
                >
                  {/* Separate flex children, not one text: the label keeps its
                      own char wrap, matching ink's hard wrap-ansi. Word wrap
                      strands `[` on its own row. */}
                  <box flexDirection="row">
                    <box flexShrink={0}>
                      <text
                        fg={color}
                        attributes={isActive ? 1 : 0}
                        wrapMode="char"
                      >
                        {label}
                      </text>
                    </box>
                    {hint ? <text fg={C.dim}>{hint}</text> : null}
                    {badge ? (
                      <text fg={color} attributes={isActive ? 1 : 0}>
                        {badge}
                      </text>
                    ) : null}
                  </box>
                </box>
                {suggestion.description && (
                  <box paddingLeft={2} flexGrow={1}>
                    <text fg={color}>
                      {truncateToWidth(
                        normalizeDescription(
                          sanitizeTerminalLine(suggestion.description),
                        ),
                        descriptionWidth,
                      )}
                    </text>
                  </box>
                )}
              </box>
            );
          })}
          {hasMoreBelow && <text fg={C.text}>▼</text>}
          {suggestions.length > MAX_SUGGESTIONS_TO_SHOW && (
            <text fg={C.dim}>
              ({activeIndex + 1}/{suggestions.length})
            </text>
          )}
        </box>
      )}
      {escapeArmed && <text fg={C.dim}>{ESCAPE_ARM_HINT}</text>}
      {rewindArmed && <text fg={C.dim}>{t('Press Esc again to rewind')}</text>}
    </box>
  );
}
