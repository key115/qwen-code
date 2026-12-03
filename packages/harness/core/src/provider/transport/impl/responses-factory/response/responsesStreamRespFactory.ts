/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: OpenAI Responses API の SSE イベント列を、アプリ内部の中立イベント（ModelStreamEvent）へ変換する。
// - 呼び出し元: transport/impl/responsesTransport.ts の stream()。
// - Responses のイベントは「出力 item 単位のライフサイクル」（output_item.added → 各種 delta → output_item.done）で、
//   output_index で item を区別する。これを中立形式のブロック（content_block_start/delta/stop）へ対応付ける。
// - 推論（reasoning）item の暗号化内容を redacted_thinking ブロックとして保持し、次ターンで
//   request/responsesStreamReqFactory.ts が reasoning item に組み直して再送する、という往復の片側を担う。

import type {
  Response,
  ResponseOutputItem,
  ResponseReasoningItem,
  ResponseStreamEvent,
} from 'openai/resources/responses/responses';
import { ClientError } from '../../../../../client/clientError.js';
import type {
  ModelReasoningMetadata,
  ModelStopReason,
  ModelStreamEvent,
  ModelStreamUsage,
} from '../../../../event/modelStreamEvent.js';

/**
 * Responses SSE 事件流 → 中立流式事件工厂。
 *
 * 与 request/ 方向对称。Responses 事件粒度是输出项生命周期（output_item
 * added/done + 各类 delta），映射为按 output_index 对位的分块事件：
 *
 * - message_start：response.created / in_progress 携带 id/model；上游缺这两帧
 *   时由首个其他帧兜底发出。
 * - message 项：首个 output_text / refusal delta 懒开 text 块（中立契约无空
 *   message 块）；done 时若没收到过增量，以 item 全文补发。
 * - function_call 项：added 开 tool_use 块，id 取 call_id（工具结果回填用的
 *   关联键，不是项 id）；参数未流式到达时 done 以 item.arguments 补发。
 * - reasoning 项：首个 reasoning_text / reasoning_summary_text delta 懒开
 *   thinking 块（带 reasoning.id/type），多段摘要之间插入空行；done 时关块并
 *   附完整元数据（status/summary/content），未收到增量时以 item 可见文本补发；
 *   有 encrypted_content 时追加一个 redacted_thinking 块承载密文，供下一轮按
 *   reasoning.id 合并回放（对齐 RemoteChat 约定）。
 * - 收尾：response.completed / incomplete 关闭全部开启块 + message_delta +
 *   message_stop。stop_reason：incomplete max_output_tokens → max_tokens，
 *   content_filter 或出现 refusal → refusal，出现过 function_call → tool_use，
 *   其余 end_turn。usage 取 response.usage（含 cached_tokens / reasoning_tokens）。
 *   缺少终态的提前 EOF 不合成完成事件，由 Provider 判断断流。
 * - 错误：response.failed 与 error 事件直接抛出，不静默吞掉。
 * 契约留白未接：web_search 等服务端执行工具项、annotation、引用。
 *
 * 日本語
 * Responses の SSE イベント列 → 中立ストリームイベントへの変換ファクトリー。
 *
 * request/ 側と対になる。Responses のイベント粒度は出力 item のライフサイクル（output_item の
 * added/done + 各種 delta）で、これを output_index ごとに対応するブロックイベントへ変換する:
 *
 * - message_start: response.created / in_progress が id/model を持つ。上流がこの 2 フレームを送らない場合は、
 *   最初に届いた他のフレームで代わりに送る。
 * - message item: 最初の output_text / refusal の delta で text ブロックを遅延オープンする（中立契約には空の
 *   message ブロックが無い）。done の時点で増分を 1 度も受け取っていなければ、item の全文を追加で送る。
 * - function_call item: added で tool_use ブロックを開く。id には call_id を使う（ツール結果を返すときの
 *   関連付けキーであり、item の id ではない）。引数がストリームで届かなかった場合は done で item.arguments を追加で送る。
 * - reasoning item: 最初の reasoning_text / reasoning_summary_text の delta で thinking ブロックを遅延オープンする
 *   （reasoning.id/type 付き）。複数段の要約の間には空行を挟む。done でブロックを閉じ、完全なメタデータ
 *   （status/summary/content）を付ける。増分を受け取っていなければ item の見えるテキストを追加で送る。
 *   encrypted_content があれば、暗号文を持つ redacted_thinking ブロックを 1 つ追加し、次のターンで
 *   reasoning.id ごとにまとめて再送できるようにする（RemoteChat の取り決めに合わせる）。
 * - 終了処理: response.completed / incomplete で開いているブロックを全て閉じ、message_delta と message_stop を送る。
 *   stop_reason: incomplete の max_output_tokens → max_tokens、content_filter または refusal が出現 → refusal、
 *   function_call が出現 → tool_use、それ以外は end_turn。usage は response.usage から取る（cached_tokens / reasoning_tokens を含む）。
 *   終了状態を受け取らないまま EOF になった場合は完了イベントを合成せず、ストリーム切断の判定は Provider に任せる。
 * - エラー: response.failed と error イベントはそのまま例外として投げ、黙って握りつぶさない。
 * 契約上未対応のもの: web_search などサーバー側で実行されるツール item、annotation、引用。
 */
export async function* buildResponsesStreamEvents(
  frames: AsyncIterable<ResponseStreamEvent>,
): AsyncGenerator<ModelStreamEvent, void, unknown> {
  // 【補足】他プロトコルと違い flush() が無い。終了イベントは response.completed / incomplete フレームの
  // 受信時に consume() の中で出すため、入力が尽きた後に追加で出すものが無い。
  const state = new ResponsesStreamState();
  for await (const frame of frames) {
    for (const event of state.consume(frame)) {
      yield event;
    }
  }
}

type ResponseUsage = NonNullable<Response['usage']>;

// 【補足】開いているブロック 1 つ分の情報。blockIndex は中立側の番号、kind はブロック種別。
interface OpenBlock {
  readonly blockIndex: number;
  readonly kind: 'text' | 'thinking' | 'tool_use';
  /** 是否已收到过流式增量；done 时据此决定是否以 item 全量补发。 （ストリームの増分を受け取ったか。done 時に item の全文を追加送信するかをこれで判断する。） */
  streamed: boolean;
}

/** 单次流式调用的归一状态：message_start 已发标记、分块索引与开启块。 （1 回のストリーム呼び出し分の正規化状態: message_start 送信済みフラグ、ブロック番号、開いているブロック。） */
// 【補足】finished は終了イベントの二重送信防止、sawToolUse / sawRefusal は停止理由の決定に使う。
class ResponsesStreamState {
  private started = false;
  private finished = false;
  private nextBlockIndex = 0;
  private sawToolUse = false;
  private sawRefusal = false;
  /** output_index → 开启块。 （output_index → 開いているブロック。） */
  private readonly openBlocks = new Map<number, OpenBlock>();

  // 【補足】1 フレームを処理して出力イベントの配列を返す。手順:
  //   1. error / response.failed なら ClientError を投げる（上位でリトライ判定などに使われる）。
  //   2. 未送信なら message_start を送る（ensureStarted）。
  //   3. フレーム種別ごとにブロックの開始・増分・終了を行う。
  // `switch (frame.type)` の各 case 内では、TypeScript が frame の型を該当イベント型に自動で絞り込む。
  consume(frame: ResponseStreamEvent): ModelStreamEvent[] {
    if (frame.type === 'error') {
      throw new ClientError(
        `Responses 流内错误：${[frame.code, frame.message].filter(Boolean).join(': ')}`,
        { code: frame.code ?? undefined, responseBody: JSON.stringify(frame) },
      );
    }
    if (frame.type === 'response.failed') {
      const error = frame.response.error;
      throw new ClientError(
        `Responses 请求失败：${error ? `${error.code}: ${error.message}` : 'unknown error'}`,
        {
          code: error?.code ?? undefined,
          responseBody: JSON.stringify({ error }),
        },
      );
    }
    const events: ModelStreamEvent[] = this.ensureStarted(
      frame.type === 'response.created' ||
        frame.type === 'response.in_progress'
        ? frame.response
        : undefined,
    );
    switch (frame.type) {
      case 'response.output_item.added':
        events.push(...this.itemAdded(frame.output_index, frame.item));
        break;
      case 'response.output_text.delta':
        events.push(...this.textDelta(frame.output_index, frame.delta));
        break;
      case 'response.refusal.delta':
        this.sawRefusal = true;
        events.push(...this.textDelta(frame.output_index, frame.delta));
        break;
      case 'response.reasoning_summary_part.added':
        // 多段摘要之间以空行分隔，首段不加。
        // 複数段の要約の間は空行で区切る。最初の段には付けない。
        if (frame.summary_index > 0) {
          events.push(...this.thinkingDelta(frame.output_index, frame.item_id, '\n\n'));
        }
        break;
      case 'response.reasoning_text.delta':
      case 'response.reasoning_summary_text.delta':
        events.push(
          ...this.thinkingDelta(frame.output_index, frame.item_id, frame.delta),
        );
        break;
      case 'response.function_call_arguments.delta': {
        const block = this.openBlocks.get(frame.output_index);
        if (block?.kind === 'tool_use' && frame.delta) {
          block.streamed = true;
          events.push({
            type: 'content_block_delta',
            index: block.blockIndex,
            delta: { type: 'input_json_delta', partial_json: frame.delta },
          });
        }
        break;
      }
      case 'response.output_item.done':
        events.push(...this.itemDone(frame.output_index, frame.item));
        break;
      case 'response.completed':
      case 'response.incomplete':
        events.push(...this.finish(frame.response));
        break;
      default:
        break;
    }
    return events;
  }

  private ensureStarted(response: Response | undefined): ModelStreamEvent[] {
    if (this.started) return [];
    this.started = true;
    return [
      {
        type: 'message_start',
        message: {
          id: response?.id ?? '',
          role: 'assistant',
          model: response?.model ?? '',
        },
      },
    ];
  }

  // 【補足】出力上限で止まった場合は未完成のツールブロックを閉じない（skipTools）。
  // 途中で切れた引数 JSON を、下流が実行可能なツール呼び出しと誤解しないようにするため（Chat Completions 側と同じ方針）。
  private finish(response: Response | undefined): ModelStreamEvent[] {
    if (this.finished) return [];
    this.finished = true;
    const stopReason = this.stopReason(response);
    const usage = projectUsage(response?.usage);
    return [
      ...this.closeAll({
        skipTools: stopReason === 'max_tokens',
      }),
      {
        type: 'message_delta',
        delta: { stopReason },
        ...(usage ? { usage } : {}),
      },
      { type: 'message_stop' },
    ];
  }

  // 【補足】停止理由の優先順位: 未完了理由（max_output_tokens / content_filter）→ 拒否の出現 → ツール呼び出しの出現 → end_turn。
  private stopReason(response: Response | undefined): ModelStopReason {
    switch (response?.incomplete_details?.reason) {
      case 'max_output_tokens':
        return 'max_tokens';
      case 'content_filter':
        return 'refusal';
      default:
        break;
    }
    if (this.sawRefusal) return 'refusal';
    return this.sawToolUse ? 'tool_use' : 'end_turn';
  }

  private itemAdded(
    outputIndex: number,
    item: ResponseOutputItem,
  ): ModelStreamEvent[] {
    if (item.type !== 'function_call') {
      // message / reasoning 项等首个增量懒开，不发空块。
      // message / reasoning などの item は最初の増分が来た時点で開き、空のブロックは送らない。
      return [];
    }
    this.sawToolUse = true;
    return this.openToolUse(outputIndex, item.call_id, item.name);
  }

  private itemDone(
    outputIndex: number,
    item: ResponseOutputItem,
  ): ModelStreamEvent[] {
    switch (item.type) {
      case 'message':
        return this.messageDone(outputIndex, item);
      case 'function_call':
        return this.functionCallDone(outputIndex, item);
      case 'reasoning':
        return this.reasoningDone(outputIndex, item);
      default:
        return this.close(outputIndex);
    }
  }

  // 【補足】message item の完了。増分が届かなかった（サーバーが done で全文だけ送ってきた）場合に備え、
  // item.content のテキスト/拒否文を連結して送ってからブロックを閉じる。
  private messageDone(
    outputIndex: number,
    item: Extract<ResponseOutputItem, { type: 'message' }>,
  ): ModelStreamEvent[] {
    const events: ModelStreamEvent[] = [];
    if (!this.openBlocks.get(outputIndex)?.streamed) {
      const text = item.content
        .map((part) => {
          if (part.type === 'refusal') {
            this.sawRefusal = true;
            return part.refusal;
          }
          return part.text;
        })
        .join('');
      if (text) events.push(...this.textDelta(outputIndex, text));
    }
    events.push(...this.close(outputIndex));
    return events;
  }

  // 【補足】function_call item の完了。added を受け取っていない（ブロック未オープン）場合はここで開き、
  // 引数がストリームで届いていなければ item.arguments を丸ごと送ってから閉じる。
  private functionCallDone(
    outputIndex: number,
    item: Extract<ResponseOutputItem, { type: 'function_call' }>,
  ): ModelStreamEvent[] {
    this.sawToolUse = true;
    const events: ModelStreamEvent[] = [];
    let block = this.openBlocks.get(outputIndex);
    if (block?.kind !== 'tool_use') {
      events.push(...this.close(outputIndex));
      events.push(...this.openToolUse(outputIndex, item.call_id, item.name));
      block = this.openBlocks.get(outputIndex);
    }
    if (block && !block.streamed && item.arguments) {
      events.push({
        type: 'content_block_delta',
        index: block.blockIndex,
        delta: { type: 'input_json_delta', partial_json: item.arguments },
      });
    }
    events.push(...this.close(outputIndex));
    return events;
  }

  /** 关 thinking 块时附完整元数据；有密文时追加 redacted_thinking 块。 （thinking ブロックを閉じるときに完全なメタデータを付ける。暗号文があれば redacted_thinking ブロックを追加する。） */
  // 【補足】暗号文（encrypted_content）は推論の本当の中身で、クライアントでは読めないがサーバーへそのまま返すと
  // 前のターンの推論を引き継げる（store:false でも推論の連続性を保つための仕組み）。
  // thinking ブロックが既にあれば redacted 側には id/type だけを付け、メタデータの重複を避ける。
  private reasoningDone(
    outputIndex: number,
    item: ResponseReasoningItem,
  ): ModelStreamEvent[] {
    const events: ModelStreamEvent[] = [];
    if (!this.openBlocks.get(outputIndex)?.streamed) {
      const visible = visibleReasoningText(item);
      if (visible) {
        events.push(...this.thinkingDelta(outputIndex, item.id, visible));
      }
    }
    const metadata = reasoningMetadata(item);
    const block = this.openBlocks.get(outputIndex);
    if (block) {
      this.openBlocks.delete(outputIndex);
      events.push({
        type: 'content_block_stop',
        index: block.blockIndex,
        reasoning: metadata,
      });
    }
    if (item.encrypted_content) {
      const blockIndex = this.nextBlockIndex++;
      events.push(
        {
          type: 'content_block_start',
          index: blockIndex,
          contentBlock: {
            type: 'redacted_thinking',
            data: item.encrypted_content,
            reasoning: block ? { id: item.id, type: item.type } : metadata,
          },
        },
        { type: 'content_block_stop', index: blockIndex },
      );
    }
    return events;
  }

  private openToolUse(
    outputIndex: number,
    callId: string,
    name: string,
  ): ModelStreamEvent[] {
    const blockIndex = this.nextBlockIndex++;
    this.openBlocks.set(outputIndex, {
      blockIndex,
      kind: 'tool_use',
      streamed: false,
    });
    return [
      {
        type: 'content_block_start',
        index: blockIndex,
        contentBlock: { type: 'tool_use', id: callId, name, input: {} },
      },
    ];
  }

  // 【補足】text / thinking の増分を送る共通処理。同じ output_index で別種のブロックが開いていたら先に閉じ、
  // 必要なら新しいブロックを開いてから delta を送る。streamed=true にして done 時の重複送信を防ぐ。
  private textDelta(outputIndex: number, text: string): ModelStreamEvent[] {
    if (!text) return [];
    const events: ModelStreamEvent[] = [];
    let block = this.openBlocks.get(outputIndex);
    if (block?.kind !== 'text') {
      events.push(...this.close(outputIndex));
      block = { blockIndex: this.nextBlockIndex++, kind: 'text', streamed: false };
      this.openBlocks.set(outputIndex, block);
      events.push({
        type: 'content_block_start',
        index: block.blockIndex,
        contentBlock: { type: 'text', text: '' },
      });
    }
    block.streamed = true;
    events.push({
      type: 'content_block_delta',
      index: block.blockIndex,
      delta: { type: 'text_delta', text },
    });
    return events;
  }

  private thinkingDelta(
    outputIndex: number,
    itemId: string,
    thinking: string,
  ): ModelStreamEvent[] {
    if (!thinking) return [];
    const events: ModelStreamEvent[] = [];
    let block = this.openBlocks.get(outputIndex);
    if (block?.kind !== 'thinking') {
      events.push(...this.close(outputIndex));
      block = {
        blockIndex: this.nextBlockIndex++,
        kind: 'thinking',
        streamed: false,
      };
      this.openBlocks.set(outputIndex, block);
      events.push({
        type: 'content_block_start',
        index: block.blockIndex,
        contentBlock: {
          type: 'thinking',
          thinking: '',
          reasoning: { id: itemId, type: 'reasoning' },
        },
      });
    }
    block.streamed = true;
    events.push({
      type: 'content_block_delta',
      index: block.blockIndex,
      delta: { type: 'thinking_delta', thinking },
    });
    return events;
  }

  private close(outputIndex: number): ModelStreamEvent[] {
    const block = this.openBlocks.get(outputIndex);
    if (!block) return [];
    this.openBlocks.delete(outputIndex);
    return [{ type: 'content_block_stop', index: block.blockIndex }];
  }

  private closeAll(options?: { skipTools?: boolean }): ModelStreamEvent[] {
    const events: ModelStreamEvent[] = [];
    for (const [outputIndex, block] of this.openBlocks) {
      if (options?.skipTools && block.kind === 'tool_use') {
        continue;
      }
      this.openBlocks.delete(outputIndex);
      events.push({ type: 'content_block_stop', index: block.blockIndex });
    }
    return events;
  }
}

/** 摘要优先，没有摘要时取原始推理文本；多段之间以空行分隔。 （要約を優先し、要約が無ければ元の推論テキストを使う。複数段の間は空行で区切る。） */
function visibleReasoningText(item: ResponseReasoningItem): string {
  const parts = item.summary.length > 0 ? item.summary : (item.content ?? []);
  return parts
    .map((part) => part.text)
    .filter(Boolean)
    .join('\n\n');
}

// 【補足】reasoning item から再送に必要なメタデータ（id・状態・要約・本文）を取り出す。
// これが中立イベントを経て会話履歴に保存され、次ターンの projectReasoningItem()（request 側）で使われる。
function reasoningMetadata(item: ResponseReasoningItem): ModelReasoningMetadata {
  return {
    id: item.id,
    type: item.type,
    ...(item.status ? { status: item.status } : {}),
    summary: item.summary.map((part) => ({ type: part.type, text: part.text })),
    ...(item.content
      ? {
          content: item.content.map((part) => ({
            type: part.type,
            text: part.text,
          })),
        }
      : {}),
  };
}

// 【補足】Responses の usage を中立形式へ詰め替える。cached_tokens（プロンプトキャッシュから読んだ入力）と
// reasoning_tokens（推論に使った出力）は値がある場合だけ含める。
function projectUsage(
  usage: ResponseUsage | undefined,
): ModelStreamUsage | undefined {
  if (!usage) return undefined;
  return {
    inputTokens: usage.input_tokens,
    outputTokens: usage.output_tokens,
    ...(usage.input_tokens_details?.cached_tokens != null
      ? { cacheReadInputTokens: usage.input_tokens_details.cached_tokens }
      : {}),
    ...(usage.output_tokens_details?.reasoning_tokens != null
      ? { reasoningTokens: usage.output_tokens_details.reasoning_tokens }
      : {}),
  };
}
