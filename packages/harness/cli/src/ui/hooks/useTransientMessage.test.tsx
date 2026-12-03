/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: useTransientMessage フック（useTransientMessage.ts）の単体テスト。
// 「一時メッセージ（transient message）」は、入力欄付近に数秒だけ出る警告・ヒント・成功通知のこと。
// アプリ内イベントバス appEvents（utils/events.js）に AppEvent.TransientMessage が送られるとフックが受け取り、
// 一定時間後に自動で消す。検証するのは既定の表示時間、個別の表示時間、id 指定での消去、古いタイマーとの競合の 4 点。
// result.current[0] は現在表示中のメッセージ（無ければ null）。
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook } from '../../test-utils/render.js';
import {
  appEvents,
  AppEvent,
  TransientMessageType,
} from '../../utils/events.js';
import { useTransientMessage } from './useTransientMessage.js';

describe('useTransientMessage', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // 【補足】イベントで届いたメッセージが表示され、フック引数で指定した既定時間（3 秒）経過後に消えることを確認する。
  it('shows event messages and clears them after the default duration', async () => {
    const { result, unmount } = await renderHook(() =>
      useTransientMessage(3_000),
    );

    act(() => {
      appEvents.emit(AppEvent.TransientMessage, {
        message: 'Temporary warning',
        type: TransientMessageType.Warning,
      });
    });
    expect(result.current[0]).toMatchObject({
      text: 'Temporary warning',
      type: TransientMessageType.Warning,
    });

    act(() => {
      vi.advanceTimersByTime(3_000);
    });
    expect(result.current[0]).toBeNull();
    unmount();
  });

  // 【補足】メッセージ側で durationMs（10 秒）を指定すると既定の 3 秒より優先され、
  // 3 秒後もまだ表示され、合計 10 秒で消えることを確認する。
  it('honors a message-specific duration', async () => {
    const { result, unmount } = await renderHook(() =>
      useTransientMessage(3_000),
    );

    act(() => {
      appEvents.emit(AppEvent.TransientMessage, {
        message: 'Long success',
        type: TransientMessageType.Success,
        durationMs: 10_000,
      });
      vi.advanceTimersByTime(3_000);
    });
    expect(result.current[0]?.text).toBe('Long success');

    act(() => {
      vi.advanceTimersByTime(7_000);
    });
    expect(result.current[0]).toBeNull();
    unmount();
  });

  // 【補足】id 付きで空メッセージを送ると「その id のメッセージを消す」合図になる。
  // 1. persist: true（自動では消えない）のクレジット切れ警告を表示する。
  // 2. 別 id（unrelated）の空メッセージでは消えない。
  // 3. 同じ id（credit-warning）の空メッセージで初めて消える。
  // 無関係な発信元が他人の警告を誤って消さないための仕様。
  it('clears only the active message with the matching id', async () => {
    const { result, unmount } = await renderHook(() =>
      useTransientMessage(3_000),
    );

    act(() => {
      appEvents.emit(AppEvent.TransientMessage, {
        id: 'credit-warning',
        message: 'Credits exhausted',
        type: TransientMessageType.Warning,
        persist: true,
      });
      appEvents.emit(AppEvent.TransientMessage, {
        id: 'unrelated',
        message: '',
        type: TransientMessageType.Warning,
      });
    });
    expect(result.current[0]?.text).toBe('Credits exhausted');

    act(() => {
      appEvents.emit(AppEvent.TransientMessage, {
        id: 'credit-warning',
        message: '',
        type: TransientMessageType.Warning,
      });
    });
    expect(result.current[0]).toBeNull();
    unmount();
  });

  // 【補足】1 秒で消えるメッセージの直後に別メッセージで置き換えた場合、最初のメッセージ用の古いタイマーが
  // 発火しても、新しいメッセージを消してはいけないことを確認する（タイマーの競合状態の防止）。
  it('does not let an older timer clear a replacement message', async () => {
    const { result, unmount } = await renderHook(() =>
      useTransientMessage(3_000),
    );

    act(() => {
      appEvents.emit(AppEvent.TransientMessage, {
        message: 'First',
        type: TransientMessageType.Hint,
        durationMs: 1_000,
      });
      appEvents.emit(AppEvent.TransientMessage, {
        message: 'Replacement',
        type: TransientMessageType.Success,
        persist: true,
      });
      vi.advanceTimersByTime(1_000);
    });

    expect(result.current[0]?.text).toBe('Replacement');
    unmount();
  });
});
