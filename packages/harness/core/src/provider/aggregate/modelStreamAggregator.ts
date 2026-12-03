/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: LLM のストリーミング応答（細切れのイベント列）を 1 つの完成メッセージに
// 組み立てる「集約器（aggregator）」のインターフェース定義。実装は defaultModelStreamAggregator.ts の
// DefaultModelStreamAggregator で、provider/modelStreamResponseFactory.ts（ストリームの駆動側＝driver）が
// 生イベントを 1 件ずつ process() に流し込んで使う。

import type { ModelStreamEvent } from '../event/modelStreamEvent.js';
import type { ModelPartialMessage } from './modelPartialMessage.js';
import type {
  ModelCompleteEvent,
  ModelMessage,
} from '../event/modelCompleteEvent.js';

/**
 * Single-owner aggregator for one model stream.
 *
 * Pull-based and synchronous: the driver feeds every raw `ModelStreamEvent`
 * into `process()` and drains the aggregate completion events produced by
 * that call; `getResult()` yields the fully assembled `ModelMessage` once
 * the stream has ended. It never wraps or replaces raw events — completion
 * events are supplements the driver chooses to forward.
 *
 * One aggregator instance per stream; not reusable across streams.
 *
 * 日本語
 * 1 本のモデルストリームを単独の所有者が扱うための集約器。
 * プル型（pull-based）かつ同期的: 駆動側（driver）が生の `ModelStreamEvent` をすべて `process()` に渡し、
 * その呼び出しで生じた集約済みの完了イベントを受け取る。ストリーム終了後は `getResult()` で
 * 完全に組み立てられた `ModelMessage` が得られる。生イベントを包んだり置き換えたりはしない。
 * 完了イベントは、駆動側が転送するかどうかを選べる「補足情報」である。
 * ストリーム 1 本につきインスタンス 1 つ。別のストリームに再利用はできない。
 *
 * 【補足】イベントの流れの例（Anthropic Messages API のストリーミング形式に準拠）:
 * message_start → content_block_start(index=0) → content_block_delta ×N → content_block_stop(0)
 * → … → message_delta（停止理由・使用量）→ message_stop
 * 集約器は delta を連結してブロックを完成させ、content_block_stop の時点で content_block_complete を、
 * message_stop の時点で message_complete を返す。
 */
export interface ModelStreamAggregator {
  /**
   * Feed one raw stream event.
   *
   * Returns the completion events produced by this call, in emission order:
   * - a `content_block_complete` when the event closes a content block
   *   (emitted before the matching `content_block_stop`);
   * - a `message_complete` when the event is `message_stop`.
   *
   * 日本語
   * 生のストリームイベントを 1 件渡す。
   * この呼び出しで生じた完了イベントを発生順に返す:
   * - イベントがコンテンツブロックを閉じる場合は `content_block_complete`（対応する `content_block_stop` より前に出す）
   * - イベントが `message_stop` の場合は `message_complete`
   * 【補足】何も完了しなければ空配列を返す。
   */
  process(event: ModelStreamEvent): ModelCompleteEvent[];

  /**
   * The fully assembled message. Meaningful only after `message_stop` has
   * been processed; the returned instance is the same object that the
   * `message_complete` event and the `completed` promise carry.
   *
   * 日本語
   * 完全に組み立てられたメッセージ。`message_stop` の処理後にのみ意味を持つ。
   * 返すインスタンスは、`message_complete` イベントや `completed` Promise が運ぶものと同一オブジェクトである。
   */
  getResult(): ModelMessage;

  /** 流终止后的完整块与残缺块副本，不提前缓存整轮完成结果。 */
  // （上の中国語 JSDoc の訳）ストリームが終わった（途中で切れた場合も含む）後の、完成済みブロックと
  // 未完成（残欠）ブロックのコピーを返す。ターン全体の完成結果を先回りしてキャッシュはしない。
  // 【補足】中断・エラー時に「どこまで受信できていたか」を診断・後片付けするための口。
  getPartialResult(): ModelPartialMessage;
}
