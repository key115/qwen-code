/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  buildWorkflowSizeGuidelineChangeNotice,
  type WorkflowSizeGuidelineSetting,
} from '@qwen-code/qwen-code-core/agents/runtime/workflow-size.js';

/**
 * The one-shot reminder for a size guideline the user changed since the model
 * was last told, or `null` when the size is the same.
 *
 * The Workflow tool description is built once, at startup, and keeps stating
 * the guideline it was built with. A change made in /settings mid-session would
 * otherwise reach the runtime thresholds but never the model, which would go on
 * sizing workflows to the old value. Only the size matters: choosing "medium"
 * explicitly when "medium" was the default changes nothing the model acts on.
 *
 * 日本語
 * 前回モデルに伝えた後にユーザーが変更したサイズ目安（size guideline）について、1 回限りのリマインダーを返す。
 * サイズが同じなら `null` を返す。
 *
 * Workflow ツールの説明文は起動時に 1 回だけ組み立てられ、そのときの目安を言い続ける。
 * セッション途中に /settings で変更しても、そのままではランタイムの閾値には反映されるがモデルには伝わらず、
 * モデルは古い値に合わせてワークフローの規模を決め続けてしまう。比較するのはサイズだけ:
 * 既定値が "medium" のときに明示的に "medium" を選んでも、モデルの振る舞いに関わる変化はない。
 *
 * 【補足】このファイルの役割: ユーザー入力の先頭に付ける `<system-reminder>` ブロックの生成。
 * 呼び出し元は ui/AppContainer.tsx の送信処理で、戻り値が null でなければユーザープロンプトの前に連結され、
 * AppContainer 側は呼び出し後に「伝達済みの値」（announcedWorkflowSizeGuidelineRef）を現在値に更新し、
 * 通知を付けた場合は config.setWorkflowSizeGuideline() にも新しいサイズ（既定値なら undefined）を設定する。
 * announced = 前回モデルに伝えた設定、current = 現在の設定値。通知本文は core の
 * agents/runtime/workflow-size.ts の buildWorkflowSizeGuidelineChangeNotice() が作る。
 */
export function buildWorkflowSizeGuidelineChangePrefix(
  announced: WorkflowSizeGuidelineSetting,
  current: WorkflowSizeGuidelineSetting,
): string | null {
  if (announced.size === current.size) return null;
  return `<system-reminder>\n${buildWorkflowSizeGuidelineChangeNotice(current)}\n</system-reminder>\n\n`;
}
