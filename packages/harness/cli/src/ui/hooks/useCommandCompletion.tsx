/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type React from 'react';
import { useCallback, useMemo, useEffect, useState } from 'react';
import type { Suggestion } from '../components/SuggestionsDisplay.js';
import type { CommandContext, SlashCommand } from '../commands/types.js';
import type { TextBuffer } from '../components/shared/text-buffer.js';
import { logicalPosToOffset } from '../components/shared/text-buffer.js';
import { toCodePoints } from '../utils/textUtils.js';
import { isSlashCommand } from '../utils/commandUtils.js';
import { useAtCompletion } from './useAtCompletion.js';
import { useSlashCompletion } from './useSlashCompletion.js';
import { useShellCompletion } from './useShellCompletion.js';
import {
  usePromptCompletion,
  PROMPT_COMPLETION_MIN_LENGTH,
  type PromptCompletion,
} from './usePromptCompletion.js';
import type { Config } from '@qwen-code/core';
import {
  parseArguments,
  generateProgressiveArgumentHint,
} from '@qwen-code/core';
import { useCompletion } from './useCompletion.js';
import { useInlineCommandGhost } from './useInlineCommandGhost.js';
import { parseSlashCommand } from '../../utils/commands.js';
import { CommandService } from '../../services/CommandService.js';
import { useI18nService } from '../i18n/index.js';

// 【補足】このファイルの役割: 入力欄の補完機能全体の「司令塔」となるフック。カーソル位置の文字列から
// どの種類の補完をすべきか（CompletionMode）を判定し、種類ごとの専用フックに処理を振り分ける。
//   - AT: `@` に続くファイルパス／エージェント／ピアセッションの補完 → useAtCompletion.ts
//   - SLASH: `/` で始まるスラッシュコマンドと引数の補完 → useSlashCompletion.ts
//   - SHELL: シェルモード（!）でのコマンド・引数・パスの補完 → useShellCompletion.ts
//   - PROMPT: プロンプト全体の補完（現在は isPromptCompletionEnabled = false で無効）
// 候補一覧の状態（選択位置・読み込み中など）は useCompletion.ts が持ち、ここから各専用フックへ setter を渡す。
// 候補の確定（Tab / Enter）時のテキスト置換（handleAutocomplete / getCompletedText）や、
// 薄い文字で表示する「補完予告（ghost text）」、コマンド引数の案内（commandArgumentHint）もここで計算する。
// 呼び出し元: packages/harness/cli/src/ui/components/InputPrompt.tsx。

// 【補足】TypeScript の enum。値を文字列にしているので、デバッグ出力などで読みやすい（Java の enum に近い）。
export enum CompletionMode {
  IDLE = 'IDLE',
  AT = 'AT',
  SLASH = 'SLASH',
  PROMPT = 'PROMPT',
  SHELL = 'SHELL',
}

export interface UseCommandCompletionReturn {
  suggestions: Suggestion[];
  activeSuggestionIndex: number;
  visibleStartIndex: number;
  showSuggestions: boolean;
  isLoadingSuggestions: boolean;
  isPerfectMatch: boolean;
  forceShowShellSuggestions: boolean;
  setForceShowShellSuggestions: (value: boolean) => void;
  isShellSuggestionsVisible: boolean;
  setActiveSuggestionIndex: React.Dispatch<React.SetStateAction<number>>;
  resetCompletionState: () => void;
  navigateUp: () => void;
  navigateDown: () => void;
  handleAutocomplete: (indexToUse: number) => void;
  promptCompletion: PromptCompletion;
  getCommandFromSuggestion: (
    suggestion: Suggestion,
  ) => SlashCommand | undefined;
  slashCompletionRange: {
    completionStart: number;
    completionEnd: number;
    getCommandFromSuggestion: (
      suggestion: Suggestion,
    ) => SlashCommand | undefined;
    isArgumentCompletion: boolean;
    leafCommand: SlashCommand | null;
    isCompletedRunnableCommand: boolean;
  };
  getCompletedText: (suggestion: Suggestion) => string | null;
  completionMode: CompletionMode;
  /** Argument hint to display as dim text after the command (e.g., "[model]"). */
  // コマンドに続いて薄い文字で表示する引数の案内。
  // 例は [model]。
  commandArgumentHint: string | undefined;
}

export interface UseCommandCompletionOptions {
  buffer: TextBuffer;
  cwd: string;
  slashCommands: readonly SlashCommand[];
  slashCommandCatalogReady?: boolean;
  commandContext: CommandContext;
  reverseSearchActive?: boolean;
  /** History command search (Ctrl+R) — renders the same inline buffer. */
  // Ctrl+R でのコマンド履歴の検索でも、同じインラインバッファを描画する。
  commandSearchActive?: boolean;
  shellModeActive: boolean;
  config?: Config;
  active: boolean;
  /**
   * Whether `@` may complete on peer sessions.
   *
   * Disabled when a session binding bypasses the local attachment pipeline.
   * Defaults to true so the ordinary local composer needs no opt-in.
   */
  // @ でほかのセッションを補完できるか。
  // セッションの接続方法がローカルの添付処理を経由しない場合は無効にする。
  // 通常のローカルの入力欄では個別の有効化が不要なよう、既定は true。
  peerMentionsEnabled?: boolean;
}

export function useCommandCompletion({
  buffer,
  cwd,
  slashCommands: loadedSlashCommands,
  slashCommandCatalogReady = true,
  commandContext,
  reverseSearchActive = false,
  commandSearchActive = false,
  shellModeActive,
  config,
  active,
  peerMentionsEnabled = true,
}: UseCommandCompletionOptions): UseCommandCompletionReturn {
  // Inline slash-command suggestions also need current declarations.
  // スラッシュコマンドのインライン候補にも現在の宣言が必要。
  const needsCommandCatalog = !shellModeActive && buffer.text.includes('/');
  const slashCommands = useMemo(
    () =>
      needsCommandCatalog && loadedSlashCommands
        ? CommandService.readCurrentCommands(loadedSlashCommands)
        : loadedSlashCommands,
    // Input changes reread plugin declarations without a background notification.
    // バックグラウンドから通知されなくても、入力が変わるとプラグインの宣言を読み直す。
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [loadedSlashCommands, buffer.text, needsCommandCatalog],
  );
  const i18n = useI18nService();
  const { locale } = i18n;
  const [forceShowShellSuggestions, setForceShowShellSuggestions] =
    useState(false);

  const {
    suggestions,
    activeSuggestionIndex,
    visibleStartIndex,
    isLoadingSuggestions,
    isPerfectMatch,

    setSuggestions,
    setActiveSuggestionIndex,
    setIsLoadingSuggestions,
    setIsPerfectMatch,
    setVisibleStartIndex,

    resetCompletionState: baseResetCompletionState,
    navigateUp,
    navigateDown,
  } = useCompletion();

  const resetCompletionState = useCallback(() => {
    baseResetCompletionState();
    setForceShowShellSuggestions(false);
  }, [baseResetCompletionState]);

  const cursorRow = buffer.cursor[0];
  const cursorCol = buffer.cursor[1];

  // 【補足】補完モードの判定。優先順位は (1) シェルモード、(2) カーソル直前の `@`、(3) 行頭のスラッシュコマンド、
  // (4) プロンプト補完（無効）、(5) どれでもなければ IDLE。
  // completionStart / completionEnd は、候補を確定したときに置き換える行内の範囲（コードポイント単位）。
  const {
    completionMode,
    query: memoQuery,
    completionStart,
    completionEnd,
  } = useMemo(() => {
    const currentLine = buffer.lines[cursorRow] || '';
    const codePoints = toCodePoints(currentLine);

    if (shellModeActive) {
      return {
        completionMode:
          currentLine.trim().length === 0
            ? CompletionMode.IDLE
            : CompletionMode.SHELL,
        query: '',
        completionStart: -1,
        completionEnd: -1,
      };
    }

    // FIRST: Check for @ completion (scan backwards from cursor)
    // This must happen before slash command check so that `/cmd @file`
    // triggers file completion, not just slash command completion.
    // 最初にカーソルから逆向きに調べ、@ の補完を判定する。
    // スラッシュコマンドを先に調べると /cmd @file のファイル補完を選べないため、この順にする。
    // 【補足】空白が見つかったらそこで探索を終える。ただし直前のバックスラッシュが奇数個なら
    // エスケープされた空白（例: `@my\ file`）なのでパスの一部とみなして続行する。
    // `@` が見つかったら、カーソルから右へ同じ規則で次の（エスケープされていない）空白まで探し、そこまでを補完範囲にする。
    for (let i = cursorCol - 1; i >= 0; i--) {
      const char = codePoints[i];

      if (char === ' ') {
        let backslashCount = 0;
        for (let j = i - 1; j >= 0 && codePoints[j] === '\\'; j--) {
          backslashCount++;
        }
        if (backslashCount % 2 === 0) {
          break;
        }
      } else if (char === '@') {
        let end = codePoints.length;
        for (let i = cursorCol; i < codePoints.length; i++) {
          if (codePoints[i] === ' ') {
            let backslashCount = 0;
            for (let j = i - 1; j >= 0 && codePoints[j] === '\\'; j--) {
              backslashCount++;
            }

            if (backslashCount % 2 === 0) {
              end = i;
              break;
            }
          }
        }
        const pathStart = i + 1;
        const partialPath = currentLine.substring(pathStart, end);
        return {
          completionMode: CompletionMode.AT,
          query: partialPath,
          completionStart: pathStart,
          completionEnd: end,
        };
      }
    }

    // THEN: Check for slash command (only if no @ completion is active)
    // @ の補完が有効でない場合に限り、次にスラッシュコマンドを調べる。
    const trimmedCurrentLine = currentLine.trim();
    const isKnownSlashCommand = Boolean(
      parseSlashCommand(trimmedCurrentLine, slashCommands).commandToExecute,
    );
    if (
      cursorRow === 0 &&
      isSlashCommand(trimmedCurrentLine, {
        isKnownCommand: isKnownSlashCommand,
        commandCatalogReady: slashCommandCatalogReady,
      })
    ) {
      return {
        completionMode: CompletionMode.SLASH,
        query: currentLine,
        completionStart: 0,
        completionEnd: currentLine.length,
      };
    }

    // Check for prompt completion - only if enabled
    // プロンプト補完は有効な場合にだけ調べる。
    const trimmedText = buffer.text.trim();
    const isPromptCompletionEnabled = false;
    if (
      isPromptCompletionEnabled &&
      trimmedText.length >= PROMPT_COMPLETION_MIN_LENGTH &&
      !isSlashCommand(trimmedText) &&
      !trimmedText.includes('@')
    ) {
      return {
        completionMode: CompletionMode.PROMPT,
        query: trimmedText,
        completionStart: 0,
        completionEnd: trimmedText.length,
      };
    }

    return {
      completionMode: CompletionMode.IDLE,
      query: null,
      completionStart: -1,
      completionEnd: -1,
    };
  }, [
    cursorRow,
    cursorCol,
    buffer.lines,
    buffer.text,
    shellModeActive,
    slashCommands,
    slashCommandCatalogReady,
  ]);

  useAtCompletion({
    enabled: active && completionMode === CompletionMode.AT,
    pattern: memoQuery || '',
    config,
    cwd,
    peerMentionsEnabled,
    setSuggestions,
    setIsLoadingSuggestions,
  });

  const slashCompletionRange = useSlashCompletion({
    enabled:
      active && completionMode === CompletionMode.SLASH && !shellModeActive,
    query: memoQuery,
    slashCommands,
    commandContext,
    setSuggestions,
    setIsLoadingSuggestions,
    setIsPerfectMatch,
    translate: i18n.get,
    locale,
  });

  const shellCompletionRange = useShellCompletion({
    enabled: active && completionMode === CompletionMode.SHELL,
    line: buffer.lines[cursorRow] || '',
    cursorCol,
    cwd,
    setSuggestions,
    setIsLoadingSuggestions,
  });

  const query =
    completionMode === CompletionMode.SHELL
      ? shellCompletionRange.query
      : memoQuery;

  const basePromptCompletion = usePromptCompletion({
    buffer,
  });

  const isShellSuggestionsVisible =
    completionMode !== CompletionMode.SHELL || forceShowShellSuggestions;

  // Declared before the inline ghost because the ghost gates on it: this is the
  // quantity the dropdown actually renders from, so using it makes "dropdown
  // open" and "ghost visible" mutually exclusive rather than merely ordered.
  // Suggestions land through effects, so a parser-level check would leave a
  // window where last keystroke's rows are still on screen next to a new ghost.
  // インラインの補完予告が表示の判定に使うため、その前で宣言する。
  // ドロップダウンが実際に描画する対象を参照すれば、候補一覧と補完予告の表示が同時に有効にならない。
  // 候補はエフェクト経由で届くので、パーサーの状態だけを見ると、直前の打鍵の候補が残る横に新しい予告が出る時間ができる。
  const showSuggestions =
    active &&
    completionMode !== CompletionMode.IDLE &&
    !reverseSearchActive &&
    isShellSuggestionsVisible &&
    (isLoadingSuggestions || suggestions.length > 0);

  // Whether the line-start command owns everything typed after its name. A
  // command with a `completion` function has the dropdown supplying its
  // arguments, so a `/token` sitting in that argument text is far more likely
  // to be a path or a model id than a command — completing it would be the
  // `cd /usr/bin` misfire.
  //
  // Resolved from the line-start command rather than the parser's leaf on
  // purpose: the leaf collapses to null as soon as an argument fails to resolve
  // (useSlashCompletion.ts:124-131), which would leave `/add-dir ~/proj /doc`
  // unguarded at argument depth 2.
  // 行頭のコマンドが、その名前に続く入力をすべて引数として扱うかを示す。
  // completion 関数を持つコマンドは引数をドロップダウンで補完するので、引数内の /token はコマンドよりパスやモデル ID である可能性が高い。
  // これをコマンドとして補完すると cd /usr/bin と同じ誤作動になる。
  // 引数を1つ解決できないだけでパーサーの末端は null になるので、末端ではなく行頭コマンドから判定し、/add-dir ~/proj /doc の2つ目の引数も扱えるようにする。
  const leadingCommandOwnsArguments = useMemo(() => {
    if (completionMode !== CompletionMode.SLASH) {
      return false;
    }
    const line = buffer.lines[cursorRow] ?? '';
    return Boolean(
      parseSlashCommand(line.trim(), slashCommands).commandToExecute
        ?.completion,
    );
  }, [completionMode, buffer.lines, cursorRow, slashCommands]);

  // Mid-input `/command` ghost text. SLASH is allowed through so a second
  // `/token` on a line that already starts with a command still gets a hint —
  // the trigger regex requires a separator before the `/`, so the line's own
  // first command can never match here and steal the dropdown's turn.
  // 入力途中の /command の補完予告。
  // すでにコマンドで始まる行の2つ目の /token にも案内を出すため、SLASH モードを許す。
  // 起動条件の正規表現はスラッシュの手前に区切りを必要とするので、行頭の最初のコマンドがここで一致し、ドロップダウンに代わって表示されることはない。
  const inlineCommandGhost = useInlineCommandGhost({
    enabled:
      active &&
      !shellModeActive &&
      !reverseSearchActive &&
      !commandSearchActive &&
      !showSuggestions &&
      (completionMode === CompletionMode.IDLE ||
        (completionMode === CompletionMode.SLASH &&
          !leadingCommandOwnsArguments)),
    buffer,
    slashCommands,
  });

  // 【補足】薄い文字で表示する補完予告（ghost text）の決定。優先順位:
  // 1. シェルモードで候補がちょうど 1 件、かつそれが入力中の文字列を前方一致で延長するもの → その候補を予告として表示し、
  //    Tab で確定できるようにする（accept() で範囲を置換）。
  // 2. 入力途中の /command に対するインライン予告（inlineCommandGhost）。
  // 3. どちらもなければ通常のプロンプト補完（basePromptCompletion）。
  const promptCompletion = useMemo(() => {
    if (
      completionMode === CompletionMode.SHELL &&
      suggestions.length === 1 &&
      query != null &&
      shellCompletionRange.completionStart === shellCompletionRange.activeStart
    ) {
      const suggestion = suggestions[0];
      const textToInsertBase = suggestion.value;

      if (
        textToInsertBase.startsWith(query) &&
        textToInsertBase.length > query.length
      ) {
        const currentLine = buffer.lines[cursorRow] || '';
        const start = shellCompletionRange.completionStart;
        const end = shellCompletionRange.completionEnd;

        let textToInsert = textToInsertBase;
        const charAfterCompletion = currentLine[end];
        if (
          charAfterCompletion !== ' ' &&
          !textToInsert.endsWith('/') &&
          !textToInsert.endsWith('\\')
        ) {
          textToInsert += ' ';
        }

        const newText =
          currentLine.substring(0, start) +
          textToInsert +
          currentLine.substring(end);

        // The ghost renderer only draws when the completion extends the buffer
        // as a prefix (InputPrompt's getGhostTextLines). With text after the
        // completion point — or any earlier line — `newText` is a rewrite
        // rather than an extension, so nothing is drawn. Bail out instead of
        // handing back a truthy `text`, which the shell Tab branch would
        // happily accept even though the user was shown nothing.
        // InputPrompt の getGhostTextLines が補完予告を描くのは、現在のバッファを接頭辞とし、その末尾に文字を追加できる場合だけ。
        // 補完位置の後ろに文字がある場合や、それ以前に別の行がある場合、newText はバッファを書き換える形になり何も描かれない。
        // 画面に何も示していないのにシェルの Tab 処理が確定できる真値の text を返さず、ここで抜ける。
        if (!newText.startsWith(buffer.text)) {
          return basePromptCompletion;
        }

        return {
          text: newText,
          isActive: true,
          isLoading: false,
          accept: () => {
            buffer.replaceRangeByOffset(
              logicalPosToOffset(buffer.lines, cursorRow, start),
              logicalPosToOffset(buffer.lines, cursorRow, end),
              textToInsert,
            );
          },
          clear: () => {},
          markSelected: () => {},
        };
      }
    }
    if (inlineCommandGhost) {
      return inlineCommandGhost;
    }
    return basePromptCompletion;
  }, [
    completionMode,
    suggestions,
    query,
    basePromptCompletion,
    inlineCommandGhost,
    buffer,
    cursorRow,
    shellCompletionRange,
  ]);

  // 【補足】候補一覧が更新されるたびに、選択位置を先頭（候補がなければ -1）に戻し、表示のスクロール位置もリセットする。
  useEffect(() => {
    setActiveSuggestionIndex(suggestions.length > 0 ? 0 : -1);
    setVisibleStartIndex(0);

    // Generic perfect match detection for non-slash modes or as a fallback
    // スラッシュ以外のモードや代替処理で使う、汎用の完全一致判定。
    if (completionMode !== CompletionMode.SLASH) {
      if (suggestions.length > 0) {
        const firstSuggestion = suggestions[0];
        setIsPerfectMatch(firstSuggestion.value === query);
      } else {
        setIsPerfectMatch(false);
      }
    }
  }, [
    suggestions,
    setActiveSuggestionIndex,
    setVisibleStartIndex,
    completionMode,
    query,
    setIsPerfectMatch,
  ]);

  useEffect(() => {
    if (
      !active ||
      completionMode === CompletionMode.IDLE ||
      reverseSearchActive
    ) {
      resetCompletionState();
    }
  }, [active, completionMode, reverseSearchActive, resetCompletionState]);

  /**
   * Gets the completed text by replacing the completion range with the suggestion value.
   * This is the core string replacement logic used by both autocomplete and auto-execute.
   *
   * @param suggestion The suggestion to apply
   * @returns The completed text with the suggestion applied, or null if invalid
   */
  // 補完範囲を指定候補の値で置き換え、反映後のテキストを返す。
  // 無効なら null を返す。
  // 自動補完と自動実行が共用する文字列置換の中心処理。
  const getCompletedText = useCallback(
    (suggestion: Suggestion): string | null => {
      const currentLine = buffer.lines[cursorRow] || '';

      let start = completionStart;
      let end = completionEnd;
      if (completionMode === CompletionMode.SLASH) {
        start = slashCompletionRange.completionStart;
        end = slashCompletionRange.completionEnd;
      } else if (completionMode === CompletionMode.SHELL) {
        start = shellCompletionRange.completionStart;
        end = shellCompletionRange.completionEnd;
      }

      if (start === -1 || end === -1) {
        return null;
      }

      // Apply space padding for slash commands (needed for subcommands like "/chat list")
      // /chat list のようなサブコマンドに必要な空白を補う。
      let suggestionText = suggestion.insertValue ?? suggestion.value;
      if (completionMode === CompletionMode.SLASH) {
        // Add leading space if completing a subcommand (cursor is after parent command with no space)
        // 親コマンド直後に空白なしでカーソルがあり、サブコマンドを補完する場合は、先頭に空白を加える。
        if (start === end && start > 1 && currentLine[start - 1] !== ' ') {
          suggestionText = ' ' + suggestionText;
        }
      }

      // Build the completed text with proper spacing
      // 必要な空白を入れて補完後のテキストを組み立てる。
      return (
        currentLine.substring(0, start) +
        suggestionText +
        currentLine.substring(end)
      );
    },
    [
      cursorRow,
      buffer.lines,
      completionMode,
      completionStart,
      completionEnd,
      slashCompletionRange,
      shellCompletionRange,
    ],
  );

  // 【補足】Tab などで候補を確定したときに呼ばれ、入力バッファの補完範囲を候補の値で置き換える。
  // getCompletedText() と似ているが、こちらはバッファを実際に書き換え、末尾に空白を足す点が異なる。
  // insertValue があれば value より優先して挿入する（表示用の値と挿入用の値を分けたい候補のため）。
  const handleAutocomplete = useCallback(
    (indexToUse: number) => {
      if (indexToUse < 0 || indexToUse >= suggestions.length) {
        return;
      }
      const suggestion = suggestions[indexToUse];
      const completedText = getCompletedText(suggestion);

      if (completedText === null) {
        return;
      }

      let start = completionStart;
      let end = completionEnd;
      if (completionMode === CompletionMode.SLASH) {
        start = slashCompletionRange.completionStart;
        end = slashCompletionRange.completionEnd;
      } else if (completionMode === CompletionMode.SHELL) {
        start = shellCompletionRange.completionStart;
        end = shellCompletionRange.completionEnd;
      }

      // Add space padding for Tab completion (auto-execute gets padding from getCompletedText)
      // Tab 補完に必要な空白を補う。
      // 自動実行では getCompletedText が空白を加える。
      let suggestionText = suggestion.insertValue ?? suggestion.value;
      if (completionMode === CompletionMode.SLASH) {
        if (
          start === end &&
          start > 1 &&
          (buffer.lines[cursorRow] || '')[start - 1] !== ' '
        ) {
          suggestionText = ' ' + suggestionText;
        }
      }

      const lineCodePoints = toCodePoints(buffer.lines[cursorRow] || '');
      const charAfterCompletion = lineCodePoints[end];

      // Every accepted completion gets a trailing space, so the cursor lands
      // where the next token goes. The `/` and `\` guards keep directory
      // completions chainable.
      // 確定した候補には末尾に空白を付け、次のトークンを入力する位置にカーソルを置く。
      // 末尾のスラッシュやバックスラッシュを判定して、ディレクトリの補完は続けられるようにする。
      if (
        charAfterCompletion !== ' ' &&
        !suggestionText.endsWith('/') &&
        !suggestionText.endsWith('\\')
      ) {
        suggestionText += ' ';
      }

      buffer.replaceRangeByOffset(
        logicalPosToOffset(buffer.lines, cursorRow, start),
        logicalPosToOffset(buffer.lines, cursorRow, end),
        suggestionText,
      );
    },
    [
      cursorRow,
      buffer,
      suggestions,
      completionMode,
      completionStart,
      completionEnd,
      slashCompletionRange,
      shellCompletionRange,
      getCompletedText,
    ],
  );

  /**
   * Compute commandArgumentHint based on the current input and matched command.
   *   - Static argumentHint: shown only when no args typed yet (first trailing space)
   *   - Progressive hint from argNames: shown whenever input ends with space and argNames exist
   *   - Otherwise: undefined (no hint)
   */
  // 現在の入力と一致したコマンドから commandArgumentHint を求める。
  // 固定の argumentHint は、最初の末尾空白があり引数がまだないときだけ表示する。
  // argNames があれば、入力が空白で終わるたびに次の引数に応じて案内を更新する。
  // それ以外では undefined で案内を出さない。
  const currentLine = buffer.lines[cursorRow] || '';
  const leafCommand = slashCompletionRange.leafCommand;

  const commandArgumentHint = useMemo((): string | undefined => {
    if (completionMode !== CompletionMode.SLASH) return undefined;
    if (!leafCommand) return undefined;

    // Find the first space (separating command name from arguments)
    // コマンド名と引数を隔てる最初の空白を探す。
    const spaceIndex = currentLine.indexOf(' ');
    if (spaceIndex === -1) return undefined;

    const afterCommand = currentLine.slice(spaceIndex + 1);
    const noArgsTyped = currentLine.length === spaceIndex + 1;

    // Priority 1: Static argumentHint (only when no args typed yet)
    // 第1優先は固定の argumentHint。
    // 引数をまだ入力していない場合だけ使う。
    if (leafCommand.argumentHint && noArgsTyped) {
      return leafCommand.argumentHint;
    }

    // Priority 2: Progressive hint from argNames (when input ends with space)
    // 第2優先は入力の進み具合に応じた argNames 由来の案内。
    // 入力が空白で終わる場合に使う。
    if (
      leafCommand.argNames &&
      leafCommand.argNames.length > 0 &&
      currentLine.endsWith(' ')
    ) {
      const typedArgs = parseArguments(afterCommand);
      return generateProgressiveArgumentHint(leafCommand.argNames, typedArgs);
    }

    return undefined;
  }, [completionMode, leafCommand, currentLine]);

  return {
    suggestions,
    activeSuggestionIndex,
    visibleStartIndex,
    showSuggestions,
    isLoadingSuggestions,
    isPerfectMatch,
    forceShowShellSuggestions,
    setForceShowShellSuggestions,
    isShellSuggestionsVisible,
    setActiveSuggestionIndex,
    resetCompletionState,
    navigateUp,
    navigateDown,
    handleAutocomplete,
    promptCompletion,
    getCommandFromSuggestion: slashCompletionRange.getCommandFromSuggestion,
    slashCompletionRange,
    getCompletedText,
    completionMode,
    commandArgumentHint,
  };
}
