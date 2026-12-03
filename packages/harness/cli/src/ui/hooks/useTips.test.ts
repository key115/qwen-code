/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: useTips フック（useTips.ts）の単体テスト。
// 起動画面のヘッダー（components/AppHeader.tsx）に出す「使い方のヒント（Tips）」を、
// 通算 10 回の起動まで表示し、それ以降は出さないようにする。表示回数は永続化ストアの 'tipsShown' に保存する。
// ポイント:
//   - 回数は「実際に表示された」ときに markShown() で数える（描画しただけでは数えない）。
//   - 1 回の起動（プロセス）では何回 markShown() しても、再マウントしても 1 回としか数えない。
// _clearTipsShownForTest は、モジュール内に保持している「この起動で計上済み」フラグをテスト用に戻す関数。
import {
  renderHookWithProviders,
  persistentStateMock,
} from '../../test-utils/render.js';
import { act } from 'react';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { useTips, _clearTipsShownForTest } from './useTips.js';

describe('useTips()', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Reset persisted data so impression counts don't leak between tests.
    // 表示回数がテスト間で持ち越されないよう、永続化データをリセットします。
    persistentStateMock.setData({});
    // The impression dedupe is module-scoped (survives remounts within a
    // launch), so it must be reset between tests or it leaks in file order.
    // 表示回数の重複チェックはモジュール単位で、起動中は再マウントしても保持されます。
    // テストを実行順序から独立させるため、テスト間でリセットします。
    _clearTipsShownForTest();
  });

  // 【補足】描画しただけでは回数を保存しないことを確認する。
  it('does not count an impression until markShown is called', async () => {
    const { result } = await renderHookWithProviders(() => useTips());

    expect(result.current.showTips).toBe(true);
    // Counting is deferred to markShown so a suppressed box doesn't burn it.
    // 表示されなかったボックスで回数を消費しないよう、計上は markShown が呼ばれるまで保留します。
    expect(persistentStateMock.set).not.toHaveBeenCalled();
  });

  // 【補足】保存値が無い（初回起動）状態で markShown すると 1 が保存されることを確認する。
  it('increments to 1 on markShown when state is undefined', async () => {
    const { result } = await renderHookWithProviders(() => useTips());

    expect(result.current.showTips).toBe(true);
    await act(async () => {
      result.current.markShown();
    });

    expect(persistentStateMock.set).toHaveBeenCalledWith('tipsShown', 1);
    expect(persistentStateMock.get('tipsShown')).toBe(1);
  });

  // 【補足】既存の回数（5）に 1 を足して保存すること、まだ上限前なので showTips が true であることを確認する。
  it('increments to 6 on markShown when state is 5', async () => {
    persistentStateMock.setData({ tipsShown: 5 });

    const { result } = await renderHookWithProviders(() => useTips());
    await act(async () => {
      result.current.markShown();
    });

    expect(result.current.showTips).toBe(true);
    expect(persistentStateMock.get('tipsShown')).toBe(6);
  });

  // 【補足】同じマウント内で markShown を 2 回呼んでも、保存は 1 回だけであることを確認する。
  it('counts at most one impression per launch', async () => {
    const { result } = await renderHookWithProviders(() => useTips());
    await act(async () => {
      result.current.markShown();
      result.current.markShown();
    });

    expect(persistentStateMock.set).toHaveBeenCalledTimes(1);
    expect(persistentStateMock.get('tipsShown')).toBe(1);
  });

  // 【補足】上限の 10 回に達したら showTips は false になり、markShown を呼ばれても回数を増やさないことを確認する。
  it('does not count once the budget is exhausted (state is 10)', async () => {
    persistentStateMock.setData({ tipsShown: 10 });

    const { result } = await renderHookWithProviders(() => useTips());
    await act(async () => {
      result.current.markShown();
    });

    expect(result.current.showTips).toBe(false);
    expect(persistentStateMock.set).not.toHaveBeenCalled();
    expect(persistentStateMock.get('tipsShown')).toBe(10);
  });

  it('counts at most one impression across separate mounts in one launch', async () => {
    // A remount within the same process (e.g. a conversationKey bump on
    // --resume) must NOT burn a second impression: the dedupe is module-scoped.
    // The persisted value is the robust signal here — renderHookWithProviders
    // clears the set spy's call history on each render, so a cross-mount
    // toHaveBeenCalledTimes count is unreliable.
    // 同じプロセス内で再マウントしても、2回目の表示として計上しないことを確認します。
    // たとえば --resume で conversationKey が更新される場合です。
    // 重複チェックはモジュール単位です。
    // renderHookWithProviders は描画ごとに set のスパイの呼び出し履歴を消去するので、マウントをまたぐ toHaveBeenCalledTimes ではなく永続化した値で確かめます。
    const first = await renderHookWithProviders(() => useTips());
    await act(async () => {
      first.result.current.markShown();
    });
    first.unmount();

    const second = await renderHookWithProviders(() => useTips());
    await act(async () => {
      second.result.current.markShown();
    });
    second.unmount();

    // Only the first mount counted; the second no-ops via the module flag.
    // 計上されるのは最初のマウントだけです。
    // 2回目はモジュール内のフラグにより何もしません。
    expect(persistentStateMock.get('tipsShown')).toBe(1);
  });

  // 【補足】テスト用リセット関数でフラグを戻すと、次のマウントが「別の起動」とみなされて計上されることを確認する。
  // beforeEach でこの関数を呼んでいるのが、テスト間の独立性を保つ前提になっているため、関数自体の動作も検証する。
  it('_clearTipsShownForTest restores per-test isolation', async () => {
    const first = await renderHookWithProviders(() => useTips());
    await act(async () => {
      first.result.current.markShown();
    });
    first.unmount();

    _clearTipsShownForTest();

    const second = await renderHookWithProviders(() => useTips());
    await act(async () => {
      second.result.current.markShown();
    });
    second.unmount();

    // After the reset the second launch counts again: 1 -> 2.
    // リセット後は2回目の起動分が計上され、1から2に増えます。
    expect(persistentStateMock.get('tipsShown')).toBe(2);
  });
});
