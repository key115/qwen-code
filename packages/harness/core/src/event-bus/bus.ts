/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// 1 回のクエリ（ユーザー入力 1 件に対するエージェントループ）の中で、
// Conversation / Llm / Tool の 3 つのハンドラーが互いにイベントでやり取りするための
// インプロセスのイベントバス（pub/sub）を実装する。
// - 生成: event-bus/runtime.ts の createQueryEventBus()（3 ハンドラーを subscribe 登録する）
// - 発行: event-bus/handler-support.ts の publishFor() / emitOutput() 経由が主
// バスは配送（delivery）だけを担当し、クエリの状態（QueryState）には一切触れない。
// 状態を書き換えるのは各ハンドラー（主に conversation/conversation-handler.ts）の責務。

import { randomUUID } from 'node:crypto';
import { runLogger } from '../utils/runLogger.js';
import type {
  AnyBusEvent,
  BusEvent,
  HandlerName,
  QueryBusEventMap,
  QueryBusEventType,
} from './events.js';
import type { AnyHandleResult } from './results.js';

// 【補足】購読者のコールバック型。同期で結果を返しても、Promise を返してもよい
// （`A | Promise<A>` は TypeScript でよく使う「同期/非同期どちらでも可」の書き方）。
type Listener = (
  event: AnyBusEvent,
) => AnyHandleResult | Promise<AnyHandleResult>;

// 【補足】1 件の購読登録。name は配送の直列化キー（同じ name・同じ queryId のイベントは順番に処理）、
// source はどのハンドラーか（失敗時の handler.failed に載せる）、types は受け取るイベント種別、
// queryId を指定するとそのクエリのイベントだけを受け取る。
interface Subscription {
  readonly name: string;
  readonly source: HandlerName;
  readonly types: ReadonlySet<QueryBusEventType>;
  readonly queryId?: string;
  readonly listener: Listener;
}

export interface SubscribeOptions {
  /** Delivery serialization identity; defaults to `source`. （配送を直列化する単位の名前。省略時は `source`） */
  name?: string;
  /** Only receive events of this query. （このクエリのイベントだけを受け取る） */
  queryId?: string;
}

// 【補足】publish() に渡す入力の型。BusEvent から eventId を除き（Omit）、改めて任意項目として足している。
// つまり「eventId は呼び出し側が指定してもしなくてもよく、省略時は publish() 内で randomUUID() を振る」。
export type PublishInput<T extends QueryBusEventType> = Omit<
  BusEvent<T>,
  'eventId'
> & { eventId?: string };

/**
 * Delivery only: routes by queryId, never touches query state.
 *
 * Events for one subscriber and one query are delivered serially in publish
 * order; different queries never block each other. A listener that throws or
 * rejects is reported as `handler.failed`.
 *
 * 日本語
 * 配送専用のバス: queryId でルーティングするだけで、クエリの状態には触れない。
 *
 * 1 つの購読者・1 つのクエリに対するイベントは、publish された順に直列（1 件ずつ）で配送される。
 * 異なるクエリ同士は互いをブロックしない。リスナーが例外を投げる／Promise を reject すると
 * `handler.failed` イベントとして報告される。
 *
 * 【補足】直列化の仕組み（deliver() 参照）:
 * 1. 「購読者名 + queryId」をキーに、Promise のチェーン（chains）を保持する。
 * 2. 新しいイベントは、そのキーの直前の Promise に `.then()` でつなぐ。
 *    → 前のイベント処理（async リスナー）が終わるまで次は始まらない（Java のシングルスレッド
 *    Executor にキューを積むイメージ）。
 * 3. publish() 自体は同期で即座に戻る（配送はマイクロタスクで後から走る）。
 * これにより「llm.settled の処理途中に tool.settled が割り込む」といった競合を防げる。
 */
export class QueryEventBus {
  private readonly subscriptions = new Set<Subscription>();
  private readonly chains = new Map<string, Promise<void>>();

  subscribe(
    source: HandlerName,
    types: readonly QueryBusEventType[],
    listener: Listener,
    options: SubscribeOptions = {},
  ): () => void {
    const subscription: Subscription = {
      name: options.name ?? source,
      source,
      types: new Set(types),
      queryId: options.queryId,
      listener,
    };
    this.subscriptions.add(subscription);
    return () => {
      this.subscriptions.delete(subscription);
    };
  }

  publish<T extends QueryBusEventType>(input: PublishInput<T>): void {
    const event = {
      ...input,
      eventId: input.eventId ?? randomUUID(),
    } as AnyBusEvent;
    for (const subscription of this.subscriptions) {
      if (!subscription.types.has(event.type)) continue;
      if (
        subscription.queryId !== undefined &&
        subscription.queryId !== event.queryId
      ) {
        continue;
      }
      this.deliver(subscription, event);
    }
  }

  /** Report a failure of work a listener started but did not await. （リスナーが開始したが await しなかった処理の失敗を報告する） */
  // 【補足】handler.failed の処理中にさらに失敗した場合は、無限ループを避けるため
  // 再 publish せずログ出力だけにする。それ以外は handler.failed を発行し、
  // ConversationHandler.onHandlerFailed() がクエリを終了させる。
  reportFailure(
    source: HandlerName,
    event: AnyBusEvent,
    error: unknown,
  ): void {
    if (event.type === 'handler.failed') {
      runLogger.warn(
        `[QueryEventBus] ${source} failed while handling handler.failed:`,
        error,
      );
      return;
    }
    this.publish({
      type: 'handler.failed',
      sessionId: event.sessionId,
      queryId: event.queryId,
      parentQueryId: event.parentQueryId,
      roundId: event.roundId,
      data: {
        source,
        eventType: event.type,
        roundId: event.roundId,
        error,
      },
    });
  }

  private deliver(subscription: Subscription, event: AnyBusEvent): void {
    // 【補足】NUL 文字（\u0000）を区切りにして、名前と queryId が混ざって衝突しないようにしている。
    const key = `${subscription.name}\u0000${event.queryId}`;
    const previous = this.chains.get(key) ?? Promise.resolve();
    const next = previous.then(async () => {
      try {
        await subscription.listener(event);
      } catch (error) {
        this.reportFailure(subscription.source, event, error);
      }
    });
    this.chains.set(key, next);
    // 【補足】チェーンの末尾が自分のままなら（後続イベントが来ていなければ）Map から消して
    // メモリリークを防ぐ。`void` は「Promise を意図的に待たない」ことを示す慣用句。
    void next.then(() => {
      if (this.chains.get(key) === next) this.chains.delete(key);
    });
  }
}

// 【補足】ベース情報（sessionId / queryId / parentQueryId）とデータからバスイベントを組み立てる。
// parentQueryId や roundId は undefined のときプロパティごと省く（`...(cond ? {k} : {})` の
// スプレッド構文は「条件付きでプロパティを足す」TypeScript/JS の定番パターン）。
// handler-support.ts の publishFor() から呼ばれる。
export function createBusEvent<T extends QueryBusEventType>(
  type: T,
  base: Pick<BusEvent, 'sessionId' | 'queryId' | 'parentQueryId'>,
  data: QueryBusEventMap[T],
  roundId?: string,
): PublishInput<T> {
  return {
    type,
    sessionId: base.sessionId,
    queryId: base.queryId,
    ...(base.parentQueryId !== undefined
      ? { parentQueryId: base.parentQueryId }
      : {}),
    ...(roundId !== undefined ? { roundId } : {}),
    data,
  };
}
