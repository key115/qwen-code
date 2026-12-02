/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config, ToolCallRequestInfo } from '@qwen-code/qwen-code-core';
import type { CLIAssistantMessage, CLIMessage } from '../types.js';
import {
  BaseJsonOutputAdapter,
  type JsonOutputAdapterInterface,
  type ResultOptions,
} from './BaseJsonOutputAdapter.js';
import { observeHeadlessJsonToolResultWire } from '../tool-result-boundary-diagnostics.js';

// 【補足】このファイルの役割: `--output-format json`（および text）用の出力アダプター。
// ストリーミングせず、実行中のメッセージをすべて配列に溜め、emitResult() の時点で 1 つの JSON 配列として
// stdout に書き出す（text 形式なら最終結果の文字列だけを出す）。
// 生成元: packages/cli/src/nonInteractiveCli.ts（runNonInteractive で new JsonOutputAdapter(config)）、
// packages/cli/src/validateNonInterActiveAuth.ts（認証エラーを JSON で返す場合）。
// 共通ロジックは BaseJsonOutputAdapter.ts、逐次出力版は StreamJsonOutputAdapter.ts。

/**
 * JSON output adapter that collects all messages and emits them
 * as a single JSON array at the end of the turn.
 * Supports both main agent and subagent messages through distinct APIs.
 *
 * 日本語
 * すべてのメッセージを集め、ターンの最後に 1 つの JSON 配列として出力する JSON 出力アダプター。
 * メインエージェントとサブエージェントのメッセージを、別々の API で扱える。
 */
export class JsonOutputAdapter
  extends BaseJsonOutputAdapter
  implements JsonOutputAdapterInterface
{
  // 【補足】messages: 出力予定のメッセージをすべて溜める配列。
  // attemptMessageCheckpoint: 現在の LLM 試行が始まった時点の messages の長さ。再試行時に、この位置以降を巻き戻す基準。
  // lastAssistantMessageAtAttemptStart: 試行開始時点の lastAssistantMessage。試行を破棄したときに元へ戻すために保存する。
  private readonly messages: CLIMessage[] = [];
  private attemptMessageCheckpoint = 0;
  private lastAssistantMessageAtAttemptStart: CLIAssistantMessage | null = null;

  constructor(config: Config) {
    super(config);
  }

  /**
   * Emits message to the messages array (batch mode).
   * Tracks the last assistant message for efficient result text extraction.
   *
   * 日本語
   * メッセージを messages 配列へ追加する（バッチモード）。
   * result のテキストを効率よく取り出せるよう、直近の assistant メッセージを記録しておく。
   */
  protected emitMessageImpl(message: CLIMessage): void {
    this.messages.push(message);
    // Track assistant messages for result generation
    // result 生成のために assistant メッセージを記録する
    if (
      typeof message === 'object' &&
      message !== null &&
      'type' in message &&
      message.type === 'assistant'
    ) {
      this.updateLastAssistantMessage(message as CLIAssistantMessage);
    }
  }

  /**
   * JSON mode does not emit stream events.
   * （JSON モードではストリームイベントを出力しない）
   */
  protected shouldEmitStreamEvents(): boolean {
    return false;
  }

  // 【補足】新しい assistant メッセージ（= 新しい LLM 試行）の開始時に、巻き戻し用のチェックポイントを記録する。
  // `override` は親クラスのメソッドを上書きしていることを明示するキーワード（Java の @Override に相当）。
  override startAssistantMessage(): void {
    this.attemptMessageCheckpoint = this.messages.length;
    this.lastAssistantMessageAtAttemptStart = this.lastAssistantMessage;
    super.startAssistantMessage();
  }

  // 【補足】LLM 試行のやり直し（再試行・モデルフォールバック）時に、溜めたメッセージを巻き戻す。
  // - preserveText=true（続きからの再試行）: チェックポイント以降の assistant メッセージのうち、
  //   破棄されたツール呼び出し（discardedToolCalls）の tool_use を含むものだけを取り除く
  //   （discardedToolCalls が空なら messages は変更しない）。
  // - preserveText=false（最初からやり直し）: チェックポイント以降の assistant メッセージをすべて取り除く
  //   （system メッセージ等は残す）。
  // 取り除いた場合は lastAssistantMessage も整合させ、最後に基底クラスの restartAttempt で組み立て中の状態をリセットする。
  // splice(start, deleteCount, ...items) は配列の一部を置き換える破壊的操作（チェックポイント以降を retained で置換）。
  override restartAttempt(
    preserveText: boolean,
    discardedToolCalls: ToolCallRequestInfo[],
  ): void {
    if (preserveText) {
      const discardedIds = new Set(
        discardedToolCalls.map((request) => request.callId),
      );
      if (discardedIds.size > 0) {
        const retained = this.messages
          .slice(this.attemptMessageCheckpoint)
          .filter(
            (message) =>
              message.type !== 'assistant' ||
              !message.message.content.some(
                (block) =>
                  block.type === 'tool_use' && discardedIds.has(block.id),
              ),
          );
        this.messages.splice(
          this.attemptMessageCheckpoint,
          this.messages.length - this.attemptMessageCheckpoint,
          ...retained,
        );
        this.lastAssistantMessage =
          this.messages.findLast(
            (message): message is CLIAssistantMessage =>
              message.type === 'assistant',
          ) ?? this.lastAssistantMessageAtAttemptStart;
      }
    } else {
      // Keep system/control metadata (notably model_fallback), but retract
      // assistant messages produced by the abandoned provider attempt.
      // system / 制御のメタデータ（特に model_fallback）は残しつつ、
      // 放棄されたプロバイダー試行が生成した assistant メッセージは取り消す。
      const retained = this.messages
        .slice(this.attemptMessageCheckpoint)
        .filter((message) => message.type !== 'assistant');
      this.messages.splice(
        this.attemptMessageCheckpoint,
        this.messages.length - this.attemptMessageCheckpoint,
        ...retained,
      );
      this.lastAssistantMessage = this.lastAssistantMessageAtAttemptStart;
    }
    super.restartAttempt(preserveText, discardedToolCalls);
  }

  // 【補足】メインエージェントの assistant メッセージを確定する（内容があれば messages に追加される）。
  finalizeAssistantMessage(): CLIAssistantMessage {
    return this.finalizeAssistantMessageInternal(
      this.mainAgentMessageState,
      null,
    );
  }

  // 【補足】実行の最後に一度だけ呼ばれ、result メッセージを追加して出力する。
  // - 出力形式が text: 成功なら result 文字列を stdout、エラーならエラーメッセージを stderr に書く。
  // - それ以外（json）: messages 配列全体を JSON 文字列化して 1 行で stdout に書く。
  //   observeHeadlessJsonToolResultWire() は出力されるツール結果を診断用に観測するだけで、内容は変えない。
  emitResult(options: ResultOptions): void {
    const resultMessage = this.buildResultMessage(
      options,
      this.lastAssistantMessage,
    );
    this.messages.push(resultMessage);

    if (this.config.getOutputFormat() === 'text') {
      if (resultMessage.is_error) {
        process.stderr.write(`${resultMessage.error?.message || ''}\n`);
      } else {
        process.stdout.write(`${resultMessage.result}\n`);
      }
    } else {
      // Emit the entire messages array as JSON (includes all main agent + subagent messages)
      // messages 配列全体を JSON として出力する（メインエージェントとサブエージェントの全メッセージを含む）
      const json = JSON.stringify(this.messages);
      const frame = `${json}\n`;
      observeHeadlessJsonToolResultWire(this.messages, frame);
      process.stdout.write(frame);
    }
  }

  emitMessage(message: CLIMessage): void {
    // In JSON mode, messages are collected in the messages array
    // This is called by the base class's finalizeAssistantMessageInternal
    // but can also be called directly for user/tool/system messages
    // JSON モードでは、メッセージは messages 配列に集められる。
    // これは基底クラスの finalizeAssistantMessageInternal から呼ばれるが、
    // user / tool / system メッセージのために直接呼ばれることもある。
    // 【注意: 実装との差異】実際には基底クラスの finalizeAssistantMessageInternal は emitMessage ではなく
    // emitMessageImpl を呼ぶ。また emitMessage は emitMessageImpl と違い lastAssistantMessage を更新しない。
    this.messages.push(message);
  }
}
