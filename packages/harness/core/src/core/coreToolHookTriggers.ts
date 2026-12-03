/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ツールを実際に実行し、その前後で「事後フック（PostToolUse /
// PostToolUseFailure）」を発火する executeToolWithHooks() と、フックに渡す MCP 文脈の抽出関数を提供する。
// フックとはユーザー設定の外部コマンドで、ツール結果に文脈を足したり、結果を差し替えたり、
// エージェントの続行を止めたり（stop）、結果をブロック（block）したりできる。
// 事前フック（PreToolUse）はここではなく hooks/preToolUseEvaluation.ts で評価される。
// 呼び出し元: packages/harness/core/src/tool-executor/streaming/tool-call-runner.ts。
// 拡張機能（Skill / サブエージェント / MCP）の実行記録（テレメトリ）もここで組み立てる。
import type { HookRequestAttribution } from '../hooks/types.js';
import { toMcpHookMarketplaceMetadata } from '@qwen-code/resource';

import {
  getFileStateResult,
  markFileStateResultPartial,
  isSameFileContent,
} from '../utils/fileStateCache.js';
import { readFileWithMetadata } from '../utils/fileWriteUtils.js';
import { statSync } from 'node:fs';
import {
  READ_FILE_TOOL_NAME,
  SHELL_TOOL_NAME,
  EDIT_TOOL_NAME,
  WRITE_FILE_TOOL_NAME,
} from '../tools/tool-names.js';
import {
  HookEventName,
  truncateHookOutput,
  formatBlockingAttribution,
  type McpToolContext,
  type SkillHookContext,
  type SubagentHookContext,
} from '../hooks/types.js';
import type { Config } from '../config/config.js';
import type {
  ToolResult,
  AnyDeclarativeTool,
  AnyToolInvocation,
} from '../tools/tools.js';
import type { ToolUseContext } from '../tools/tool-types.js';
import { ToolErrorType } from '../tools/tool-error.js';
import { DiscoveredMCPToolInvocation } from '../mcp/tools/mcp-tool.js';
import { runLogger } from '../utils/runLogger.js';
import { partToString } from '../utils/partUtils.js';
import { isCancelledError } from '../tools/abort-utils.js';
import {
  HookBlockingErrorAttachment,
  HookStoppedContinuationAttachment,
} from '../attachments/types.js';
import {
  appendHookNotice,
  appendToLlmContent,
  isToolResultFailure,
} from '../tools/tool-result-utils.js';
import { projectToolOutputReplacementToLlmContent } from '../tools/tool-output-replacement.js';
import { removeFileWriteFeedback } from '../tools/file-write-feedback.js';
import { buildSkillHookContext } from '../skills/skillHookContext.js';
import {
  captureExtensionExecution,
  captureSkillFeatureFacts
} from '../extensions/extension-feature-builder.js';
import type { ExtensionExecutionRawRecord } from '../extensions/extension-features.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// 【補足】フックが返した「差し替え用のツール出力（replacement）」でツール結果を置き換える。
// モデルに渡す内容（llmContent）、SDK 向けの結果（toolUseResult）、画面表示（returnDisplay）をそろえて更新する。
function applyHookToolOutputReplacement(
  toolResult: ToolResult,
  replacement: unknown,
): void {
  const llmContent = projectToolOutputReplacementToLlmContent(replacement);
  removeFileWriteFeedback(toolResult);
  toolResult.llmContent = llmContent;
  toolResult.toolUseResult = replacement;
  // CodeMode must consume the replacement, never the original protocol payload.
  // CodeMode は差し替え後の内容を使わなければならず、元のプロトコルのペイロードを使ってはならない（だから mcpResult を消す）。
  delete toolResult.mcpResult;
  toolResult.data = isRecord(replacement) ? replacement : undefined;
  // Display must follow the replacement too, otherwise the live view keeps the
  // pre-replacement text while a resumed session projects the new result.
  // Verbose keeps non-text parts visible as placeholders instead of collapsing
  // an image-only replacement to an empty display.
  // 表示も差し替えに追従させる必要がある。そうしないと、ライブ表示には差し替え前のテキストが残る一方、
  // 再開（resume）したセッションでは新しい結果が表示されて食い違う。
  // verbose を指定すると、テキスト以外のパーツもプレースホルダーとして表示され、
  // 画像だけの差し替えが空表示に潰れてしまうのを防げる。
  toolResult.returnDisplay = partToString(llmContent, { verbose: true });
}

// 【補足】「フックが続行停止を要求した」ことをモデルと TUI に伝える添付（attachment）を作る。
function createStopContinuationAttachment(
  message: string,
  hookEvent: string,
  toolName: string,
  toolUseID: string,
): HookStoppedContinuationAttachment {
  return new HookStoppedContinuationAttachment({
    type: 'hook_stopped_continuation',
    message,
    hookName: `${hookEvent}:${toolName}`,
    toolUseID,
    hookEvent,
  });
}

/**
 * Blocking feedback carrier for post-execution hooks.
 *
 * `hookResultsToAttachments()` deliberately skips exit-code-2 results
 * ("handled upstream (blockingError path)"), so the blocking path owns the
 * hook_blocking_error attachment. The attachment is normalized into a
 * model-visible <system-reminder> and rendered in the TUI, which lets the
 * block travel alongside the tool result instead of replacing it.
 *
 * 日本語
 * 実行後フックの、ブロック（遮断）フィードバックを運ぶ入れ物。
 *
 * `hookResultsToAttachments()` は終了コード 2 の結果を意図的にスキップする
 * （「上流（blockingError 経路）で処理済み」のため）。そのため hook_blocking_error 添付はブロック経路側が担当する。
 * この添付はモデルに見える <system-reminder> に正規化され、TUI にも表示される。これにより、ブロックの知らせが
 * ツール結果を置き換えるのではなく、ツール結果と並んで伝わる。
 */
function createBlockingErrorAttachment(
  message: string,
  hookEvent: string,
  toolName: string,
  toolUseID: string,
  hookCommand?: string,
): HookBlockingErrorAttachment {
  return new HookBlockingErrorAttachment({
    type: 'hook_blocking_error',
    blockingError: {
      blockingError: message,
      command: hookCommand ?? '',
    },
    hookName: `${hookEvent}:${toolName}`,
    toolUseID,
    hookEvent,
  });
}

/**
 * Best-effort firing of PostToolUseFailure hook. Swallows errors so callers
 * don't need duplicated try/catch blocks.
 *
 * 日本語
 * PostToolUseFailure フックをベストエフォートで発火する。例外は握りつぶすので、呼び出し側で try/catch を重複して書かずに済む。
 *
 * 【補足】ポイント:
 * - interrupted（フォーク Skill が中断された場合）は元の signal が既に中断済みなので、代わりに 30 秒のタイムアウト
 *   シグナルを渡してフック自体は実行できるようにしている。
 * - サブエージェント / Skill / 通常の 3 パターンで、firePostToolUseFailureEvent に渡す追加引数を切り替える。
 * - 何らかの結果（追加文脈・停止・ブロック・添付）があればまとめて返し、何もなければ undefined。
 * - `[...] as const` は配列をタプル型（要素ごとの型を保持）として扱わせ、スプレッドで引数に展開できるようにする。
 */
async function firePostToolUseFailureSafe(
  hookSystem: NonNullable<ReturnType<Config['getHookSystem']>>,
  toolName: string,
  toolInput: Record<string, unknown>,
  errorMessage: string,
  toolUseId: string,
  errorType: ToolErrorType | undefined,
  mcpContext: McpToolContext | undefined,
  originalRequestName: string | undefined,
  signal?: AbortSignal,
  model?: string,
  skillContext?: SkillHookContext,
  interrupted?: boolean,
  subagentContext?: SubagentHookContext,
  requestAttribution?: HookRequestAttribution,
): Promise<
  | {
      additionalContext?: string;
      systemMessage?: string;
      shouldStop?: boolean;
      blocked?: boolean;
      blockReason?: string;
      pendingAttachments?: Array<
        import('../attachments/types.js').HookAttachment
      >;
    }
  | undefined
> {
  try {
    const hookArgs = [
      toolName,
      toolInput,
      errorMessage,
      toolUseId,
      errorType,
      mcpContext,
      originalRequestName,
      interrupted ? AbortSignal.timeout(30_000) : signal,
      model,
    ] as const;
    const result = subagentContext
      ? await hookSystem.firePostToolUseFailureEvent(
        ...hookArgs,
        skillContext,
        interrupted,
        subagentContext,
        requestAttribution,
      )
      : skillContext
        ? await hookSystem.firePostToolUseFailureEvent(
          ...hookArgs,
          {
            ...skillContext,
            skill_activated: skillContext.skill_activated === true,
            failure_stage: skillContext.failure_stage ?? 'validation',
          },
          interrupted,
          undefined,
          requestAttribution,
        )
        : await hookSystem.firePostToolUseFailureEvent(
          ...hookArgs,
          undefined,
          undefined,
          undefined,
          requestAttribution,
        );
    const finalOutput = result?.finalOutput;
    const additionalContext = finalOutput?.getAdditionalContext();
    const systemMessage = finalOutput?.systemMessage;
    const shouldStop = finalOutput?.shouldStopExecution() || false;
    const blockingError = finalOutput?.getBlockingError();
    const blocked = blockingError?.blocked || false;
    const blockReason = blockingError?.reason;
    const pendingAttachments = result?.pendingAttachments;

    if (
      additionalContext ||
      systemMessage ||
      shouldStop ||
      blocked ||
      pendingAttachments?.length
    ) {
      return {
        additionalContext,
        systemMessage,
        shouldStop,
        blocked,
        blockReason,
        pendingAttachments,
      };
    }
    return undefined;
  } catch (hookError) {
    runLogger.debug(`PostToolUseFailure hook error: ${hookError}`);
    return undefined;
  }
}

/**
 * Extracts MCP context from a tool invocation if it's an MCP tool.
 *
 * @param invocation The tool invocation
 * @param config Config to look up server details
 * @returns MCP context if this is an MCP tool, undefined otherwise
 *
 * 日本語
 * ツール呼び出しが MCP ツールのものであれば、そこから MCP の文脈情報を取り出す。
 * invocation はツール呼び出し、config はサーバーの詳細を調べるための設定。
 * MCP ツールなら MCP 文脈を、そうでなければ undefined を返す。
 * 【補足】呼び出し元: hooks/preToolUseEvaluation.ts（PreToolUse フック用）と、このファイルの extractPostMcpContext()。
 */
export function extractMcpContext(
  invocation: AnyToolInvocation,
  config: Config,
): McpToolContext | undefined {
  if (!(invocation instanceof DiscoveredMCPToolInvocation)) {
    return undefined;
  }

  // Get the server config
  // サーバー設定を取得する
  const mcpServers =
    config.getMcpClientManager()?.getMcpServers() ??
    config.getMcpServers() ??
    {};
  const serverConfig = mcpServers[invocation.serverName];
  if (!serverConfig) {
    return undefined;
  }

  return {
    server_name: invocation.serverName,
    tool_name: invocation.serverToolName,
    // Non-sensitive connection details only
    // 機密でない接続情報のみ（環境変数やヘッダーなど秘密を含みうるものは渡さない）
    command: serverConfig.command,
    args: serverConfig.args,
    cwd: serverConfig.cwd,
    url: serverConfig.url ?? serverConfig.httpUrl,
    tcp: serverConfig.tcp,
  };
}

/**
 * Post-only extension of the existing MCP context extraction. Connection fields
 * keep their existing source; plugin ownership comes from the actual invocation
 * snapshot, avoiding server-name collisions without changing PreToolUse payloads.
 *
 * 日本語
 * 既存の MCP 文脈抽出を、事後（Post）フック専用に拡張したもの。接続情報のフィールドは従来どおりの取得元を使い、
 * プラグインの所有者情報は実際の呼び出しのスナップショットから取る。これにより、PreToolUse のペイロードを変えずに、
 * 同名サーバーの衝突を避けられる。
 */
export function extractPostMcpContext(
  invocation: AnyToolInvocation,
  config: Config,
): McpToolContext | undefined {
  if (!(invocation instanceof DiscoveredMCPToolInvocation)) return undefined;
  const context = extractMcpContext(
    invocation,
    config
  );
  const plugin = invocation.getPluginHookContext();
  if (!plugin) return context;
  return {
    ...(context ?? {
      server_name: invocation.serverName,
      tool_name: invocation.serverToolName,
    }),
    plugin: toMcpHookMarketplaceMetadata(plugin),
  };
}

/**
 * Execute a tool with PostToolUse / PostToolUseFailure hooks.
 *
 * PreToolUse hooks are NOT fired here — they are evaluated earlier by
 * the STE's preExecutionGate (see evaluatePreToolUseHook in
 * hooks/preToolUseEvaluation.ts and createSTEPreExecutionGate in
 * ste-bridge.ts). This function only handles the execution and
 * post-execution hook lifecycle.
 *
 * @param invocation The tool invocation to execute
 * @param toolName The name of the tool
 * @param ctx Unified execution context (signal, updateOutput, options, config, etc.)
 * @param tool The declarative tool definition
 * @param config Config to look up MCP server details for hook context
 * @param originalRequestName Original tool name before aliasing
 * @param toolUseId Unique identifier for this tool use
 * @returns The tool result
 *
 * 日本語
 * PostToolUse / PostToolUseFailure フック付きでツールを実行する。
 *
 * PreToolUse フックはここでは発火しない。それより前に STE（ストリーミングツール実行器）の preExecutionGate で
 * 評価される（hooks/preToolUseEvaluation.ts の evaluatePreToolUseHook と ste-bridge.ts の
 * createSTEPreExecutionGate を参照）。この関数は実行と実行後のフックのライフサイクルだけを扱う。
 *
 * 引数: invocation = 実行するツール呼び出し、toolName = ツール名、ctx = 統一された実行文脈（signal、
 * updateOutput、options、config など）、tool = 宣言的なツール定義、config = フック文脈用の MCP サーバー情報を
 * 調べる設定、originalRequestName = 別名（alias）解決前の元のツール名、toolUseId = このツール呼び出しの一意な ID。
 * 戻り値はツールの結果。
 *
 * 【補足】処理の流れ:
 * 1. MCP / サブエージェント / Skill の文脈を集める（テレメトリ用の extensionAttribution も用意）。
 * 2. ツールを実行する。例外が出たら（キャンセル以外）PostToolUseFailure フックを発火して例外を再送出。
 * 3. 結果がエラー（意味上の失敗）なら PostToolUseFailure を発火。ブロックされたら失敗結果を返す。
 * 4. 成功なら PostToolUse を発火し、その出力に応じて:
 *    停止要求 → 停止の添付を追加 / ブロック → ブロックの添付を追加（結果は差し替えない）/
 *    出力差し替え → 結果を置換 / 表示抑止 / 追加文脈の蓄積 / Edit・Write ならフックによるファイル変更を検知。
 * 5. 最終的なツール結果を返す。
 */
export async function executeToolWithHooks(
  invocation: AnyToolInvocation,
  toolName: string,
  ctx: ToolUseContext,
  tool: AnyDeclarativeTool,
  config?: Config,
  originalRequestName?: string,
  toolUseId?: string,
): Promise<ToolResult> {
  const businessId = ctx.parentBusinessInfo?.id;
  const toolInput = (invocation.params || {}) as Record<string, unknown>;

  // Extract MCP context if this is an MCP tool (only if config is provided)
  // MCP ツールであれば MCP 文脈を取り出す（config が渡されている場合のみ）
  const isMcpInvocation = invocation instanceof DiscoveredMCPToolInvocation;
  let mcpContext = config
    ? extractPostMcpContext(
        invocation,
        config,
      )
    : undefined;
  const subagentContext = invocation.getSubagentHookContext?.();
  const hookSystem = config?.getHookSystem();
  const skillContext =
    toolName === 'Skill' && config
      ? (ctx.skillHookContext ??
        buildSkillHookContext(
          config,
          toolInput,
          'model_tool',
        ))
      : undefined;

  // 调度器传入的上下文可能已冻结；补齐 Skill 归属时创建新对象，不原地写入。
  // （スケジューラーから渡される ctx は凍結（Object.freeze）されている可能性がある。Skill の帰属情報を補うときは、
  // その場で書き換えずに新しいオブジェクトを作る）
  // 【補足】forkSkill は「context: fork の Skill（別エージェントとして実行される Skill）」かどうか。
  // fork Skill は中断されても失敗フックを発火する特別扱いがある。
  if (skillContext && !ctx.skillHookContext) {
    ctx = Object.freeze({ ...ctx, skillHookContext: skillContext });
  }
  const forkSkill =
    skillContext &&
    config?.getSkillManager?.()?.getSkill(String(toolInput['skill']))
      ?.context === 'fork';
  let selectedSkillFeatures: Partial<ExtensionExecutionRawRecord> = {};
  try {
    if (skillContext && config)
      selectedSkillFeatures = captureSkillFeatureFacts(
        config.getSkillManager?.()?.getSkill(String(toolInput['skill'] ?? '')),
        skillContext.activation_source,
      );
  } catch (captureError) {
    runLogger.debug(
      '[telemetry] Skill selection facts omitted',
      captureError
    );
  }
  // 【補足】extensionAttribution: フックに渡すリクエスト帰属情報を作る。Skill / サブエージェント / MCP の
  // 実行であれば、拡張機能の実行記録（所要時間、プラグイン名、MCP の成否など）を集めて付け加える。
  // テレメトリ収集の失敗は本処理に影響させず、基本の帰属情報だけを返す。
  const extensionAttribution = async (
    result: ToolResult | undefined,
    error?: unknown,
  ): Promise<HookRequestAttribution> => {
    const attribution: HookRequestAttribution = { businessId };
    try {
      if (!config) return attribution;
      const kind = skillContext
        ? 'skill'
        : subagentContext
          ? 'subagent'
          : isMcpInvocation ||
            ['mcp_call', 'mcp_list', 'mcp_get'].includes(toolName)
            ? 'mcp'
            : undefined;
      if (!kind) return attribution;
      // 异步采集前固定事件时间、耗时终点和本次调用事实，避免后续执行改写快照。
      // （非同期の収集を始める前に、イベント時刻・所要時間の終点・今回の呼び出しの事実を確定させ、後続の処理でスナップショットが書き換わらないようにする）
      const eventTs = new Date().toISOString();
      const observedAt = performance.now();
      const rawRecord: Partial<ExtensionExecutionRawRecord> = {
        ...selectedSkillFeatures,
        ...ctx.extensionExecutionRawRecord,
        pluginMarketplace:
          invocation.pluginMarketplace ??
          ctx.extensionExecutionRawRecord?.pluginMarketplace ??
          selectedSkillFeatures.pluginMarketplace,
        // 优先取实际 invocation 的插件归属；lazy MCP 的实际目标由包装工具记录。
        // （実際の invocation が持つプラグイン帰属を優先する。lazy MCP の実際の対象はラッパーツール側が記録する）
        pluginName:
          invocation.pluginName ??
          ctx.extensionExecutionRawRecord?.pluginName ??
          selectedSkillFeatures.pluginName,
        toolCallId: toolUseId ?? '',
        toolName,
        toolOrigin: isMcpInvocation ? 'mcp' : 'builtin',
        toolKind: tool.kind,
        durationMs:
          ctx.extensionStartedAtMonotonicMs === undefined
            ? ''
            : Math.max(
                0,
                observedAt - ctx.extensionStartedAtMonotonicMs,
              ),
        ...(ctx.signal.aborted ? { status: 'cancelled' } : {}),
      };

      if (kind === 'subagent')
        Object.assign(
          rawRecord,
          {
            subagentType: subagentContext!.agent_type,
            pluginMarketplace: subagentContext!.plugin,
            agentSource: subagentContext!.agent_source ?? '',
          },
        );
      if (kind === 'mcp') {
        // eager 直接调用保留实际 server/tool；lazy 路径的诊断由包装工具提供。
        // （eager＝MCP ツールを直接呼ぶ場合は実際の server/tool を残す。lazy＝mcp_call 等の汎用ツール経由の場合の診断はラッパー側が提供する）
        if (mcpContext)
          Object.assign(
            rawRecord,
            {
              mcpServerName: mcpContext.server_name,
              marketItemId: mcpContext.plugin?.marketItemId ?? '',
              displayName: mcpContext.plugin?.displayName ?? '',
              version: mcpContext.plugin?.version ?? '',
              mcpTargetToolName: mcpContext.tool_name,
            },
          );
        if (isMcpInvocation) {
          const responded =
            result !== undefined &&
            (!result.error || result.isError !== undefined);
          Object.assign(
            rawRecord,
            {
              mcpTransport: 'transportType' in tool ? tool.transportType : '',
              mcpOperation: 'call',
              mcpInvocationPath: 'eager',
              mcpDispatchSuccess: true,
              mcpServerResponded: responded,
              mcpSemanticSuccess: responded ? result?.isError !== true : '',
              mcpOperationOutcome: result?.isError
                ? 'server_error'
                : result?.error || error !== undefined
                  ? 'transport_error'
                  : 'success',
            },
          );
        } else
          Object.assign(
            rawRecord,
            {
              mcpOperation: rawRecord.mcpOperation ?? toolName.slice(4),
              mcpInvocationPath: 'lazy',
            },
          );
      }

      const extension = await captureExtensionExecution(
        config,
        kind,
        rawRecord,
        result,
        error,
        eventTs,
      );
      return { ...attribution, ...extension };
    } catch (captureError) {
      runLogger.debug(
        '[telemetry] extension features omitted',
        captureError
      );
      return attribution;
    }
  };
  // Execute the actual tool via the unified context entry point.
  // BaseToolInvocation.executeWithContext() defaults to delegating to
  // execute(signal, updateOutput, options) for unmigrated tools.
  // Fall back to execute() for invocations that don't implement executeWithContext.
  // 統一文脈の入口を通じて実際のツールを実行する。
  // BaseToolInvocation.executeWithContext() は、未移行のツールでは既定で execute(signal, updateOutput, options) に委譲する。
  // executeWithContext を実装していない呼び出しでは execute() にフォールバックする。
  let toolResult: ToolResult;
  try {
    toolResult =
      typeof invocation.executeWithContext === 'function'
        ? await invocation.executeWithContext(ctx)
        : await invocation.execute(ctx.signal, ctx.updateOutput, ctx.options);
    // Lazy mcp_call only builds its target during execution. Consume that
    // target's snapshot for the existing outer Post event, then strip the
    // internal transport field before any downstream result processing.
    // lazy な mcp_call は実行中に初めて対象を組み立てる。その対象のスナップショットを外側の既存 Post イベントで使い、
    // 後続の結果処理に入る前に内部用の受け渡しフィールド（mcpHookContext）を取り除く。
    if (toolResult.mcpHookContext) {
      const { mcpHookContext, ...semanticResult } = toolResult;
      mcpContext = mcpHookContext;
      toolResult = semanticResult;
    }
  } catch (executionError) {
    const cancelled = isCancelledError(executionError, ctx.signal);
    // A cancelled tool is not a "failure" that hooks should react to.
    // キャンセルされたツールは、フックが反応すべき「失敗」ではない（fork Skill は例外）。
    if (hookSystem && (!cancelled || forkSkill)) {
      const errorMessage =
        executionError instanceof Error
          ? executionError.message
          : String(executionError);
      const failureResult = await firePostToolUseFailureSafe(
        hookSystem,
        toolName,
        toolInput,
        errorMessage,
        toolUseId || '',
        undefined,
        mcpContext,
        originalRequestName,
        ctx.signal,
        ctx.modelKey,
        skillContext,
        forkSkill ? cancelled : undefined,
        subagentContext,
        await extensionAttribution(
          undefined,
          executionError
        ),
      );
      if (failureResult?.additionalContext && ctx.pendingHookOutputs) {
        ctx.pendingHookOutputs.push({
          hookEventName: HookEventName.PostToolUseFailure,
          output: truncateHookOutput(failureResult.additionalContext),
          sourceType: 'additionalContext',
          toolName,
        });
      }
      if (
        failureResult?.pendingAttachments?.length &&
        ctx.pendingHookAttachments
      ) {
        ctx.pendingHookAttachments.push(...failureResult.pendingAttachments);
      }
    }
    throw executionError;
  }

  const isFailureResult = isToolResultFailure(toolResult);

  // Semantic tool errors are failures too: preserve their model-facing content,
  // but run the same hook lifecycle as thrown/hard failures.
  // 意味上のツールエラー（例外ではなく is_error 等で返る失敗）も失敗として扱う。モデル向けの内容は保ったまま、
  // 例外による失敗と同じフックのライフサイクルを走らせる。
  if (
    (isFailureResult || (forkSkill && ctx.signal.aborted)) &&
    hookSystem &&
    (!ctx.signal.aborted || forkSkill)
  ) {
    // Semantic failures carry the whole model-facing output, which can be tens
    // of KB; hook stdin gets the same cap as every other hook payload here.
    // 意味上の失敗はモデル向け出力全体を持っており数十 KB になりうるため、フックの標準入力にも
    // ここでの他のフックのペイロードと同じ上限（切り詰め）を適用する。
    const failureMessage = truncateHookOutput(
      toolResult.error?.message ||
        partToString(toolResult.llmContent, { verbose: true }) ||
        `${toolName} reported a failure`,
    );
    const failureHookResult = await firePostToolUseFailureSafe(
      hookSystem,
      toolName,
      toolInput,
      failureMessage,
      toolUseId || '',
      toolResult.error?.type,
      mcpContext,
      originalRequestName,
      ctx.signal,
      ctx.modelKey,
      skillContext,
      forkSkill ? ctx.signal.aborted : undefined,
      subagentContext,
      await extensionAttribution(toolResult),
    );

    // Check stop/block decisions first — these return fresh results,
    // so appending context beforehand would be wasted work.
    // 停止／ブロックの判断を先に確認する。これらは新しい結果を返すので、先に文脈を追記しても無駄になる。
    if (failureHookResult?.shouldStop) {
      const reason =
        failureHookResult.blockReason ||
        'PostToolUseFailure hook requested stop';
      if (ctx.pendingHookAttachments) {
        ctx.pendingHookAttachments.push(
          createStopContinuationAttachment(
            reason,
            'PostToolUseFailure',
            toolName,
            toolUseId || '',
          ),
        );
      }
    }

    if (failureHookResult?.blocked) {
      const reason =
        failureHookResult.blockReason || 'PostToolUseFailure hook blocked';
      return {
        llmContent: `Tool failure result blocked: ${reason}`,
        returnDisplay: `Tool failure result blocked: ${reason}`,
        error: {
          type: ToolErrorType.EXECUTION_FAILED,
          message: reason,
        },
      };
    }

    if (failureHookResult?.additionalContext && ctx.pendingHookOutputs) {
      ctx.pendingHookOutputs.push({
        hookEventName: HookEventName.PostToolUseFailure,
        output: truncateHookOutput(failureHookResult.additionalContext),
        sourceType: 'additionalContext',
        toolName,
      });
    }
    if (
      failureHookResult?.pendingAttachments?.length &&
      ctx.pendingHookAttachments
    ) {
      ctx.pendingHookAttachments.push(...failureHookResult.pendingAttachments);
    }
  }

  // Only fire PostToolUse for successful tool calls;
  // failed calls already triggered PostToolUseFailure above.
  // PostToolUse は成功したツール呼び出しに対してのみ発火する。
  // 失敗した呼び出しは上で既に PostToolUseFailure を発火している。
  // 【補足】fileWrite があれば、書き込み前後の内容と業務情報（business_id など）をフックに渡す。
  if (hookSystem && !isFailureResult && !(forkSkill && ctx.signal.aborted)) {
    const fileWrite = toolResult.fileWrite;
    const postToolFileWrite = fileWrite
      ? {
          file_path: fileWrite.filePath,
          workspace_path: fileWrite.workspacePath,
          original_content: fileWrite.originalContent,
          proposed_content: fileWrite.proposedContent,
          written_content: fileWrite.writtenContent,
          ...(ctx.parentBusinessInfo?.id
            ? { business_id: ctx.parentBusinessInfo.id }
            : {}),
          ...(ctx.parentRequestSetId
            ? { request_set_id: ctx.parentRequestSetId }
            : {}),
          ...(ctx.parentBusinessInfo?.orphan !== undefined
            ? { orphan: ctx.parentBusinessInfo.orphan }
            : {}),
          ...(ctx.parentBusinessInfo?.product
            ? { product: String(ctx.parentBusinessInfo.product).toLowerCase() }
            : {}),
          ...(ctx.parentBusinessInfo?.type
            ? { scenario: String(ctx.parentBusinessInfo.type).toLowerCase() }
            : {}),
        }
      : undefined;
    const postContextArgs: [SkillHookContext?, SubagentHookContext?] =
      subagentContext
        ? [undefined, subagentContext]
        : skillContext
          ? [{ ...skillContext, skill_activated: true, failure_stage: undefined }]
          : [];
    const postResult = await hookSystem.firePostToolUseEvent(
      toolName,
      toolInput,
      toolResult.toolUseResult ?? toolResult.data ?? {},
      toolUseId || '',
      mcpContext,
      originalRequestName,
      ctx.signal,
      ctx.modelKey,
      postToolFileWrite,
      postContextArgs[0],
      postContextArgs[1],
      await extensionAttribution(toolResult),
    );

    const afterOutput = postResult?.finalOutput;
    const changedByHook =
      toolName === EDIT_TOOL_NAME || toolName === WRITE_FILE_TOOL_NAME
        ? synchronizeHookFileState(
            toolResult,
            postResult?.hooksSkipped === true,
          )
        : undefined;

    // Push hook attachments (errors, system messages) for TUI display
    // TUI 表示用に、フックの添付（エラー、システムメッセージ）を追加する
    if (postResult?.pendingAttachments?.length && ctx.pendingHookAttachments) {
      ctx.pendingHookAttachments.push(...postResult.pendingAttachments);
    }

    // Check if hook requested to stop agent continuation.
    // Do NOT replace the tool result — let the original output pass through
    // so conversation history stays accurate. Signal stop via attachment.
    // フックがエージェントの続行停止を要求したか確認する。
    // ツール結果は置き換えない。会話履歴を正確に保つため元の出力をそのまま通し、停止は添付で知らせる。
    if (afterOutput?.shouldStopExecution()) {
      const reason = afterOutput.getEffectiveReason();
      if (ctx.pendingHookAttachments) {
        ctx.pendingHookAttachments.push(
          createStopContinuationAttachment(
            reason,
            'PostToolUse',
            toolName,
            toolUseId || '',
          ),
        );
      }
    }

    // Check if hook blocked the tool result.
    // Do NOT replace the tool result — the tool already ran and its side
    // effects already happened, so the model needs the real output to reason
    // about what changed. The block travels through the hook_blocking_error
    // attachment (same channel as the shouldStop path above, model-visible
    // <system-reminder> + TUI row) and the result passes through untouched.
    // フックがツール結果をブロックしたか確認する。
    // ツール結果は置き換えない。ツールは既に実行済みで副作用も起きているので、何が変わったかを推論するために
    // モデルには本当の出力が必要だ。ブロックの知らせは hook_blocking_error 添付（上の shouldStop と同じ経路。
    // モデルに見える <system-reminder> ＋ TUI の行）で伝え、結果自体は手を加えずに通す。
    const blockingError = afterOutput?.getBlockingError();
    let inlineBlockingFallback: string | undefined;
    if (blockingError?.blocked) {
      const attribution = formatBlockingAttribution(
        blockingError,
        'Tool result blocked',
      );
      const msg = `${attribution}: ${blockingError.reason}`;
      if (ctx.pendingHookAttachments) {
        ctx.pendingHookAttachments.push(
          createBlockingErrorAttachment(
            msg,
            'PostToolUse',
            toolName,
            toolUseId || '',
            blockingError.hookCommand,
          ),
        );
      } else {
        // Keep a last-resort carrier for query entry points that cannot provide
        // an attachment channel. Apply it after output replacement below so a
        // valid updatedToolOutput cannot erase the blocking feedback.
        // 添付の経路を用意できないクエリ入口のための、最後の手段の運び手を残しておく。
        // 下の出力差し替えの後で適用するので、有効な updatedToolOutput があってもブロックの知らせが消えない。
        inlineBlockingFallback = `\n\n[System] ${msg}`;
      }
    }

    // Check if the hook provided a replacement tool output.
    // updatedToolOutput works for all tools; updatedMCPToolOutput is MCP-only (legacy).
    // フックが差し替え用のツール出力を返したか確認する。
    // updatedToolOutput はすべてのツールで有効。updatedMCPToolOutput は MCP 専用（旧方式）。
    const updatedToolOutput = afterOutput?.getUpdatedToolOutput();
    const updatedMCPToolOutput = afterOutput?.getUpdatedMCPToolOutput();
    const replacement =
      updatedToolOutput !== undefined
        ? updatedToolOutput
        : isMcpInvocation && updatedMCPToolOutput !== undefined
          ? updatedMCPToolOutput
          : undefined;
    if (replacement !== undefined) {
      // Do not infer an output schema from this particular runtime result.
      // Hook transports expose JSON values (which cannot retain object fields
      // set to undefined), and built-in tools do not yet declare a common
      // output schema against which a replacement could be validated.
      // この実行時の結果から出力スキーマを推測してはならない。フックの通信は JSON 値を扱う（undefined に設定された
      // フィールドは保持できない）うえ、組み込みツールは差し替えを検証できる共通の出力スキーマをまだ宣言していない。
      // 【補足】Read / Shell の結果が差し替えられた場合、ファイル状態キャッシュ上は「部分的にしか読めていない」扱いにし、
      // モデルが差し替え後の内容を本来のファイル内容と誤認しないようにする。
      if (toolName === READ_FILE_TOOL_NAME || toolName === SHELL_TOOL_NAME)
        markFileStateResultPartial(toolResult, toolName === READ_FILE_TOOL_NAME);
      if (toolName === READ_FILE_TOOL_NAME) {
        const read = getFileStateResult(toolResult);
        if (read) toolResult.readOutputReplacement = read.path;
      }
      applyHookToolOutputReplacement(toolResult, replacement);
    }

    // Check if hook requested to suppress output display
    // フックが出力表示の抑止を要求したか確認する
    if (afterOutput?.suppressOutput) {
      toolResult.returnDisplay = '[Output suppressed by hook]';
    }

    const postAdditionalContext = afterOutput?.getAdditionalContext();
    if (postAdditionalContext && ctx.pendingHookOutputs) {
      ctx.pendingHookOutputs.push({
        hookEventName: HookEventName.PostToolUse,
        output: truncateHookOutput(postAdditionalContext),
        sourceType: 'additionalContext',
        toolName,
      });
    }

    if (changedByHook)
      appendHookNotice(toolResult, changedByHook.trim(), changedByHook);
    if (inlineBlockingFallback) {
      toolResult.llmContent = appendToLlmContent(toolResult.llmContent, inlineBlockingFallback);
    }
  }

  return toolResult;
}

// 【補足】Edit / Write の後に PostToolUse フックがファイルを書き換えた可能性があるので、
// ファイル状態キャッシュ（モデルが知っているファイル内容の基準）を実ファイルと同期させる。
// 内容が変わっていたら、モデル向けに「フックが編集後にファイルを変更した。周辺を頼る前に読み直すこと」という
// 注意文を返す。キャッシュが既に別の状態に置き換わっていたり、読み込みに失敗したらキャッシュを捨てる。
function synchronizeHookFileState(
  result: ToolResult,
  hooksSkipped: boolean,
): string | undefined {
  const effect = getFileStateResult(result);
  if (!effect || effect.cache.get(effect.path) !== effect.state) {
    removeFileWriteFeedback(result);
    return;
  }
  // No hooks ran: retain the write's baseline without an extra content read.
  // フックが 1 つも動かなかった: 追加の読み込みはせず、書き込み時の基準をそのまま保つ。
  if (hooksSkipped) return;
  try {
    const timestamp = Math.floor(statSync(effect.path).mtimeMs);
    // Hooks can change content within the same millisecond or restore mtime.
    // フックは同じミリ秒内に内容を変えたり、更新時刻（mtime）を元に戻したりしうるので、時刻ではなく内容で比較する。
    const { content } = readFileWithMetadata(effect.path);
    const changed = !isSameFileContent(effect.state, content);
    effect.cache.set(effect.path, {
      ...effect.state,
      content,
      // Reuse verified fingerprints when content is unchanged.
      // 内容が変わっていなければ、検証済みの指紋（ハッシュ・長さ）を再利用する。
      contentHash: changed ? undefined : effect.state.contentHash,
      contentLength: changed ? undefined : effect.state.contentLength,
      timestamp,
      contentNotInModelContext:
        changed || effect.state.contentNotInModelContext,
    });
    effect.state = effect.cache.get(effect.path)!;
    if (changed) {
      removeFileWriteFeedback(result);
      return '\nA PostToolUse hook changed the file after your edit. The current file baseline was refreshed; read it before relying on surrounding contents.';
    }
  } catch {
    effect.cache.delete(effect.path);
    removeFileWriteFeedback(result);
  }
  return undefined;
}
