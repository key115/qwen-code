/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { setTimeout as realSetTimeout } from 'node:timers';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// 【補足】このファイルの役割: packages/cli/test-setup.ts の beforeEach が行う
// 「各テスト前に本物の setTimeout(0) を 1 回待ってイベントループを 1 周させる」仕組み自体を検証する。
// この仕組みが無いと、同期処理だけのテストが続く間はマクロタスク（setTimeout やワーカー RPC の
// 応答処理）が実行される機会がなく、応答が溜まったままになる。
// describe.each で偽タイマー（vi.useFakeTimers）無し/有りの 2 通りを実行し、
// テストが setTimeout を偽物に差し替えていても本物のタイマーで待てていることを確かめる。
describe.each([false, true])(
  'test-boundary yield (fake timers: %s)',
  (fake) => {
    let macrotaskRan = false;

    beforeAll(() => {
      if (fake) vi.useFakeTimers();
    });

    afterAll(() => {
      vi.useRealTimers();
    });

    // 【補足】1 つ目のテストは同期的に終わり、本物の setTimeout でマクロタスクを予約するだけ。
    // 2 つ目のテストの開始時点でそれが実行済みなら、テスト境界でイベントループが回った証拠になる。
    // （2 つのテストは宣言順に実行される前提。）
    it('queues a real macrotask from a synchronous test', () => {
      realSetTimeout(() => {
        macrotaskRan = true;
      }, 0);
    });

    it('drains the macrotask before the next synchronous test', () => {
      expect(macrotaskRan).toBe(true);
    });
  },
);
