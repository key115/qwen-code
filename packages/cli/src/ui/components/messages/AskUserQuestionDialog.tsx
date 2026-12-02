/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ask_user_question ツール（モデルがユーザーに選択式の質問をするツール。
// core 側は packages/core/src/tools/askUserQuestion.ts）の確認ダイアログ。
// - 質問が 1 つ: 選択肢を選ぶと即座に回答を送信する。
// - 質問が複数: 質問ごとのタブ + 最後に「Submit」タブを表示し、←/→ で切り替え、Submit タブで一括送信する。
// - 単一選択（single-select）/ 複数選択（multiSelect、Space でチェック）と、自由入力の「Other」（Type something...）に対応。
// 回答は onConfirm(ToolConfirmationOutcome.ProceedOnce, { answers }) としてツールの確認フローへ返し、
// Esc / Ctrl+C では ToolConfirmationOutcome.Cancel を返す。
// 呼び出し元: packages/cli/src/ui/components/messages/ToolConfirmationMessage.tsx（type === 'ask_user_question'）。
// computeHeaderCap は OpenTUI 版（packages/cli/src/ui/opentui/dialogs-confirm.tsx）からも再利用されている。
import type React from 'react';
import { useRef, useState } from 'react';
import { Box, Text } from 'ink';
import { ToolConfirmationOutcome } from '@qwen-code/qwen-code-core/tools/tools.js';
import type {
  ToolAskUserQuestionConfirmationDetails,
  ToolConfirmationPayload,
} from '@qwen-code/qwen-code-core/tools/tools.js';
import { theme } from '../../semantic-colors.js';
import { useKeypress } from '../../hooks/useKeypress.js';
import { keyMatchers, Command } from '../../keyMatchers.js';
import { TextInput } from '../shared/TextInput.js';
import {
  getCachedStringWidth,
  truncateToWidth,
} from '../../utils/textUtils.js';
import { t } from '../../../i18n/index.js';

// Largest per-chip display width (cells) such that every header, clipped to it,
// lets the tab row fit within `available`. Headers narrower than the cap keep
// their full width and their slack is reclaimed for the longer ones (water-
// filling), so a header is clipped only when the row genuinely cannot fit it.
// Returns a very large number when every header already fits at natural width.
// 各ヘッダーをその幅で切り詰めたとき、タブ行が `available` に収まるような、チップ 1 個あたりの最大表示幅（セル数）。
// 上限より狭いヘッダーは全幅のまま表示し、その余り（slack）を長いヘッダーに回す（water-filling＝水を注ぐように
// 低いところから満たしていく配分）。そのため、行に本当に収まらない場合にだけヘッダーが切り詰められる。
// すべてのヘッダーが本来の幅で収まる場合は非常に大きな数を返す。
// 【補足】具体例: 幅 [3, 10, 10]、available = 17 → 昇順に見て 3 ≤ floor(17/3)=5 なので 3 を確保し残り 14、
// 次に 10 > floor(14/2)=7 なので上限 7 を返す（短いヘッダーはそのまま、長い 2 つは 7 セルに切り詰め）。
export function computeHeaderCap(
  headerWidths: number[],
  available: number,
): number {
  const ascending = [...headerWidths].sort((a, b) => a - b);
  let remaining = available;
  for (let i = 0; i < ascending.length; i++) {
    const cap = Math.floor(remaining / (ascending.length - i));
    if (ascending[i] > cap) {
      return Math.max(0, cap);
    }
    remaining -= ascending[i];
  }
  return Number.MAX_SAFE_INTEGER;
}

interface AskUserQuestionDialogProps {
  confirmationDetails: ToolAskUserQuestionConfirmationDetails;
  isFocused?: boolean;
  /** Width (cells) of the box the dialog is rendered into; sizes the header
   * tab row.
   * （ダイアログを描画するボックスの幅（セル数）。ヘッダーのタブ行の幅決めに使う） */
  availableWidth: number;
  onConfirm: (
    outcome: ToolConfirmationOutcome,
    payload?: ToolConfirmationPayload,
  ) => Promise<void>;
}

export const AskUserQuestionDialog: React.FC<AskUserQuestionDialogProps> = ({
  confirmationDetails,
  isFocused = true,
  availableWidth,
  onConfirm,
}) => {
  // 【補足】状態（useState）の一覧。いずれも「質問インデックス → 値」の Record（Java の Map<Integer, ...> 相当）。
  //   currentQuestionIndex: 表示中のタブ（質問）の番号（複数質問時は最後が Submit タブ）
  //   selectedOptions     : 単一選択の質問ごとの確定回答（選択肢ラベル or 自由入力テキスト）
  //   customInputValues   : 「Other」自由入力欄の入力中テキスト
  //   customInputValuesRef: 同上の最新値を同期的に参照するための ref（setState は非同期に反映されるため、
  //                         同じイベント内の onChange → onSubmit で古い値を読まないようにする）
  //   selectedIndex       : 現在のタブ内でカーソルがある選択肢の位置（最後は「Other」）
  //   multiSelectedOptions: 複数選択の質問ごとにチェックされた選択肢ラベル
  //   customInputChecked  : 複数選択の質問で「Other」がチェックされているか
  const [currentQuestionIndex, setCurrentQuestionIndex] = useState(0);
  const [selectedOptions, setSelectedOptions] = useState<
    Record<number, string>
  >({});
  const [customInputValues, setCustomInputValues] = useState<
    Record<number, string>
  >({});
  const customInputValuesRef = useRef<Record<number, string>>({});
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [multiSelectedOptions, setMultiSelectedOptions] = useState<
    Record<number, string[]>
  >({});
  const [customInputChecked, setCustomInputChecked] = useState<
    Record<number, boolean>
  >({});

  const hasMultipleQuestions = confirmationDetails.questions.length > 1;
  const totalTabs = hasMultipleQuestions
    ? confirmationDetails.questions.length + 1
    : confirmationDetails.questions.length; // +1 for Submit tab （+1 は Submit タブの分。複数質問のときだけ追加される）
  const isSubmitTab =
    hasMultipleQuestions && currentQuestionIndex === totalTabs - 1;

  const currentQuestion = isSubmitTab
    ? null
    : confirmationDetails.questions[currentQuestionIndex];
  const isMultiSelect = currentQuestion?.multiSelect ?? false;
  // Options + custom input ("Other")
  // 選択肢の数 + 自由入力（「Other」）の 1 つ。【補足】Submit タブ（質問なし）では Submit/Cancel の 2 つ。
  const totalOptions = currentQuestion ? currentQuestion.options.length + 1 : 2;

  // Check if the custom input option is selected
  // カーソルが自由入力の選択肢（選択肢の末尾の次）にあるかどうか
  const isCustomInputSelected =
    !isSubmitTab &&
    currentQuestion &&
    selectedIndex === currentQuestion.options.length;

  const getCustomInputValue = (idx: number) =>
    customInputValuesRef.current[idx] ?? customInputValues[idx] ?? '';
  const currentCustomInputValue = getCustomInputValue(currentQuestionIndex);
  // 【補足】単一選択で、確定済みの回答がどの選択肢ラベルとも一致しない＝自由入力で回答済みかどうか。
  const isCustomInputAnswer =
    !isSubmitTab &&
    currentQuestion &&
    !isMultiSelect &&
    selectedOptions[currentQuestionIndex] !== undefined &&
    !currentQuestion.options.some(
      (opt) => opt.label === selectedOptions[currentQuestionIndex],
    );

  // Compute the current answer for a question, considering multi-select state
  // 複数選択の状態も考慮して、質問の現在の回答を計算する
  // 【補足】複数選択ならチェック済みラベル（+ チェックされた自由入力）を「, 」で連結。未回答なら undefined。
  const getAnswerForQuestion = (idx: number): string | undefined => {
    const q = confirmationDetails.questions[idx];
    if (q?.multiSelect) {
      const selections = [...(multiSelectedOptions[idx] ?? [])];
      const customValue = getCustomInputValue(idx).trim();
      if (customInputChecked[idx] && customValue) {
        selections.push(customValue);
      }
      return selections.length > 0 ? selections.join(', ') : undefined;
    }
    return selectedOptions[idx];
  };

  // Headers render as chips in a horizontal tab row. The 12-char schema limit is
  // only guidance to the model, so at display time each header is shown in full
  // whenever the row has room and clipped with an ellipsis only when the headers
  // would otherwise overflow.
  // ヘッダーは横並びのタブ行にチップとして描画される。スキーマ上の 12 文字制限はモデルへの目安にすぎないので、
  // 表示時には、行に余裕があれば各ヘッダーを全文表示し、そうしないとはみ出す場合に限って省略記号付きで切り詰める。
  const numHeaders = confirmationDetails.questions.length;
  const answeredHeaders = confirmationDetails.questions.filter(
    (_, idx) => getAnswerForQuestion(idx) !== undefined,
  ).length;
  // Cells the row spends outside the header text, matching what it renders.
  // Recomputed each render, so answering a question re-fits the row.
  // 行がヘッダー文字列以外に使うセル数（実際に描画するものと一致させる）。
  // 描画ごとに再計算されるので、質問に回答する（✓ が付く）と行の幅が再調整される。
  const dialogPadding = 2;
  // "▸ " when the Submit tab is active, a single leading space otherwise, plus
  // the (locale-dependent) label.
  // Submit タブがアクティブなときは「▸ 」、それ以外は先頭の空白 1 つ、に（ロケール依存の）ラベル幅を加える。
  const submitChipWidth =
    (isSubmitTab ? 2 : 1) + getCachedStringWidth(t('Submit'));
  const chipGaps = numHeaders; // gap={1} between each chip and the Submit chip （各チップ間および Submit チップとの間の gap={1}）
  const headerPrefixes = 2 * numHeaders; // "▸ " or "  " before each header （各ヘッダー前の「▸ 」または空白 2 つ）
  const answeredMarks = 2 * answeredHeaders; // " ✓" after answered headers （回答済みヘッダーの後ろの「 ✓」）
  const rowOverhead =
    dialogPadding + submitChipWidth + chipGaps + headerPrefixes + answeredMarks;
  const headerCap = computeHeaderCap(
    confirmationDetails.questions.map((q) => getCachedStringWidth(q.header)),
    availableWidth - rowOverhead,
  );

  // 【補足】Submit タブでの一括送信。回答済みの質問だけを { "0": "回答", "1": "..." } の形（キーは質問インデックス）にまとめ、
  // ProceedOnce（今回だけ許可）として確認フローに返す。onConfirm は Promise を返すので await する。
  const handleSubmit = async () => {
    const answers: Record<string, string> = {};
    confirmationDetails.questions.forEach((_, idx) => {
      const answer = getAnswerForQuestion(idx);
      if (answer !== undefined) {
        answers[idx] = answer;
      }
    });

    await onConfirm(ToolConfirmationOutcome.ProceedOnce, { answers });
  };

  // Select a value for the current question, then submit (single question) or advance to the next tab (multi-question).
  // 現在の質問に値を選び、その後に送信する（質問が 1 つの場合）か、次のタブに進む（複数質問の場合）。
  // 【補足】タブ移動は setTimeout で 150ms 遅らせ、選択結果（✓）が一瞬見えてから次の質問へ進むようにしている。
  // `void onConfirm(...)` は Promise を意図的に待たないことを示す書き方（未処理 Promise の lint 警告を避ける）。
  const selectAndAdvance = (value: string) => {
    setSelectedOptions((prev) => ({ ...prev, [currentQuestionIndex]: value }));

    if (!hasMultipleQuestions) {
      void onConfirm(ToolConfirmationOutcome.ProceedOnce, {
        answers: { [currentQuestionIndex]: value },
      });
    } else if (currentQuestionIndex < totalTabs - 1) {
      setTimeout(() => {
        setCurrentQuestionIndex((prev) => Math.min(prev + 1, totalTabs - 1));
        setSelectedIndex(0);
      }, 150);
    }
  };

  // 【補足】現在の質問（複数選択）の回答文字列を作る。引数のデフォルト値に state を使っているが、
  // 自由入力の送信直後のように state がまだ反映されていない場面では、呼び出し側が最新値を明示的に渡す。
  const getCurrentMultiSelectAnswer = (
    includeCustomInput = customInputChecked[currentQuestionIndex],
    inputValue = currentCustomInputValue,
  ): string | undefined => {
    if (!currentQuestion) return;
    const selections = [...(multiSelectedOptions[currentQuestionIndex] ?? [])];
    const customValue = inputValue.trim();
    if (includeCustomInput && customValue) {
      selections.push(customValue);
    }
    return selections.length > 0 ? selections.join(', ') : undefined;
  };

  const handleMultiSelectSubmit = () => {
    const answer = getCurrentMultiSelectAnswer();
    if (!answer) return;

    selectAndAdvance(answer);
  };

  const handleCustomInputSubmit = (inputValue = currentCustomInputValue) => {
    const trimmedValue = inputValue.trim();

    if (isMultiSelect) {
      // Toggle custom input checked state, then submit/advance if non-empty
      // 自由入力のチェック状態を切り替え（空でなければチェック）、空でなければ送信/次へ進む
      setCustomInputChecked((prev) => ({
        ...prev,
        [currentQuestionIndex]: trimmedValue.length > 0,
      }));
      if (trimmedValue) {
        selectAndAdvance(getCurrentMultiSelectAnswer(true, inputValue)!);
      }
      return;
    }

    if (!trimmedValue) return;
    selectAndAdvance(trimmedValue);
  };

  // Handle navigation and selection
  // 移動（ナビゲーション）と選択のキー入力を処理する
  // 【補足】useKeypress はターミナルのキー入力を購読するカスタムフック。isActive が false の間（フォーカスが無い間）は
  // ハンドラーが呼ばれない。処理の優先順位: 自由入力中の特別処理 → ←/→ タブ移動 → ↑/↓ 選択移動 →
  // 数字キーでの直接選択 → Space（複数選択のトグル）→ Enter（決定）→ Esc/Ctrl+C（キャンセル）。
  useKeypress(
    (key) => {
      // When the custom-input TextInput is focused, we must NOT match bare
      // letter keys (k/j) for option navigation — those characters are being
      // typed into the input. Only honor unambiguous shortcuts: arrow keys
      // and the readline-style Ctrl+P/Ctrl+N. TextInput itself doesn't bind
      // those, so there's no double-fire.
      // 自由入力の TextInput にフォーカスがある間は、選択肢の移動に素の文字キー（k/j）を割り当ててはならない —
      // それらの文字は入力欄に打ち込まれているため。曖昧さの無いショートカット（矢印キーと、readline 風の
      // Ctrl+P/Ctrl+N）だけを受け付ける。TextInput 自体はこれらを割り当てていないので、二重発火は起きない。
      if (isCustomInputSelected) {
        const isOptionUp = key.name === 'up' || (key.ctrl && key.name === 'p');
        const isOptionDown =
          key.name === 'down' || (key.ctrl && key.name === 'n');
        if (isOptionUp) {
          setSelectedIndex(Math.max(0, selectedIndex - 1));
          return;
        }
        if (isOptionDown) {
          setSelectedIndex(Math.min(totalOptions - 1, selectedIndex + 1));
          return;
        }
        if (key.name === 'escape' || (key.ctrl && key.name === 'c')) {
          void onConfirm(ToolConfirmationOutcome.Cancel);
          return;
        }
        if (key.name === 'return') {
          handleCustomInputSubmit();
          return;
        }
        return;
      }

      const input = key.sequence;

      // Tab navigation (left/right arrows)
      // タブの移動（←/→ キー）
      if (key.name === 'left' && hasMultipleQuestions) {
        if (currentQuestionIndex > 0) {
          setCurrentQuestionIndex(currentQuestionIndex - 1);
          setSelectedIndex(0);
        }
        return;
      }
      if (key.name === 'right' && hasMultipleQuestions) {
        if (currentQuestionIndex < totalTabs - 1) {
          setCurrentQuestionIndex(currentQuestionIndex + 1);
          setSelectedIndex(0);
        }
        return;
      }

      // Option navigation (up/down arrows and Ctrl+P/N)
      // 選択肢の移動（↑/↓ キーと Ctrl+P/N）
      if (keyMatchers[Command.SELECTION_UP](key)) {
        setSelectedIndex(Math.max(0, selectedIndex - 1));
        return;
      }
      if (keyMatchers[Command.SELECTION_DOWN](key)) {
        setSelectedIndex(Math.min(totalOptions - 1, selectedIndex + 1));
        return;
      }

      // Number key selection
      // 数字キーによる選択
      // 【補足】入力が 1〜9 で始まる整数のときだけ数値化し、選択肢数以内なら該当位置へカーソルを移す。
      const numKey = input && /^[1-9]\d*$/.test(input) ? Number(input) : NaN;
      if (Number.isSafeInteger(numKey) && numKey <= totalOptions) {
        const targetIndex = numKey - 1;
        setSelectedIndex(targetIndex);

        // For single-select, auto-submit when selecting a predefined option (not "Other")
        // 単一選択では、あらかじめ用意された選択肢（「Other」以外）を選んだら自動的に送信する
        if (
          !isMultiSelect &&
          !isSubmitTab &&
          currentQuestion &&
          targetIndex < currentQuestion.options.length
        ) {
          const option = currentQuestion.options[targetIndex];
          if (option) {
            selectAndAdvance(option.label);
          }
        }
        return;
      }

      // Space to toggle multi-select
      // Space で複数選択のチェックを切り替える
      if (key.name === 'space' && isMultiSelect && currentQuestion) {
        if (selectedIndex < currentQuestion.options.length) {
          const option = currentQuestion.options[selectedIndex];
          if (option) {
            const current = multiSelectedOptions[currentQuestionIndex] ?? [];
            const isChecked = current.includes(option.label);
            const updated = isChecked
              ? current.filter((l) => l !== option.label)
              : [...current, option.label];
            setMultiSelectedOptions((prev) => ({
              ...prev,
              [currentQuestionIndex]: updated,
            }));
          }
        }
        return;
      }

      // Enter to select
      // Enter で決定する
      if (key.name === 'return') {
        // Handle Submit tab
        // Submit タブでの処理
        if (isSubmitTab) {
          if (selectedIndex === 0) {
            // Submit
            // 送信する
            void handleSubmit();
          } else {
            // Cancel
            // キャンセル
            void onConfirm(ToolConfirmationOutcome.Cancel);
          }
          return;
        }

        // Handle multi-select: Enter advances to next question / submits
        // 複数選択の処理: Enter で次の質問へ進む / 送信する
        if (isMultiSelect && currentQuestion) {
          // Custom input is handled by TextInput's onSubmit
          // 自由入力は TextInput の onSubmit で処理される
          if (selectedIndex === currentQuestion.options.length) {
            return;
          }
          handleMultiSelectSubmit();
          return;
        }

        // Handle question options (not custom input - that's handled by TextInput)
        // 質問の選択肢を処理する（自由入力は除く — そちらは TextInput が処理する）
        if (currentQuestion && selectedIndex < currentQuestion.options.length) {
          const option = currentQuestion.options[selectedIndex];
          if (option) {
            selectAndAdvance(option.label);
          }
        }
        return;
      }

      // Cancel
      // キャンセル
      if (key.name === 'escape' || (key.ctrl && key.name === 'c')) {
        void onConfirm(ToolConfirmationOutcome.Cancel);
        return;
      }
    },
    { isActive: isFocused },
  );

  // Submit tab (for multiple questions)
  // Submit タブ（複数質問の場合）
  // 【補足】タブ行・回答一覧・「Submit answers / Cancel」の 2 択・操作ヘルプを表示する。
  // JSX 内の英語コメントの訳: Tabs＝タブを並べる、Show selected answers＝選択した回答の一覧を表示、
  // Submit/Cancel options＝送信 / キャンセルの選択肢。
  if (isSubmitTab) {
    return (
      <Box flexDirection="column" padding={1}>
        {/* Tabs */}
        <Box marginBottom={1} flexDirection="row" gap={1}>
          {confirmationDetails.questions.map((q, idx) => {
            const isAnswered = getAnswerForQuestion(idx) !== undefined;
            return (
              <Box key={idx}>
                <Text dimColor>
                  {'  '}
                  {truncateToWidth(q.header, headerCap)}
                  {isAnswered ? ' ✓' : ''}
                </Text>
              </Box>
            );
          })}
          <Box>
            <Text color={theme.text.accent} bold>
              ▸ {t('Submit')}
            </Text>
          </Box>
        </Box>

        {/* Show selected answers */}
        <Box flexDirection="column" marginBottom={1}>
          <Text bold>{t('Your answers:')}</Text>
          {confirmationDetails.questions.map((q, idx) => {
            const answer = getAnswerForQuestion(idx);
            return (
              <Box key={idx} marginLeft={2}>
                <Text>
                  {q.header}:{' '}
                  {answer ? (
                    <Text color={theme.text.accent}>{answer}</Text>
                  ) : (
                    <Text dimColor>{t('(not answered)')}</Text>
                  )}
                </Text>
              </Box>
            );
          })}
        </Box>

        <Box marginTop={1} marginBottom={1}>
          <Text>{t('Ready to submit your answers?')}</Text>
        </Box>

        {/* Submit/Cancel options */}
        <Box flexDirection="column">
          <Box>
            <Text
              color={
                selectedIndex === 0 ? theme.text.accent : theme.text.primary
              }
              bold={selectedIndex === 0}
            >
              {selectedIndex === 0 ? '❯ ' : '  '}1. {t('Submit answers')}
            </Text>
          </Box>
          <Box>
            <Text
              color={
                selectedIndex === 1 ? theme.text.accent : theme.text.primary
              }
              bold={selectedIndex === 1}
            >
              {selectedIndex === 1 ? '❯ ' : '  '}2. {t('Cancel')}
            </Text>
          </Box>
        </Box>

        <Box marginTop={1}>
          <Text dimColor>
            {t('↑/↓: Navigate | ←/→: Switch tabs | Enter: Select')}
          </Text>
        </Box>
      </Box>
    );
  }

  // Question tab
  // 質問タブ
  // 【補足】(複数質問ならタブ行) → 質問文 → 選択肢一覧（説明文は番号の後ろに揃えて字下げ）→
  // 自由入力の行 → 操作ヘルプ、の順に描画する。`currentQuestion!` の `!` は非 null アサーション
  // （Submit タブでなければ必ず存在するとコンパイラに伝える）。
  // JSX 内の英語コメントの訳: Tabs for multiple questions＝複数質問のときのタブ、Question＝質問文、
  // Options＝選択肢の一覧、Type something option/input＝自由入力の選択肢 / 入力欄、
  // Help text＝操作ヘルプ（複数質問か・複数選択かで文言を切り替える）。
  return (
    <Box flexDirection="column" padding={1}>
      {/* Tabs for multiple questions */}
      {hasMultipleQuestions && (
        <Box marginBottom={1} flexDirection="row" gap={1}>
          {confirmationDetails.questions.map((q, idx) => {
            const isAnswered = getAnswerForQuestion(idx) !== undefined;
            return (
              <Box key={idx}>
                <Text
                  color={
                    idx === currentQuestionIndex
                      ? theme.text.accent
                      : theme.text.primary
                  }
                  bold={idx === currentQuestionIndex}
                  dimColor={idx !== currentQuestionIndex}
                >
                  {idx === currentQuestionIndex ? '▸ ' : '  '}
                  {truncateToWidth(q.header, headerCap)}
                  {isAnswered ? ' ✓' : ''}
                </Text>
              </Box>
            );
          })}
          <Box>
            <Text dimColor> {t('Submit')}</Text>
          </Box>
        </Box>
      )}

      {/* Question */}
      <Box flexDirection="column" marginBottom={1}>
        {!hasMultipleQuestions && (
          <Box marginBottom={1}>
            <Text color={theme.text.accent} bold>
              {currentQuestion!.header}
            </Text>
          </Box>
        )}
        <Text>{currentQuestion!.question}</Text>
      </Box>

      {/* Options */}
      <Box flexDirection="column" marginBottom={1}>
        {currentQuestion!.options.map((opt, index) => {
          const isSelected = selectedIndex === index;
          const isMultiChecked =
            isMultiSelect &&
            (multiSelectedOptions[currentQuestionIndex] ?? []).includes(
              opt.label,
            );
          const isAnswered =
            !isMultiSelect &&
            selectedOptions[currentQuestionIndex] === opt.label;
          const isHighlighted = isSelected || isAnswered || isMultiChecked;
          // Calculate prefix width for description alignment:
          // 2 (cursor) + checkbox (4 if multi) + number + ". " (2)
          // 説明文の位置揃えのために接頭部の幅を計算する:
          // 2（カーソル）+ チェックボックス（複数選択なら 4）+ 番号 + 「. 」(2)
          const prefixWidth =
            2 + (isMultiSelect ? 4 : 0) + String(index + 1).length + 2;
          return (
            <Box key={index} flexDirection="column">
              <Box>
                <Text
                  color={isHighlighted ? theme.text.accent : theme.text.primary}
                  bold={isHighlighted}
                >
                  {isSelected ? '❯ ' : '  '}
                  {isMultiSelect ? (isMultiChecked ? '[✓] ' : '[ ] ') : ''}
                  {index + 1}. {opt.label}
                  {isAnswered ? ' ✓' : ''}
                </Text>
              </Box>
              {opt.description && (
                <Box marginLeft={prefixWidth}>
                  <Text dimColor>{opt.description}</Text>
                </Box>
              )}
            </Box>
          );
        })}

        {/* Type something option/input */}
        <Box flexDirection="column">
          {isCustomInputSelected ? (
            // Inline TextInput replaces the option text
            // 選択中は、選択肢の文言の代わりにインラインの TextInput を表示する
            <Box>
              <Text color={theme.text.accent} bold>
                ❯{' '}
                {isMultiSelect
                  ? customInputChecked[currentQuestionIndex]
                    ? '[✓] '
                    : '[ ] '
                  : ''}
                {currentQuestion!.options.length + 1}.{' '}
              </Text>
              <TextInput
                value={currentCustomInputValue}
                initialCursorOffset={currentCustomInputValue.length}
                // 【補足】onChange では ref を先に同期更新してから state を更新する。複数選択では、入力内容が
                // 変わったときに「空でなければチェック済み」に自動で切り替える。
                onChange={(value: string) => {
                  const oldValue =
                    customInputValuesRef.current[currentQuestionIndex] ??
                    customInputValues[currentQuestionIndex] ??
                    '';
                  customInputValuesRef.current = {
                    ...customInputValuesRef.current,
                    [currentQuestionIndex]: value,
                  };
                  if (isMultiSelect && value !== oldValue) {
                    setCustomInputChecked((prevChecked) => ({
                      ...prevChecked,
                      [currentQuestionIndex]: value.trim().length > 0,
                    }));
                  }
                  setCustomInputValues((prev) => ({
                    ...prev,
                    [currentQuestionIndex]: value,
                  }));
                }}
                onSubmit={handleCustomInputSubmit}
                placeholder={t('Type something...')}
                isActive={isFocused}
                inputWidth={50}
              />
            </Box>
          ) : (
            // Show typed value or placeholder when not selected
            // 選択されていないときは、入力済みの値かプレースホルダーを表示する
            <Box>
              <Text
                color={
                  isCustomInputAnswer ||
                  customInputChecked[currentQuestionIndex]
                    ? theme.text.accent
                    : theme.text.primary
                }
                bold={
                  !!(
                    isCustomInputAnswer ||
                    customInputChecked[currentQuestionIndex]
                  )
                }
                dimColor={
                  !currentCustomInputValue &&
                  !isCustomInputAnswer &&
                  !customInputChecked[currentQuestionIndex]
                }
              >
                {'  '}
                {isMultiSelect
                  ? customInputChecked[currentQuestionIndex]
                    ? '[✓] '
                    : '[ ] '
                  : ''}
                {currentQuestion!.options.length + 1}.{' '}
                {currentCustomInputValue || t('Type something...')}
                {isCustomInputAnswer ? ' ✓' : ''}
              </Text>
            </Box>
          )}
        </Box>
      </Box>

      {/* Help text */}
      <Box flexDirection="column" marginTop={1}>
        <Box>
          <Text dimColor>
            {hasMultipleQuestions
              ? isMultiSelect
                ? t(
                    '↑/↓: Navigate | ←/→: Switch tabs | Space: Toggle | Enter: Confirm | Esc: Cancel',
                  )
                : t(
                    '↑/↓: Navigate | ←/→: Switch tabs | Enter: Select | Esc: Cancel',
                  )
              : isMultiSelect
                ? t(
                    '↑/↓: Navigate | Space: Toggle | Enter: Confirm | Esc: Cancel',
                  )
                : t('↑/↓: Navigate | Enter: Select | Esc: Cancel')}
          </Text>
        </Box>
      </Box>
    </Box>
  );
};
