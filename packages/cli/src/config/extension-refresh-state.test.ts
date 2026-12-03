/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ExtensionRefreshState } from './extension-refresh-state.js';
import { AppEvent } from '../utils/events.js';

// 【補足】このファイルの役割: extension-refresh-state.ts の ExtensionRefreshState の単体テスト。
// このクラスは「拡張機能を再読み込みする必要があるか」を管理し、2 種類のイベントを発行する:
//   - AppEvent.ExtensionRefreshNeeded: マニフェスト等が変わり、ユーザーに再読み込みを促す（stale）
//   - AppEvent.ExtensionContentChanged: 中身だけの変更で、自動で読み直せる（content）
// ファイル監視（extension-file-watcher.ts）が mark*() を呼び、UI（slashCommandProcessor.ts 等）が購読する。
// テストでは主に次を検証する: 通知の重複排除、CLI 自身の書き換え中の抑止（suppression）、
// 再読み込み中に届いた変更を完了後に改めて通知すること、再読み込み失敗時に状態を残すこと。
// 各テストは try/finally で off() し、リスナーを確実に外している。

describe('extension refresh state', () => {
  let refreshState: ExtensionRefreshState;

  beforeEach(() => {
    refreshState = new ExtensionRefreshState();
  });

  // 【補足】一度通知したら clearExtensionsChanged() されるまで再通知しない（戻り値 false）。
  // 変更のたびに同じ「再読み込みしてください」が UI に何度も出るのを防ぐ。
  it('deduplicates refresh notifications until cleared', () => {
    const listener = vi.fn();
    refreshState.on(AppEvent.ExtensionRefreshNeeded, listener);

    try {
      expect(
        refreshState.markExtensionsChanged('extension files changed'),
      ).toBe(true);
      expect(refreshState.needsExtensionRefresh()).toBe(true);
      expect(listener).toHaveBeenCalledWith('extension files changed');

      expect(
        refreshState.markExtensionsChanged('extension files changed again'),
      ).toBe(false);
      expect(listener).toHaveBeenCalledTimes(1);

      refreshState.clearExtensionsChanged();
      expect(refreshState.needsExtensionRefresh()).toBe(false);

      expect(
        refreshState.markExtensionsChanged('extension files changed again'),
      ).toBe(true);
      expect(listener).toHaveBeenCalledTimes(2);
    } finally {
      refreshState.off(AppEvent.ExtensionRefreshNeeded, listener);
    }
  });

  // 【補足】suppressNotifications() のコールバック内（CLI 自身が拡張をインストール/更新している最中）
  // に起きた変更は、stale・content どちらも通知しないことを確認する。
  it('suppresses watcher notifications during known mutations', async () => {
    const staleListener = vi.fn();
    const contentListener = vi.fn();
    refreshState.on(AppEvent.ExtensionRefreshNeeded, staleListener);
    refreshState.on(AppEvent.ExtensionContentChanged, contentListener);

    try {
      await refreshState.suppressNotifications(async () => {
        expect(
          refreshState.markExtensionsChanged('extension files changed'),
        ).toBe(false);
        expect(
          refreshState.markExtensionContentChanged('extension content changed'),
        ).toBe(false);
      });

      expect(refreshState.needsExtensionRefresh()).toBe(false);
      expect(staleListener).not.toHaveBeenCalled();
      expect(contentListener).not.toHaveBeenCalled();
    } finally {
      refreshState.off(AppEvent.ExtensionRefreshNeeded, staleListener);
      refreshState.off(AppEvent.ExtensionContentChanged, contentListener);
    }
  });

  // 【補足】抑止解除後もしばらく（SUPPRESS_AFTER_MS）抑止が続くが、再読み込み完了
  // （clearExtensionsChanged）でその猶予期間も打ち切られ、以降の変更は通知されることを確認。
  it('clears the post-mutation suppression window after reload', async () => {
    const listener = vi.fn();
    refreshState.on(AppEvent.ExtensionRefreshNeeded, listener);

    try {
      await refreshState.suppressNotifications(async () => {});
      expect(refreshState.markExtensionsChanged('during suppress window')).toBe(
        false,
      );

      refreshState.clearExtensionsChanged();

      expect(refreshState.markExtensionsChanged('after reload')).toBe(true);
      expect(listener).toHaveBeenCalledWith('after reload');
    } finally {
      refreshState.off(AppEvent.ExtensionRefreshNeeded, listener);
    }
  });

  // 【補足】再読み込み中に届いた変更はその場では通知せず、完了時に
  // 'extension files changed during reload' として改めて通知し、再読み込み待ちに戻す。
  // これがないと、再読み込み中の変更が取りこぼされ古い状態のまま動き続ける。
  it('preserves stale state for changes that arrive during reload', () => {
    const listener = vi.fn();
    refreshState.on(AppEvent.ExtensionRefreshNeeded, listener);

    try {
      expect(refreshState.markExtensionsChanged('before reload')).toBe(true);
      refreshState.notifyExtensionsReloadStarted();

      expect(refreshState.markExtensionsChanged('during reload')).toBe(false);
      refreshState.clearExtensionsChanged();

      expect(refreshState.needsExtensionRefresh()).toBe(true);
      expect(listener).toHaveBeenCalledTimes(2);
      expect(listener).toHaveBeenLastCalledWith(
        'extension files changed during reload',
      );

      refreshState.clearExtensionsChanged();
      expect(refreshState.needsExtensionRefresh()).toBe(false);
    } finally {
      refreshState.off(AppEvent.ExtensionRefreshNeeded, listener);
    }
  });

  // 【補足】content 変更も再読み込み中は保留し、完了時に 1 回だけ ContentChanged を発行する。
  it('defers content changes that arrive during reload', () => {
    const contentListener = vi.fn();
    refreshState.on(AppEvent.ExtensionContentChanged, contentListener);

    try {
      refreshState.notifyExtensionsReloadStarted();

      expect(
        refreshState.markExtensionContentChanged(
          'content changed during reload',
        ),
      ).toBe(false);
      expect(contentListener).not.toHaveBeenCalled();

      refreshState.clearExtensionsChanged();

      expect(refreshState.needsExtensionRefresh()).toBe(false);
      expect(contentListener).toHaveBeenCalledOnce();
      expect(contentListener).toHaveBeenCalledWith(
        'extension content files changed during reload',
      );
    } finally {
      refreshState.off(AppEvent.ExtensionContentChanged, contentListener);
    }
  });

  // 【補足】再読み込み中に content と stale の両方が起きたら、より強い stale 通知だけを出す
  // （ユーザー操作による完全な再読み込みで content の変更も反映されるため）。
  it('lets stale changes during reload take priority over content changes', () => {
    const staleListener = vi.fn();
    const contentListener = vi.fn();
    refreshState.on(AppEvent.ExtensionRefreshNeeded, staleListener);
    refreshState.on(AppEvent.ExtensionContentChanged, contentListener);

    try {
      refreshState.notifyExtensionsReloadStarted();

      expect(refreshState.markExtensionContentChanged('content changed')).toBe(
        false,
      );
      expect(refreshState.markExtensionsChanged('manifest changed')).toBe(
        false,
      );
      refreshState.clearExtensionsChanged();

      expect(refreshState.needsExtensionRefresh()).toBe(true);
      expect(staleListener).toHaveBeenCalledOnce();
      expect(staleListener).toHaveBeenCalledWith(
        'extension files changed during reload',
      );
      expect(contentListener).not.toHaveBeenCalled();
    } finally {
      refreshState.off(AppEvent.ExtensionRefreshNeeded, staleListener);
      refreshState.off(AppEvent.ExtensionContentChanged, contentListener);
    }
  });

  // 【補足】既に再読み込み待ちなら、content 変更の自動読み直しは行わない（完全な再読み込みに含まれる）。
  it('does not emit content changes while stale refresh is needed', () => {
    const contentListener = vi.fn();
    refreshState.on(AppEvent.ExtensionContentChanged, contentListener);

    try {
      expect(refreshState.markExtensionsChanged('manifest changed')).toBe(true);
      expect(refreshState.markExtensionContentChanged('content changed')).toBe(
        false,
      );
      expect(contentListener).not.toHaveBeenCalled();
    } finally {
      refreshState.off(AppEvent.ExtensionContentChanged, contentListener);
    }
  });

  // 【補足】再読み込みが失敗したら、ExtensionsReloaded（再読み込み終了）は発行しつつ、
  // 再読み込み待ちの状態を維持し、失敗理由付きで stale 通知を出す（ユーザーが再試行できるように）。
  it('keeps refresh needed when reload fails', () => {
    const staleListener = vi.fn();
    const reloadedListener = vi.fn();
    refreshState.on(AppEvent.ExtensionRefreshNeeded, staleListener);
    refreshState.on(AppEvent.ExtensionsReloaded, reloadedListener);

    try {
      refreshState.notifyExtensionsReloadStarted();
      refreshState.markExtensionsReloadFailed('reload failed');

      expect(refreshState.needsExtensionRefresh()).toBe(true);
      expect(reloadedListener).toHaveBeenCalledOnce();
      expect(staleListener).toHaveBeenCalledWith('reload failed');
    } finally {
      refreshState.off(AppEvent.ExtensionRefreshNeeded, staleListener);
      refreshState.off(AppEvent.ExtensionsReloaded, reloadedListener);
    }
  });

  // 【補足】再読み込み中に変更が届き、その後失敗した場合でも、その変更情報は失われず、
  // 次の clearExtensionsChanged() で 'during reload' 通知として再度出ることを確認する。
  it('preserves changes that arrive before a reload failure', () => {
    const staleListener = vi.fn();
    const contentListener = vi.fn();
    refreshState.on(AppEvent.ExtensionRefreshNeeded, staleListener);
    refreshState.on(AppEvent.ExtensionContentChanged, contentListener);

    try {
      refreshState.notifyExtensionsReloadStarted();
      expect(refreshState.isReloadInProgress()).toBe(true);
      expect(refreshState.markExtensionContentChanged('content changed')).toBe(
        false,
      );
      expect(refreshState.markExtensionsChanged('manifest changed')).toBe(
        false,
      );

      refreshState.markExtensionsReloadFailed('reload failed');
      expect(refreshState.isReloadInProgress()).toBe(false);
      expect(refreshState.needsExtensionRefresh()).toBe(true);
      expect(staleListener).toHaveBeenCalledWith('reload failed');

      refreshState.clearExtensionsChanged();
      expect(refreshState.needsExtensionRefresh()).toBe(true);
      expect(staleListener).toHaveBeenCalledWith(
        'extension files changed during reload',
      );
      expect(contentListener).not.toHaveBeenCalled();
    } finally {
      refreshState.off(AppEvent.ExtensionRefreshNeeded, staleListener);
      refreshState.off(AppEvent.ExtensionContentChanged, contentListener);
    }
  });

  // 【補足】beginSuppression() は入れ子にできる（参照カウント方式）。全部の終了関数が呼ばれた
  // ときに 1 回だけ onSettle が呼ばれ、同じ終了関数を二重に呼んでも再度は呼ばれない（冪等）。
  it('settles only after all overlapping suppressions end', () => {
    const onSettle = vi.fn();
    const endFirst = refreshState.beginSuppression(onSettle);
    const endSecond = refreshState.beginSuppression(onSettle);

    endFirst();
    expect(onSettle).not.toHaveBeenCalled();

    endSecond();
    expect(onSettle).toHaveBeenCalledOnce();

    endSecond();
    expect(onSettle).toHaveBeenCalledOnce();
  });

  // 【補足】it.each は同じテストを引数違いで複数回実行する（JUnit の @ParameterizedTest 相当）。
  // notifyExtensionsReloadStarted() は再読み込みごとの番号（revision）を返す。
  // 古い再読み込み（old）が成功/失敗で終わっても、後から始まった再読み込み（current）が
  // 実行中のまま扱われること、また終わった後に古い revision で clear しても新しい変更の
  // 再読み込み待ち状態が消されないことを検証する（並行する再読み込みの競合対策）。
  it.each(['success', 'failure'] as const)(
    'keeps a successor reload active after an earlier %s',
    (outcome) => {
      const needed = vi.fn();
      refreshState.on(AppEvent.ExtensionRefreshNeeded, needed);
      const old = refreshState.notifyExtensionsReloadStarted();
      const current = refreshState.notifyExtensionsReloadStarted();
      if (outcome === 'success') refreshState.clearExtensionsChanged(old);
      else refreshState.markExtensionsReloadFailed('old failure', old);
      expect(refreshState.isReloadInProgress()).toBe(true);
      expect(needed).not.toHaveBeenCalled();
      refreshState.clearExtensionsChanged(current);
      expect(refreshState.isReloadInProgress()).toBe(false);
      expect(refreshState.markExtensionsChanged('new change')).toBe(true);
      refreshState.clearExtensionsChanged(old);
      expect(refreshState.needsExtensionRefresh()).toBe(true);
      expect(needed).toHaveBeenCalledExactlyOnceWith('new change');
    },
  );
});
