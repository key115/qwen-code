/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act } from 'react';
import { renderHook } from '../../test-utils/render.js';
import { coreEvents } from '@qwen-code/core';
import { MessageType } from '../types.js';
import { useFeedbackEvents } from './useFeedbackEvents.js';

// 【補足】このファイルの役割: ./useFeedbackEvents.ts の単体テスト。
// useFeedbackEvents は ui/AppContainer.tsx から呼ばれ、core が発行する「ユーザー向けフィードバック」イベント
// （CoreEvent.UserFeedback、イベント名 'user-feedback'）を受け取り、深刻度（severity）に応じた種類の
// メッセージとして会話履歴（addItem）に追加するフック。core は UI に直接依存できないため、
// エラー・警告・情報の通知をこのイベント経由で UI に届けている。

// 【補足】@qwen-code/core を部分モックし、coreEvents を Map ベースの簡易イベントバスに差し替える。
//   - on/off: ハンドラーを Map に登録・削除するだけ
//   - drainBacklogs: マウント前に溜まったイベントの再送処理。ここでは呼ばれたかどうかだけを確認する
//   - _trigger: テスト専用。登録済みハンドラーを直接呼び出してイベント発火を再現する
// runLogger（デバッグログ出力）も warn を記録するだけのモックにしている。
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
      drainBacklogs: vi.fn(),
      _trigger: (event: string, payload: unknown) => {
        handlers.get(event)?.(payload);
      },
    },
    runLogger: { warn: vi.fn() },
  };
});

describe('useFeedbackEvents', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  // 【補足】マウント時に drainBacklogs() が呼ばれることを確認する。起動中（UI がまだ購読していない間）に
  // 発生したフィードバックを取りこぼさず、マウント後にまとめて受け取るための処理。
  it('drains backlog on mount', async () => {
    const addItem = vi.fn();
    await renderHook(() => useFeedbackEvents({ addItem }));
    expect(coreEvents.drainBacklogs).toHaveBeenCalled();
  });

  // 【補足】severity の error / warning / info が、それぞれ MessageType.ERROR / WARNING / INFO に対応付けられ、
  // 発火順のまま履歴に追加されることを確認する。
  it('routes UserFeedback severities to MessageType variants', async () => {
    const addItem = vi.fn();
    await renderHook(() => useFeedbackEvents({ addItem }));

    act(() => {
      // @ts-expect-error - test helper
      coreEvents._trigger('user-feedback', {
        severity: 'error',
        message: 'boom',
      });
      // @ts-expect-error - test helper
      coreEvents._trigger('user-feedback', {
        severity: 'warning',
        message: 'careful',
      });
      // @ts-expect-error - test helper
      coreEvents._trigger('user-feedback', {
        severity: 'info',
        message: 'fyi',
      });
    });

    expect(
      addItem.mock.calls.map((c) => (c[0] as { type: MessageType }).type),
    ).toEqual([MessageType.ERROR, MessageType.WARNING, MessageType.INFO]);
  });

  // 【補足】omitFromTranscript: true（画面表示のみで、保存される会話記録には残さない指示）が
  // 履歴アイテムにそのまま引き継がれることを確認する。
  it('preserves the instruction to omit feedback from the transcript', async () => {
    const addItem = vi.fn();
    await renderHook(() => useFeedbackEvents({ addItem }));

    act(() => {
      // @ts-expect-error - test helper
      coreEvents._trigger('user-feedback', {
        severity: 'info',
        message: 'display only',
        omitFromTranscript: true,
      });
    });

    expect(addItem).toHaveBeenCalledWith(
      {
        type: MessageType.INFO,
        text: 'display only',
        omitFromTranscript: true,
      },
      expect.any(Number),
    );
  });

  // 【補足】想定外の severity（'critical'）は黙って無視せず例外にすることを確認する。
  // 新しい深刻度が core 側に追加されたのに UI 側の対応漏れがある、という状態を早期に発見するため。
  it('throws on unknown severity', async () => {
    const addItem = vi.fn();
    await renderHook(() => useFeedbackEvents({ addItem }));

    expect(() =>
      act(() => {
        // @ts-expect-error - test helper
        coreEvents._trigger('user-feedback', {
          severity: 'critical',
          message: '?',
        });
      }),
    ).toThrow(/Unexpected severity/);
  });

  // 【補足】payload.error（Error オブジェクト）が付いている場合、画面にはメッセージだけ出しつつ、
  // スタックトレース等の詳細を runLogger.warn でデバッグログに残すことを確認する。
  // runLogger はモック済みなので、await import で同じモックインスタンスを取得して呼び出しを検査している。
  it('logs error details to runLogger when payload.error is present', async () => {
    const addItem = vi.fn();
    await renderHook(() => useFeedbackEvents({ addItem }));
    const { runLogger } = await import('@qwen-code/core');

    act(() => {
      // @ts-expect-error - test helper
      coreEvents._trigger('user-feedback', {
        severity: 'error',
        message: 'oops',
        error: new Error('detail'),
      });
    });

    expect(runLogger.warn).toHaveBeenCalledWith(
      expect.stringContaining('oops'),
      expect.any(Error),
    );
  });
});
