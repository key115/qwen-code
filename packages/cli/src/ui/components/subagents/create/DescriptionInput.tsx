/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// - 作成ウィザード（Qwen 生成モード）のステップ 3。ユーザーが自然言語でサブエージェントの説明を入力し、
//   Enter で LLM に名前・説明・システムプロンプトを生成させる。
// - 生成処理は packages/core/src/utils/subagentGenerator.ts の subagentGenerator() が担う（LLM 呼び出し）。
//   成功すると SET_GENERATED_CONTENT を dispatch して次のステップ（ツール選択）へ進む。
// - 生成中は Esc で中断できる。中断は AbortController（中断シグナル AbortSignal の発行元）で行い、
//   アンマウント時にも進行中の生成を中断する。
// - create/AgentCreationWizard.tsx の renderStepContent() で LLM_DESC ステップのときに描画される。

import { useCallback, useEffect, useRef } from 'react';
import { Box, Text } from 'ink';
import Spinner from 'ink-spinner';
import type { WizardStepProps, WizardAction } from '../types.js';
import { sanitizeInput } from '../utils.js';
import { type Config, subagentGenerator } from '@qwen-code/qwen-code-core';
import { useKeypress, type Key } from '../../../hooks/useKeypress.js';
import { keyMatchers, Command } from '../../../keyMatchers.js';
import { theme } from '../../../semantic-colors.js';
import { TextInput } from '../../shared/TextInput.js';
import { t } from '../../../../i18n/index.js';

/**
 * Step 3: Description input with LLM generation.
 * （ステップ 3: LLM による生成を伴う説明入力。）
 */
export function DescriptionInput({
  state,
  dispatch,
  onNext,
  config,
}: WizardStepProps) {
  // 【補足】進行中の生成の AbortController を保持する。useRef は再描画をまたいで値を保持するが、
  // 値を変えても再描画を起こさない（インスタンスフィールドに近い）。生成中でなければ null。
  const abortControllerRef = useRef<AbortController | null>(null);

  // 【補足】依存配列が空なので、返している関数はアンマウント時に 1 回だけ実行されるクリーンアップ。
  // ダイアログが閉じられたら進行中の LLM 生成を中断する。`?.` はオプショナルチェーンで、null なら何もしない。
  useEffect(
    () => () => {
      abortControllerRef.current?.abort();
    },
    [],
  );

  // 【補足】入力のたびに制御文字の除去・空白の正規化（../utils.ts の sanitizeInput()）をしてから状態に保存する。
  const handleTextChange = useCallback(
    (text: string) => {
      const sanitized = sanitizeInput(text);
      dispatch({
        type: 'SET_USER_DESCRIPTION',
        description: sanitized,
      });
    },
    [dispatch],
  );

  // TextInput will manage its own buffer; we just pass value and handlers
  // TextInput は自前で入力バッファを管理する。ここでは値とハンドラを渡すだけ。

  // 【補足】LLM 生成の本体。新しい AbortController を作って ref に保存し、そのシグナルを subagentGenerator() に渡す。
  // finally で ref を null に戻すため、生成が終わった後の Esc は何もしない。
  const handleGenerate = useCallback(
    async (
      userDescription: string,
      dispatch: (action: WizardAction) => void,
      config: Config,
    ): Promise<void> => {
      const abortController = new AbortController();
      abortControllerRef.current = abortController;

      try {
        const generated = await subagentGenerator(
          userDescription,
          config,
          abortController.signal,
        );

        // Only dispatch if not aborted
        // 中断されていない場合だけ dispatch する（Esc で中断した後に結果が返ってきても無視する）。
        if (!abortController.signal.aborted) {
          dispatch({
            type: 'SET_GENERATED_CONTENT',
            name: generated.name,
            description: generated.description,
            systemPrompt: generated.systemPrompt,
          });
          onNext();
        }
      } finally {
        abortControllerRef.current = null;
      }
    },
    [onNext],
  );

  // 【補足】Enter で呼ばれる送信処理:
  //   1. 進めない状態・生成中・空入力なら何もしない
  //   2. SET_GENERATING で生成中フラグを立てる（スピナー表示、TextInput を隠す）
  //   3. handleGenerate() を await し、成功時はそちらで次ステップへ進む
  //   4. 失敗時は生成中フラグを戻し、中断（AbortError）以外ならエラーメッセージを検証エラーとして表示
  const handleSubmit = useCallback(async () => {
    if (!state.canProceed || state.isGenerating) {
      return;
    }

    const inputValue = state.userDescription.trim();
    if (!inputValue) {
      return;
    }

    // Start LLM generation
    // LLM による生成を開始する。
    dispatch({ type: 'SET_GENERATING', isGenerating: true });

    try {
      if (!config) {
        throw new Error('Configuration not available');
      }

      // Use real LLM integration
      // 実際の LLM 連携を使う。
      await handleGenerate(inputValue, dispatch, config);
    } catch (error) {
      dispatch({ type: 'SET_GENERATING', isGenerating: false });

      // Don't show error if it was cancelled by user
      // ユーザーがキャンセルした場合はエラーを表示しない。
      if (error instanceof Error && error.name === 'AbortError') {
        return;
      }

      dispatch({
        type: 'SET_VALIDATION_ERRORS',
        errors: [
          t('Failed to generate subagent: {{error}}', {
            error: error instanceof Error ? error.message : 'Unknown error',
          }),
        ],
      });
    }
  }, [
    state.canProceed,
    state.isGenerating,
    state.userDescription,
    dispatch,
    config,
    handleGenerate,
  ]);

  // Handle keyboard input during generation
  // 生成中のキーボード入力を処理する。
  const handleGenerationKeypress = useCallback(
    (key: Key) => {
      if (keyMatchers[Command.ESCAPE](key)) {
        if (abortControllerRef.current) {
          // Cancel the ongoing generation
          // 進行中の生成を中断する。
          abortControllerRef.current.abort();
          dispatch({ type: 'SET_GENERATING', isGenerating: false });
        }
      }
    },
    [dispatch],
  );

  // Use separate keypress handlers for different states
  // 状態ごとに別のキー入力ハンドラを使う（このハンドラは生成中だけ有効。
  // 生成中は親の AgentCreationWizard が Esc を処理せず、ここに任せる）。
  useKeypress(handleGenerationKeypress, {
    isActive: state.isGenerating,
  });

  const placeholder = t(
    'e.g., Expert code reviewer that reviews code based on best practices...',
  );

  return (
    <Box flexDirection="column" gap={1}>
      <Box>
        <Text color={theme.text.secondary}>
          {t(
            'Describe what this subagent should do and when it should be used. (Be comprehensive for best results)',
          )}
        </Text>
      </Box>

      {state.isGenerating ? (
        <Box>
          <Box marginRight={1}>
            <Spinner />
          </Box>
          <Text color={theme.text.accent}>
            {t('Generating subagent configuration...')}
          </Text>
        </Box>
      ) : (
        <TextInput
          value={state.userDescription || ''}
          onChange={handleTextChange}
          onSubmit={handleSubmit}
          placeholder={placeholder}
          height={10}
          isActive={!state.isGenerating}
          validationErrors={state.validationErrors}
        />
      )}
    </Box>
  );
}
