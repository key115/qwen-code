/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: useStartupWarningHistory フック（useStartupWarningHistory.ts）の単体テスト。
// 起動時の警告（StartupWarning: 設定ミスやコンテキストファイル読み込み失敗など）を、会話履歴に WARNING として追加するフック。
// 優先度で扱いが異なる:
//   - High（重要）: マウント中は警告ごとに 1 回だけ毎セッション表示する。
//   - Low（任意の案内）: セッションをまたいで表示回数を永続化（startupWarningCounts）し、3 セッション表示したら出さない。
// persistentStateMock は、表示回数などを保存する永続化ストアをテスト用に置き換えたもの（test-utils/render.js）。
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { WarningPriority, type StartupWarning } from '@qwen-code/core';
import {
  persistentStateMock,
  renderHook,
} from '../../test-utils/render.js';
import { MessageType } from '../types.js';
import { useStartupWarningHistory } from './useStartupWarningHistory.js';

describe('useStartupWarningHistory', () => {
  // 【補足】永続化データとモックの呼び出し履歴をテストごとに初期化し、前のテストの表示回数が影響しないようにする。
  beforeEach(() => {
    persistentStateMock.reset();
    vi.clearAllMocks();
  });

  // 【補足】High の警告は履歴に追加される。さらに、同じ内容の新しい配列（[...warnings]）で再描画しても
  // 2 回目は追加されない（id で重複を判定している）ことを確認する。再描画のたびに同じ警告が並ぶのを防ぐため。
  it('adds each high-priority warning to history once per mount', async () => {
    const addItem = vi.fn(() => 1);
    const warnings: StartupWarning[] = [
      {
        id: 'high-1',
        message: 'Check the project configuration.',
        priority: WarningPriority.High,
      },
    ];

    const { rerender, waitUntilReady, unmount } = await renderHook<
      void,
      { currentWarnings: StartupWarning[] }
    >(
      ({ currentWarnings }) =>
        useStartupWarningHistory(currentWarnings, addItem),
      { initialProps: { currentWarnings: warnings } },
    );
    await waitUntilReady();

    expect(addItem).toHaveBeenCalledWith({
      type: MessageType.WARNING,
      text: 'Check the project configuration.',
    });

    rerender({ currentWarnings: [...warnings] });
    await waitUntilReady();
    expect(addItem).toHaveBeenCalledTimes(1);
    unmount();
  });

  // 【補足】Low の警告は、過去 2 回表示済みなら今回表示され、回数が 3 に増えて保存されることを確認する。
  // 保存時に既存の他キーを壊さず、該当 id の回数だけを更新することも含めて検証している。
  it('increments and preserves the low-priority cross-session limit', async () => {
    const addItem = vi.fn(() => 1);
    persistentStateMock.setData({
      startupWarningCounts: { 'low-1': 2 },
    });
    const warnings: StartupWarning[] = [
      {
        id: 'low-1',
        message: 'Optional setup is available.',
        priority: WarningPriority.Low,
      },
    ];

    const { waitUntilReady, unmount } = await renderHook(() =>
      useStartupWarningHistory(warnings, addItem),
    );
    await waitUntilReady();

    expect(addItem).toHaveBeenCalledTimes(1);
    expect(persistentStateMock.set).toHaveBeenCalledWith(
      'startupWarningCounts',
      { 'low-1': 3 },
    );
    unmount();
  });

  // 【補足】すでに 3 回表示済みの Low 警告は表示せず、回数の保存も行わないことを確認する（上限到達後は沈黙）。
  it('does not add low-priority warnings after three sessions', async () => {
    const addItem = vi.fn(() => 1);
    persistentStateMock.setData({
      startupWarningCounts: { 'low-1': 3 },
    });
    const warnings: StartupWarning[] = [
      {
        id: 'low-1',
        message: 'Optional setup is available.',
        priority: WarningPriority.Low,
      },
    ];

    const { waitUntilReady, unmount } = await renderHook(() =>
      useStartupWarningHistory(warnings, addItem),
    );
    await waitUntilReady();

    expect(addItem).not.toHaveBeenCalled();
    expect(persistentStateMock.set).not.toHaveBeenCalled();
    unmount();
  });

  // 【補足】初回描画時は警告が空で、後から非同期に届いた警告（例: メモリ/コンテキストファイルの読み込み失敗）も
  // 履歴に追加されることを確認する。起動処理は並行して進むため、警告が遅れて届くことがある。
  it('adds warnings that arrive after the initial render', async () => {
    const addItem = vi.fn(() => 1);
    const lateWarning: StartupWarning = {
      id: 'memory-warning',
      message: 'A context file could not be loaded.',
      priority: WarningPriority.High,
    };

    const { rerender, waitUntilReady, unmount } = await renderHook<
      void,
      { currentWarnings: StartupWarning[] }
    >(
      ({ currentWarnings }) =>
        useStartupWarningHistory(currentWarnings, addItem),
      { initialProps: { currentWarnings: [] as StartupWarning[] } },
    );
    await waitUntilReady();

    rerender({ currentWarnings: [lateWarning] });
    await waitUntilReady();
    expect(addItem).toHaveBeenCalledWith({
      type: MessageType.WARNING,
      text: lateWarning.message,
    });
    unmount();
  });
});
