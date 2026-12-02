/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// - 手動作成モードの汎用テキスト入力ステップ（名前・システムプロンプト・説明の 3 ステップで共用）。
//   create/AgentCreationWizard.tsx の renderStepContent() から、ステップごとに説明文・高さ・検証関数を変えて使われる。
// - Enter（onSubmit）で検証し、エラーなら state.validationErrors に入れて留まり、問題なければ onNext() で次へ進む。

import { useCallback } from 'react';
import { Box, Text } from 'ink';
import type { WizardStepProps } from '../types.js';
import { theme } from '../../../semantic-colors.js';
import { TextInput } from '../../shared/TextInput.js';

// 【補足】`Pick<T, K>` は型 T から指定したプロパティ K だけを取り出したユーティリティ型。
// ここでは WizardStepProps のうち dispatch / onNext / state だけを継承している。
interface TextEntryStepProps
  extends Pick<WizardStepProps, 'dispatch' | 'onNext' | 'state'> {
  description: string;
  placeholder?: string;
  /**
   * Visual height of the input viewport in rows. Name entry can be 1, others can be larger.
   * （入力表示領域の高さ（行数）。名前入力は 1 行、それ以外はより大きくてよい。）
   */
  height?: number;
  /** Initial text value when the step loads （ステップ読み込み時の初期テキスト） */
  // 【補足】実際には親が state の値（例: state.generatedName）を毎回渡し、onChange で state を更新するため、
  // 「初期値」というより制御コンポーネント（controlled component）の現在値として働く。submit() もこの値を検証する。
  initialText?: string;
  /**
   * Called on every text change to update state.
   * （テキストが変わるたびに呼ばれ、状態を更新する。）
   */
  onChange: (text: string) => void;
  /**
   * Optional validation. Return error message when invalid.
   * （任意の検証関数。不正な場合はエラーメッセージを、正常なら null を返す。）
   */
  validate?: (text: string) => string | null;
}

export function TextEntryStep({
  state,
  dispatch,
  onNext,
  description,
  placeholder,
  height = 1,
  initialText = '',
  onChange,
  validate,
}: TextEntryStepProps) {
  const submit = useCallback(() => {
    const value = initialText ? initialText.trim() : '';
    const error = validate
      ? validate(value)
      : value.length === 0
        ? 'Please enter a value.'
        : null;
    if (error) {
      dispatch({ type: 'SET_VALIDATION_ERRORS', errors: [error] });
      return;
    }
    dispatch({ type: 'SET_VALIDATION_ERRORS', errors: [] });
    onNext();
  }, [dispatch, onNext, validate, initialText]);

  return (
    <Box flexDirection="column" gap={1}>
      {description && (
        <Box>
          <Text color={theme.text.secondary}>{description}</Text>
        </Box>
      )}

      <TextInput
        value={initialText}
        onChange={onChange}
        onSubmit={submit}
        placeholder={placeholder}
        height={height}
        isActive={!state.isGenerating}
        validationErrors={state.validationErrors}
      />
    </Box>
  );
}
