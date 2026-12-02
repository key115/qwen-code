/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// - サブエージェント作成ウィザード（`/agents create`）の全体を統括するコンポーネント。
//   DialogManager.tsx が uiState.isSubagentCreateDialogOpen のときに描画する。
// - 状態は useReducer(wizardReducer)（../reducers.tsx）で一元管理し、各ステップの子コンポーネント
//   （LocationSelector / GenerationMethodSelector / DescriptionInput / TextEntryStep / ToolSelector /
//   ColorSelector / CreationSummary）に dispatch を渡して状態を更新させる（Redux 風の単方向データフロー）。
// - ステップ番号 → 種別の対応は ../utils.ts の getStepKind() が生成方法ごとに決める:
//     Qwen 生成: 1 場所 → 2 生成方法 → 3 説明入力(LLM) → 4 ツール → 5 色 → 6 確認
//     手動作成:  1 場所 → 2 生成方法 → 3 名前 → 4 システムプロンプト → 5 説明 → 6 ツール → 7 色 → 8 確認
// - Esc キーの処理はこのコンポーネントで集中管理する（最初のステップでは中止、それ以外は 1 つ戻る）。

import { useReducer, useCallback, useMemo } from 'react';
import { Box, Text } from 'ink';
import { wizardReducer, initialWizardState } from '../reducers.js';
import { LocationSelector } from './LocationSelector.js';
import { GenerationMethodSelector } from './GenerationMethodSelector.js';
import { DescriptionInput } from './DescriptionInput.js';
import { ToolSelector } from './ToolSelector.js';
import { ColorSelector } from './ColorSelector.js';
import { CreationSummary } from './CreationSummary.js';
import { type WizardStepProps } from '../types.js';
import { WIZARD_STEPS } from '../constants.js';
import { getStepKind } from '../utils.js';
import type { Config } from '@qwen-code/qwen-code-core';
import { theme } from '../../../semantic-colors.js';
import { TextEntryStep } from './TextEntryStep.js';
import { useKeypress } from '../../../hooks/useKeypress.js';
import { t } from '../../../../i18n/index.js';

interface AgentCreationWizardProps {
  onClose: () => void;
  config: Config | null;
}

/**
 * Main orchestrator component for the subagent creation wizard.
 * （サブエージェント作成ウィザードを統括するメインコンポーネント。）
 */
export function AgentCreationWizard({
  onClose,
  config,
}: AgentCreationWizardProps) {
  // 【補足】useReducer は「現在の状態」と「アクションを送る dispatch 関数」を返す。
  // dispatch({ type: ... }) を呼ぶと wizardReducer が新しい状態オブジェクトを返し、再描画される。
  const [state, dispatch] = useReducer(wizardReducer, initialWizardState);

  const handleNext = useCallback(() => {
    dispatch({ type: 'GO_TO_NEXT_STEP' });
  }, []);

  const handlePrevious = useCallback(() => {
    dispatch({ type: 'GO_TO_PREVIOUS_STEP' });
  }, []);

  const handleCancel = useCallback(() => {
    dispatch({ type: 'RESET_WIZARD' });
    onClose();
  }, [onClose]);

  // Centralized ESC key handling for the entire wizard
  // ウィザード全体の Esc キー処理を一か所に集約する。
  useKeypress(
    (key) => {
      if (key.name !== 'escape') {
        return;
      }

      // LLM DescriptionInput handles its own ESC logic when generating
      // LLM で生成中は DescriptionInput 自身が Esc を処理する（生成の中断）。
      const kind = getStepKind(state.generationMethod, state.currentStep);
      if (kind === 'LLM_DESC' && state.isGenerating) {
        return; // Let DescriptionInput handle it （DescriptionInput に処理を任せる）
      }

      if (state.currentStep === WIZARD_STEPS.LOCATION_SELECTION) {
        // On first step, ESC cancels the entire wizard
        // 最初のステップでは、Esc でウィザード全体を中止する。
        handleCancel();
      } else {
        // On other steps, ESC goes back to previous step
        // それ以外のステップでは、Esc で 1 つ前のステップに戻る。
        handlePrevious();
      }
    },
    { isActive: true },
  );

  // 【補足】各ステップコンポーネントに共通で渡す props（WizardStepProps, ../types.ts）。
  // 子は state を読み、dispatch で状態を更新し、onNext/onPrevious/onCancel で画面遷移を要求する。
  const stepProps: WizardStepProps = useMemo(
    () => ({
      state,
      dispatch,
      onNext: handleNext,
      onPrevious: handlePrevious,
      onCancel: handleCancel,
      config,
    }),
    [state, dispatch, handleNext, handlePrevious, handleCancel, config],
  );

  // 【補足】ヘッダー: 現在のステップ種別に応じた「Step N: ～」の見出しを描画する。
  const renderStepHeader = useCallback(() => {
    const getStepHeaderText = () => {
      const kind = getStepKind(state.generationMethod, state.currentStep);
      const n = state.currentStep;
      switch (kind) {
        case 'LOCATION':
          return t('Step {{n}}: Choose Location', { n: n.toString() });
        case 'GEN_METHOD':
          return t('Step {{n}}: Choose Generation Method', { n: n.toString() });
        case 'LLM_DESC':
          return t('Step {{n}}: Describe Your Subagent', { n: n.toString() });
        case 'MANUAL_NAME':
          return t('Step {{n}}: Enter Subagent Name', { n: n.toString() });
        case 'MANUAL_PROMPT':
          return t('Step {{n}}: Enter System Prompt', { n: n.toString() });
        case 'MANUAL_DESC':
          return t('Step {{n}}: Enter Description', { n: n.toString() });
        case 'TOOLS':
          return t('Step {{n}}: Select Tools', { n: n.toString() });
        case 'COLOR':
          return t('Step {{n}}: Choose Background Color', { n: n.toString() });
        case 'FINAL':
          return t('Step {{n}}: Confirm and Save', { n: n.toString() });
        default:
          return t('Unknown Step');
      }
    };

    return (
      <Box>
        <Text bold>{getStepHeaderText()}</Text>
      </Box>
    );
  }, [state.currentStep, state.generationMethod]);

  const renderStepFooter = useCallback(() => {
    const getNavigationInstructions = () => {
      // Special case: During generation in description input step, only show cancel option
      // 特例: 説明入力ステップで生成中は、キャンセル操作だけを表示する。
      const kind = getStepKind(state.generationMethod, state.currentStep);
      if (kind === 'LLM_DESC' && state.isGenerating) {
        return t('Esc to cancel');
      }

      if (getStepKind(state.generationMethod, state.currentStep) === 'FINAL') {
        return t('Press Enter to save, e to save and edit, Esc to go back');
      }

      // Steps that have ↑↓ navigation (RadioButtonSelect components)
      // ↑↓ で選択するステップ（RadioButtonSelect を使うコンポーネント）。
      const kindForNav = getStepKind(state.generationMethod, state.currentStep);
      const hasNavigation =
        kindForNav === 'LOCATION' ||
        kindForNav === 'GEN_METHOD' ||
        kindForNav === 'TOOLS' ||
        kindForNav === 'COLOR';
      const navigationPart = hasNavigation ? t('↑↓ to navigate, ') : '';

      const escAction =
        state.currentStep === WIZARD_STEPS.LOCATION_SELECTION
          ? t('cancel')
          : t('go back');

      return t('Press Enter to continue, {{navigation}}Esc to {{action}}', {
        navigation: navigationPart,
        action: escAction,
      });
    };

    return (
      <Box>
        <Text color={theme.text.secondary}>{getNavigationInstructions()}</Text>
      </Box>
    );
  }, [state.currentStep, state.isGenerating, state.generationMethod]);

  // 【補足】本体: ステップ種別ごとに対応する子コンポーネントを返す。
  // `{...stepProps}` は JSX のスプレッド構文で、オブジェクトの全プロパティを props として展開して渡す。
  // TextEntryStep に異なる key を付けているのは、ステップが変わったときに React に別インスタンスとして
  // 扱わせ、テキスト入力の内部状態を引き継がないようにするため。
  // ToolSelector / ColorSelector は WizardStepProps ではなく専用の props（onSelect）を受け取り、
  // 選択時に dispatch してから handleNext() で次へ進む。
  const renderStepContent = useCallback(() => {
    const kind = getStepKind(state.generationMethod, state.currentStep);
    switch (kind) {
      case 'LOCATION':
        return <LocationSelector {...stepProps} />;
      case 'GEN_METHOD':
        return <GenerationMethodSelector {...stepProps} />;
      case 'LLM_DESC':
        return <DescriptionInput {...stepProps} />;
      case 'MANUAL_NAME':
        return (
          <TextEntryStep
            key="manual-name"
            state={state}
            dispatch={dispatch}
            onNext={handleNext}
            description={t('Enter a clear, unique name for this subagent.')}
            placeholder={t('e.g., Code Reviewer')}
            height={1}
            initialText={state.generatedName}
            onChange={(text) => {
              const value = text; // keep raw, trim later when validating （ここでは生の値を保持し、trim は検証時に行う）
              dispatch({ type: 'SET_GENERATED_NAME', name: value });
            }}
            validate={(text) =>
              text.trim().length === 0 ? t('Name cannot be empty.') : null
            }
          />
        );
      case 'MANUAL_PROMPT':
        return (
          <TextEntryStep
            key="manual-prompt"
            state={state}
            dispatch={dispatch}
            onNext={handleNext}
            description={t(
              "Write the system prompt that defines this subagent's behavior. Be comprehensive for best results.",
            )}
            placeholder={t('e.g., You are an expert code reviewer...')}
            height={10}
            initialText={state.generatedSystemPrompt}
            onChange={(text) => {
              dispatch({
                type: 'SET_GENERATED_SYSTEM_PROMPT',
                systemPrompt: text,
              });
            }}
            validate={(text) =>
              text.trim().length === 0
                ? t('System prompt cannot be empty.')
                : null
            }
          />
        );
      case 'MANUAL_DESC':
        return (
          <TextEntryStep
            key="manual-desc"
            state={state}
            dispatch={dispatch}
            onNext={handleNext}
            description={t(
              'Describe when and how this subagent should be used.',
            )}
            placeholder={t(
              'e.g., Reviews code for best practices and potential bugs.',
            )}
            height={6}
            initialText={state.generatedDescription}
            onChange={(text) => {
              dispatch({
                type: 'SET_GENERATED_DESCRIPTION',
                description: text,
              });
            }}
            validate={(text) =>
              text.trim().length === 0
                ? t('Description cannot be empty.')
                : null
            }
          />
        );
      case 'TOOLS':
        return (
          <ToolSelector
            tools={state.selectedTools}
            onSelect={(tools) => {
              dispatch({ type: 'SET_TOOLS', tools });
              handleNext();
            }}
            config={config}
          />
        );
      case 'COLOR':
        return (
          <ColorSelector
            color={state.color}
            agentName={state.generatedName}
            onSelect={(color) => {
              dispatch({ type: 'SET_BACKGROUND_COLOR', color });
              handleNext();
            }}
          />
        );
      case 'FINAL':
        return <CreationSummary {...stepProps} />;
      default:
        return (
          <Box>
            <Text color={theme.status.error}>
              {t('Invalid step: {{step}}', {
                step: state.currentStep.toString(),
              })}
            </Text>
          </Box>
        );
    }
  }, [stepProps, state, config, handleNext, dispatch]);

  // 【補足】下の JSX 内コメント（Main content wrapped in bounding box）の訳: メインの内容を枠で囲む。
  return (
    <Box flexDirection="column">
      {/* Main content wrapped in bounding box */}
      <Box
        borderStyle="single"
        borderColor={theme.border.default}
        flexDirection="column"
        padding={1}
        width="100%"
        gap={1}
      >
        {renderStepHeader()}
        {renderStepContent()}
        {renderStepFooter()}
      </Box>
    </Box>
  );
}
