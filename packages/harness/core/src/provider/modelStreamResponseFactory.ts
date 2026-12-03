/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ModelStreamEvent } from './event/modelStreamEvent.js';
import type { ModelCompleteEvent } from './event/modelCompleteEvent.js';
import type { ModelMessage } from './event/modelCompleteEvent.js';
import type { ModelPartialMessage } from './aggregate/modelPartialMessage.js';
import type { ModelStreamResponse } from './modelStreamResponse.js';
import { DefaultModelStreamAggregator } from './aggregate/defaultModelStreamAggregator.js';
import {
  classifyClientError,
  ModelInferenceError,
  type ModelInferenceErrorClassifier,
} from './modelInferenceError.js';

// 【補足】このファイルの役割: プロバイダーの生イベントストリーム（AsyncIterable<ModelStreamEvent>）を、
// events / completed / partial / cancel の 2 系統応答（ModelStreamResponse）へ変換する工場関数。
// 各プロバイダー（impl/customModelProvider.ts、qoder/qoderProvider.ts 等）の inference() から呼ばれる。
// 集約（ブロック単位の完成イベント生成）は aggregate/defaultModelStreamAggregator.ts、
// エラー分類は modelInferenceError.ts が担う。

// 【補足】キュー内の 1 要素。done=true はストリーム終端の印。
type Pending<T> = { value: T; done?: boolean };

type StreamItem = ModelStreamEvent | ModelCompleteEvent;

/**
 * Turns one raw primitive stream into the dual-channel
 * `{ events, completed, partial, cancel }` response.
 *
 * Every source event is forwarded to the `events` leg,
 * with aggregate completion events (produced by the aggregator) inserted
 * just before their triggering primitive — `content_block_complete` before
 * the matching `content_block_stop`, `message_complete` before
 * `message_stop`. Pumping starts at construction, so a caller that only
 * awaits `completed` still drives the stream to completion. Stream failures
 * propagate to both legs (events iteration throws; `completed` rejects).
 * A repairable tool stop and all following events wait for a terminal, then
 * replay in source order. Confirmed closing suffixes are appended to argument
 * deltas before the matching completion and stop.
 *
 * The `events` leg is single-consumer: iterating it more than once (or from
 * two places) interleaves items arbitrarily. `cancel()` is idempotent,
 * unblocks both legs immediately, and closes the source; the driver stops
 * consuming once terminated, so events produced by a misbehaving source
 * after cancellation are dropped instead of accumulating.
 *
 * It is also the single exit of the inference error contract: a source
 * failure is mapped by the provider's `classify` into a ModelInferenceError
 * (the original error kept as `cause`) before reaching either leg. Aborts and
 * errors already in contract form pass through unchanged.
 *
 * 日本語
 * 1 本の生のプリミティブイベントストリームを、2 系統の `{ events, completed, partial, cancel }` 応答に変換する。
 *
 * 元のイベントはすべて `events` 側へ転送され、集約器（aggregator）が作る集約完了イベントは、
 * そのきっかけとなったプリミティブの直前に挿入される（対応する `content_block_stop` の前に
 * `content_block_complete`、`message_stop` の前に `message_complete`）。読み出し（pumping）は生成時に
 * 開始するので、`completed` を await するだけの呼び出し側でもストリームは最後まで進む。ストリームの失敗は
 * 両系統へ伝わる（events の反復は例外、`completed` は reject）。修復可能なツールの stop とそれ以降のイベントは、
 * 結末が確定するまで保留され、その後元の順序で再生される。確定した閉じ括弧などの補完文字列（closing suffix）は、
 * 対応する完了イベントと stop の前に引数のデルタとして追加される。
 *
 * `events` 側は単一消費者（single-consumer）: 2 回以上（または 2 か所から）反復すると要素が任意に
 * 混ざる。`cancel()` は冪等で、両系統のブロックを即座に解除し、元ストリームを閉じる。終了後は駆動側が
 * 読み出しをやめるので、キャンセル後に行儀の悪いソースが出したイベントは溜まらず捨てられる。
 *
 * これは推論エラー契約の唯一の出口でもある: ソースの失敗は、どちらの系統に届く前にも、プロバイダーの
 * `classify` で ModelInferenceError に変換される（元のエラーは `cause` に保持）。中断（Abort）や
 * すでに契約どおりの形式のエラーはそのまま通す。
 *
 * 【補足】「修復可能なツールの stop」とは、ツール引数の JSON が閉じ括弧不足などで不完全なまま
 * content_block_stop が来た場合のこと。集約器が補完文字列（suffix）を算出できれば、後続イベントを
 * いったん deferredEvents に溜め、完了イベントが確定した時点で「suffix のデルタ → 完了 → stop → 後続」
 * の順に流す。これにより UI やツール実行側は常に完全な JSON を受け取れる。
 */
export function createModelStreamResponse(
  source: AsyncIterable<ModelStreamEvent>,
  cancel?: (reason?: unknown) => void | Promise<void>,
  classify: ModelInferenceErrorClassifier = classifyClientError,
): ModelStreamResponse {
  // Single-consumer event queue (unbounded buffer).
  // 単一消費者のイベントキュー（上限なしのバッファ）。
  // 【補足】queueWaiter は「次の要素を待っている消費者」の resolve 関数。要素が来たら直接渡し、
  // 誰も待っていなければ queue に積む（自前の非同期キューの典型的な実装）。
  const queue: Array<Pending<StreamItem>> = [];
  let queueWaiter: ((r: IteratorResult<StreamItem>) => void) | null = null;
  let finished = false;
  /** Whether any source event reached the queue; decides the error phase. （ソースのイベントが 1 つでもキューに出たか。エラーの phase（before_output / after_output）の判定に使う） */
  let exposed = false;

  const aggregator = new DefaultModelStreamAggregator();
  // 【補足】保留中のツール stop（キーはブロック index）。suffix は引数 JSON の補完文字列、
  // completion は確定した完了イベント（届くまで undefined）。deferredEvents は保留中に溜めたイベント。
  const deferredToolStops = new Map<
    number,
    {
      suffix: string;
      completion?: Extract<
        ModelCompleteEvent,
        { type: 'content_block_complete' }
      >;
    }
  >();
  const deferredEvents: StreamItem[] = [];

  // 【補足】Promise の resolve/reject を外へ取り出しておく「deferred」パターン。`!` は
  // 「代入前に使わない」とコンパイラに伝える確定代入アサーション（definite assignment assertion）。
  let resolveCompleted!: (result: ModelMessage) => void;
  let rejectCompleted!: (reason?: unknown) => void;
  const completed = new Promise<ModelMessage>((resolve, reject) => {
    resolveCompleted = resolve;
    rejectCompleted = reject;
  });
  let resolvePartial!: (result: ModelPartialMessage) => void;
  const partial = new Promise<ModelPartialMessage>((resolve) => {
    resolvePartial = resolve;
  });

  function pushToQueue(item: StreamItem): void {
    if (queueWaiter) {
      const waiter = queueWaiter;
      queueWaiter = null;
      waiter({ value: item, done: false });
    } else {
      queue.push({ value: item });
    }
  }

  // 【補足】保留中のツール stop があれば溜め、無ければ即座にキューへ出す。
  function emit(item: StreamItem): void {
    if (deferredToolStops.size > 0) {
      deferredEvents.push(item);
    } else {
      pushToQueue(item);
      exposed = true;
    }
  }

  // 【補足】保留を解放できるか確認して流す。手順:
  // 1. max_tokens で入力が捨てられたツール stop は保留から外し、その stop イベントは後で捨てる。
  // 2. 完了イベントがまだ届いていない保留が 1 つでもあれば何もしない（まだ待つ）。
  // 3. すべて揃ったら、溜めたイベントを順に流す。保留対象の stop の前には
  //    （引数 JSON が未確定なら）suffix のデルタと完了イベントを挿入する。
  function flushDeferredEvents(): void {
    if (deferredToolStops.size === 0) {
      return;
    }
    const droppedToolStops = new Set<number>();
    for (const [index, deferred] of deferredToolStops) {
      if (!deferred.completion && aggregator.isToolStopAbandoned(index)) {
        // Pending tool input was dropped by max_tokens; discard its stop
        // rather than blocking message_delta / message_stop indefinitely.
        // 保留中のツール入力が max_tokens（出力上限）で捨てられた。message_delta / message_stop を
        // いつまでも止めないよう、その stop は破棄する。
        deferredToolStops.delete(index);
        droppedToolStops.add(index);
      }
    }
    if ([...deferredToolStops.values()].some(({ completion }) => !completion)) {
      return;
    }
    for (const item of deferredEvents) {
      if (
        item.type === 'content_block_stop' &&
        droppedToolStops.has(item.index)
      ) {
        continue;
      }
      const deferred =
        item.type === 'content_block_stop'
          ? deferredToolStops.get(item.index)
          : undefined;
      const completion = deferred?.completion;
      if (deferred && completion) {
        if (
          completion.block.type === 'tool_use' &&
          completion.block.inputJson === undefined
        ) {
          pushToQueue({
            type: 'content_block_delta',
            index: completion.index,
            delta: {
              type: 'input_json_delta',
              partial_json: deferred.suffix,
            },
          });
        }
        pushToQueue(completion);
        deferredToolStops.delete(completion.index);
      }
      pushToQueue(item);
    }
    deferredEvents.length = 0;
  }

  // 【補足】正常終了（またはキャンセル）時に events を閉じ、partial を確定させる。
  function closeEvents(): void {
    if (finished) return;
    finished = true;
    resolvePartial(aggregator.getPartialResult());
    deferredEvents.length = 0;
    deferredToolStops.clear();
    if (queueWaiter) {
      const waiter = queueWaiter;
      queueWaiter = null;
      waiter({ value: undefined, done: true });
    } else {
      queue.push({ value: undefined as never, done: true });
    }
  }

  function fail(error: unknown): void {
    if (finished) return;
    // 错误标记仍排在已接收事件之后，但聚合状态立即停止变化。
    // （エラーの印はすでに受け取ったイベントの後ろに並ぶが、集約状態はこの時点で変化を止める）
    // 【補足】reject 済みの Promise をキューに積むことで、消費者がそこまで読み進めたときに例外として現れる。
    finished = true;
    resolvePartial(aggregator.getPartialResult());
    deferredEvents.length = 0;
    deferredToolStops.clear();
    const rejected = Promise.reject<IteratorResult<StreamItem>>(error);
    rejected.catch(() => undefined); // avoid unhandled rejection on the direct path （直接渡す経路で「未処理の reject（unhandled rejection）」警告を出さないため）
    if (queueWaiter) {
      const waiter = queueWaiter;
      queueWaiter = null;
      waiter(rejected as unknown as IteratorResult<StreamItem>);
    } else {
      queue.push({ value: rejected as unknown as StreamItem });
    }
    rejectCompleted(error);
  }

  /** An event the aggregator rejects means the source broke the sequence. （集約器が拒否するイベントは、ソースがイベント順序の約束を破ったことを意味する → protocol エラーにする） */
  function aggregate(event: ModelStreamEvent): ModelCompleteEvent[] {
    try {
      return aggregator.process(event);
    } catch (error) {
      throw toProtocolError(error);
    }
  }

  function toProtocolError(error: unknown): ModelInferenceError {
    return new ModelInferenceError(
      error instanceof Error ? error.message : String(error),
      {
        kind: 'protocol',
        phase: exposed ? 'after_output' : 'before_output',
        cause: error,
      },
    );
  }

  function toContractError(error: unknown): unknown {
    // Callers detect cancellation by `name === 'AbortError'`; keep it as is.
    // 呼び出し側は `name === 'AbortError'` でキャンセルを検出するので、そのまま通す。
    // 【補足】それ以外はプロバイダーの classify で意味分類し、ModelInferenceError に包む。
    if (
      (error instanceof Error && error.name === 'AbortError') ||
      error instanceof ModelInferenceError
    ) {
      return error;
    }
    const detail = classify(error);
    return new ModelInferenceError(
      detail.message ??
        (error instanceof Error ? error.message : String(error)),
      {
        ...detail,
        phase: exposed ? 'after_output' : 'before_output',
        cause: error,
      },
    );
  }

  // 【補足】ソースを読み進める駆動ループ。各イベントについて:
  // 1. 集約器に渡し、生成された完了イベントを（保留対象でなければ）先に出す。
  // 2. content_block_stop なのに完了が出ず、ツール引数の補完 suffix がある場合は保留を開始する。
  // 3. イベント本体を出し、保留が解放できるか確認する。
  // ソース終了後に最終結果を確定して completed を resolve。途中の例外は契約エラーに変換して fail する。
  async function drive(): Promise<void> {
    try {
      for await (const event of source) {
        if (finished) break; // terminated: for-await break closes the source （終了済み: for-await を break するとソースも閉じられる）
        // Completion events go out before the primitive that triggered them,
        // mirroring the legacy assistant_block-before-stop timing.
        // 完了イベントは、それを引き起こしたプリミティブより先に出す（旧実装の「stop の前に assistant_block」のタイミングに合わせる）。
        const completions = aggregate(event);
        for (const completion of completions) {
          const deferred =
            completion.type === 'content_block_complete'
              ? deferredToolStops.get(completion.index)
              : undefined;
          if (deferred && completion.type === 'content_block_complete') {
            deferred.completion = completion;
          } else {
            emit(completion);
          }
        }
        if (event.type === 'content_block_stop' && completions.length === 0) {
          const suffix = aggregator.getPendingToolInputSuffix(event.index);
          if (suffix !== undefined) {
            // 从当前 stop 起保留所有事件，避免后续工具或块回调越过待修复块。
            // （この stop 以降のイベントをすべて保留し、後続のツールやブロックのコールバックが修復待ちのブロックを追い越さないようにする）
            deferredToolStops.set(event.index, { suffix });
          }
        }
        emit(event);
        flushDeferredEvents();
      }
      if (finished) return; // rejected/failed already; nothing to settle （すでに reject/失敗済みで確定させるものはない）
      let result: ModelMessage;
      try {
        result = aggregator.getResult();
      } catch (error) {
        throw toProtocolError(error);
      }
      closeEvents();
      resolveCompleted(result);
    } catch (error) {
      fail(toContractError(error));
    }
  }

  function terminate(reason: unknown): void | Promise<void> {
    if (finished) return undefined; // idempotent: already closed, do not re-cancel （冪等: すでに閉じているので再キャンセルしない）
    closeEvents();
    rejectCompleted(reason);
    // for-await break/return semantics still close the source generator.
    // for-await の break/return の仕組みにより、ソースのジェネレーターもいずれ閉じられる。
    return cancel?.(reason);
  }

  // 【補足】手書きの AsyncIterable。`[Symbol.asyncIterator]()` を持つオブジェクトは for await で反復できる。
  // next() はキューに要素があれば返し、終了済みなら done、どちらでもなければ次の要素が来るまで待つ Promise を返す。
  const events: AsyncIterable<StreamItem> = {
    [Symbol.asyncIterator](): AsyncIterator<StreamItem> {
      return {
        next(): Promise<IteratorResult<StreamItem>> {
          if (queue.length > 0) {
            const item = queue.shift()!;
            if (item.done) {
              return Promise.resolve({ value: undefined, done: true });
            }
            // A queued rejected promise adopts its rejection here.
            // キューに積まれた reject 済み Promise は、ここでその reject を引き継ぐ（消費者側で例外になる）。
            return Promise.resolve(item.value).then((v) => ({
              value: v,
              done: false,
            }));
          }
          if (finished) {
            return Promise.resolve({ value: undefined, done: true });
          }
          return new Promise((resolve) => {
            queueWaiter = resolve;
          });
        },
      };
    },
  };

  // Pump from construction: the factory owns the stream lifecycle, so a
  // caller that only awaits `completed` (never touches `events`) still
  // drives the source to completion. `cancel()` / closeEvents() make the
  // late arrival of an events consumer harmless.
  //
  // 日本語
  // 生成時点から読み出しを始める: ストリームのライフサイクルはこの工場が持つので、`completed` を
  // await するだけ（`events` に触れない）の呼び出し側でもソースは最後まで駆動される。
  // `cancel()` / closeEvents() により、events の消費者が遅れて現れても問題にならない。
  // 【補足】`void drive()` は Promise を待たずに起動し、「意図的に await しない」ことを明示する書き方。
  void drive();

  return {
    events,
    completed,
    partial,
    cancel: terminate,
  };
}
