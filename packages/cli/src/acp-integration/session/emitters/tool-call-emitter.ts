/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ツール呼び出しに関する ACP 更新（`tool_call` 開始 / `tool_call_update`
// 結果・エラー・進捗・ライフサイクル）を組み立てて送る統一エミッター。ライブ実行（Session.ts）・
// 履歴リプレイ（history-replayer.ts）・サブエージェント追跡（SubAgentTracker.ts）がそれぞれ
// `new ToolCallEmitter(ctx)` で生成して使い、どの経路でも同じ形式のフレームになるようにしている。
// 実際のフレーム形状は @qwen-code/acp-bridge/transcriptReplay の createTranscriptToolCall* 関数に委譲する。
// 【補足】TodoWrite ツールはツールカードとしては送らず、結果を PlanEmitter 経由の `plan` 更新に変換する。
// また「準備中（phase: 'preparing'）」のカード（tool-call-preparation-tracker.ts が先行表示する）を管理する。
import type { ToolLifecycleEvent } from '@qwen-code/qwen-code-core';

import { BaseEmitter } from './base-emitter.js';
import { PlanEmitter } from './PlanEmitter.js';
import type {
  SessionEmitterContext,
  ToolCallStartParams,
  ToolCallResultParams,
  ResolvedToolMetadata,
  SubagentMeta,
  AgentIdentity,
} from '../types.js';
import { hasFullSessionContext } from '../types.js';
import type {
  ToolCallContent,
  ToolCallLocation,
  ToolKind,
} from '@agentclientprotocol/sdk';
import {
  formatVisionBridgeNoticeDisplay,
  isVisionBridgeNoticeDisplay,
  toolResultBoundaryArtifact,
  ToolNames,
  Kind,
  createToolLifecycle,
  createDebugLogger,
} from '@qwen-code/qwen-code-core';
import {
  createTranscriptToolLifecycleUpdate,
  createTranscriptToolCallResultUpdate,
  createTranscriptToolCallStartUpdate,
} from '@qwen-code/acp-bridge/transcriptReplay';
import { sanitizeTerminalText } from '../../../ui/utils/textUtils.js';
import { associateAcpToolResultArtifact } from '../../../nonInteractive/tool-result-boundary-diagnostics.js';

const debugLogger = createDebugLogger('TOOL_CALL_EMITTER');

// 【補足】コアのツール種別（Kind 列挙型）→ ACP の ToolKind 文字列への対応表。
// `Record<Kind, ToolKind>` なので、Kind に値が追加されたのにここへ追加し忘れるとコンパイルエラーになる。
const KIND_MAP: Record<Kind, ToolKind> = {
  [Kind.Read]: 'read',
  [Kind.Edit]: 'edit',
  [Kind.Delete]: 'delete',
  [Kind.Move]: 'move',
  [Kind.Search]: 'search',
  [Kind.Execute]: 'execute',
  [Kind.Think]: 'think',
  [Kind.Fetch]: 'fetch',
  // ACP defines no 'agent' ToolKind (verified through @agentclientprotocol/sdk
  // 0.25.1). The daemon's ClientSideConnection Zod-validates every session/update
  // and session/request_permission from the `qwen --acp` child before fanning out
  // to SSE clients, so emitting 'agent' is rejected at that hop and the frame is
  // dropped. Map the internal Kind.Agent to 'other' on the wire to stay
  // protocol-valid; dedicated agent UI is delivered out-of-band (via _meta.toolName)
  // in a follow-up rather than via a kind the protocol can't carry.
  //
  // 日本語
  // ACP には 'agent' という ToolKind が定義されていない（@agentclientprotocol/sdk 0.25.1 で確認済み）。
  // デーモンの ClientSideConnection は、`qwen --acp` 子プロセスからのすべての session/update と
  // session/request_permission を SSE クライアントへ配信する前に Zod でスキーマ検証するため、
  // 'agent' を送るとその中継点で拒否され、フレームが捨てられる。プロトコル上有効であり続けるよう、
  // 内部の Kind.Agent は通信上 'other' に対応付ける。専用のエージェント UI は、プロトコルが運べない kind を
  // 使うのではなく、後続の対応で帯域外（_meta.toolName 経由）で提供する。
  [Kind.Agent]: 'other',
  [Kind.Other]: 'other',
};

// 【補足】resultDisplay が Agent ツールの実行表示（type: 'task_execution'）なら、その toolCalls の各要素から
// boundaryArtifact キーを取り除いたコピーを返す（rawOutput としてクライアントへ送る値から内部用の成果物情報を除くため）。
// 該当キーが無ければ元のオブジェクトをそのまま返し、元データは変更しない。
// `'type' in resultDisplay` は in 演算子による型の絞り込み（unknown からプロパティを安全に読むため）。
function stripBoundaryArtifactsFromRawOutput(resultDisplay: unknown): unknown {
  if (
    typeof resultDisplay !== 'object' ||
    resultDisplay === null ||
    !('type' in resultDisplay) ||
    resultDisplay.type !== 'task_execution' ||
    !('toolCalls' in resultDisplay) ||
    !Array.isArray(resultDisplay.toolCalls)
  ) {
    return resultDisplay;
  }

  let changed = false;
  const toolCalls = resultDisplay.toolCalls.map((toolCall) => {
    if (
      typeof toolCall !== 'object' ||
      toolCall === null ||
      !('boundaryArtifact' in toolCall)
    ) {
      return toolCall;
    }
    const rawOutputToolCall: Record<string, unknown> = { ...toolCall };
    delete rawOutputToolCall['boundaryArtifact'];
    changed = true;
    return rawOutputToolCall;
  });

  return changed ? { ...resultDisplay, toolCalls } : resultDisplay;
}

/**
 * Unified tool call event emitter.
 *
 * Handles tool_call and tool_call_update for ALL flows:
 * - Normal tool execution in runTool()
 * - History replay in HistoryReplayer
 * - SubAgent tool tracking in SubAgentTracker
 *
 * This ensures consistent behavior across all tool event sources,
 * including special handling for tools like TodoWriteTool.
 *
 * 日本語
 * ツール呼び出しイベントの統一エミッター。
 *
 * すべての経路の tool_call と tool_call_update を扱う:
 * - runTool() での通常のツール実行
 * - HistoryReplayer での履歴リプレイ
 * - SubAgentTracker でのサブエージェントのツール追跡
 *
 * これにより、TodoWriteTool のようなツールの特別扱いも含め、すべてのツールイベント発生源で一貫した挙動になる。
 * 【補足】現在の Session.ts では共有エージェントループ経由（acp-tool-batch.ts の runAcpToolBatch）からも使われる。
 * preparedCallIds は「準備中」カードを送信済みの callId 集合、preparedLifecycles は準備中のまま破棄された
 * ときにライフサイクル終了を送るための記録器。
 */
export class ToolCallEmitter extends BaseEmitter {
  private readonly planEmitter: PlanEmitter;
  private readonly preparedCallIds = new Set<string>();
  private readonly preparedLifecycles = new Map<
    string,
    ReturnType<typeof createToolLifecycle>
  >();

  constructor(ctx: SessionEmitterContext) {
    super(ctx);
    this.planEmitter = new PlanEmitter(ctx);
  }

  /**
   * Emits a tool call start event.
   *
   * 日本語
   * ツール呼び出しの開始イベントを送出する。
   * 【注意: 実装との差異】この JSDoc は直下の emitLifecycle() ではなく、その次の emitStart() の説明に
   * なっている（位置がずれている）。emitLifecycle() はツールのライフサイクルイベント（テレメトリ用の
   * 開始・終了段階）を送るメソッドで、TodoWrite の場合とセッション破棄済みの場合は送らない。
   * emitStart() は「準備中」カードの二重送信を防ぎ、準備中カードを本開始で更新する場合は
   * asUpdate（tool_call ではなく tool_call_update として送る）にする。
   *
   * @param params - Tool call start parameters（ツール呼び出し開始のパラメータ）
   * @returns true if event was emitted, false if skipped (e.g., TodoWriteTool)（送出したら true、スキップしたら false（例: TodoWriteTool））
   */
  async emitLifecycle(event: ToolLifecycleEvent): Promise<void> {
    if (
      this.isTodoWriteTool(event.toolName) ||
      (hasFullSessionContext(this.ctx) && this.ctx.isDisposed?.())
    )
      return;
    await this.sendUpdate(createTranscriptToolLifecycleUpdate(event));
  }

  async emitStart(params: ToolCallStartParams): Promise<boolean> {
    // Skip tool_call for TodoWriteTool - plan updates sent on result
    // TodoWriteTool の tool_call は送らない — プラン更新は結果の時点で送る
    if (this.isTodoWriteTool(params.toolName)) {
      return false;
    }
    if (
      params.phase === 'preparing' &&
      this.preparedCallIds.has(params.callId)
    ) {
      return false;
    }

    if (params.phase === 'preparing' && hasFullSessionContext(this.ctx)) {
      this.preparedLifecycles.set(
        params.callId,
        createToolLifecycle(this.ctx.config, params.callId, params.toolName),
      );
    } else if (params.phase !== 'preparing') {
      this.preparedLifecycles.delete(params.callId);
    }
    const { title, locations, kind } = this.resolveToolMetadata(
      params.toolName,
      params.args,
    );
    const provenance = ToolCallEmitter.resolveToolProvenance(
      params.toolName,
      params.subagentMeta,
    );
    const updatesPreparedCall =
      params.phase !== 'preparing' &&
      this.preparedCallIds.delete(params.callId);

    await this.sendUpdate(
      createTranscriptToolCallStartUpdate({
        toolName: params.toolName,
        callId: params.callId,
        status: params.status || 'pending',
        args: params.args,
        metadata: { title, locations, kind },
        timestamp: params.timestamp,
        asUpdate: updatesPreparedCall,
        extra: {
          ...(params.startedAt !== undefined
            ? { startedAt: params.startedAt }
            : {}),
          ...(params.phase ? { phase: params.phase } : {}),
          ...(params.toolName === ToolNames.AGENT && !params.subagentMeta
            ? { subagentSessionReady: false }
            : {}),
          ...params.subagentMeta,
          provenance: provenance.provenance,
          ...(provenance.serverId ? { serverId: provenance.serverId } : {}),
        },
      }),
    );
    if (params.phase === 'preparing') {
      this.preparedCallIds.add(params.callId);
    }

    return true;
  }

  /**
   * Emits a terminal frame when a prepared tool call is discarded before
   * execution. TodoWrite remains represented exclusively by plan updates.
   *
   * 日本語
   * 準備中だったツール呼び出しが実行前に破棄されたとき、終端フレーム（status: failed、
   * `_meta.preparationDiscarded: true`）を送出する。TodoWrite は引き続きプラン更新だけで表現する（何も送らない）。
   * 【補足】呼び出し元: tool-call-preparation-tracker.ts（準備中カードを出したが実際の呼び出しにならなかった場合）。
   *
   * @param callId - ID of the prepared tool call（準備中だったツール呼び出しの ID）
   * @param toolName - Name of the prepared tool（準備中だったツールの名前）
   */
  async emitPreparationDiscarded(
    callId: string,
    toolName: string,
  ): Promise<void> {
    if (this.isTodoWriteTool(toolName)) return;

    this.preparedCallIds.delete(callId);
    const lifecycle = this.preparedLifecycles
      .get(callId)
      ?.finish('cancelled', 'not_started');
    this.preparedLifecycles.delete(callId);
    if (lifecycle) {
      await this.emitLifecycle(lifecycle).catch((error) =>
        debugLogger.debug('Failed to emit discarded tool lifecycle', error),
      );
    }
    const provenance = ToolCallEmitter.resolveToolProvenance(toolName);
    await this.sendUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: callId,
      status: 'failed',
      content: [],
      _meta: {
        toolName,
        phase: 'preparing',
        preparationDiscarded: true,
        provenance: provenance.provenance,
        ...(provenance.serverId ? { serverId: provenance.serverId } : {}),
      },
    });
  }

  /**
   * Emits a tool call result event.
   * Handles TodoWriteTool specially by routing to plan updates.
   *
   * 日本語
   * ツール呼び出しの結果イベントを送出する。
   * TodoWriteTool はプラン更新へ回すことで特別扱いする。
   * 【補足】TodoWrite 以外では、Agent ツールの表示から内部用成果物情報を除き、ビジョンブリッジ通知があれば
   * 本文の先頭に付け（buildToolResultContentPrefix）、出力ファイル等の成果物（artifact）情報を
   * associateAcpToolResultArtifact で更新フレームに関連付けてから送る。
   * サブエージェント内の TodoWrite や失敗した TodoWrite はプランを送らない（親セッションのプランを上書きしないため【推測】）。
   *
   * @param params - Tool call result parameters（ツール呼び出し結果のパラメータ）
   */
  async emitResult(params: ToolCallResultParams): Promise<void> {
    // Handle TodoWriteTool specially - send plan update instead
    // TodoWriteTool は特別扱い — 代わりにプラン更新を送る
    if (this.isTodoWriteTool(params.toolName)) {
      if (params.subagentMeta) return;
      if (!params.success) return;
      const plan = this.planEmitter.extractPlan(
        params.resultDisplay,
        params.args,
      );
      // Match original behavior: send plan even if empty when args['todos'] exists
      // This ensures the UI is updated even when all todos are removed
      // 元の挙動に合わせる: args['todos'] が存在すれば、空でもプランを送る。
      // これにより、すべての todo が削除された場合でも UI が更新される。
      if (
        plan &&
        (plan.todos.length > 0 ||
          (params.args && Array.isArray(params.args['todos'])))
      ) {
        await this.planEmitter.emitPlan(plan, params.callId);
      }
      return; // Skip tool_call_update for TodoWriteTool （TodoWriteTool の tool_call_update は送らない）
    }

    this.preparedCallIds.delete(params.callId);
    this.preparedLifecycles.delete(params.callId);
    const provenance = ToolCallEmitter.resolveToolProvenance(
      params.toolName,
      params.subagentMeta,
    );
    const update = createTranscriptToolCallResultUpdate({
      toolName: params.toolName,
      callId: params.callId,
      success: params.success,
      message: params.message,
      resultDisplay: stripBoundaryArtifactsFromRawOutput(params.resultDisplay),
      errorMessage: params.error?.message,
      artifacts: params.artifacts,
      contentPrefix: buildToolResultContentPrefix(params.resultDisplay),
      timestamp: params.timestamp,
      extra: {
        ...(params.startedAt !== undefined
          ? { startedAt: params.startedAt }
          : {}),
        ...(params.durationMs !== undefined
          ? { durationMs: params.durationMs }
          : {}),
        ...params.subagentMeta,
        provenance: provenance.provenance,
        ...(provenance.serverId ? { serverId: provenance.serverId } : {}),
      },
    });
    associateAcpToolResultArtifact(
      update,
      params.boundaryArtifact ??
        toolResultBoundaryArtifact(
          params.persistedOutputFiles,
          params.artifacts,
        ),
    );
    await this.sendUpdate(update);
  }

  /**
   * Emits a tool call error event.
   * Use this for explicit error handling when not using emitResult.
   *
   * 日本語
   * ツール呼び出しのエラーイベントを送出する。
   * emitResult を使わずに明示的にエラーを扱う場合に使う。
   * 【補足】timing（開始時刻・所要時間）は任意。acp-tool-batch.ts では実行されなかった呼び出し
   * （拒否・キャンセル等）のカードを失敗で閉じるために使われる。
   *
   * @param callId - The tool call ID（ツール呼び出し ID）
   * @param toolName - The tool name（ツール名）
   * @param error - The error that occurred（発生したエラー）
   * @param subagentMeta - Optional subagent metadata（サブエージェントのメタデータ。省略可）
   */
  async emitError(
    callId: string,
    toolName: string,
    error: Error,
    subagentMeta?: SubagentMeta,
    timing?: { startedAt: number; durationMs: number },
  ): Promise<void> {
    this.preparedCallIds.delete(callId);
    this.preparedLifecycles.delete(callId);
    const provenance = ToolCallEmitter.resolveToolProvenance(
      toolName,
      subagentMeta,
    );
    await this.sendUpdate(
      createTranscriptToolCallResultUpdate({
        toolName,
        callId,
        success: false,
        errorMessage: error.message,
        extra: {
          ...timing,
          ...subagentMeta,
          provenance: provenance.provenance,
          ...(provenance.serverId ? { serverId: provenance.serverId } : {}),
        },
      }),
    );
  }

  /**
   * Emits a progress update for a parent tool call (e.g., subagent execution).
   * This allows standard ACP clients to show live progress inside the parent tool card,
   * bridging the gap for clients that do not support nested tool calls.
   *
   * 日本語
   * 親のツール呼び出し（例: サブエージェントの実行）に対する進捗更新を送出する。
   * これにより、標準的な ACP クライアントでも親ツールのカード内にライブの進捗を表示でき、
   * 入れ子のツール呼び出しをサポートしないクライアントとの差を埋める。
   * 【補足】メッセージは sanitizeTerminalText で端末制御文字を除去してから送る（クライアント表示の崩れや
   * 制御シーケンス注入を防ぐため）。呼び出し元: SubAgentTracker.ts（ツール開始時・権限待ち時）。
   *
   * @param parentToolCallId - The tool call ID of the parent (e.g., Agent tool)（親（例: Agent ツール）のツール呼び出し ID）
   * @param subagentType - The type of subagent（サブエージェントの種別）
   * @param message - Progress message to display（表示する進捗メッセージ）
   */
  async emitProgressUpdate(
    parentToolCallId: string,
    subagentType: string,
    message: string,
    toolName?: string,
    agent?: AgentIdentity,
  ): Promise<void> {
    if (toolName && this.isTodoWriteTool(toolName)) return;

    await this.sendUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: parentToolCallId,
      status: 'in_progress',
      content: [
        {
          type: 'content',
          content: {
            type: 'text',
            text: sanitizeTerminalText(message),
          },
        },
      ],
      _meta: {
        subagentType,
        provenance: 'subagent',
        subagentProgress: true,
        ...(agent ? { agent } : {}),
      },
    });
  }

  /**
   * Resolve a tool's provenance for UI dispatch on tool_call events.
   * The SDK reads `_meta.
   * provenance` + `_meta.serverId` to render builtin / MCP-server-badge /
   * subagent-block differently. Without this stamping, the SDK falls
   * back to string-matching the toolName which can't reliably
   * distinguish builtin from subagent.
   *
   * Resolution rules:
   *   - `subagentMeta` present → `'subagent'` (a Task tool / Codex
   *     subagent / etc. wrapping its own tool calls)
   *   - toolName matches `mcp__<server>__<tool>` → `'mcp'` with
   *     `serverId: <server>`. Naming convention from
   *     `packages/core/src/tools/mcp-tool.ts` in the
   *     `@qwen-code/qwen-code-core` package — mirrors the SDK's same
   *     heuristic fallback so SDK consumers stay consistent with
   *     daemon classification.
   *   - everything else → `'builtin'`
   *
   * Static + pure so it can be unit-tested without an emitter
   * instance. Exported via `ToolCallEmitter.resolveToolProvenance`.
   *
   * 日本語
   * tool_call イベントの UI 振り分け用に、ツールの出所（provenance）を判定する。
   * SDK は `_meta.provenance` と `_meta.serverId` を読み、組み込み（builtin）/ MCP サーバーのバッジ /
   * サブエージェントのブロックを描き分ける。この付与が無いと SDK はツール名の文字列照合にフォールバックし、
   * 組み込みとサブエージェントを確実には区別できない。
   *
   * 判定ルール:
   *   - `subagentMeta` がある → `'subagent'`（Task ツール / Codex サブエージェント等が自身のツール呼び出しを包んでいる）
   *   - ツール名が `mcp__<server>__<tool>` に一致 → `'mcp'`、`serverId: <server>`。命名規則は
   *     `@qwen-code/qwen-code-core` パッケージの `packages/core/src/tools/mcp-tool.ts` に由来し、
   *     SDK 側の同じヒューリスティックなフォールバックと揃えることで、SDK 利用者の分類がデーモンの分類と一致する。
   *   - それ以外 → `'builtin'`
   *
   * エミッターのインスタンス無しで単体テストできるよう、static かつ純粋関数にしている。
   * `ToolCallEmitter.resolveToolProvenance` として公開される。
   */
  static resolveToolProvenance(
    toolName: string,
    subagentMeta?: SubagentMeta,
  ): { provenance: 'builtin' | 'mcp' | 'subagent'; serverId?: string } {
    if (subagentMeta !== undefined) {
      return { provenance: 'subagent' };
    }
    if (toolName.startsWith('mcp__')) {
      // mcp__<serverName>__<toolName> — split is "__", not single "_",
      // so server / tool segments can contain underscores. Require
      // both a non-empty server segment and at least one segment past
      // it; malformed names fall through to 'builtin' rather than
      // stamping an empty/garbage serverId.
      // mcp__<serverName>__<toolName> — 区切りは単一の "_" ではなく "__" なので、サーバー / ツールの各部分は
      // アンダースコアを含み得る。空でないサーバー部分と、その後に少なくとも 1 つの部分を必須とし、
      // 不正な名前は空や壊れた serverId を付けるのではなく 'builtin' に落とす。
      const parts = toolName.split('__');
      if (parts.length >= 3 && parts[1] && parts[1].length > 0) {
        return { provenance: 'mcp', serverId: parts[1] };
      }
    }
    return { provenance: 'builtin' };
  }

  // ==================== Public Utilities ====================
  // ==================== 公開ユーティリティ ====================

  /**
   * Checks if a tool name is the TodoWriteTool.
   * Exposed for external use in components that need to check this.
   *
   * 日本語
   * ツール名が TodoWriteTool かどうかを判定する。
   * この判定を必要とする外部コンポーネント向けに公開している。
   */
  isTodoWriteTool(toolName: string): boolean {
    return toolName === ToolNames.TODO_WRITE;
  }

  /**
   * Checks if a tool name is the ExitPlanModeTool.
   *
   * 日本語
   * ツール名が ExitPlanModeTool（プランモード終了ツール）かどうかを判定する。
   */
  isExitPlanModeTool(toolName: string): boolean {
    return toolName === ToolNames.EXIT_PLAN_MODE;
  }

  /**
   * Checks if a tool name is the EnterPlanModeTool.
   *
   * 日本語
   * ツール名が EnterPlanModeTool（プランモード開始ツール）かどうかを判定する。
   */
  isEnterPlanModeTool(toolName: string): boolean {
    return toolName === ToolNames.ENTER_PLAN_MODE;
  }

  /**
   * Resolves tool metadata from the registry.
   * Falls back to defaults if tool not found or build fails.
   *
   * 日本語
   * レジストリからツールのメタデータ（表示タイトル・対象ファイルの位置・種別）を解決する。
   * ツールが見つからない、または呼び出しの組み立てに失敗した場合は既定値にフォールバックする。
   * 【補足】完全なセッションコンテキスト（config を持つ）が無い場合（履歴リプレイ等）は、レジストリを使わず
   * ツール名と args.description からタイトルを作る。ある場合は tool.build(args) で invocation を作り、
   * getDescription() / toolLocations() を使う。
   *
   * @param toolName - Name of the tool（ツール名）
   * @param args - Tool call arguments (used to build invocation)（ツール呼び出しの引数。invocation の組み立てに使う）
   */
  resolveToolMetadata(
    toolName: string,
    args?: Record<string, unknown>,
  ): ResolvedToolMetadata {
    if (!hasFullSessionContext(this.ctx)) {
      const description =
        typeof args?.['description'] === 'string'
          ? args['description'].trim()
          : '';
      return {
        title: description ? `${toolName}: ${description}` : toolName,
        locations: [],
        kind: 'other',
      };
    }
    const toolRegistry = this.ctx.config.getToolRegistry();
    const tool = toolRegistry.getTool(toolName);

    let title = tool?.displayName ?? toolName;
    let locations: ToolCallLocation[] = [];
    let kind: ToolKind = 'other';

    if (tool && args) {
      try {
        const invocation = tool.build(args);
        title = `${title}: ${invocation.getDescription()}`;
        // Map locations to ensure line is null instead of undefined (for ACP consistency)
        // ACP との整合性のため、line が undefined ではなく null になるよう locations を変換する
        locations = invocation.toolLocations().map((loc) => ({
          path: loc.path,
          line: loc.line ?? null,
        }));
        // Pass tool name to handle special cases like exit_plan_mode -> switch_mode
        // exit_plan_mode → switch_mode のような特殊ケースを扱うため、ツール名も渡す
        kind = this.mapToolKind(tool.kind, toolName);
      } catch {
        // Fallback: use the description arg directly if available
        // フォールバック: description 引数があればそれをそのまま使う
        if (typeof args['description'] === 'string') {
          title = `${title}: ${args['description']}`;
        }
        if (tool.kind) {
          kind = this.mapToolKind(tool.kind, toolName);
        }
      }
    }

    return { title, locations, kind };
  }

  /**
   * Maps core Tool Kind enum to ACP ToolKind string literals.
   *
   * 日本語
   * コアのツール Kind 列挙値を ACP の ToolKind 文字列リテラルに対応付ける。
   *
   * @param kind - The core Kind enum value（コアの Kind 列挙値）
   * @param toolName - Optional tool name to handle special cases like exit_plan_mode（exit_plan_mode などの特殊ケースを扱うためのツール名。省略可）
   */
  mapToolKind(kind: Kind, toolName?: string): ToolKind {
    // Special case: enter/exit_plan_mode use 'switch_mode' kind per ACP spec
    // 特殊ケース: ACP 仕様に従い、enter/exit_plan_mode は 'switch_mode' 種別を使う
    if (
      toolName &&
      (this.isExitPlanModeTool(toolName) || this.isEnterPlanModeTool(toolName))
    ) {
      return 'switch_mode';
    }
    return KIND_MAP[kind] ?? 'other';
  }
}

// 【補足】ツール結果がビジョンブリッジ通知の表示データなら、その通知文（端末制御文字を除去済み）を
// 結果カードの本文の先頭に付けるテキストブロックとして返す。それ以外は空配列。emitResult() から使われる。
export function buildToolResultContentPrefix(
  resultDisplay: unknown,
): ToolCallContent[] {
  if (!isVisionBridgeNoticeDisplay(resultDisplay)) return [];
  return [
    {
      type: 'content',
      content: {
        type: 'text',
        text: sanitizeTerminalText(
          formatVisionBridgeNoticeDisplay(resultDisplay),
        ),
      },
    },
  ];
}
