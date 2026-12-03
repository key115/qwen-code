/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { markFileStateResultPartial } from '../../utils/fileStateCache.js';
import {
  READ_FILE_TOOL_NAME,
  SHELL_TOOL_NAME,
  POWERSHELL_TOOL_NAME,
  resolveToolName,
} from '../../tools/tool-names.js';
import { ToolErrorType } from '../../tools/tool-error.js';
import {
  buildToolStatusResult,
  type ToolLiveOutput,
  type ToolResult,
} from '../../tools/tools.js';
import { REJECT_MESSAGE } from '../../protocol/transcript/message-utils.js';
import type { Config } from '../../config/config.js';
import type { AgentLoopContext } from '../../config/agent-loop-context.js';
import { isAbortError } from '../../utils/errors.js';
import { runLogger } from '../../utils/runLogger.js';
import { executeToolWithHooks } from '../../core/coreToolHookTriggers.js';
import { createToolUseContext } from '../../tools/tool-use-context-factory.js';
import { appendHookNotice } from '../../tools/tool-result-utils.js';
import type {
  InternalExecutionOwner,
  ToolUseContext,
} from '../../tools/tool-types.js';
import {
  attachIsHardFailure,
  isHardToolFailure,
} from '../../tools/tool-result-hard-failure.js';
import {
  getRequestSetIdFromContext,
  getBusinessInfoFromContext,
  getSessionIdFromContext,
} from '../../utils/sessionIdContext.js';
import {
  saveTruncatedToolOutput,
  buildPersistedOutputMessage,
  formatUnpersistedToolOutput,
  DEFAULT_MAX_RESULT_SIZE_CHARS,
} from '../../utils/fileUtils.js';
import {
  CoreToolCallStatus,
  type ToolCall,
  type ExecutingToolCall,
} from '../types.js';
import type { PartListUnion } from '@google/genai';

import { toToolStatusSummary } from '../../utils/tool-utils.js';

// 【補足】このファイルの役割: ツール呼び出し 1 件を、同じプロセス内で実際に実行するランナー（LocalToolCallExecutor）。
// - 呼び出し元: streaming-tool-executor.ts（`new LocalToolCallExecutor(agent, subagent)`）と
//   packages/harness/core/src/codemode/scope.ts（コードモードのスクリプトから呼ぶツール実行）。
// - 主な仕事:
//   1. 実行前の受け入れガード（admissionGuards）で弾くべき呼び出しを止める。
//   2. ToolUseContext（ツールに渡す実行環境: 中断シグナル、設定、セッション ID、フック出力キュー等）を組み立てる。
//   3. executeToolWithHooks() でツール本体を PreToolUse / PostToolUse フック付きで実行する。
//   4. 結果を「成功 / エラー / キャンセル」に振り分け、大きすぎる出力は切り詰めてファイルに退避する。
// - LLM API 向けの形式（tool_result）への変換はここでは行わず、pre-execution-gate.ts と
//   tool-result-conversion.ts の後段で行う。

// 【補足】execute() に渡す 1 件分の実行コンテキスト。多くは親の ToolUseContext から引き継ぐ値で、
// そのまま createToolUseContext() に渡される。`import('...').Type` はファイル先頭で import せずに
// 型だけを参照するインライン import 型の書き方。
// - call: 実行対象のツール呼び出し（ツール定義と検証済みの invocation を含む）。
// - signal: 中断シグナル（AbortSignal）。ユーザーの Esc などで abort される。
// - outputUpdateHandler: シェル出力などのライブ出力を UI に流すコールバック。
// - onUpdateToolCall: 実行中状態（PID 付き）を通知するコールバック。
// - resultConsumption: 'model'（LLM に返す）か 'programmatic'（コードモードのスクリプトが受け取る）か。
interface LocalToolCallContext {
  skillHookContext?: import('../../hooks/types.js').SkillHookContext;
  queryLifecycle?: import('../../tools/tool-types.js').QueryLifecycle;
  resultConsumption?: 'model' | 'programmatic';
  call: ToolCall;
  signal: AbortSignal;
  outputUpdateHandler?: (callId: string, output: ToolLiveOutput) => void;
  onUpdateToolCall: (updatedCall: ToolCall) => void;
  /** Tool call identifier for tracing — threaded into ToolUseContext. （トレース用のツール呼び出し ID。ToolUseContext に引き継がれる） */
  callId?: string;
  /** Scheduler identifier — threaded into ToolUseContext. （スケジューラの識別子。ToolUseContext に引き継がれる） */
  toolCallScopeId?: string;
  /** Root session id threaded from the loop-level ToolUseContext. （ループ階層の ToolUseContext から引き継いだルートセッション ID） */
  sessionId?: string;
  parentRequestSetId?: string;
  parentBusinessInfo?: ToolUseContext['parentBusinessInfo'];
  fileReadState?: import('../../utils/fileStateCache.js').FileStateCache;
  skillPermissionOverlay?: import('../../tools/tool-types.js').SkillPermissionOverlay;
  /** Opaque SDK context inherited by explicit child Agent tool calls. （明示的な子 Agent ツール呼び出しへ引き継がれる、中身を解釈しない SDK コンテキスト） */
  customContext?: Readonly<Record<string, string>>;
  /** Hook output queue from the parent toolUseContext. （親 toolUseContext のフック出力キュー） */
  pendingHookOutputs?: Array<import('../../hooks/types.js').PendingHookOutput>;
  /** Structured hook attachment queue from the parent toolUseContext. （親 toolUseContext の構造化フックアタッチメントのキュー） */
  pendingHookAttachments?: Array<
    import('../../attachments/types.js').HookAttachment
  >;
  /** Display name of the model that initiated this tool call. （このツール呼び出しを発行したモデルの表示名） */
  modelDisplayName?: string;
  /** Model key (ASCII-safe fallback). （モデルキー。ASCII のみで安全に使える代替表記） */
  modelKey?: string;
  /** Exact model selected for the triggering request; do not re-resolve in tools. （このツール呼び出しの元になったリクエストで選ばれた正確なモデル。ツール内で再解決しないこと） */
  modelEntry?: import('../../provider/model/model.js').Model;
  /** Internal owner metadata for nested tool executions. （入れ子のツール実行における内部的な所有者メタデータ） */
  internalExecutionOwner?: InternalExecutionOwner;
}

/**
 * LocalToolCallExecutor's return value.
 *
 * Only carries two things: the tool result (truncated, original format)
 * and the truncation byproduct. Three-state distinction (success/error/
 * cancelled) is determined by STE via signal.aborted and result.error.
 *
 * 日本語
 * LocalToolCallExecutor の戻り値。
 *
 * 持つのは 2 つだけ: ツール結果（切り詰め済み・元の形式のまま）と、切り詰めの副産物（退避ファイル）。
 * 成功 / エラー / キャンセルの 3 状態の区別は、STE（StreamingToolExecutor）が signal.aborted と
 * result.error を見て判断する。
 */
interface LocalToolCallExecutorOutput {
  /** Tool execution result (truncated content, original llmContent format). （ツール実行結果。内容は切り詰め済み、llmContent は元の形式） */
  result: ToolResult;
  /** Full output file path generated when truncation occurred (if any). （切り詰めが発生した場合に全文を保存したファイルのパス） */
  outputFile?: string;
}

// 【補足】context はエージェントループの状態（設定・エージェント ID・ファイル読み取り状態など）。
// subagent はサブエージェント名で、指定されている場合はシェルの cwd 変更をメインセッションに波及させない。
export class LocalToolCallExecutor {
  constructor(
    private readonly context: AgentLoopContext,
    private readonly subagent?: string,
  ) {}

  private get config(): Config {
    return this.context.config;
  }

  async execute(
    context: LocalToolCallContext,
  ): Promise<LocalToolCallExecutorOutput> {
    return this.executeInternal(context);
  }

  private async executeInternal(
    context: LocalToolCallContext,
  ): Promise<LocalToolCallExecutorOutput> {
    const { call, signal, outputUpdateHandler, onUpdateToolCall } = context;
    const { request } = call;
    const toolName = request.name;
    const callId = request.callId;
    // 【補足】受け入れガード: クエリのライフサイクル側が「今は実行させない」と判断したらメッセージを返す。
    // その場合ツールを実行せず、isError: true の結果としてモデルへ理由を伝える。
    for (const guard of context.queryLifecycle?.admissionGuards ?? []) {
      const message = guard(request);
      if (message)
        return {
          result: {
            llmContent: message,
            returnDisplay: message,
            isError: true,
          },
        };
    }

    if (
      !('tool' in call) ||
      !call.tool ||
      !('invocation' in call) ||
      !call.invocation
    ) {
      throw new Error(
        `Cannot execute tool call ${callId}: Tool or Invocation missing.`,
      );
    }
    const { tool, invocation } = call;
    const sessionId =
      context.sessionId ??
      getSessionIdFromContext() ??
      this.config.getSessionId?.();

    // Setup live output handling
    // ライブ出力の処理を準備する（ツールが逐次出力に対応し、かつ受け手がいる場合だけ）
    const liveOutputCallback =
      tool.canUpdateOutput && outputUpdateHandler
        ? (outputChunk: ToolLiveOutput) => {
            outputUpdateHandler(callId, outputChunk);
          }
        : undefined;

    const shellExecutionConfig = {
      ...this.config.getShellExecutionConfig(),
      // Subagent shell commands should not update the main session CWD
      // サブエージェントのシェルコマンドが、メインセッションのカレントディレクトリ（CWD）を変えないようにする
      ...(this.subagent ? { preventCwdChanges: true } : undefined),
      modelDisplayName: context.modelDisplayName,
      modelKey: context.modelKey,
    };

    // 【補足】即時実行される async アロー関数（IIFE）で本体を包み、try/catch で全例外を結果オブジェクトに変換する。
    // そのためこのメソッドは（ツール定義欠落時を除き）reject せず、常に output を返す。
    return (async () => {
      let output: LocalToolCallExecutorOutput;

      try {
        // 【補足】シェル等がプロセスを起動したとき、PID 付きの「実行中」状態を UI へ通知するためのコールバック。
        const setExecutionIdCallback = (executionId: number) => {
          const executingCall: ExecutingToolCall = {
            ...call,
            status: CoreToolCallStatus.Executing,
            tool,
            invocation,
            pid: executionId,
            startTime: 'startTime' in call ? call.startTime : undefined,
          };
          onUpdateToolCall(executingCall);
        };

        const toolUseCtx = createToolUseContext({
          resultConsumption: context.resultConsumption,
          signal,
          queryLifecycle: context.queryLifecycle,
          updateOutput: liveOutputCallback,
          options: {
            shellExecutionConfig: {
              ...shellExecutionConfig,
              turnId: request.prompt_id,
              toolCallId: context.callId ?? callId,
            },
            setExecutionIdCallback,
          },
          config: this.config,
          // 【補足】Proxy は Java の動的プロキシに近い仕組み。fileReadState だけ呼び出し単位の値で上書きし、
          // それ以外のプロパティは元の context に委譲する（メソッドは this を元オブジェクトに bind する）。
          agentLoopContext: new Proxy(this.context, {
            get: (owner, property) => {
              if (property === 'fileReadState')
                return context.fileReadState ?? owner.fileReadState;
              const value = owner[property as keyof AgentLoopContext];
              return typeof value === 'function' ? value.bind(owner) : value;
            },
          }),
          fileReadState: context.fileReadState ?? this.context.fileReadState,
          skillPermissionOverlay: context.skillPermissionOverlay,
          skillHookContext: context.skillHookContext,
          callId: context.callId ?? callId,
          toolCallScopeId: context.toolCallScopeId,
          agentId: this.context.agentId,
          promptId: request.prompt_id,
          isWorkflowAgent: request.isWorkflowAgent,
          messageId: request.message_id,
          sessionId,
          customContext: context.customContext,
          fileHistory: this.config.getFileHistoryManager(),
          parentRequestSetId:
            context.parentRequestSetId ?? getRequestSetIdFromContext(),
          parentBusinessInfo:
            context.parentBusinessInfo ?? getBusinessInfoFromContext(),
          pendingHookOutputs: context.pendingHookOutputs,
          pendingHookAttachments: context.pendingHookAttachments,
          modelDisplayName: context.modelDisplayName,
          modelKey: context.modelKey,
          modelEntry: context.modelEntry,
          internalExecutionOwner:
            context.internalExecutionOwner ??
            this.context.internalExecutionOwner,
          // 沿用 request 上的记录引用，执行结果才能回到同一条度量记录。
          // （request 上の記録への参照をそのまま引き継ぐ。そうすることで実行結果が同じ計測レコードに戻る）
          extensionExecutionRawRecord: request.extensionExecutionRawRecord,
          extensionStartedAtMonotonicMs: request.extensionStartedAtMonotonicMs,
          inputModifiedByHook: request.inputModifiedByHook,
          hostImageRead: request.hostImageRead,
        });

        // 【補足】ツール本体の実行。PreToolUse / PostToolUse フックの起動もこの中で行われる
        // （packages/harness/core/src/core/coreToolHookTriggers.ts）。
        const promise = executeToolWithHooks(
          invocation,
          toolName,
          toolUseCtx,
          tool,
          this.config,
          request.originalRequestName,
          request.callId,
        );

        const toolResult: ToolResult = await promise;

        // 【補足】フックが入力を書き換えていた場合、モデルが混乱しないよう結果に注記を付ける。
        if (call.request.inputModifiedByHook) {
          const notice =
            'Tool input parameters were modified by a hook before execution.';
          appendHookNotice(toolResult, notice, `\n\n[System] ${notice}`);
        }

        if (context.resultConsumption === 'programmatic') {
          // Preserve raw post-hook facts (including WeakMap file baselines),
          // errors and control fields. The scope owns JSON delivery budgets.
          // フック適用後の生の事実（WeakMap によるファイルのベースラインを含む）、エラー、制御フィールドを
          // そのまま保持する。JSON として渡すときのサイズ予算はスコープ（codemode/scope.ts）側の責任。
          output = { result: toolResult };
        } else if (signal.aborted) {
          output = await this.createCancelledResult(
            call,
            'User cancelled tool execution.',
            toolResult,
          );
        } else if (toolResult.error === undefined) {
          output = await this.createSuccessResult(call, toolResult);
        } else if (
          resolveToolName(call.request.name) === POWERSHELL_TOOL_NAME &&
          toolResult.error.type === ToolErrorType.SHELL_EXECUTE_ERROR
        ) {
          // Preserve execution diagnostics without changing failure status or
          // bypassing the existing output budget/persistence mechanism.
          // 失敗状態は変えず、既存の出力予算・退避の仕組みも迂回せずに、実行時の診断情報を残す。
          // 【補足】PowerShell の実行エラーでは stdout/stderr 自体が重要な手がかりなので、エラーメッセージに含める。
          const { truncatedContent, outputFile } =
            await this.truncateOutputIfNeeded(
              call,
              isEmptyContent(toolResult.llmContent)
                ? toolResult.error.message
                : toolResult.llmContent,
            );
          output = {
            ...this.createErrorResult(
              call,
              new Error(contentToString(truncatedContent)),
              toolResult.error.type,
              toolResult.toolUseResult,
              outputFile ? { ...toolResult.data, outputFile } : toolResult.data,
            ),
            outputFile,
          };
        } else {
          output = this.createErrorResult(
            call,
            new Error(toolResult.error.message),
            toolResult.error.type,
            toolResult.toolUseResult,
            toolResult.data,
          );
        }
      } catch (executionError: unknown) {
        // 【補足】例外の場合: 中断（AbortError や「ユーザーによるキャンセル」メッセージ）ならキャンセル結果、
        // それ以外は想定外例外（UNHANDLED_EXCEPTION）のエラー結果にする。
        const abortedByError =
          isAbortError(executionError) ||
          (executionError instanceof Error &&
            executionError.message.includes('Operation cancelled by user'));

        if (signal.aborted || abortedByError) {
          output = await this.createCancelledResult(
            call,
            isAbortError(executionError)
              ? 'Operation cancelled.'
              : 'User cancelled tool execution.',
          );
        } else {
          const error =
            executionError instanceof Error
              ? executionError
              : new Error(String(executionError));
          output = this.createErrorResult(
            call,
            error,
            ToolErrorType.UNHANDLED_EXCEPTION,
          );
        }
      }

      return output;
    })();
  }

  private async truncateOutputIfNeeded(
    call: ToolCall,
    content: PartListUnion,
  ): Promise<{ truncatedContent: PartListUnion; outputFile?: string }> {
    const toolName = call.request.name;
    const callId = call.request.callId;

    // 【補足】出力が大きすぎるとコンテキストウィンドウ（トークン）を圧迫するため、しきい値を超えたら
    // 全文を一時ディレクトリのファイルに保存し、モデルにはプレビューとファイルパスだけを渡す。
    // 1. Empty output fallback
    // 1. 出力が空のときの代替テキスト
    if (isEmptyContent(content)) {
      return {
        truncatedContent: `(${toolName} completed with no output)`,
        outputFile: undefined,
      };
    }

    // 2. Per-tool truncation + persistence (always runs)
    // 2. ツールごとのしきい値による切り詰めとファイル退避（常に実行される）
    const threshold = this.getEffectiveMaxResultSizeChars(call);
    if (threshold !== Infinity) {
      // Fast path: for plain strings, check length directly without materialization
      // 高速パス: 単純な文字列なら、文字列化（materialization）せずに長さを直接確認する
      if (typeof content === 'string') {
        if (content.length <= threshold) {
          return { truncatedContent: content, outputFile: undefined };
        }
      }
      const contentStr = contentToString(content);
      if (contentStr.length > threshold) {
        let outputFile: string | undefined;
        let persistError: unknown;
        try {
          ({ outputFile } = await saveTruncatedToolOutput(
            contentStr,
            toolName,
            callId,
            this.config.storage.getProjectTempDir(),
            this.context.promptId,
          ));
        } catch (error) {
          // Persisting oversized output is best-effort: an unwritable temp
          // directory must not replace a successful tool result with the
          // filesystem error.
          // 巨大出力の保存はベストエフォート。一時ディレクトリに書き込めなくても、
          // 成功したツール結果をファイルシステムのエラーで置き換えてはならない。
          persistError = error;
          runLogger.warn(
            `[ToolExecutor] Unable to persist oversized output for ${toolName}; returning inline preview instead.`,
            error,
          );
        }

        const truncatedContent = outputFile
          ? buildPersistedOutputMessage(contentStr, outputFile)
          : formatUnpersistedToolOutput(contentStr, threshold, persistError);

        return { truncatedContent, outputFile };
      }
    }

    return { truncatedContent: content, outputFile: undefined };
  }

  /**
   * Resolves the effective max result size for a tool.
   * Tools can declare their own maxResultSizeChars; 0 means use the global default.
   * Infinity means the tool is exempt from truncation (e.g., read_file).
   *
   * 日本語
   * ツールに適用する実効的な最大結果サイズ（文字数）を決める。
   * ツールは独自の maxResultSizeChars を宣言でき、0 はグローバル既定値を使う意味。
   * Infinity はそのツールが切り詰め対象外であることを表す（例: read_file）。
   * 【補足】宣言値が既定値より大きくても Math.min で既定値を上限とする。
   */
  private getEffectiveMaxResultSizeChars(call: ToolCall): number {
    const declared =
      'tool' in call && call.tool ? call.tool.maxResultSizeChars : 0;
    if (declared === Infinity) return Infinity;
    if (declared > 0) {
      return Math.min(declared, DEFAULT_MAX_RESULT_SIZE_CHARS);
    }
    return DEFAULT_MAX_RESULT_SIZE_CHARS;
  }

  /**
   * Build a LocalToolCallExecutorOutput for a cancelled execution.
   * If partial output exists, it is truncated and preserved in llmContent.
   *
   * 日本語
   * キャンセルされた実行用の LocalToolCallExecutorOutput を作る。
   * 途中までの出力があれば、切り詰めたうえで llmContent に残す。
   * 【補足】キャンセルはユーザー操作による「軽い失敗」なので isHardFailure は false にする。
   */
  private async createCancelledResult(
    call: ToolCall,
    reason: string,
    toolResult?: ToolResult,
  ): Promise<LocalToolCallExecutorOutput> {
    const errorMessage = reason;

    if (toolResult?.llmContent) {
      const { truncatedContent, outputFile } =
        await this.truncateOutputIfNeeded(call, toolResult.llmContent);

      return {
        result: {
          ...toolResult,
          llmContent: truncatedContent,
          toolUseResult: attachIsHardFailure(toolResult.toolUseResult, false),
          error: {
            type: ToolErrorType.EXECUTION_FAILED,
            message: errorMessage,
          },
          data: outputFile ? { ...toolResult.data, outputFile } : toolResult.data,
        },
        outputFile,
      };
    }

    return {
      result: {
        llmContent: REJECT_MESSAGE,
        returnDisplay: 'Operation cancelled',
        toolUseResult: attachIsHardFailure(
          buildToolStatusResult('cancelled', toToolStatusSummary(reason)),
          false,
        ),
        error: {
          type: ToolErrorType.EXECUTION_FAILED,
          message: errorMessage,
        },
      },
    };
  }

  /**
   * Build a LocalToolCallExecutorOutput for a successful execution.
   * Truncates content but does NOT convert to model API format — that
   * happens later in convertSTEResultToCompletedToolCall.
   *
   * 日本語
   * 成功した実行用の LocalToolCallExecutorOutput を作る。
   * 内容の切り詰めは行うが、モデル API の形式への変換は行わない。それは後段の
   * convertSTEResultToCompletedToolCall で行われる。
   * 【注意: 実装との差異】convertSTEResultToCompletedToolCall という関数は存在せず、実際の変換関数は
   * pre-execution-gate.ts の convertToolResultToCompletedToolCall()。
   * 【補足】出力がファイルに退避された場合、Read / Shell の結果は「部分的」と印を付ける
   * （fileStateCache が、ファイル全体を読んだと誤認しないようにするため）。
   */
  private async createSuccessResult(
    call: ToolCall,
    toolResult: ToolResult,
  ): Promise<LocalToolCallExecutorOutput> {
    const { truncatedContent, outputFile } = await this.truncateOutputIfNeeded(
      call,
      toolResult.llmContent,
    );

    if (outputFile) {
      const name = resolveToolName(call.request.name);
      if (name === READ_FILE_TOOL_NAME || name === SHELL_TOOL_NAME)
        markFileStateResultPartial(toolResult, name === READ_FILE_TOOL_NAME);
    }
    return {
      result: {
        ...toolResult,
        llmContent: truncatedContent,
        data: outputFile ? { ...toolResult.data, outputFile } : toolResult.data,
      },
      outputFile,
    };
  }

  /**
   * Build a LocalToolCallExecutorOutput for an errored execution.
   * （エラーになった実行用の LocalToolCallExecutorOutput を作る。エラー種別とメッセージから
   * ハード失敗かどうかを判定して toolUseResult に付ける）
   */
  private createErrorResult(
    _call: ToolCall,
    error: Error,
    errorType?: ToolErrorType,
    toolUseResult?: unknown,
    data?: ToolResult['data'],
  ): LocalToolCallExecutorOutput {
    const isHardFailure = isHardToolFailure(errorType, error.message);
    return {
      result: {
        llmContent: error.message,
        returnDisplay: error.message,
        toolUseResult: attachIsHardFailure(toolUseResult, isHardFailure),
        data,
        error: {
          type: errorType ?? ToolErrorType.UNHANDLED_EXCEPTION,
          message: error.message,
        },
      },
    };
  }
}

// 【補足】PartListUnion は「文字列 / Part / それらの配列」のユニオン型。各形をすべて判定する必要がある。
function isEmptyContent(content: PartListUnion): boolean {
  if (typeof content === 'string') return content.trim().length === 0;
  if (Array.isArray(content)) {
    return (
      content.length === 0 ||
      content.every((p) => {
        if (typeof p === 'string') return p.trim().length === 0;
        return typeof p.text === 'string' && p.text.trim().length === 0;
      })
    );
  }
  // Single Part (non-string, non-array)
  // 単一の Part（文字列でも配列でもない場合）
  return typeof content.text === 'string' && content.text.trim().length === 0;
}

function contentToString(content: PartListUnion): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((p) => {
        if (typeof p === 'string') return p;
        return typeof p.text === 'string' ? p.text : '';
      })
      .join('\n');
  }
  return typeof content.text === 'string' ? content.text : '';
}
