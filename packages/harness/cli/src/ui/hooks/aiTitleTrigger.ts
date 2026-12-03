/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: セッションタイトルを AI に自動生成させる「タイミング（cadence）」を決める純粋関数群。
// - 呼び出し元: packages/harness/cli/src/ui/hooks/useLocalTuiSessionOrchestrator.ts の
//   プロンプト送信処理。送信前に planAiTitleCadenceForTurn() で「このターンでタイトル生成するか」を決め、
//   ターン完了後に commitAiTitleCadenceForTurn() で、成功したターンだけプロンプト数を確定する。
// - 現状は「1 件目の人間のプロンプト」でだけタイトル生成を行う。
// - React に依存しない関数として切り出してあるので、単体テストしやすい。

// 【補足】タイトル生成のオプション。allowOverwriteAiTitle が false なら、既に AI タイトルがあれば上書きしない。
export interface AiTitleCheckOptions {
  allowOverwriteAiTitle?: boolean;
}

// 【補足】送信前に計算する「保留中」の状態。pendingPromptCount はこのターンが成功した場合の
// プロンプト数（数えない場合は null）、aiTitleOptionsForTurn はこのターンでタイトル生成するなら
// そのオプション、しないなら null。
export interface PendingAiTitleCadence {
  pendingPromptCount: number | null;
  aiTitleOptionsForTurn: AiTitleCheckOptions | null;
}

/**
 * Starts local title generation from the first unresolved human prompt.
 * A failed generation resets the committed count so the next meaningful
 * prompt can retry without overwriting a title that already exists.
 */
// まだタイトルに反映されていない最初のユーザープロンプトから、ローカルでのタイトル生成を始める。
// 失敗時は確定済みの件数をリセットし、既存のタイトルを上書きせず、次の有意なプロンプトで再試行できるようにする。
export function getAiTitleCheckOptionsForHumanPromptCount(
  promptCount: number,
): AiTitleCheckOptions | null {
  if (promptCount === 1) {
    return { allowOverwriteAiTitle: false };
  }
  return null;
}

// 【補足】ターン開始時に呼ぶ。数えないプロンプト（スラッシュコマンドなど、呼び出し元が
// countTowardsAiTitleCadence を true にしないもの）は何もしない。数える場合は「現在の数 + 1」を
// 仮のプロンプト数とし、その数でタイトル生成すべきか判定する。
// 例: 現在 0 件 → pendingPromptCount=1 → { allowOverwriteAiTitle: false } でタイトル生成。
export function planAiTitleCadenceForTurn(
  currentPromptCount: number,
  shouldCountTowardsAiTitleCadence: boolean,
): PendingAiTitleCadence {
  if (!shouldCountTowardsAiTitleCadence) {
    return {
      pendingPromptCount: null,
      aiTitleOptionsForTurn: null,
    };
  }

  const pendingPromptCount = currentPromptCount + 1;
  return {
    pendingPromptCount,
    aiTitleOptionsForTurn:
      getAiTitleCheckOptionsForHumanPromptCount(pendingPromptCount),
  };
}

// 【補足】ターン終了時に呼ぶ。成功したターンのときだけ保留中の数を返し、呼び出し元はそれで
// カウンタを更新する。失敗・取り消しのときは null を返し、カウンタは進まない。
// こうすることで、1 件目が失敗しても次のプロンプトが再び「1 件目」として扱われ、タイトル生成を再試行できる。
export function commitAiTitleCadenceForTurn(
  pendingPromptCount: number | null,
  isSuccessfulTurn: boolean,
): number | null {
  if (!isSuccessfulTurn || pendingPromptCount === null) {
    return null;
  }

  return pendingPromptCount;
}
