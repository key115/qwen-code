/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: モデル応答のストリーミング中にツール呼び出しが途切れた場合の後始末用の定数と関数。
//   - TOOL_STREAM_RECOVERY_LIMIT: ツールストリームが途中で切れたときのモデル要求の再試行上限
//     （event-bus/llm/llm-handler.ts、event-bus/conversation/model-settled.ts で使用）
//   - TERMINAL_TOOL_SETTLEMENT_MS: 終了時にツール実行の決着を待つ時間（ミリ秒。tool-executor/streaming/streaming-tool-executor.ts）
//   - buildUndeliveredToolRecords(): 中断で実行器に渡されなかった呼び出しの「穴埋め」記録を作る
//     （event-bus/conversation/presentation.ts で使用）
import type { ModelToolUseBlock } from '../provider/event/modelCompleteEvent.js';
import type { ToolResultBlock } from './tool-result.js';

export const TOOL_STREAM_RECOVERY_LIMIT = 2;
export const TERMINAL_TOOL_SETTLEMENT_MS = 5_000;

// 【補足】未実行のツール呼び出しに対して返すエラー文言（モデルへの tool_result の内容）。
// 前者は「呼び出しが実行器へ渡される前に応答が中断された」、後者は「引数を最後まで受け取る前に
// 中断された」場合で、どちらも「必要なら呼び出し直して」とモデルに伝える。
export const UNDELIVERED_TOOL_NOT_DISPATCHED_RESULT =
  'Error: Tool was not executed because the model response was interrupted before this call was dispatched. Reissue the call if it is still needed.';
export const UNDELIVERED_TOOL_INCOMPLETE_ARGUMENTS_RESULT =
  'Error: Tool was not executed because the model response was interrupted before its arguments were fully received. Reissue the call with complete arguments.';

/**
 * 中断时未投递给执行器的调用：至少要带 id/name，才能在历史里配一条占位
 *
 * 日本語
 * 中断時に実行器へ渡されなかった呼び出し。履歴に占位用の tool_result を対にして置くため、
 * 少なくとも id と name を持っている必要がある。
 * tool_result。
 */
export interface UndeliveredToolCall {
  readonly id: string;
  readonly name: string;
  /** 中断前块已闭合，参数是完整的。 （中断前にブロックが閉じており、引数は完全である） */
  readonly argumentsComplete: boolean;
  /** 仅在参数完整且解成对象时存在。 （引数が完全で、かつオブジェクトとして解析できた場合だけ存在する） */
  readonly input?: Record<string, unknown>;
}

/**
 * History-only records for calls the interrupted response never dispatched.
 * They exist to keep every tool_use paired with a tool_result; they carry
 *
 * 日本語
 * 中断された応答が実行器へ渡さなかった呼び出しのための、履歴専用の記録を作る。
 * すべての tool_use を tool_result と対にしておくために存在する（対になっていないと、次の要求で
 * プロバイダー API がエラーを返すため）。引数は占位用であり、決して実行器に渡してはならない。
 * 【補足】戻り値: toolUses（履歴に入れる tool_use ブロック）と toolResults（is_error: true の結果）。
 * placeholder arguments and must never reach an executor.
 */
export function buildUndeliveredToolRecords(calls: UndeliveredToolCall[]): {
  toolUses: ModelToolUseBlock[];
  toolResults: ToolResultBlock[];
} {
  const toolUses: ModelToolUseBlock[] = [];
  const toolResults: ToolResultBlock[] = [];
  for (const call of calls) {
    toolUses.push({
      type: 'tool_use',
      id: call.id,
      name: call.name,
      input: call.input ?? {},
    });
    toolResults.push({
      type: 'tool_result',
      tool_use_id: call.id,
      is_error: true,
      content: call.argumentsComplete
        ? UNDELIVERED_TOOL_NOT_DISPATCHED_RESULT
        : UNDELIVERED_TOOL_INCOMPLETE_ARGUMENTS_RESULT,
    });
  }
  return { toolUses, toolResults };
}
