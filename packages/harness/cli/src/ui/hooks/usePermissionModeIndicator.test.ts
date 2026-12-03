/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';
import { renderHook } from '../../test-utils/render.js';
import { usePermissionModeIndicator } from './usePermissionModeIndicator.js';

import {
  Config,
  type PermissionMode,
  type Config as ActualConfigType,
} from '@qwen-code/core';

// 【補足】このファイルの役割: usePermissionModeIndicator.ts（AppContainer.tsx から呼ばれる）の単体テスト。
// このフックは現在の権限モード（PermissionMode: 'default' / 'acceptEdits' / 'yolo' / 'plan' など、
// ツール実行時にユーザー確認をどこまで省略するか）を Config から読み取り、画面のインジケーター表示に使う値を返す。
// 【注意: 実装との差異】下記のテストはすべて it.skip（スキップ）されており、現在は実行されない。

// 【補足】Config クラス自体を vi.fn() に差し替え、new Config() でモックインスタンスが返るようにする。
vi.mock('@qwen-code/core', async () => {
  const actualServerModule = await vi.importActual('@qwen-code/core');
  return {
    ...actualServerModule,
    Config: vi.fn(),
  };
});

// 【補足】モック Config インスタンスが持つメソッドの型。Mock<() => T> は「T を返すモック関数」の型。
interface MockConfigInstanceShape {
  getPermissionMode: Mock<() => PermissionMode>;
  setPermissionMode: Mock<(value: PermissionMode) => void>;
  isYoloModeDisabled: Mock<() => boolean>;
  isPlanEnabled: Mock<() => boolean>;
  isTrustedFolder: Mock<() => boolean>;
  getCoreTools: Mock<() => string[]>;
  getTargetDir: Mock<() => string>;
  getApiKey: Mock<() => string>;
  getModel: Mock<() => string>;
  getDebugMode: Mock<() => boolean>;
  getQuestion: Mock<() => string | undefined>;
  getUserAgent: Mock<() => string>;
  getUserMemory: Mock<() => string>;
  getMemoryMdFileCount: Mock<() => number>;
  getToolRegistry: Mock<() => { discoverTools: Mock<() => void> }>;
}

describe('usePermissionModeIndicator', () => {
  let mockConfigInstance: MockConfigInstanceShape;

  // 【補足】毎回 Config のモック実装を設定し直す。setPermissionMode を呼ぶと getPermissionMode の戻り値も
  // 変わるようにして、本物の Config に近い「設定→取得」の振る舞いを再現している。
  beforeEach(() => {
    vi.resetAllMocks();

    (
      Config as unknown as Mock<() => MockConfigInstanceShape>
    ).mockImplementation(() => {
      const instanceGetPermissionModeMock = vi
        .fn()
        .mockReturnValue('default' as PermissionMode);
      const instanceSetPermissionModeMock = vi.fn();

      const instance: MockConfigInstanceShape = {
        getPermissionMode: instanceGetPermissionModeMock as Mock<
          () => PermissionMode
        >,
        setPermissionMode: instanceSetPermissionModeMock as Mock<
          (value: PermissionMode) => void
        >,
        isYoloModeDisabled: vi.fn().mockReturnValue(false),
        isPlanEnabled: vi.fn().mockReturnValue(true),
        isTrustedFolder: vi.fn().mockReturnValue(true) as Mock<() => boolean>,
        getCoreTools: vi.fn().mockReturnValue([]) as Mock<() => string[]>,
        getTargetDir: vi.fn().mockReturnValue('.') as Mock<() => string>,
        getApiKey: vi.fn().mockReturnValue('test-api-key') as Mock<
          () => string
        >,
        getModel: vi.fn().mockReturnValue('test-model') as Mock<() => string>,
        getDebugMode: vi.fn().mockReturnValue(false) as Mock<() => boolean>,
        getQuestion: vi.fn().mockReturnValue(undefined) as Mock<
          () => string | undefined
        >,
        getUserAgent: vi.fn().mockReturnValue('test-user-agent') as Mock<
          () => string
        >,
        getUserMemory: vi.fn().mockReturnValue('') as Mock<() => string>,
        getMemoryMdFileCount: vi.fn().mockReturnValue(0) as Mock<() => number>,
        getToolRegistry: vi
          .fn()
          .mockReturnValue({ discoverTools: vi.fn() }) as Mock<
          () => { discoverTools: Mock<() => void> }
        >,
      };
      instanceSetPermissionModeMock.mockImplementation(
        (value: PermissionMode) => {
          instanceGetPermissionModeMock.mockReturnValue(value);
        },
      );
      return instance;
    });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    mockConfigInstance = new (Config as any)() as MockConfigInstanceShape;
  });

  // skip: 现存失败
  // （訳: スキップ理由 — 現状失敗しているため）
  it.skip('should initialize with acceptEdits if config.getPermissionMode returns acceptEdits', async () => {
    mockConfigInstance.getPermissionMode.mockReturnValue('acceptEdits');
    const { result } = await renderHook(() =>
      usePermissionModeIndicator({
        config: mockConfigInstance as unknown as ActualConfigType,
      }),
    );
    expect(result.current).toBe('acceptEdits');
    expect(mockConfigInstance.getPermissionMode).toHaveBeenCalledTimes(1);
  });

  // skip: 现存失败
  // （訳: スキップ理由 — 現状失敗しているため）
  it.skip('should initialize with default if config.getPermissionMode returns default', async () => {
    mockConfigInstance.getPermissionMode.mockReturnValue('default');
    const { result } = await renderHook(() =>
      usePermissionModeIndicator({
        config: mockConfigInstance as unknown as ActualConfigType,
      }),
    );
    expect(result.current).toBe('default');
    expect(mockConfigInstance.getPermissionMode).toHaveBeenCalledTimes(1);
  });

  // skip: 现存失败
  // （訳: スキップ理由 — 現状失敗しているため）
  it.skip('should initialize with bypassPermissions if config.getPermissionMode returns bypassPermissions', async () => {
    mockConfigInstance.getPermissionMode.mockReturnValue('yolo');
    const { result } = await renderHook(() =>
      usePermissionModeIndicator({
        config: mockConfigInstance as unknown as ActualConfigType,
      }),
    );
    expect(result.current).toBe('yolo');
    expect(mockConfigInstance.getPermissionMode).toHaveBeenCalledTimes(1);
  });

  // skip: 现存失败
  // （訳: スキップ理由 — 現状失敗しているため）
  it.skip('should update indicator when config value changes externally (useEffect dependency)', async () => {
    mockConfigInstance.getPermissionMode.mockReturnValue('default');
    const { result, rerender } = await renderHook(
      (props: { config: ActualConfigType }) =>
        usePermissionModeIndicator(props),
      {
        initialProps: {
          config: mockConfigInstance as unknown as ActualConfigType,
        },
      },
    );
    expect(result.current).toBe('default');

    mockConfigInstance.getPermissionMode.mockReturnValue('acceptEdits');

    rerender({
      config: mockConfigInstance as unknown as ActualConfigType,
    });
    expect(result.current).toBe('acceptEdits');
    expect(mockConfigInstance.getPermissionMode).toHaveBeenCalledTimes(3);
  });
});
