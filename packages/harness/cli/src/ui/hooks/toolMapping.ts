/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  type ToolCall,
  runLogger,
  CoreToolCallStatus,
  isCodeModeDisplay,
  Kind,
  type SubagentActivityItem,
} from '@qwen-code/core';
import {
  type HistoryItemToolGroup,
  type IndividualToolCallDisplay,
} from '../types.js';
import {
  projectToolCallDisplay,
  type ToolResultDisplaySource,
} from '../utils/toolDisplayProjection.js';

// 【補足】このファイルの役割: core のツールスケジューラーが管理する ToolCall（ツール呼び出し 1 件の状態）を、
// 画面の履歴に表示する「ツールグループ」項目（HistoryItemToolGroup）へ変換する。
// - 呼び出し元: packages/harness/cli/src/ui/hooks/useRuntimeProjection.ts（実行中・完了したツールを履歴に出すとき）。
// - 実際の表示用フィールドの組み立ては ../utils/toolDisplayProjection.ts の projectToolCallDisplay() に任せ、
//   ここでは状態（status）ごとに必要な情報（結果・承認待ちの詳細・実行中の出力や進捗）を取り出して渡すだけ。

// 【補足】戻り値の型 `call is ...` は型ガード（type predicate）。true を返した後の呼び出し側では、
// call が subagentHistory を持つ型として扱える（Java の instanceof 後の自動キャストに近い）。
function hasSubagentHistory(
  call: ToolCall,
): call is ToolCall & { subagentHistory: SubagentActivityItem[] } {
  return 'subagentHistory' in call && call.subagentHistory !== undefined;
}

/**
 * For background-style tools, prefer the live TUI resultDisplay over the
 * persisted toolUseResult so launch templates render correctly.
 */
// バックグラウンド型のツールでは、起動時のテンプレートが正しく描画されるよう、保存済みの toolUseResult よりも TUI の現在の resultDisplay を優先する。
function resolvePreferredDisplayResult(call: ToolCall): unknown | undefined {
  if (
    'response' in call &&
    (call.tool?.kind === Kind.Agent ||
      call.tool?.kind === Kind.Workflow ||
      isCodeModeDisplay(call.response.resultDisplay)) &&
    call.response.resultDisplay !== undefined
  ) {
    return call.response.resultDisplay;
  }
  return 'response' in call ? call.response.toolUseResult : undefined;
}

/**
 * Transforms `ToolCall` objects into `HistoryItemToolGroup` objects for UI
 * display. This is a pure projection layer and does not track interaction
 * state.
 */
// UI 表示用に ToolCall オブジェクトを HistoryItemToolGroup オブジェクトに変換する。
// この層はデータの変換だけを行い、操作の状態は追跡しない。
export function mapToDisplay(
  toolOrTools: ToolCall[] | ToolCall,
  options: {
    borderTop?: boolean;
    borderBottom?: boolean;
    borderColor?: string;
    borderDimColor?: boolean;
  } = {},
): HistoryItemToolGroup {
  // 【補足】単体でも配列でも受け取れるよう、まず配列に正規化する。
  const toolCalls = Array.isArray(toolOrTools) ? toolOrTools : [toolOrTools];
  const { borderTop, borderBottom, borderColor, borderDimColor } = options;

  const toolDisplays = toolCalls.map((call): IndividualToolCallDisplay => {
    let renderOutputAsMarkdown = false;

    if (call.status === CoreToolCallStatus.Error) {
      renderOutputAsMarkdown = false;
    } else {
      renderOutputAsMarkdown = call.tool?.isOutputMarkdown ?? false;
    }

    let toolResult: ToolResultDisplaySource | undefined;
    let liveOutput;
    let confirmationDetails;
    let executionId: number | undefined = undefined;
    let correlationId: string | undefined = undefined;
    let progressMessage: string | undefined = undefined;
    let progress: number | undefined = undefined;
    let progressTotal: number | undefined = undefined;

    // 【補足】status ごとに取り出す情報が違う。ToolCall は status で判別するユニオン型なので、各 case の中では
    // その状態にだけ存在するプロパティ（response、liveOutput、pid など）に安全にアクセスできる。
    switch (call.status) {
      case CoreToolCallStatus.Success:
        toolResult = {
          isError: call.response.isError === true,
          toolUseResult: resolvePreferredDisplayResult(call),
          outputFile: call.response.outputFile,
        };
        break;
      case CoreToolCallStatus.Error:
      case CoreToolCallStatus.Cancelled:
        toolResult = {
          isError: call.status === CoreToolCallStatus.Error,
          toolUseResult:
            resolvePreferredDisplayResult(call) ?? call.response.data,
          outputFile: call.response.outputFile,
          content:
            call.status === CoreToolCallStatus.Error && 'tool' in call
              ? call.response.error?.message
              : undefined,
        };
        break;
      case CoreToolCallStatus.AwaitingApproval:
        correlationId = call.correlationId;
        // Pass through details. Context handles dispatch (callback vs bus).
        // 詳細をそのまま渡す。
        // コールバックとバスのどちらに振り分けるかはコンテキストが扱う。
        confirmationDetails = call.confirmationDetails;
        break;
      case CoreToolCallStatus.Executing:
        liveOutput = call.liveOutput;
        executionId = call.pid;
        progressMessage = call.progressMessage;
        progress = call.progress;
        progressTotal = call.progressTotal;
        break;
      case CoreToolCallStatus.Scheduled:
      case CoreToolCallStatus.Validating:
        break;
      // 【補足】網羅性チェック（exhaustiveness check）。すべての status を case で扱っていれば call は never 型になる。
      // 新しい status が追加されて case が漏れると、ここでコンパイルエラーになって気付ける。
      default: {
        const exhaustiveCheck: never = call;
        runLogger.warn(
          `Unhandled tool call status in mapper: ${
            (exhaustiveCheck as ToolCall).status
          }`,
        );
        break;
      }
    }

    return projectToolCallDisplay({
      toolUse: {
        id: call.request.callId,
        name: call.request.name,
        mcpInfo: call.request.mcpInfo,
        input: call.request.args ?? {},
        parentCallId: call.request.parentCallId,
        originalRequestName: call.request.originalRequestName,
      },
      toolResult,
      runtime: {
        status: call.status,
        renderOutputAsMarkdown,
        kind: call.tool?.kind,
        confirmationDetails,
        liveOutput,
        startedAt:
          call.status === CoreToolCallStatus.Executing
            ? call.executionStartedAt
            : undefined,
        executionId,
        correlationId,
        planModeActive: call.planModeActive,
        progressMessage,
        progress,
        progressTotal,
        subagentHistory: hasSubagentHistory(call)
          ? call.subagentHistory
          : undefined,
      },
    });
  });

  return {
    type: 'tool_group',
    tools: toolDisplays,
    borderTop,
    borderBottom,
    borderColor,
    borderDimColor,
  };
}
