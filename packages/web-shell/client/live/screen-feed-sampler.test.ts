/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: live/screen-feed-sampler.ts の sampleScreen() のテスト。
// sampleScreen() はライブ音声セッション中に画面共有のフレームを定期的にキャプチャ（grab）し、
// JPEG 画像としてリアルタイムモデルへ送信（send）する周期処理。canSend() が false の間
// （WebSocket の送信バッファが詰まっている等）は撮影自体を止め、戻り値の関数で停止できる。
// vi.useFakeTimers() で時間を仮想化し、何秒経過したら何回送るかを決定的に検証する。
import { afterEach, expect, it, vi } from 'vitest';
import { sampleScreen } from './screen-feed-sampler';

// 【補足】偽タイマーを他のテストに持ち越さないよう、毎回本物のタイマーに戻す。
afterEach(() => vi.useRealTimers());

// 【補足】検証内容:
// - 画面が変化しなくても毎秒 1 回送る（開始直後に 1 回 + 4 秒で計 5 回、さらに 1 秒で 6 回）。
// - canSend() が false（ソケットが混雑）の間は grab すら呼ばない。送れないフレームを
//   溜め込むと遅延した古い画面がまとめて届いてしまうため、キューに積まずスキップする。

it('sends static screens every second and never queues behind a busy socket', async () => {
  vi.useFakeTimers();
  const grab = vi.fn(async () => ({ image: 'jpeg', width: 1, height: 1 }));
  const send = vi.fn();
  let ready = true;
  const cancel = sampleScreen({
    grab,
    send,
    canSend: () => ready,
    onError: vi.fn(),
  });
  await vi.advanceTimersByTimeAsync(4000);
  expect(send).toHaveBeenCalledTimes(5);
  await vi.advanceTimersByTimeAsync(1000);
  expect(send).toHaveBeenCalledTimes(6);
  ready = false;
  const captures = grab.mock.calls.length;
  await vi.advanceTimersByTimeAsync(5000);
  expect(grab).toHaveBeenCalledTimes(captures);
  cancel();
});

// 【補足】検証内容:
// - grab() が終わらない（Promise が未解決の）間は、何秒経っても次の grab を重ねて呼ばない。
// - cancel() 後に遅れて grab が完了しても、そのフレームは send しない
//   （セッション終了後に画面が送信されるのはプライバシー上も問題なので防ぐ）。
// `let resolve!:` の `!` は「後で必ず代入される」と型チェッカーに伝える確定代入アサーション。
it('does not overlap captures or deliver an asynchronous frame after cancellation', async () => {
  vi.useFakeTimers();
  let resolve!: (frame: {
    image: string;
    width: number;
    height: number;
  }) => void;
  const grab = vi.fn(
    () =>
      new Promise<{ image: string; width: number; height: number }>((done) => {
        resolve = done;
      }),
  );
  const send = vi.fn();
  const cancel = sampleScreen({
    grab,
    send,
    canSend: () => true,
    onError: vi.fn(),
  });
  await vi.advanceTimersByTimeAsync(6000);
  expect(grab).toHaveBeenCalledTimes(1);
  cancel();
  resolve({ image: 'jpeg', width: 1, height: 1 });
  await vi.advanceTimersByTimeAsync(1000);
  expect(send).not.toHaveBeenCalled();
});
