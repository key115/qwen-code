/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { vi } from 'vitest';
import type { CommandContext } from '../ui/commands/types.js';
import type { LoadedSettings } from '../config/settings.js';
import type { SessionStatsState } from '../ui/contexts/SessionContext.js';
import { ToolCallDecision } from '../ui/contexts/SessionContext.js';

// 【補足】このファイルの役割: スラッシュコマンド（/clear、/stats など）のテストで使う、
// CommandContext（コマンド実行時に渡される services・ui・session 等の文脈。定義は
// ../ui/commands/types.ts）のモックを作るファクトリ。全メソッドが vi.fn() で用意され、
// テストは必要な部分だけ上書き（override）して渡せる。
// 主な利用元: packages/cli/src/ui/commands/*.test.ts の多数のコマンドテスト。

// A utility type to make all properties of an object, and its nested objects, partial.
// オブジェクトのすべてのプロパティを、ネストしたオブジェクトも含めて省略可能（partial）にするユーティリティ型。
// 【補足】条件型（T extends object ? … : T）とマップ型（[P in keyof T]?:）を組み合わせ、再帰的に
// 全階層を「?」付きにする。TypeScript 標準の Partial<T> は 1 階層目だけなので、深い上書き用に自作している。
type DeepPartial<T> = T extends object
  ? {
      [P in keyof T]?: DeepPartial<T[P]>;
    }
  : T;

/**
 * Creates a deep, fully-typed mock of the CommandContext for use in tests.
 * All functions are pre-mocked with `vi.fn()`.
 *
 * @param overrides - A deep partial object to override any default mock values.
 * @returns A complete, mocked CommandContext object.
 *
 * 日本語
 * テスト用に、型の揃った深い（ネストまで完全な）CommandContext のモックを作る。
 * すべての関数はあらかじめ `vi.fn()` でモック化されている。
 * overrides: デフォルトのモック値を上書きするための、深く部分的（deep partial）なオブジェクト。
 * 戻り値: 完全にモック化された CommandContext オブジェクト。
 * 【補足】使用例: `createMockCommandContext({ services: { config: mockConfig } })` とすると
 * services.config だけ差し替わり、services.logger などは既定のモックのまま残る。
 */
export const createMockCommandContext = (
  overrides: DeepPartial<CommandContext> = {},
): CommandContext => {
  const defaultMocks: CommandContext = {
    executionMode: 'interactive',
    invocation: {
      raw: '',
      name: '',
      args: '',
    },
    services: {
      config: null,
      settings: {
        merged: {},
        setValue: vi.fn(),
        isTrusted: true,
      } as unknown as LoadedSettings,
      logger: {
        log: vi.fn(),
        logMessage: vi.fn(),
        saveCheckpoint: vi.fn(),
        loadCheckpoint: vi.fn().mockResolvedValue([]),
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      } as any, // Cast because Logger is a class. （Logger はクラスなので、プレーンオブジェクトを any にキャストしている）
    },
    ui: {
      history: [],
      addItem: vi.fn(),
      clear: vi.fn(),
      setDebugMessage: vi.fn(),
      pendingItem: null,
      setPendingItem: vi.fn(),
      btwItem: null,
      setBtwItem: vi.fn(),
      cancelBtw: vi.fn(),
      btwAbortControllerRef: { current: null },
      isIdleRef: { current: true },
      loadHistory: vi.fn(),
      refreshStatic: vi.fn(),
      toggleVimEnabled: vi.fn(),
      extensionsUpdateState: new Map(),
      setExtensionsUpdateState: vi.fn(),
      reloadCommands: vi.fn(),
      setSessionName: vi.fn(),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any,
    session: {
      sessionShellAllowlist: new Set<string>(),
      startNewSession: vi.fn(),
      stats: {
        sessionId: '',
        sessionStartTime: new Date(),
        lastPromptTokenCount: 0,
        metrics: {
          models: {},
          tools: {
            totalCalls: 0,
            totalSuccess: 0,
            totalFail: 0,
            totalDurationMs: 0,
            totalDecisions: {
              [ToolCallDecision.ACCEPT]: 0,
              [ToolCallDecision.REJECT]: 0,
              [ToolCallDecision.MODIFY]: 0,
              [ToolCallDecision.AUTO_ACCEPT]: 0,
            },
            byName: {},
          },
          files: { totalLinesAdded: 0, totalLinesRemoved: 0 },
          skills: {
            totalCalls: 0,
            totalSuccess: 0,
            totalFail: 0,
            byName: {},
          },
        },
        promptCount: 0,
        userPromptCount: 0,
      } as SessionStatsState,
    },
  };

  // 【補足】デフォルト値（target）に上書き値（source）を再帰的にマージした新しいオブジェクトを返す。
  // プレーンオブジェクト同士なら中へ潜ってマージし、それ以外（配列・Date・Map・関数など）は丸ごと置き換える。
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const merge = (target: any, source: any): any => {
    const output = { ...target };

    for (const key in source) {
      if (Object.prototype.hasOwnProperty.call(source, key)) {
        const sourceValue = source[key];
        const targetValue = output[key];

        if (
          // We only want to recursivlty merge plain objects
          // 再帰的にマージするのはプレーンオブジェクトだけにしたい
          // 【補足】toString が '[object Object]' になるのは {} リテラル等のプレーンオブジェクト。
          Object.prototype.toString.call(sourceValue) === '[object Object]' &&
          Object.prototype.toString.call(targetValue) === '[object Object]'
        ) {
          output[key] = merge(targetValue, sourceValue);
        } else {
          // If not, we do a direct assignment. This preserves Date objects and others.
          // そうでなければそのまま代入する。これにより Date オブジェクトなどが壊れずに保たれる。
          output[key] = sourceValue;
        }
      }
    }
    return output;
  };

  return merge(defaultMocks, overrides);
};
