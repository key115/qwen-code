/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: サブエージェント UI 共通のユーティリティ関数群。
// - 色表示判定（shouldShowColor / getColorForDisplay）: manage/AgentsManagerDialog.tsx、
//   manage/AgentViewerStep.tsx、create/CreationSummary.tsx から使われる。
// - 入力のサニタイズ（sanitizeInput）: create/DescriptionInput.tsx から使われる。
// - ステップ構成（getTotalSteps / getStepKind）: reducers.tsx とウィザード本体が、生成方法ごとの
//   ステップ数・各ステップの種別を決めるのに使う。
import { COLOR_OPTIONS, TOTAL_WIZARD_STEPS } from './constants.js';

// 【補足】色が指定されていて 'auto' でないときだけ色を表示する。

export const shouldShowColor = (color?: string): boolean =>
  color !== undefined && color !== 'auto';

// 【補足】色名（例: 'blue'）を COLOR_OPTIONS から引いて実際の表示色値に変換する。
// 未指定・'auto'・該当なしのときは undefined（＝デフォルト色で表示）。`?.` はオプショナルチェーンで、
// find() が undefined を返しても例外にならず undefined を返す（Java の null チェック省略に相当）。
export const getColorForDisplay = (colorName?: string): string | undefined =>
  !colorName || colorName === 'auto'
    ? undefined
    : COLOR_OPTIONS.find((color) => color.name === colorName)?.value;

/**
 * Sanitizes user input by removing dangerous characters and normalizing whitespace.
 *
 * 日本語
 * 危険な文字を取り除き、空白を正規化してユーザー入力を無害化（サニタイズ）する。
 * 【補足】制御文字（タブ \x09・改行 \x0A・CR \x0D 以外）を削除し、連続する空白類を 1 つの半角スペースにまとめる。
 * そのため改行も最終的にスペースに置き換わり、入力は 1 行になる。
 */
export function sanitizeInput(input: string): string {
  return (
    input
      .trim()
      // eslint-disable-next-line no-control-regex
      .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '') // Remove control characters （制御文字を削除）
      .replace(/\s+/g, ' ') // Normalize whitespace （空白を正規化）
  ); // Limit length （長さ制限） 【注意: 実装との差異】実際には長さ制限の処理はない
}

// 【補足】ミリ秒を人間が読みやすい経過時間表記（例: 850ms / 12.3s / 4m 5s / 1h 20m）に整形する。
export function fmtDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
  if (ms < 3600000) {
    const m = Math.floor(ms / 60000);
    const s = Math.floor((ms % 60000) / 1000);
    return `${m}m ${s}s`;
  }
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  return `${h}h ${m}m`;
}

// Dynamic step flow helpers (support manual and guided flows)
// 動的なステップ構成のヘルパー（手動フローと LLM ガイド付きフローの両方に対応）
// 【補足】StepKind は「そのステップで何を入力するか」を表す文字列リテラルのユニオン型。
export type StepKind =
  | 'LOCATION'
  | 'GEN_METHOD'
  | 'LLM_DESC'
  | 'MANUAL_NAME'
  | 'MANUAL_PROMPT'
  | 'MANUAL_DESC'
  | 'TOOLS'
  | 'COLOR'
  | 'FINAL';

// 【補足】総ステップ数。手動フローは名前・プロンプト・説明を個別入力するため 8、
// LLM フロー（'qwen'）は TOTAL_WIZARD_STEPS（constants.ts、6）。
export function getTotalSteps(method: 'qwen' | 'manual'): number {
  return method === 'manual' ? 8 : TOTAL_WIZARD_STEPS;
}

// 【補足】生成方法とステップ番号（1 始まり）からステップ種別を返す。
// 手動: 保存先 → 生成方法 → 名前 → プロンプト → 説明 → ツール → 色 → 確認
// LLM : 保存先 → 生成方法 → 説明入力（LLM で生成）→ ツール → 色 → 確認
// 範囲外の番号は 'FINAL' として扱う。
export function getStepKind(
  method: 'qwen' | 'manual',
  stepNumber: number,
): StepKind {
  if (method === 'manual') {
    switch (stepNumber) {
      case 1:
        return 'LOCATION';
      case 2:
        return 'GEN_METHOD';
      case 3:
        return 'MANUAL_NAME';
      case 4:
        return 'MANUAL_PROMPT';
      case 5:
        return 'MANUAL_DESC';
      case 6:
        return 'TOOLS';
      case 7:
        return 'COLOR';
      case 8:
        return 'FINAL';
      default:
        return 'FINAL';
    }
  }

  switch (stepNumber) {
    case 1:
      return 'LOCATION';
    case 2:
      return 'GEN_METHOD';
    case 3:
      return 'LLM_DESC';
    case 4:
      return 'TOOLS';
    case 5:
      return 'COLOR';
    case 6:
      return 'FINAL';
    default:
      return 'FINAL';
  }
}
