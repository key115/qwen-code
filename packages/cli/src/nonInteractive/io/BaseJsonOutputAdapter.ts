/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 非対話モード（`--output-format json` / `stream-json`）で、LLM のストリームイベントや
// ツール実行結果を SDK 互換の JSON メッセージ（assistant / user / system / result など）に変換する共通基底クラス。
// - サブクラス: JsonOutputAdapter（同じディレクトリ。全メッセージを溜めて最後に 1 つの JSON 配列で出力）、
//   StreamJsonOutputAdapter（1 メッセージ 1 行で逐次出力し、部分メッセージの stream_event も出せる）。
// - 主な呼び出し元: packages/cli/src/nonInteractiveCli.ts（runNonInteractive の中で processEvent / emitToolResult /
//   emitResult などを呼ぶ）と packages/cli/src/nonInteractive/session.ts。
// - 重要な制約: 1 つの assistant メッセージには 1 種類のコンテンツブロック（text / thinking / tool_use）しか入れない。
//   種類が変わったら現在のメッセージを確定して新しいメッセージを始める（ensureBlockTypeConsistency）。
// - メインエージェントとサブエージェント（parentToolUseId で識別）でメッセージ状態（MessageState）を別々に持つ。
import { shellResultText } from '@qwen-code/qwen-code-core/shellResult';
import { randomUUID } from 'node:crypto';
import type {
  Config,
  ToolCallRequestInfo,
  ToolCallResponseInfo,
  SessionMetrics,
  ServerLlmStreamEvent,
  AgentResultDisplay,
  McpToolProgressData,
  ShellProgressData,
} from '@qwen-code/qwen-code-core';
import {
  formatVisionBridgeNoticeDisplay,
  createNotStartedToolErrorResponse,
  LlmEventType,
  isVisionBridgeNoticeDisplay,
  ToolErrorType,
  parseAndFormatApiError,
  toolResultBoundaryArtifact,
} from '@qwen-code/qwen-code-core';
import type { Part, GenerateContentResponseUsageMetadata } from '@google/genai';
import type {
  CLIAssistantMessage,
  CLIMessage,
  CLIPermissionDenial,
  CLIResultMessage,
  CLIResultMessageError,
  CLIResultMessageSuccess,
  CLIUserMessage,
  ContentBlock,
  ControlMessage,
  ExtendedUsage,
  PermissionSuggestion,
  TextBlock,
  ThinkingBlock,
  ToolResultBlock,
  ToolUseBlock,
  Usage,
} from '../types.js';
import { functionResponsePartsToString } from '../nonInteractiveHelpers.js';
import { projectHeadlessToolResultContent } from './headless-tool-result-text-projection.js';
import { observeHeadlessToolResultProjection } from '../tool-result-boundary-diagnostics.js';

/**
 * Internal state for managing a single message context (main agent or subagent).
 * （1 つのメッセージ文脈（メインエージェントまたはサブエージェント）を管理するための内部状態）
 *
 * 【補足】各フィールド:
 * - messageId: 組み立て中の assistant メッセージの ID（UUID）。null なら未開始。
 * - blocks: 蓄積中のコンテンツブロック。openBlocks: まだ閉じていないブロックの添字の集合。
 * - usage: トークン使用量。messageStarted: 実際に内容が 1 つでも追加されたか（空メッセージは出力しない）。
 * - finalized: 確定済みか（二重出力防止）。currentBlockType: 現在のメッセージが保持しているブロック種別。
 */
export interface MessageState {
  messageId: string | null;
  blocks: ContentBlock[];
  openBlocks: Set<number>;
  usage: Usage;
  messageStarted: boolean;
  finalized: boolean;
  currentBlockType: ContentBlock['type'] | null;
}

/**
 * Options for building result messages.
 * Used by both streaming and non-streaming JSON output adapters.
 *
 * 日本語
 * result メッセージ（実行全体の最終結果）を組み立てるためのオプション。
 * ストリーミング・非ストリーミング両方の JSON 出力アダプターで使われる。
 * 【補足】durationMs は全体の所要時間、apiDurationMs は LLM API 呼び出しに費やした時間、numTurns はターン数。
 */
export interface ResultOptions {
  readonly isError: boolean;
  readonly errorMessage?: string;
  readonly durationMs: number;
  readonly apiDurationMs: number;
  readonly numTurns: number;
  readonly usage?: ExtendedUsage;
  readonly stats?: SessionMetrics;
  readonly summary?: string;
  readonly subtype?: string;
  /**
   * Payload that the model submitted via the synthetic `structured_output`
   * tool. When set, `result` is forced to the JSON-stringified form and a
   * top-level `structured_result` field is added to the result message.
   *
   * 日本語
   * モデルが合成ツール `structured_output` 経由で提出したペイロード。これが設定されている場合、
   * `result` は強制的に JSON 文字列化した形になり、result メッセージのトップレベルに
   * `structured_result` フィールドが追加される。
   */
  readonly structuredResult?: unknown;
}

/**
 * Interface for message emission strategies.
 * Implementations decide whether to emit messages immediately (streaming)
 * or collect them for batch emission (non-streaming).
 * This interface defines the common message emission methods that
 * all JSON output adapters should implement.
 *
 * 日本語
 * メッセージ出力戦略のためのインターフェース。
 * 実装クラスが、メッセージを即座に出力する（ストリーミング）か、溜めてまとめて出力する（非ストリーミング）かを決める。
 * このインターフェースは、すべての JSON 出力アダプターが実装すべき共通のメッセージ出力メソッドを定義する。
 */
export interface MessageEmitter {
  emitMessage(message: CLIMessage): void;
  emitUserMessage(parts: Part[], parentToolUseId?: string | null): void;
  emitToolResult(
    request: ToolCallRequestInfo,
    response: ToolCallResponseInfo,
    parentToolUseId?: string | null,
  ): void;
  emitSystemMessage(subtype: string, data?: unknown): void;
  /**
   * Emits a tool progress stream event.
   * Only emits when the adapter supports partial messages (stream mode).
   * In non-streaming mode, this is a no-op.
   *
   * 日本語
   * ツールの進捗を表すストリームイベントを出力する。
   * アダプターが部分メッセージに対応している場合（ストリームモード）だけ出力する。
   * 非ストリーミングモードでは何もしない。
   *
   * @param request - Tool call request info（ツール呼び出しのリクエスト情報）
   * @param progress - Structured MCP progress data or shell liveness heartbeat（MCP の構造化進捗データ、またはシェルの生存確認ハートビート）
   */
  emitToolProgress(
    request: ToolCallRequestInfo,
    progress: McpToolProgressData | ShellProgressData,
  ): void;
}

/**
 * JSON-focused output adapter interface.
 * Handles structured JSON output for both streaming and non-streaming modes.
 * This interface defines the complete API that all JSON output adapters must implement.
 *
 * 日本語
 * JSON 出力に特化したアダプターのインターフェース。
 * ストリーミング・非ストリーミング両モードの構造化 JSON 出力を扱う。
 * すべての JSON 出力アダプターが実装しなければならない API 全体を定義する。
 * 【補足】`?(...)` 付きのメソッド（サブエージェント関連）はオプショナルで、実装しなくてもよい。
 * 呼び出し側は `adapter.startSubagentAssistantMessage?.(...)` のように存在確認しながら呼ぶ。
 */
export interface JsonOutputAdapterInterface extends MessageEmitter {
  startAssistantMessage(): void;
  restartAttempt(
    preserveText: boolean,
    discardedToolCalls: ToolCallRequestInfo[],
  ): void;
  processEvent(event: ServerLlmStreamEvent): void;
  finalizeAssistantMessage(): CLIAssistantMessage;
  emitResult(options: ResultOptions): void;

  startSubagentAssistantMessage?(parentToolUseId: string): void;
  processSubagentToolCall?(
    toolCall: NonNullable<AgentResultDisplay['toolCalls']>[number],
    parentToolUseId: string,
  ): void;
  finalizeSubagentAssistantMessage?(
    parentToolUseId: string,
  ): CLIAssistantMessage;
  emitSubagentErrorResult?(
    errorMessage: string,
    numTurns: number,
    parentToolUseId: string,
  ): void;

  getSessionId(): string;
  getModel(): string;
}

/**
 * Abstract base class for JSON output adapters.
 * Contains shared logic for message building, state management, and content block handling.
 *
 * 日本語
 * JSON 出力アダプターの抽象基底クラス。
 * メッセージの組み立て、状態管理、コンテンツブロックの扱いに関する共通ロジックを持つ。
 */
export abstract class BaseJsonOutputAdapter {
  protected readonly config: Config;

  // Main agent message state
  // メインエージェントのメッセージ状態
  protected mainAgentMessageState: MessageState;

  // Subagent message states keyed by parentToolUseId
  // サブエージェントのメッセージ状態（キーは parentToolUseId = サブエージェントを起動したツール呼び出しの ID）
  protected subagentMessageStates = new Map<string, MessageState>();

  // Last assistant message for result generation
  // result 生成用に保持する、直近の assistant メッセージ
  protected lastAssistantMessage: CLIAssistantMessage | null = null;

  // Track permission denials (execution denied tool calls)
  // 権限拒否（実行を拒否されたツール呼び出し）を記録する。result メッセージの permission_denials に載る
  protected permissionDenials: CLIPermissionDenial[] = [];

  constructor(config: Config) {
    this.config = config;
    this.mainAgentMessageState = this.createMessageState();
  }

  /**
   * Creates a new message state with default values.
   * （既定値で新しいメッセージ状態を作る）
   */
  protected createMessageState(): MessageState {
    return {
      messageId: null,
      blocks: [],
      openBlocks: new Set<number>(),
      usage: this.createUsage(),
      messageStarted: false,
      finalized: false,
      currentBlockType: null,
    };
  }

  /**
   * Gets or creates message state for a given context.
   *
   * 日本語
   * 指定された文脈のメッセージ状態を取得する（なければ作成する）。
   *
   * @param parentToolUseId - null for main agent, string for subagent（メインエージェントなら null、サブエージェントなら文字列）
   * @returns MessageState for the context（その文脈のメッセージ状態）
   */
  protected getMessageState(parentToolUseId: string | null): MessageState {
    if (parentToolUseId === null) {
      return this.mainAgentMessageState;
    }

    let state = this.subagentMessageStates.get(parentToolUseId);
    if (!state) {
      state = this.createMessageState();
      this.subagentMessageStates.set(parentToolUseId, state);
    }
    return state;
  }

  /**
   * Creates a Usage object from metadata.
   *
   * 日本語
   * メタデータから Usage（トークン使用量）オブジェクトを作る。
   * 【補足】Gemini 形式の usageMetadata（promptTokenCount 等）を、SDK 形式（input_tokens 等、Anthropic 風の命名）に詰め替える。
   *
   * @param metadata - Optional LLM usage metadata（省略可能な LLM の使用量メタデータ）
   * @returns Usage object（Usage オブジェクト）
   */
  protected createUsage(
    metadata?: GenerateContentResponseUsageMetadata | null,
  ): Usage {
    const usage: Usage = {
      input_tokens: 0,
      output_tokens: 0,
    };

    if (!metadata) {
      return usage;
    }

    if (typeof metadata.promptTokenCount === 'number') {
      usage.input_tokens = metadata.promptTokenCount;
    }
    if (typeof metadata.candidatesTokenCount === 'number') {
      usage.output_tokens = metadata.candidatesTokenCount;
    }
    if (typeof metadata.cachedContentTokenCount === 'number') {
      usage.cache_read_input_tokens = metadata.cachedContentTokenCount;
    }
    if (typeof metadata.totalTokenCount === 'number') {
      usage.total_tokens = metadata.totalTokenCount;
    }

    return usage;
  }

  /**
   * Builds a CLIAssistantMessage from the current message state.
   *
   * 日本語
   * 現在のメッセージ状態から CLIAssistantMessage を組み立てる。
   *
   * @param parentToolUseId - null for main agent, string for subagent（メインエージェントなら null、サブエージェントなら文字列）
   * @returns CLIAssistantMessage（組み立てた assistant メッセージ）
   */
  protected buildMessage(parentToolUseId: string | null): CLIAssistantMessage {
    const state = this.getMessageState(parentToolUseId);

    if (!state.messageId) {
      throw new Error('Message not started');
    }

    // Enforce constraint: assistant message must contain only a single type of ContentBlock
    // 制約を強制する: assistant メッセージは 1 種類の ContentBlock しか含んではならない
    if (state.blocks.length > 0) {
      const blockTypes = new Set(state.blocks.map((block) => block.type));
      if (blockTypes.size > 1) {
        throw new Error(
          `Assistant message must contain only one type of ContentBlock, found: ${Array.from(blockTypes).join(', ')}`,
        );
      }
    }

    // Determine stop_reason based on content block types
    // If the message contains only tool_use blocks, set stop_reason to 'tool_use'
    // コンテンツブロックの種類に応じて stop_reason を決める。
    // tool_use ブロックだけを含むなら stop_reason を 'tool_use' にする（それ以外は null）
    const stopReason =
      state.blocks.length > 0 &&
      state.blocks.every((block) => block.type === 'tool_use')
        ? 'tool_use'
        : null;

    return {
      type: 'assistant',
      uuid: state.messageId,
      session_id: this.config.getSessionId(),
      parent_tool_use_id: parentToolUseId,
      message: {
        id: state.messageId,
        type: 'message',
        role: 'assistant',
        model: this.config.getModel(),
        content: state.blocks,
        stop_reason: stopReason,
        usage: state.usage,
      },
    };
  }

  /**
   * Finalizes pending blocks (text or thinking) by closing them.
   *
   * 日本語
   * 保留中のブロック（text または thinking）を閉じて確定する。
   * 【補足】対象は末尾のブロックが開いている場合だけ。onBlockClosed() はストリームモードで
   * content_block_stop イベントを出すためのフック（サブクラスがオーバーライドする）。
   *
   * @param state - Message state to finalize blocks for（ブロックを確定する対象のメッセージ状態）
   * @param parentToolUseId - null for main agent, string for subagent (optional, defaults to null)（メインなら null、サブエージェントなら文字列。省略時は null）
   */
  protected finalizePendingBlocks(
    state: MessageState,
    parentToolUseId?: string | null,
  ): void {
    const actualParentToolUseId = parentToolUseId ?? null;
    const lastBlock = state.blocks[state.blocks.length - 1];
    if (!lastBlock) {
      return;
    }

    const index = state.blocks.length - 1;
    if (!state.openBlocks.has(index)) {
      return;
    }

    if (lastBlock.type === 'text' || lastBlock.type === 'thinking') {
      this.onBlockClosed(state, index, actualParentToolUseId);
      this.closeBlock(state, index);
    }
  }

  /**
   * Opens a block (adds to openBlocks set).
   *
   * 日本語
   * ブロックを開く（openBlocks 集合に追加する）。
   *
   * @param state - Message state（メッセージ状態）
   * @param index - Block index（ブロックの添字）
   * @param _block - Content block（コンテンツブロック。基底クラスでは未使用で、`_` 接頭辞は未使用引数の慣習）
   */
  protected openBlock(
    state: MessageState,
    index: number,
    _block: ContentBlock,
  ): void {
    state.openBlocks.add(index);
  }

  /**
   * Closes a block (removes from openBlocks set).
   *
   * 日本語
   * ブロックを閉じる（openBlocks 集合から削除する）。
   *
   * @param state - Message state（メッセージ状態）
   * @param index - Block index（ブロックの添字）
   */
  protected closeBlock(state: MessageState, index: number): void {
    if (!state.openBlocks.has(index)) {
      return;
    }
    state.openBlocks.delete(index);
  }

  /**
   * Guarantees that a single assistant message aggregates only one
   * content block category (text, thinking, or tool use). When a new
   * block type is requested, the current message is finalized and a fresh
   * assistant message is started to honour the single-type constraint.
   *
   * 日本語
   * 1 つの assistant メッセージが 1 種類のコンテンツブロック（text・thinking・tool use のいずれか）だけを
   * 集約することを保証する。新しい種類のブロックが要求されたら、現在のメッセージを確定し、
   * 単一種類の制約を守るために新しい assistant メッセージを開始する。
   * 【補足】例: thinking → text → tool_use の順に届いた場合、assistant メッセージが 3 つに分かれて出力される。
   *
   * @param state - Message state（メッセージ状態）
   * @param targetType - Target block type（追加しようとしているブロックの種類）
   * @param parentToolUseId - null for main agent, string for subagent（メインなら null、サブエージェントなら文字列）
   */
  protected ensureBlockTypeConsistency(
    state: MessageState,
    targetType: ContentBlock['type'],
    parentToolUseId: string | null,
  ): void {
    if (state.currentBlockType === targetType) {
      return;
    }

    if (state.currentBlockType === null) {
      state.currentBlockType = targetType;
      return;
    }

    // Finalize current message and start new one
    // 現在のメッセージを確定し、新しいメッセージを開始する
    this.finalizeAssistantMessageInternal(state, parentToolUseId);
    this.startAssistantMessageInternal(state);
    state.currentBlockType = targetType;
  }

  /**
   * Starts a new assistant message, resetting state.
   *
   * 日本語
   * 状態をリセットして新しい assistant メッセージを開始する（新しい UUID を採番する）。
   *
   * @param state - Message state to reset（リセットするメッセージ状態）
   */
  protected startAssistantMessageInternal(state: MessageState): void {
    state.messageId = randomUUID();
    state.blocks = [];
    state.openBlocks = new Set<number>();
    state.usage = this.createUsage();
    state.messageStarted = false;
    state.finalized = false;
    state.currentBlockType = null;
  }

  /**
   * Finalizes an assistant message.
   *
   * 日本語
   * assistant メッセージを確定する。
   * 【補足】手順: (1) 確定済みなら組み立て直して返すだけ（二重出力しない）。(2) 開いているブロックをすべて閉じる。
   * (3) メッセージを組み立て、内容が 1 つでもあれば（messageStarted）emitMessageImpl() で出力する。
   *
   * @param state - Message state to finalize（確定するメッセージ状態）
   * @param parentToolUseId - null for main agent, string for subagent（メインなら null、サブエージェントなら文字列）
   * @returns CLIAssistantMessage（確定した assistant メッセージ）
   */
  protected finalizeAssistantMessageInternal(
    state: MessageState,
    parentToolUseId: string | null,
  ): CLIAssistantMessage {
    if (state.finalized) {
      return this.buildMessage(parentToolUseId);
    }
    state.finalized = true;

    this.finalizePendingBlocks(state, parentToolUseId);
    const orderedOpenBlocks = Array.from(state.openBlocks).sort(
      (a, b) => a - b,
    );
    for (const index of orderedOpenBlocks) {
      this.onBlockClosed(state, index, parentToolUseId);
      this.closeBlock(state, index);
    }

    const message = this.buildMessage(parentToolUseId);
    if (state.messageStarted) {
      this.emitMessageImpl(message);
    }
    return message;
  }

  /**
   * Abstract method for emitting messages. Implementations decide whether
   * to emit immediately (streaming) or collect for batch emission.
   * Note: The message object already contains parent_tool_use_id field,
   * so it doesn't need to be passed as a separate parameter.
   *
   * 日本語
   * メッセージ出力用の抽象メソッド。実装クラスが、即座に出力する（ストリーミング）か、
   * 溜めてまとめて出力するかを決める。
   * 注: メッセージオブジェクトはすでに parent_tool_use_id フィールドを含むため、別引数で渡す必要はない。
   *
   * @param message - Message to emit (already contains parent_tool_use_id if applicable)（出力するメッセージ。該当する場合は parent_tool_use_id を含む）
   */
  protected abstract emitMessageImpl(message: CLIMessage): void;

  /**
   * Emits a control-plane message (control_request / control_response).
   * Only meaningful in streaming adapters; batch adapters inherit this
   * no-op since control messages are not collected into the final array.
   *
   * 日本語
   * 制御プレーンのメッセージ（control_request / control_response）を出力する。
   * 意味を持つのはストリーミングアダプターだけ。制御メッセージは最終的な配列に集めないため、
   * バッチ型アダプターはこの何もしない実装をそのまま継承する。
   */
  protected emitControlMessageImpl(_message: ControlMessage): void {
    // Default: no-op for non-streaming / batch adapters.
    // 既定: 非ストリーミング / バッチ型アダプターでは何もしない。
  }

  /**
   * Abstract method to determine if stream events should be emitted.
   *
   * 日本語
   * ストリームイベント（部分メッセージ）を出力すべきかを判定する抽象メソッド。
   *
   * @returns true if stream events should be emitted（ストリームイベントを出力すべきなら true）
   */
  protected abstract shouldEmitStreamEvents(): boolean;

  /**
   * Hook method called when a text block is created.（テキストブロック作成時に呼ばれるフック）
   * Subclasses can override this to emit stream events.
   *
   * 日本語
   * 【補足】ストリームイベント用のフックメソッド（テンプレートメソッドパターンのフック）。
   * サブクラス（StreamJsonOutputAdapter）がオーバーライドして stream_event を出力できる。
   * 発火のタイミングはメソッド名のとおり（ブロック作成時・追記時・入力設定時・ブロックを閉じた時）。
   *
   * @param state - Message state（メッセージ状態）
   * @param index - Block index（ブロックの添字）
   * @param block - Text block that was created（作成されたテキストブロック）
   * @param parentToolUseId - null for main agent, string for subagent（メインなら null、サブエージェントなら文字列）
   */
  protected onTextBlockCreated(
    _state: MessageState,
    _index: number,
    _block: TextBlock,
    _parentToolUseId: string | null,
  ): void {
    // Default implementation does nothing
    // 既定の実装では何もしない（ストリームモードのサブクラスがオーバーライドしてイベントを出す）
  }

  /**
   * Hook method called when text content is appended.（テキストが追記されたときに呼ばれるフック）
   * Subclasses can override this to emit stream events.
   *
   * 日本語
   * 【補足】ストリームイベント用のフックメソッド（テンプレートメソッドパターンのフック）。
   * サブクラス（StreamJsonOutputAdapter）がオーバーライドして stream_event を出力できる。
   * 発火のタイミングはメソッド名のとおり（ブロック作成時・追記時・入力設定時・ブロックを閉じた時）。
   *
   * @param state - Message state（メッセージ状態）
   * @param index - Block index（ブロックの添字）
   * @param fragment - Text fragment that was appended（追記されたテキスト断片）
   * @param parentToolUseId - null for main agent, string for subagent（メインなら null、サブエージェントなら文字列）
   */
  protected onTextAppended(
    _state: MessageState,
    _index: number,
    _fragment: string,
    _parentToolUseId: string | null,
  ): void {
    // Default implementation does nothing
    // 既定の実装では何もしない（ストリームモードのサブクラスがオーバーライドしてイベントを出す）
  }

  /**
   * Hook method called when a thinking block is created.（思考（thinking）ブロック作成時に呼ばれるフック）
   * Subclasses can override this to emit stream events.
   *
   * 日本語
   * 【補足】ストリームイベント用のフックメソッド（テンプレートメソッドパターンのフック）。
   * サブクラス（StreamJsonOutputAdapter）がオーバーライドして stream_event を出力できる。
   * 発火のタイミングはメソッド名のとおり（ブロック作成時・追記時・入力設定時・ブロックを閉じた時）。
   *
   * @param state - Message state（メッセージ状態）
   * @param index - Block index（ブロックの添字）
   * @param block - Thinking block that was created（作成された思考ブロック）
   * @param parentToolUseId - null for main agent, string for subagent（メインなら null、サブエージェントなら文字列）
   */
  protected onThinkingBlockCreated(
    _state: MessageState,
    _index: number,
    _block: ThinkingBlock,
    _parentToolUseId: string | null,
  ): void {
    // Default implementation does nothing
    // 既定の実装では何もしない（ストリームモードのサブクラスがオーバーライドしてイベントを出す）
  }

  /**
   * Hook method called when thinking content is appended.（思考の内容が追記されたときに呼ばれるフック）
   * Subclasses can override this to emit stream events.
   *
   * 日本語
   * 【補足】ストリームイベント用のフックメソッド（テンプレートメソッドパターンのフック）。
   * サブクラス（StreamJsonOutputAdapter）がオーバーライドして stream_event を出力できる。
   * 発火のタイミングはメソッド名のとおり（ブロック作成時・追記時・入力設定時・ブロックを閉じた時）。
   *
   * @param state - Message state（メッセージ状態）
   * @param index - Block index（ブロックの添字）
   * @param fragment - Thinking fragment that was appended（追記された思考の断片）
   * @param parentToolUseId - null for main agent, string for subagent（メインなら null、サブエージェントなら文字列）
   */
  protected onThinkingAppended(
    _state: MessageState,
    _index: number,
    _fragment: string,
    _parentToolUseId: string | null,
  ): void {
    // Default implementation does nothing
    // 既定の実装では何もしない（ストリームモードのサブクラスがオーバーライドしてイベントを出す）
  }

  /**
   * Hook method called when a tool_use block is created.（tool_use ブロック作成時に呼ばれるフック）
   * Subclasses can override this to emit stream events.
   *
   * 日本語
   * 【補足】ストリームイベント用のフックメソッド（テンプレートメソッドパターンのフック）。
   * サブクラス（StreamJsonOutputAdapter）がオーバーライドして stream_event を出力できる。
   * 発火のタイミングはメソッド名のとおり（ブロック作成時・追記時・入力設定時・ブロックを閉じた時）。
   *
   * @param state - Message state（メッセージ状態）
   * @param index - Block index（ブロックの添字）
   * @param block - Tool use block that was created（作成された tool_use ブロック）
   * @param parentToolUseId - null for main agent, string for subagent（メインなら null、サブエージェントなら文字列）
   */
  protected onToolUseBlockCreated(
    _state: MessageState,
    _index: number,
    _block: ToolUseBlock,
    _parentToolUseId: string | null,
  ): void {
    // Default implementation does nothing
    // 既定の実装では何もしない（ストリームモードのサブクラスがオーバーライドしてイベントを出す）
  }

  /**
   * Hook method called when tool_use input is set.（tool_use の入力が設定されたときに呼ばれるフック）
   * Subclasses can override this to emit stream events.
   *
   * 日本語
   * 【補足】ストリームイベント用のフックメソッド（テンプレートメソッドパターンのフック）。
   * サブクラス（StreamJsonOutputAdapter）がオーバーライドして stream_event を出力できる。
   * 発火のタイミングはメソッド名のとおり（ブロック作成時・追記時・入力設定時・ブロックを閉じた時）。
   *
   * @param state - Message state（メッセージ状態）
   * @param index - Block index（ブロックの添字）
   * @param input - Tool use input that was set（設定されたツール入力）
   * @param parentToolUseId - null for main agent, string for subagent（メインなら null、サブエージェントなら文字列）
   */
  protected onToolUseInputSet(
    _state: MessageState,
    _index: number,
    _input: unknown,
    _parentToolUseId: string | null,
  ): void {
    // Default implementation does nothing
    // 既定の実装では何もしない（ストリームモードのサブクラスがオーバーライドしてイベントを出す）
  }

  /**
   * Hook method called when a block is closed.（ブロックが閉じられたときに呼ばれるフック）
   * Subclasses can override this to emit stream events.
   *
   * 日本語
   * 【補足】ストリームイベント用のフックメソッド（テンプレートメソッドパターンのフック）。
   * サブクラス（StreamJsonOutputAdapter）がオーバーライドして stream_event を出力できる。
   * 発火のタイミングはメソッド名のとおり（ブロック作成時・追記時・入力設定時・ブロックを閉じた時）。
   *
   * @param state - Message state（メッセージ状態）
   * @param index - Block index（ブロックの添字）
   * @param parentToolUseId - null for main agent, string for subagent（メインなら null、サブエージェントなら文字列）
   */
  protected onBlockClosed(
    _state: MessageState,
    _index: number,
    _parentToolUseId: string | null,
  ): void {
    // Default implementation does nothing
    // 既定の実装では何もしない（ストリームモードのサブクラスがオーバーライドしてイベントを出す）
  }

  /**
   * Hook method called to ensure message is started.（メッセージの開始を保証する際に呼ばれるフック）
   * Subclasses can override this to emit message_start events.（サブクラスはオーバーライドして message_start イベントを出せる）
   *
   * @param state - Message state（メッセージ状態）
   * @param parentToolUseId - null for main agent, string for subagent（メインなら null、サブエージェントなら文字列）
   */
  protected onEnsureMessageStarted(
    _state: MessageState,
    _parentToolUseId: string | null,
  ): void {
    // Default implementation does nothing
    // 既定の実装では何もしない（ストリームモードのサブクラスがオーバーライドしてイベントを出す）
  }

  /**
   * Gets the session ID from config.（Config からセッション ID を取得する）
   *
   * @returns Session ID（セッション ID）
   */
  getSessionId(): string {
    return this.config.getSessionId();
  }

  /**
   * Gets the model name from config.（Config からモデル名を取得する）
   *
   * @returns Model name（モデル名）
   */
  getModel(): string {
    return this.config.getModel();
  }

  // ========== Main Agent APIs ==========
  // ========== メインエージェント用 API ==========

  /**
   * Starts a new assistant message for the main agent.
   * This is a shared implementation used by both streaming and non-streaming adapters.（ストリーミング・非ストリーミング共通の実装）
   * （メインエージェント用に新しい assistant メッセージを開始する）
   */
  startAssistantMessage(): void {
    this.startAssistantMessageInternal(this.mainAgentMessageState);
  }

  /**
   * Starts a replacement provider attempt. Continuation retries keep the
   * already-delivered text; fresh retries and fallbacks discard the pending
   * assistant state. Streaming adapters override this to pair any tool_use
   * frames that are already on the wire before resetting.
   *
   * 日本語
   * プロバイダー（LLM API）への試行をやり直す。続き（continuation）の再試行では、すでに届けたテキストを残す。
   * 最初からの再試行やモデルのフォールバックでは、保留中の assistant 状態を破棄する。
   * ストリーミングアダプターはこれをオーバーライドし、リセット前に、すでに送出済みの tool_use フレームと
   * 対になる結果を出す。
   *
   * 【補足】呼び出し元: packages/cli/src/nonInteractiveCli.ts の discardAbandonedAttempt()（Retry / ModelFallback イベント時）。
   * preserveText=true の場合は、破棄対象（discardedToolCalls）の tool_use ブロックだけを取り除き、
   * 残したブロックの添字を詰め直して openBlocks も対応させる。false の場合はメッセージ状態を丸ごと作り直す。
   */
  restartAttempt(
    preserveText: boolean,
    discardedToolCalls: ToolCallRequestInfo[],
  ): void {
    if (preserveText) {
      const discardedIds = new Set(
        discardedToolCalls.map((request) => request.callId),
      );
      if (discardedIds.size > 0) {
        const state = this.mainAgentMessageState;
        const retainedBlocks: ContentBlock[] = [];
        const retainedOpenBlocks = new Set<number>();
        for (const [index, block] of state.blocks.entries()) {
          if (block.type === 'tool_use' && discardedIds.has(block.id)) {
            continue;
          }
          const retainedIndex = retainedBlocks.length;
          retainedBlocks.push(block);
          if (state.openBlocks.has(index)) {
            retainedOpenBlocks.add(retainedIndex);
          }
        }
        state.blocks = retainedBlocks;
        state.openBlocks = retainedOpenBlocks;
        state.currentBlockType = retainedBlocks.at(-1)?.type ?? null;
        state.messageStarted = retainedBlocks.length > 0;
      }
      return;
    }
    this.startAssistantMessageInternal(this.mainAgentMessageState);
  }

  // 【補足】破棄された試行で要求されていたツール呼び出しに対し、「実行前に再試行されたためスキップ」という
  // エラーの tool_result を出力する。すでに tool_use を送ってしまった SDK 側が、対応する結果を待ち続けないようにするため
  // （tool_use と tool_result は必ず対にするというプロトコル上の約束）。
  // 呼び出し元: packages/cli/src/nonInteractive/io/StreamJsonOutputAdapter.ts の restartAttempt()（現状ここだけ）。
  protected emitDiscardedAttemptToolResults(
    discardedToolCalls: ToolCallRequestInfo[],
  ): void {
    const message =
      'Skipped because the provider attempt was retried before execution.';
    for (const request of discardedToolCalls) {
      this.emitToolResult(
        request,
        createNotStartedToolErrorResponse(request, message),
      );
    }
  }

  /**
   * Processes an LLM stream event.
   * This is a shared implementation used by both streaming and non-streaming adapters.
   *
   * 日本語
   * LLM のストリームイベントを処理する。ストリーミング・非ストリーミング共通の実装。
   *
   * 【補足】イベント種別ごとの処理:
   * - Content / Citation: テキストブロックに追記する。Thought: 思考ブロックに追記する。
   * - ToolCallRequest: tool_use ブロックを追加する。Finished: 使用量を記録し、開いているテキスト/思考ブロックを閉じる。
   * - Error: 対話モードと同じ書式に整形したエラー文をテキストとして追記する。
   * - ModelFallback: system メッセージ（subtype: model_fallback）として出力する。
   * すでに確定（finalized）したメッセージには何も追加しない。
   * 呼び出し元: packages/cli/src/nonInteractiveCli.ts の LLM ストリーム処理ループ。
   *
   * @param event - LLM stream event（LLM のストリームイベント）
   */
  processEvent(event: ServerLlmStreamEvent): void {
    const state = this.mainAgentMessageState;
    if (state.finalized) {
      return;
    }

    switch (event.type) {
      case LlmEventType.Content:
        this.appendText(state, event.value, null);
        break;
      case LlmEventType.Citation:
        if (typeof event.value === 'string') {
          this.appendText(state, `\n${event.value}`, null);
        }
        break;
      case LlmEventType.Thought:
        this.appendThinking(
          state,
          event.value.subject,
          event.value.description,
          null,
        );
        break;
      case LlmEventType.ToolCallRequest:
        this.appendToolUse(state, event.value, null);
        break;
      case LlmEventType.Finished:
        if (event.value?.usageMetadata) {
          state.usage = this.createUsage(event.value.usageMetadata);
        }
        this.finalizePendingBlocks(state, null);
        break;
      case LlmEventType.Error: {
        // Format the error message using parseAndFormatApiError for consistency
        // with interactive mode error display
        // 対話モードのエラー表示と揃えるため、parseAndFormatApiError でエラーメッセージを整形する
        const errorText = parseAndFormatApiError(
          event.value.error,
          this.config.getContentGeneratorConfig()?.authType,
        );
        this.appendText(state, errorText, null);
        break;
      }
      case LlmEventType.ModelFallback:
        // Surface model fallback transitions so non-interactive consumers
        // (CI pipelines, SDK clients) can observe capacity-driven model
        // switches without parsing assistant content.
        // モデルのフォールバック（切り替わり）を表に出し、非対話の利用者（CI パイプライン、SDK クライアント）が
        // assistant の本文を解析しなくても、容量不足などによるモデル切り替えを観測できるようにする。
        this.emitSystemMessage('model_fallback', {
          fromModel: event.fromModel,
          toModel: event.toModel,
          statusCode: event.statusCode,
          fallbackIndex: event.fallbackIndex,
        });
        break;
      default:
        break;
    }
  }

  // ========== Subagent APIs ==========
  // ========== サブエージェント用 API ==========
  // 【補足】サブエージェント（Task ツール等で起動される子エージェント）の出力は、parent_tool_use_id に
  // 起動元ツール呼び出しの ID を入れて、メインの出力ストリームに混ぜて出す。

  /**
   * Starts a new assistant message for a subagent.
   * This is a shared implementation used by both streaming and non-streaming adapters.（ストリーミング・非ストリーミング共通の実装）
   * （サブエージェント用に新しい assistant メッセージを開始する）
   *
   * @param parentToolUseId - Parent tool use ID（親のツール呼び出し ID）
   */
  startSubagentAssistantMessage(parentToolUseId: string): void {
    const state = this.getMessageState(parentToolUseId);
    this.startAssistantMessageInternal(state);
  }

  /**
   * Finalizes a subagent assistant message.（サブエージェントの assistant メッセージを確定する）
   * This is a shared implementation used by both streaming and non-streaming adapters.（ストリーミング・非ストリーミング共通の実装）
   *
   * @param parentToolUseId - Parent tool use ID（親のツール呼び出し ID）
   * @returns CLIAssistantMessage（assistant メッセージ）
   */
  finalizeSubagentAssistantMessage(
    parentToolUseId: string,
  ): CLIAssistantMessage {
    const state = this.getMessageState(parentToolUseId);
    return this.finalizeAssistantMessageInternal(state, parentToolUseId);
  }

  /**
   * Emits a subagent error result message.（サブエージェントのエラー結果メッセージを出力する）
   * This is a shared implementation used by both streaming and non-streaming adapters.（ストリーミング・非ストリーミング共通の実装）
   *
   * @param errorMessage - Error message（エラーメッセージ）
   * @param numTurns - Number of turns（ターン数）
   * @param parentToolUseId - Parent tool use ID（親のツール呼び出し ID）
   */
  emitSubagentErrorResult(
    errorMessage: string,
    numTurns: number,
    parentToolUseId: string,
  ): void {
    const state = this.getMessageState(parentToolUseId);
    // Finalize any pending assistant message
    // 保留中の assistant メッセージがあれば確定させてから、エラー結果を出す
    if (state.messageStarted && !state.finalized) {
      this.finalizeSubagentAssistantMessage(parentToolUseId);
    }

    const errorResult = this.buildSubagentErrorResult(errorMessage, numTurns);
    this.emitMessageImpl(errorResult);
  }

  /**
   * Processes a subagent tool call.
   * This is a shared implementation used by both streaming and non-streaming adapters.（ストリーミング・非ストリーミング共通の実装）
   * Uses template method pattern with hooks for stream events.（ストリームイベント用のフックを持つテンプレートメソッドパターンを使う）
   *
   * 日本語
   * サブエージェントのツール呼び出しを処理する。
   * ストリームイベント用のフックを持つテンプレートメソッドパターンを使う。
   * 【補足】手順: (1) テキストが溜まっていれば先に確定して新メッセージを開始。(2) tool_use ブロックを作って即座に閉じる。
   * (3) tool_use だけのメッセージをすぐ確定し、次のメッセージを開始しておく。
   * サブエージェントのツール呼び出しは LLM ストリームではなく、完了済みの呼び出し情報（AgentResultDisplay.toolCalls）として届くため、
   * 入力（args）も一度に設定される。
   *
   * @param toolCall - Tool call information（ツール呼び出し情報）
   * @param parentToolUseId - Parent tool use ID（親のツール呼び出し ID）
   */
  processSubagentToolCall(
    toolCall: NonNullable<AgentResultDisplay['toolCalls']>[number],
    parentToolUseId: string,
  ): void {
    const state = this.getMessageState(parentToolUseId);

    // Finalize any pending text message before starting tool_use
    // tool_use を始める前に、保留中のテキストメッセージを確定する
    const hasText =
      state.blocks.some((b) => b.type === 'text') ||
      (state.currentBlockType === 'text' && state.blocks.length > 0);
    if (hasText) {
      this.finalizeSubagentAssistantMessage(parentToolUseId);
      this.startSubagentAssistantMessage(parentToolUseId);
    }

    // Ensure message is started before appending tool_use
    // tool_use を追加する前に、メッセージが開始されていることを保証する
    if (!state.messageId || !state.messageStarted) {
      this.startAssistantMessageInternal(state);
    }

    this.ensureBlockTypeConsistency(state, 'tool_use', parentToolUseId);
    this.ensureMessageStarted(state, parentToolUseId);
    this.finalizePendingBlocks(state, parentToolUseId);

    const { index } = this.createSubagentToolUseBlock(
      state,
      toolCall,
      parentToolUseId,
    );

    // Process tool use block creation and closure
    // Subclasses can override hook methods to emit stream events
    // tool_use ブロックの作成と終了を処理する。
    // サブクラスはフックメソッドをオーバーライドしてストリームイベントを出せる
    this.processSubagentToolUseBlock(state, index, toolCall, parentToolUseId);

    // Finalize tool_use message immediately
    // tool_use メッセージを即座に確定する
    this.finalizeSubagentAssistantMessage(parentToolUseId);
    this.startSubagentAssistantMessage(parentToolUseId);
  }

  /**
   * Processes a tool use block for subagent.
   * This method is called by processSubagentToolCall to handle tool use block creation,
   * input setting, and closure. Subclasses can override this to customize behavior.
   *
   * 日本語
   * サブエージェント用の tool_use ブロックを処理する。
   * processSubagentToolCall から呼ばれ、tool_use ブロックの作成・入力の設定・終了を扱う。
   * サブクラスはこれをオーバーライドして動作を変更できる。
   *
   * @param state - Message state（メッセージ状態）
   * @param index - Block index（ブロックの添字）
   * @param toolCall - Tool call information（ツール呼び出し情報）
   * @param parentToolUseId - Parent tool use ID（親のツール呼び出し ID）
   */
  protected processSubagentToolUseBlock(
    state: MessageState,
    index: number,
    toolCall: NonNullable<AgentResultDisplay['toolCalls']>[number],
    parentToolUseId: string,
  ): void {
    // Emit tool_use block creation event (with empty input)
    // tool_use ブロック作成イベントを出す（入力は空。実際の引数は後続の入力設定で渡す）
    const startBlock: ToolUseBlock = {
      type: 'tool_use',
      id: toolCall.callId,
      name: toolCall.name,
      input: {},
    };
    this.onToolUseBlockCreated(state, index, startBlock, parentToolUseId);
    this.onToolUseInputSet(state, index, toolCall.args ?? {}, parentToolUseId);
    this.onBlockClosed(state, index, parentToolUseId);
    this.closeBlock(state, index);
  }

  /**
   * Updates the last assistant message.（直近の assistant メッセージを更新する）
   * Subclasses can override this to customize tracking behavior.（サブクラスはオーバーライドして記録方法を変更できる）
   *
   * @param message - Assistant message to track（記録する assistant メッセージ）
   */
  protected updateLastAssistantMessage(message: CLIAssistantMessage): void {
    this.lastAssistantMessage = message;
  }

  // ========== Shared Content Block Methods ==========
  // ========== コンテンツブロック操作の共通メソッド ==========

  /**
   * Appends text content to the current message.（現在のメッセージにテキストを追記する）
   * Uses template method pattern with hooks for stream events.（ストリームイベント用のフックを持つテンプレートメソッドパターンを使う）
   *
   * @param state - Message state（メッセージ状態）
   * @param fragment - Text fragment to append（追記するテキスト断片）
   * @param parentToolUseId - null for main agent, string for subagent（メインなら null、サブエージェントなら文字列）
   */
  // 【補足】処理の流れ: (1) 空文字は無視。(2) ブロック種別を text に揃える（違えばメッセージを分割）。
  // (3) 末尾が text ブロックでなければ新規作成してフックを呼ぶ。(4) 末尾の text ブロックに断片を連結し、追記フックを呼ぶ。
  // `satisfies TextBlock` は「型に適合するか検査するが、推論された型はそのまま保つ」TypeScript 4.9+ の構文。
  protected appendText(
    state: MessageState,
    fragment: string,
    parentToolUseId: string | null,
  ): void {
    if (fragment.length === 0) {
      return;
    }

    this.ensureBlockTypeConsistency(state, 'text', parentToolUseId);
    this.ensureMessageStarted(state, parentToolUseId);

    let current = state.blocks[state.blocks.length - 1] as
      | TextBlock
      | undefined;
    const isNewBlock = !current || current.type !== 'text';
    if (isNewBlock) {
      current = { type: 'text', text: '' } satisfies TextBlock;
      const index = state.blocks.length;
      state.blocks.push(current);
      this.openBlock(state, index, current);
      this.onTextBlockCreated(state, index, current, parentToolUseId);
    }

    // current is guaranteed to be defined here (either existing or newly created)
    // ここでは current は必ず定義済み（既存ブロックか、新規作成したブロック）。
    // 【補足】`current!` の `!` は非 null アサーション（コンパイラに「null/undefined ではない」と伝えるだけで実行時チェックは無い）。
    current!.text += fragment;
    const index = state.blocks.length - 1;
    this.onTextAppended(state, index, fragment, parentToolUseId);
  }

  /**
   * Appends thinking content to the current message.（現在のメッセージに思考（thinking）の内容を追記する）
   * Uses template method pattern with hooks for stream events.（ストリームイベント用のフックを持つテンプレートメソッドパターンを使う）
   *
   * @param state - Message state（メッセージ状態）
   * @param subject - Thinking subject（思考の見出し）
   * @param description - Thinking description（思考の本文）
   * @param parentToolUseId - null for main agent, string for subagent（メインなら null、サブエージェントなら文字列）
   */
  protected appendThinking(
    state: MessageState,
    subject?: string,
    description?: string,
    parentToolUseId?: string | null,
  ): void {
    const actualParentToolUseId = parentToolUseId ?? null;

    // Build fragment without trimming to preserve whitespace in streaming content
    // Only filter out null/undefined/empty values
    // ストリーミング中の空白を保つため、trim せずに断片を組み立てる。
    // null/undefined/空文字だけを除外する（見出しと本文があれば「見出し: 本文」の形にする）
    const parts: string[] = [];
    if (subject && subject.length > 0) {
      parts.push(subject);
    }
    if (description && description.length > 0) {
      parts.push(description);
    }

    const fragment = parts.join(': ');
    if (!fragment) {
      return;
    }

    this.ensureBlockTypeConsistency(state, 'thinking', actualParentToolUseId);
    this.ensureMessageStarted(state, actualParentToolUseId);

    let current = state.blocks[state.blocks.length - 1] as
      | ThinkingBlock
      | undefined;
    const isNewBlock = !current || current.type !== 'thinking';
    if (isNewBlock) {
      current = {
        type: 'thinking',
        thinking: '',
        signature: subject,
      } satisfies ThinkingBlock;
      const index = state.blocks.length;
      state.blocks.push(current);
      this.openBlock(state, index, current);
      this.onThinkingBlockCreated(state, index, current, actualParentToolUseId);
    }

    // current is guaranteed to be defined here (either existing or newly created)
    // ここでは current は必ず定義済み（既存ブロックか、新規作成したブロック）
    current!.thinking = `${current!.thinking ?? ''}${fragment}`;
    const index = state.blocks.length - 1;
    this.onThinkingAppended(state, index, fragment, actualParentToolUseId);
  }

  /**
   * Appends a tool_use block to the current message.（現在のメッセージに tool_use ブロックを追加する）
   * Uses template method pattern with hooks for stream events.（ストリームイベント用のフックを持つテンプレートメソッドパターンを使う）
   *
   * @param state - Message state（メッセージ状態）
   * @param request - Tool call request info（ツール呼び出しのリクエスト情報）
   * @param parentToolUseId - null for main agent, string for subagent（メインなら null、サブエージェントなら文字列）
   */
  // 【補足】LLM の ToolCallRequest イベント 1 つにつき tool_use ブロックを 1 つ追加し、すぐ閉じる。
  // 状態には完全な引数（request.args）を持つブロックを保存し、ストリームイベント用には「入力が空の開始ブロック」→
  // 「入力設定」の 2 段階でフックを呼ぶ（SDK の content_block_start / input_json_delta の流れに合わせるため【推測】）。
  protected appendToolUse(
    state: MessageState,
    request: ToolCallRequestInfo,
    parentToolUseId: string | null,
  ): void {
    this.ensureBlockTypeConsistency(state, 'tool_use', parentToolUseId);
    this.ensureMessageStarted(state, parentToolUseId);
    this.finalizePendingBlocks(state, parentToolUseId);

    const index = state.blocks.length;
    const block: ToolUseBlock = {
      type: 'tool_use',
      id: request.callId,
      name: request.name,
      input: request.args,
    };
    state.blocks.push(block);
    this.openBlock(state, index, block);

    // Emit tool_use block creation event (with empty input)
    // tool_use ブロック作成イベントを出す（入力は空。実際の引数は後続の入力設定で渡す）
    const startBlock: ToolUseBlock = {
      type: 'tool_use',
      id: request.callId,
      name: request.name,
      input: {},
    };
    this.onToolUseBlockCreated(state, index, startBlock, parentToolUseId);
    this.onToolUseInputSet(state, index, request.args ?? {}, parentToolUseId);

    this.onBlockClosed(state, index, parentToolUseId);
    this.closeBlock(state, index);
  }

  /**
   * Ensures that a message has been started.（メッセージが開始済みであることを保証する）
   * Calls hook method for subclasses to emit message_start events.（サブクラスが message_start イベントを出せるようフックを呼ぶ。初回のみ）
   *
   * @param state - Message state（メッセージ状態）
   * @param parentToolUseId - null for main agent, string for subagent（メインなら null、サブエージェントなら文字列）
   */
  protected ensureMessageStarted(
    state: MessageState,
    parentToolUseId: string | null,
  ): void {
    if (state.messageStarted) {
      return;
    }
    state.messageStarted = true;
    this.onEnsureMessageStarted(state, parentToolUseId);
  }

  /**
   * Creates and adds a tool_use block to the state.（tool_use ブロックを作成して状態に追加する）
   * This is a shared helper method used by processSubagentToolCall implementations.（processSubagentToolCall の実装から使われる共通ヘルパー）
   *
   * @param state - Message state（メッセージ状態）
   * @param toolCall - Tool call information（ツール呼び出し情報）
   * @param parentToolUseId - Parent tool use ID（親のツール呼び出し ID）
   * @returns The created block and its index（作成したブロックとその添字）
   */
  protected createSubagentToolUseBlock(
    state: MessageState,
    toolCall: NonNullable<AgentResultDisplay['toolCalls']>[number],
    _parentToolUseId: string,
  ): { block: ToolUseBlock; index: number } {
    const index = state.blocks.length;
    const block: ToolUseBlock = {
      type: 'tool_use',
      id: toolCall.callId,
      name: toolCall.name,
      input: toolCall.args || {},
    };
    state.blocks.push(block);
    this.openBlock(state, index, block);
    return { block, index };
  }

  /**
   * Emits a user message.（user メッセージを出力する）
   * @param parts - Array of Part objects（Part オブジェクトの配列）
   * @param parentToolUseId - Optional parent tool use ID for subagent messages（サブエージェントのメッセージ用の親ツール呼び出し ID。省略可）
   */
  emitUserMessage(parts: Part[], parentToolUseId?: string | null): void {
    const content = partsToContentBlock(parts);
    const message: CLIUserMessage = {
      type: 'user',
      uuid: randomUUID(),
      session_id: this.getSessionId(),
      parent_tool_use_id: parentToolUseId ?? null,
      message: {
        role: 'user',
        content,
      },
    };
    this.emitMessageImpl(message);
  }

  /**
   * Checks if responseParts contain any functionResponse with an error.
   * This handles cancelled responses and other error cases where the error
   * is embedded in responseParts rather than the top-level error field.
   * （responseParts の中にエラーを含む functionResponse があるか確認する。トップレベルの error フィールドではなく
   * responseParts に埋め込まれたエラー（キャンセルされた応答など）を扱うため）
   * @param responseParts - Array of Part objects（Part オブジェクトの配列）
   * @returns Error message if found, undefined otherwise（見つかればエラーメッセージ、なければ undefined）
   */
  private checkResponsePartsForError(
    responseParts: Part[] | undefined,
  ): string | undefined {
    // Use the shared helper function defined at file level
    // ファイル末尾付近で定義されたモジュールレベルの共通ヘルパー関数を使う（同名だが別物）
    return checkResponsePartsForError(responseParts);
  }

  /**
   * Emits a tool result message.
   * Collects execution denied tool calls for inclusion in result messages.
   * Handles both explicit errors (response.error) and errors embedded in
   * responseParts (e.g., cancelled responses).
   *
   * 日本語
   * ツール結果メッセージを出力する。
   * 実行を拒否されたツール呼び出しを集め、result メッセージに含められるようにする。
   * 明示的なエラー（response.error）と、responseParts に埋め込まれたエラー（キャンセルされた応答など）の両方を扱う。
   *
   * 【補足】ツール結果は SDK（Anthropic 形式）の慣習どおり、role: 'user' のメッセージ内の tool_result ブロックとして出す。
   * 本文は toolResultContent() で文字列化した後、projectHeadlessToolResultContent() で非対話出力向けに整形（投影）する。
   * observeHeadlessToolResultProjection() は整形前後の差分を診断用に記録する（出力内容自体は変えない）。
   *
   * @param request - Tool call request info（ツール呼び出しのリクエスト情報）
   * @param response - Tool call response info（ツール呼び出しのレスポンス情報）
   * @param parentToolUseId - Parent tool use ID (null for main agent)（親のツール呼び出し ID。メインエージェントなら null）
   */
  emitToolResult(
    request: ToolCallRequestInfo,
    response: ToolCallResponseInfo,
    parentToolUseId: string | null = null,
  ): void {
    // Check for errors in responseParts (e.g., cancelled responses)
    // responseParts 内のエラー（キャンセルされた応答など）を確認する
    const responsePartsError = this.checkResponsePartsForError(
      response.responseParts,
    );

    // Determine if this is an error response
    // エラー応答かどうかを判定する
    const hasError = Boolean(response.error) || Boolean(responsePartsError);

    // Track permission denials (execution denied errors)
    // 権限拒否（EXECUTION_DENIED エラー）を記録する
    if (
      response.error &&
      response.errorType === ToolErrorType.EXECUTION_DENIED
    ) {
      const denial: CLIPermissionDenial = {
        tool_name: request.name,
        tool_use_id: request.callId,
        tool_input: request.args,
      };
      this.permissionDenials.push(denial);
    }

    const block: ToolResultBlock = {
      type: 'tool_result',
      tool_use_id: request.callId,
      is_error: hasError,
    };
    const content = toolResultContent(response);
    let projectedContent: string | undefined;
    if (content !== undefined) {
      projectedContent = projectHeadlessToolResultContent(content);
      block.content = projectedContent;
    }

    const message: CLIUserMessage = {
      type: 'user',
      uuid: randomUUID(),
      session_id: this.getSessionId(),
      parent_tool_use_id: parentToolUseId,
      message: {
        role: 'user',
        content: [block],
      },
    };
    if (content !== undefined && projectedContent !== undefined) {
      observeHeadlessToolResultProjection(
        message,
        content,
        projectedContent,
        request.callId,
        response.boundaryArtifact ??
          toolResultBoundaryArtifact(
            response.persistedOutputFiles,
            response.artifacts,
          ),
      );
    }
    this.emitMessageImpl(message);
  }

  /**
   * Emits a system message.（system メッセージを出力する）
   * @param subtype - System message subtype（system メッセージの種別）
   * @param data - Optional data payload（付随データ。省略可）
   */
  emitSystemMessage(subtype: string, data?: unknown): void {
    const systemMessage = {
      type: 'system',
      subtype,
      uuid: randomUUID(),
      session_id: this.getSessionId(),
      parent_tool_use_id: null,
      data,
    } as const;
    this.emitMessageImpl(systemMessage);
  }

  /**
   * Emits a `can_use_tool` permission control_request so an external consumer
   * can approve or deny the tool call. Pairs with {@link emitControlResponse}.
   *
   * 日本語
   * `can_use_tool` 権限の control_request を出力し、外部の利用者がツール呼び出しを承認・拒否できるようにする。
   * {@link emitControlResponse} と対で使う。
   * 【補足】出力は emitControlMessageImpl() 経由なので、バッチ型の JsonOutputAdapter では何も出ない。
   * 利用元: packages/cli/src/dualOutput/DualOutputBridge.ts の emitPermissionRequest()（TUI と JSON の二重出力）。
   * そのブリッジは packages/cli/src/ui/AppContainer.tsx と packages/cli/src/ui/opentui/live-session.ts から呼ばれる。
   */
  emitPermissionRequest(
    requestId: string,
    toolName: string,
    toolUseId: string,
    input: unknown,
    blockedPath: string | null = null,
    permissionSuggestions: PermissionSuggestion[] | null = null,
  ): void {
    const message: ControlMessage = {
      type: 'control_request',
      request_id: requestId,
      request: {
        subtype: 'can_use_tool',
        tool_name: toolName,
        tool_use_id: toolUseId,
        input,
        permission_suggestions: permissionSuggestions,
        blocked_path: blockedPath,
      },
    };
    this.emitControlMessageImpl(message);
  }

  /**
   * Emits a control_response carrying a permission approval result.
   * Used both to mirror TUI-native resolutions back to external consumers
   * and to acknowledge externally-supplied confirmation_responses.
   *
   * 日本語
   * 権限承認の結果を載せた control_response を出力する。
   * TUI 側で解決された承認結果を外部の利用者へ反映する場合と、外部から届いた confirmation_response に
   * 受領を返す場合の両方で使われる。
   */
  emitControlResponse(requestId: string, allowed: boolean): void {
    const message: ControlMessage = {
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: requestId,
        response: { allowed },
      },
    };
    this.emitControlMessageImpl(message);
  }

  /**
   * Emits a control_response with subtype `error`. Used to reject an
   * external confirmation_response that cannot be honored (unknown
   * request_id, tool call already resolved, etc.) so the consumer can
   * surface or retry, instead of waiting forever for an implicit ack.
   *
   * 日本語
   * subtype が `error` の control_response を出力する。受け付けられない外部の confirmation_response
   * （未知の request_id、すでに解決済みのツール呼び出しなど）を拒否するために使い、
   * 利用者が暗黙の受領を永遠に待ち続けるのではなく、エラー表示や再試行ができるようにする。
   */
  emitControlError(requestId: string, errorMessage: string): void {
    const message: ControlMessage = {
      type: 'control_response',
      response: {
        subtype: 'error',
        request_id: requestId,
        error: errorMessage,
      },
    };
    this.emitControlMessageImpl(message);
  }

  /**
   * Emits a tool progress stream event.
   * Default implementation is a no-op. StreamJsonOutputAdapter overrides this
   * to emit stream events when includePartialMessages is enabled.
   *
   * 日本語
   * ツールの進捗を表すストリームイベントを出力する。
   * 既定の実装は何もしない。StreamJsonOutputAdapter がこれをオーバーライドし、
   * includePartialMessages が有効なときにストリームイベントを出す。
   *
   * @param _request - Tool call request info（ツール呼び出しのリクエスト情報）
   * @param _progress - Structured MCP progress data or shell liveness heartbeat（MCP の構造化進捗データ、またはシェルの生存確認ハートビート）
   */
  emitToolProgress(
    _request: ToolCallRequestInfo,
    _progress: McpToolProgressData | ShellProgressData,
  ): void {
    // No-op in base class. Only StreamJsonOutputAdapter emits tool progress
    // as stream events when includePartialMessages is enabled.
    // 基底クラスでは何もしない。includePartialMessages が有効なとき、
    // StreamJsonOutputAdapter だけがツール進捗をストリームイベントとして出力する。
  }

  /**
   * Builds a result message from options.
   * Helper method used by both emitResult implementations.
   * Includes permission denials collected from execution denied tool calls.
   *
   * 日本語
   * オプションから result メッセージを組み立てる。
   * 両方の emitResult 実装（JSON / stream-json）から使われるヘルパー。
   * 実行を拒否されたツール呼び出しから集めた権限拒否（permission_denials）も含める。
   * 【補足】result 本文の優先順位: structuredResult（あれば JSON 文字列化）> summary > 直近 assistant メッセージのテキスト。
   * isError の場合は error_during_execution（または指定の subtype）でエラー形式を返す。
   *
   * @param options - Result options（result のオプション）
   * @param lastAssistantMessage - Last assistant message for text extraction（テキスト抽出に使う直近の assistant メッセージ）
   * @returns CLIResultMessage（result メッセージ）
   */
  protected buildResultMessage(
    options: ResultOptions,
    lastAssistantMessage: CLIAssistantMessage | null,
  ): CLIResultMessage {
    const usage = options.usage ?? createExtendedUsage();
    const resultText =
      options.summary ??
      (lastAssistantMessage
        ? extractTextFromBlocks(lastAssistantMessage.message.content)
        : '');

    const baseUuid = randomUUID();
    const baseSessionId = this.getSessionId();

    if (options.isError) {
      const errorMessage = options.errorMessage ?? 'Unknown error';
      return {
        type: 'result',
        subtype:
          (options.subtype as CLIResultMessageError['subtype']) ??
          'error_during_execution',
        uuid: baseUuid,
        session_id: baseSessionId,
        is_error: true,
        duration_ms: options.durationMs,
        duration_api_ms: options.apiDurationMs,
        num_turns: options.numTurns,
        usage,
        permission_denials: [...this.permissionDenials],
        error: { message: errorMessage },
      };
    } else {
      // Track presence by property existence — `runNonInteractive` may
      // legitimately pass `structuredResult: undefined` (e.g. the model
      // called structured_output with no args under an empty schema).
      // A `!== undefined` sentinel would silently fall back to the
      // free-text `resultText` path and drop the `structured_result`
      // field, breaking the structured-output contract.
      //
      // Normalize an `undefined` submission to `null` so both
      // `JSON.stringify` (for `result`) and the top-level
      // `structured_result` field render as a JSON-safe `null` instead
      // of being silently omitted.
      //
      // 日本語
      // 構造化結果の有無は「プロパティが存在するか」で判定する — `runNonInteractive` は正当な理由で
      // `structuredResult: undefined` を渡すことがある（例: 空のスキーマのもとで、モデルが引数なしで
      // structured_output を呼んだ場合）。`!== undefined` で判定すると、黙って自由テキストの `resultText` 経路に
      // フォールバックして `structured_result` フィールドが落ち、構造化出力の契約が壊れてしまう。
      //
      // `undefined` の提出は `null` に正規化し、`JSON.stringify`（`result` 用）とトップレベルの
      // `structured_result` フィールドの両方が、黙って省略されるのではなく JSON として安全な `null` になるようにする。
      // 【補足】`'key' in obj` は値が undefined でもキーがあれば true になる（Java の Map.containsKey に近い）。
      const hasStructured = 'structuredResult' in options;
      const normalizedStructured = hasStructured
        ? (options.structuredResult ?? null)
        : undefined;
      const finalResult = hasStructured
        ? JSON.stringify(normalizedStructured)
        : resultText;
      const success: CLIResultMessageSuccess & {
        stats?: SessionMetrics;
        structured_result?: unknown;
      } = {
        type: 'result',
        subtype:
          (options.subtype as CLIResultMessageSuccess['subtype']) ?? 'success',
        uuid: baseUuid,
        session_id: baseSessionId,
        is_error: false,
        duration_ms: options.durationMs,
        duration_api_ms: options.apiDurationMs,
        num_turns: options.numTurns,
        result: finalResult,
        usage,
        permission_denials: [...this.permissionDenials],
      };

      if (options.stats) {
        success.stats = options.stats;
      }
      if (hasStructured) {
        success.structured_result = normalizedStructured;
      }

      return success;
    }
  }

  /**
   * Builds a subagent error result message.
   * Helper method used by both emitSubagentErrorResult implementations.
   * Note: Subagent permission denials are not included here as they are tracked
   * separately and would be included in the main agent's result message.
   *
   * 日本語
   * サブエージェントのエラー result メッセージを組み立てる。
   * 両方の emitSubagentErrorResult 実装から使われるヘルパー。
   * 注: サブエージェントの権限拒否は別途記録され、メインエージェントの result メッセージに含まれるため、ここには含めない。
   * 【補足】使用量・所要時間は 0 固定。
   *
   * @param errorMessage - Error message（エラーメッセージ）
   * @param numTurns - Number of turns（ターン数）
   * @returns CLIResultMessageError（エラー形式の result メッセージ）
   */
  protected buildSubagentErrorResult(
    errorMessage: string,
    numTurns: number,
  ): CLIResultMessageError {
    const usage: ExtendedUsage = {
      input_tokens: 0,
      output_tokens: 0,
    };

    return {
      type: 'result',
      subtype: 'error_during_execution',
      uuid: randomUUID(),
      session_id: this.getSessionId(),
      is_error: true,
      duration_ms: 0,
      duration_api_ms: 0,
      num_turns: numTurns,
      usage,
      permission_denials: [],
      error: { message: errorMessage },
    };
  }
}

/**
 * Converts Part array to ContentBlock array.
 * Handles various Part types including text, functionResponse, and other types.
 * For functionResponse parts, extracts the output content.
 * For other non-text parts, converts them to text representation.
 *
 * 日本語
 * Part 配列を ContentBlock 配列に変換する。
 * text、functionResponse、その他の種類を含むさまざまな Part を扱う。
 * functionResponse の Part からは出力内容（output、なければ content）を取り出す。
 * それ以外のテキストでない Part はテキスト表現（JSON 文字列）に変換する。
 * 【補足】すべての断片は 1 つの TextBlock に連結されるため、戻り値の配列は空か要素 1 つになる。
 * 呼び出し元: emitUserMessage()（ユーザー入力の Part 列を SDK 形式に変換）。
 *
 * @param parts - Array of Part objects（Part オブジェクトの配列）
 * @returns Array of ContentBlock objects (primarily TextBlock)（ContentBlock の配列。主に TextBlock）
 */
export function partsToContentBlock(parts: Part[]): ContentBlock[] {
  const blocks: ContentBlock[] = [];
  let currentTextBlock: TextBlock | null = null;

  for (const part of parts) {
    let textContent: string | null = null;

    // Handle text parts
    // テキストの Part を処理する
    if ('text' in part && typeof part.text === 'string') {
      textContent = part.text;
    }
    // Handle functionResponse parts - extract output content
    // functionResponse の Part を処理する — 出力内容を取り出す
    else if ('functionResponse' in part && part.functionResponse) {
      const output =
        part.functionResponse.response?.['output'] ??
        part.functionResponse.response?.['content'] ??
        '';
      textContent =
        typeof output === 'string' ? output : JSON.stringify(output);
    }
    // Handle other part types - convert to JSON string
    // その他の種類の Part を処理する — JSON 文字列に変換する
    else {
      textContent = JSON.stringify(part);
    }

    // If we have text content, add it to the current text block or create a new one
    // テキスト内容があれば、現在のテキストブロックに追加するか、新しいブロックを作る
    if (textContent !== null && textContent.length > 0) {
      if (currentTextBlock === null) {
        currentTextBlock = {
          type: 'text',
          text: textContent,
        };
        blocks.push(currentTextBlock);
      } else {
        // Append to existing text block
        // 既存のテキストブロックに追記する
        currentTextBlock.text += textContent;
      }
    }
  }

  // Return blocks array, or empty array if no content
  // ブロック配列を返す（内容が無ければ空配列）
  return blocks;
}

/**
 * Converts Part array to string representation.
 * This is a legacy function kept for backward compatibility.
 * For new code, prefer using partsToContentBlock.
 *
 * 日本語
 * Part 配列を文字列表現に変換する。
 * 後方互換性のために残しているレガシー関数。新しいコードでは partsToContentBlock を使うこと。
 *
 * @param parts - Array of Part objects（Part オブジェクトの配列）
 * @returns String representation（文字列表現）
 */
export function partsToString(parts: Part[]): string {
  return parts
    .map((part) => {
      if ('text' in part && typeof part.text === 'string') {
        return part.text;
      }
      return JSON.stringify(part);
    })
    .join('');
}

/**
 * Checks if responseParts contain any functionResponse with an error.
 * Helper function for extracting error messages from responseParts.
 * （responseParts の中にエラーを含む functionResponse があるか確認する。responseParts からエラーメッセージを取り出すヘルパー関数。
 * 最初に見つかった response.error を文字列にして返す）
 * @param responseParts - Array of Part objects（Part オブジェクトの配列）
 * @returns Error message if found, undefined otherwise（見つかればエラーメッセージ、なければ undefined）
 */
function checkResponsePartsForError(
  responseParts: Part[] | undefined,
): string | undefined {
  if (!responseParts || responseParts.length === 0) {
    return undefined;
  }

  for (const part of responseParts) {
    if (
      'functionResponse' in part &&
      part.functionResponse?.response &&
      typeof part.functionResponse.response === 'object' &&
      'error' in part.functionResponse.response &&
      part.functionResponse.response['error']
    ) {
      const error = part.functionResponse.response['error'];
      return typeof error === 'string' ? error : String(error);
    }
  }

  return undefined;
}

/**
 * Extracts content from tool response.
 * Uses functionResponsePartsToString to properly handle functionResponse parts,
 * which correctly extracts output content from functionResponse objects rather
 * than simply concatenating text or JSON.stringify.
 * Also handles errors embedded in responseParts (e.g., cancelled responses).
 *
 * 日本語
 * ツールの応答から内容を取り出す。
 * functionResponsePartsToString を使って functionResponse の Part を正しく扱う。これは単にテキストを連結したり
 * JSON.stringify したりするのではなく、functionResponse オブジェクトから出力内容を正しく抽出する。
 * responseParts に埋め込まれたエラー（キャンセルされた応答など）も扱う。
 *
 * 【注意: 実装との差異】この JSDoc は内容から見て下の toolResultContent() の説明だが、
 * 直後にある mcpAppFallbackText() の上に置かれている（mcpAppFallbackText に引数 response は無い）。
 * 【補足】mcpAppFallbackText(): 表示用データが MCP アプリ（type: 'mcp_app'）で、空でない fallbackText を
 * 持つ場合にその文字列を返す（UI を描画できない非対話出力向けの代替テキスト）。
 *
 * @param response - Tool call response（ツール呼び出しの応答）
 * @returns String content or undefined（文字列の内容、または undefined）
 */
function mcpAppFallbackText(display: unknown): string | undefined {
  if (
    !display ||
    typeof display !== 'object' ||
    !('type' in display) ||
    display.type !== 'mcp_app' ||
    !('fallbackText' in display) ||
    typeof display.fallbackText !== 'string'
  ) {
    return undefined;
  }
  const text = display.fallbackText.trim();
  return text.length > 0 ? display.fallbackText : undefined;
}

// 【補足】toolResultContent(): tool_result ブロックに入れる文字列を決める。優先順位:
// 1. visionBridgeNotice（画像を扱えないモデル向けの通知）があれば、それを先頭に付けて残りを再帰的に組み立てる。
// 2. 表示データが vision bridge 通知なら、通知 + （エラー or responseParts の内容）。
// 3. responseParts 内のエラー → response.error.message → MCP アプリの代替テキスト →
//    シェル結果の表示テキスト → responseParts の文字列化、の順に最初に得られたもの。
// 呼び出し元: emitToolResult()（このファイル）。export されているが、本番コードの呼び出し元はこのファイル内だけ
// （BaseJsonOutputAdapter.test.ts から直接テストされている）。
export function toolResultContent(
  response: ToolCallResponseInfo,
): string | undefined {
  if (response.visionBridgeNotice) {
    const content = toolResultContent({
      ...response,
      visionBridgeNotice: undefined,
    });
    return content
      ? `${response.visionBridgeNotice}\n${content}`
      : response.visionBridgeNotice;
  }
  if (isVisionBridgeNoticeDisplay(response.resultDisplay)) {
    const notice = formatVisionBridgeNoticeDisplay(response.resultDisplay);
    if (response.error) {
      return `${notice}\n${response.error.message}`;
    }
    const responsePartsError = checkResponsePartsForError(
      response.responseParts,
    );
    if (responsePartsError) {
      return `${notice}\n${responsePartsError}`;
    }
    if (response.responseParts && response.responseParts.length > 0) {
      return `${notice}\n${functionResponsePartsToString(response.responseParts)}`;
    }
    return notice;
  }
  // Prefer model-facing detail over the short operational error summary.
  // 短い運用向けのエラー要約よりも、モデル向けの詳細（responseParts 内のエラー）を優先する。
  const responsePartsError = checkResponsePartsForError(response.responseParts);
  if (responsePartsError) {
    return responsePartsError;
  }
  if (response.error) {
    return response.error.message;
  }
  const mcpAppFallback = mcpAppFallbackText(response.resultDisplay);
  if (mcpAppFallback) {
    return mcpAppFallback;
  }
  const displayText = shellResultText(response.resultDisplay);
  if (displayText?.trim()) return displayText;
  if (response.responseParts && response.responseParts.length > 0) {
    // Always use functionResponsePartsToString to properly handle
    // functionResponse parts that contain output content
    // 出力内容を含む functionResponse の Part を正しく扱うため、常に functionResponsePartsToString を使う
    return functionResponsePartsToString(response.responseParts);
  }
  return undefined;
}

/**
 * Extracts text from content blocks.
 * （コンテンツブロックからテキストを取り出す。text ブロックだけを連結する）
 *
 * @param blocks - Array of content blocks（コンテンツブロックの配列）
 * @returns Extracted text（取り出したテキスト）
 */
export function extractTextFromBlocks(blocks: ContentBlock[]): string {
  return blocks
    .filter((block) => block.type === 'text')
    .map((block) => (block.type === 'text' ? block.text : ''))
    .join('');
}

/**
 * Creates an extended usage object with default values.
 * （既定値（トークン数 0）で拡張使用量オブジェクトを作る）
 *
 * @returns ExtendedUsage object（ExtendedUsage オブジェクト）
 */
export function createExtendedUsage(): ExtendedUsage {
  return {
    input_tokens: 0,
    output_tokens: 0,
  };
}
