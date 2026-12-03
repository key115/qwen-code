/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook } from '../../test-utils/render.js';
import { useLogger } from './useLogger.js';
import {
  sessionId as globalSessionId,
  Logger,
  type Storage,
  type Config,
} from '@qwen-code/core';
import { ConfigContext } from '../contexts/ConfigContext.js';
import type React from 'react';

// 【補足】このファイルの役割: useLogger フック（./useLogger.ts）の単体テスト。
// useLogger は AppContainer.tsx から `useLogger(config.storage)` として呼ばれ、
// 会話履歴などを保存する Logger（@qwen-code/core）を生成・初期化して返す。
// ここでは「どのセッション ID で Logger を作るか」と
// 「初期化が完了するまでは null を返す」ことを検証する。

// 【補足】モックの Logger.initialize() が返す Promise の resolve 関数を保持する変数。
// テスト側から deferredInit.resolve() を呼ぶことで「初期化完了」のタイミングを
// 自由に制御できる（Java の CompletableFuture を手動で complete するイメージ）。
let deferredInit: { resolve: (val?: unknown) => void };

// Mock Logger
// Logger をモックに差し替えます。
// 【補足】vi.mock は Java の Mockito とは違い、モジュール（import 先）ごと差し替える。
// importOriginal で本物のモジュールを取り込み、Logger だけを偽物に上書きしている。
// 偽 Logger の initialize() は解決されない Promise を返し、resolve 関数を deferredInit に退避する。
vi.mock('@qwen-code/core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/core')>();
  return {
    ...actual,
    Logger: vi.fn().mockImplementation((id: string) => ({
      initialize: vi.fn().mockImplementation(
        () =>
          new Promise((resolve) => {
            deferredInit = { resolve };
          }),
      ),
      sessionId: id,
    })),
  };
});

describe('useLogger', () => {
  const mockStorage = {} as Storage;
  const mockConfig = {
    getSessionId: vi.fn().mockReturnValue('active-session-id'),
  } as unknown as Config;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  // 【補足】ConfigContext が無い（Provider で包まない）場合は、
  // core が持つグローバルな sessionId で Logger が作られることを確認する。
  // また初期化完了前は null、完了後に Logger が返ることも確認している。
  it('should initialize with the global sessionId by default', async () => {
    const { result } = await renderHook(() => useLogger(mockStorage));

    expect(result.current).toBeNull();

    await act(async () => {
      deferredInit.resolve();
    });

    expect(result.current).not.toBeNull();
    expect(Logger).toHaveBeenCalledWith(globalSessionId, mockStorage);
  });

  // 【補足】ConfigContext.Provider で Config を渡した場合は、
  // config.getSessionId() の値（セッション再開などで切り替わった現在の ID）が優先されることを確認する。
  // wrapper は renderHook がフックを描画するときに外側を包む React コンポーネント。
  it('should initialize with the active sessionId from ConfigContext when available', async () => {
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <ConfigContext.Provider value={mockConfig}>
        {children}
      </ConfigContext.Provider>
    );

    const { result } = await renderHook(() => useLogger(mockStorage), {
      wrapper,
    });

    expect(result.current).toBeNull();

    await act(async () => {
      deferredInit.resolve();
    });

    expect(result.current).not.toBeNull();
    expect(Logger).toHaveBeenCalledWith('active-session-id', mockStorage);
  });
});
