/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 自動メモリ生成をどの方式で実行するか（戦略）を決める。
// 呼び出し元: core/src/services/autoMemoryExtractionService.ts（ターン完了時の抽出処理）。
// 戦略は 3 種類（判別可能なユニオン型、kind で分岐）:
//   - 'existing': SDK 側が独自にメモリ生成を制御するので、CLI 側は既存の仕組みに任せる
//   - 'fork_full_context': 親会話の全コンテキストを引き継いだフォーク（分岐）エージェントで生成する（現在の既定）
//   - 'independent_model_incremental': 固定モデルの独立エージェントが、前回以降の差分メッセージだけで生成する
// 【注意】現状の resolveAutoMemoryGenerationSelection() は 'independent_model_incremental' を返さないため、
// その経路（independent-model-incremental-agent.ts）は今のところ選択されない。

export type AutoMemoryGenerationSelection =
  | { kind: 'existing' }
  | { kind: 'fork_full_context' }
  | { kind: 'independent_model_incremental'; model: string };

/** Freezes one strategy decision for the lifetime of a CLI session. （1 回の CLI セッションの間、戦略の決定を 1 回に固定する） */
// 【補足】`??=` は「左辺が null/undefined のときだけ代入する」演算子。初回の resolve() の結果をキャッシュし、
// 以後は引数に関わらず同じ値を返す（セッション途中で戦略が切り替わって状態が混ざるのを防ぐ）。
export class AutoMemoryGenerationStrategySession {
  private selection?: AutoMemoryGenerationSelection;

  resolve(sdkControlled: boolean): AutoMemoryGenerationSelection {
    return (this.selection ??= resolveAutoMemoryGenerationSelection(
      sdkControlled,
    ));
  }
}

/**
 * Selects only the execution strategy. Turn Complete enablement and cadence are
 * evaluated by AutoMemoryExtractionService before this function is called.
 *
 * Generation is on by default and runs in the parent context; SDK callers keep
 * their own generation orchestration.
 *
 * 日本語
 * 実行戦略だけを選ぶ。ターン完了（Turn Complete）時に生成するかどうかや、その頻度は、
 * この関数が呼ばれる前に AutoMemoryExtractionService が判定済み。
 *
 * 生成は既定で有効で、親のコンテキスト内で実行される。SDK の呼び出し元は自前の生成制御を維持する。
 */
export function resolveAutoMemoryGenerationSelection(
  sdkControlled: boolean,
): AutoMemoryGenerationSelection {
  if (sdkControlled) return { kind: 'existing' };
  return { kind: 'fork_full_context' };
}
