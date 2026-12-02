/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: サブエージェント作成ウィザード（/agents create）の状態遷移を担う
// reducer（useReducer 用の純粋関数）と初期状態を定義する。
// - create/AgentCreationWizard.tsx が useReducer(wizardReducer, initialWizardState) で使用する。
// - 各ステップ画面は dispatch({ type: ... }) でアクションを送り、ここで新しい状態オブジェクトを返す。
// - ステップ番号と「何を入力するステップか」の対応は utils.ts の getStepKind() / getTotalSteps() に依存する
//   （生成方法 'qwen' と 'manual' でステップ数・順序が異なるため）。
// 【補足】reducer は Redux 由来の考え方で、(現在の状態, アクション) → 新しい状態 を返す副作用なしの関数。
// Java でいえば状態を直接書き換えずに毎回イミュータブルなオブジェクトを作り直すイメージ。
import { type CreationWizardState, type WizardAction } from './types.js';
import { WIZARD_STEPS } from './constants.js';
import { getStepKind, getTotalSteps } from './utils.js';

/**
 * Initial state for the creation wizard.
 *
 * 日本語
 * 作成ウィザードの初期状態。
 * 【補足】保存先は 'project'、生成方法は 'qwen'（LLM 生成）、色は 'auto' がデフォルト。
 * RESET_WIZARD アクションでもこの値に戻る。
 */
export const initialWizardState: CreationWizardState = {
  currentStep: WIZARD_STEPS.LOCATION_SELECTION,
  location: 'project',
  generationMethod: 'qwen',
  userDescription: '',
  generatedSystemPrompt: '',
  generatedDescription: '',
  generatedName: '',
  selectedTools: [],
  color: 'auto',
  isGenerating: false,
  validationErrors: [],
  canProceed: false,
};

/**
 * Reducer for managing wizard state transitions.
 *
 * 日本語
 * ウィザードの状態遷移を管理する reducer。
 * 【補足】action.type は判別可能ユニオン（discriminated union、types.ts の WizardAction）なので、
 * 各 case 内では TypeScript が action の型を自動で絞り込み、action.step や action.location に型安全にアクセスできる。
 * `{ ...state, x: y }` はスプレッド構文で、既存状態をコピーして一部だけ上書きした新オブジェクトを作る。
 * 多くのアクションは値の設定と同時に canProceed（「次へ」進めるか）も更新する。
 */
export function wizardReducer(
  state: CreationWizardState,
  action: WizardAction,
): CreationWizardState {
  switch (action.type) {
    case 'SET_STEP':
      // 【補足】指定ステップ番号を 1〜総ステップ数の範囲にクランプ（clamp）し、検証エラーをクリアする。
      return {
        ...state,
        currentStep: Math.max(
          WIZARD_STEPS.LOCATION_SELECTION,
          Math.min(getTotalSteps(state.generationMethod), action.step),
        ),
        validationErrors: [],
      };

    case 'SET_LOCATION':
      return {
        ...state,
        location: action.location,
        canProceed: true,
      };

    case 'SET_GENERATION_METHOD':
      return {
        ...state,
        generationMethod: action.method,
        canProceed: true,
      };

    case 'SET_USER_DESCRIPTION':
      return {
        ...state,
        userDescription: action.description,
        canProceed: action.description.trim().length >= 0,
      };
    // 【補足】`length >= 0` は常に true なので、説明が空でも canProceed は true になる。
    // 【推測】空入力の扱いは DescriptionInput.tsx 側（送信時の検証）に任せているため、ここでは制限していない。

    case 'SET_GENERATED_CONTENT':
      // 【補足】LLM による名前・説明・システムプロンプトの生成が完了したときに一括で反映し、生成中フラグを下ろす。
      return {
        ...state,
        generatedName: action.name,
        generatedDescription: action.description,
        generatedSystemPrompt: action.systemPrompt,
        isGenerating: false,
        canProceed: true,
      };

    case 'SET_GENERATED_NAME':
      return {
        ...state,
        generatedName: action.name,
        canProceed: action.name.trim().length > 0,
      };

    case 'SET_GENERATED_SYSTEM_PROMPT':
      return {
        ...state,
        generatedSystemPrompt: action.systemPrompt,
        canProceed: action.systemPrompt.trim().length > 0,
      };

    case 'SET_GENERATED_DESCRIPTION':
      return {
        ...state,
        generatedDescription: action.description,
        canProceed: action.description.trim().length > 0,
      };

    case 'SET_TOOLS':
      return {
        ...state,
        selectedTools: action.tools,
        canProceed: true,
      };

    case 'SET_BACKGROUND_COLOR':
      return {
        ...state,
        color: action.color,
        canProceed: true,
      };

    case 'SET_GENERATING':
      // 【補足】LLM 生成中は「次へ」進めないよう canProceed を生成中フラグの反転にする。
      return {
        ...state,
        isGenerating: action.isGenerating,
        canProceed: !action.isGenerating,
      };

    case 'SET_VALIDATION_ERRORS':
      return {
        ...state,
        validationErrors: action.errors,
        canProceed: action.errors.length === 0,
      };

    case 'GO_TO_NEXT_STEP':
      // 【補足】canProceed が true かつ最終ステップ未満のときだけ進む。進んだ先のステップについて
      // validateStep() で canProceed を再計算する（例: 手動入力済みの値が既にあればすぐ進める）。
      if (
        state.canProceed &&
        state.currentStep < getTotalSteps(state.generationMethod)
      ) {
        return {
          ...state,
          currentStep: state.currentStep + 1,
          validationErrors: [],
          canProceed: validateStep(state.currentStep + 1, state),
        };
      }
      return state;

    case 'GO_TO_PREVIOUS_STEP':
      // 【補足】最初のステップ（保存先選択）より前には戻らない。
      if (state.currentStep > WIZARD_STEPS.LOCATION_SELECTION) {
        return {
          ...state,
          currentStep: state.currentStep - 1,
          validationErrors: [],
          canProceed: validateStep(state.currentStep - 1, state),
        };
      }
      return state;

    case 'RESET_WIZARD':
      return initialWizardState;

    default:
      return state;
  }
}

/**
 * Validates whether a step can proceed based on current state.
 *
 * 日本語
 * 現在の状態に基づき、指定ステップから先へ進めるかを判定する。
 * 【補足】ステップ番号を getStepKind() で「ステップ種別」に変換してから判定するため、
 * 生成方法（qwen / manual）でステップ番号の意味が変わっても同じロジックで扱える。
 * TOOLS ステップは名前・説明・システムプロンプトの 3 つすべてが揃っていることを要求する。
 */
function validateStep(step: number, state: CreationWizardState): boolean {
  const kind = getStepKind(state.generationMethod, step);
  switch (kind) {
    case 'LOCATION':
    case 'GEN_METHOD':
      return true;
    case 'LLM_DESC':
      return state.userDescription.trim().length >= 0;
    case 'MANUAL_NAME':
      return state.generatedName.trim().length > 0;
    case 'MANUAL_PROMPT':
      return state.generatedSystemPrompt.trim().length > 0;
    case 'MANUAL_DESC':
      return state.generatedDescription.trim().length > 0;
    case 'TOOLS':
      return (
        state.generatedName.length > 0 &&
        state.generatedDescription.length > 0 &&
        state.generatedSystemPrompt.length > 0
      );
    case 'COLOR':
      return true;
    case 'FINAL':
      return state.color.length > 0;
    default:
      return false;
  }
}
