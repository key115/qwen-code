/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: サブエージェント（subagent）の作成ウィザードと管理ダイアログで共有する型定義。
// - CreationWizardState / WizardAction は reducers.tsx の wizardReducer が扱う状態とアクション。
// - WizardStepProps は create/ 配下の各ステップコンポーネントが受け取る props。
// - MANAGEMENT_STEPS は manage/AgentsManagerDialog.tsx などが使う管理画面のステップ識別子。
// 【補足】`import type` は型だけを取り込む ESM 構文で、コンパイル後の JS には残らない（実行時依存を作らない）。
import type { SubagentLevel, Config } from '@qwen-code/qwen-code-core';

/**
 * State management for the subagent creation wizard.
 *
 * 日本語
 * サブエージェント作成ウィザードの状態。
 */
export interface CreationWizardState {
  /** Current step in the wizard (1-6) （ウィザードの現在のステップ番号。1 始まり） */
  currentStep: number;

  /** Storage location for the subagent （サブエージェント定義の保存先。project / user など） */
  location: SubagentLevel;

  /** Generation method selection （生成方法の選択。'qwen' は LLM 生成、'manual' は手入力） */
  generationMethod: 'qwen' | 'manual';

  /** User's description input for the subagent （ユーザーが入力したサブエージェントの説明） */
  userDescription: string;

  /** LLM-generated system prompt （LLM が生成したシステムプロンプト） */
  generatedSystemPrompt: string;

  /** LLM-generated refined description （LLM が整えた説明文） */
  generatedDescription: string;

  /** Generated subagent name （生成されたサブエージェント名） */
  generatedName: string;

  /** Selected tools for the subagent （サブエージェントに許可するツールの一覧） */
  selectedTools: string[];

  /** Color for runtime display （実行時の表示色。'auto' は色指定なし） */
  color: string;

  /** Whether LLM generation is in progress （LLM 生成中かどうか） */
  isGenerating: boolean;

  /** Validation errors for current step （現在のステップの検証エラー） */
  validationErrors: string[];

  /** Whether the wizard can proceed to next step （次のステップへ進めるかどうか） */
  canProceed: boolean;
}

/**
 * Tool categories for organized selection.
 *
 * 日本語
 * ツール選択画面でツールを分類表示するためのカテゴリ。
 */
export interface ToolCategory {
  id: string;
  name: string;
  tools: string[];
}

/**
 * Predefined color options for subagent display.
 *
 * 日本語
 * サブエージェント表示用にあらかじめ用意された色の選択肢。
 * 【補足】name は保存される色名、value は Ink（ターミナル UI）で描画する実際の色値。
 */
export interface ColorOption {
  id: string;
  name: string;
  value: string;
}

/**
 * Actions that can be dispatched to update wizard state.
 *
 * 日本語
 * ウィザード状態を更新するために dispatch できるアクション。
 * 【補足】`type` プロパティで種類を区別する判別可能ユニオン（discriminated union）。
 * Java の sealed interface + record の組み合わせに近く、switch(action.type) で型が自動的に絞り込まれる。
 */
export type WizardAction =
  | { type: 'SET_STEP'; step: number }
  | { type: 'SET_LOCATION'; location: SubagentLevel }
  | { type: 'SET_GENERATION_METHOD'; method: 'qwen' | 'manual' }
  | { type: 'SET_USER_DESCRIPTION'; description: string }
  | { type: 'SET_GENERATED_NAME'; name: string }
  | { type: 'SET_GENERATED_SYSTEM_PROMPT'; systemPrompt: string }
  | { type: 'SET_GENERATED_DESCRIPTION'; description: string }
  | {
      type: 'SET_GENERATED_CONTENT';
      name: string;
      description: string;
      systemPrompt: string;
    }
  | { type: 'SET_TOOLS'; tools: string[] }
  | { type: 'SET_BACKGROUND_COLOR'; color: string }
  | { type: 'SET_GENERATING'; isGenerating: boolean }
  | { type: 'SET_VALIDATION_ERRORS'; errors: string[] }
  | { type: 'RESET_WIZARD' }
  | { type: 'GO_TO_PREVIOUS_STEP' }
  | { type: 'GO_TO_NEXT_STEP' };

/**
 * Props for wizard step components.
 *
 * 日本語
 * ウィザードの各ステップコンポーネントに渡す props。
 * 【補足】config は Config | null。設定がまだ得られない場合に備えて null を許容している。
 */
export interface WizardStepProps {
  state: CreationWizardState;
  dispatch: (action: WizardAction) => void;
  onNext: () => void;
  onPrevious: () => void;
  onCancel: () => void;
  config: Config | null;
}

/**
 * Result of the wizard completion.
 *
 * 日本語
 * ウィザード完了時の結果（作成するサブエージェントの定義内容）。
 * 【補足】tools は省略可能（`?`）。未指定の場合は【推測】全ツールを継承する扱い。
 */
export interface WizardResult {
  name: string;
  description: string;
  systemPrompt: string;
  location: SubagentLevel;
  tools?: string[];
  color: string;
}

// 【補足】管理ダイアログ（/agents manage）の画面ステップ識別子。`as const` により各値がリテラル型
// （例: 'agent-selection'）として固定され、読み取り専用になる。Java の enum 定数に近い使い方。
export const MANAGEMENT_STEPS = {
  AGENT_SELECTION: 'agent-selection',
  ACTION_SELECTION: 'action-selection',
  AGENT_VIEWER: 'agent-viewer',
  EDIT_OPTIONS: 'edit-options',
  EDIT_TOOLS: 'edit-tools',
  EDIT_COLOR: 'edit-color',
  DELETE_CONFIRMATION: 'delete-confirmation',
} as const;

/**
 * Common props for step navigation.
 *
 * 日本語
 * ステップ間の画面遷移に使う共通 props。
 * 【補足】onNavigateToStep は MANAGEMENT_STEPS の値を受け取って遷移し、onNavigateBack は前の画面に戻る。
 */
export interface StepNavigationProps {
  onNavigateToStep: (step: string) => void;
  onNavigateBack: () => void;
}
