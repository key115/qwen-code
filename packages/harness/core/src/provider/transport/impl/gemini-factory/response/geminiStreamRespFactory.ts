/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Gemini のストリーミング応答フレーム（GenerateContentResponse）を
// アプリ内部の中立イベント（ModelStreamEvent）へ変換する。
// - 呼び出し元: transport/impl/geminiTransport.ts の stream()。
// - 出力イベントは provider/aggregate/defaultModelStreamAggregator.ts などで集約される。
// - 構造は chat-completions-factory/response/chatCompletionsStreamRespFactory.ts とほぼ同じ「状態付き正規化器」。

import type { GenerateContentResponse, Part } from '@google/genai';
import type {
  ModelStopReason,
  ModelStreamEvent,
  ModelStreamUsage,
} from '../../../../event/modelStreamEvent.js';

/**
 * Gemini `streamGenerateContent` 帧 → 中立流式事件工厂。
 *
 * Gemini 帧与 Chat Completions 类似是扁平增量：text/thought part 直接追加，
 * functionCall 整块到达。中立事件流仍按分块生命周期输出：
 * - 首帧合成 message_start；text part 懒开 text 块，thought part 懒开
 *   thinking 块，类型切换先关旧块。
 * - functionCall 立即输出 tool_use 的开块、input_json_delta（完整参数）和
 *   关块；Gemini 不提供调用 id，由本工厂生成稳定序号 id。
 * - finishReason 映射到 ModelStopReason；出现过工具调用时以 tool_use 收口。
 * - usageMetadata 取最后一次到达的值，在 message_delta 统一下发。
 *
 * 日本語
 * Gemini `streamGenerateContent` のフレーム → 中立ストリームイベントへの変換ファクトリー。
 *
 * Gemini のフレームは Chat Completions と同様に平坦な増分で、text/thought の part はそのまま追記され、
 * functionCall は 1 フレームで丸ごと届く。中立イベント列はやはりブロックのライフサイクル形式で出力する:
 * - 最初のフレームで message_start を合成する。text part は text ブロックを、thought part は thinking ブロックを
 *   必要時に開き、種類が切り替わるときは先に古いブロックを閉じる。
 * - functionCall は即座に tool_use のブロック開始・input_json_delta（引数全体）・ブロック終了を出力する。
 *   Gemini は呼び出し ID を返さないので、このファクトリーが連番ベースの安定した ID を生成する。
 * - finishReason を ModelStopReason に対応させる。ツール呼び出しが 1 度でもあれば tool_use で締める。
 * - usageMetadata は最後に届いた値を採用し、message_delta でまとめて送る。
 *
 * 【補足】fallbackModel は geminiTransport.ts から渡される要求時のモデル ID。
 * フレームに modelVersion が無いときに message_start の model として使う。
 */
export async function* buildGeminiStreamEvents(
  frames: AsyncIterable<GenerateContentResponse>,
  fallbackModel = '',
): AsyncGenerator<ModelStreamEvent, void, unknown> {
  const state = new GeminiStreamState(fallbackModel);
  for await (const frame of frames) {
    for (const event of state.consume(frame)) {
      yield event;
    }
  }
  for (const event of state.flush()) {
    yield event;
  }
}

// 【補足】1 回のストリーム呼び出し分の状態。emittedToolCall は「ツール呼び出しを出力したか」で、
// Gemini はツールを呼んだときも finishReason を 'STOP' で返すため、停止理由を tool_use に補正するのに使う。
// `constructor(private readonly fallbackModel: string)` は TypeScript のパラメータープロパティ構文で、
// 引数宣言と同時に同名の private フィールドを定義・代入する（Java のコンストラクタで this.x = x と書く手間を省く）。
class GeminiStreamState {
  private started = false;
  private nextBlockIndex = 0;
  private stopReason: ModelStopReason | undefined;
  private usage: ModelStreamUsage | undefined;
  private openTextBlock: number | undefined;
  private openThinkingBlock: number | undefined;
  private emittedToolCall = false;

  constructor(private readonly fallbackModel: string) {}

  consume(frame: GenerateContentResponse): ModelStreamEvent[] {
    const events: ModelStreamEvent[] = [];
    const usage = projectUsage(frame.usageMetadata);
    if (usage) this.usage = usage;
    if (!this.started) {
      this.started = true;
      events.push({
        type: 'message_start',
        message: {
          id: '',
          role: 'assistant',
          model: frame.modelVersion ?? this.fallbackModel,
          ...(usage ? { usage } : {}),
        },
      });
    }

    const candidate = frame.candidates?.[0];
    for (const part of candidate?.content?.parts ?? []) {
      events.push(...this.consumePart(part));
    }
    if (candidate?.finishReason) {
      events.push(...this.closeAll());
      this.stopReason = this.emittedToolCall
        ? 'tool_use'
        : mapStopReason(candidate.finishReason);
    }
    return events;
  }

  /** 只有收到 finishReason 才收尾；提前 EOF 留给 Provider 判断断流。 （finishReason を受け取った場合だけ終了処理をする。途中で EOF になった場合の「ストリーム切断」判定は Provider に任せる。） */
  flush(): ModelStreamEvent[] {
    if (!this.started || !this.stopReason) return [];
    return [
      ...this.closeAll(),
      {
        type: 'message_delta',
        delta: { stopReason: this.stopReason },
        ...(this.usage ? { usage: this.usage } : {}),
      },
      { type: 'message_stop' },
    ];
  }

  // 【補足】part の種類で振り分ける: functionCall → ツールブロック、thought=true のテキスト → thinking、
  // それ以外のテキスト → text。空文字列のテキストは何も出力しない。
  private consumePart(part: Part): ModelStreamEvent[] {
    if (part.functionCall) {
      return this.consumeFunctionCall(part.functionCall, part.thoughtSignature);
    }
    if (typeof part.text !== 'string' || part.text.length === 0) {
      return [];
    }
    return part.thought === true
      ? this.appendThinking(part.text, part.thoughtSignature)
      : this.appendText(part.text);
  }

  private appendText(text: string): ModelStreamEvent[] {
    const events = this.closeThinking();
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
    return events;
  }

  private appendThinking(
    thinking: string,
    thoughtSignature?: string,
  ): ModelStreamEvent[] {
    const events = this.closeText();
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
    // 【補足】思考の署名（thoughtSignature）は signature_delta として送る。次のターンで履歴を Gemini に
    // 再送するとき、geminiStreamReqFactory.ts がこれを thoughtSignature として戻す。
    if (thoughtSignature !== undefined) {
      events.push({
        type: 'content_block_delta',
        index: this.openThinkingBlock,
        delta: { type: 'signature_delta', signature: thoughtSignature },
      });
    }
    return events;
  }

  // 【補足】Gemini の functionCall は引数が完成済みのオブジェクトで届くため、開始・引数（JSON 文字列化）・終了の
  // 3 イベントを一度に出す。ID は `gemini-tool-<ブロック番号>`（1 応答内で一意）。
  private consumeFunctionCall(
    call: NonNullable<Part['functionCall']>,
    thoughtSignature?: string,
  ): ModelStreamEvent[] {
    const events = [...this.closeThinking(), ...this.closeText()];
    const index = this.nextBlockIndex++;
    this.emittedToolCall = true;
    events.push(
      {
        type: 'content_block_start',
        index,
        contentBlock: {
          type: 'tool_use',
          id: `gemini-tool-${index}`,
          name: call.name ?? '',
          input: {},
          ...(thoughtSignature !== undefined ? { thoughtSignature } : {}),
        },
      },
      {
        type: 'content_block_delta',
        index,
        delta: {
          type: 'input_json_delta',
          partial_json: JSON.stringify(call.args ?? {}),
        },
      },
      { type: 'content_block_stop', index },
    );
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

  private closeAll(): ModelStreamEvent[] {
    return [...this.closeThinking(), ...this.closeText()];
  }
}

// 【補足】Gemini の finishReason → 中立の停止理由。安全フィルター系（SAFETY、RECITATION=著作物の引用検出、
// BLOCKLIST、PROHIBITED_CONTENT、SPII=機微な個人情報、IMAGE_SAFETY）はすべて refusal（拒否）にまとめる。
// 'STOP' や未知の値は end_turn。
function mapStopReason(finishReason: string): ModelStopReason {
  switch (finishReason) {
    case 'MAX_TOKENS':
      return 'max_tokens';
    case 'SAFETY':
    case 'RECITATION':
    case 'BLOCKLIST':
    case 'PROHIBITED_CONTENT':
    case 'SPII':
    case 'IMAGE_SAFETY':
      return 'refusal';
    default:
      return 'end_turn';
  }
}

// 【補足】Gemini の usageMetadata を中立形式へ詰め替える。返ってきた項目だけを含める。
// candidatesTokenCount = 出力トークン、thoughtsTokenCount = 思考トークン、cachedContentTokenCount = キャッシュ読み込み分。
function projectUsage(
  usage: GenerateContentResponse['usageMetadata'],
): ModelStreamUsage | undefined {
  if (!usage) return undefined;
  return {
    ...(usage.promptTokenCount !== undefined
      ? { inputTokens: usage.promptTokenCount }
      : {}),
    ...(usage.candidatesTokenCount !== undefined
      ? { outputTokens: usage.candidatesTokenCount }
      : {}),
    ...(usage.thoughtsTokenCount !== undefined
      ? { reasoningTokens: usage.thoughtsTokenCount }
      : {}),
    ...(usage.cachedContentTokenCount !== undefined
      ? { cacheReadInputTokens: usage.cachedContentTokenCount }
      : {}),
  };
}
