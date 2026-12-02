/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Coalesces consecutive `text` stream events into one delta per window.
 * Token-level deltas arrive far faster than a terminal frame, and every one
 * re-folds the history and re-parses the whole streaming markdown block —
 * the dominant source of streaming flicker. The window is the
 * renderer-shared STREAM_UPDATE_WINDOW_MS (src/ui/model/stream-aggregation.ts)
 * — ~16 renders/s, smooth to the eye, far below the delta rate — while any
 * other event flushes the pending text first so cross-kind ordering and
 * turn-boundary semantics are unchanged.
 *
 * 日本語
 * 連続する `text` ストリームイベントを、時間ウィンドウごとに 1 つの差分（delta）へまとめる（coalesce）。
 * トークン単位の差分はターミナルの 1 フレームよりはるかに速く届き、そのたびに履歴の再構築と
 * ストリーミング中の Markdown ブロック全体の再パースが走る。これがストリーミング時のちらつきの主因である。
 * ウィンドウ幅はレンダラー共通の STREAM_UPDATE_WINDOW_MS（src/ui/model/stream-aggregation.ts）で、
 * 毎秒約 16 回の描画となり、目には滑らかで差分の到着レートよりずっと低い。
 * 一方、text 以外のイベントが来たら保留中のテキストを先に吐き出すので、種類をまたいだ順序や
 * ターン境界の意味は変わらない。
 */
// 【補足】このファイルの役割: LLM ストリーム（OpenTuiStreamEvent の非同期イテラブル）を受け取り、
// text イベントだけを間引いて結合する非同期ジェネレーター（async function*）を提供する。
// Java でいえば、入力ストリームをラップしてバッファリングするデコレーターに近い。
// 【推測】現時点では本番コードからの import は見当たらず、text-batcher.test.ts からのみ参照されている。
import { STREAM_UPDATE_WINDOW_MS } from '../model/stream-aggregation.js';
import type { OpenTuiStreamEvent } from './event-adapter.js';

export async function* batchTextEvents(
  events: AsyncIterable<OpenTuiStreamEvent>,
  windowMs: number = STREAM_UPDATE_WINDOW_MS,
): AsyncGenerator<OpenTuiStreamEvent> {
  // 【補足】状態変数:
  //   - it: 上流の非同期イテレーター（for await を使わず手動で next() を呼ぶため取り出す）
  //   - fetch: 現在「取得中」の next() の Promise。タイマーに負けても捨てずに次の周回で再利用する
  //   - pending: まだ下流に流していない結合済みテキスト
  //   - deadline: pending を強制的に吐き出す時刻（最初の text を受け取った時刻 + windowMs）
  const it = events[Symbol.asyncIterator]();
  let fetch: Promise<IteratorResult<OpenTuiStreamEvent>> | null = null;
  let pending = '';
  let deadline = 0;
  try {
    for (;;) {
      if (!fetch) fetch = it.next();
      let result: IteratorResult<OpenTuiStreamEvent>;
      if (pending === '') {
        result = await fetch;
        fetch = null;
      } else {
        // Race the next event against the window deadline; when the timer
        // wins, the in-flight fetch stays parked and is reused next round.
        // setTimeout passes its callback args to resolve, so wrap it to
        // settle with an explicit null sentinel.
        //
        // 日本語
        // 次のイベントとウィンドウの締め切りを競争（race）させる。タイマーが勝った場合、
        // 取得中の fetch は保留したまま次の周回で再利用する。
        // setTimeout はコールバック引数を resolve に渡してしまうので、ラップして
        // 明示的な番兵値（sentinel）null で確定させる。
        const timer = new Promise<null>((resolve) =>
          setTimeout(() => resolve(null), Math.max(0, deadline - Date.now())),
        );
        const winner = await Promise.race([fetch.then((r) => r), timer]);
        if (winner === null) {
          yield { type: 'text', delta: pending };
          pending = '';
          continue;
        }
        result = winner;
        fetch = null;
      }
      if (result.done) {
        if (pending !== '') yield { type: 'text', delta: pending };
        return;
      }
      // 【補足】text なら pending に追記（最初の 1 件で締め切りを設定）。それ以外のイベントは
      // 順序を保つため、先に pending を text として yield してからそのイベントを yield する。
      const ev = result.value;
      if (ev.type === 'text') {
        if (pending === '') deadline = Date.now() + windowMs;
        pending += ev.delta;
      } else {
        if (pending !== '') {
          yield { type: 'text', delta: pending };
          pending = '';
        }
        yield ev;
      }
    }
  } finally {
    // Consumer break/return: release the upstream generator so its cleanup
    // runs instead of leaving it suspended mid-stream.
    // 消費側が break/return したとき: 上流ジェネレーターを解放し、ストリーム途中で
    // 中断状態のまま放置せずに、その後始末（finally 等）が実行されるようにする。
    await it.return?.();
  }
}
