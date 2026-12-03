/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, useCallback } from 'react';
import { vi } from 'vitest';
import { render } from '../../test-utils/render.js';
import {
  useConsoleMessages,
  useErrorCount,
  initializeConsoleStore,
} from './useConsoleMessages.js';
import { coreEvents } from '@qwen-code/core';

// 【補足】このファイルの役割: ./useConsoleMessages.ts の単体テスト。
// useConsoleMessages.ts は、core が発行する console.log/console.error 相当のイベント（CoreEvent.ConsoleLog）を
// モジュール内のグローバルストアに溜め、React の useSyncExternalStore 経由で UI に渡す仕組み。
// 表示先は ui/components/DebugConsoleView.tsx（デバッグコンソール）や DetailedMessagesDisplay.tsx。
// ストアの特徴:
//   - 受信メッセージはキューに積み、50ms の setTimeout でまとめて反映する（大量ログで再描画が溢れないように）
//   - 直前と同じ type・content のメッセージは 1 件にまとめ、count を増やす
//   - type が 'error' のものは errorCount として別途数える（useErrorCount）
// そのためテストでは偽タイマー（vi.useFakeTimers）を使い、vi.runAllTimers() で 50ms のバッチ処理を即実行させる。

// 【補足】@qwen-code/core を部分的にモックする。importOriginal で本物を読み込んで展開（...actual）し、
// coreEvents だけを差し替える。差し替え版の on/off は Map にハンドラーを 1 つ登録・削除するだけの簡易実装で、
// テストから _trigger(イベント名, ペイロード) を呼ぶと登録済みハンドラーを直接実行できる。
// 本物の EventEmitter を使わないのは、テスト間でリスナーが残る影響を避け、発火を完全に制御するため。【推測】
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
      // Helper for testing to trigger the handlers
      // テストからハンドラーを起動する補助関数です。
      _trigger: (event: string, payload: unknown) => {
        handlers.get(event)?.(payload);
      },
    },
  };
});

describe('useConsoleMessages', () => {
  // 【補足】描画したテスト用コンポーネントのアンマウント関数を貯め、afterEach でまとめて片付ける。
  // beforeEach の initializeConsoleStore() はグローバルストアを空に戻してイベント購読をやり直すリセット関数で、
  // モジュールスコープの状態がテスト間で漏れないようにしている（Java の static フィールドを毎回初期化するイメージ）。
  let unmounts: Array<() => void> = [];

  beforeEach(() => {
    vi.useFakeTimers();
    initializeConsoleStore();
  });

  afterEach(() => {
    for (const unmount of unmounts) {
      try {
        unmount();
      } catch {
        // Ignore unmount errors
        // アンマウント時のエラーを無視します。
      }
    }
    unmounts = [];
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  // 【補足】useConsoleMessages() の戻り値に、テストからログを流し込む log/error 関数を加えたラッパーフック。
  // _trigger は上のモックで追加した非公開メソッドで型定義に無いため、@ts-expect-error で型エラーを抑えている。
  const useTestableConsoleMessages = () => {
    const consoleMessages = useConsoleMessages();
    const log = useCallback((content: string) => {
      // @ts-expect-error - internal testing helper
      coreEvents._trigger('console-log', { type: 'log', content });
    }, []);
    const error = useCallback((content: string) => {
      // @ts-expect-error - internal testing helper
      coreEvents._trigger('console-log', { type: 'error', content });
    }, []);
    const clearConsoleMessages = useCallback(() => {
      initializeConsoleStore();
    }, []);
    return {
      consoleMessages,
      log,
      error,
      clearConsoleMessages,
    };
  };

  // 【補足】フックはコンポーネント内でしか呼べないため、null を返すだけのコンポーネントで包んで描画する。
  // result.current を getter にしているのは、再描画のたびに最新の hookResult を読めるようにするため。
  const renderConsoleMessagesHook = async () => {
    let hookResult: ReturnType<typeof useTestableConsoleMessages> | undefined;
    function TestComponent() {
      hookResult = useTestableConsoleMessages();
      return null;
    }
    const { unmount } = await render(<TestComponent />);
    unmounts.push(unmount);
    return {
      result: {
        get current() {
          return hookResult!;
        },
      },
      unmount,
    };
  };

  // 【補足】初期状態ではメッセージが空であること。
  it('should initialize with an empty array of console messages', async () => {
    const { result } = await renderConsoleMessagesHook();
    expect(result.current.consoleMessages).toEqual([]);
  });

  // 【補足】ログ 1 件が、バッチ処理（vi.runAllTimers で即実行）後に count: 1 付きで追加されること。
  it('should add a new message when log is called', async () => {
    const { result } = await renderConsoleMessagesHook();

    act(() => {
      result.current.log('Test message');
      vi.runAllTimers();
    });

    expect(result.current.consoleMessages).toEqual([
      { type: 'log', content: 'Test message', count: 1 },
    ]);
  });

  // 【補足】同じ内容のログが連続したら 1 件に集約され count: 3 になること。
  // 同じログが大量に出てもコンソール表示が埋め尽くされないための仕様。
  it('should batch and count identical consecutive messages', async () => {
    const { result } = await renderConsoleMessagesHook();

    act(() => {
      result.current.log('Test message');
      result.current.log('Test message');
      result.current.log('Test message');
      vi.runAllTimers();
    });

    expect(result.current.consoleMessages).toEqual([
      { type: 'log', content: 'Test message', count: 3 },
    ]);
  });

  // 【補足】内容や type（log / error）が違うメッセージは集約せず、別々の行として順番どおり残ること。
  it('should not batch different messages', async () => {
    const { result } = await renderConsoleMessagesHook();

    act(() => {
      result.current.log('First message');
      result.current.error('Second message');
      vi.runAllTimers();
    });

    expect(result.current.consoleMessages).toEqual([
      { type: 'log', content: 'First message', count: 1 },
      { type: 'error', content: 'Second message', count: 1 },
    ]);
  });
});

// 【補足】useErrorCount は error 型のログ件数と、その件数を 0 に戻す clearErrorCount を返すフック。
// 画面のどこかに「エラー n 件」を出すための値で、ここではその増減を検証する。
describe('useErrorCount', () => {
  let unmounts: Array<() => void> = [];

  beforeEach(() => {
    vi.useFakeTimers();
    initializeConsoleStore();
  });

  afterEach(() => {
    for (const unmount of unmounts) {
      try {
        unmount();
      } catch {
        // Ignore unmount errors
        // アンマウント時のエラーを無視します。
      }
    }
    unmounts = [];
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const renderErrorCountHook = async () => {
    let hookResult: ReturnType<typeof useErrorCount>;
    function TestComponent() {
      hookResult = useErrorCount();
      return null;
    }
    const { unmount } = await render(<TestComponent />);
    unmounts.push(unmount);
    return {
      result: {
        get current() {
          return hookResult;
        },
      },
      unmount,
    };
  };

  it('should initialize with an error count of 0', async () => {
    const { result } = await renderErrorCountHook();
    expect(result.current.errorCount).toBe(0);
  });

  // 【補足】error 型のログで件数が 1 増えること。
  it('should increment error count when an error is logged', async () => {
    const { result } = await renderErrorCountHook();
    act(() => {
      // @ts-expect-error - internal testing helper
      coreEvents._trigger('console-log', { type: 'error', content: 'error' });
      vi.runAllTimers();
    });
    expect(result.current.errorCount).toBe(1);
  });

  // 【補足】log 型（通常ログ）では件数が増えないこと。
  it('should not increment error count for non-error logs', async () => {
    const { result } = await renderErrorCountHook();
    act(() => {
      // @ts-expect-error - internal testing helper
      coreEvents._trigger('console-log', { type: 'log', content: 'log' });
      vi.runAllTimers();
    });
    expect(result.current.errorCount).toBe(0);
  });

  // 【補足】clearErrorCount() で件数が 0 に戻ること（ユーザーがエラー表示を確認・消去した場面を想定）。
  it('should clear the error count', async () => {
    const { result } = await renderErrorCountHook();
    act(() => {
      // @ts-expect-error - internal testing helper
      coreEvents._trigger('console-log', { type: 'error', content: 'error' });
      vi.runAllTimers();
    });
    expect(result.current.errorCount).toBe(1);

    act(() => {
      result.current.clearErrorCount();
    });
    expect(result.current.errorCount).toBe(0);
  });
});
