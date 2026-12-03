/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  CODE_MODE_RESULT_TYPE,
  CODE_MODE_TOOL_NAME,
  CODE_MODE_WAIT_TOOL_NAME,
  type CodeModeDisplay,
  codeModeChildStatus,
  codeModeSummary,
  CoreToolCallStatus,
  isCodeModeDisplay,
  isCodeModeDisplayStatus,
  getToolUseDisplayMetadata,
  Kind,
  EDIT_TOOL_NAME,
  ENTER_PLAN_MODE_TOOL_NAME,
  EXIT_PLAN_MODE_TOOL_NAME,
  GLOB_TOOL_NAME,
  GREP_TOOL_NAME,
  NOTEBOOK_EDIT_TOOL_NAME,
  READ_FILE_TOOL_NAME,
  type McpInfo,
  type SerializableConfirmationDetails,
  type SubagentActivityItem,
  type FileDiff,
  type Todo,
  type TodoList,
  ASK_USER_TOOL_NAME,
  AGENT_TOOL_NAME,
  SHELL_TOOL_NAME,
  POWERSHELL_TOOL_NAME,
  TASK_STOP_TOOL_NAME,
  SKILL_TOOL_NAME,
  type ToolLiveOutput,
  type ToolResultDisplayContent,
  type ToolResultDisplay,
  WEB_FETCH_TOOL_NAME,
  WEB_SEARCH_TOOL_NAME,
  WRITE_FILE_TOOL_NAME,
  WRITE_TODOS_TOOL_NAME,
  IMAGE_GEN_TOOL_NAME,
  IMAGE_SEARCH_TOOL_NAME,
  VIDEO_GEN_TOOL_NAME,
  VIDEO_GEN_RETRIEVE_TOOL_NAME,
  isVideoGenResult,
  WORKFLOW_TOOL_NAME,
  WORKFLOW_LAUNCH_DISPLAY,
  BASH_PTY_TOOL_NAMES,
  isFileDiff,
  isCompactFileToolResult,
  isEnterPlanModeResult,
  isExitPlanModeResult,
  isFileEditResult,
  isFileWriteResult,
  isFileReadResult,
  isGlobResult,
  isGrepResult,
  isImageGenResult,
  isMcpToolName,
  isImageSearchResult,
  isPayloadResult,
  isRecord,
  isSkillResult,
  isSubagentProgress,
  isTodoWriteResult,
  isToolStatusResult,
  isAgentToolCompletionResult,
  isWebFetchResult,
  isWebSearchResult,
  isShellLiveOutput,
  formatShellTerminationReason,
  normalizeToolInput,
  ToolErrorType,
} from '@qwen-code/core';
import type { IndividualToolCallDisplay } from '../types.js';
import * as Diff from 'diff';
import {
  isAgentBackgroundLaunchDisplay,
  isAgentTeammateSpawnDisplay,
} from './agentToolResultDisplay.js';

// 【補足】このファイルの役割: ツール呼び出し（LLM が「このツールをこの引数で実行して」と要求したもの）と
// その実行結果を、TUI の履歴に表示する 1 行分のデータ（IndividualToolCallDisplay）へ「投影（projection）」する。
// 入力は 3 種類の情報源:
// - toolUse: 呼び出し側の情報（ツール名・引数・ID）
// - toolResult: 結果（記録用の生の content と、表示用の構造化データ toolUseResult）
// - runtime: 実行中にだけ分かる状態（実行ステータス、ライブ出力、確認ダイアログ情報など）
// 実行中のセッション（ui/hooks/toolMapping.ts、ui/hooks/useRuntimeProjection.ts、
// ui/session/cliSessionBridge.ts）と、保存済み記録からの再開（utils/sessionUtils.ts、
// utils/subagentResume.ts）の両方から使われ、どちらでも同じ見た目になるよう表示ロジックを一本化している。
// toolUseResult は unknown 型で届くため、core の型ガード関数（isFileReadResult 等）で形を確かめてから
// ツールごとの要約文字列や差分（diff）表示に変換する。

// 【補足】ツール呼び出し側の情報。mcpInfo は MCP サーバー経由のツールの場合のサーバー情報、
// parentCallId はサブエージェント内の呼び出しなど親子関係があるときの親の ID、
// originalRequestName はモデルが要求した元のツール名（別名から解決された場合など【推測】）。
export interface ToolUseDisplaySource {
  mcpInfo?: McpInfo;
  id: string;
  name: string;
  input: unknown;
  parentCallId?: string;
  originalRequestName?: string;
}

export interface ToolResultDisplaySource {
  /** Raw protocol content retained for transport/history shape; display is projected from toolUseResult. */
  // 通信と履歴のデータ構造を保つため未加工のプロトコル内容を残す。
  // 表示内容は toolUseResult から生成する。
  content?: ToolResultDisplayContent;
  isError: boolean;
  toolUseResult?: unknown;
  outputFile?: string;
}

// 【補足】実行時にしか存在しない情報。保存済み記録から再現する場合は runtime 自体が
// 省略されることがあり、その場合は status を toolResult.isError から推定する。
export interface RuntimeToolDisplaySource {
  status?: CoreToolCallStatus;
  targetDir?: string;
  renderOutputAsMarkdown?: boolean;
  isClientInitiated?: boolean;
  kind?: Kind;
  confirmationDetails?: SerializableConfirmationDetails;
  liveOutput?: ToolLiveOutput;
  startedAt?: number;
  executionId?: number;
  correlationId?: string;
  planModeActive?: boolean;
  progressMessage?: string;
  progress?: number;
  progressTotal?: number;
  subagentHistory?: SubagentActivityItem[];
}

export interface ProjectToolDisplayInput {
  toolUse: ToolUseDisplaySource;
  toolResult?: ToolResultDisplaySource;
  runtime?: RuntimeToolDisplaySource;
}

// 【補足】シェル実行中のライブ出力から、総行数・総バイト数の進捗を取り出す（シェル以外は undefined）。
// 戻り値の型 IndividualToolCallDisplay['shellProgress'] はインデックスアクセス型で、
// 表示データ型の shellProgress プロパティの型をそのまま再利用している。
function projectShellLiveProgress(
  output: ToolLiveOutput | undefined,
): IndividualToolCallDisplay['shellProgress'] {
  return isShellLiveOutput(output)
    ? {
        totalLines: output.totalLines,
        totalBytes: output.totalBytes,
      }
    : undefined;
}

// 【補足】PTY（疑似端末）系の Bash ツールか、その結果かを判定する。端末画面の出力は
// Markdown として解釈すると崩れるため、renderOutputAsMarkdown の既定値を false にするのに使う。
function isTerminalToolName(toolName: string): boolean {
  return BASH_PTY_TOOL_NAMES.has(toolName);
}

function isBashTerminalResult(toolUseResult: unknown): boolean {
  return (
    isRecord(toolUseResult) &&
    (getString(toolUseResult, 'kind') === 'bash_pty' ||
      getString(toolUseResult, 'kind') === 'bash_output')
  );
}

// 【補足】投影処理の入口。手順:
// 1. 引数を正規化し、ツール名と引数から表示名・説明・タイトルを得る（getToolUseDisplayMetadata）
// 2. 状態を決める: runtime.status が最優先、無ければ isError から Error/Success を推定。
//    Success でも isError なら Error に補正する
// 3. 結果表示（projectResultDisplay）とシェル進捗を計算する
// 4. それらと runtime の各値を 1 つの表示オブジェクトにまとめて返す
// 呼び出し元の例: ./toolResultProjection.ts の appendToolResultsToHistory()。
export function projectToolCallDisplay({
  toolUse,
  toolResult,
  runtime,
}: ProjectToolDisplayInput): IndividualToolCallDisplay {
  const input = normalizeToolInput(toolUse.input);
  const metadata = getToolUseDisplayMetadata(toolUse.name, input, {
    targetDir: runtime?.targetDir,
    mcpInfo: toolUse.mcpInfo,
  });
  let status =
    runtime?.status ??
    (toolResult?.isError
      ? CoreToolCallStatus.Error
      : CoreToolCallStatus.Success);
  // A completed handler can still report failure while preserving its payload.
  // ハンドラーが完了していても、ペイロードを保持したまま失敗を報告することがある。
  if (status === CoreToolCallStatus.Success && toolResult?.isError) {
    status = CoreToolCallStatus.Error;
  }

  const resultDisplay = projectResultDisplay(toolUse.name, toolResult, runtime);
  const shellProgress = projectShellLiveProgress(runtime?.liveOutput);

  return {
    callId: toolUse.id,
    parentCallId: toolUse.parentCallId,
    name: metadata.displayName,
    args: input,
    description: metadata.description,
    displayTitle: metadata.displayTitle,
    renderOutputAsMarkdown:
      runtime?.renderOutputAsMarkdown ??
      (!isTerminalToolName(toolUse.name) &&
        !isBashTerminalResult(toolResult?.toolUseResult)),
    status,
    isClientInitiated: runtime?.isClientInitiated,
    kind: runtime?.kind,
    resultDisplay,
    confirmationDetails: runtime?.confirmationDetails,
    startedAt: runtime?.startedAt,
    executionId: runtime?.executionId,
    outputFile: toolResult?.outputFile,
    correlationId: runtime?.correlationId,
    planModeActive: runtime?.planModeActive,
    progressMessage: runtime?.progressMessage,
    originalRequestName: toolUse.originalRequestName,
    progress: runtime?.progress,
    progressTotal: runtime?.progressTotal,
    shellProgress,
    subagentHistory: runtime?.subagentHistory,
  };
}

// 【補足】結果欄に表示する内容を決める:
// - 実行中: ライブ出力（シェルなら出力テキスト）をそのまま表示
// - 結果なし: 表示なし
// - 構造化結果（toolUseResult）から作れる表示があればそれを使う
// - それも無くエラーなら、生の content をテキスト化してエラー内容として見せる
function projectResultDisplay(
  toolName: string,
  toolResult: ToolResultDisplaySource | undefined,
  runtime: RuntimeToolDisplaySource | undefined,
): ToolResultDisplay | undefined {
  if (runtime?.status === CoreToolCallStatus.Executing) {
    if (isShellLiveOutput(runtime.liveOutput)) {
      return runtime.liveOutput.output;
    }
    return runtime.liveOutput;
  }

  if (!toolResult) {
    return undefined;
  }

  const structured = projectStructuredToolResultDisplay(
    toolName,
    toolResult.toolUseResult,
  );
  if (structured !== undefined) {
    return structured;
  }

  if (toolResult.isError) {
    return toolResultContentToString(toolResult.content);
  }

  return undefined;
}

// 【補足】コードモードの結果に含まれる「ツール検索」情報（件数と一致したツールの一覧）が
// 正しい形かを検証する型ガード。記録ファイルから読んだ値は信用できないため細かく確認している。
// NonNullable<T> は T から null/undefined を除いた型。
function isToolSearch(
  value: unknown,
): value is NonNullable<CodeModeDisplay['toolSearch']> {
  if (!isRecord(value)) return false;
  const count = getNumber(value, 'count');
  const { coversOutput } = value;
  return (
    count !== undefined &&
    Number.isSafeInteger(count) &&
    (coversOutput === undefined || typeof coversOutput === 'boolean') &&
    Array.isArray(value['matches']) &&
    count >= value['matches'].length &&
    value['matches'].every(
      (match) =>
        isRecord(match) &&
        getString(match, 'name') !== undefined &&
        getString(match, 'about') !== undefined &&
        getString(match, 'input') !== undefined,
    )
  );
}

/** Projects transcript call summaries for live agent views and resumed sessions. */
// 実行中のエージェント画面と再開したセッションに表示する、記録内の呼び出しの概要を生成する。
function projectCodeModeResultDisplay(
  toolUseResult: unknown,
): CodeModeDisplay | undefined {
  if (!isRecord(toolUseResult) || toolUseResult['type'] !== CODE_MODE_RESULT_TYPE)
    return undefined;
  const calls = Array.isArray(toolUseResult['calls'])
    ? toolUseResult['calls'].filter(isRecord)
    : [];
  const status = getString(toolUseResult, 'status');
  const totalCalls = getNumber(toolUseResult, 'totalCalls');
  const toolSearch = isToolSearch(toolUseResult['toolSearch'])
    ? toolUseResult['toolSearch']
    : undefined;
  // 【補足】コードモード（モデルがスクリプトを書いて複数のツールをまとめて呼ぶ実行方式【推測】）の
  // 各子呼び出しを表示用に変換する。kind === 'business' の呼び出しは、ツール自体は正常に動いて
  // 業務上のエラー（例: 対象が見つからない）を返したものとして Success 扱いにし、
  // error ではなく notice として表示する。displayStatus が既知の状態値ならそれを優先する。
  return {
    isCodeModeDisplay: true,
    status: isCodeModeDisplayStatus(status) ? status : undefined,
    ...(totalCalls !== undefined ? { totalCalls } : {}),
    ...(toolSearch ? { toolSearch } : {}),
    children: calls.map((call, index) => {
      const filePath = getString(call, 'filePath');
      const business = call['kind'] === 'business';
      const error = business ? undefined : getString(call, 'error');
      const notice =
        getString(call, 'notice') ??
        (business ? getString(call, 'error') : undefined);
      const displayStatus = call['displayStatus'];
      return {
        callId: getString(call, 'callId') ?? String(index),
        name: getString(call, 'name') ?? 'Tool',
        args: isRecord(call['args'])
          ? call['args']
          : filePath
            ? { file_path: filePath }
            : {},
        ...(call['argsTruncated'] === true ? { argsTruncated: true } : {}),
        status: business
          ? CoreToolCallStatus.Success
          : Object.values(CoreToolCallStatus).includes(
                displayStatus as CoreToolCallStatus,
              )
            ? (displayStatus as CoreToolCallStatus)
            : codeModeChildStatus(getString(call, 'status')),
        ...(error ? { error } : {}),
        ...(notice ? { notice } : {}),
      };
    }),
    summary: codeModeSummary({
      error: getString(toolUseResult, 'error'),
      storeError: getString(toolUseResult, 'storeError'),
      output: getString(toolUseResult, 'output'),
      truncated: toolUseResult['truncated'] === true,
      toolSearch,
    }),
  };
}

// 【補足】プロトコル上の content（文字列、または text/image 等のブロック配列）から
// テキスト部分だけを連結する。空白のみなら undefined（表示なし）。
function toolResultContentToString(
  content: ToolResultDisplaySource['content'],
): string | undefined {
  if (typeof content === 'string') {
    return content.trim() ? content : undefined;
  }

  if (!Array.isArray(content)) {
    return undefined;
  }

  const text = content
    .map((part) => (part.type === 'text' ? part.text : ''))
    .filter(Boolean)
    .join('\n');
  return text.trim() ? text : undefined;
}

// 【補足】構造化結果をツールの種類ごとに表示形式へ変換する中心部分。判定順:
// 1. ステータス要約付きの結果 / コードモード表示 → そのまま
// 2. ワークフロー、汎用ペイロード（isPayloadResult）、MCP ツール、PTY Bash → 専用処理
// 3. それ以外はツール名ごとの switch。ファイル読み込みは「何行読んだか」、書き込み・編集は差分、
//    Web 検索は件数、といった短い要約を返す
// 4. 未知のツールは文字列・サブエージェント進捗・ペイロードのいずれかなら表示
// 戻り値 undefined は「構造化表示なし」を意味し、呼び出し元はエラー時に生の content へ退避する。
function projectStructuredToolResultDisplay(
  toolName: string,
  toolUseResult: unknown,
): ToolResultDisplay | undefined {
  if (isToolStatusResult(toolUseResult)) {
    return toolUseResult.summary;
  }

  if (isCodeModeDisplay(toolUseResult)) {
    return toolUseResult;
  }

  if (toolName === WORKFLOW_TOOL_NAME) {
    return projectWorkflowResultDisplay(toolUseResult);
  }

  if (isPayloadResult(toolUseResult)) {
    return toolUseResult;
  }

  if (isMcpToolName(toolName)) {
    return projectMcpResultDisplay(toolUseResult);
  }

  if (BASH_PTY_TOOL_NAMES.has(toolName)) {
    return projectBashTerminalResultDisplay(toolUseResult);
  }

  switch (toolName) {
    case CODE_MODE_TOOL_NAME:
    case CODE_MODE_WAIT_TOOL_NAME:
      return projectCodeModeResultDisplay(toolUseResult);
    case AGENT_TOOL_NAME:
      return projectAgentResultDisplay(toolUseResult);

    // 【補足】PowerShell はバックグラウンド実行時に状態メッセージと出力を両方見せ、
    // 標準出力と標準エラーが両方あるときは連結して表示する（Bash の処理より情報を多く出す）。
    case POWERSHELL_TOOL_NAME: {
      if (isRecord(toolUseResult)) {
        const stdout = getString(toolUseResult, 'stdout');
        const stderr = getString(toolUseResult, 'stderr');
        if (getString(toolUseResult, 'backgroundTaskId')) {
          const status = projectShellResultDisplay({
            ...toolUseResult,
            stdout: '',
            stderr: '',
          });
          return [status, stdout, stderr].filter(Boolean).join('\n');
        }
        if (stdout?.trim() && stderr?.trim()) return `${stdout}\n${stderr}`;
      }
      return projectShellResultDisplay(toolUseResult);
    }

    case SHELL_TOOL_NAME:
      return (
        projectBashTerminalResultDisplay(toolUseResult) ??
        projectShellResultDisplay(toolUseResult)
      );

    case TASK_STOP_TOOL_NAME: {
      if (!isRecord(toolUseResult)) return undefined;
      const taskId = getString(toolUseResult, 'task_id')?.trim();
      const taskType = getString(toolUseResult, 'task_type')?.trim();
      return taskId && taskType ? 'Task stopped successfully' : undefined;
    }

    case READ_FILE_TOOL_NAME:
      return projectReadFileResultDisplay(toolUseResult);

    case WRITE_FILE_TOOL_NAME:
      return projectWriteResultDisplay(toolUseResult);

    case EDIT_TOOL_NAME:
      return projectEditResultDisplay(toolUseResult);

    case NOTEBOOK_EDIT_TOOL_NAME:
      return isFileDiff(toolUseResult) ? toolUseResult : undefined;

    case GREP_TOOL_NAME:
      return isGrepResult(toolUseResult) ? toolUseResult : undefined;

    case GLOB_TOOL_NAME:
      return isGlobResult(toolUseResult) ? toolUseResult : undefined;

    case WEB_FETCH_TOOL_NAME:
      return isWebFetchResult(toolUseResult)
        ? `Content processed`
        : isPayloadResult(toolUseResult)
          ? toolUseResult
          : undefined;

    case WEB_SEARCH_TOOL_NAME:
      return isWebSearchResult(toolUseResult)
        ? `Search results for "${toolUseResult.query}" returned (${toolUseResult.results.length} results).`
        : isPayloadResult(toolUseResult)
          ? toolUseResult
          : undefined;

    case IMAGE_SEARCH_TOOL_NAME:
      return isImageSearchResult(toolUseResult)
        ? `Image search for "${toolUseResult.query}" returned (${toolUseResult.results.length} results).`
        : isPayloadResult(toolUseResult)
          ? toolUseResult
          : undefined;

    case IMAGE_GEN_TOOL_NAME:
      return isImageGenResult(toolUseResult)
        ? `Image saved to ${toolUseResult.filePath}`
        : isPayloadResult(toolUseResult)
          ? toolUseResult
          : undefined;

    case VIDEO_GEN_TOOL_NAME:
    case VIDEO_GEN_RETRIEVE_TOOL_NAME:
      if (isVideoGenResult(toolUseResult)) {
        if (toolUseResult.status === 'completed' && toolUseResult.filePath) {
          return `Video saved to ${toolUseResult.filePath}`;
        }
        if (toolUseResult.status === 'failed') {
          const errMsg = toolUseResult.error
            ? `${toolUseResult.error.code}: ${toolUseResult.error.message}`
            : 'unknown error';
          return `Video generation failed: ${errMsg}`;
        }
        return `Video task ${toolUseResult.taskId}: ${toolUseResult.status}`;
      }
      return isPayloadResult(toolUseResult) ? toolUseResult : undefined;

    case WRITE_TODOS_TOOL_NAME:
      if (isTodoWriteResult(toolUseResult)) {
        return { todos: toolUseResult.newTodos };
      }
      return isTodoListResult(toolUseResult) ? toolUseResult : undefined;

    case ASK_USER_TOOL_NAME:
      return projectAskUserResultDisplay(toolUseResult);

    case ENTER_PLAN_MODE_TOOL_NAME:
      return isEnterPlanModeResult(toolUseResult)
        ? toolUseResult.message
        : isPayloadResult(toolUseResult)
          ? toolUseResult
          : undefined;

    case EXIT_PLAN_MODE_TOOL_NAME:
      if (isExitPlanModeResult(toolUseResult)) {
        if (toolUseResult.status === 'rejected') {
          const feedback = toolUseResult.feedback?.trim();
          return feedback ? `Feedback: ${feedback}` : 'Rejected (no feedback)';
        }
        return `Plan approved: ${toolUseResult.filePath ?? ''}`.trim();
      }
      return isPayloadResult(toolUseResult) ? toolUseResult : undefined;

    case SKILL_TOOL_NAME:
      if (isSkillResult(toolUseResult)) {
        return toolUseResult.status === 'forked'
          ? `Skill **${toolUseResult.commandName}** completed (forked execution).`
          : `Skill **${toolUseResult.commandName}** activated.`;
      }
      return isPayloadResult(toolUseResult) ? toolUseResult : undefined;

    default:
      if (typeof toolUseResult === 'string') {
        return toolUseResult;
      }
      if (isSubagentProgress(toolUseResult)) {
        return toolUseResult;
      }
      return isPayloadResult(toolUseResult) ? toolUseResult : undefined;
  }
}

// 【補足】MCP ツールの結果はブロック配列で返ることが多い。テキストは連結し、
// 画像は '[Image]' という目印に置き換えて端末に表示する。
function projectMcpResultDisplay(
  toolUseResult: unknown,
): ToolResultDisplay | undefined {
  if (typeof toolUseResult === 'string') {
    return toolUseResult.trim() ? toolUseResult : undefined;
  }
  if (Array.isArray(toolUseResult)) {
    const text = toolUseResult
      .map((block) => {
        if (!isRecord(block)) return '';
        const blockText = getString(block, 'text');
        if (block['type'] === 'text' && blockText !== undefined) {
          return blockText;
        }
        if (block['type'] === 'image') return '[Image]';
        return '';
      })
      .filter(Boolean)
      .join('\n');
    return text.trim() ? text : undefined;
  }
  return isPayloadResult(toolUseResult) ? toolUseResult : undefined;
}

// 【補足】ワークフローツールの結果。非同期起動（status: 'async_launched'）の場合は
// 決まった起動メッセージ（WORKFLOW_LAUNCH_DISPLAY）を出す。ペイロードが JSON 文字列で
// 保存されている場合（記録からの再開時など【推測】）もパースして同じ判定をする。
function projectWorkflowResultDisplay(
  toolUseResult: unknown,
): ToolResultDisplay | undefined {
  if (typeof toolUseResult === 'string') {
    return toolUseResult;
  }

  if (isWorkflowLaunchResult(toolUseResult)) {
    return WORKFLOW_LAUNCH_DISPLAY;
  }

  if (isPayloadResult(toolUseResult)) {
    return tryParseWorkflowLaunchPayload(toolUseResult.payload)
      ? WORKFLOW_LAUNCH_DISPLAY
      : toolUseResult;
  }

  return undefined;
}

function isWorkflowLaunchResult(value: unknown): boolean {
  return isRecord(value) && getString(value, 'status') === 'async_launched';
}

function tryParseWorkflowLaunchPayload(payload: unknown): boolean {
  if (typeof payload !== 'string') return false;
  try {
    return isWorkflowLaunchResult(JSON.parse(payload));
  } catch {
    return false;
  }
}

// 【補足】サブエージェント（Agent ツール）の結果。実行中の進捗、バックグラウンド起動、
// チームメイト起動、完了結果などの形を順に判定し、該当するものを表示する。
function projectAgentResultDisplay(
  toolUseResult: unknown,
): ToolResultDisplay | undefined {
  if (typeof toolUseResult === 'string') {
    return toolUseResult;
  }

  if (isSubagentProgress(toolUseResult)) {
    return toolUseResult;
  }

  if (isAgentBackgroundLaunchDisplay(toolUseResult)) {
    return toolUseResult;
  }
  if (isAgentTeammateSpawnDisplay(toolUseResult)) {
    return toolUseResult;
  }

  if (isAgentToolCompletionResult(toolUseResult)) {
    return toolUseResult.content;
  }

  if (isPayloadResult(toolUseResult)) {
    return toolUseResult;
  }

  return undefined;
}

// 【補足】PTY 版 Bash（対話的な端末セッションを保持するツール）の結果を整形する。
// 出力例:
//   Bash PTY write (pid=1234, 120x40, running)
//   command: npm test
//   cwd: /path/to/project
//
//   <端末画面の内容>
// 端末画面のスナップショット（screen）があればそれを、無ければ末尾の生出力（raw_tail / stdout）を表示する。
function projectBashTerminalResultDisplay(
  toolUseResult: unknown,
): ToolResultDisplay | undefined {
  if (
    !isRecord(toolUseResult) ||
    !isBashTerminalResult(toolUseResult)
  ) {
    return undefined;
  }

  const kind = getString(toolUseResult, 'kind');
  const action = getString(toolUseResult, 'action') ?? 'unknown';
  if (action === 'error') {
    const code =
      getString(toolUseResult, 'error_code') ??
      (kind === 'bash_output' ? 'bash_output_unknown' : 'bash_pty_unknown');
    const message = getString(toolUseResult, 'error_message') ?? 'Unknown error';
    return `Bash ${kind === 'bash_output' ? 'output' : 'PTY'} failed (${code}): ${message}`;
  }

  const pid = getNumber(toolUseResult, 'pid');
  const command = getString(toolUseResult, 'command');
  const cwd = getString(toolUseResult, 'cwd');
  const cols = getNumber(toolUseResult, 'cols');
  const rows = getNumber(toolUseResult, 'rows');
  const alive = getBoolean(toolUseResult, 'alive');
  const exitCode = getNumber(toolUseResult, 'exit_code');
  const signal = getNumber(toolUseResult, 'signal');
  const inputPreview = getString(toolUseResult, 'input_preview');
  const screen = getString(toolUseResult, 'screen');
  const rawTail = getString(toolUseResult, 'raw_tail');
  const stdout = getString(toolUseResult, 'stdout');
  const outputPath = getString(toolUseResult, 'output_path');

  const details: string[] = [];
  if (pid !== undefined) details.push(`pid=${pid}`);
  if (cols !== undefined && rows !== undefined) details.push(`${cols}x${rows}`);
  if (alive !== undefined) details.push(alive ? 'running' : 'exited');
  if (exitCode !== undefined) details.push(`exit_code=${exitCode}`);
  if (signal !== undefined) details.push(`signal=${signal}`);

  const label =
    kind === 'bash_output'
      ? action === 'output'
        ? 'Bash output'
        : `Bash output ${action}`
      : `Bash PTY ${action}`;
  const lines = [`${label}${details.length ? ` (${details.join(', ')})` : ''}`];
  if (command) lines.push(`command: ${command}`);
  if (cwd) lines.push(`cwd: ${cwd}`);
  if (outputPath) lines.push(`output: ${outputPath}`);
  if (inputPreview) lines.push(`input: ${inputPreview}`);

  const output = terminalDisplayOutput(screen, rawTail ?? stdout);
  if (output) {
    lines.push('', output);
  }

  return lines.join('\n');
}

function terminalDisplayOutput(
  screen: string | undefined,
  rawTail: string | undefined,
): string | undefined {
  const content = screen?.trimEnd() || rawTail?.trimEnd();
  if (!content) {
    return undefined;
  }
  return content;
}

// 【補足】パス区切りが / でも \ でも（Windows のパスでも）ファイル名部分を取り出す。
function basename(filePath: string): string {
  return filePath.split(/[\\/]/).pop() || filePath;
}

// 【補足】ファイル書き込みの結果を差分表示（FileDiff）にする。
// - 既に FileDiff 形式ならそのまま
// - 簡略化された記録（compact。本文を省いて diff だけ保存）なら diff を流用
// - 書き込み前後の全文があれば diff ライブラリの createPatch で unified diff を生成
//   （元ファイルが無ければ空文字との差分＝新規作成）
function projectWriteResultDisplay(
  toolUseResult: unknown,
): FileDiff | undefined {
  if (isFileDiff(toolUseResult)) return toolUseResult;
  if (isCompactFileToolResult(toolUseResult) && toolUseResult.diff) {
    return projectCompactFileResultDisplay({
      file_path: toolUseResult.file_path,
      diff: toolUseResult.diff,
      additions: toolUseResult.additions,
      deletions: toolUseResult.deletions,
    });
  }
  if (!isFileWriteResult(toolUseResult)) return undefined;

  const fileName = basename(toolUseResult.filePath);
  const originalContent = toolUseResult.originalFile;
  const oldContent = originalContent ?? '';
  return {
    fileDiff: Diff.createPatch(
      fileName,
      oldContent,
      toolUseResult.content,
      'Original',
      'Written',
    ),
    fileName,
    filePath: toolUseResult.filePath,
    originalContent,
    newContent: toolUseResult.content,
    isNewFile: toolUseResult.type === 'create',
  };
}

// 【補足】文字列置換による編集の結果を差分表示にする。結果には元ファイル全文と
// 置換前後の文字列しか無いため、ここで置換を再実行して編集後の全文を復元してから diff を作る。
// replaceAll なら split/join で全置換、そうでなければ String.replace で最初の 1 箇所だけ置換。
function projectEditResultDisplay(
  toolUseResult: unknown,
): FileDiff | undefined {
  if (isFileDiff(toolUseResult)) return toolUseResult;
  if (isCompactFileToolResult(toolUseResult) && toolUseResult.diff) {
    return projectCompactFileResultDisplay({
      file_path: toolUseResult.file_path,
      diff: toolUseResult.diff,
      additions: toolUseResult.additions,
      deletions: toolUseResult.deletions,
    });
  }
  if (!isFileEditResult(toolUseResult)) return undefined;

  const newContent = toolUseResult.replaceAll
    ? toolUseResult.originalFile
        .split(toolUseResult.oldString)
        .join(toolUseResult.newString)
    : toolUseResult.originalFile.replace(
        toolUseResult.oldString,
        toolUseResult.newString,
      );
  const fileName = basename(toolUseResult.filePath);
  return {
    fileDiff: Diff.createPatch(
      fileName,
      toolUseResult.originalFile,
      newContent,
      'Original',
      'Modified',
    ),
    fileName,
    filePath: toolUseResult.filePath,
    originalContent: toolUseResult.originalFile,
    newContent,
  };
}

function projectCompactFileResultDisplay(toolUseResult: {
  file_path: string;
  diff: string;
  additions: number;
  deletions: number;
}): FileDiff {
  return {
    fileDiff: toolUseResult.diff,
    fileName: basename(toolUseResult.file_path),
    filePath: toolUseResult.file_path,
    contentOmitted: true,
    diffStat: {
      model_added_lines: toolUseResult.additions,
      model_removed_lines: toolUseResult.deletions,
      model_added_chars: 0,
      model_removed_chars: 0,
      user_added_lines: 0,
      user_removed_lines: 0,
      user_added_chars: 0,
      user_removed_chars: 0,
    },
    // FileDiff predates compact transcript results and requires both fields.
    // Consumers must check contentOmitted before treating them as file bodies.
    // FileDiff は記録結果の簡略化より前からあり、両方のフィールドが必須。
    // 利用側では、ファイル本文として扱う前に contentOmitted を確認すること。
    originalContent: null,
    newContent: '',
  };
}

// 【補足】ファイル読み込みは中身を表示せず「何を読んだか」の要約だけを返す
// （例: 'Read lines 10-50 of 200'、'Read image (12KB)'）。内容はモデルに渡れば十分で、
// 画面に全文を出すと履歴が埋まってしまうため。file_unchanged（前回から変化なし）は空表示。
function projectReadFileResultDisplay(
  toolUseResult: unknown,
): ToolResultDisplay | undefined {
  if (isFileReadResult(toolUseResult)) {
    switch (toolUseResult.type) {
      case 'text': {
        const { startLine, numLines, totalLines } = toolUseResult.file;
        const endLine = startLine + numLines - 1;
        return startLine > 1 || endLine < totalLines
          ? `Read lines ${startLine}-${endLine} of ${totalLines}`
          : `Read ${totalLines} ${totalLines === 1 ? 'line' : 'lines'}`;
      }
      case 'image':
        return `Read image (${Math.round(toolUseResult.file.originalSize / 1024)}KB)`;
      case 'notebook':
        return `Read notebook (${toolUseResult.file.cells.length} cells)`;
      case 'parts':
        return `Read PDF as images (${toolUseResult.file.count} pages, ${Math.round(toolUseResult.file.originalSize / 1024)}KB)`;
      case 'pdf':
        return `Read PDF (${Math.round(toolUseResult.file.originalSize / 1024)}KB)`;
      case 'file_unchanged':
        return '';
      default:
        return undefined;
    }
  }

  if (
    isRecord(toolUseResult) &&
    toolUseResult['errorType'] === ToolErrorType.FILE_NOT_FOUND
  ) {
    return 'File not found.';
  }

  return isPayloadResult(toolUseResult) ? toolUseResult : undefined;
}

// 【補足】ユーザーへの質問ツール（AskUser）の回答を表示用に整形する。answers は
// { 質問文: 回答 } のオブジェクト。質問の header（短い見出し）があればそれをカテゴリ名に使う。
// 出力例:
//   **User answered:**
//     Q: どのフレームワークを使いますか?
//     Framework → React
// 複数行の回答は、2 行目以降を「→ 」の後ろの位置まで字下げして揃える。
function projectAskUserResultDisplay(
  toolUseResult: unknown,
): ToolResultDisplay | undefined {
  if (!isRecord(toolUseResult)) {
    return undefined;
  }

  const answers = toolUseResult['answers'];
  if (!isRecord(answers)) {
    return undefined;
  }

  const answerEntries = Object.keys(answers).flatMap((questionText) => {
    const answer = getString(answers, questionText);
    return answer === undefined ? [] : ([[questionText, answer]] as const);
  });
  if (answerEntries.length === 0) {
    return 'User dismissed dialog';
  }

  const questions = Array.isArray(toolUseResult['questions'])
    ? toolUseResult['questions']
    : [];

  const blocks = answerEntries.map(([questionText, answer]) => {
    const question = questions.find(
      (candidate) =>
        isRecord(candidate) &&
        getString(candidate, 'question') === questionText,
    );
    const category = isRecord(question)
      ? (getString(question, 'header') ?? questionText)
      : questionText;
    const prefix = `  ${category} → `;
    const indent = ' '.repeat(prefix.length);
    const lines = answer.split('\n');
    const answerLine = prefix + lines.join('\n' + indent);
    return `  Q: ${questionText}\n${answerLine}`;
  });

  return `**User answered:**\n${blocks.join('\n\n')}`;
}

// 【補足】通常のシェル実行結果の表示を、次の優先順位で決める:
// 1. キャンセル（タイムアウト・出力上限超過）なら理由 + 出力
// 2. 標準出力、なければ標準エラー
// 3. バックグラウンドに移った場合は、移った理由（ユーザー操作／タイムアウト／モデル判断／自動）と
//    タスク ID を示し、/tasks で確認するよう案内
// 4. 初期出力、終了コードの解釈、0 以外の終了コード、終了シグナル
// どれにも当たらなければ表示なし（成功して何も出力しなかったコマンド）。
function projectShellResultDisplay(
  toolUseResult: unknown,
): ToolResultDisplay | undefined {
  if (!isRecord(toolUseResult)) {
    return undefined;
  }

  const stdout = getString(toolUseResult, 'stdout');
  if (getString(toolUseResult, 'kind') === 'cancelled') {
    const reason = formatShellTerminationReason({
      timedOut: getBoolean(toolUseResult, 'timedOut'),
      timeoutMs: getNumber(toolUseResult, 'timeoutMs'),
      outputLimitExceeded: getBoolean(toolUseResult, 'outputLimitExceeded'),
    });
    if (reason) {
      const stderr = getString(toolUseResult, 'stderr');
      return [reason, stdout, stderr].filter((text) => text?.trim()).join('\n');
    }
  }

  if (stdout?.trim()) {
    return stdout;
  }

  const stderr = getString(toolUseResult, 'stderr');
  if (stderr?.trim()) {
    return stderr;
  }

  const pid = getNumber(toolUseResult, 'pid');
  const backgroundTaskId = getString(toolUseResult, 'backgroundTaskId');
  if (pid !== undefined || backgroundTaskId) {
    const backgroundReason =
      getString(toolUseResult, 'backgroundReason') ??
      (backgroundTaskId
        ? getBoolean(toolUseResult, 'backgroundedByUser')
          ? 'user'
          : getNumber(toolUseResult, 'timedOutAfterMs') !== undefined
            ? 'timeout'
            : 'model'
        : undefined);
    const taskId = getString(toolUseResult, 'taskId') ?? backgroundTaskId;
    const taskLabel = taskId ? `ID: ${taskId}` : `PID: ${pid}`;
    if (backgroundReason === 'user') {
      return `Command was manually moved to background by the user (${taskLabel}). Use /tasks to view.`;
    }
    if (backgroundReason === 'model') {
      return `Command is running in background (${taskLabel}). Use /tasks to view.`;
    }
    if (backgroundReason === 'timeout') {
      return `Command exceeded its timeout and was moved to background (${taskLabel}). Use /tasks to view.`;
    }
    if (backgroundReason === 'auto') {
      return `Command was automatically moved to background (${taskLabel}). Use /tasks to view.`;
    }
    return `Command moved to background (${taskLabel}). Use /tasks to view.`;
  }

  const initialOutput = getString(toolUseResult, 'initialOutput');
  if (initialOutput?.trim()) {
    return initialOutput;
  }

  const interpretation = getString(toolUseResult, 'returnCodeInterpretation');
  if (interpretation) return interpretation;

  const exitCode = getNumber(toolUseResult, 'exitCode');
  if (exitCode !== undefined && exitCode !== 0) {
    return `Command exited with code: ${exitCode}`;
  }

  const signal = getString(toolUseResult, 'signal');
  if (signal) {
    return `Command terminated by signal: ${signal}`;
  }

  return undefined;
}

function isTodoListResult(value: unknown): value is TodoList {
  if (!isRecord(value) || !Array.isArray(value['todos'])) {
    return false;
  }

  return value['todos'].every(isTodoResult);
}

function isTodoResult(value: unknown): value is Todo {
  if (!isRecord(value)) {
    return false;
  }

  const description = getString(value, 'description');
  const status = getString(value, 'status');
  return description !== undefined && status !== undefined;
}

// 【補足】以下の get* は「キーの値が期待する型なら返し、違えば undefined」を返す小さなヘルパー。
// unknown なデータから安全に値を取り出すため、ファイル全体で使っている。
function getString(
  value: Record<string, unknown>,
  key: string,
): string | undefined {
  const nested = value[key];
  return typeof nested === 'string' ? nested : undefined;
}

function getNumber(
  value: Record<string, unknown>,
  key: string,
): number | undefined {
  const nested = value[key];
  return typeof nested === 'number' ? nested : undefined;
}

function getBoolean(
  value: Record<string, unknown>,
  key: string,
): boolean | undefined {
  const nested = value[key];
  return typeof nested === 'boolean' ? nested : undefined;
}

// 【補足】サブエージェントの進捗だけから表示データを作るための薄いラッパー。
// 擬似的な toolUse（引数なし）と toolResult を組み立てて projectToolCallDisplay() に渡す。
// Extract<T, U> はユニオン型 T のうち U に代入できるものだけを取り出す型（ここではサブエージェント進捗）。
// 呼び出し元: utils/subagentResume.ts（保存済みサブエージェントの再開時）。
export function projectSubagentToolCallDisplay(args: {
  callId: string;
  agentName: string;
  progress: Extract<ToolResultDisplay, { isSubagentProgress: true }>;
  status: CoreToolCallStatus;
}): IndividualToolCallDisplay {
  return projectToolCallDisplay({
    toolUse: {
      id: args.callId,
      name: args.agentName,
      input: {},
    },
    toolResult: {
      isError: args.status === CoreToolCallStatus.Error,
      toolUseResult: args.progress,
    },
    runtime: {
      kind: Kind.Agent,
      status: args.status,
      subagentHistory: args.progress.recentActivity,
    },
  });
}
