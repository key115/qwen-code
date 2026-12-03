/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: scripts/tests 用の vitest セットアップ（test-setup.ts）が
// 各テストの前（beforeEach）にイベントループへ制御を返している（yield している）ことを確かめる回帰テスト。
// 1 つ目の it で setTimeout(0) を仕掛け、2 つ目の it でそのコールバックが実行済みかを見る。
// Java でいえば「スレッドのキューに積んだタスクが次のテスト開始までに必ず処理される」ことの確認に近い。

import { expect, it } from 'vitest';

// Pins the invariant established by test-setup.ts's beforeEach yield:
// between two tests the worker's event loop must turn far enough to drain
// pending macrotasks. Without that yield a fully synchronous file never
// reaches the timer phase between tests, the flag armed below never flips,
// and the same unbroken stall is what lets vitest's fixed 60s worker->main
// `onTaskUpdate` RPC timeout fire (see test-setup.ts).
//
// 日本語
// test-setup.ts の beforeEach が行う yield（イベントループに制御を返す処理）で成り立つ前提を固定する:
// 2 つのテストの間で、ワーカーのイベントループが保留中のマクロタスク（macrotask。setTimeout 等）を
// 処理しきるところまで回らなければならない。yield がないと、完全に同期的なテストファイルは
// テスト間でタイマーフェーズ（timer phase）に到達せず、下で仕掛けたフラグが切り替わらない。
// そして同じ「途切れない停止状態」こそが、vitest の固定 60 秒のワーカー→メイン間
// `onTaskUpdate` RPC タイムアウトを発火させる原因になる（test-setup.ts 参照）。
// 【補足】Node.js はシングルスレッドで、同期コードが走り続ける間は setTimeout のコールバックも
// ワーカーとメインスレッド間の通信も処理されない。そのため yield が無いとフラグは false のままになる。
let macrotaskRan = false;

it('arms a flag from a real macrotask callback', () => {
  setTimeout(() => {
    macrotaskRan = true;
  }, 0);
});

it('observes the event loop turned between tests', () => {
  expect(macrotaskRan).toBe(true);
});
