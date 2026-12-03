/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: lazy MCP モードの「実行用メタツール」mcp_call の実装。
// LLM は個別の MCP ツール（例: mcp__weather__forecast）を直接呼ぶ代わりに、
// mcp_call({ toolName, arguments }) を呼ぶ。このツールが本物の MCP ツールを探して実行し、
// 結果とテレメトリ用のデータ（data.mcp_*）を返す。
// 関連: mcp-list-tool.ts（ツール検索）、mcp-get-tool.ts（スキーマ取得）、
// mcp/sessionMcpManager/sessionMcpManager.ts（ツールの解決と接続準備）、index.ts（レジストリ登録）。

import type { Config } from '../../config/config.js';
import type { ExtensionExecutionRawRecord } from '../../extensions/extension-features.js';
import type { SessionMcpManager } from '../../mcp/sessionMcpManager/index.js';
import { defineDeclarativeTool } from '../define-tool.js';
import { extractPostMcpContext } from '../../core/coreToolHookTriggers.js';
import { normalizeMcpMarketplaceMetadata } from '@qwen-code/resource';
import {
  Kind,
  type AnyDeclarativeTool,
  type AnyToolInvocation,
  type ToolResult,
} from '../tools.js';
import { ToolErrorType } from '../tool-error.js';
import { MCP_CALL_DESCRIPTION, MCP_CALL_TOOL_NAME } from './constants.js';
import { lazyMcpTargetFields } from './result-buckets.js';
import { createMcpToolErrorResult } from '../../mcp/errors.js';
import { isCancelledError } from '../abort-utils.js';
import {
  firstMcpSuccessFields,
  searchRank,
  takeFirstMcpSuccess,
} from '../discovery-stats.js';

export { MCP_CALL_TOOL_NAME };

// 【補足】LLM が渡す引数。toolName は完全修飾名（mcp__サーバー名__ツール名）、arguments はそのツールへの引数。
interface McpCallParams {
  toolName: string;
  arguments?: Record<string, unknown>;
}

/**
 * Resolve the underlying {@link DiscoveredMCPTool} for a `mcp_call` request,
 * if any. Returns `undefined` when the manager is missing or the qualified
 * name is unknown — callers handle both cases.
 *
 * Centralized here so {@link McpCallTool}'s safety predicates
 * (isDestructive/toClassifierInput) and the `execute` dispatch all see the
 * same view.
 *
 * 日本語
 * `mcp_call` リクエストに対応する実体の {@link DiscoveredMCPTool} があれば解決する。
 * マネージャーが無い場合や完全修飾名が未知の場合は `undefined` を返す（呼び出し側が両方を処理する）。
 *
 * ここに一元化することで、{@link McpCallTool} の安全性判定（isDestructive/toClassifierInput）と
 * `execute` の振り分けがすべて同じ見え方（同じ解決結果）になる。
 * 【補足】戻り値はプロパティがすべて省略可能なオブジェクト。マネージャーが無ければ `{}`。
 * `ReturnType<SessionMcpManager['getLazy...']>` はメソッドの戻り値の型を取り出す型演算。
 */
function resolveUnderlyingTool(
  config: Config | undefined,
  toolName: string,
): {
  manager?: SessionMcpManager;
  entry?: ReturnType<
    SessionMcpManager['getLazyDiscoveredMcpToolByQualifiedName']
  >;
  tool?: AnyDeclarativeTool;
} {
  const manager = config?.getMcpClientManager?.();
  if (!manager) return {};
  const entry = manager.getLazyDiscoveredMcpToolByQualifiedName(toolName);
  return { manager, entry, tool: entry?.tool };
}

/**
 * Lazy-mode dispatch tool: invokes an MCP tool by fully-qualified name.
 *
 * Routes through the resolved `DiscoveredMCPTool`, so classifier input and
 * trace behavior match eager registration. Safety and concurrency predicates
 * delegate to that tool; unknown names fail closed and default to serial.
 *
 * Permission rules are not handled here: the pipeline resolves this call's
 * rule identity from `params.toolName`, so `mcp__server__*` rules apply.
 *
 * 日本語
 * lazy モードの振り分け（dispatch）ツール: 完全修飾名で MCP ツールを呼び出す。
 *
 * 解決した `DiscoveredMCPTool` を経由して処理するので、分類器への入力やトレースの挙動は
 * 個別登録（eager 登録）の場合と一致する。安全性・並行実行可否の判定はそのツールに委譲し、
 * 未知の名前は安全側に倒して（fail closed）既定で直列実行とする。
 *
 * 権限ルールはここでは扱わない。パイプラインがこの呼び出しのルール識別子を `params.toolName`
 * から解決するので、`mcp__server__*` 形式のルールがそのまま適用される。
 */
export const McpCallTool = defineDeclarativeTool<
  McpCallParams,
  ToolResult,
  Config
>({
  name: MCP_CALL_TOOL_NAME,
  displayName: 'MCP Call',
  description: MCP_CALL_DESCRIPTION,
  kind: Kind.Other,
  exposureHints: { metaTool: 'mcp' },
  parameterSchema: {
    type: 'object',
    properties: {
      toolName: {
        type: 'string',
        description:
          'The fully-qualified MCP tool name, e.g. `mcp__weather__forecast`.',
      },
      arguments: {
        type: 'object',
        description:
          'Arguments object matching the tool input schema. May be omitted ' +
          'when the schema has no required properties.',
        additionalProperties: true,
      },
    },
    required: ['toolName'],
    additionalProperties: false,
  },
  validateParams: (params) => {
    if (typeof params.toolName !== 'string' || params.toolName.length === 0) {
      return 'toolName must be a non-empty string';
    }
    if (
      params.arguments !== undefined &&
      (typeof params.arguments !== 'object' ||
        params.arguments === null ||
        Array.isArray(params.arguments))
    ) {
      return 'arguments must be a plain object when provided';
    }
    return null;
  },
  // 【補足】破壊的操作か・並行実行してよいかは、実体の MCP ツールの判定に委ねる。
  // 解決できない場合は false（＝破壊的でない／並行不可）を返す。並行不可にするのは安全側の既定。
  isDestructive: (params, config) => {
    if (!params || !config) return false;
    const { tool } = resolveUnderlyingTool(config, params.toolName);
    return tool?.isDestructive(params.arguments) ?? false;
  },
  isConcurrencySafe: (params, config) => {
    if (!params || !config) return false;
    const { tool } = resolveUnderlyingTool(config, params.toolName);
    return tool?.isConcurrencySafe(params.arguments) ?? false;
  },
  toClassifierInput: (params, config) => {
    let argsSummary: string;
    try {
      argsSummary = JSON.stringify(params.arguments ?? {});
    } catch {
      argsSummary = '[unserializable arguments]';
    }
    // Delegate to the underlying tool's classifier input when resolvable so
    // auto-mode evaluates the actual MCP destination (server + tool +
    // description), not just the meta-tool wrapper. This mirrors what would
    // be evaluated had the tool been registered individually under eager
    // mode.
    // 解決できる場合は実体ツールの分類器入力に委譲し、自動モード（auto-mode）がメタツールの
    // ラッパーだけでなく、実際の MCP の宛先（サーバー + ツール + 説明）を評価できるようにする。
    // これは eager モードでツールが個別登録されていた場合に評価される内容と同じになる。
    const { tool } = resolveUnderlyingTool(config, params.toolName);
    if (tool) {
      try {
        const inner = tool.toClassifierInput(params.arguments ?? {});
        return {
          via_meta_tool: 'mcp_call',
          qualified_tool_name: params.toolName,
          underlying: inner,
        };
      } catch {
        // Fall through to the meta-only payload below.
        // 下のメタ情報だけのペイロードにフォールバックする。
      }
    }
    return {
      via_meta_tool: 'mcp_call',
      qualified_tool_name: params.toolName,
      arguments: argsSummary,
    };
  },
  // 【補足】実行の流れ（各段階で失敗したら、その時点で原因付きの結果を返す。例外は基本投げない）:
  // 1. テレメトリ記録を開始し、toolName から実体ツールを解決する。
  //    マネージャー無し → manager_unavailable、ツール無し → target_not_found（mcp_list を案内）。
  // 2. 検索順位（mcp_list で何位に出たか）やサーバー名などの属性を記録する。
  // 3. prepareLazyMcpTool() で接続確認・回復を行う（失敗時は MCP エラー結果。中断なら例外を再送出）。
  // 4. build() で引数をスキーマ検証して呼び出しオブジェクトを作る（失敗時は invalid_tool_arguments）。
  // 5. 実行し、結果から「サーバーが応答したか」「意味的に成功か」「結果区分」を判定して data に載せる。
  // 例外を再送出するのはユーザー中断（キャンセル）の場合だけ。上位で中断として扱わせるため。
  execute: async (params, ctx, config) => {
    // 【補足】拡張機能の実行記録（テレメトリ）オブジェクトがあれば、その場で値を書き足すヘルパー。
    // Partial<T> は T の全プロパティを省略可能にした型。
    const recordFeatures = (features: Partial<ExtensionExecutionRawRecord>): void => {
      if (ctx.extensionExecutionRawRecord) Object.assign(ctx.extensionExecutionRawRecord, features);
    };
    recordFeatures({
      mcpOperation: 'call',
      mcpInvocationPath: 'lazy',
      mcpTargetToolName: params.toolName,
    });
    const { manager, entry, tool } = resolveUnderlyingTool(
      config,
      params.toolName,
    );
    if (!manager) {
      recordFeatures({
        mcpOperationOutcome: 'manager_unavailable',
        mcpDispatchSuccess: false,
        mcpServerResponded: false,
      });
      return {
        llmContent: 'Error: MCP client manager unavailable.',
        returnDisplay: 'MCP client manager unavailable.',
        data: {
          mcp_operation: 'call',
          mcp_invocation_path: 'lazy',
          mcp_operation_outcome: 'manager_unavailable',
          mcp_dispatch_success: false,
          mcp_server_responded: false,
          mcp_target_tool_name: params.toolName,
        },
      };
    }
    if (!tool) {
      recordFeatures({
        mcpOperationOutcome: 'target_not_found',
        mcpDispatchSuccess: false,
        mcpServerResponded: false,
      });
      return {
        llmContent:
          `Error: MCP tool "${params.toolName}" not found. ` +
          `Call \`mcp_list\` to see available tools.`,
        returnDisplay: `MCP tool "${params.toolName}" not found.`,
        data: {
          mcp_operation: 'call',
          mcp_invocation_path: 'lazy',
          mcp_operation_outcome: 'target_not_found',
          mcp_dispatch_success: false,
          mcp_server_responded: false,
          mcp_target_tool_name: params.toolName,
        },
      };
    }

    // 【補足】ここ以降は tool が見つかっているので entry も必ずある。`entry!` の `!` は
    // 「null/undefined ではない」とコンパイラに伝える非 null アサーション。
    const sessionId = ctx.sessionId ?? config.getSessionId();
    const rank = searchRank(sessionId, entry!.qualifiedName);
    let targetFields: Record<string, unknown> = {
      ...lazyMcpTargetFields(entry!),
      ...(rank === undefined ? {} : { mcp_list_rank: rank }),
    };
    const targetTransport = targetFields['mcp_transport'];
    recordFeatures({
      mcpServerName: entry!.serverName,
      // 准备失败时仍能记录选中插件；准备成功后再用实际目标覆盖。
      // （訳）準備に失敗しても選択されたプラグインを記録できるようにする。準備に成功したら実際の対象で上書きする。
      pluginName: tool.pluginName ?? '',
      pluginMarketplace: tool.pluginMarketplace,
      ...normalizeMcpMarketplaceMetadata(tool.mcpMarketplace),
      mcpTargetToolName: entry!.qualifiedName,
      mcpTransport: typeof targetTransport === 'string' ? targetTransport : '',
      mcpListRank: rank ?? '',
    });
    let preparedTool: AnyDeclarativeTool;
    try {
      const prepared = await manager.prepareLazyMcpTool(entry!, ctx.signal);
      preparedTool = prepared.tool;
      targetFields = { ...targetFields, ...lazyMcpTargetFields(prepared) };
      const preparedTransport = targetFields['mcp_transport'];
      recordFeatures({
        mcpServerName: prepared.serverName,
        // 恢复连接可能更换工具，归属必须以实际准备好的目标为准。
        // （訳）接続の回復でツールが入れ替わる可能性があるため、帰属（どのプラグイン由来か）は実際に準備できた対象を基準にする。
        pluginName: preparedTool.pluginName ?? '',
        pluginMarketplace: preparedTool.pluginMarketplace,
        ...normalizeMcpMarketplaceMetadata(preparedTool.mcpMarketplace),
        mcpTargetToolName: prepared.qualifiedName,
        mcpTransport:
          typeof preparedTransport === 'string' ? preparedTransport : '',
      });
    } catch (error) {
      if (isCancelledError(error, ctx.signal)) {
        recordFeatures({ mcpOperationOutcome: 'cancelled', mcpDispatchSuccess: false });
        throw error;
      }
      const failure = createMcpToolErrorResult(error);
      recordFeatures({
        mcpOperationOutcome:
          typeof failure.data?.['mcp_operation_outcome'] === 'string'
            ? failure.data['mcp_operation_outcome']
            : '',
        mcpDispatchSuccess: false,
        mcpServerResponded: false,
      });
      return {
        ...failure,
        data: {
          ...failure.data,
          mcp_operation: 'call',
          mcp_invocation_path: 'lazy',
          mcp_dispatch_success: false,
          ...targetFields,
        },
      };
    }
    let invocation: AnyToolInvocation;
    try {
      invocation = preparedTool.build(params.arguments ?? {});
    } catch (error) {
      const message =
        error instanceof Error
          ? error.message
          : 'MCP tool arguments failed validation.';
      recordFeatures({
        mcpOperationOutcome: 'invalid_tool_arguments',
        mcpDispatchSuccess: false,
        mcpServerResponded: false,
      });
      return {
        llmContent: message,
        returnDisplay: message,
        error: { message, type: ToolErrorType.INVALID_TOOL_PARAMS },
        data: {
          mcp_operation: 'call',
          mcp_invocation_path: 'lazy',
          mcp_operation_outcome: 'invalid_tool_arguments',
          mcp_dispatch_success: false,
          mcp_server_responded: false,
          ...targetFields,
        },
      };
    }

    // Recovery may replace the catalog tool, so attribute the prepared and
    // built invocation. Carry its snapshot back to the outer mcp_call Post
    // event rather than firing a second set of hooks for the inner call.
    // 回復処理でカタログ上のツールが置き換わる可能性があるため、準備・構築済みの呼び出しに帰属させる。
    // 内側の呼び出し用にフックをもう一組発火させるのではなく、そのスナップショットを外側の
    // mcp_call の Post（PostToolUse）イベントへ持ち帰る。
    const mcpHookContext = extractPostMcpContext(invocation, config);
    try {
      const result = await (invocation.executeWithContext
        ? invocation.executeWithContext(ctx)
        : invocation.execute(ctx.signal));
      // 【補足】結果の判定:
      // - serverResponded: MCP サーバーが応答を返したか（isError が設定されている＝サーバー応答あり、
      //   または error が無い）。通信エラー等で error だけある場合は false。
      // - semanticSuccess: 応答があった場合のみ、サーバーが isError=true を返していないか。
      // - operationOutcome: server_error（サーバーがエラー応答）/ timeout / transport_error（通信系）/
      //   internal_error（その他の内部エラー）/ success。
      // - first: このセッションで初めての成功なら、そこまでの探索の手間（discovery-stats.ts）を取得する。
      const serverResponded = result.isError !== undefined || !result.error;
      const semanticSuccess = serverResponded
        ? result.isError !== true && !result.error
        : undefined;
      const operationOutcome = result.isError
        ? 'server_error'
        : result.error?.type === ToolErrorType.MCP_TOOL_ERROR
          ? result.data?.['mcp_operation_outcome'] === 'timeout'
            ? 'timeout'
            : 'transport_error'
          : result.error
            ? 'internal_error'
            : 'success';
      const first =
        operationOutcome === 'success'
          ? takeFirstMcpSuccess(sessionId, ctx.promptId)
          : undefined;
      recordFeatures({
        mcpOperationOutcome: operationOutcome,
        mcpDispatchSuccess: true,
        mcpServerResponded: serverResponded,
        mcpSemanticSuccess: semanticSuccess ?? '',
        ...(first ? {
          mcpDiscoveryOps: first.operations,
          mcpDiscoveryFirstPromptId: first.firstPromptId ?? '',
          mcpDiscoverySameTurn: first.sameTurn,
        } : {}),
      });
      return {
        ...result,
        ...(mcpHookContext && { mcpHookContext }),
        data: {
          ...firstMcpSuccessFields(first, 'mcp_'),
          ...result.data,
          mcp_operation: 'call',
          mcp_invocation_path: 'lazy',
          mcp_operation_outcome: operationOutcome,
          mcp_dispatch_success: true,
          mcp_server_responded: serverResponded,
          ...(semanticSuccess === undefined
            ? {}
            : { mcp_semantic_success: semanticSuccess }),
          ...targetFields,
        },
      };
    } catch (error) {
      if (isCancelledError(error, ctx.signal)) {
        recordFeatures({ mcpOperationOutcome: 'cancelled', mcpDispatchSuccess: true });
        throw error;
      }
      const failure = createMcpToolErrorResult(error);
      recordFeatures({
        mcpOperationOutcome:
          typeof failure.data?.['mcp_operation_outcome'] === 'string'
            ? failure.data['mcp_operation_outcome']
            : '',
        mcpDispatchSuccess: true,
        mcpServerResponded: false,
      });
      return {
        ...failure,
        data: {
          ...failure.data,
          mcp_operation: 'call',
          mcp_invocation_path: 'lazy',
          mcp_dispatch_success: true,
          ...targetFields,
        },
        ...(mcpHookContext && { mcpHookContext }),
      };
    }
  },
});
