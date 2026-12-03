/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config, PromptSuggestionEvent } from '@qwen-code/qwen-code-core';

// 【補足】このファイルの役割: useFollowupSuggestions.tsx の useFollowupSuggestionsCLI（入力欄に次の入力候補を
// ゴースト表示し、Tab 等で確定できる機能のフック）のテレメトリ記録を検証するテスト。
// 特に「提案表示から最初のキー入力までの時間」（time_to_first_keystroke_ms）が、
// 実際に表示された提案（live）の確定時だけ記録され、フォールバック（fallback）確定時には付かないことを確認する。
//
// 【補足】logPromptSuggestion（テレメトリ送信関数）だけをモックに差し替え、送信されたイベント内容を検査する。
// vi.hoisted() で作るのは、巻き上げられる vi.mock() のファクトリから参照するため。
const { mockLogPromptSuggestion } = vi.hoisted(() => ({
  mockLogPromptSuggestion: vi.fn(),
}));

vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>();
  return {
    ...actual,
    logPromptSuggestion: mockLogPromptSuggestion,
  };
});

import { useFollowupSuggestionsCLI } from './useFollowupSuggestions.js';

// Mirror of SUGGESTION_DELAY_MS in core's followupState controller.
// コアの followupState コントローラーにある SUGGESTION_DELAY_MS と同じ値（提案をセットしてから表示されるまでの遅延）。
const SUGGESTION_DELAY_MS = 300;
const config = {} as Config;

// 【補足】記録されたイベントのうち outcome が 'accepted'（確定）のものを探して返す。
// logPromptSuggestion(config, event) の 2 番目の引数がイベントなので、分割代入 `[, event]` で取り出している。
function acceptedEvent(): PromptSuggestionEvent | undefined {
  const call = mockLogPromptSuggestion.mock.calls.find(
    ([, event]) => (event as PromptSuggestionEvent).outcome === 'accepted',
  );
  return call?.[1] as PromptSuggestionEvent | undefined;
}

describe('useFollowupSuggestionsCLI telemetry', () => {
  // 【補足】偽タイマー（fake timers）で時間を手動で進め、表示遅延や経過時間を決定的に再現する。
  beforeEach(() => {
    vi.useFakeTimers();
    mockLogPromptSuggestion.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('omits time_to_first_keystroke_ms on fallback accepts even with stale shown/keystroke refs', () => {
    const { result } = renderHook(() =>
      useFollowupSuggestionsCLI({ enabled: true, config }),
    );

    // Show a live suggestion so prevShownAtRef + firstKeystrokeAtRef get set
    // from this turn — exactly the stale state that would corrupt a later
    // fallback accept if the accept_source guard were missing.
    //
    // 日本語
    // ライブの提案を表示し、このターンで prevShownAtRef と firstKeystrokeAtRef が設定されるようにする。
    // これはまさに、accept_source のガードが無かった場合に後のフォールバック確定を壊してしまう「古い状態」である。
    act(() => {
      result.current.setSuggestion('run the tests');
      vi.advanceTimersByTime(SUGGESTION_DELAY_MS);
    });
    expect(result.current.state.isVisible).toBe(true);

    act(() => {
      vi.advanceTimersByTime(50);
      result.current.recordKeystroke();
    });

    // Drop the live suggestion and accept via fallback in the same tick, before
    // the ref-reset effect runs. accept_source is 'fallback' (no live
    // suggestion), so the keystroke delta must be suppressed.
    //
    // 日本語
    // ref をリセットする effect が走る前に、同じティック内でライブ提案を消してフォールバックで確定する。
    // accept_source は 'fallback'（ライブ提案なし）なので、キー入力までの時間差は記録してはならない。
    // 【補足】fallbackText は、提案が既に消えていても直前に見えていたテキストで確定するための引数。
    act(() => {
      result.current.setSuggestion(null);
      result.current.accept('tab', { fallbackText: 'run the tests' });
    });

    const event = acceptedEvent();
    expect(event).toBeDefined();
    expect(event?.accept_source).toBe('fallback');
    expect(event?.time_to_first_keystroke_ms).toBeUndefined();
  });

  // 【補足】通常のライブ確定では、表示から 50ms 後にキー入力 → time_to_first_keystroke_ms が 50 になることを確認する。
  it('includes time_to_first_keystroke_ms on live accepts', () => {
    const { result } = renderHook(() =>
      useFollowupSuggestionsCLI({ enabled: true, config }),
    );

    act(() => {
      result.current.setSuggestion('run the tests');
      vi.advanceTimersByTime(SUGGESTION_DELAY_MS);
    });

    act(() => {
      vi.advanceTimersByTime(50);
      result.current.recordKeystroke();
    });

    act(() => {
      result.current.accept('tab');
    });

    const event = acceptedEvent();
    expect(event).toBeDefined();
    expect(event?.accept_source).toBe('live');
    expect(event?.time_to_first_keystroke_ms).toBe(50);
  });
});
