/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Framework-neutral stream aggregation window.
 *
 * One place for the 60ms coalescing semantics shared by the renderers:
 * token-level events arrive far faster than a terminal frame, so
 * consecutive events merge into one group per window, while consumers
 * flush pending groups at turn boundaries (flushNow) or drop them on a
 * failed attempt (discard), preserving cross-kind ordering and
 * turn-boundary semantics. The constant below and its tests are the
 * canonical record of the window value until a design document lands.
 *
 * This module must not import react / solid / ink / @opentui — the rule is
 * enforced by `scripts/check-tui-dep-direction.mjs` (wired into CI via
 * `npm run check:tui-dep-direction`).
 *
 * 日本語
 * フレームワーク非依存のストリーム集約ウィンドウ。
 *
 * 各レンダラーで共有する 60ms の合体（coalescing）セマンティクスを 1 か所にまとめたもの:
 * トークン単位のイベントは端末の 1 フレームよりはるかに速く届くため、連続するイベントは
 * ウィンドウごとに 1 つのグループへ統合される。一方で利用側はターン境界で保留中のグループを
 * フラッシュする（flushNow）か、失敗した試行では破棄する（discard）ことで、種類をまたいだ
 * 順序とターン境界のセマンティクスを保つ。設計ドキュメントができるまでは、下の定数と
 * そのテストがウィンドウ値の正式な記録となる。
 *
 * このモジュールは react / solid / ink / @opentui を import してはならない — このルールは
 * `scripts/check-tui-dep-direction.mjs` で強制されている（`npm run check:tui-dep-direction`
 * 経由で CI に組み込み済み）。
 *
 * 【補足】このファイルの役割: 上記の汎用アグリゲーター createStreamAggregator() と
 * ウィンドウ定数を提供する。定数は packages/cli/src/ui/opentui/text-batcher.ts から参照される。
 * 型パラメーター E は集約対象のイベント型（Java のジェネリクスと同様だが、実行時には消える）。
 */

/** The aggregation window both renderers coalesce stream events into. （両レンダラーがストリームイベントを合体させる集約ウィンドウの長さ（ミリ秒）。） */
export const STREAM_UPDATE_WINDOW_MS = 60;

export interface StreamAggregationOptions<E> {
  /** Coalescing window; defaults to {@link STREAM_UPDATE_WINDOW_MS}. （合体ウィンドウ。既定値は STREAM_UPDATE_WINDOW_MS。） */
  windowMs?: number;
  /**
   * Whether `next` merges into the group headed by `head`. Events that are
   * never same-group (e.g. images) ride the window as single-event groups.
   *
   * 日本語
   * `next` を `head` が先頭のグループに統合するかどうか。決して同じグループにならない
   * イベント（例: 画像）は、1 イベントだけのグループとしてウィンドウに乗る。
   */
  sameGroup: (head: E, next: E) => boolean;
  /**
   * Collapse a multi-event group into one. Only called for groups of two or
   * more events; single-event groups pass through untouched.
   *
   * 日本語
   * 複数イベントのグループを 1 つに畳み込む。2 イベント以上のグループに対してのみ呼ばれ、
   * 1 イベントのグループはそのまま通過する。
   */
  mergeGroup: (group: readonly E[]) => E;
  /** Consume a flushed event — a merged group or a pass-through. （フラッシュされたイベント（統合済みグループまたは素通しの単一イベント）を受け取る。） */
  onFlush: (event: E) => void;
}

export interface StreamAggregator<E> {
  /** Stream arrival path: buffer, coalesce, or pass through. （ストリーム到着時の入口: バッファリング・合体・素通しのいずれか。） */
  push(event: E): void;
  /**
   * Whether any event is sitting in the pending buffer, optionally limited
   * to events matching `predicate`. Consumers use this to detect pending
   * cross-kind transitions (e.g. "is buffered reasoning waiting when the
   * answer starts streaming?").
   *
   * 日本語
   * 保留バッファーにイベントが残っているか。`predicate` を渡すと、それに一致するイベントに
   * 限定して判定する。利用側は種類をまたぐ遷移の保留を検出するのに使う
   * （例:「回答のストリーミング開始時に、バッファー済みの推論（reasoning）が待っているか？」）。
   */
  hasPending(predicate?: (event: E) => boolean): boolean;
  /**
   * Flush every pending group now, synchronously, and cancel the window
   * timer. Boundary handling and external pre-snapshot drains call this
   * (e.g. cancellation must land buffered content in React state before
   * the caller snapshots it).
   *
   * 日本語
   * 保留中の全グループを今すぐ同期的にフラッシュし、ウィンドウタイマーを取り消す。
   * 境界処理や、外部でスナップショットを取る前の吐き出しで呼ばれる
   * （例: キャンセル時は、呼び出し側がスナップショットを取る前にバッファー内容を React の状態へ
   * 反映させる必要がある）。
   */
  flushNow(): void;
  /** Drop all pending events without flushing (failed-attempt reset). （フラッシュせずに保留中の全イベントを捨てる（失敗した試行のリセット用）。） */
  discard(): void;
}

export function createStreamAggregator<E>(
  options: StreamAggregationOptions<E>,
): StreamAggregator<E> {
  const { sameGroup, mergeGroup, onFlush } = options;
  const windowMs = options.windowMs ?? STREAM_UPDATE_WINDOW_MS;
  const buffer: E[] = [];
  // 【補足】ReturnType<typeof setTimeout> は Node とブラウザでタイマー ID の型が異なる差を吸収する書き方。
  // タイマーは「最初のイベントが届いてから windowMs 後」に 1 回だけ発火する（デバウンスではなくスロットル的）。
  let flushTimer: ReturnType<typeof setTimeout> | null = null;

  const cancelTimer = () => {
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
  };

  // 【補足】flushNow の手順:
  // 1. タイマーを取り消す
  // 2. バッファー先頭から取り出し、sameGroup が true の間は後続を同じグループへ追加する
  // 3. 1 件なら素通し、2 件以上なら mergeGroup で 1 件にまとめて onFlush に渡す
  // 4. バッファーが空になるまで繰り返す（隣接するイベントだけを統合するので到着順は保たれる）
  const flushNow = () => {
    cancelTimer();
    while (buffer.length > 0) {
      const group: E[] = [buffer.shift()!];
      while (buffer.length > 0 && sameGroup(group[0], buffer[0])) {
        group.push(buffer.shift()!);
      }
      onFlush(group.length === 1 ? group[0] : mergeGroup(group));
    }
  };

  const schedule = () => {
    if (flushTimer === null) {
      flushTimer = setTimeout(flushNow, windowMs);
    }
  };

  return {
    push(event: E) {
      buffer.push(event);
      schedule();
    },
    hasPending(predicate?: (event: E) => boolean) {
      return predicate ? buffer.some(predicate) : buffer.length > 0;
    },
    flushNow,
    discard() {
      cancelTimer();
      buffer.length = 0;
    },
  };
}
