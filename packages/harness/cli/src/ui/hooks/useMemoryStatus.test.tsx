/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act } from 'react';
import { renderHook } from '../../test-utils/render.js';
import { coreEvents, type Config } from '@qwen-code/core';
import { useMemoryStatus } from './useMemoryStatus.js';

// 【補足】このファイルの役割: useMemoryStatus.ts（AppContainer.tsx から呼ばれる）の単体テスト。
// 「メモリー」はここでは RAM ではなく、AGENTS.md / QWEN.md などのメモリーファイル
// （LLM に毎回渡すプロジェクト指示ファイル）のこと。フックは読み込んだファイル数と、
// 大きすぎるファイル・読み込み失敗ファイルに対する警告一覧を返す。
// 値は coreEvents の 'memory-changed' イベントを受けて更新される。

// 【補足】@qwen-code/core の coreEvents（アプリ全体で共有するイベントバス）だけを差し替えるモック。
// on() で登録されたハンドラーを Map に保存し、テスト専用の _trigger(event, payload) で
// 任意のイベントを同期的に発火できるようにしている。本物の EventEmitter を使わないことで、
// 他のテストとの干渉を避けつつ「イベントが来たらフックの状態が変わるか」を確認できる。
// _trigger は Config 型に存在しないため、呼び出し側は @ts-expect-error で型エラーを抑止している。
vi.mock('@qwen-code/core', async (importOriginal) => {
  const actual = await importOriginal();
  const handlers = new Map<string, (payload: unknown) => void>();
  return {
    ...(actual as Record<string, unknown>),
    coreEvents: {
      ...((actual as Record<string, unknown>)['coreEvents'] as Record<
        string,
        unknown
      >),
      on: vi.fn((event: string, handler: (payload: unknown) => void) => {
        handlers.set(event, handler);
      }),
      off: vi.fn((event: string) => {
        handlers.delete(event);
      }),
      _trigger: (event: string, payload: unknown) => {
        handlers.get(event)?.(payload);
      },
    },
  };
});

// 【補足】初期ファイル数だけを返す最小限の偽 Config。
function makeConfig(initialFileCount: number): Config {
  return {
    getMemoryMdFileCount: () => initialFileCount,
  } as unknown as Config;
}

describe('useMemoryStatus', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  // 【補足】初回描画時は Config からファイル数を読み、警告は空であること。
  it('initializes from config.getMemoryMdFileCount and starts with no warnings', async () => {
    const { result } = await renderHook(() => useMemoryStatus(makeConfig(3)));
    expect(result.current.memoryMdFileCount).toBe(3);
    expect(result.current.memoryWarnings).toEqual([]);
  });

  // 【補足】'memory-changed' イベントの fileCount が状態に反映されること。
  it('updates fileCount when MemoryChanged fires', async () => {
    const { result } = await renderHook(() => useMemoryStatus(makeConfig(0)));

    act(() => {
      // @ts-expect-error - test helper
      coreEvents._trigger('memory-changed', { fileCount: 7 });
    });

    expect(result.current.memoryMdFileCount).toBe(7);
  });

  // 【補足】巨大なメモリーファイルはコンテキストウィンドウ（LLM に渡せるトークン量）を圧迫するため警告する。
  // 警告 ID がファイルパス入りで一意になり、文字数が桁区切り（999,999）で表示されることを確認する。
  it('emits a high-priority warning for each large file', async () => {
    const { result } = await renderHook(() => useMemoryStatus(makeConfig(1)));

    act(() => {
      // @ts-expect-error - test helper
      coreEvents._trigger('memory-changed', {
        fileCount: 1,
        largeFiles: [{ path: '/proj/AGENTS.md', characterCount: 999_999 }],
      });
    });

    expect(result.current.memoryWarnings).toHaveLength(1);
    expect(result.current.memoryWarnings[0].id).toBe(
      'large-memory-/proj/AGENTS.md',
    );
    expect(result.current.memoryWarnings[0].message).toContain('Large');
    expect(result.current.memoryWarnings[0].message).toContain('999,999');
  });

  // 【補足】読み込みに失敗したファイル（例: 権限エラー EACCES）ごとに、エラー内容入りの警告が出ること。
  it('emits a warning per failed file, with the load error', async () => {
    const { result } = await renderHook(() => useMemoryStatus(makeConfig(1)));

    act(() => {
      // @ts-expect-error - test helper
      coreEvents._trigger('memory-changed', {
        fileCount: 1,
        failedFiles: [{ path: '/proj/AGENTS.md', error: 'EACCES' }],
      });
    });

    expect(result.current.memoryWarnings).toHaveLength(1);
    expect(result.current.memoryWarnings[0].id).toBe(
      'failed-memory-/proj/AGENTS.md',
    );
    expect(result.current.memoryWarnings[0].message).toContain('EACCES');
  });

  // 【補足】イベントのたびに警告リストを「置き換える」こと。追記だと、解消済みの警告が残り続けてしまう。
  it('replaces (not appends) warnings on each MemoryChanged', async () => {
    const { result } = await renderHook(() => useMemoryStatus(makeConfig(1)));

    act(() => {
      // @ts-expect-error - test helper
      coreEvents._trigger('memory-changed', {
        fileCount: 1,
        largeFiles: [{ path: '/proj/A.md', characterCount: 1 }],
      });
    });
    expect(result.current.memoryWarnings).toHaveLength(1);

    act(() => {
      // @ts-expect-error - test helper
      coreEvents._trigger('memory-changed', { fileCount: 1 });
    });
    expect(result.current.memoryWarnings).toEqual([]);
  });
});
