/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `enter_plan_mode` ツール（plan モードに入る）を「実行の境界」として扱う
// ためのポリシー関数群。モデルが 1 ターンで複数のツール呼び出しを並べたとき、enter_plan_mode より
// 後ろの呼び出しは、承認モードが plan に変わった後の状態を観測してから次のターンで行うべきなので、
// スキップさせる（スキップ時にモデルへ返すメッセージが PLAN_MODE_ENTRY_SIBLING_SKIP_MESSAGE）。
// 主な呼び出し元: ./coreToolScheduler.ts、./agent-loop.ts、packages/cli/src/nonInteractiveCli.ts、
// packages/cli/src/ui/hooks/use-llm-stream.ts、packages/cli/src/acp-integration/session/Session.ts、
// tools/tool-response-finalizer.ts（getPlanModeLifecyclePrefix）。
import { ToolNames } from '../tools/tool-names.js';
import { getPlanModeSystemReminder } from './prompts.js';

export const PLAN_MODE_ENTRY_SIBLING_SKIP_MESSAGE =
  'Tool call skipped because enter_plan_mode is an execution boundary. Retry it in the next model turn after observing the resulting approval mode.';

const PLAN_MODE_LIFECYCLE_REMINDERS = [
  getPlanModeSystemReminder(false),
  getPlanModeSystemReminder(true),
];

// 【補足】enter_plan_mode ツールの出力が plan モードのシステムリマインダー（prompts.ts の
// getPlanModeSystemReminder() の 2 種類の文面）で始まっていれば、その先頭部分（リマインダー本体、
// または「リマインダー + 空行」）を返す。tool-response-finalizer.ts はこの部分を「保護すべき接頭辞」
// として扱い、ツール出力のサイズ予算による切り詰めの対象から外す（plan モードの指示が欠けないように）。
export function getPlanModeLifecyclePrefix(
  toolName: string | undefined,
  output: string,
): string | undefined {
  if (toolName !== ToolNames.ENTER_PLAN_MODE) return undefined;

  for (const reminder of PLAN_MODE_LIFECYCLE_REMINDERS) {
    if (output === reminder) return reminder;
    const prefix = `${reminder}\n\n`;
    if (output.startsWith(prefix)) return prefix;
  }
  return undefined;
}

// 【補足】1 ターン分のツール呼び出し名の配列から、enter_plan_mode の位置（最初の出現）を返す。
// 呼び出しが 1 件以下なら境界は不要なので undefined。呼び出し側は、この index より後ろの呼び出しを
// PLAN_MODE_ENTRY_SIBLING_SKIP_MESSAGE でスキップする。
// `ReadonlyArray<string | undefined>` は要素の変更を禁止した配列型（Java の unmodifiableList に近い）。
export function findPlanModeEntryBatchBoundaryIndex(
  toolNames: ReadonlyArray<string | undefined>,
): number | undefined {
  if (toolNames.length <= 1) return undefined;

  const index = toolNames.indexOf(ToolNames.ENTER_PLAN_MODE);
  return index === -1 ? undefined : index;
}
