/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  ToolResultBlock,
  ToolPermissionDenial,
} from '../../core/tool-result.js';
import type { HookAttachment } from '../../attachments/types.js';
import type { UserMessage } from '../../protocol/transcript/message.js';
import type { ToolSettlement } from '../types.js';
import type { ModelToolUseBlock } from '../../provider/event/modelCompleteEvent.js';
import { createToolResultMessage } from '../../protocol/transcript/conversions.js';
import { attachIsHardFailure } from '../../tools/tool-result-hard-failure.js';
import { REPEATED_TOOL_CALL_TERMINAL_REASON } from './repeated-tool-call.js';
import type { ToolCallResult } from '../tool-executor.js';
import { runLogger } from '../../utils/runLogger.js';
import { randomUUID } from 'node:crypto';

// 【補足】このファイルの役割: 1 回のモデル応答に含まれる全ツール呼び出しの結果を、モデルが出した順序どおりに
// 並べて集約し、ToolExecutionSummary を作る。
// - 呼び出し元: streaming-tool-executor.ts（summarizeToolExecutions / failedToolExecutions）、
//   packages/harness/core/src/event-bus/tool/tool-handler.ts（completeToolExecutions）。
// - 集約結果は event-bus/conversation/tools-settled.ts などで会話履歴への注入、権限拒否の通知、
//   ターン終了判定（terminalReason）、フックによる停止（hookStopAttachment）に使われる。
// 重要な前提: LLM API は「tool_use を出したら対応する tool_result が必ず 1 つずつ返る」ことを要求する。
// 実行されなかった呼び出しにもエラーの tool_result を補うのはそのため（欠けると次の API 呼び出しが失敗する）。

// 【補足】集約処理のオプション。
// - assistantMessageUuid: tool_result メッセージを紐付けるアシスタントメッセージの UUID（無ければ新規生成）。
// - promptId: どのユーザープロンプトに属するかの ID。
// - interrupted: ユーザー中断などでターンが中断されたか（true のときだけ hasUnknownOutcomes を有効にする）。
// - terminalInterruption: モデルのストリーム自体が途中で切れたか（未開始ツールのエラーメッセージが変わる）。
export interface ToolExecutionSummaryOptions {
  assistantMessageUuid?: string;
  promptId: string;
  interrupted?: boolean;
  terminalInterruption?: boolean;
}

/** One model response's tool outcomes, already ordered and aggregated. （1 回のモデル応答に対するツール結果を、順序付け・集約済みでまとめたもの） */
// 【補足】各フィールド:
// - results: ツール呼び出しごとの完全な結果（ToolCallResult）。toolResults / historyMessages はこれから派生。
// - toolResults: API に返す tool_result ブロックの配列。
// - historyMessages: 会話履歴（トランスクリプト）に保存する user ロールのメッセージ。
// - settlements: tool_use_id → 決着状態（completed / not_started / unknown 等）の対応表。
// - permissionDenials: 権限で拒否された呼び出しの一覧（SDK 向け通知に使う）。
// - terminalReason: ターンを終了すべき理由（現状は繰り返し呼び出し拒否のみ）。
// - hookStopAttachment: フックが「続行停止」を指示した場合のアタッチメント。
// - hasUnknownOutcomes: 中断時に「実行されたか不明」な呼び出しがあるか（副作用が残っている可能性の警告用）。
export interface ToolExecutionSummary {
  results: ToolCallResult[];
  toolResults: ToolResultBlock[];
  historyMessages: UserMessage[];
  settlements: Map<string, ToolSettlement>;
  permissionDenials: ToolPermissionDenial[];
  terminalReason?: string;
  hookStopAttachment?: HookAttachment;
  hasUnknownOutcomes: boolean;
}

// 【補足】モデルが出した tool_use ブロック（blocks）の順序を基準に、実際に決着した結果（settled）を並べ直す。
// 結果が無い呼び出しは「開始されなかった」エラー結果で埋める。Map で tool_use_id から結果を引けるようにしている。
export function summarizeToolExecutions(
  blocks: readonly ModelToolUseBlock[],
  settled: readonly ToolCallResult[],
  options: ToolExecutionSummaryOptions,
): ToolExecutionSummary {
  const byToolUseId = new Map(
    settled.map((result) => [result.block.tool_use_id, result]),
  );
  const assistantUuid = options.assistantMessageUuid ?? randomUUID();
  const results = blocks.map(
    (block) =>
      byToolUseId.get(block.id) ??
      notStartedToolResult(
        block.id,
        options.terminalInterruption
          ? 'Error: Tool was not started because the model stream was interrupted.'
          : 'Error: Tool execution was not started because the tool call was not delivered incrementally.',
        assistantUuid,
        options.promptId,
      ),
  );
  return summarizeResults(results, options.interrupted === true);
}

/**
 * Fills in calls the model produced but never dispatched (non-incremental
 * streams), preserving model order.
 *
 * 日本語
 * モデルが生成したが一度もディスパッチ（実行開始）されなかった呼び出しを、モデルの順序を保ったまま補完する。
 * 対象はストリームが逐次（incremental）に tool_use を届けなかったケース。
 * 【補足】結果数がブロック数と同じなら補完不要なのでそのまま返す。
 */
export function completeToolExecutions(
  blocks: readonly ModelToolUseBlock[],
  summary: ToolExecutionSummary,
  options: ToolExecutionSummaryOptions,
): ToolExecutionSummary {
  if (summary.results.length === blocks.length) return summary;
  return summarizeToolExecutions(blocks, summary.results, options);
}

// 【補足】バッチ全体の実行が例外で失敗したときに、全ブロックに同じエラーの tool_result を作る。
// cancelled（中断による失敗）なら toolDenialKind: 'interrupted' を付け、ハード失敗（hard failure）扱いにはしない。
// `'interrupted' as const` はリテラル型として扱わせる指定（string に広がらないようにする）。
export function failedToolExecutions(
  blocks: readonly ModelToolUseBlock[],
  error: unknown,
  cancelled: boolean,
  options: ToolExecutionSummaryOptions,
): ToolExecutionSummary {
  const assistantUuid = options.assistantMessageUuid ?? randomUUID();
  const message = `Error: ${error instanceof Error ? error.message : String(error)}`;
  const results = blocks.map((block) => {
    const resultBlock: ToolResultBlock = {
      type: 'tool_result',
      tool_use_id: block.id,
      content: message,
      is_error: true,
      toolUseResult: attachIsHardFailure(undefined, !cancelled),
      ...(cancelled ? { toolDenialKind: 'interrupted' as const } : {}),
    };
    return {
      block: resultBlock,
      supplementaryMessages: [],
      historyMessage: createToolResultMessage([resultBlock], assistantUuid, {
        promptId: options.promptId,
      }),
      control: { settlement: 'not_started' as const },
    };
  });
  return summarizeResults(results, options.interrupted === true);
}

// 【補足】順序付け済みの結果配列から ToolExecutionSummary の各フィールドを導出する共通処理。
function summarizeResults(
  results: ToolCallResult[],
  interrupted: boolean,
): ToolExecutionSummary {
  const toolResults = results.map((result) => result.block);
  const settlements = new Map(
    results.map((result) => [
      result.block.tool_use_id,
      result.control.settlement,
    ]),
  );
  const permissionDenials = results.flatMap((result) =>
    result.control.permissionDenial ? [result.control.permissionDenial] : [],
  );
  // 【補足】1 件でも繰り返し呼び出し拒否があれば、ターン全体の終了理由とする。
  const terminalReason = results.some(
    (result) =>
      result.control.terminalReason === REPEATED_TOOL_CALL_TERMINAL_REASON,
  )
    ? REPEATED_TOOL_CALL_TERMINAL_REASON
    : undefined;
  const hookStopAttachment = results
    .flatMap((result) => result.control.attachments ?? [])
    .find((attachment) => attachment.type === 'hook_stopped_continuation');
  const hasUnknownOutcomes = results.some(
    (result) => result.control.settlement === 'unknown',
  );

  runLogger.log(
    `[ToolExecutor] Tool execution completed: ${toolResults.length} results`,
  );

  return {
    results,
    toolResults,
    historyMessages: results.map((result) => result.historyMessage),
    settlements,
    permissionDenials,
    terminalReason,
    hookStopAttachment,
    hasUnknownOutcomes: interrupted ? hasUnknownOutcomes : false,
  };
}

// 【補足】未開始ツール用のエラー tool_result を作る。is_error: true でモデルに失敗を伝え、
// attachIsHardFailure(..., true) でハード失敗の印を付ける。settlement は 'not_started'。
function notStartedToolResult(
  toolUseId: string,
  message: string,
  assistantMessageUuid: string,
  promptId: string,
): ToolCallResult {
  const block: ToolResultBlock = {
    type: 'tool_result',
    tool_use_id: toolUseId,
    content: message,
    is_error: true,
    toolUseResult: attachIsHardFailure(undefined, true),
  };
  return {
    block,
    supplementaryMessages: [],
    historyMessage: createToolResultMessage([block], assistantMessageUuid, {
      promptId,
    }),
    control: { settlement: 'not_started' },
  };
}
