/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Provider が返すモデルのストリーミング応答（ModelStreamResponse）を、
// エージェントループ用のイベント（StreamEvent / AssistantBlockEvent）に変換する。
// 同時に「どこまでを利用者に渡したか（delivery）」を記録し、通信が途中で切れたときに
// 既に見せたテキスト・ツール呼び出しだけを復元できるようにする（getDeliveredModelMessage）。
// 呼び出し元: ./model-request-execution.ts の streamProviderRequest()。
import type { AssistantBlockEvent, StreamEvent } from './query-event.js';
import type { ModelStreamResponse } from '../provider/modelStreamResponse.js';
import type { ModelPartialMessage } from '../provider/aggregate/modelPartialMessage.js';
import type {
  ModelCompleteEvent,
  ModelContentBlock,
  ModelMessage,
} from '../provider/event/modelCompleteEvent.js';
import type {
  ModelStreamEvent,
  ModelStreamUsage,
} from '../provider/event/modelStreamEvent.js';
import {
  cloneUsage,
  markCacheReadUsageAvailable,
  markCacheWriteUsageAvailable,
} from '../protocol/provider/empty-usage.js';
import { attachThinkingTokenCount } from '../protocol/provider/usage-converter.js';
import { normalizeModelToolUseBlock } from '../protocol/provider/tool-input.js';
import { createUserAbortError } from '../utils/errors.js';

export interface ModelResponseToQueryEventInput {
  response: ModelStreamResponse;
  /** 请求 ID 来自宿主，不等同于模型消息 ID。 （リクエスト ID はホスト由来のもので、モデルのメッセージ ID とは別物） */
  requestId: string;
  signal?: AbortSignal;
  /** 交付位置记录，不保存增量正文或工具参数。 （どこまで渡したかの位置記録。増分の本文やツール引数そのものは保存しない） */
  delivery?: ModelResponseDelivery;
}

/** 仅记录消息外壳与消费边界，不保存块正文或拼接工具参数。 （メッセージの外枠と消費済みの境界だけを記録し、ブロック本文や連結したツール引数は保存しない）
 * 【補足】各フィールド:
 * - deliveredBlocks: 完成したブロックとして yield 済みのブロック番号。
 * - textLengths: 未完成のテキストブロックについて、ここまでに流した文字数。
 * - pendingTools: 開始済みだが未完成のツール呼び出し（ID・名前・受信済み引数の長さ）。
 * - committedOutput: ユーザーに何か（テキスト or ツール呼び出し）を見せたか。true なら中断時に結果を捨てられない。
 * - receivedUsage: 使用量（usage）を一度でも受け取ったか。 */
export interface ModelResponseDelivery {
  message: ModelMessage;
  readonly deliveredBlocks: Set<number>;
  readonly textLengths: Map<number, number>;
  readonly pendingTools: Map<
    number,
    { id: string; name: string; argumentLength: number }
  >;
  committedOutput: boolean;
  receivedUsage: boolean;
}

export function createModelResponseDelivery(): ModelResponseDelivery {
  return {
    message: { messageId: '', model: '', blocks: [] },
    deliveredBlocks: new Set(),
    textLengths: new Map(),
    pendingTools: new Map(),
    committedOutput: false,
    receivedUsage: false,
  };
}

/**
 * 将模型事件映射为 QueryEvent 的模型事件子集，最终返回标准模型消息。
 * 不聚合内容、不校验流完整性、不决定重试或恢复；错误原样向上抛出。
 * 调用方需读取生成器返回值；提前退出时由本函数取消底层响应。
 *
 * 日本語
 * モデルのイベントを QueryEvent のうちモデル関連のサブセットに対応付け、最後に標準形式のモデルメッセージを返す。
 * 内容の集約・ストリームの完全性チェック・再試行や復旧の判断は行わず、エラーはそのまま上に投げる。
 * 呼び出し側はジェネレーターの戻り値を読む必要がある。途中で抜けた場合は、この関数が下層の応答をキャンセルする。
 *
 * 【補足】中断処理の仕組み:
 * - aborted は「中断されたら reject される Promise」。iterator.next() と Promise.race で競争させ、
 *   ネットワーク待ちの途中でも即座に中断できるようにしている。
 * - `let rejectAbort!:` の `!` は「後で必ず代入される」と型チェッカーに伝える明確な代入アサーション。
 * - `void promise.catch(...)` は、未処理の Promise 拒否（unhandled rejection）でプロセスが警告／終了しないようにする定番の書き方。
 * イベントごとの処理:
 * - message_start: 再試行などで新しいメッセージが始まったので、delivery の記録をリセットする。
 * - content_block_complete: 完成したブロックを assistant_block として yield する。
 * - それ以外: 文字数・ツール引数長などを記録したうえで stream_event として yield する。
 */
export async function* convertModelResponse({
  response,
  requestId,
  signal,
  delivery = createModelResponseDelivery(),
}: ModelResponseToQueryEventInput): AsyncGenerator<
  StreamEvent | AssistantBlockEvent,
  ModelMessage
> {
  let message = delivery.message;
  let pendingAbandonedBlocks: StreamEvent['abandoned_blocks'];
  const { deliveredBlocks, textLengths, pendingTools } = delivery;
  // 提前观察拒绝，避免消费事件期间的未处理异常；末尾仍等待原 Promise。
  // （拒否を先に受け止めておき、イベント消費中に未処理例外にならないようにする。最後には元の Promise を待つ）
  void response.completed.catch(() => undefined);
  let cancelTask: Promise<void> | undefined;
  const cancel = (reason: unknown): Promise<void> => {
    if (!cancelTask) {
      try {
        cancelTask = Promise.resolve(response.cancel?.(reason)).catch(
          () => undefined,
        );
      } catch {
        cancelTask = Promise.resolve();
      }
    }
    return cancelTask;
  };
  let rejectAbort!: (error: unknown) => void;
  const aborted = new Promise<never>((_, reject) => {
    rejectAbort = reject;
  });
  void aborted.catch(() => undefined);
  const onAbort = (): void => {
    const error = signal?.reason ?? createUserAbortError();
    rejectAbort(error);
    void cancel(error);
  };
  let iterator:
    | ReturnType<ModelStreamResponse['events'][typeof Symbol.asyncIterator]>
    | undefined;
  let eventsDone = false;
  let settled = false;
  let cleanupReason: unknown = createUserAbortError();
  signal?.addEventListener('abort', onAbort, { once: true });
  if (signal?.aborted) onAbort();

  try {
    signal?.throwIfAborted();
    iterator = response.events[Symbol.asyncIterator]();
    while (true) {
      signal?.throwIfAborted();
      const pendingNext = Promise.resolve(iterator.next());
      const next = await Promise.race([pendingNext, aborted]);
      signal?.throwIfAborted();
      if (next.done) {
        eventsDone = true;
        break;
      }
      const event = next.value;
      if (event.type === 'message_start') {
        pendingAbandonedBlocks = undefined;
        deliveredBlocks.clear();
        textLengths.clear();
        pendingTools.clear();
        delivery.committedOutput = false;
        delivery.receivedUsage = false;
      }
      message = updateMessage(message, event);
      delivery.message = message;
      if (event.type === 'message_complete') {
        pendingAbandonedBlocks = resolveAbandonedBlocks(
          event.result,
          message.messageId,
          deliveredBlocks,
        );
      }
      if (event.type === 'content_block_complete') {
        const blockMessage: ModelMessage = {
          ...structuredClone(message),
          blocks: [validateModelBlock(event.block)],
        };
        deliveredBlocks.add(event.index);
        if (event.block.type === 'tool_use') delivery.committedOutput = true;
        yield {
          type: 'assistant_block',
          index: event.index,
          requestId,
          message: blockMessage,
        };
      } else if (event.type !== 'message_complete') {
        switch (event.type) {
          case 'content_block_start':
            if (event.contentBlock.type === 'text') {
              textLengths.set(event.index, 0);
            } else if (event.contentBlock.type === 'tool_use') {
              delivery.committedOutput = true;
              pendingTools.set(event.index, {
                id: event.contentBlock.id,
                name: event.contentBlock.name,
                argumentLength: 0,
              });
            }
            break;
          case 'content_block_delta':
            if (event.delta.type === 'text_delta') {
              delivery.committedOutput = true;
              textLengths.set(
                event.index,
                (textLengths.get(event.index) ?? 0) + event.delta.text.length,
              );
            } else if (
              event.delta.type === 'input_json_delta' &&
              pendingTools.has(event.index)
            ) {
              pendingTools.get(event.index)!.argumentLength +=
                event.delta.partial_json.length;
            }
            break;
          case 'content_block_stop':
            textLengths.delete(event.index);
            pendingTools.delete(event.index);
            break;
          case 'message_delta':
            delivery.receivedUsage ||= event.usage !== undefined;
            break;
          default:
            break;
        }
        const abandonedBlocks =
          event.type === 'message_stop' ? pendingAbandonedBlocks : undefined;
        if (event.type === 'message_stop') {
          pendingAbandonedBlocks = undefined;
        }
        yield {
          type: 'stream_event',
          requestId,
          // 同请求用量按字段更新，协议字段只在 SDK／Transport 出口生成。
          // （同一リクエストの使用量はフィールド単位で更新する。プロトコル用のフィールドは SDK／Transport の出口でのみ生成する）
          // 【補足】structuredClone はディープコピー。利用側がイベントを書き換えても内部状態に影響しないようにする。
          event: structuredClone(
            event.type === 'message_delta' && event.usage
              ? { ...event, usage: message.usage }
              : event,
          ),
          ...(abandonedBlocks ? { abandoned_blocks: abandonedBlocks } : {}),
        };
      }
    }
    const result = await Promise.race([response.completed, aborted]);
    signal?.throwIfAborted();
    settled = true;
    return { ...result, usage: mergeUsage(message.usage, result.usage) };
  } catch (error) {
    cleanupReason = error;
    throw error;
  } finally {
    signal?.removeEventListener('abort', onAbort);
    if (!settled) {
      await cancel(cleanupReason);
      // 某些迭代器的 return 会等未完成的 next；发起关闭但不让它阻塞中断返回。
      // （一部のイテレーターの return は未完了の next を待ってしまうため、終了処理は開始するだけにして、中断からの復帰を妨げない）
      if (!eventsDone && iterator?.return) {
        try {
          void Promise.resolve(iterator.return()).catch(() => undefined);
        } catch {
          // 清理失败不能覆盖已记录的主因。
          // （後片付けの失敗で、既に記録した本来の原因を上書きしてはならない）
        }
      }
    }
  }
}

/** 从标准快照读取已交付内容，保留原始 index，不补交预读工具或未展示正文。 （標準スナップショットから「渡し済みの内容」だけを読み出す。元のブロック番号を保ち、先読みしただけのツールや未表示の本文は補わない）
 * 【補足】例: テキストブロック 0 を 30 文字まで流した時点で通信が切れた場合、partial に 50 文字あっても
 * 30 文字に切り詰めて返す。ユーザーが見た内容と履歴を一致させるため。 */
export function getDeliveredModelMessage(
  partial: ModelPartialMessage,
  delivery: ModelResponseDelivery,
): ModelMessage {
  const { deliveredBlocks, textLengths } = delivery;
  const blocks: ModelContentBlock[] = [];
  for (const index of deliveredBlocks) {
    const block = partial.blocks[index];
    if (block) blocks[index] = block;
  }
  for (const [index, textLength] of textLengths) {
    if (deliveredBlocks.has(index)) continue;
    const block = partial.blocks[index] ?? partial.openBlocks.get(index);
    if (block?.type === 'text') {
      blocks[index] = { type: 'text', text: block.text.slice(0, textLength) };
    }
  }
  // 停止原因与用量只取实际消费到的元数据；不修改上游终态快照。
  // （停止理由と使用量は実際に消費したメタデータだけを使い、上流の終了時スナップショットは変更しない）
  return { ...delivery.message, blocks };
}

/** 恢复事实只描述消费者见过但尚未交付完成块的工具，不包含参数正文。 （復旧用の情報として、利用者が開始を見たが完成ブロックとしては渡されていないツールだけを列挙する。引数本文は含めない） */
export function getUndeliveredModelTools(delivery: ModelResponseDelivery) {
  return [...delivery.pendingTools]
    .filter(([index]) => !delivery.deliveredBlocks.has(index))
    .map(([, tool]) => ({ ...tool }));
}

/** 仅保存消息外壳；块正文由上游完成结果或终态快照提供。 （メッセージの外枠だけを保持する。ブロック本文は上流の完了結果か終了時スナップショットが提供する） */
function updateMessage(
  message: ModelMessage,
  event: ModelStreamEvent | ModelCompleteEvent,
): ModelMessage {
  switch (event.type) {
    case 'message_start':
      return {
        messageId: event.message.id,
        model: event.message.model,
        blocks: [],
        usage: event.message.usage,
      };
    case 'message_delta':
      return {
        ...message,
        stopReason: event.delta.stopReason,
        usage: mergeUsage(message.usage, event.usage),
      };
    case 'message_complete':
      return {
        ...event.result,
        blocks: [],
        usage: mergeUsage(message.usage, event.result.usage),
      };
    default:
      return message;
  }
}

/** 同请求按字段更新：未上报字段不覆盖，明确的零值保留。 （同一リクエスト内ではフィールド単位で更新する。報告されなかったフィールドは上書きせず、明示的な 0 は保持する）
 * 【補足】`??` は null/undefined のときだけ右辺を使うので、0 は「値あり」として残る（`||` だと 0 が消える）。 */
function mergeUsage(
  previous: ModelStreamUsage = {},
  next: ModelStreamUsage = {},
): ModelStreamUsage {
  return {
    inputTokens: next.inputTokens ?? previous.inputTokens,
    outputTokens: next.outputTokens ?? previous.outputTokens,
    cacheReadInputTokens:
      next.cacheReadInputTokens ?? previous.cacheReadInputTokens,
    cacheCreationInputTokens:
      next.cacheCreationInputTokens ?? previous.cacheCreationInputTokens,
    reasoningTokens: next.reasoningTokens ?? previous.reasoningTokens,
  };
}

// 【補足】Provider 形式の使用量（camelCase）を、プロトコル形式（snake_case、未報告は 0）に変換する。
// キャッシュ読み書きの値が実際に報告されたかどうかも別途マークし、「0 だった」と「不明」を区別できるようにする。
export function projectModelUsage(
  source: ModelStreamUsage = {},
  requestId: string,
) {
  const usage = cloneUsage();
  usage.input_tokens = source.inputTokens ?? 0;
  usage.output_tokens = source.outputTokens ?? 0;
  usage.cache_read_input_tokens = source.cacheReadInputTokens ?? 0;
  usage.cache_creation_input_tokens = source.cacheCreationInputTokens ?? 0;
  markCacheReadUsageAvailable(usage, source.cacheReadInputTokens !== undefined);
  markCacheWriteUsageAvailable(
    usage,
    source.cacheCreationInputTokens !== undefined,
  );
  attachThinkingTokenCount(usage, source.reasoningTokens);
  usage.request_id = requestId;
  return usage;
}

// 【補足】ツール呼び出しブロックは入力（引数）を正規化し、それ以外はディープコピーして返す。
function validateModelBlock(block: ModelContentBlock): ModelContentBlock {
  if (block.type !== 'tool_use') return structuredClone(block);
  return normalizeModelToolUseBlock(block);
}

/**
 * Only emit `abandoned_blocks` when abandoned calls form a contiguous suffix;
 * if any later block was already delivered, `from_block_index` would over-discard.
 *
 * 日本語
 * 破棄されたツール呼び出しが末尾に連続して並んでいる場合にだけ `abandoned_blocks` を出す。
 * それより後ろのブロックが既に渡されていると、`from_block_index` 以降を捨てる指示で渡し済みのものまで捨ててしまうため。
 */
function resolveAbandonedBlocks(
  result: ModelMessage,
  fallbackMessageId: string,
  deliveredBlocks: ReadonlySet<number>,
): StreamEvent['abandoned_blocks'] | undefined {
  const apiMessageId = result.messageId || fallbackMessageId;
  const abandonedCalls = result.abandonedToolCalls;
  if (!apiMessageId || !abandonedCalls?.length) return undefined;
  const fromBlockIndex = Math.min(...abandonedCalls.map((call) => call.index));
  if (!Number.isSafeInteger(fromBlockIndex) || fromBlockIndex < 0) {
    return undefined;
  }
  const hasDeliveredAtOrAfter = [...deliveredBlocks].some(
    (index) => index >= fromBlockIndex,
  );
  if (hasDeliveredAtOrAfter) return undefined;
  return {
    api_message_id: apiMessageId,
    from_block_index: fromBlockIndex,
  };
}
