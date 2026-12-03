/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: OpenAI Chat Completions の SSE 応答（chunk の列）を、
// アプリ内部の中立イベント（ModelStreamEvent、Anthropic 風の message_start / content_block_* / message_stop）へ変換する。
// - 呼び出し元: transport/impl/chatCompletionsTransport.ts の stream()。
// - 出力されたイベントは provider/aggregate/defaultModelStreamAggregator.ts などで集約され、
//   最終的なアシスタントメッセージ（テキスト・思考・ツール呼び出し）になる。
// - OpenAI 形式は「毎フレームに差分だけが入る平坦な形」、中立形式は「ブロックの開始→差分→終了」という
//   ライフサイクルを持つ形なので、どのブロックが開いているかを覚える状態管理が必要になる。

import type { ChatCompletionChunk } from 'openai/resources/chat/completions';
import { ClientError } from '../../../../../client/clientError.js';
import type {
  ModelStreamEvent,
  ModelStopReason,
  ModelStreamUsage,
} from '../../../../event/modelStreamEvent.js';

/**
 * Chat Completions chunk 流 → 中立流式事件工厂。
 *
 * 与 request/ 方向对称。OpenAI chunk 是扁平增量（每帧独立携带 delta 内容），
 * 中立事件流是 Anthropic 形状的分块生命周期（content_block_start/delta/stop），
 * 因此本工厂是有状态的归一器：
 *
 * - 首个 chunk 合成 message_start（id/model 取自该 chunk，usage 若同帧已带
 *   则一并下发）。
 * - 内容分块按类型懒开块：delta.content → text 块；delta.reasoning_content
 *   （DeepSeek 系非标准扩展，SDK 类型不承载，按未知键窄化读取）→ thinking 块；
 *   tool_calls 按 wire 的 tool index 各占一个 tool_use 块。同一时刻至多一个
 *   文本/thinking 块处于开启态，类型切换或工具块开启时先补 content_block_stop。
 * - finish_reason → ModelStopReason 映射：stop→end_turn、length→max_tokens、
 *   tool_calls/function→tool_use、content_filter→refusal。finish_reason 帧只关闭全部
 *   开启块并记下停止原因；include_usage 的 usage 在其后的空 choices 尾帧才到，
 *   message_delta（stopReason + usage）与 message_stop 统一在流结束时下发。
 * - usage：prompt_tokens→inputTokens、completion_tokens→outputTokens、
 *   prompt_tokens_details.cached_tokens→cacheReadInputTokens、
 *   completion_tokens_details.reasoning_tokens→reasoningTokens；取最后一次到达的值。
 * - 帧内 error 对象（兼容服务端在 SSE 中下发的错误）按迭代器失败抛出。
 *
 * 日本語
 * Chat Completions の chunk ストリーム → 中立ストリームイベントへの変換ファクトリー。
 *
 * request/ 側（リクエスト変換）と対になる。OpenAI の chunk は平坦な増分（各フレームが独立して delta を持つ）、
 * 中立イベント列は Anthropic 形式のブロック単位のライフサイクル（content_block_start/delta/stop）なので、
 * このファクトリーは状態を持つ正規化器になる:
 *
 * - 最初の chunk から message_start を合成する（id/model はその chunk から取り、同じフレームに usage があれば一緒に送る）。
 * - コンテンツブロックは種類ごとに必要になった時点で開く（遅延オープン）: delta.content → text ブロック、
 *   delta.reasoning_content（DeepSeek 系の非標準拡張。SDK の型に無いので未知キーとして絞り込んで読む）→ thinking ブロック、
 *   tool_calls はワイヤー上の tool index ごとに 1 つの tool_use ブロックを割り当てる。
 *   text/thinking ブロックは同時に最大 1 つしか開かない。種類が切り替わるかツールブロックが開くときは、先に content_block_stop を補う。
 * - finish_reason → ModelStopReason の対応: stop→end_turn、length→max_tokens、
 *   tool_calls/function→tool_use、content_filter→refusal。finish_reason のフレームでは開いているブロックを全て閉じ、
 *   停止理由を記録するだけ。include_usage 指定時の usage はその後の choices が空の末尾フレームで届くため、
 *   message_delta（stopReason + usage）と message_stop はストリーム終了時にまとめて送る。
 * - usage の対応: prompt_tokens→inputTokens、completion_tokens→outputTokens、
 *   prompt_tokens_details.cached_tokens→cacheReadInputTokens、
 *   completion_tokens_details.reasoning_tokens→reasoningTokens。最後に届いた値を採用する。
 * - フレーム内の error オブジェクト（サーバーが SSE 中にエラーを送ってくる場合への対応）は、イテレーターの失敗として投げる。
 *
 * 【補足】具体例: 「考える→答える→ツールを呼ぶ」応答は次のイベント列になる。
 *   message_start
 *   content_block_start(0, thinking) → content_block_delta(0, thinking_delta)… → content_block_stop(0)
 *   content_block_start(1, text)     → content_block_delta(1, text_delta)…     → content_block_stop(1)
 *   content_block_start(2, tool_use) → content_block_delta(2, input_json_delta)… → content_block_stop(2)
 *   message_delta(stopReason=tool_use, usage) → message_stop
 */
export async function* buildChatCompletionsStreamEvents(
  frames: AsyncIterable<ChatCompletionChunk>,
): AsyncGenerator<ModelStreamEvent, void, unknown> {
  // 【補足】1 回のストリーム呼び出しごとに新しい状態オブジェクトを作る。各 chunk を consume() で
  // 0 個以上のイベントに変換し、入力が尽きたら flush() で終了イベントを出す。
  const state = new ChatCompletionsStreamState();
  for await (const chunk of frames) {
    for (const event of state.consume(chunk)) {
      yield event;
    }
  }
  for (const event of state.flush()) {
    yield event;
  }
}

/** 单次流式调用的归一状态：分块索引、开启块、工具块映射与收尾信息。 （1 回のストリーム呼び出し分の正規化状態: ブロック番号、開いているブロック、ツールブロックの対応表、終了情報。） */
// 【補足】フィールドの意味:
// - started: message_start を送ったか。
// - nextBlockIndex: 次に開くブロックへ振る通し番号（中立イベントの index）。
// - openTextBlock / openThinkingBlock: 現在開いている text / thinking ブロックの番号（無ければ undefined）。
// - toolBlocks: OpenAI 側の tool_calls[].index → 中立側のブロック番号と閉じ済みフラグ。
//   並列ツール呼び出しでは複数のツールの引数が交互に届くことがあるため、index で振り分ける。
class ChatCompletionsStreamState {
  private started = false;
  private nextBlockIndex = 0;
  private stopReason: ModelStopReason | undefined;
  private usage: ModelStreamUsage | undefined;
  private openTextBlock: number | undefined;
  private openThinkingBlock: number | undefined;
  private readonly toolBlocks = new Map<
    number,
    { blockIndex: number; closed: boolean }
  >();

  consume(chunk: ChatCompletionChunk): ModelStreamEvent[] {
    throwIfErrorChunk(chunk);
    const events: ModelStreamEvent[] = [];
    const usage = projectUsage(chunk.usage);
    if (usage) {
      this.usage = usage;
    }
    if (!this.started) {
      this.started = true;
      events.push({
        type: 'message_start',
        message: {
          id: chunk.id ?? '',
          role: 'assistant',
          model: chunk.model ?? '',
          ...(usage ? { usage } : {}),
        },
      });
    }
    const choice = chunk.choices?.[0];
    const delta = choice?.delta;
    if (!delta) {
      return events;
    }
    // thinking 块切换（reasoning_content → content 视为两段分块）。
    // thinking ブロックの切り替え（reasoning_content → content は別々の 2 ブロックとして扱う）。
    const thinking = readReasoningContent(delta);
    if (thinking !== undefined && thinking.length > 0) {
      if (this.openTextBlock !== undefined) {
        events.push(...this.closeText());
      }
      if (this.openThinkingBlock === undefined) {
        this.openThinkingBlock = this.nextBlockIndex++;
        events.push({
          type: 'content_block_start',
          index: this.openThinkingBlock,
          contentBlock: { type: 'thinking', thinking: '' },
        });
      }
      events.push({
        type: 'content_block_delta',
        index: this.openThinkingBlock,
        delta: { type: 'thinking_delta', thinking },
      });
    }
    const text = typeof delta.content === 'string' ? delta.content : undefined;
    if (text !== undefined && text.length > 0) {
      if (this.openThinkingBlock !== undefined) {
        events.push(...this.closeThinking());
      }
      if (this.openTextBlock === undefined) {
        this.openTextBlock = this.nextBlockIndex++;
        events.push({
          type: 'content_block_start',
          index: this.openTextBlock,
          contentBlock: { type: 'text', text: '' },
        });
      }
      events.push({
        type: 'content_block_delta',
        index: this.openTextBlock,
        delta: { type: 'text_delta', text },
      });
    }
    events.push(...this.consumeToolCalls(delta));
    if (choice?.finish_reason) {
      const stopReason = mapStopReason(choice.finish_reason);
      // 输出上限时不关闭未完成工具块，防止下游把截断参数当成可执行调用。
      // 出力上限（max_tokens）で止まった場合は未完成のツールブロックを閉じない。途中で切れた引数 JSON を
      // 下流が「実行可能なツール呼び出し」と誤解しないようにするため。
      events.push(
        ...(stopReason === 'max_tokens'
          ? this.closeNonToolBlocks()
          : this.closeAll()),
      );
      this.stopReason = stopReason;
    }
    return events;
  }

  /** 只有收到 finish_reason 才收尾；提前 EOF 留给 Provider 判断断流。 （finish_reason を受け取った場合だけ終了処理をする。途中で EOF になった場合の「ストリーム切断」判定は Provider に任せる。） */
  // 【補足】message_stop を出さずに終わると、上位（provider/impl/customModelProvider.ts 側）が
  // 「不完全な応答」と判断できる。ここで勝手に正常終了扱いにすると、通信切断を見逃してしまう。
  flush(): ModelStreamEvent[] {
    if (!this.started || !this.stopReason) {
      return [];
    }
    return [
      ...(this.stopReason === 'max_tokens'
        ? this.closeNonToolBlocks()
        : this.closeAll()),
      {
        type: 'message_delta',
        delta: { stopReason: this.stopReason },
        ...(this.usage ? { usage: this.usage } : {}),
      },
      { type: 'message_stop' },
    ];
  }

  private consumeToolCalls(
    delta: ChatCompletionChunk['choices'][number]['delta'],
  ): ModelStreamEvent[] {
    const events: ModelStreamEvent[] = [];
    for (const toolCall of delta.tool_calls ?? []) {
      const wireIndex = toolCall.index ?? 0;
      let block = this.toolBlocks.get(wireIndex);
      if (block?.closed) {
        // wire 补发已关闭块的增量属异常形态，丢弃保流内一致性。
        // 閉じ済みブロックへの増分がワイヤー上で後から届くのは異常な形なので、ストリーム内の整合性を保つため捨てる。
        continue;
      }
      // 【補足】初めて見る index なら新しい tool_use ブロックを開く。id と関数名は通常この最初の
      // フレームにだけ入り、以降のフレームには arguments（JSON 文字列の断片）だけが入る。
      if (!block) {
        events.push(...this.closeThinking(), ...this.closeText());
        const blockIndex = this.nextBlockIndex++;
        this.toolBlocks.set(wireIndex, (block = { blockIndex, closed: false }));
        events.push({
          type: 'content_block_start',
          index: blockIndex,
          contentBlock: {
            type: 'tool_use',
            id: toolCall.id ?? '',
            name: toolCall.function?.name ?? '',
            input: {},
          },
        });
      }
      const args = toolCall.function?.arguments;
      if (args !== undefined && args.length > 0) {
        events.push({
          type: 'content_block_delta',
          index: block.blockIndex,
          delta: { type: 'input_json_delta', partial_json: args },
        });
      }
    }
    return events;
  }

  private closeText(): ModelStreamEvent[] {
    if (this.openTextBlock === undefined) return [];
    const events: ModelStreamEvent[] = [
      { type: 'content_block_stop', index: this.openTextBlock },
    ];
    this.openTextBlock = undefined;
    return events;
  }

  private closeThinking(): ModelStreamEvent[] {
    if (this.openThinkingBlock === undefined) return [];
    const events: ModelStreamEvent[] = [
      { type: 'content_block_stop', index: this.openThinkingBlock },
    ];
    this.openThinkingBlock = undefined;
    return events;
  }

  private closeNonToolBlocks(): ModelStreamEvent[] {
    return [...this.closeThinking(), ...this.closeText()];
  }

  /** 关闭全部开启块；usage 与停止原因留到 flush 的 message_delta 下发。 （開いているブロックを全て閉じる。usage と停止理由は flush の message_delta で送る。） */
  private closeAll(): ModelStreamEvent[] {
    return [...this.closeNonToolBlocks(), ...this.closeTools()];
  }

  private closeTools(): ModelStreamEvent[] {
    const events: ModelStreamEvent[] = [];
    for (const block of this.toolBlocks.values()) {
      if (!block.closed) {
        block.closed = true;
        events.push({ type: 'content_block_stop', index: block.blockIndex });
      }
    }
    return events;
  }
}

/** 兼容服务端可能在 SSE 帧里下发 {error:{message}}，SDK 类型不承载，窄化读取。 （サーバーが SSE フレーム内に {error:{message}} を送ってくる場合への対応。SDK の型には無いので絞り込んで読む。） */
// 【補足】HTTP ステータスは 200 のままストリームの途中でエラーを返す OpenAI 互換サーバーがあるため、
// ClientError（client/clientError.ts）として投げ、上位のエラー処理・リトライ判定に乗せる。
function throwIfErrorChunk(chunk: ChatCompletionChunk): void {
  const error = (chunk as unknown as Record<string, unknown>)['error'];
  if (error === undefined || error === null) return;
  const message = isErrorWithMessage(error)
    ? error.message
    : JSON.stringify(error);
  const code = (error as Record<string, unknown>)['code'];
  throw new ClientError(`Chat Completions 流内错误：${message}`, {
    code:
      typeof code === 'string' || typeof code === 'number'
        ? String(code)
        : undefined,
    responseBody: JSON.stringify({ error }),
  });
}

interface ErrorWithMessage {
  readonly message: string;
}

// 【補足】`value is ErrorWithMessage` は型ガード（type guard）。true を返した後の呼び出し側では
// value が ErrorWithMessage 型として扱える（Java の instanceof + キャストを関数化したもの）。
function isErrorWithMessage(value: unknown): value is ErrorWithMessage {
  if (value === null || typeof value !== 'object' || !('message' in value)) {
    return false;
  }
  return typeof value.message === 'string';
}

/** finish_reason → ModelStopReason；未知值保守按 end_turn 处理。 （finish_reason → ModelStopReason の変換。未知の値は安全側に倒して end_turn として扱う。） */
function mapStopReason(finishReason: string): ModelStopReason {
  switch (finishReason) {
    case 'length':
      return 'max_tokens';
    case 'tool_calls':
    case 'function':
      return 'tool_use';
    case 'content_filter':
      return 'refusal';
    default:
      return 'end_turn';
  }
}

/** reasoning_content 是 DeepSeek 系非标准扩展，SDK 类型不承载，窄化读取。 （reasoning_content は DeepSeek 系の非標準拡張で SDK の型に無いため、絞り込んで読む。） */
function readReasoningContent(
  delta: object,
): string | undefined {
  const value = (delta as unknown as Record<string, unknown>)[
    'reasoning_content'
  ];
  return typeof value === 'string' ? value : undefined;
}

// 【補足】OpenAI 形式のトークン使用量を中立形式（ModelStreamUsage）へ詰め替える。
// キャッシュ読み込みトークン・推論トークンはサーバーが返した場合だけ含める。
function projectUsage(
  usage: ChatCompletionChunk['usage'],
): ModelStreamUsage | undefined {
  if (!usage) return undefined;
  return {
    inputTokens: usage.prompt_tokens,
    outputTokens: usage.completion_tokens,
    ...(usage.prompt_tokens_details?.cached_tokens !== undefined
      ? { cacheReadInputTokens: usage.prompt_tokens_details.cached_tokens }
      : {}),
    ...(usage.completion_tokens_details?.reasoning_tokens !== undefined
      ? { reasoningTokens: usage.completion_tokens_details.reasoning_tokens }
      : {}),
  };
}
