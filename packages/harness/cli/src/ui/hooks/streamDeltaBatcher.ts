/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Leading+trailing throttle for streaming content deltas.
 *
 * Streaming emits one state-update batch per delta event, and every React
 * commit triggers a full yoga layout (ink.tsx onComputeLayout), so under
 * backlog each overdue delta costs a layout pass. This batcher coalesces
 * consecutive same-kind deltas into at most one apply per window while
 * keeping the first delta of an idle window immediate.
 *
 * Rules:
 * - A delta of a different kind than the buffered one applies the buffer
 *   first (order preservation), then the new delta applies immediately —
 *   kind transitions are rare (per content block) and must be synchronous
 *   so e.g. the thought indicator clears the moment text starts.
 * - `lastApplyAt === null` means "never applied since discard": the next
 *   delta takes the leading edge. Zero is not used as a sentinel so fake
 *   clocks starting at 0 behave correctly.
 * - A clean apply (nothing buffered) is a strict no-op and does not touch
 *   the clock, so boundary flushes never delay the next leading edge.
 * - The trailing delay is clamped to [0, windowMs]: a backwards clock step
 *   degrades to debounce instead of freezing buffered content.
 */
// ストリーミングで届くコンテンツの差分（delta）に対する、先頭＋末尾（leading+trailing）型の頻度制限（throttle）。
//
// ストリーミングでは差分イベント 1 件ごとに状態更新が 1 回まとめて行われ、React のコミットのたびに
// yoga による全体のレイアウト計算（ink.tsx の onComputeLayout）が走る。そのため差分が溜まると、
// 遅れて届いた差分 1 件ごとにレイアウト計算 1 回分のコストがかかる。このバッチャーは、連続する同じ種類の
// 差分を時間幅（window）ごとに最大 1 回の反映へまとめつつ、しばらく何も来ていなかった後の最初の差分は即座に反映する。
//
// 規則:
// - バッファー中のものと異なる種類の差分が来たら、順序を保つためにまずバッファーを反映し、続けて新しい差分を
//   即座に反映する。種類の切り替わりはコンテンツブロック単位で起きる程度のまれな出来事で、同期的に行う必要がある
//   （例: テキストが始まった瞬間に「考え中」表示を消すため）。
// - `lastApplyAt === null` は「discard 以降まだ一度も反映していない」ことを表し、次の差分は先頭（leading edge）
//   として即反映される。0 を番兵値に使わないのは、0 から始まる模擬時計（テスト）でも正しく動かすため。
// - バッファーが空のときの反映は完全に何もしない（時計にも触れない）。区切りでの flush が次の先頭反映を遅らせないようにするため。
// - 末尾（trailing）の待ち時間は [0, windowMs] の範囲に収める。時計が巻き戻っても、バッファーの内容が固まって
//   表示されなくなるのではなく、単なるデバウンス（debounce）として振る舞うようにするため。
//
// 【補足】このファイルの役割と利用元:
// - packages/harness/cli/src/ui/hooks/useRuntimeProjection.ts が、LLM のテキスト／思考（thinking）の差分を
//   画面に反映する前にここで間引く（windowMs は FRAME_INTERVAL_MS / 2）。
// - packages/harness/cli/src/ui/session/cliSessionBridge.ts でも同様に使われる。
// - これがないと、高速なストリーミング時に差分ごとに再描画・レイアウト計算が走り、ターミナル描画が重くなる。

export type StreamDeltaKind = 'text' | 'thinking';

export interface StreamDeltaBatcherOptions {
  /** Coalescing window in ms. */
  // 差分をまとめる時間幅。
  // 単位はミリ秒。
  windowMs: number;
  /** Injected clock (product passes Date.now, tests pass a fake). */
  // 外から渡す時計。
  // 製品では Date.now、テストでは模擬時計を使う。
  now: () => number;
  /** Applies the buffered content of one kind. Must be synchronous. */
  // 一種類の保留中の内容を反映する。
  // 同期的に完了する必要がある。
  onApply: (kind: StreamDeltaKind, bufferedText: string) => void;
}

export interface StreamDeltaBatcher {
  /** Buffer a delta; may apply synchronously (leading edge / kind switch). */
  // 差分をバッファーに加える。
  // 最初の入力時や種類が変わったときには同期的に反映する場合がある。
  push(kind: StreamDeltaKind, text: string): void;
  /** Apply anything buffered right now. No-op when clean. */
  // 保留中の内容を今すぐ反映する。
  // 何も保留していなければ何もしない。
  flush(): void;
  /** Drop buffered content, cancel the timer, reset the throttle clock. */
  // 保留中の内容を捨て、タイマーを解除し、頻度制限の基準時刻をリセットする。
  discard(): void;
}

export function createStreamDeltaBatcher(
  options: StreamDeltaBatcherOptions,
): StreamDeltaBatcher {
  const { windowMs, now, onApply } = options;

  // At most one kind is buffered at a time: a cross-kind push applies the
  // buffer first, so a single (kind, text) pair is sufficient.
  // 保留するのは同時に一種類だけ。
  // 別の種類が来ると先にバッファーを反映するため、種類とテキストの組を一つ保持すればよい。
  let bufferKind: StreamDeltaKind | null = null;
  let bufferText = '';
  let timer: ReturnType<typeof setTimeout> | null = null;
  let lastApplyAt: number | null = null;
  let lastApplyKind: StreamDeltaKind | null = null;

  const clearTimer = (): void => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const applyNow = (): void => {
    clearTimer();
    if (bufferKind === null) {
      return;
    }
    const kind = bufferKind;
    const text = bufferText;
    bufferKind = null;
    bufferText = '';
    lastApplyAt = now();
    lastApplyKind = kind;
    onApply(kind, text);
  };

  return {
    // 【補足】push の流れ:
    // 1. 種類が切り替わったら、先に古い種類のバッファーを反映する。
    // 2. 新しい差分をバッファーへ追記する。
    // 3. 「初回」「直前に反映した種類と違う」「前回反映から windowMs 以上経過」のいずれかなら即反映（leading edge）。
    // 4. そうでなければ、前回反映から windowMs 経過する時刻にタイマーを 1 つだけ仕掛け、そこでまとめて反映（trailing edge）。
    // 例: windowMs=8 で 0,2,4,6ms に差分が来ると、0ms は即反映、2〜6ms の分は 8ms 時点で 1 回にまとめて反映される。
    push(kind, text) {
      if (bufferKind !== null && bufferKind !== kind) {
        applyNow();
      }
      bufferKind = kind;
      bufferText += text;

      const t = now();
      if (
        lastApplyAt === null ||
        kind !== lastApplyKind ||
        t - lastApplyAt >= windowMs
      ) {
        applyNow();
        return;
      }
      if (timer === null) {
        // 【補足】待ち時間 = 「前回反映 + windowMs」までの残り時間。Math.max/min で [0, windowMs] に制限する。
        const delay = Math.min(
          Math.max(lastApplyAt + windowMs - t, 0),
          windowMs,
        );
        timer = setTimeout(() => {
          timer = null;
          applyNow();
        }, delay);
      }
    },
    flush() {
      applyNow();
    },
    discard() {
      clearTimer();
      bufferKind = null;
      bufferText = '';
      lastApplyAt = null;
      lastApplyKind = null;
    },
  };
}
