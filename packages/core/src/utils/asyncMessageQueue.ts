/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview Generic non-blocking message queue.
 *
 * Simple FIFO queue for producer/consumer patterns. Dequeue is
 * non-blocking — returns null when empty. The consumer decides
 * when and how to process items.
 *
 * 日本語
 * 汎用のノンブロッキング（non-blocking）なメッセージキュー。
 *
 * プロデューサー／コンシューマー（producer/consumer）パターン向けの単純な FIFO キュー。
 * 取り出し（dequeue）はブロックせず、空なら null を返す。いつ・どのように要素を処理するかは
 * コンシューマー側が決める。
 *
 * 【補足】このファイルの役割: 名前に Async とあるが、待機（await）する機能は持たない同期的なキュー。
 * Java の BlockingQueue とは異なり、take() のように要素が来るまで待つ操作はない。
 * 主な利用箇所: packages/core/src/agents/runtime/agent-interactive.ts（対話型サブエージェントへ
 * 届いたメッセージを溜め、エージェントのループ側で取り出す）。
 */

/**
 * A generic non-blocking message queue.
 *
 * - `enqueue(item)` adds an item. Silently dropped after `drain()`.
 * - `dequeue()` returns the next item, or `null` if empty.
 * - `drain()` signals that no more items will be enqueued.
 *
 * 日本語
 * 汎用のノンブロッキングなメッセージキュー。
 *
 * - `enqueue(item)` は要素を追加する。`drain()` 後は黙って破棄される。
 * - `dequeue()` は次の要素を返す。空なら `null` を返す。
 * - `drain()` はこれ以上要素が追加されないことを通知する。
 */
export class AsyncMessageQueue<T> {
  private items: T[] = [];
  private drained = false;

  /** Add an item to the queue. Dropped silently after drain. （キューに要素を追加する。drain 後は黙って破棄される。） */
  enqueue(item: T): void {
    if (this.drained) return;
    this.items.push(item);
  }

  /** Remove and return the next item, or null if empty. （次の要素を取り除いて返す。空なら null。） */
  // 【補足】Array.shift() は先頭要素を取り除く O(n) 操作。キューが小さい前提の単純実装。
  // `!` は非 null アサーション（length > 0 を確認済みなので undefined にならないとコンパイラへ伝える）。
  dequeue(): T | null {
    if (this.items.length > 0) {
      return this.items.shift()!;
    }
    return null;
  }

  /** Signal that no more items will be enqueued. （これ以上要素が追加されないことを通知する。） */
  // 【補足】drain 後も既存の要素は dequeue で取り出せる（items はクリアしない）。
  drain(): void {
    this.drained = true;
  }

  /** Number of items currently in the queue. （現在キューにある要素数。） */
  get size(): number {
    return this.items.length;
  }

  /** Whether `drain()` has been called. （`drain()` が呼ばれたかどうか。） */
  get isDrained(): boolean {
    return this.drained;
  }
}
