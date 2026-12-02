/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Constants for the subagent creation wizard.
 *
 * 日本語
 * サブエージェント作成ウィザードで使う定数。
 * 【補足】このファイルの役割:
 * - `/agents create` で開く AgentCreationWizard（create/AgentCreationWizard.tsx）の
 *   ステップ番号と、サブエージェントの表示色の選択肢を定義する。
 * - WIZARD_STEPS は create/AgentCreationWizard.tsx と reducers.tsx で、
 *   TOTAL_WIZARD_STEPS と COLOR_OPTIONS は utils.ts と create/ColorSelector.tsx で参照される。
 */

// Wizard step numbers
// ウィザードのステップ番号。
// 【補足】`as const` を付けると各プロパティが readonly かつリテラル型（例: 1 そのもの）になり、
// Java の `static final` 定数群に近い扱いになる。
export const WIZARD_STEPS = {
  LOCATION_SELECTION: 1,
  GENERATION_METHOD: 2,
  DESCRIPTION_INPUT: 3,
  TOOL_SELECTION: 4,
  COLOR_SELECTION: 5,
  FINAL_CONFIRMATION: 6,
} as const;

// Total number of wizard steps
// ウィザードの総ステップ数。
// 【補足】utils.ts の getTotalSteps() では、手動作成（manual）の場合は 8 を返し、この値は Qwen 生成時に使われる。
export const TOTAL_WIZARD_STEPS = 6;

// Step names for display
// 表示用のステップ名。
// 【補足】`[WIZARD_STEPS.X]: ...` は計算されたプロパティ名（computed property）で、定数の値をキーにする書き方。
// 【推測】現在このファイル外からの参照は見当たらない（ステップ名の表示は AgentCreationWizard 内で個別に行っている）。
export const STEP_NAMES: Record<number, string> = {
  [WIZARD_STEPS.LOCATION_SELECTION]: 'Location Selection',
  [WIZARD_STEPS.GENERATION_METHOD]: 'Generation Method',
  [WIZARD_STEPS.DESCRIPTION_INPUT]: 'Description Input',
  [WIZARD_STEPS.TOOL_SELECTION]: 'Tool Selection',
  [WIZARD_STEPS.COLOR_SELECTION]: 'Color Selection',
  [WIZARD_STEPS.FINAL_CONFIRMATION]: 'Final Confirmation',
};

// Color options for subagent display
// サブエージェント表示用の色の選択肢。
// 【補足】'auto' は特別な値で、実際の色は実行時に自動で割り当てられる。その他は 16 進カラーコード。
// utils.ts の色名 → 値の変換（COLOR_OPTIONS.find(...)）にも使われる。
export const COLOR_OPTIONS = [
  {
    id: 'auto',
    name: 'Automatic Color',
    value: 'auto',
  },
  {
    id: 'blue',
    name: 'Blue',
    value: '#3b82f6',
  },
  {
    id: 'green',
    name: 'Green',
    value: '#10b981',
  },
  {
    id: 'purple',
    name: 'Purple',
    value: '#8b5cf6',
  },
  {
    id: 'orange',
    name: 'Orange',
    value: '#f59e0b',
  },
  {
    id: 'red',
    name: 'Red',
    value: '#ef4444',
  },
  {
    id: 'cyan',
    name: 'Cyan',
    value: '#06b6d4',
  },
];
