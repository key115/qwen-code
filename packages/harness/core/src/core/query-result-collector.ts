/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Shared helper for collecting results from a query() async generator.
 *
 * Used by both runForkedAgent() and runSubagent() to avoid duplicating
 * the event-collection loop.
 *
 * 日本語
 * query() の非同期ジェネレーター（async generator）から結果を集める共有ヘルパー。
 * runForkedAgent()（core/forkedAgent.ts）と runSubagent()（agents/run-subagent.ts）の両方で
 * 使い、イベント収集ループの重複を避ける。core/side-question.ts でも使われる。
 * 【補足】AsyncGenerator は Java にない概念で、`await generator.next()` を呼ぶたびに
 * 次のイベントを 1 件受け取り、`done: true` になったときの value が最終結果（Terminal）になる。
 */

import type { Message } from '../protocol/transcript/message.js';
import type { NonNullableUsage } from '../protocol/schemas/common.js';
import type { QueryEvent, Terminal } from './query-event.js';

export interface QueryCollectorResult {
  /** All durable messages (assistant + user) yielded during the query loop. （クエリループ中に yield された永続メッセージすべて（assistant + user）） */
  messages: Message[];
  /** Accumulated token usage across all API calls. （全 API 呼び出しの累積トークン使用量） */
  totalUsage: NonNullableUsage;
  /** Concatenated text content from all assistant responses. （全アシスタント応答のテキスト部分を連結したもの） */
  textContent: string;
  /** Terminal info from the generator return value. （ジェネレーターの戻り値として得た終了情報） */
  terminal: Terminal;
}

/**
 * Drains a query() async generator, collecting messages, text content,
 * and the terminal usage/reason.
 *
 * 日本語
 * query() のジェネレーターを最後まで読み切り（drain）、メッセージ・テキスト・
 * 終了時の使用量/理由を集める。
 * 【補足】処理の流れ:
 *   1. next() でイベントを 1 件ずつ取り出し、onEvent に通知する。
 *   2. request_start で「この要求のテキスト開始位置」を記録し、result_text_reset が来たら
 *      その位置までテキストを巻き戻す（リトライ等で途中の出力を捨てるため）。
 *   3. 永続メッセージ（assistant/user/system/attachment）は mapMessage で変換して onMessage へ渡す。
 *      戻り値の messages に入れるのは assistant と user だけ。
 *   4. assistant のテキストブロックを textParts に溜める。
 *   5. 途中で例外が起きたら finally で generator.return() を呼び、ジェネレーター側の
 *      後片付け（try/finally）を確実に走らせる。
 *
 * @param generator - The async generator returned by query(). （query() が返した非同期ジェネレーター）
 * @param onEvent - Optional callback invoked for each yielded QueryEvent. （yield された各 QueryEvent ごとに呼ばれる任意コールバック）
 * 【補足】onMessage は永続メッセージごとに await される（保存処理を順序どおり完了させるため）。
 * mapMessage は保存前にメッセージを変換する任意関数。
 */
export async function collectQueryResults(
  generator: AsyncGenerator<QueryEvent, Terminal>,
  onEvent?: (event: QueryEvent) => void,
  onMessage?: (message: Message) => Promise<void> | void,
  mapMessage?: (message: Message) => Message,
): Promise<QueryCollectorResult> {
  const messages: Message[] = [];
  const textParts: string[] = [];
  let currentRequestTextStart = 0;

  let iterResult: IteratorResult<QueryEvent, Terminal> | undefined;
  try {
    iterResult = await generator.next();
    while (!iterResult.done) {
      const event: QueryEvent = iterResult.value;
      onEvent?.(event);

      if (event.type === 'request_start') {
        currentRequestTextStart = textParts.length;
      } else if (event.type === 'result_text_reset') {
        textParts.length = currentRequestTextStart;
      }

      // 【補足】isVisibleInTranscriptOnly が true のアシスタントメッセージは表示専用なので収集しない。
      if (
        (event.type === 'assistant' &&
          event.isVisibleInTranscriptOnly !== true) ||
        event.type === 'user' ||
        event.type === 'system' ||
        event.type === 'attachment'
      ) {
        const message = mapMessage
          ? mapMessage(event as Message)
          : (event as Message);
        // 边界和上下文附件也要持久化，保留段的锚点可能是附件；
        // 它们不参与返回的对话消息、正文或用量统计。
        // 境界（boundary）やコンテキスト用の添付も永続化する必要がある（保持区間のアンカーが添付である
        // ことがあるため）。ただし返却する会話メッセージ・本文テキスト・使用量集計には含めない。
        if (event.type === 'assistant' || event.type === 'user') {
          messages.push(message);
        }
        await onMessage?.(message);

        if (event.type === 'assistant') {
          const assistantMessage = message as Extract<
            Message,
            { type: 'assistant' }
          >;
          for (const block of assistantMessage.message.content) {
            // Guard against malformed content (e.g., null entries from upstream)
            // 上流から null 要素など不正なコンテンツが来ても落ちないようにガードする。
            if (block != null && block.type === 'text') {
              textParts.push(block.text);
            }
          }
        }
      }

      iterResult = await generator.next();
    }
  } finally {
    // 【補足】iterResult.done でない＝ループが例外で抜けた。ジェネレーターを明示的に閉じる。
    if (!iterResult?.done) {
      // Preserve the callback/iteration error if cleanup also fails.
      // 後片付けでも失敗した場合に、元のコールバック/反復のエラーを保持する。
      try {
        await generator.return(undefined as never);
      } catch {
        // The original failure remains authoritative.
        // 元の失敗を正とする（ここでのエラーは握りつぶす）。
      }
    }
  }

  const terminal: Terminal = iterResult.value;

  return {
    messages,
    totalUsage: terminal.usage,
    textContent: textParts.join(''),
    terminal,
  };
}
