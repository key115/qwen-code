/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act } from 'react';
import { renderHook } from '../../test-utils/render.js';
import type { Config, InjectionSource } from '@qwen-code/core';
import { usePendingHints } from './usePendingHints.js';

// 【補足】このファイルの役割: usePendingHints.ts（AppContainer.tsx から呼ばれる）の単体テスト。
// モデルの応答中にユーザーが送った追加指示（'user_steering' のヒント）を InjectionService から受け取って溜め、
// consumePendingHints() で改行区切りにまとめて取り出す挙動を検証する。

// 【補足】テストから注入イベントを発火するための操作口。
// emit で登録済みリスナー全員に通知し、listenerCount でリスナーの登録・解除を確認できる。
interface FakeInjection {
  emit: (text: string, source: InjectionSource) => void;
  listenerCount: () => number;
}

// 【補足】本物の InjectionService の代わりに、Set でリスナーを管理する簡易版を持つ偽 Config を作る。
// 戻り値は分割代入（const { config, injection } = makeConfig()）で受け取る想定。
function makeConfig(): { config: Config; injection: FakeInjection } {
  const listeners = new Set<(text: string, source: InjectionSource) => void>();
  const injection = {
    emit: (text: string, source: InjectionSource) => {
      for (const l of listeners) l(text, source);
    },
    listenerCount: () => listeners.size,
  };
  const config = {
    injectionService: {
      onInjection: (l: (text: string, source: InjectionSource) => void) => {
        listeners.add(l);
      },
      offInjection: (l: (text: string, source: InjectionSource) => void) => {
        listeners.delete(l);
      },
    },
  } as unknown as Config;
  return { config, injection };
}

describe('usePendingHints', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('starts with zero hints and consume returns null', async () => {
    const { config } = makeConfig();
    const { result } = await renderHook(() => usePendingHints(config));
    expect(result.current.pendingHintCount).toBe(0);
    expect(result.current.consumePendingHints()).toBeNull();
  });

  it('buffers user_steering injections and exposes the count', async () => {
    const { config, injection } = makeConfig();
    const { result } = await renderHook(() => usePendingHints(config));

    act(() => {
      injection.emit('first', 'user_steering');
      injection.emit('second', 'user_steering');
    });

    expect(result.current.pendingHintCount).toBe(2);
  });

  // 【補足】バックグラウンド処理完了通知（background_completion）は別経路（messageQueueManager）で扱うため、
  // ここではカウントしないこと。
  it('ignores non-user_steering injections', async () => {
    const { config, injection } = makeConfig();
    const { result } = await renderHook(() => usePendingHints(config));

    act(() => {
      injection.emit('bg', 'background_completion' as InjectionSource);
    });

    expect(result.current.pendingHintCount).toBe(0);
  });

  // 【補足】取り出すと改行で連結した文字列が返り、バッファーは空になる（2 回目は null）こと。
  // let consumed を act の外で宣言しているのは、act のコールバック内で代入した値を後で検証するため。
  it('consume returns joined text and resets the buffer', async () => {
    const { config, injection } = makeConfig();
    const { result } = await renderHook(() => usePendingHints(config));

    act(() => {
      injection.emit('one', 'user_steering');
      injection.emit('two', 'user_steering');
    });

    let consumed: string | null = null;
    act(() => {
      consumed = result.current.consumePendingHints();
    });
    expect(consumed).toBe('one\ntwo');
    expect(result.current.pendingHintCount).toBe(0);
    expect(result.current.consumePendingHints()).toBeNull();
  });

  // 【補足】アンマウント時に offInjection でリスナーを解除すること（メモリリーク・解放済み state 更新の防止）。
  it('detaches the listener on unmount', async () => {
    const { config, injection } = makeConfig();
    const { unmount } = await renderHook(() => usePendingHints(config));
    expect(injection.listenerCount()).toBe(1);
    unmount();
    expect(injection.listenerCount()).toBe(0);
  });
});
