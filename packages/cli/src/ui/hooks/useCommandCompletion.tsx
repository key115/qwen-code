/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useMemo, useEffect } from 'react';
import type {
  Suggestion,
  SuggestionCategory,
} from '../components/SuggestionsDisplay.js';
import type { CommandContext, SlashCommand } from '../commands/types.js';
import type { TextBuffer } from '../components/shared/text-buffer.js';
import { logicalPosToOffset } from '../components/shared/text-buffer.js';
import {
  isSlashCommand,
  findMidInputSlashCommand,
  getBestSlashCommandMatch,
  isMidInputCompletableCommand,
} from '../utils/commandUtils.js';
import { toCodePoints } from '../utils/textUtils.js';
import { useAtCompletion } from './useAtCompletion.js';
import {
  type RecentSlashCommands,
  useSlashCompletion,
} from './useSlashCompletion.js';
import type { Config } from '@qwen-code/qwen-code-core';
import { useCompletion } from './useCompletion.js';
import {
  isStackedSkillCompletableCommand,
  isValidStackedSkillPrefix,
  parseSlashCommand,
} from '../commands/commands.js';

// 【補足】このファイルの役割: 入力欄（InputPrompt）の補完機能をまとめる上位フック。カーソル位置の文字列から
// 補完モード（`@` によるファイル等の補完 / `/` によるスラッシュコマンド補完 / なし）を判定し、
// 下位フックへ処理を振り分ける:
// - useCompletion（./useCompletion.ts）: 候補一覧・選択位置・表示状態などの共通 state
// - useAtCompletion（./useAtCompletion.ts）: `@` 補完の候補生成
// - useSlashCompletion（./useSlashCompletion.ts）: スラッシュコマンド補完の候補生成
// さらに、確定時のテキスト置換（handleAutocomplete）と、入力途中のコマンドに薄く表示する
// ゴーストテキスト（midInputGhostText）も計算する。
// 呼び出し元: packages/cli/src/ui/components/InputPrompt.tsx。

// 【補足】補完モード。IDLE=補完なし、AT=`@` の後ろを補完、SLASH=スラッシュコマンドを補完。
export enum CompletionMode {
  IDLE = 'IDLE',
  AT = 'AT',
  SLASH = 'SLASH',
}

// 【補足】スラッシュコマンド補完が発生した文脈。LINE_START=1 行目の先頭のコマンド、
// MID_INPUT=文中に書かれたコマンド（モデルが呼び出せるスキル等）、STACKED_SKILL=スキルを連ねて書く形式。
// 文脈ごとに補完対象のコマンドが絞り込まれる（slashCommandsForCompletion を参照）。
enum SlashCompletionContext {
  LINE_START = 'line-start',
  MID_INPUT = 'mid-input',
  STACKED_SKILL = 'stacked-skill',
}

function isExactMidInputModelInvocableCommand(
  partialCommand: string,
  slashCommands: readonly SlashCommand[],
): boolean {
  const query = partialCommand.toLowerCase();
  // Match canonical names only. The ghost-text fallback (getBestSlashCommandMatch)
  // matches names too, so an exact altName routes through the dropdown instead —
  // fzf surfaces altNames there, avoiding a no-feedback dead zone.
  // 正規の名前だけと照合する。ゴーストテキストの代替経路（getBestSlashCommandMatch）も名前と照合するので、
  // 別名（altName）と完全一致した場合はドロップダウン経由になる — そこでは fzf が別名も表示するため、
  // 何の反応も無い空白地帯を避けられる。
  // 【補足】文中のコマンドが既に正規名と完全一致していれば、ドロップダウンを出さない判定に使う。
  return slashCommands.some(
    (cmd) =>
      isMidInputCompletableCommand(cmd) && cmd.name.toLowerCase() === query,
  );
}

export interface UseCommandCompletionReturn {
  suggestions: Suggestion[];
  activeSuggestionIndex: number;
  visibleStartIndex: number;
  showSuggestions: boolean;
  isLoadingSuggestions: boolean;
  isPerfectMatch: boolean;
  setActiveSuggestionIndex: React.Dispatch<React.SetStateAction<number>>;
  setShowSuggestions: React.Dispatch<React.SetStateAction<boolean>>;
  resetCompletionState: () => void;
  dismissCompletion: () => void;
  navigateUp: () => void;
  navigateDown: () => void;
  handleAutocomplete: (indexToUse: number) => void;
  completionMode: CompletionMode;
  /** Inline ghost text for mid-input slash commands (not at line start). （文中のスラッシュコマンド（行頭以外）用のインラインのゴーストテキスト） */
  midInputGhostText: {
    text: string;
    insertPosition: number;
    acceptText?: string;
    showCursorBeforeText?: boolean;
  } | null;
  /** Active category tab for the `@` completion UI ('all' shows everything). （`@` 補完 UI で選択中のカテゴリタブ（'all' はすべて表示）） */
  activeCategory: SuggestionCategory | 'all';
  /** Tabs available for the current suggestion set (always includes 'all'). （現在の候補集合で使えるタブ（常に 'all' を含む）） */
  availableCategories: Array<SuggestionCategory | 'all'>;
  /** Select an exact category tab; a category change resets active/scroll index. （指定したカテゴリタブを選ぶ。カテゴリが変わると選択位置とスクロール位置をリセットする） */
  selectCategory: (category: SuggestionCategory | 'all') => void;
  /** Cycle the active category tab; resets active/scroll index. （カテゴリタブを順に切り替える。選択位置とスクロール位置をリセットする） */
  switchCategory: (direction: 1 | -1) => void;
}

export function useCommandCompletion(
  buffer: TextBuffer,
  cwd: string,
  slashCommands: readonly SlashCommand[],
  commandContext: CommandContext,
  reverseSearchActive: boolean = false,
  config?: Config,
  // When false, suppresses showing suggestions (e.g., after history navigation)
  // false のときは候補を表示しない（例: 履歴をたどった直後）
  active: boolean = true,
  recentCommands?: RecentSlashCommands,
): UseCommandCompletionReturn {
  const cursorRow = buffer.cursor[0];
  const cursorCol = buffer.cursor[1];

  const {
    completionMode,
    query,
    completionStart,
    completionEnd,
    slashCompletionContext,
  } = useMemo(() => {
    const currentLine = buffer.lines[cursorRow] || '';

    // Check for @ completion first, so that typing @ after a slash command
    // still triggers file search (see #2518).
    // まず @ 補完を確認する。スラッシュコマンドの後に @ を打ってもファイル検索が起動するようにするため（#2518 参照）。
    // 【補足】判定手順:
    // 1. カーソルから左へ走査し、空白（バックスラッシュでエスケープされていないもの）に当たる前に
    //    行頭または空白直後の `@` が見つかれば AT モード。カーソルから右へ次の非エスケープ空白までを置換範囲にする
    // 2. 文中のスラッシュコマンド（findMidInputSlashCommand）があり、スタック形式のスキル、または
    //    正規名と完全一致していない文中コマンドなら SLASH モード（MID_INPUT / STACKED_SKILL）
    // 3. 1 行目全体がスラッシュコマンドなら SLASH モード（LINE_START）
    // 4. いずれでもなければ IDLE
    // 文字列はコードポイント単位（toCodePoints）で扱い、絵文字などのサロゲートペアでも位置がずれないようにしている。
    const codePoints = toCodePoints(currentLine);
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
      } else if (char === '@' && (i === 0 || /\s/.test(codePoints[i - 1]))) {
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
        const partialPath = codePoints.slice(pathStart, end).join('');
        return {
          completionMode: CompletionMode.AT,
          query: partialPath,
          completionStart: pathStart,
          completionEnd: end,
          slashCompletionContext: null,
        };
      }
    }

    const cursorOffset = logicalPosToOffset(buffer.lines, cursorRow, cursorCol);
    const midCmd = findMidInputSlashCommand(buffer.text, cursorOffset);
    if (midCmd) {
      const lineStartOffset = logicalPosToOffset(buffer.lines, cursorRow, 0);
      const startOnLine = midCmd.startPos - lineStartOffset;
      const isInitialCommandOnFirstLine =
        cursorRow === 0 &&
        isSlashCommand(currentLine.trim()) &&
        startOnLine >= 0 &&
        codePoints.slice(0, startOnLine).join('').trim().length === 0;
      const inputCodePoints = toCodePoints(buffer.text);
      const prefix = inputCodePoints.slice(0, midCmd.startPos).join('');
      const isStackedSkill =
        !isInitialCommandOnFirstLine &&
        isValidStackedSkillPrefix(prefix, slashCommands);
      const isSlashLedInput = isSlashCommand(prefix.trimStart());
      const isRegularMidInput =
        !isInitialCommandOnFirstLine && !isSlashLedInput;
      if (
        startOnLine >= 0 &&
        (isStackedSkill ||
          (isRegularMidInput &&
            !isExactMidInputModelInvocableCommand(
              midCmd.partialCommand,
              slashCommands,
            )))
      ) {
        return {
          completionMode: CompletionMode.SLASH,
          query: midCmd.token,
          completionStart: startOnLine,
          completionEnd: startOnLine + midCmd.token.length,
          slashCompletionContext: isStackedSkill
            ? SlashCompletionContext.STACKED_SKILL
            : SlashCompletionContext.MID_INPUT,
        };
      }
    }

    if (cursorRow === 0 && isSlashCommand(currentLine.trim())) {
      return {
        completionMode: CompletionMode.SLASH,
        query: currentLine,
        completionStart: 0,
        completionEnd: currentLine.length,
        slashCompletionContext: SlashCompletionContext.LINE_START,
      };
    }

    return {
      completionMode: CompletionMode.IDLE,
      query: null,
      completionStart: -1,
      completionEnd: -1,
      slashCompletionContext: null,
    };
  }, [cursorRow, cursorCol, buffer.lines, buffer.text, slashCommands]);

  const isMidInputSlashCompletion =
    slashCompletionContext === SlashCompletionContext.MID_INPUT ||
    slashCompletionContext === SlashCompletionContext.STACKED_SKILL;

  const slashCommandsForCompletion = useMemo(() => {
    if (slashCompletionContext === SlashCompletionContext.STACKED_SKILL) {
      return slashCommands.filter(isStackedSkillCompletableCommand);
    }
    if (slashCompletionContext === SlashCompletionContext.MID_INPUT) {
      return slashCommands.filter(isMidInputCompletableCommand);
    }
    return slashCommands;
  }, [slashCompletionContext, slashCommands]);

  const {
    suggestions,
    activeSuggestionIndex,
    visibleStartIndex,
    showSuggestions,
    isLoadingSuggestions,
    isPerfectMatch: publishedIsPerfectMatch,
    dismissed,

    setSuggestions,
    setShowSuggestions,
    setActiveSuggestionIndex,
    setIsLoadingSuggestions,
    setIsPerfectMatch,
    setVisibleStartIndex,

    resetCompletionState,
    dismissCompletion,
    navigateUp,
    navigateDown,
    activeCategory,
    availableCategories,
    selectCategory,
    switchCategory,
  } = useCompletion({ query });

  useAtCompletion({
    enabled: completionMode === CompletionMode.AT,
    pattern: query || '',
    config,
    cwd,
    setSuggestions,
    setIsLoadingSuggestions,
  });

  const slashCompletionRange = useSlashCompletion({
    enabled: completionMode === CompletionMode.SLASH,
    query,
    slashCommands: slashCommandsForCompletion,
    commandContext,
    recentCommands,
    setSuggestions,
    setIsLoadingSuggestions,
    setIsPerfectMatch,
  });
  const isPerfectMatch =
    completionMode === CompletionMode.SLASH
      ? slashCompletionRange.isPerfectMatch
      : publishedIsPerfectMatch;

  // 【補足】候補が更新されたら、選択位置を先頭（候補が無ければ -1）に、スクロール位置を 0 に戻す。
  useEffect(() => {
    setActiveSuggestionIndex(suggestions.length > 0 ? 0 : -1);
    setVisibleStartIndex(0);
  }, [suggestions, setActiveSuggestionIndex, setVisibleStartIndex]);

  useEffect(() => {
    if (
      completionMode === CompletionMode.IDLE ||
      reverseSearchActive ||
      !active
    ) {
      resetCompletionState();
      return;
    }
    // If the user explicitly dismissed the dropdown (e.g., via Enter accept),
    // do not re-open it until the query changes again.
    // ユーザーが明示的にドロップダウンを閉じた（例: Enter で確定した）場合は、クエリが再び変わるまで開き直さない。
    if (dismissed) {
      return;
    }
    // Show suggestions if we are loading OR if there are results to display.
    // 読み込み中、または表示する結果がある場合に候補を表示する。
    setShowSuggestions(isLoadingSuggestions || suggestions.length > 0);
  }, [
    completionMode,
    suggestions.length,
    isLoadingSuggestions,
    reverseSearchActive,
    active,
    dismissed,
    resetCompletionState,
    setShowSuggestions,
  ]);

  const handleAutocomplete = useCallback(
    (indexToUse: number) => {
      if (indexToUse < 0 || indexToUse >= suggestions.length) {
        return;
      }
      const suggestion = suggestions[indexToUse].value;

      let start = completionStart;
      let end = completionEnd;
      if (completionMode === CompletionMode.SLASH) {
        // slashCompletionRange positions are relative to the query string.
        // completionStart is the line-column offset where the query begins
        // (0 for line-start slash commands, tokenStart for mid-input tokens).
        // slashCompletionRange の位置はクエリ文字列に対する相対位置。completionStart はクエリが始まる
        // 行内の列オフセット（行頭のスラッシュコマンドなら 0、文中のトークンなら tokenStart）。
        const lineOffset = completionStart;
        start = lineOffset + slashCompletionRange.completionStart;
        end = lineOffset + slashCompletionRange.completionEnd;
      }

      if (start === -1 || end === -1) {
        return;
      }

      // 【補足】確定テキストの整形: スラッシュモードで挿入位置の直前が空白でも '/' でもなければ先頭に空白を足す。
      // また、確定位置の直後が空白でなければ末尾に空白を足す（ただし行末でディレクトリを確定した場合は、
      // 続けて配下を補完できるよう空白を足さない）。最後にバッファの該当範囲を置き換える。
      let suggestionText = suggestion;
      if (completionMode === CompletionMode.SLASH) {
        if (
          start === end &&
          start > 1 &&
          (buffer.lines[cursorRow] || '')[start - 1] !== ' ' &&
          (buffer.lines[cursorRow] || '')[start - 1] !== '/'
        ) {
          suggestionText = ' ' + suggestionText;
        }
      }

      const lineCodePoints = toCodePoints(buffer.lines[cursorRow] || '');
      const charAfterCompletion = lineCodePoints[end];
      const isDirectory = suggestions[indexToUse].isDirectory;
      if (
        charAfterCompletion !== ' ' &&
        !(isDirectory && !charAfterCompletion)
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
    ],
  );

  // Inline ghost text for mid-input slash commands (not at line start).
  // Computed synchronously via useMemo to avoid one-frame flicker.
  // 文中のスラッシュコマンド（行頭以外）用のインラインのゴーストテキスト。
  // 1 フレームのちらつきを避けるため、useMemo で同期的に計算する。
  // 【補足】2 つのケースがある:
  // - 文中のコマンド: 最も一致するコマンドの残り部分（suffix）を薄く表示し、Tab 等で acceptText を挿入する。
  //   既に完全一致していれば、代わりにそのコマンドの引数ヒント（argumentHint）を表示する。
  // - 1 行目のスラッシュコマンドでカーソルが行末かつ引数が未入力: 引数ヒントを表示する。
  const midInputGhostText = useMemo((): {
    text: string;
    insertPosition: number;
    acceptText?: string;
    showCursorBeforeText?: boolean;
  } | null => {
    if (!active || reverseSearchActive) return null;
    const cursorOffset = logicalPosToOffset(buffer.lines, cursorRow, cursorCol);
    const midCmd = findMidInputSlashCommand(buffer.text, cursorOffset);
    if (midCmd) {
      if (isMidInputSlashCompletion) return null;
      const prefix = toCodePoints(buffer.text)
        .slice(0, midCmd.startPos)
        .join('');
      if (isSlashCommand(prefix.trimStart())) return null;
      const match = getBestSlashCommandMatch(
        midCmd.partialCommand,
        slashCommands,
        recentCommands,
      );
      if (!match) return null;
      const isCompleteCommand = match.suffix.length === 0;
      return {
        text: isCompleteCommand ? (match.argumentHint ?? '') : match.suffix,
        insertPosition: cursorOffset,
        acceptText: isCompleteCommand ? undefined : match.suffix,
        showCursorBeforeText: isCompleteCommand,
      };
    }

    if (cursorRow !== 0) return null;
    const currentLine = buffer.lines[cursorRow] || '';
    const lineCodePoints = toCodePoints(currentLine);
    if (cursorCol !== lineCodePoints.length) return null;

    const lineToCursor = lineCodePoints.slice(0, cursorCol).join('');
    if (!isSlashCommand(lineToCursor.trim())) return null;

    const { commandToExecute, args } = parseSlashCommand(
      lineToCursor,
      slashCommands,
    );
    if (!commandToExecute?.argumentHint || args.trim().length > 0) {
      return null;
    }

    return {
      text: commandToExecute.argumentHint,
      insertPosition: cursorOffset,
      showCursorBeforeText: true,
    };
  }, [
    buffer.text,
    buffer.lines,
    cursorRow,
    cursorCol,
    slashCommands,
    active,
    reverseSearchActive,
    recentCommands,
    isMidInputSlashCompletion,
  ]);

  return {
    suggestions,
    activeSuggestionIndex,
    visibleStartIndex,
    showSuggestions,
    isLoadingSuggestions,
    isPerfectMatch,
    setActiveSuggestionIndex,
    setShowSuggestions,
    resetCompletionState,
    dismissCompletion,
    navigateUp,
    navigateDown,
    handleAutocomplete,
    completionMode,
    midInputGhostText,
    activeCategory,
    availableCategories,
    selectCategory,
    switchCategory,
  };
}
