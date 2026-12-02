/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  Config,
  ToolResultDisplay,
  AgentResultDisplay,
  OutputUpdateHandler,
  ToolCallRequestInfo,
  ToolCallResponseInfo,
  SessionMetrics,
  McpToolProgressData,
} from '@qwen-code/qwen-code-core';
import {
  ApprovalMode,
  OutputFormat,
  ToolErrorType,
  createDebugLogger,
  getArenaSystemReminder,
  getMCPServerStatus,
  getPlanModeSystemReminder,
  isShellProgressData,
} from '@qwen-code/qwen-code-core';
import type { Part, PartListUnion } from '@google/genai';
import type {
  CLIUserMessage,
  Usage,
  PermissionMode,
  CLISystemMessage,
} from './types.js';
import type {
  JsonOutputAdapterInterface,
  MessageEmitter,
} from './io/BaseJsonOutputAdapter.js';
import { computeSessionStats } from '../ui/utils/computeStats.js';
import { getAvailableCommands } from '../nonInteractiveCliCommands.js';
import type { LoadedSettings } from '../config/settings.js';
import type { ICommandLoader } from '../services/types.js';

// 【補足】このファイルの役割: 非対話モード（packages/cli/src/nonInteractiveCli.ts の runNonInteractive()）で
// 使う小さなヘルパー関数群。主な内容:
// - SDK から来た user メッセージ → Gemini 形式の Part 配列への変換（extractPartsFromUserMessage）
// - セッションのメトリクス → result メッセージ用のトークン使用量（computeUsageFromMetrics）
// - 最初のターンに付けるシステムリマインダー（plan モード / Arena）の組み立て
// - stream-json の最初に送る system/init メッセージ（ツール一覧・MCP サーバー・スラッシュコマンド等）の組み立て
// - ツール実行中の進捗やサブエージェントの内部ツール呼び出しを、出力アダプター経由で SDK に流すハンドラー
// 関連: nonInteractive/io/BaseJsonOutputAdapter.ts（出力）、acp-integration/session/Session.ts（insertAfterFunctionResponses を利用）。
const debugLogger = createDebugLogger('NON_INTERACTIVE');

/**
 * Extracts user message parts from a CLI protocol message.
 *
 * 日本語
 * CLI プロトコルのメッセージからユーザーメッセージのパーツ（Part）を抽出する。
 * 【補足】content が文字列ならそのまま返す。配列なら text ブロックは { text } に、それ以外のブロック
 * （tool_result 等）は JSON 文字列化して { text } に詰める。PartListUnion は Gemini SDK（@google/genai）の
 * 「文字列 | Part | Part 配列」を表すユニオン型。呼び出し元: nonInteractiveCli.ts（最初の入力の組み立て）。
 *
 * @param message - User message sourced from the CLI protocol layer（CLI プロトコル層から来たユーザーメッセージ）
 * @returns Extracted parts or null if the message lacks textual content（抽出したパーツ。テキスト内容が無ければ null）
 */
export function extractPartsFromUserMessage(
  message: CLIUserMessage | undefined,
): PartListUnion | null {
  if (!message) {
    return null;
  }

  const content = message.message?.content;
  if (typeof content === 'string') {
    return content;
  }

  if (Array.isArray(content)) {
    const parts: Part[] = [];
    for (const block of content) {
      if (!block || typeof block !== 'object' || !('type' in block)) {
        continue;
      }
      if (block.type === 'text' && 'text' in block && block.text) {
        parts.push({ text: block.text });
      } else {
        parts.push({ text: JSON.stringify(block) });
      }
    }
    return parts.length > 0 ? parts : null;
  }

  return null;
}

/**
 * Computes Usage information from SessionMetrics using computeSessionStats.
 * Aggregates token usage across all models in the session.
 *
 * 日本語
 * computeSessionStats を使って SessionMetrics から Usage（使用量）情報を計算する。
 * セッション内の全モデルのトークン使用量を合算する。
 * 【補足】結果は result メッセージの usage フィールドになる（nonInteractiveCli.ts から呼ばれる）。
 *
 * @param metrics - Session metrics from uiTelemetryService（uiTelemetryService から得たセッションのメトリクス）
 * @returns Usage object with token counts（トークン数を持つ Usage オブジェクト）
 */
export function computeUsageFromMetrics(metrics: SessionMetrics): Usage {
  const stats = computeSessionStats(metrics);
  const { models } = metrics;

  // Sum up output tokens (candidates) and total tokens across all models
  // 全モデルにわたって出力トークン（candidates）と合計トークンを合算する
  // 【補足】Object.values(...).reduce(...) は Java の stream().mapToInt(...).sum() に相当。
  const totalOutputTokens = Object.values(models).reduce(
    (acc, model) => acc + model.tokens.candidates,
    0,
  );
  const totalTokens = Object.values(models).reduce(
    (acc, model) => acc + model.tokens.total,
    0,
  );

  const usage: Usage = {
    input_tokens: stats.totalPromptTokens,
    output_tokens: totalOutputTokens,
    cache_read_input_tokens: stats.totalCachedTokens,
  };

  // Only include total_tokens if it's greater than 0
  // total_tokens は 0 より大きい場合のみ含める
  if (totalTokens > 0) {
    usage.total_tokens = totalTokens;
  }

  return usage;
}

// 【補足】最初のユーザー入力に添えるシステムリマインダー（モデルへの追加指示）を組み立てる。
// - 承認モードが PLAN なら plan モード用のリマインダー（実装せず計画だけ立てる旨）
// - Arena（複数モデル比較機能）のセッション中なら、その設定ファイルの場所を伝えるリマインダー
// 呼び出し元: nonInteractiveCli.ts の runNonInteractive()（最初のターンの送信前）。
// `config.getSdkMode?.()` の `?.()` は「メソッドが存在すれば呼ぶ」オプショナル呼び出し（テスト用モック対策と思われる【推測】）。
export function buildInitialSystemReminders(config: Config): Part[] {
  const reminders: Part[] = [];

  if (config.getApprovalMode() === ApprovalMode.PLAN) {
    reminders.push({ text: getPlanModeSystemReminder(config.getSdkMode?.()) });
  }

  const arenaManager = config.getArenaManager?.();
  if (arenaManager) {
    try {
      const sessionDir = arenaManager.getArenaSessionDir();
      const configPath = `${sessionDir}/config.json`;
      reminders.push({ text: getArenaSystemReminder(configPath) });
    } catch {
      // Arena config not yet initialized; match the regular send path.
      // Arena の設定がまだ初期化されていない。通常の送信経路と同じ挙動に合わせる（リマインダーは付けない）。
    }
  }

  return reminders;
}

// 【補足】parts 配列の先頭に連続する functionResponse（ツール実行結果）パーツの直後に additions を挿入する。
// ツール結果はモデルの関数呼び出しに対応する位置に置く必要があるため、リマインダー等はその後ろに入れる。
// 例: [fr1, fr2, text] + [rem] → [fr1, fr2, rem, text]。全部 functionResponse なら末尾に追加。
// 呼び出し元: nonInteractiveCli.ts の runNonInteractive()（最初の入力へのリマインダー挿入）、
// acp-integration/session/Session.ts（システムリマインダーや通知パーツの挿入）。
export function insertAfterFunctionResponses(
  parts: Part[],
  additions: Part[],
): Part[] {
  const firstNonFunctionResponse = parts.findIndex(
    (part) => !part.functionResponse,
  );
  const insertAt =
    firstNonFunctionResponse === -1 ? parts.length : firstNonFunctionResponse;
  return [...parts.slice(0, insertAt), ...additions, ...parts.slice(insertAt)];
}

/**
 * Load slash command names using getAvailableCommands
 *
 * 日本語
 * getAvailableCommands を使ってスラッシュコマンド名を読み込む。
 * 【補足】失敗しても例外は投げず空配列を返す（system メッセージ生成を止めないため）。
 * finally で AbortController を abort し、読み込み中に起動された処理（ファイル監視など【推測】）を確実に止める。
 *
 * @param config - Config instance（Config インスタンス）
 * @returns Promise resolving to array of slash command names（スラッシュコマンド名の配列で解決される Promise）
 */
async function loadSlashCommandNames(
  config: Config,
  settings: LoadedSettings,
  modCommands?: ICommandLoader,
): Promise<string[]> {
  const controller = new AbortController();
  try {
    const commands = await getAvailableCommands(
      config,
      controller.signal,
      'non_interactive',
      settings,
      undefined,
      modCommands,
    );

    // Extract command names and sort
    // コマンド名を取り出してソートする
    return commands.map((cmd) => cmd.name).sort();
  } catch (error) {
    debugLogger.error(
      '[buildSystemMessage] Failed to load slash commands:',
      error,
    );
    return [];
  } finally {
    controller.abort();
  }
}

/**
 * Build system message for SDK
 *
 * Constructs a system initialization message including tools, MCP servers,
 * and model configuration. System messages are independent of the control
 * system and are sent before every turn regardless of whether control
 * system is available.
 *
 * Note: Control capabilities are NOT included in system messages. They
 * are only included in the initialize control response, which is handled
 * separately by SystemController.
 *
 * 日本語
 * SDK 向けの system メッセージを組み立てる。
 *
 * ツール、MCP サーバー、モデル設定を含むシステム初期化メッセージを構築する。system メッセージは
 * 制御システムから独立しており、制御システムが利用可能かどうかに関係なく毎ターンの前に送られる。
 *
 * 注意: 制御機能（control capabilities）は system メッセージには含まれない。それらは initialize 制御
 * レスポンスにのみ含まれ、SystemController が別途処理する。
 * 【補足】呼び出し元: nonInteractiveCli.ts の runNonInteractive()（JSON モードでは常に最初のメッセージ）。
 * subtype は 'init'。uuid にはセッション ID をそのまま使っている。
 *
 * @param config - Config instance（Config インスタンス）
 * @param sessionId - Session identifier（セッション識別子）
 * @param permissionMode - Current permission/approval mode（現在の権限/承認モード）
 * @returns Promise resolving to CLISystemMessage（CLISystemMessage で解決される Promise）
 */
export async function buildSystemMessage(
  config: Config,
  sessionId: string,
  permissionMode: PermissionMode,
  settings: LoadedSettings,
  modCommands?: ICommandLoader,
): Promise<CLISystemMessage> {
  const toolRegistry = config.getToolRegistry();
  const tools = toolRegistry ? toolRegistry.getAllToolNames() : [];

  const mcpServers = config.getMcpServers();
  const mcpServerList = mcpServers
    ? Object.keys(mcpServers).map((name) => ({
        name,
        status: getMCPServerStatus(name),
      }))
    : [];

  // 首轮模型请求前同时注册 Skill 可调用命令，避免只返回客户端命令列表。
  // （原文は中国語）最初のモデルリクエストの前に、Skill として呼び出せるコマンドも同時に登録し、
  // クライアント側コマンドの一覧だけが返ることを避ける。
  const slashCommands = await loadSlashCommandNames(
    config,
    settings,
    modCommands,
  );

  // Load subagent names from config
  // 設定からサブエージェント名を読み込む（失敗してもログだけ出して空のまま続行）
  let agentNames: string[] = [];
  try {
    const subagentManager = config.getSubagentManager();
    const subagents = await subagentManager.listSubagents();
    agentNames = subagents.map((subagent) => subagent.name);
  } catch (error) {
    debugLogger.error('[buildSystemMessage] Failed to load subagents:', error);
  }

  const systemMessage: CLISystemMessage = {
    type: 'system',
    subtype: 'init',
    uuid: sessionId,
    session_id: sessionId,
    cwd: config.getTargetDir(),
    tools,
    mcp_servers: mcpServerList,
    model: config.getModel(),
    permission_mode: permissionMode,
    slash_commands: slashCommands,
    qwen_code_version: config.getCliVersion() || 'unknown',
    agents: agentNames,
  };

  return systemMessage;
}

// 【補足】ツールの表示出力が MCP ツールの進捗データ（type === 'mcp_tool_progress'）かを判定する型ガード。
function isMcpToolProgressData(
  output: ToolResultDisplay,
): output is McpToolProgressData {
  return (
    typeof output === 'object' &&
    output !== null &&
    'type' in output &&
    (output as McpToolProgressData).type === 'mcp_tool_progress'
  );
}

/**
 * Creates a generic output update handler for tools with canUpdateOutput=true.
 * This handler forwards MCP progress data (McpToolProgressData) and shell
 * liveness heartbeats (ShellProgressData) as tool_progress stream events via
 * the adapter. Progress events are only emitted when the adapter supports
 * partial messages (i.e., includePartialMessages is true).
 *
 * 日本語
 * canUpdateOutput=true のツール向けに、汎用の出力更新ハンドラーを作成する。
 * このハンドラーは MCP の進捗データ（McpToolProgressData）とシェルの生存確認ハートビート（ShellProgressData）を、
 * アダプター経由で tool_progress ストリームイベントとして転送する。進捗イベントはアダプターが部分メッセージを
 * サポートしている場合（includePartialMessages が true の場合）にのみ出力される。
 * 【補足】呼び出し元: nonInteractiveCli.ts（ツール実行時に、Agent ツール以外のツールに対して使う）。
 *
 * @param request - Tool call request info（ツール呼び出しリクエスト情報）
 * @param adapter - The adapter instance for emitting messages（メッセージ出力に使うアダプター）
 * @returns An object containing the output update handler（出力更新ハンドラーを含むオブジェクト）
 */
export function createToolProgressHandler(
  request: ToolCallRequestInfo,
  adapter: MessageEmitter,
): {
  handler: OutputUpdateHandler;
} {
  const handler: OutputUpdateHandler = (
    _callId: string,
    output: ToolResultDisplay,
  ) => {
    if (isMcpToolProgressData(output) || isShellProgressData(output)) {
      adapter.emitToolProgress(request, output);
    }
  };

  return { handler };
}

/**
 * Creates an output update handler specifically for Agent tool subagent execution.
 * This handler monitors AgentResultDisplay updates and converts them to protocol messages
 * using the unified adapter's subagent APIs. All emitted messages will have parent_tool_use_id set to
 * the agent tool's callId.
 *
 * 日本語
 * Agent ツールによるサブエージェント実行専用の出力更新ハンドラーを作成する。
 * このハンドラーは AgentResultDisplay の更新を監視し、統合アダプターのサブエージェント用 API を使って
 * プロトコルメッセージに変換する。出力されるメッセージはすべて parent_tool_use_id に Agent ツールの callId が設定される。
 * 【補足】サブエージェントの進捗は「その時点の全体状態（AgentResultDisplay）」として繰り返し届くため、
 * 前回状態との差分を取り、内部ツール呼び出しの tool_use / tool_result をそれぞれ 1 回だけ出すのが主な仕事。
 * 呼び出し元: nonInteractiveCli.ts（Agent ツール実行時）。
 *
 * @param config - Config instance for getting output format（出力形式の取得に使う Config）
 * @param agentToolCallId - The agent tool's callId to use as parent_tool_use_id for all subagent messages（全サブエージェントメッセージの parent_tool_use_id に使う Agent ツールの callId）
 * @param adapter - The unified adapter instance (JsonOutputAdapter or StreamJsonOutputAdapter)（統合アダプター。JsonOutputAdapter または StreamJsonOutputAdapter）
 * @returns An object containing the output update handler（出力更新ハンドラーを含むオブジェクト）
 */
export function createAgentToolProgressHandler(
  config: Config,
  agentToolCallId: string,
  adapter: JsonOutputAdapterInterface,
): {
  handler: OutputUpdateHandler;
} {
  // Track previous AgentResultDisplay states per tool call to detect changes
  // 変化を検出するため、ツール呼び出しごとに直前の AgentResultDisplay の状態を記録する
  const previousTaskStates = new Map<string, AgentResultDisplay>();
  // Track which tool call IDs have already emitted tool_use to prevent duplicates
  // 重複を防ぐため、既に tool_use を出力したツール呼び出し ID を記録する
  const emittedToolUseIds = new Set<string>();
  // Track which tool call IDs have already emitted tool_result to prevent duplicates
  // 重複を防ぐため、既に tool_result を出力したツール呼び出し ID を記録する
  const emittedToolResultIds = new Set<string>();

  /**
   * Builds a ToolCallRequestInfo object from a tool call.
   * （ツール呼び出しから ToolCallRequestInfo オブジェクトを組み立てる。）
   * 【補足】`NonNullable<AgentResultDisplay['toolCalls']>[number]` は「toolCalls 配列の要素型」を取り出す型演算
   * （インデックスアクセス型）。Java のようにクラス名で書けない匿名の要素型を参照するための書き方。
   *
   * @param toolCall - The tool call information（ツール呼び出し情報）
   * @returns ToolCallRequestInfo object（ToolCallRequestInfo オブジェクト）
   */
  const buildRequest = (
    toolCall: NonNullable<AgentResultDisplay['toolCalls']>[number],
  ): ToolCallRequestInfo => ({
    callId: toolCall.callId,
    name: toolCall.name,
    args: toolCall.args || {},
    isClientInitiated: true,
    prompt_id: '',
    response_id: undefined,
  });

  /**
   * Builds a ToolCallResponseInfo object from a tool call.
   * （ツール呼び出しから ToolCallResponseInfo オブジェクトを組み立てる。失敗時は Error と EXECUTION_FAILED を設定する。）
   *
   * @param toolCall - The tool call information（ツール呼び出し情報）
   * @returns ToolCallResponseInfo object（ToolCallResponseInfo オブジェクト）
   */
  const buildResponse = (
    toolCall: NonNullable<AgentResultDisplay['toolCalls']>[number],
  ): ToolCallResponseInfo => ({
    callId: toolCall.callId,
    error:
      toolCall.status === 'failed'
        ? new Error(toolCall.error || 'Tool execution failed')
        : undefined,
    errorType:
      toolCall.status === 'failed' ? ToolErrorType.EXECUTION_FAILED : undefined,
    resultDisplay: toolCall.resultDisplay,
    responseParts: toolCall.responseParts || [],
    boundaryArtifact: toolCall.boundaryArtifact,
  });

  /**
   * Checks if a tool call has result content that should be emitted.
   * （ツール呼び出しに出力すべき結果内容があるかを確認する。）
   *
   * @param toolCall - The tool call information（ツール呼び出し情報）
   * @returns True if the tool call has result content to emit（出力すべき結果内容があれば true）
   */
  const hasResultContent = (
    toolCall: NonNullable<AgentResultDisplay['toolCalls']>[number],
  ): boolean => {
    // Check resultDisplay string
    // 表示用文字列 resultDisplay を確認する（空白のみは無効）
    if (
      typeof toolCall.resultDisplay === 'string' &&
      toolCall.resultDisplay.trim().length > 0
    ) {
      return true;
    }

    // Check responseParts - only check existence, don't parse for performance
    // responseParts を確認する。性能のため存在だけを確認し、中身は解析しない
    if (toolCall.responseParts && toolCall.responseParts.length > 0) {
      return true;
    }

    // Failed status should always emit result
    // 失敗状態なら（内容が無くても）必ず結果を出力する
    return toolCall.status === 'failed';
  };

  /**
   * Emits tool_use for a tool call if it hasn't been emitted yet.
   * （まだ出力していなければ、ツール呼び出しの tool_use を出力する。）
   * 【補足】出力されるのは status が executing / awaiting_approval のときだけ。完了済みの呼び出しは
   * fallbackStatus で 'executing' に上書きして tool_use を出せるようにしている。
   *
   * @param toolCall - The tool call information（ツール呼び出し情報）
   * @param fallbackStatus - Optional fallback status if toolCall.status should be overridden（toolCall.status を上書きする場合の代替ステータス。任意）
   */
  const emitToolUseIfNeeded = (
    toolCall: NonNullable<AgentResultDisplay['toolCalls']>[number],
    fallbackStatus?: 'executing' | 'awaiting_approval',
  ): void => {
    if (emittedToolUseIds.has(toolCall.callId)) {
      return;
    }

    const toolCallToEmit: NonNullable<AgentResultDisplay['toolCalls']>[number] =
      fallbackStatus
        ? {
            ...toolCall,
            status: fallbackStatus,
          }
        : toolCall;

    if (
      toolCallToEmit.status === 'executing' ||
      toolCallToEmit.status === 'awaiting_approval'
    ) {
      if (adapter.processSubagentToolCall) {
        adapter.processSubagentToolCall(toolCallToEmit, agentToolCallId);
        emittedToolUseIds.add(toolCall.callId);
      }
    }
  };

  /**
   * Emits tool_result for a tool call if it hasn't been emitted yet and has content.
   * （まだ出力しておらず内容がある場合に、ツール呼び出しの tool_result を出力する。）
   *
   * @param toolCall - The tool call information（ツール呼び出し情報）
   */
  const emitToolResultIfNeeded = (
    toolCall: NonNullable<AgentResultDisplay['toolCalls']>[number],
  ): void => {
    if (emittedToolResultIds.has(toolCall.callId)) {
      return;
    }

    if (!hasResultContent(toolCall)) {
      return;
    }

    // Mark as emitted even if we skip, to prevent duplicate emits
    // 重複出力を防ぐため、スキップした場合でも出力済みとして記録する
    // 【注意: 実装との差異】内容が無い場合は直前の hasResultContent() チェックで return しており記録されない。
    // 実際に記録されるのは、この後で出力する場合のみ。
    emittedToolResultIds.add(toolCall.callId);

    const request = buildRequest(toolCall);
    const response = buildResponse(toolCall);
    // For subagent tool results, we need to pass parentToolUseId
    // The adapter implementations accept an optional parentToolUseId parameter
    //
    // 日本語
    // サブエージェントのツール結果では parentToolUseId を渡す必要がある。
    // アダプターの実装は任意引数として parentToolUseId を受け取る。
    // 【補足】emitToolResult はインターフェースの必須メソッドなので、実際には常に if 側が実行される【推測】。
    if (
      'emitToolResult' in adapter &&
      typeof adapter.emitToolResult === 'function'
    ) {
      adapter.emitToolResult(request, response, agentToolCallId);
    } else {
      adapter.emitToolResult(request, response);
    }
  };

  /**
   * Processes a tool call, ensuring tool_use and tool_result are emitted exactly once.
   * （ツール呼び出しを処理し、tool_use と tool_result がそれぞれちょうど 1 回出力されるようにする。）
   *
   * @param toolCall - The tool call information（ツール呼び出し情報）
   * @param previousCall - The previous state of the tool call (if any)（そのツール呼び出しの直前の状態。あれば）
   */
  const processToolCall = (
    toolCall: NonNullable<AgentResultDisplay['toolCalls']>[number],
    previousCall?: NonNullable<AgentResultDisplay['toolCalls']>[number],
  ): void => {
    const isCompleted =
      toolCall.status === 'success' || toolCall.status === 'failed';
    const isExecuting =
      toolCall.status === 'executing' ||
      toolCall.status === 'awaiting_approval';
    const wasExecuting =
      previousCall &&
      (previousCall.status === 'executing' ||
        previousCall.status === 'awaiting_approval');

    // Emit tool_use if needed
    // 必要なら tool_use を出力する
    if (isExecuting) {
      // Normal case: tool call is executing or awaiting approval
      // 通常のケース: ツール呼び出しが実行中または承認待ち
      emitToolUseIfNeeded(toolCall);
    } else if (isCompleted && !emittedToolUseIds.has(toolCall.callId)) {
      // Edge case: tool call appeared with result already (shouldn't happen normally,
      // but handle it gracefully by emitting tool_use with 'executing' status first)
      // 例外的なケース: ツール呼び出しが最初から結果付きで現れた（通常は起きないが、
      // まず 'executing' 状態として tool_use を出力することで穏当に処理する）
      emitToolUseIfNeeded(toolCall, 'executing');
    } else if (wasExecuting && isCompleted) {
      // Status changed from executing to completed - ensure tool_use was emitted
      // 状態が実行中から完了に変わった。tool_use が出力済みであることを保証する
      emitToolUseIfNeeded(toolCall, 'executing');
    }

    // Emit tool_result if tool call is completed
    // ツール呼び出しが完了していれば tool_result を出力する
    if (isCompleted) {
      emitToolResultIfNeeded(toolCall);
    }
  };

  // 【補足】ツール実行側（Agent ツール）から出力更新のたびに呼ばれるコールバック本体。
  // 処理の流れ: 1) task_execution 型の表示データか確認 → 2) 内部ツール呼び出しの差分を処理
  // → 3) タスク全体の失敗/キャンセルをエラー結果として 1 回だけ出力 → 4) 初回はサブエージェントへの
  // プロンプトを user メッセージとして出力 → 5) 今回の状態を保存。
  const outputUpdateHandler = (
    callId: string,
    outputChunk: ToolResultDisplay,
  ) => {
    // Only process AgentResultDisplay (Task tool updates)
    // AgentResultDisplay（Task ツールの更新）だけを処理する
    if (
      typeof outputChunk === 'object' &&
      outputChunk !== null &&
      'type' in outputChunk &&
      outputChunk.type === 'task_execution'
    ) {
      const taskDisplay = outputChunk as AgentResultDisplay;
      const previous = previousTaskStates.get(callId);

      // Only process if adapter supports subagent APIs
      // アダプターがサブエージェント用 API をサポートする場合のみ処理する（未対応なら状態だけ保存）
      if (
        !adapter.processSubagentToolCall ||
        !adapter.emitSubagentErrorResult
      ) {
        previousTaskStates.set(callId, taskDisplay);
        return;
      }

      if (taskDisplay.toolCalls) {
        if (!previous || !previous.toolCalls) {
          // First time seeing tool calls - process all initial ones
          // 初めてツール呼び出しを見た場合: 最初の全件を処理する
          for (const toolCall of taskDisplay.toolCalls) {
            processToolCall(toolCall);
          }
        } else {
          // Compare with previous state to find new/changed tool calls
          // 直前の状態と比較し、新規または変化したツール呼び出しを見つける
          for (const toolCall of taskDisplay.toolCalls) {
            const previousCall = previous.toolCalls.find(
              (tc) => tc.callId === toolCall.callId,
            );
            processToolCall(toolCall, previousCall);
          }
        }
      }

      // Handle task-level errors (status: 'failed', 'cancelled')
      // タスク全体のエラー（status が 'failed' / 'cancelled'）を処理する
      if (
        taskDisplay.status === 'failed' ||
        taskDisplay.status === 'cancelled'
      ) {
        const previousStatus = previous?.status;
        // Only emit error result if status changed to failed/cancelled
        // 状態が failed/cancelled に変化したときだけエラー結果を出力する
        // 【補足】previousStatus が undefined（初回の更新）の場合は出力しない。
        if (
          previousStatus !== 'failed' &&
          previousStatus !== 'cancelled' &&
          previousStatus !== undefined
        ) {
          const errorMessage =
            taskDisplay.terminateReason ||
            (taskDisplay.status === 'cancelled'
              ? 'Task was cancelled'
              : 'Task execution failed');
          // Use subagent adapter's emitSubagentErrorResult method
          // サブエージェント用アダプターの emitSubagentErrorResult メソッドを使う
          adapter.emitSubagentErrorResult(errorMessage, 0, agentToolCallId);
        }
      }

      // Handle subagent initial message (prompt) in non-interactive mode with json/stream-json output
      // Emit when this is the first update (previous is undefined) and task starts
      //
      // 日本語
      // 非対話モードかつ json/stream-json 出力のとき、サブエージェントの最初のメッセージ（プロンプト）を扱う。
      // 最初の更新（previous が undefined）でタスクが開始したときに出力する。
      if (
        !previous &&
        taskDisplay.taskPrompt &&
        !config.isInteractive() &&
        (config.getOutputFormat() === OutputFormat.JSON ||
          config.getOutputFormat() === OutputFormat.STREAM_JSON)
      ) {
        // Emit the user message with the correct parent_tool_use_id
        // 正しい parent_tool_use_id を付けて user メッセージを出力する
        adapter.emitUserMessage(
          [{ text: taskDisplay.taskPrompt }],
          agentToolCallId,
        );
      }

      // Update previous state
      // 直前の状態を更新する
      previousTaskStates.set(callId, taskDisplay);
    }
  };

  // No longer need to attach adapter to handler - task.ts uses AgentResultDisplay.message instead
  // ハンドラーにアダプターを付ける必要はもう無い。task.ts は代わりに AgentResultDisplay.message を使う

  return {
    handler: outputUpdateHandler,
  };
}

/**
 * Converts function response parts to a string representation.
 * Handles functionResponse parts specially by extracting their output content.
 *
 * 日本語
 * 関数レスポンス（functionResponse）のパーツを文字列表現に変換する。
 * functionResponse パーツは特別扱いし、その出力内容を取り出す。
 * 【補足】response.output → response.error → '' の順で採用し、それ以外のパーツは JSON 文字列化して連結する。
 * 呼び出し元: nonInteractive/io/BaseJsonOutputAdapter.ts（tool_result の本文生成）。
 *
 * @param parts - Array of Part objects to convert（変換する Part の配列）
 * @returns String representation of the parts（パーツの文字列表現）
 */
export function functionResponsePartsToString(parts: Part[]): string {
  return parts
    .map((part) => {
      if ('functionResponse' in part) {
        const response = part.functionResponse?.response;
        const content = response?.['output'] ?? response?.['error'] ?? '';
        return content;
      }
      return JSON.stringify(part);
    })
    .join('');
}
