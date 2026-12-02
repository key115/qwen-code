/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import type {
  Config,
  ServerLlmStreamEvent,
  ToolCallRequestInfo,
  McpToolProgressData,
  ShellProgressData,
} from '@qwen-code/qwen-code-core';
import { LlmEventType } from '@qwen-code/qwen-code-core';
import type {
  CLIAssistantMessage,
  CLIMessage,
  CLIPartialAssistantMessage,
  ControlMessage,
  StreamEvent,
  TextBlock,
  ThinkingBlock,
  ToolUseBlock,
} from '../types.js';
import {
  BaseJsonOutputAdapter,
  type MessageState,
  type ResultOptions,
  type JsonOutputAdapterInterface,
} from './BaseJsonOutputAdapter.js';
import { observeHeadlessToolResultWire } from '../tool-result-boundary-diagnostics.js';

// 【補足】このファイルの役割: `--output-format stream-json` 用の出力アダプター。
// モデルの応答・ツール結果・最終結果などのメッセージを、完成した時点で 1 行 1 JSON（NDJSON）として
// 即座に出力ストリーム（既定は stdout）へ書き出す。includePartialMessages が有効なら、
// トークン単位の差分（content_block_delta 等の stream_event）も逐次出力する。
// メッセージの組み立て（状態管理）は親クラス BaseJsonOutputAdapter.ts が担当し、本クラスは
// 「いつ・どう書き出すか」とストリームイベントのフックだけを実装する（Template Method パターン）。
// 主な生成元: packages/cli/src/nonInteractiveCli.ts、nonInteractive/session.ts（SDK セッション）、
// dualOutput/DualOutputBridge.ts、validateNonInterActiveAuth.ts。
// 対になる一括出力版は JsonOutputAdapter.ts（全メッセージを最後に 1 つの JSON 配列として出力）。

/**
 * Stream JSON output adapter that emits messages immediately
 * as they are completed during the streaming process.
 * Supports both main agent and subagent messages through distinct APIs.
 *
 * 日本語
 * ストリーミング処理中にメッセージが完成するたびに即座に出力する stream-json 出力アダプター。
 * メインエージェントとサブエージェントのメッセージを、それぞれ別の API でサポートする。
 */
export class StreamJsonOutputAdapter
  extends BaseJsonOutputAdapter
  implements JsonOutputAdapterInterface
{
  // 【補足】メインエージェントの現在のターンで message_start イベントを既に出したか（重複送出防止用）。
  private mainTurnMessageStartEmitted = false;
  // 【補足】直前に出力した GoalState の JSON 文字列。同じ内容の goal_state イベントを連続して出さないために使う。
  private lastGoalStateSignature: string | undefined;
  private readonly outputStream: NodeJS.WritableStream;

  // 【補足】`private readonly includePartialMessages` はパラメータプロパティ（TypeScript 固有構文）で、
  // 引数宣言と同時にフィールド定義・代入を行う。Java でいうコンストラクタ内の this.x = x を省略した形。
  // includePartialMessages: `--include-partial-messages` 指定時に true。差分ストリームイベントを出すかどうか。
  // outputStream: テストや DualOutputBridge で別ストリームに書くために差し替え可能。
  constructor(
    config: Config,
    private readonly includePartialMessages: boolean,
    outputStream?: NodeJS.WritableStream,
  ) {
    super(config);
    this.outputStream = outputStream ?? process.stdout;
  }

  /**
   * Emits message immediately to the output stream (stream mode).
   * （メッセージを出力ストリームへ即座に書き出す（ストリームモード）。）
   */
  protected emitMessageImpl(message: CLIMessage | ControlMessage): void {
    // Track assistant messages for result generation
    // 最終 result メッセージの生成用に、assistant メッセージを記録しておく
    if (
      typeof message === 'object' &&
      message !== null &&
      'type' in message &&
      message.type === 'assistant'
    ) {
      this.updateLastAssistantMessage(message as CLIAssistantMessage);
    }

    // Emit messages immediately in stream mode
    // ストリームモードではメッセージを即座に出力する
    // 【補足】1 メッセージ = JSON 1 行 + 改行（NDJSON）。session_id を持つ CLIMessage なら、
    // 書き込み直前にツール結果の境界診断（tool-result-boundary-diagnostics.ts）へフレームを渡す。
    const frame = `${JSON.stringify(message)}\n`;
    if ('session_id' in message) {
      observeHeadlessToolResultWire(message as CLIMessage, frame);
    }
    this.outputStream.write(frame);
  }

  /**
   * Control-plane messages (control_request / control_response) share the
   * same transport as data messages in stream mode.
   *
   * 日本語
   * ストリームモードでは、制御プレーンのメッセージ（control_request / control_response）も
   * データメッセージと同じトランスポート（同じ出力ストリーム）を共有する。
   * 【補足】制御メッセージは assistant 記録や診断の対象外なので emitMessageImpl を通さず直接書く。
   */
  protected override emitControlMessageImpl(message: ControlMessage): void {
    this.outputStream.write(`${JSON.stringify(message)}\n`);
  }

  /**
   * Stream mode emits stream events when includePartialMessages is enabled.
   * （ストリームモードでは includePartialMessages が有効なときにストリームイベントを出力する。）
   */
  protected shouldEmitStreamEvents(): boolean {
    return this.includePartialMessages;
  }

  // 【補足】新しいアシスタントメッセージ（ターン）の開始。message_start の送出済みフラグをリセットする。
  override startAssistantMessage(): void {
    this.mainTurnMessageStartEmitted = false;
    super.startAssistantMessage();
  }

  override restartAttempt(
    preserveText: boolean,
    discardedToolCalls: ToolCallRequestInfo[],
  ): void {
    // 【補足】restartAttempt は LLM ストリームで Retry / ModelFallback イベントが来たとき、
    // packages/cli/src/nonInteractiveCli.ts の discardAbandonedAttempt() から呼ばれる。
    // テキストを保持してよく、破棄するツール呼び出しも無ければ何もしなくてよい。
    if (preserveText && discardedToolCalls.length === 0) {
      return;
    }
    // Stream frames cannot be retracted. Close the abandoned assistant first,
    // then pair every flushed tool_use with a synthetic not-started result so
    // transcript replay remains valid before the replacement attempt begins.
    //
    // 日本語
    // 一度書き出したストリームフレームは取り消せない。そこで、まず放棄されたアシスタントメッセージを閉じ、
    // 既に出力済みの tool_use それぞれに「未開始」を表す合成の結果（tool_result）を対にして出力する。
    // これにより、置き換えの試行が始まる前でもトランスクリプトの再生（replay）が整合した状態に保たれる。
    if (
      this.mainAgentMessageState.messageStarted &&
      !this.mainAgentMessageState.finalized
    ) {
      this.finalizeAssistantMessage();
    }
    this.emitDiscardedAttemptToolResults(discardedToolCalls);
    super.restartAttempt(false, discardedToolCalls);
  }

  // 【補足】メインエージェントのアシスタントメッセージを確定させる。部分メッセージ出力が有効で、
  // このターンで message_start を出していれば、対になる message_stop イベントも出す。
  finalizeAssistantMessage(): CLIAssistantMessage {
    const message = this.finalizeAssistantMessageInternal(
      this.mainAgentMessageState,
      null,
    );
    if (this.mainTurnMessageStartEmitted && this.includePartialMessages) {
      const partial: CLIPartialAssistantMessage = {
        type: 'stream_event',
        uuid: randomUUID(),
        session_id: this.getSessionId(),
        parent_tool_use_id: null,
        event: { type: 'message_stop' },
      };
      this.emitMessageImpl(partial);
    }
    this.mainTurnMessageStartEmitted = false;
    return message;
  }

  // 【補足】実行終了時の result メッセージ（成否・使用量・最終テキストなど）を組み立てて出力する。
  emitResult(options: ResultOptions): void {
    const resultMessage = this.buildResultMessage(
      options,
      this.lastAssistantMessage,
    );
    this.emitMessageImpl(resultMessage);
  }

  emitMessage(message: CLIMessage | ControlMessage): void {
    // In stream mode, emit immediately
    // ストリームモードでは即座に出力する
    this.emitMessageImpl(message);
  }

  send(message: CLIMessage | ControlMessage): void {
    this.emitMessage(message);
  }

  // 【補足】LLM ストリームのイベントを処理する。GoalState（ゴール状態）イベントだけはここで扱い、
  // 前回と内容が変わったときのみ goal_state の stream_event として出力する（部分メッセージ設定に関係なく出す）。
  // それ以外は親クラスの処理に委譲する。
  override processEvent(event: ServerLlmStreamEvent): void {
    if (event.type === LlmEventType.GoalState) {
      const signature = JSON.stringify(event.value);
      if (signature === this.lastGoalStateSignature) return;
      this.lastGoalStateSignature = signature;
      const partial: CLIPartialAssistantMessage = {
        type: 'stream_event',
        uuid: randomUUID(),
        session_id: this.getSessionId(),
        parent_tool_use_id: null,
        event: {
          type: 'goal_state',
          goal_state: event.value,
        },
      };
      this.emitMessageImpl(partial);
      return;
    }

    super.processEvent(event);
  }

  /**
   * Overrides base class hook to emit stream event when text block is created.
   * （テキストブロック生成時にストリームイベントを出すよう、基底クラスのフックをオーバーライドする。）
   */
  protected override onTextBlockCreated(
    state: MessageState,
    index: number,
    block: TextBlock,
    parentToolUseId: string | null,
  ): void {
    this.emitStreamEventIfEnabled(
      {
        type: 'content_block_start',
        index,
        content_block: block,
      },
      parentToolUseId,
    );
  }

  /**
   * Overrides base class hook to emit stream event when text is appended.
   * （テキストが追記されたときにストリームイベントを出すよう、基底クラスのフックをオーバーライドする。）
   */
  protected override onTextAppended(
    state: MessageState,
    index: number,
    fragment: string,
    parentToolUseId: string | null,
  ): void {
    this.emitStreamEventIfEnabled(
      {
        type: 'content_block_delta',
        index,
        delta: { type: 'text_delta', text: fragment },
      },
      parentToolUseId,
    );
  }

  /**
   * Overrides base class hook to emit stream event when thinking block is created.
   * （思考（thinking）ブロック生成時にストリームイベントを出すよう、基底クラスのフックをオーバーライドする。）
   */
  protected override onThinkingBlockCreated(
    state: MessageState,
    index: number,
    block: ThinkingBlock,
    parentToolUseId: string | null,
  ): void {
    this.emitStreamEventIfEnabled(
      {
        type: 'content_block_start',
        index,
        content_block: block,
      },
      parentToolUseId,
    );
  }

  /**
   * Overrides base class hook to emit stream event when thinking is appended.
   * （思考テキストが追記されたときにストリームイベントを出すよう、基底クラスのフックをオーバーライドする。）
   */
  protected override onThinkingAppended(
    state: MessageState,
    index: number,
    fragment: string,
    parentToolUseId: string | null,
  ): void {
    this.emitStreamEventIfEnabled(
      {
        type: 'content_block_delta',
        index,
        delta: { type: 'thinking_delta', thinking: fragment },
      },
      parentToolUseId,
    );
  }

  /**
   * Overrides base class hook to emit stream event when tool_use block is created.
   * （tool_use ブロック生成時にストリームイベントを出すよう、基底クラスのフックをオーバーライドする。）
   */
  protected override onToolUseBlockCreated(
    state: MessageState,
    index: number,
    block: ToolUseBlock,
    parentToolUseId: string | null,
  ): void {
    this.emitStreamEventIfEnabled(
      {
        type: 'content_block_start',
        index,
        content_block: block,
      },
      parentToolUseId,
    );
  }

  /**
   * Overrides base class hook to emit stream event when tool_use input is set.
   * （tool_use の入力（引数）が設定されたときにストリームイベントを出すよう、基底クラスのフックをオーバーライドする。）
   */
  protected override onToolUseInputSet(
    state: MessageState,
    index: number,
    input: unknown,
    parentToolUseId: string | null,
  ): void {
    this.emitStreamEventIfEnabled(
      {
        type: 'content_block_delta',
        index,
        delta: {
          // 【補足】入力は分割せず、完成した引数全体を 1 回の input_json_delta として送る。
          type: 'input_json_delta',
          partial_json: JSON.stringify(input),
        },
      },
      parentToolUseId,
    );
  }

  /**
   * Overrides base class hook to emit stream event when block is closed.
   * （ブロックが閉じられたときにストリームイベントを出すよう、基底クラスのフックをオーバーライドする。）
   */
  protected override onBlockClosed(
    state: MessageState,
    index: number,
    parentToolUseId: string | null,
  ): void {
    if (this.includePartialMessages) {
      this.emitStreamEventIfEnabled(
        {
          type: 'content_block_stop',
          index,
        },
        parentToolUseId,
      );
    }
  }

  /**
   * Overrides base class hook to emit message_start event when message is started.
   * Only emits once per turn for the main agent (guarded by mainTurnMessageStartEmitted),
   * so block-type transitions inside a single turn do not produce spurious message_start events.
   *
   * 日本語
   * メッセージ開始時に message_start イベントを出すよう、基底クラスのフックをオーバーライドする。
   * メインエージェントについてはターンごとに 1 回だけ出す（mainTurnMessageStartEmitted で制御）ため、
   * 1 ターン内でブロックの種類が切り替わっても余計な message_start イベントは出ない。
   * 【補足】parentToolUseId が null でない（サブエージェント）場合は message_start を出さない。
   */
  protected override onEnsureMessageStarted(
    state: MessageState,
    parentToolUseId: string | null,
  ): void {
    if (parentToolUseId === null && !this.mainTurnMessageStartEmitted) {
      this.mainTurnMessageStartEmitted = true;
      this.emitStreamEventIfEnabled(
        {
          type: 'message_start',
          message: {
            id: state.messageId!,
            role: 'assistant',
            model: this.config.getModel(),
            content: [],
          },
        },
        null,
      );
    }
  }

  /**
   * Emits a tool progress stream event when partial messages are enabled.
   * This overrides the no-op in BaseJsonOutputAdapter.
   *
   * 日本語
   * 部分メッセージが有効なとき、ツールの進捗（MCP ツールやシェルの実行途中出力）をストリームイベントとして出す。
   * BaseJsonOutputAdapter の何もしない実装（no-op）をオーバーライドしている。
   */
  override emitToolProgress(
    request: ToolCallRequestInfo,
    progress: McpToolProgressData | ShellProgressData,
  ): void {
    if (!this.includePartialMessages) {
      return;
    }

    const partial: CLIPartialAssistantMessage = {
      type: 'stream_event',
      uuid: randomUUID(),
      session_id: this.getSessionId(),
      parent_tool_use_id: null,
      event: {
        type: 'tool_progress',
        tool_use_id: request.callId,
        content: progress,
      },
    };
    this.emitMessageImpl(partial);
  }

  /**
   * Emits stream events when partial messages are enabled.
   * This is a private method specific to StreamJsonOutputAdapter.
   *
   * 日本語
   * 部分メッセージが有効なときにストリームイベントを出力する。StreamJsonOutputAdapter 固有の private メソッド。
   * 【補足】イベントを stream_event 型の CLIPartialAssistantMessage で包み、uuid と session_id を付けて出力する。
   * @param event - Stream event to emit（出力するストリームイベント）
   * @param parentToolUseId - null for main agent, string for subagent（メインエージェントなら null、サブエージェントなら親 tool_use の ID 文字列）
   */
  private emitStreamEventIfEnabled(
    event: StreamEvent,
    parentToolUseId: string | null,
  ): void {
    if (!this.includePartialMessages) {
      return;
    }

    const partial: CLIPartialAssistantMessage = {
      type: 'stream_event',
      uuid: randomUUID(),
      session_id: this.getSessionId(),
      parent_tool_use_id: parentToolUseId,
      event,
    };
    this.emitMessageImpl(partial);
  }
}
