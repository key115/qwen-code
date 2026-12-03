/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: config/injectionService.ts の InjectionService のテスト。
// InjectionService は、エージェントの実行中にユーザーが追加で送った指示（user_steering、
// いわゆる「モデルステアリング」）を溜めておき、エージェントループが次のモデル呼び出しで
// 差し込めるようにする仕組み。config/config.ts のコンストラクタで
// `new InjectionService(() => this.isModelSteeringEnabled())` として生成される。
// コンストラクタ引数は「機能が有効か」を返す関数で、無効なら user_steering は捨てられる。

import { describe, it, expect, vi } from 'vitest';
import { InjectionService } from './injectionService.js';

describe('InjectionService', () => {
  it('is disabled by default and ignores user_steering injections', () => {
    const service = new InjectionService(() => false);
    service.addInjection('this hint should be ignored', 'user_steering');
    expect(service.getInjections()).toEqual([]);
    expect(service.getLatestInjectionIndex()).toBe(-1);
  });

  // 【補足】インデックスの仕組みを検証する。getLatestInjectionIndex() は最後の要素の位置（空なら -1）、
  // getInjectionsAfter(i) は位置 i より後ろの要素を返す。呼び出し側は「前回どこまで読んだか」を
  // 覚えておき、新しく追加された分だけを取り出せる。空白だけの指示は保存されない。
  it('stores trimmed injections and exposes them via indexing when enabled', () => {
    const service = new InjectionService(() => true);

    service.addInjection('  first hint  ', 'user_steering');
    service.addInjection('second hint', 'user_steering');
    service.addInjection('   ', 'user_steering');

    expect(service.getInjections()).toEqual(['first hint', 'second hint']);
    expect(service.getLatestInjectionIndex()).toBe(1);
    expect(service.getInjectionsAfter(-1)).toEqual([
      'first hint',
      'second hint',
    ]);
    expect(service.getInjectionsAfter(0)).toEqual(['second hint']);
    expect(service.getInjectionsAfter(1)).toEqual([]);
  });

  // 【補足】onInjection() で登録したリスナー（コールバック）が、追加時に (本文, 発生源) で呼ばれることを確認。
  // 実行中のエージェントループを起こして指示を反映させるのに使われる【推測】。
  it('notifies listeners when an injection is added', () => {
    const service = new InjectionService(() => true);
    const listener = vi.fn();
    service.onInjection(listener);

    service.addInjection('new hint', 'user_steering');

    expect(listener).toHaveBeenCalledWith('new hint', 'user_steering');
  });

  it('does NOT notify listeners after they are unregistered', () => {
    const service = new InjectionService(() => true);
    const listener = vi.fn();
    service.onInjection(listener);
    service.offInjection(listener);

    service.addInjection('ignored hint', 'user_steering');

    expect(listener).not.toHaveBeenCalled();
  });

  // 【補足】clear() で全削除し、インデックスも -1 に戻ることを確認（新しいセッション開始時などに使う【推測】）。
  it('should clear all injections', () => {
    const service = new InjectionService(() => true);
    service.addInjection('hint 1', 'user_steering');
    service.addInjection('hint 2', 'user_steering');
    expect(service.getInjections()).toHaveLength(2);

    service.clear();
    expect(service.getInjections()).toHaveLength(0);
    expect(service.getLatestInjectionIndex()).toBe(-1);
  });

  describe('source-specific behavior', () => {
    it('notifies listeners with source for user_steering', () => {
      const service = new InjectionService(() => true);
      const listener = vi.fn();
      service.onInjection(listener);

      service.addInjection('steering hint', 'user_steering');

      expect(listener).toHaveBeenCalledWith('steering hint', 'user_steering');
    });

    // 【補足】getInjections()/getInjectionsAfter() に発生源（source）を渡すと、その種類だけに絞り込めることを確認。
    it('filters injections by source when requested', () => {
      const service = new InjectionService(() => true);
      service.addInjection('hint', 'user_steering');
      service.addInjection('hint 2', 'user_steering');

      expect(service.getInjections('user_steering')).toEqual([
        'hint',
        'hint 2',
      ]);
      expect(service.getInjections()).toEqual(['hint', 'hint 2']);

      expect(service.getInjectionsAfter(0, 'user_steering')).toEqual([
        'hint 2',
      ]);
    });

    it('rejects user_steering when model steering is disabled', () => {
      const service = new InjectionService(() => false);
      const listener = vi.fn();
      service.onInjection(listener);

      service.addInjection('steering hint', 'user_steering');

      expect(listener).not.toHaveBeenCalled();
      expect(service.getInjections()).toEqual([]);
    });
  });
});
