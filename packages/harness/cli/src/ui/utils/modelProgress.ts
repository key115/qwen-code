/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ThoughtSummary, I18nService } from '@qwen-code/core';

// 【補足】このファイルの役割: モデル応答中に TUI のステータス欄へ出す「Generating...」
// 「Thinking...」の文言を決める。LoadingIndicator.tsx・StatusRow.tsx・AppContainer.tsx から使われる。
// 【補足】`as const` を付けると値が readonly のリテラル型になり、書き換え不可の定数表として扱える。

export const MODEL_PROGRESS_LABEL = {
  generating: 'Generating...',
  thinking: 'Thinking...',
} as const;

/**
 * Maps the current model stream to the fixed progress phase shown in the TUI.
 * Thought contents remain in history and are never used as status copy.
 */
// 現在のモデルのストリームを、TUI に表示する固定の進捗段階に対応付ける。
// 思考の本文は履歴に残し、ステータスの文言には一切使わない。
export function getModelProgressLabel(
  thought: ThoughtSummary | null,
  get: I18nService['get'],
): string {
  // 【補足】思考サマリーに件名か説明のどちらかが空白以外で入っていれば「思考中」とみなす。
  // 表示文言は i18n の get() で現在の言語に翻訳したものを返す。
  const hasActiveReasoning = Boolean(
    thought && (thought.subject.trim() || thought.description.trim()),
  );
  return get(
    hasActiveReasoning ? 'status.model.thinking' : 'status.model.generating',
  );
}

// 【補足】ある文字列が上記の進捗ラベル（英語の既定文言、または翻訳後の文言）かどうかを判定する。
// LoadingIndicator.tsx で、表示しようとしているテキストが汎用の進捗ラベルなのか、
// ツール名などの具体的な状態なのかを見分けるのに使う。言語切替後も判定できるよう両方と比較している。
export function isModelProgressLabel(
  value: string | undefined,
  get: I18nService['get'],
): boolean {
  return (
    value === MODEL_PROGRESS_LABEL.generating ||
    value === MODEL_PROGRESS_LABEL.thinking ||
    value === get('status.model.generating') ||
    value === get('status.model.thinking')
  );
}
