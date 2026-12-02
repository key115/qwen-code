/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `/export <形式>` コマンド専用の補完挙動を実装するフック。
// 2 段階（Phase）で動作する:
//   Phase 1: 入力が "/export" だけで補完ポップアップに形式（md / html など）が並んでいる段階。
//            ↑↓ や Tab/Enter で選ぶと、入力欄そのものを "/export <形式>" に書き換える。
//   Phase 2: 入力が "/export <形式>" になり、サイクル（巡回）が有効な段階。
//            ↑↓/Tab で形式を順送りに切り替える（ラウンドロビン）。
// 汎用補完（useCommandCompletion）より先に handleExportInput() が呼ばれ、true ならキーを消費する。
// 主な呼び出し元: ui/components/InputPrompt.tsx。
import { useCallback, useEffect, useMemo, useRef } from 'react';
import type { TextBuffer } from '../components/shared/text-buffer.js';
import type { Suggestion } from '../components/SuggestionsDisplay.js';
import type { SlashCommand } from '../commands/types.js';
import type { Key } from './useKeypress.js';
import { keyMatchers, Command } from '../keyMatchers.js';
import type { UseCommandCompletionReturn } from './useCommandCompletion.js';

const EXPORT_COMMAND_INPUT = '/export';

/**
 * Parse a single export format from an input buffer.
 *
 * The valid-format list is passed in so that adding a new "/export <fmt>"
 * sub-command to slashCommands automatically enables Phase-2 cycling for it,
 * without requiring a synchronous hard-coded regex update.
 *
 * Uses a simple slice-based approach (no regex) for two reasons:
 *   1. No escaping concerns when format names contain regex metacharacters.
 *   2. O(1) cost after the cheap startsWith prefix guard.
 *
 * 日本語
 * 入力バッファから export の形式を 1 つ解析する。
 *
 * 有効な形式の一覧は引数で受け取る。こうすることで slashCommands に新しい "/export <fmt>" サブコマンドを
 * 追加すれば、ハードコードした正規表現を同時に更新しなくても、自動的に Phase 2 のサイクルが有効になる。
 *
 * 正規表現を使わず、slice ベースの単純な方法をとる理由は 2 つ:
 *   1. 形式名に正規表現のメタ文字が含まれていてもエスケープを気にしなくてよい。
 *   2. 安価な startsWith による前置チェックの後は O(1) のコストで済む。
 * 【補足】例: "/export md" → "md"（md が有効な場合）。"/export" や "/export md x" や未知の形式なら null。
 */
export const getExportFormatFromInput = (
  input: string,
  validFormats: readonly string[],
): string | null => {
  const trimmed = input.trim();
  if (!trimmed.startsWith(EXPORT_COMMAND_INPUT + ' ')) {
    return null;
  }
  const rest = trimmed.slice(EXPORT_COMMAND_INPUT.length + 1);
  if (!rest || rest.includes(' ')) {
    return null;
  }
  return validFormats.includes(rest) ? rest : null;
};

/**
 * Compute the next index for export format cycling (round-robin).
 * Extracted as a module-level pure function to avoid per-keystroke
 * closure recreation inside handleInput.
 *
 * 日本語
 * export 形式を巡回（ラウンドロビン）するための次のインデックスを計算する。
 * handleInput 内でキー入力のたびにクロージャが再生成されるのを避けるため、モジュールレベルの純粋関数として切り出している。
 */
export const getNextExportCompletionIndex = (
  formatList: readonly string[],
  currentIndex: number,
  direction: 'up' | 'down',
) => {
  const total = formatList.length;
  if (total === 0) {
    return currentIndex;
  }
  const lastIndex = total - 1;
  if (direction === 'up') {
    return currentIndex <= 0 ? lastIndex : currentIndex - 1;
  }
  return currentIndex >= lastIndex ? 0 : currentIndex + 1;
};

export interface ExportCompletionResult {
  /** Whether the suggestions panel should be visible (export-specific). （候補パネルを表示すべきか。export 専用。） */
  shouldShowSuggestions: boolean;
  /**
   * Display props for the SuggestionsDisplay component when export
   * suggestions are active, or null if the caller should fall back
   * to the generic completion state.
   *
   * 日本語
   * export の候補が有効なときに SuggestionsDisplay コンポーネントへ渡す表示用 props。
   * 呼び出し側が汎用の補完状態にフォールバックすべきときは null。
   */
  suggestionDisplayProps: {
    suggestions: Suggestion[];
    activeIndex: number;
    isLoading: boolean;
    scrollOffset: number;
  } | null;
  /**
   * Handle a keypress for export-specific completion logic.
   * Returns true if the key was consumed, false if the caller should
   * fall through to generic completion handling.
   *
   * 日本語
   * export 専用の補完ロジックでキー入力を処理する。
   * キーを消費したら true、呼び出し側が汎用の補完処理に進むべきなら false を返す。
   */
  handleExportInput: (
    key: Key,
    completion: UseCommandCompletionReturn,
  ) => boolean;
  /** Reset all export cycling state (call on ESC / Ctrl+C / Ctrl+U / submit). （export のサイクル状態をすべてリセットする。ESC / Ctrl+C / Ctrl+U / 送信時に呼ぶ。） */
  reset: () => void;
  /**
   * Allow the next buffer text change to seed export cycling if it becomes
   * exactly "/export <fmt>". Call this only for direct user text edits.
   *
   * 日本語
   * 次のバッファ変更でテキストがちょうど "/export <fmt>" になった場合に、export のサイクルを開始してよいことにする。
   * ユーザーが直接テキストを編集したときにだけ呼ぶこと。
   */
  markNextTextChangeAsUserInput: () => void;
  /**
   * Shared "has navigated" flag.  The generic completion path sets this
   * to true on arrow navigation and the isPerfectMatch + Enter path reads
   * it.  Owned by this hook so both the export-specific and generic paths
   * share a single source of truth.
   *
   * 日本語
   * 共有の「ナビゲーション済み」フラグ。汎用の補完経路が矢印キーでの移動時に true にし、
   * isPerfectMatch + Enter の経路がそれを読む。export 専用経路と汎用経路が単一の情報源を共有できるよう、
   * このフックが所有している。
   * 【補足】React.MutableRefObject は useRef の戻り値の型（.current を書き換え可能）。
   */
  navigatedRef: React.MutableRefObject<boolean>;
  /**
   * Buffer text snapshot captured when navigatedRef was last set to true.
   * Used by the caller to detect stale navigation state when the buffer
   * has been modified externally (e.g. via setText in tests).
   *
   * 日本語
   * navigatedRef が最後に true にされた時点のバッファテキストのスナップショット。
   * バッファが外部から変更された場合（例: テストでの setText）に、呼び出し側が古いナビゲーション状態を検出するために使う。
   */
  navigatedTextRef: React.MutableRefObject<string>;
}

export function useExportCompletion(
  buffer: TextBuffer,
  slashCommands: readonly SlashCommand[],
  onBufferReplace?: () => void,
): ExportCompletionResult {
  // 【補足】状態はすべて useRef で持つ（値を変えても再レンダリングしない）。
  // cyclingActiveRef: Phase 2（形式の巡回）が有効か。
  // nextTextChangeWasUserInputRef: 次のテキスト変更がユーザーの直接入力によるものか。
  const navigatedRef = useRef(false);
  const navigatedTextRef = useRef('');
  const cyclingActiveRef = useRef(false);
  const nextTextChangeWasUserInputRef = useRef(false);

  // Derive the canonical export format list from slashCommands so adding a
  // new "/export <fmt>" sub-command automatically enables arrow/Tab cycling.
  //
  // 日本語
  // 正規の export 形式一覧を slashCommands から導出する。こうすることで新しい "/export <fmt>" サブコマンドを
  // 追加すれば、矢印キー／Tab による巡回が自動的に有効になる。
  const exportFormatSuggestions = useMemo<Suggestion[]>(() => {
    const exportCommand = slashCommands.find(
      (command) => command.name === EXPORT_COMMAND_INPUT.slice(1),
    );
    const subCommands = exportCommand?.subCommands;
    if (subCommands && subCommands.length > 0) {
      return subCommands.map((command) => ({
        label: command.name,
        value: command.name,
        description: command.description,
        commandKind: command.kind,
      }));
    }
    return [];
  }, [slashCommands]);

  // Cache the export format names (keys only) so the cycle logic inside
  // handleInput does not call .map() on every keystroke.
  //
  // 日本語
  // export 形式名（キーのみ）をキャッシュしておき、handleInput 内の巡回ロジックがキー入力のたびに .map() を呼ばないようにする。
  const exportCycleFormats = useMemo(
    () => exportFormatSuggestions.map((s) => s.value),
    [exportFormatSuggestions],
  );

  const markNextTextChangeAsUserInput = useCallback(() => {
    nextTextChangeWasUserInputRef.current = true;
  }, []);

  // Seed cyclingActiveRef only for text changes that InputPrompt marked as
  // direct user edits. History navigation and programmatic setText() calls can
  // also produce "/export <fmt>", but they must not steal the next Up/Down key
  // from the normal history/navigation handlers.
  //
  // 日本語
  // cyclingActiveRef を有効にするのは、InputPrompt がユーザーの直接編集としてマークしたテキスト変更のときだけ。
  // 履歴の移動やプログラムからの setText() 呼び出しでも "/export <fmt>" になり得るが、
  // その場合に次の ↑/↓ キーを通常の履歴／ナビゲーション処理から奪ってはならない。
  useEffect(() => {
    const fmt = getExportFormatFromInput(buffer.text, exportCycleFormats);
    if (
      nextTextChangeWasUserInputRef.current &&
      fmt !== null &&
      !cyclingActiveRef.current
    ) {
      cyclingActiveRef.current = true;
    }
    nextTextChangeWasUserInputRef.current = false;
  }, [buffer.text, exportCycleFormats]);

  // Reset navigated flag on every popup visibility transition (true↔false)
  // and on every buffer text change, to prevent flag stickiness when the
  // user navigates, then backspaces and retypes the command.
  //
  // 日本語
  // ポップアップの表示状態が切り替わるたび（true↔false）と、バッファのテキストが変わるたびに
  // navigated フラグをリセットする。ユーザーが移動した後にバックスペースでコマンドを打ち直したとき、
  // フラグが残り続けるのを防ぐため。
  // 【注意: 実装との差異】依存配列は [buffer.text] のみで、ポップアップ表示状態の変化は直接の依存になっていない
  // （表示状態の切り替えは通常テキスト変更に伴って起きるため、実質的に同じ効果になると考えられる【推測】）。
  useEffect(() => {
    navigatedRef.current = false;
    navigatedTextRef.current = '';
  }, [buffer.text]);

  const reset = useCallback(() => {
    cyclingActiveRef.current = false;
    nextTextChangeWasUserInputRef.current = false;
    navigatedRef.current = false;
    navigatedTextRef.current = '';
  }, []);

  const getExportIndexForActiveSuggestion = useCallback(
    (completion: UseCommandCompletionReturn): number => {
      const idx = completion.activeSuggestionIndex;
      if (idx < 0 || idx >= completion.suggestions.length) {
        return -1;
      }
      return exportCycleFormats.indexOf(completion.suggestions[idx].value);
    },
    [exportCycleFormats],
  );

  // 【補足】入力欄を "/export <format>" に書き換え、Phase 2（巡回）を有効にする。
  // onBufferReplace は呼び出し側（InputPrompt）に「プログラムによる置換が起きる」ことを知らせるフック。
  const setExportCompletionInput = useCallback(
    (index: number): boolean => {
      const format = exportCycleFormats[index];
      if (!format) return false;
      onBufferReplace?.();
      buffer.setText(`${EXPORT_COMMAND_INPUT} ${format}`);
      cyclingActiveRef.current = true;
      navigatedRef.current = false;
      return true;
    },
    [buffer, exportCycleFormats, onBufferReplace],
  );

  const handleExportInput = useCallback(
    (key: Key, completion: UseCommandCompletionReturn): boolean => {
      const isCompletionUpKey = keyMatchers[Command.COMPLETION_UP](key);
      const isCompletionDownKey = keyMatchers[Command.COMPLETION_DOWN](key);
      const isCompletionTabKey =
        key.name === 'tab' &&
        !key.shift &&
        !key.ctrl &&
        !key.meta &&
        !key.paste;

      // ---- Phase 1 detection (popup is showing pure "/export") ----
      // ---- Phase 1 の検出（ポップアップが "/export" だけの状態で表示されている）----
      // 【補足】入力がちょうど "/export" で、ポップアップの候補にすべての export 形式が含まれているときに true。
      const hasExportFormatSuggestions =
        buffer.text.trim() === EXPORT_COMMAND_INPUT &&
        completion.suggestions.length > 0 &&
        exportCycleFormats.length > 0 &&
        exportCycleFormats.every((format) =>
          completion.suggestions.some((s) => s.value === format),
        );

      // ---- Phase 2 guard ----
      // ---- Phase 2 の判定条件 ----
      const parsedFormat = getExportFormatFromInput(
        buffer.text,
        exportCycleFormats,
      );

      // Phase-2 cycling: buffer is "/export <fmt>" and cycling is active.
      // Phase 2 の巡回: バッファが "/export <fmt>" で、巡回が有効な状態。
      // 【補足】↑ なら前の形式、↓ または Tab なら次の形式に切り替える。
      if (
        cyclingActiveRef.current &&
        parsedFormat !== null &&
        !key.meta &&
        !key.paste &&
        (isCompletionUpKey || isCompletionDownKey || isCompletionTabKey)
      ) {
        const direction = isCompletionUpKey ? 'up' : 'down';
        const currentIndex = exportCycleFormats.indexOf(parsedFormat);
        const nextIndex = getNextExportCompletionIndex(
          exportCycleFormats,
          currentIndex,
          direction,
        );
        setExportCompletionInput(nextIndex);
        return true;
      }

      if (!completion.showSuggestions) {
        return false;
      }

      // ---- Phase 1: popup is visible ----
      // ---- Phase 1: ポップアップが表示されている ----
      // 【補足】↑↓ では選択中の候補から次の形式を求め、入力欄を直接書き換える。
      // Tab/Enter（ACCEPT_SUGGESTION）では選択中の形式を入力欄に反映する。ただし完全一致状態での Enter は
      // コマンド実行として汎用経路に任せるため、ここでは消費しない。
      if (completion.suggestions.length > 1) {
        if (isCompletionUpKey || isCompletionDownKey) {
          if (hasExportFormatSuggestions) {
            const currentIdx = getExportIndexForActiveSuggestion(completion);
            if (currentIdx !== -1) {
              const nextIdx = getNextExportCompletionIndex(
                exportCycleFormats,
                currentIdx,
                isCompletionUpKey ? 'up' : 'down',
              );
              setExportCompletionInput(nextIdx);
              return true;
            }
          }
        }
      }

      if (keyMatchers[Command.ACCEPT_SUGGESTION](key) && !key.paste) {
        if (
          hasExportFormatSuggestions &&
          !(completion.isPerfectMatch && keyMatchers[Command.RETURN](key))
        ) {
          const exportIdx = getExportIndexForActiveSuggestion(completion);
          if (exportIdx !== -1) {
            setExportCompletionInput(exportIdx);
            return true;
          }
        }
      }

      return false;
    },
    [
      buffer,
      exportCycleFormats,
      getExportIndexForActiveSuggestion,
      setExportCompletionInput,
    ],
  );

  // ---- Render-time derivations ----
  // ---- レンダリング時に導出する値 ----
  // 【補足】Phase 2 中（巡回有効かつ入力が有効な "/export <fmt>"）だけ、export 専用の候補パネルを表示する。
  const selectedExportFormat = getExportFormatFromInput(
    buffer.text,
    exportCycleFormats,
  );
  const selectedExportFormatIndex =
    selectedExportFormat === null
      ? -1
      : exportFormatSuggestions.findIndex(
          (s) => s.value === selectedExportFormat,
        );

  const shouldShowSuggestions =
    !cyclingActiveRef.current || selectedExportFormatIndex === -1
      ? false
      : true;

  const suggestionDisplayProps = useMemo<
    ExportCompletionResult['suggestionDisplayProps']
  >(
    () =>
      shouldShowSuggestions
        ? {
            suggestions: exportFormatSuggestions,
            activeIndex: selectedExportFormatIndex,
            isLoading: false,
            scrollOffset: 0,
          }
        : null,
    [exportFormatSuggestions, selectedExportFormatIndex, shouldShowSuggestions],
  );

  return useMemo(
    () => ({
      shouldShowSuggestions,
      suggestionDisplayProps,
      handleExportInput,
      reset,
      markNextTextChangeAsUserInput,
      navigatedRef,
      navigatedTextRef,
    }),
    [
      shouldShowSuggestions,
      suggestionDisplayProps,
      handleExportInput,
      reset,
      markNextTextChangeAsUserInput,
    ],
  );
}
