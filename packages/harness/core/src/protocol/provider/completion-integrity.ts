/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ModelMessage } from '../../provider/event/modelCompleteEvent.js';

// 【補足】このファイルの役割: モデル応答の「完了状態の整合性」をチェックする判定関数を置く。
// 現状は「ツール呼び出しで止まったのにツール呼び出しが無い」壊れた応答の検出のみ。

/**
 * A provider signalled that the model chose to call a tool, but the response
 * contains no structured tool-use block.
 *
 * Keep this predicate provider-agnostic: native and custom-provider
 * transports both converge on ModelMessage before the agent loop.
 *
 * 日本語
 * プロバイダーは「モデルがツール呼び出しを選んだ」と通知したのに、レスポンスに構造化された
 * tool-use ブロックが含まれていない状態を検出する。
 *
 * この判定はプロバイダー非依存に保つこと: ネイティブのトランスポートもカスタムプロバイダーの
 * トランスポートも、エージェントループに入る前に ModelMessage に収束するため。
 *
 * 【補足】stopReason が 'tool_use'（ツール呼び出しで停止）なのにツール呼び出しブロックが無いのは、
 * モデルがツール呼び出しを壊れた形式（例: 本文テキストに書いてしまった）で出力したケース。
 * 実行すべきツールが無いのにツール結果を待つ状態になりうるため、それを見分けるための判定。
 * なお現時点（このブランチ）では本番コードからの呼び出しは無く、completion-integrity.test.ts のみが使っている。
 * Pick<T, K> は型 T からプロパティ K だけを取り出した型。
 */
export function isMalformedToolUseCompletion(
  message: Pick<ModelMessage, 'stopReason' | 'blocks'>,
): boolean {
  return (
    message.stopReason === 'tool_use' &&
    !message.blocks.some((block) => block.type === 'tool_use')
  );
}
