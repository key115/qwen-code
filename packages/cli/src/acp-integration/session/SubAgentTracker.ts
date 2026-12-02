/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Agent ツール（サブエージェント起動ツール）の実行中に、サブエージェント
// 内部で発生するイベント（ツール呼び出し開始・結果・ライフサイクル・権限要求・トークン使用量・
// ストリーミングテキスト）を購読し、親セッションの ACP クライアントへ転送する追跡クラス。
// 送出形式は通常フロー / 履歴リプレイと同じ ToolCallEmitter / MessageEmitter を使って統一する。
// 主な生成元: Session.ts の Agent ツール実行処理（trackAgentInvocation）と、
// acp-tool-batch.ts の trackAgent（バッチ実行時）。どちらも `new SubAgentTracker(...)` の後に
// setup() でリスナーを登録し、返されたクリーンアップ関数でツール完了時に解除する。
// 【補足】権限要求（TOOL_WAITING_APPROVAL）はクライアントへ requestPermission を送り、
// 結果を event.respond() でサブエージェントに返す。失敗時は「安全側に倒して」キャンセルする（fail closed）。
import type {
  AgentEventEmitter,
  AgentStartEvent,
  AgentToolCallEvent,
  AgentToolResultEvent,
  AgentToolOutputUpdateEvent,
  AgentApprovalRequestEvent,
  AgentUsageEvent,
  AgentStreamTextEvent,
  ToolCallConfirmationDetails,
  AnyDeclarativeTool,
  AnyToolInvocation,
} from '@qwen-code/qwen-code-core';

import {
  TOOL_LIFECYCLE_DRAIN_MS,
  AgentEventType,
  ToolConfirmationOutcome,
  createDebugLogger,
} from '@qwen-code/qwen-code-core';

import type { AgentIdentity, SessionContext, SubagentMeta } from './types.js';
import { ROOT_AGENT_IDENTITY, deriveSubagentIdentity } from './types.js';
import { ToolCallEmitter } from './emitters/tool-call-emitter.js';
import { MessageEmitter } from './emitters/MessageEmitter.js';
import type {
  AgentSideConnection,
  RequestPermissionRequest,
  RequestPermissionResponse,
} from '@agentclientprotocol/sdk';
import {
  buildPermissionRequestContent,
  interactionMetaFields,
  type PermissionPersistencePolicy,
  requestPermissionWithAbort,
  resolvePermissionOutcome,
  toPermissionOptions,
} from './permissionUtils.js';

const debugLogger = createDebugLogger('ACP_SUBAGENT_TRACKER');

// 【補足】権限要求をクライアントへ送る関数の型（関数型エイリアス。Java の関数型インターフェースに相当）。
// AbortSignal（中断シグナル）で親ターンのキャンセル時に要求を取り下げられる。
// 既定は requestPermissionWithAbort だが、Session.ts は #requestPermissionQueued（権限要求を
// 順番待ちさせる版）、acp-tool-batch.ts は host.requestPermission を渡して差し替える。
type PermissionRequester = (
  params: RequestPermissionRequest,
  signal: AbortSignal,
) => Promise<RequestPermissionResponse>;

/**
 * Tracks and emits events for sub-agent tool calls within AgentTool execution.
 *
 * Uses the unified ToolCallEmitter for consistency with normal flow
 * and history replay. Also handles permission requests for tools that
 * require user approval.
 *
 * 日本語
 * AgentTool 実行中のサブエージェントのツール呼び出しについて、イベントを追跡・送出する。
 *
 * 通常フローや履歴リプレイと一貫させるため、統一された ToolCallEmitter を使う。
 * また、ユーザーの承認が必要なツールの権限要求も処理する。
 * 【補足】toolStates は「サブエージェント ID・ラウンド・callId」をキーに、ツール定義・
 * 呼び出しインスタンス（invocation）・引数を保持する。結果イベント時にタイトルや引数を
 * 復元するために使い、結果処理後に削除する。approvalNotified は同じ callId で
 * 「権限待ち」の進捗表示を二重に出さないための既出集合。
 */
export class SubAgentTracker {
  private readonly toolCallEmitter: ToolCallEmitter;
  private readonly messageEmitter: MessageEmitter;
  private readonly subagentMeta: SubagentMeta & {
    parentToolCallId: string;
    subagentType: string;
  };
  private readonly toolStates = new Map<
    string,
    {
      tool?: AnyDeclarativeTool;
      invocation?: AnyToolInvocation;
      args?: Record<string, unknown>;
    }
  >();
  private readonly approvalNotified = new Set<string>();

  constructor(
    private readonly ctx: SessionContext,
    private readonly client: AgentSideConnection,
    parentToolCallId: string,
    subagentType: string,
    private readonly onPermissionCancel?: () => void,
    private readonly permissionRequester: PermissionRequester = (
      params,
      signal,
    ) => requestPermissionWithAbort(this.client, params, signal),
    private readonly permissionPersistencePolicy?: PermissionPersistencePolicy,
    private readonly parentAgent: AgentIdentity = ROOT_AGENT_IDENTITY,
  ) {
    // 【補足】コンストラクタ引数のうち `private readonly` 付きのものは TypeScript の
    // パラメータプロパティで、自動的にフィールドになる。permissionRequester のデフォルト値は
    // アロー関数なので、呼び出し時に this.client を参照できる。
    // subagentMeta.agent は親エージェントの識別子とサブエージェント種別から導出した識別子で、
    // このトラッカーが送るすべてのフレームの帰属先になる（入れ子のサブエージェントにも対応）。
    this.toolCallEmitter = new ToolCallEmitter(ctx);
    this.messageEmitter = new MessageEmitter(ctx);
    this.subagentMeta = {
      parentToolCallId,
      subagentType,
      agent: deriveSubagentIdentity(subagentType, parentAgent),
    };
  }

  /** The identity every frame this tracker emits is attributed to. （このトラッカーが送出するすべてのフレームの帰属先となる識別子） */
  get agentIdentity(): AgentIdentity {
    return this.subagentMeta.agent!;
  }

  /**
   * Sets up event listeners for a sub-agent's tool events.
   *
   * 日本語
   * サブエージェントのツールイベント用のイベントリスナーを登録する。
   * 【補足】処理の流れ:
   * 1. START: サブエージェントの実名が確定したら subagentType / agent 識別子を更新する。
   * 2. TOOL_CALL / TOOL_RESULT: ツール開始・結果を ToolCallEmitter で送る。
   * 3. TOOL_RESULT / TOOL_OUTPUT_UPDATE の lifecycle（started/ended 等の実行段階）を
   *    onLifecycle で転送し、実行中の executionId を pending 集合で管理する。
   * 4. TOOL_WAITING_APPROVAL: クライアントへ権限要求を送る。
   * 5. USAGE_METADATA / STREAM_TEXT: 使用量・本文/思考テキストを MessageEmitter で送る。
   * 返すクリーンアップ関数は、呼ばれた時点で実行中のライフサイクルが残っていれば
   * すぐには解除せず、最大 TOOL_LIFECYCLE_DRAIN_MS（コア側の定数、30 秒）だけ
   * 「ended」イベントの到着を待ってから解除する（closing フラグで新規開始は無視する）。
   * これにより、ツール完了直後に届く終了イベントが取りこぼされない。
   * `drainTimer.unref()` は、このタイマーだけが残っていても Node.js プロセスの終了を妨げないようにする。
   *
   * @param eventEmitter - The AgentEventEmitter from AgentTool（AgentTool の AgentEventEmitter）
   * @param abortSignal - Signal to abort tracking if parent is cancelled（親がキャンセルされたとき追跡を中止するためのシグナル）
   * @returns Array of cleanup functions to remove listeners（リスナーを解除するクリーンアップ関数の配列）
   */
  setup(
    eventEmitter: AgentEventEmitter,
    abortSignal: AbortSignal,
  ): Array<() => void> {
    const onStart = (...args: unknown[]) => {
      const event = args[0] as AgentStartEvent;
      if (abortSignal.aborted) return;
      this.subagentMeta.subagentType = event.name;
      this.subagentMeta.agent = deriveSubagentIdentity(
        event.name,
        this.parentAgent,
      );
    };
    const onToolCall = this.createToolCallHandler(abortSignal);
    const onToolResult = this.createToolResultHandler(abortSignal);
    const pending = new Set<string>();
    let closing = false;
    let drainTimer: ReturnType<typeof setTimeout> | undefined;
    const stopLifecycle = () => {
      eventEmitter.off(AgentEventType.TOOL_RESULT, onLifecycle);
      eventEmitter.off(AgentEventType.TOOL_OUTPUT_UPDATE, onLifecycle);
      if (drainTimer) clearTimeout(drainTimer);
      pending.clear();
    };
    const onLifecycle = (...args: unknown[]) => {
      const event = args[0] as
        | AgentToolOutputUpdateEvent
        | AgentToolResultEvent;
      const lifecycle = event.lifecycle;
      if (!lifecycle) return;
      if (
        closing &&
        (lifecycle.phase !== 'ended' || !pending.has(lifecycle.executionId))
      )
        return;
      if (
        !closing &&
        abortSignal.aborted &&
        !pending.has(lifecycle.executionId) &&
        !this.toolStates.has(this.toolKey(event))
      )
        return;
      if (lifecycle.phase === 'started') pending.add(lifecycle.executionId);
      else pending.delete(lifecycle.executionId);
      void this.toolCallEmitter
        .emitLifecycle(lifecycle)
        .catch((error) =>
          debugLogger.debug('Failed to emit subagent tool lifecycle', error),
        );
      if (closing && pending.size === 0) stopLifecycle();
    };
    const onApproval = this.createApprovalHandler(abortSignal);
    const onUsageMetadata = this.createUsageMetadataHandler(abortSignal);
    const onStreamText = this.createStreamTextHandler(abortSignal);

    eventEmitter.on(AgentEventType.START, onStart);
    eventEmitter.on(AgentEventType.TOOL_CALL, onToolCall);
    eventEmitter.on(AgentEventType.TOOL_RESULT, onLifecycle);
    eventEmitter.on(AgentEventType.TOOL_RESULT, onToolResult);
    eventEmitter.on(AgentEventType.TOOL_OUTPUT_UPDATE, onLifecycle);
    eventEmitter.on(AgentEventType.TOOL_WAITING_APPROVAL, onApproval);
    eventEmitter.on(AgentEventType.USAGE_METADATA, onUsageMetadata);
    eventEmitter.on(AgentEventType.STREAM_TEXT, onStreamText);

    return [
      () => {
        eventEmitter.off(AgentEventType.START, onStart);
        eventEmitter.off(AgentEventType.TOOL_CALL, onToolCall);
        eventEmitter.off(AgentEventType.TOOL_RESULT, onToolResult);
        if (closing) return;
        closing = true;
        if (pending.size === 0) stopLifecycle();
        else {
          drainTimer = setTimeout(stopLifecycle, TOOL_LIFECYCLE_DRAIN_MS);
          drainTimer.unref();
        }
        eventEmitter.off(AgentEventType.TOOL_WAITING_APPROVAL, onApproval);
        eventEmitter.off(AgentEventType.USAGE_METADATA, onUsageMetadata);
        eventEmitter.off(AgentEventType.STREAM_TEXT, onStreamText);
        // Clean up any remaining states
        // 残っている状態をすべて片付ける
        this.toolStates.clear();
      },
    ];
  }

  /**
   * Creates a handler for tool call start events.
   *
   * 日本語
   * ツール呼び出し開始イベント用のハンドラーを作る。
   * 【注意: 実装との差異】この JSDoc は直下の toolKey() ではなく、その次の
   * createToolCallHandler() の説明になっている（位置がずれている）。
   * 【補足】toolKey() 自体は「サブエージェント ID・ラウンド番号・callId」を JSON 配列文字列にして
   * toolStates の Map キーにする。callId だけだと別ラウンド・別サブエージェントで衝突し得るため。
   */
  private toolKey(event: {
    subagentId: string;
    round: number;
    callId: string;
  }): string {
    return JSON.stringify([event.subagentId, event.round, event.callId]);
  }

  private createToolCallHandler(
    abortSignal: AbortSignal,
  ): (...args: unknown[]) => void {
    return (...args: unknown[]) => {
      const event = args[0] as AgentToolCallEvent;
      if (abortSignal.aborted) return;

      // Look up tool and build invocation for metadata
      // メタデータ用にツールを探し、呼び出しインスタンス（invocation）を組み立てる
      const toolRegistry = this.ctx.config.getToolRegistry();
      const tool = toolRegistry.getTool(event.name);
      let invocation: AnyToolInvocation | undefined;

      if (tool) {
        try {
          invocation = tool.build(event.args);
        } catch (e) {
          // If building fails, continue with defaults
          // 組み立てに失敗しても既定値で処理を続ける
          debugLogger.warn(`Failed to build subagent tool ${event.name}:`, e);
        }
      }

      // Store tool, invocation, and args for result handling
      // 結果処理のためにツール・invocation・引数を保存する
      this.toolStates.set(this.toolKey(event), {
        tool,
        invocation,
        args: event.args,
      });

      // Emit progress update to parent to make subagent execution visible in ACP clients
      // ACP クライアントでサブエージェントの実行状況が見えるよう、親（Agent ツール呼び出し）へ進捗更新を送る
      // 【補足】`void promise.catch(...)` は「結果を待たずに投げっぱなしにするが、失敗はログに残す」定型。
      // イベントハンドラーは同期関数なので await せず、送信失敗がサブエージェントの実行を止めないようにしている。
      const progressMessage = event.description
        ? `${tool?.displayName ?? event.name}: ${event.description}`
        : `Running tool: ${tool?.displayName ?? event.name}`;

      void this.toolCallEmitter
        .emitProgressUpdate(
          this.subagentMeta.parentToolCallId,
          this.subagentMeta.subagentType,
          progressMessage,
          event.name,
          this.subagentMeta.agent,
        )
        .catch((error) => {
          debugLogger.debug(
            'Failed to emit subagent progress update for tool call:',
            error,
          );
        });

      // Use unified emitter - handles TodoWriteTool skipping internally
      // 統一エミッターを使う — TodoWriteTool の送出スキップは内部で処理される
      void this.toolCallEmitter
        .emitStart({
          toolName: event.name,
          callId: event.callId,
          args: event.args,
          subagentMeta: this.subagentMeta,
        })
        .catch((error) => {
          debugLogger.debug(
            `Failed to emit subagent tool start for ${event.name}:`,
            error,
          );
        });
    };
  }

  /**
   * Creates a handler for tool result events.
   *
   * 日本語
   * ツール結果イベント用のハンドラーを作る。
   * 【補足】中断（abort）後でも、開始を記録済みのツールの結果は送る（開始だけ表示されて
   * 終わらないツール呼び出しがクライアントに残らないようにするため）。
   */
  private createToolResultHandler(
    abortSignal: AbortSignal,
  ): (...args: unknown[]) => void {
    return (...args: unknown[]) => {
      const event = args[0] as AgentToolResultEvent;
      if (abortSignal.aborted && !this.toolStates.has(this.toolKey(event)))
        return;

      const state = this.toolStates.get(this.toolKey(event));

      // Use unified emitter - handles TodoWriteTool plan updates internally
      // 統一エミッターを使う — TodoWriteTool のプラン更新は内部で処理される
      void this.toolCallEmitter
        .emitResult({
          toolName: event.name,
          callId: event.callId,
          success: event.success,
          message: event.responseParts ?? [],
          resultDisplay: event.resultDisplay,
          boundaryArtifact: event.boundaryArtifact,
          args: state?.args,
          subagentMeta: this.subagentMeta,
        })
        .catch((error) => {
          debugLogger.debug(
            `Failed to emit subagent tool result for ${event.name}:`,
            error,
          );
        });

      // Clean up state
      // 状態を片付ける
      this.toolStates.delete(this.toolKey(event));
    };
  }

  /**
   * Creates a handler for tool approval request events.
   *
   * 日本語
   * ツールの承認要求イベント用のハンドラーを作る。
   * 【補足】処理の流れ:
   * 1. 初回のみ親へ「権限待ち（Waiting for permission）」の進捗を送る。
   * 2. confirmationDetails からクライアントへ送る権限要求（選択肢・タイトル・対象ファイル等）を組み立てる。
   * 3. permissionRequester で応答を待ち、resolvePermissionOutcome で提示した選択肢と照合して結果を決める。
   * 4. event.respond() でサブエージェント側へ結果（と質問への回答 answers）を返す。
   * 5. ユーザーがキャンセルした / 要求自体が失敗した場合は onPermissionCancel で親ターンも止める。
   */
  private createApprovalHandler(
    abortSignal: AbortSignal,
  ): (...args: unknown[]) => Promise<void> {
    return async (...args: unknown[]) => {
      const event = args[0] as AgentApprovalRequestEvent;
      if (abortSignal.aborted) return;

      const state = this.toolStates.get(this.toolKey(event));

      // Update parent progress to indicate permission is needed
      // 権限が必要なことを示すよう親の進捗を更新する
      if (!this.approvalNotified.has(event.callId) && !abortSignal.aborted) {
        this.approvalNotified.add(event.callId);
        void this.toolCallEmitter
          .emitProgressUpdate(
            this.subagentMeta.parentToolCallId,
            this.subagentMeta.subagentType,
            `Waiting for permission: ${state?.tool?.displayName ?? event.name}`,
            event.name,
            this.subagentMeta.agent,
          )
          .catch((error) => {
            debugLogger.debug(
              'Failed to emit subagent progress update for approval:',
              error,
            );
          });
      }

      // Build permission request
      // 権限要求を組み立てる
      // 【補足】イベントで届く confirmationDetails は onConfirm を持たないため、型を満たす
      // ダミーを補い、`as unknown as` の二段キャストで ToolCallConfirmationDetails として扱う。
      const fullConfirmationDetails = {
        ...event.confirmationDetails,
        onConfirm: async () => {
          // Placeholder - actual response handled via event.respond
          // プレースホルダー — 実際の応答は event.respond で処理される
        },
      } as unknown as ToolCallConfirmationDetails;

      const { title, locations, kind } =
        this.toolCallEmitter.resolveToolMetadata(event.name, state?.args);

      const permissionOptions = toPermissionOptions(
        fullConfirmationDetails,
        false,
        this.permissionPersistencePolicy,
      );
      // 【補足】提示した選択肢のコピーを取っておき、応答の optionId が本当に提示したものかを
      // resolvePermissionOutcome で照合する【推測: 送信側で options が変更されても照合結果がぶれないように】。
      const offeredPermissionOptions = permissionOptions.map((option) => ({
        ...option,
      }));
      const params: RequestPermissionRequest = {
        sessionId: this.ctx.sessionId,
        options: permissionOptions,
        toolCall: {
          toolCallId: event.callId,
          status: 'pending',
          title,
          content: buildPermissionRequestContent(fullConfirmationDetails),
          locations,
          kind,
          rawInput: state?.args,
          // Mirror the tool name so consumers can give specific tools (e.g. the
          // Agent tool) dedicated permission UI without relying on a protocol
          // `kind` ACP can't carry. This is the second producer path (nested
          // sub-agent tool calls); Session.ts adds the same _meta on the primary
          // path.
          // ツール名を写しておくことで、利用側は ACP が運べないプロトコル上の `kind` に頼らずに、
          // 特定のツール（例: Agent ツール）専用の権限 UI を出せる。ここは 2 つ目の生成経路
          // （入れ子のサブエージェントのツール呼び出し）で、主経路では Session.ts が同じ _meta を付ける。
          _meta: {
            toolName: event.name,
            ...interactionMetaFields(fullConfirmationDetails),
          },
        },
      };

      try {
        // Request permission from client
        // クライアントへ権限を要求する
        const output = await this.permissionRequester(params, abortSignal);
        const outcome = resolvePermissionOutcome(
          output,
          offeredPermissionOptions,
        );
        // Respond to subagent with the outcome
        // 結果をサブエージェントへ返す
        // 【補足】`'answers' in output` は in 演算子によるプロパティ存在チェック（型の絞り込みにも使われる）。
        await event.respond(outcome, {
          answers:
            'answers' in output
              ? (output.answers as Record<string, string> | undefined)
              : undefined,
        });
        if (
          outcome === ToolConfirmationOutcome.Cancel &&
          !abortSignal.aborted
        ) {
          this.onPermissionCancel?.();
        }
      } catch (error) {
        // If permission request fails, cancel the tool call
        // 権限要求が失敗したらツール呼び出しをキャンセルする
        debugLogger.error(
          `Permission request failed for subagent tool ${event.name}:`,
          error,
        );
        // Fail closed: if the client cannot answer a nested permission
        // request, stop the parent turn instead of letting later tools run
        // without the required user input.
        // 安全側に倒す（fail closed）: クライアントが入れ子の権限要求に応答できない場合、必要な
        // ユーザー入力なしで後続のツールが実行されないよう、親ターンを停止する。
        if (!abortSignal.aborted) {
          this.onPermissionCancel?.();
        }
        try {
          await event.respond(ToolConfirmationOutcome.Cancel);
        } catch (respondError) {
          debugLogger.error(
            `Failed to cancel subagent tool ${event.name} after permission request failure:`,
            respondError,
          );
        }
      }
    };
  }

  /**
   * Creates a handler for usage metadata events.
   *
   * 日本語
   * 使用量メタデータ（トークン数など）イベント用のハンドラーを作る。
   * 【補足】subagentMeta を渡すため、MessageEmitter.emitUsageMetadata は親セッションの
   * コンテキスト占有率表示（標準の usage_update）を送らない（サブエージェントは別のコンテキストウィンドウを持つため）。
   */
  private createUsageMetadataHandler(
    abortSignal: AbortSignal,
  ): (...args: unknown[]) => void {
    return (...args: unknown[]) => {
      const event = args[0] as AgentUsageEvent;
      if (abortSignal.aborted) return;

      void this.messageEmitter
        .emitUsageMetadata(event.usage, '', event.durationMs, this.subagentMeta)
        .catch((error) => {
          debugLogger.debug('Failed to emit subagent usage metadata:', error);
        });
    };
  }

  /**
   * Creates a handler for stream text events.
   * Emits agent message or thought chunks for text content from subagent model responses.
   *
   * 日本語
   * ストリーミングテキストイベント用のハンドラーを作る。
   * サブエージェントのモデル応答に含まれるテキストを、エージェントのメッセージまたは思考のチャンクとして送出する。
   */
  private createStreamTextHandler(
    abortSignal: AbortSignal,
  ): (...args: unknown[]) => void {
    return (...args: unknown[]) => {
      const event = args[0] as AgentStreamTextEvent;
      if (abortSignal.aborted) return;

      // Emit streamed text as agent message or thought based on the flag
      // フラグに応じて、ストリーミングされたテキストをエージェントのメッセージまたは思考として送出する
      void this.messageEmitter
        .emitMessage(
          event.text,
          'assistant',
          event.thought ?? false,
          undefined,
          this.subagentMeta,
        )
        .catch((error) => {
          debugLogger.debug('Failed to emit subagent stream text:', error);
        });
    };
  }
}
