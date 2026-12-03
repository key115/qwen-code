/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { PathMutexRegistry } from './path-mutex-registry.js';

// 【補足】このファイルの役割: path-mutex-registry.ts の PathMutexRegistry（キー＝ファイルパスごとの
// 非同期ミューテックス）の単体テスト。特に「中断（AbortSignal によるキャンセル）」が絡んだときでも
// 排他が壊れないことを検証する。PathMutexRegistry は serve/server/fs-factory.ts や
// pr-watch-deps.ts などで同一ファイルへの並行書き込みを直列化するために使われるため、
// キャンセル時にロックが早く外れると、同じファイルへの書き込みが同時に走ってデータが壊れうる。
//
// 【補足】テスト共通のテクニック:
// - `let release!: () => void` + `new Promise(resolve => { release = resolve; })` で、
//   テスト側が好きなタイミングで解決できる Promise（手動で開け閉めできるゲート）を作る。
// - `await new Promise((resolve) => setImmediate(resolve))` はイベントループを 1 周進めて、
//   待機中のマイクロタスクを消化させる。その時点で後続処理が「まだ呼ばれていない」ことを確かめるのに使う。
// - vi.fn() はモック関数（Mockito の mock 相当）で、呼ばれたかどうかを検証するために使う。

describe('PathMutexRegistry cancellation', () => {
  // 【補足】シナリオ:
  //   1. first がロックを保持したまま（held が未解決）
  //   2. cancelled が待ち行列に並んだ後で abort される → AbortError で reject され、本体は実行されない
  //   3. その後 later が並んでも、first がまだ保持中なので later は実行されない
  //      （キャンセルされた待機者が抜けたことで、後続が順番を飛ばしてしまわないことの確認）
  //   4. first を解放すると later が実行される
  it('retires a cancelled waiter without letting later callers bypass the owner', async () => {
    const locks = new PathMutexRegistry();
    const controller = new AbortController();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = locks.runExclusive('target', () => held);
    const cancelledWork = vi.fn();
    const cancelled = locks.runExclusive(
      'target',
      cancelledWork,
      controller.signal,
    );
    controller.abort();
    await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' });
    const laterWork = vi.fn().mockResolvedValue('done');
    const later = locks.runExclusive('target', laterWork);
    await new Promise((resolve) => setImmediate(resolve));
    expect(laterWork).not.toHaveBeenCalled();
    expect(cancelledWork).not.toHaveBeenCalled();
    release();
    await first;
    await expect(later).resolves.toBe('done');
  });

  // 【補足】すでに abort 済みの signal（AbortSignal.abort() は最初から中断状態のシグナルを作る）を
  // 渡した場合は、コールバックを呼ばずに即 AbortError で reject されること、そしてその後の
  // 同じキーのロック取得が詰まらない（ロックが残留しない）ことを確認する。
  it('rejects an already aborted signal without calling the callback', async () => {
    const locks = new PathMutexRegistry();
    const callback = vi.fn();
    await expect(
      locks.runExclusive('target', callback, AbortSignal.abort()),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(callback).not.toHaveBeenCalled();
    await expect(
      locks.runExclusive('target', async () => 'next'),
    ).resolves.toBe('next');
  });

  // 【補足】すでに実行中（ロック保持中）の処理の signal が abort されても、その処理が実際に
  // 終わる（settle する）まではロックを保持し続けることを検証する。abort 時点でロックを
  // 手放すと、まだ書き込み中の処理と次の処理が同時に走ってしまうため。
  // entered/ready は「first の本体に入った」ことをテスト側が待つための合図。
  it('keeps ownership until running work settles after cancellation', async () => {
    const locks = new PathMutexRegistry();
    const controller = new AbortController();
    let release!: () => void;
    let entered!: () => void;
    const ready = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const first = locks.runExclusive(
      'target',
      async () => {
        entered();
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      },
      controller.signal,
    );
    await ready;
    controller.abort();
    const nextWork = vi.fn().mockResolvedValue(undefined);
    const next = locks.runExclusive('target', nextWork);
    await new Promise((resolve) => setImmediate(resolve));
    expect(nextWork).not.toHaveBeenCalled();
    release();
    await Promise.all([first, next]);
    expect(nextWork).toHaveBeenCalledOnce();
  });

  // 【補足】保持者の処理が例外で失敗してもロックが解放されること（finally での解放）と、
  // 別キー（'other'）は互いに干渉しないことを確認する。
  it('releases after a failed owner and permits unrelated keys', async () => {
    const locks = new PathMutexRegistry();
    const error = new Error('failed');
    await expect(
      locks.runExclusive('target', async () => {
        throw error;
      }),
    ).rejects.toBe(error);
    await expect(locks.runExclusive('target', async () => 1)).resolves.toBe(1);
    await expect(locks.runExclusive('other', async () => 2)).resolves.toBe(2);
  });
});
