/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: createChildAbortController（abort-utils.ts）の単体テスト。
// AbortController は Node.js / ブラウザ標準の「処理の中断」を伝える仕組み（Java の Future.cancel や
// Thread.interrupt に近い）。この関数は親の中断シグナル（AbortSignal）に連動する「子」コントローラーを作る:
// 親が中断されれば子も中断されるが、子だけを中断しても親や兄弟には影響しない。
// 例: ターン全体（親）が Esc で中断されたら実行中の全ツール（子）を止めたいが、1 つのツールだけ止めても
// 他のツールは続行したい、という場面で使う。呼び出し元: tool-executor/streaming/streaming-tool-executor.ts、codemode/scope.ts。
// cleanup() は親に登録したイベントリスナーを外す関数で、呼ばないと長寿命の親シグナルにリスナーが溜まりメモリリークになる。
import { describe, it, expect } from 'vitest';
import { createChildAbortController } from './abort-utils.js';

describe('createChildAbortController', () => {
  // 【補足】作成直後の子は中断されていないことを確認する。
  it('creates a child that is initially not aborted', () => {
    const parent = new AbortController();
    const { controller, cleanup } = createChildAbortController(parent.signal);
    expect(controller.signal.aborted).toBe(false);
    cleanup();
  });

  // 【補足】親の中断が子へ伝わり、中断理由（reason）も引き継がれることを確認する。
  it('aborts child when parent aborts', () => {
    const parent = new AbortController();
    const { controller } = createChildAbortController(parent.signal);

    parent.abort('test reason');
    expect(controller.signal.aborted).toBe(true);
    expect(controller.signal.reason).toBe('test reason');
  });

  // 【補足】子の中断は親へは伝わらない（一方向の伝播）ことを確認する。
  it('does not abort parent when child aborts', () => {
    const parent = new AbortController();
    const { controller } = createChildAbortController(parent.signal);

    controller.abort('child reason');
    expect(parent.signal.aborted).toBe(false);
    expect(controller.signal.aborted).toBe(true);
  });

  // 【補足】既に中断済みの親から子を作った場合、子は即座に中断状態になることを確認する（abort イベントは二度と発火しないため）。
  it('immediately aborts child if parent is already aborted', () => {
    const parent = new AbortController();
    parent.abort('pre-aborted');

    const { controller, cleanup } = createChildAbortController(parent.signal);
    expect(controller.signal.aborted).toBe(true);
    expect(controller.signal.reason).toBe('pre-aborted');
    cleanup();
  });

  // 【補足】cleanup() 後は親を中断しても子に伝わらないこと、つまりリスナーが確実に外れていることを確認する。
  it('cleanup removes the parent listener', () => {
    const parent = new AbortController();
    const { controller, cleanup } = createChildAbortController(parent.signal);

    cleanup();
    parent.abort('after cleanup');

    // Child should NOT be aborted since we cleaned up the listener
    // クリーンアップでリスナーを外したので、子は中断されていないはず
    expect(controller.signal.aborted).toBe(false);
  });

  // 【補足】同じ親から作った複数の子は、互いに独立して中断できることを確認する。
  it('multiple children are independently cancellable', () => {
    const parent = new AbortController();
    const child1 = createChildAbortController(parent.signal);
    const child2 = createChildAbortController(parent.signal);

    child1.controller.abort('only child1');
    expect(child1.controller.signal.aborted).toBe(true);
    expect(child2.controller.signal.aborted).toBe(false);
    expect(parent.signal.aborted).toBe(false);

    child2.cleanup();
  });

  // 【補足】親の中断はすべての子へ伝わることを確認する。
  it('parent abort propagates to all children', () => {
    const parent = new AbortController();
    const child1 = createChildAbortController(parent.signal);
    const child2 = createChildAbortController(parent.signal);

    parent.abort('parent done');
    expect(child1.controller.signal.aborted).toBe(true);
    expect(child2.controller.signal.aborted).toBe(true);
  });
});
