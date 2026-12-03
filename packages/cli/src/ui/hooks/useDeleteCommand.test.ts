/**
 * @license
 * Copyright 2025 Qwen Code
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, it, expect, vi } from 'vitest';
import { useDeleteCommand } from './useDeleteCommand.js';
import type {
  Config,
  Logger,
  RemoveSessionsResult,
} from '@qwen-code/qwen-code-core';

// 【補足】このファイルの役割: /delete コマンド用フック useDeleteCommand（./useDeleteCommand.ts）の
// 単体テスト。このフックは AppContainer.tsx などから使われ、保存済みセッション（会話履歴）の
// 削除ダイアログの開閉と、実際の削除処理を提供する。
//   - handleDelete(id): 1 件削除（sessionService.removeSession）
//   - handleDeleteMany(ids): 複数件の一括削除（sessionService.removeSessions）
// 削除後には SessionDelete フック（ユーザー定義のフック）を発火し、↑キー履歴用のログからも
// そのセッションのプロンプトを消す。結果はトースト（addItem による履歴への INFO/ERROR 表示）で伝える。

// 【補足】テスト用の Config を作る。セッションサービス・フックシステム・デバッグロガーを
// vi.fn() のモックで用意し、それらも返すことで呼び出しの検証に使えるようにする。
// 引数で removeSessions などを渡せば、成功・一部失敗・例外などの挙動を差し替えられる。
function createConfig(opts: {
  currentSessionId: string;
  removeSessions?: (ids: string[]) => Promise<RemoveSessionsResult>;
  removeSession?: (id: string) => Promise<boolean>;
  fireSessionDeleteEvent?: (id: string) => Promise<unknown>;
}) {
  const sessionService = {
    removeSession: opts.removeSession ?? vi.fn().mockResolvedValue(true),
    removeSessions:
      opts.removeSessions ??
      vi.fn().mockResolvedValue({ removed: [], notFound: [], errors: [] }),
  };
  const hookSystem = {
    fireSessionDeleteEvent:
      opts.fireSessionDeleteEvent ?? vi.fn().mockResolvedValue(undefined),
  };
  const debugLogger = { warn: vi.fn() };
  return {
    config: {
      getSessionId: () => opts.currentSessionId,
      getSessionService: () => sessionService,
      getHookSystem: () => hookSystem,
      getDebugLogger: () => debugLogger,
    } as unknown as Config,
    sessionService,
    hookSystem,
    debugLogger,
  };
}

// 【補足】保留中の Promise のコールバック（マイクロタスク）を一通り実行させるための待機。
// setImmediate はイベントループの次の周回で実行されるので、それまでに then の処理が進む。
// handleDeleteMany は Promise を返さず内部で非同期処理を走らせるため、この待機が必要。
const flushAsync = () => new Promise((resolve) => setImmediate(resolve));

afterEach(() => {
  vi.clearAllMocks();
});

describe('useDeleteCommand', () => {
  it('opens and closes the dialog', () => {
    const { result } = renderHook(() => useDeleteCommand());

    expect(result.current.isDeleteDialogOpen).toBe(false);

    act(() => {
      result.current.openDeleteDialog();
    });
    expect(result.current.isDeleteDialogOpen).toBe(true);

    act(() => {
      result.current.closeDeleteDialog();
    });
    expect(result.current.isDeleteDialogOpen).toBe(false);
  });

  // 【補足】一括削除のテスト群。進捗トースト → 削除 → 結果トーストの流れ、現在のセッションの除外、
  // 失敗の報告形式、二重実行の防止（in-flight ガード）、SessionDelete フックの発火を検証する。
  describe('handleDeleteMany', () => {
    it('removes sessions and reports the count on success', async () => {
      const removeSessions = vi.fn().mockResolvedValue({
        removed: ['a', 'b'],
        notFound: [],
        errors: [],
      });
      const { config } = createConfig({
        currentSessionId: 'current',
        removeSessions,
      });
      const addItem = vi.fn();
      const { result } = renderHook(() =>
        useDeleteCommand({ config, addItem }),
      );

      act(() => {
        result.current.openDeleteDialog();
      });

      await act(async () => {
        result.current.handleDeleteMany(['a', 'b']);
        await flushAsync();
      });

      expect(removeSessions).toHaveBeenCalledWith(['a', 'b']);
      expect(result.current.isDeleteDialogOpen).toBe(false);
      // Read the last call — the progress toast occupies [0].
      // （最後の呼び出しを読む。[0] は進捗トーストが占めている）
      const [item] = addItem.mock.calls.at(-1) as [
        { type: string; text: string },
        number,
      ];
      expect(item.type).toBe('info');
      expect(item.text).toContain('2');
    });

    it('emits a progress toast before awaiting the batch', async () => {
      // Block removeSessions so we can observe the toast that lands
      // *before* it resolves — without this, a refactor that drops the
      // pre-await toast (or moves it after the await) would still look
      // green by reading the final addItem state.
      //
      // 日本語
      // removeSessions を止めて（解決させずに）おき、それが解決する「前」に出るトーストを
      // 観察できるようにする。これが無いと、await 前のトーストを消す（または await の後に移す）
      // リファクタリングをしても、最終的な addItem の状態だけを見るテストは成功してしまう。
      // 【補足】resolveRemove に Promise の resolve を取り出しておき、後でテストから手動で完了させる。
      let resolveRemove: (value: RemoveSessionsResult) => void = () => {};
      const removeSessions = vi.fn(
        () =>
          new Promise<RemoveSessionsResult>((resolve) => {
            resolveRemove = resolve;
          }),
      );
      const { config } = createConfig({
        currentSessionId: 'current',
        removeSessions,
      });
      const addItem = vi.fn();
      const { result } = renderHook(() =>
        useDeleteCommand({ config, addItem }),
      );

      await act(async () => {
        result.current.handleDeleteMany(['a', 'b', 'c']);
        await flushAsync();
      });

      // Progress toast must already be in place while the batch is in
      // flight, so a slow filesystem doesn't leave the user staring at
      // a closed dialog with no feedback.
      //
      // 日本語
      // 一括削除の実行中にはすでに進捗トーストが出ていなければならない。そうでないと、
      // ファイルシステムが遅い場合に、ユーザーは閉じたダイアログを前に何の反応もないまま待つことになる。
      expect(addItem).toHaveBeenCalledTimes(1);
      const [progress] = addItem.mock.calls[0] as [
        { type: string; text: string },
        number,
      ];
      expect(progress.type).toBe('info');
      expect(progress.text).toContain('3');

      await act(async () => {
        resolveRemove({ removed: ['a', 'b', 'c'], notFound: [], errors: [] });
        await flushAsync();
      });

      // Result toast lands on top of the progress toast.
      // （結果のトーストが進捗トーストの後に追加される）
      expect(addItem).toHaveBeenCalledTimes(2);
    });

    // 【補足】現在使用中のセッションは削除できない（自分自身の履歴ファイルを消してしまうため）。
    // 選択に含まれていても削除前に取り除かれることを確認する。
    it('strips the active session id before deleting', async () => {
      const removeSessions = vi.fn().mockResolvedValue({
        removed: ['a'],
        notFound: [],
        errors: [],
      });
      const { config } = createConfig({
        currentSessionId: 'current',
        removeSessions,
      });
      const addItem = vi.fn();
      const { result } = renderHook(() =>
        useDeleteCommand({ config, addItem }),
      );

      await act(async () => {
        result.current.handleDeleteMany(['a', 'current']);
        await flushAsync();
      });

      expect(removeSessions).toHaveBeenCalledWith(['a']);
    });

    it('surfaces an info toast when the active session is stripped', async () => {
      // Without this toast the progress message ("Deleting 1 session(s)...")
      // contradicts the input the user submitted (2 ids) and they're left
      // unsure whether the current session was just refused, retried, or
      // silently absorbed by the batch.
      //
      // 日本語
      // このトーストが無いと、進捗メッセージ（"Deleting 1 session(s)..."）がユーザーの入力
      // （2 件の id）と食い違い、現在のセッションが拒否されたのか、再試行されたのか、
      // 一括処理に黙って吸収されたのか分からなくなる。
      const removeSessions = vi.fn().mockResolvedValue({
        removed: ['a'],
        notFound: [],
        errors: [],
      });
      const { config } = createConfig({
        currentSessionId: 'current',
        removeSessions,
      });
      const addItem = vi.fn();
      const { result } = renderHook(() =>
        useDeleteCommand({ config, addItem }),
      );

      await act(async () => {
        result.current.handleDeleteMany(['a', 'current']);
        await flushAsync();
      });

      const texts = addItem.mock.calls.map(
        (c) => (c[0] as { text: string }).text,
      );
      expect(texts.some((t) => /current active session skipped/i.test(t))).toBe(
        true,
      );
    });

    it('shows an info message when only the current session was selected', async () => {
      const removeSessions = vi.fn();
      const { config } = createConfig({
        currentSessionId: 'current',
        removeSessions,
      });
      const addItem = vi.fn();
      const { result } = renderHook(() =>
        useDeleteCommand({ config, addItem }),
      );

      await act(async () => {
        result.current.handleDeleteMany(['current']);
        await flushAsync();
      });

      expect(removeSessions).not.toHaveBeenCalled();
      const [item] = addItem.mock.calls[0] as [
        { type: string; text: string },
        number,
      ];
      expect(item.type).toBe('info');
      expect(item.text).toContain('current active');
    });

    it('reports a partial failure with type=error and surfaces failing ids + reason', async () => {
      // Use long, distinguishable ids so we can assert they were truncated
      // to the 8-char prefix the toast is supposed to show.
      // （長くて区別しやすい id を使い、トーストに表示されるべき先頭 8 文字に切り詰められたことを確認できるようにする）
      const removeSessions = vi.fn().mockResolvedValue({
        removed: ['aaaaaaaa-removed'],
        notFound: ['bbbbbbbb-missing'],
        errors: [
          { sessionId: 'cccccccc-failed', error: new Error('disk full') },
        ],
      });
      const { config } = createConfig({
        currentSessionId: 'current',
        removeSessions,
      });
      const addItem = vi.fn();
      const { result } = renderHook(() =>
        useDeleteCommand({ config, addItem }),
      );

      await act(async () => {
        result.current.handleDeleteMany([
          'aaaaaaaa-removed',
          'bbbbbbbb-missing',
          'cccccccc-failed',
        ]);
        await flushAsync();
      });

      // First call is the "Deleting N session(s)..." progress toast;
      // the result toast lands afterwards.
      // （最初の呼び出しは "Deleting N session(s)..." の進捗トースト。結果のトーストはその後に来る）
      const [item] = addItem.mock.calls.at(-1) as [
        { type: string; text: string },
        number,
      ];
      // Partial failure must look distinct from a clean delete.
      // （一部失敗は、問題なく削除できた場合と見分けがつく表示でなければならない）
      expect(item.type).toBe('error');
      expect(item.text).toContain('1');
      expect(item.text).toContain('2');
      // Failing ids (truncated to 8 chars) must be visible so the user can
      // identify them.
      // （失敗した id（8 文字に切り詰め）が見えなければならない。ユーザーがどれか特定できるように）
      expect(item.text).toContain('bbbbbbbb');
      expect(item.text).toContain('cccccccc');
      // First underlying error message should be surfaced.
      // （根本原因となった最初のエラーメッセージを表示すべき）
      expect(item.text).toContain('disk full');
    });

    it('reports a full failure with type=error and surfaces failing ids + reason', async () => {
      const removeSessions = vi.fn().mockResolvedValue({
        removed: [],
        notFound: ['xxxxxxxx-missing'],
        errors: [
          {
            sessionId: 'yyyyyyyy-failed',
            error: new Error('permission denied'),
          },
        ],
      });
      const { config } = createConfig({
        currentSessionId: 'current',
        removeSessions,
      });
      const addItem = vi.fn();
      const { result } = renderHook(() =>
        useDeleteCommand({ config, addItem }),
      );

      await act(async () => {
        result.current.handleDeleteMany([
          'xxxxxxxx-missing',
          'yyyyyyyy-failed',
        ]);
        await flushAsync();
      });

      const [item] = addItem.mock.calls.at(-1) as [
        { type: string; text: string },
        number,
      ];
      expect(item.type).toBe('error');
      expect(item.text).toContain('Failed to delete');
      expect(item.text).toContain('2');
      expect(item.text).toContain('xxxxxxxx');
      expect(item.text).toContain('yyyyyyyy');
      expect(item.text).toContain('permission denied');
    });

    it('truncates failing-id list to 3 with overflow indicator', async () => {
      const removeSessions = vi.fn().mockResolvedValue({
        removed: ['ok'],
        notFound: ['n1', 'n2', 'n3', 'n4', 'n5'],
        errors: [],
      });
      const { config } = createConfig({
        currentSessionId: 'current',
        removeSessions,
      });
      const addItem = vi.fn();
      const { result } = renderHook(() =>
        useDeleteCommand({ config, addItem }),
      );

      await act(async () => {
        result.current.handleDeleteMany(['ok', 'n1', 'n2', 'n3', 'n4', 'n5']);
        await flushAsync();
      });

      const [item] = addItem.mock.calls.at(-1) as [
        { type: string; text: string },
        number,
      ];
      // Three samples shown, the rest collapsed into "+2 more".
      // （3 件だけ例示し、残りは "+2 more" にまとめる）
      expect(item.text).toContain('n1');
      expect(item.text).toContain('n2');
      expect(item.text).toContain('n3');
      expect(item.text).toContain('+2 more');
    });

    it('drops a re-entrant call while a batch is in flight and tells the user', async () => {
      // closeDeleteDialog() runs synchronously before removeSessions
      // resolves, so the user can re-open /delete and trigger a second
      // batch. Without the in-flight guard, two batches race on
      // potentially overlapping ids — guard must drop the second call
      // and explain why it was ignored.
      //
      // 日本語
      // closeDeleteDialog() は removeSessions が解決する前に同期的に実行されるので、ユーザーは
      // /delete を開き直して 2 回目の一括削除を起動できてしまう。実行中ガード（in-flight guard）
      // が無いと、重なりうる id に対して 2 つの一括処理が競合（race）する。ガードは 2 回目の
      // 呼び出しを破棄し、無視した理由を説明しなければならない。
      let resolveRemove: (value: RemoveSessionsResult) => void = () => {};
      const removeSessions = vi.fn(
        () =>
          new Promise<RemoveSessionsResult>((resolve) => {
            resolveRemove = resolve;
          }),
      );
      const { config } = createConfig({
        currentSessionId: 'current',
        removeSessions,
      });
      const addItem = vi.fn();
      const { result } = renderHook(() =>
        useDeleteCommand({ config, addItem }),
      );

      // Kick off the first batch — it stays pending on removeSessions.
      // （1 回目の一括削除を開始する。removeSessions が未解決のため保留状態のまま）
      await act(async () => {
        result.current.handleDeleteMany(['a']);
        await flushAsync();
      });
      expect(removeSessions).toHaveBeenCalledTimes(1);

      // Second invocation while the first is still in flight — must
      // be dropped with feedback, but no extra removeSessions call.
      // （1 回目が実行中のまま 2 回目を呼ぶ。通知付きで破棄され、removeSessions は追加で呼ばれないこと）
      await act(async () => {
        result.current.handleDeleteMany(['b']);
        await flushAsync();
      });
      expect(removeSessions).toHaveBeenCalledTimes(1);
      const [busyItem] = addItem.mock.calls.at(-1) as [
        { type: string; text: string },
        number,
      ];
      expect(busyItem.type).toBe('info');
      expect(busyItem.text).toContain('already in progress');

      // Resolve the first batch and verify the guard releases so a
      // subsequent /delete works normally.
      // （1 回目を完了させ、ガードが解除されて以降の /delete が通常どおり動くことを確認する）
      await act(async () => {
        resolveRemove({ removed: ['a'], notFound: [], errors: [] });
        await flushAsync();
      });
      await act(async () => {
        result.current.handleDeleteMany(['b']);
        await flushAsync();
      });
      expect(removeSessions).toHaveBeenCalledTimes(2);
      expect(removeSessions).toHaveBeenLastCalledWith(['b']);
    });

    // 【補足】一括削除の実行中は、1 件削除（handleDelete）も同じガードで止められること。
    it('blocks single-delete while a batch delete is in flight', async () => {
      let resolveRemove: (value: RemoveSessionsResult) => void = () => {};
      const removeSessions = vi.fn(
        () =>
          new Promise<RemoveSessionsResult>((resolve) => {
            resolveRemove = resolve;
          }),
      );
      const removeSession = vi.fn().mockResolvedValue(true);
      const { config } = createConfig({
        currentSessionId: 'current',
        removeSessions,
        removeSession,
      });
      const addItem = vi.fn();
      const { result } = renderHook(() =>
        useDeleteCommand({ config, addItem }),
      );

      await act(async () => {
        result.current.handleDeleteMany(['a']);
        await flushAsync();
      });

      await act(async () => {
        result.current.handleDelete('a');
        await flushAsync();
      });

      expect(removeSession).not.toHaveBeenCalled();
      const [busyItem] = addItem.mock.calls.at(-1) as [
        { type: string; text: string },
        number,
      ];
      expect(busyItem.type).toBe('info');
      expect(busyItem.text).toContain('already in progress');

      await act(async () => {
        resolveRemove({ removed: ['a'], notFound: [], errors: [] });
        await flushAsync();
      });
    });

    it('releases the in-flight guard even when only the current session was selected', async () => {
      // Early-return path (filtered.length === 0) must still release
      // the guard — otherwise the next /delete invocation gets dropped
      // for the rest of the session.
      //
      // 日本語
      // 早期 return の経路（filtered.length === 0、つまり現在のセッションしか選ばれていない場合）
      // でもガードを解除しなければならない。そうしないと、そのセッションの間ずっと、
      // 以降の /delete がすべて破棄されてしまう。
      const { config, sessionService } = createConfig({
        currentSessionId: 'current',
      });
      const addItem = vi.fn();
      const { result } = renderHook(() =>
        useDeleteCommand({ config, addItem }),
      );

      await act(async () => {
        result.current.handleDeleteMany(['current']);
        await flushAsync();
      });

      // Subsequent normal batch should go through.
      // （その後の通常の一括削除は実行されるべき）
      await act(async () => {
        result.current.handleDeleteMany(['x']);
        await flushAsync();
      });
      expect(sessionService.removeSessions).toHaveBeenCalledWith(['x']);
    });

    it('reports an error when the call throws and releases the in-flight guard', async () => {
      const removeSessions = vi
        .fn()
        .mockRejectedValueOnce(new Error('nope'))
        .mockResolvedValueOnce({ removed: ['b'], notFound: [], errors: [] });
      const { config } = createConfig({
        currentSessionId: 'current',
        removeSessions,
      });
      const addItem = vi.fn();
      const { result } = renderHook(() =>
        useDeleteCommand({ config, addItem }),
      );

      await act(async () => {
        result.current.handleDeleteMany(['a']);
        await flushAsync();
      });

      const [item] = addItem.mock.calls.at(-1) as [
        { type: string; text: string },
        number,
      ];
      expect(item.type).toBe('error');
      // The original error message must surface for diagnostics — bare
      // "Failed to delete sessions." would hide the root cause.
      // （診断のため元のエラーメッセージを表示しなければならない。"Failed to delete sessions." だけでは根本原因が隠れる）
      expect(item.text).toContain('nope');

      await act(async () => {
        result.current.handleDeleteMany(['b']);
        await flushAsync();
      });

      expect(removeSessions).toHaveBeenCalledTimes(2);
      expect(removeSessions).toHaveBeenLastCalledWith(['b']);
    });

    // 【補足】JavaScript では Error 以外の値（文字列など）も throw / reject できる。
    // その場合も値を文字列化してエラー表示に含めることを確認する。
    it('reports non-Error thrown values from batch deletion', async () => {
      const removeSessions = vi.fn().mockRejectedValueOnce('raw failure');
      const { config } = createConfig({
        currentSessionId: 'current',
        removeSessions,
      });
      const addItem = vi.fn();
      const { result } = renderHook(() =>
        useDeleteCommand({ config, addItem }),
      );

      await act(async () => {
        result.current.handleDeleteMany(['a']);
        await flushAsync();
      });

      const [item] = addItem.mock.calls.at(-1) as [
        { type: string; text: string },
        number,
      ];
      expect(item.type).toBe('error');
      expect(item.text).toContain('raw failure');
    });

    // 【補足】SessionDelete フックは実際に削除できたセッション（removed）にだけ、1 件ずつ発火する。
    // notFound（存在しなかった）には発火しない。
    it('fires once for each successfully deleted session', async () => {
      const { config, hookSystem } = createConfig({
        currentSessionId: 'current',
        removeSessions: vi.fn().mockResolvedValue({
          removed: ['a', 'b'],
          notFound: ['missing'],
          errors: [],
        }),
      });
      const { result } = renderHook(() =>
        useDeleteCommand({ config, addItem: vi.fn() }),
      );

      await act(async () => {
        result.current.handleDeleteMany(['a', 'b', 'missing']);
        await flushAsync();
      });

      expect(hookSystem.fireSessionDeleteEvent).toHaveBeenCalledTimes(2);
      expect(hookSystem.fireSessionDeleteEvent).toHaveBeenNthCalledWith(1, 'a');
      expect(hookSystem.fireSessionDeleteEvent).toHaveBeenNthCalledWith(2, 'b');
    });

    // 【補足】ユーザー定義フックが失敗しても削除自体は成功しているので、警告ログを出すだけで
    // ユーザーには成功トーストを表示する（フックの失敗で削除結果を誤報しない）。
    it('reports batch deletion success when SessionDelete hooks reject', async () => {
      const { config, debugLogger } = createConfig({
        currentSessionId: 'current',
        removeSessions: vi.fn().mockResolvedValue({
          removed: ['a', 'b'],
          notFound: [],
          errors: [],
        }),
        fireSessionDeleteEvent: vi.fn().mockRejectedValue(new Error('failed')),
      });
      const addItem = vi.fn();
      const { result } = renderHook(() =>
        useDeleteCommand({ config, addItem }),
      );

      await act(async () => {
        result.current.handleDeleteMany(['a', 'b']);
        await flushAsync();
      });

      expect(debugLogger.warn).toHaveBeenCalledTimes(2);
      expect(debugLogger.warn).toHaveBeenNthCalledWith(
        1,
        'SessionDelete hook failed for a: failed',
      );
      expect(debugLogger.warn).toHaveBeenNthCalledWith(
        2,
        'SessionDelete hook failed for b: failed',
      );
      const [item] = addItem.mock.calls.at(-1) as [
        { type: string; text: string },
        number,
      ];
      expect(item).toEqual({ type: 'info', text: 'Deleted 2 session(s).' });
    });
  });

  // 【補足】1 件削除のテスト群。主に SessionDelete フックの発火条件と、フック失敗時の扱いを検証する。
  describe('handleDelete', () => {
    it('fires after a successful deletion', async () => {
      const { config, hookSystem } = createConfig({
        currentSessionId: 'current',
        removeSession: vi.fn().mockResolvedValue(true),
      });
      const { result } = renderHook(() =>
        useDeleteCommand({ config, addItem: vi.fn() }),
      );

      await act(async () => {
        result.current.handleDelete('deleted-id');
        await flushAsync();
      });

      expect(hookSystem.fireSessionDeleteEvent).toHaveBeenCalledWith(
        'deleted-id',
      );
    });

    it('does not fire when the session was not removed', async () => {
      const { config, hookSystem } = createConfig({
        currentSessionId: 'current',
        removeSession: vi.fn().mockResolvedValue(false),
      });
      const { result } = renderHook(() =>
        useDeleteCommand({ config, addItem: vi.fn() }),
      );

      await act(async () => {
        result.current.handleDelete('missing-id');
        await flushAsync();
      });

      expect(hookSystem.fireSessionDeleteEvent).not.toHaveBeenCalled();
    });

    it('reports deletion success when the SessionDelete hook rejects', async () => {
      const { config, hookSystem, debugLogger } = createConfig({
        currentSessionId: 'current',
        fireSessionDeleteEvent: vi.fn().mockRejectedValue(new Error('failed')),
      });
      const addItem = vi.fn();
      const { result } = renderHook(() =>
        useDeleteCommand({ config, addItem }),
      );

      await act(async () => {
        result.current.handleDelete('deleted-id');
        await flushAsync();
      });

      expect(hookSystem.fireSessionDeleteEvent).toHaveBeenCalledWith(
        'deleted-id',
      );
      expect(debugLogger.warn).toHaveBeenCalledWith(
        'SessionDelete hook failed for deleted-id: failed',
      );
      expect(addItem).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'info',
          text: 'Session deleted successfully.',
        }),
        expect.any(Number),
      );
    });

    it('reports deletion success when the SessionDelete hook rejects with undefined', async () => {
      const { config, debugLogger } = createConfig({
        currentSessionId: 'current',
        fireSessionDeleteEvent: vi.fn().mockRejectedValue(undefined),
      });
      const addItem = vi.fn();
      const { result } = renderHook(() =>
        useDeleteCommand({ config, addItem }),
      );

      await act(async () => {
        result.current.handleDelete('deleted-id');
        await flushAsync();
      });

      expect(debugLogger.warn).toHaveBeenCalledWith(
        'SessionDelete hook failed for deleted-id: undefined',
      );
      expect(addItem).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'info',
          text: 'Session deleted successfully.',
        }),
        expect.any(Number),
      );
    });
  });

  describe('log-history purge', () => {
    // Issue #11762: deleting a session removed its transcript but left its
    // prompts in the project-shared `<tmp>/<project-hash>/logs.json`, so they
    // kept resurfacing in cross-session ↑-history.
    //
    // 日本語
    // Issue #11762: セッションを削除しても会話記録（transcript）は消えるが、そのプロンプトは
    // プロジェクト共有の `<tmp>/<project-hash>/logs.json` に残ったままだったため、
    // セッションをまたいだ ↑キー履歴に表示され続けていた。
    // 【補足】createLogger は removeSessionsMessages だけを持つ Logger のモックを作る。
    function createLogger() {
      const removeSessionsMessages = vi.fn().mockResolvedValue(true);
      return {
        logger: { removeSessionsMessages } as unknown as Logger,
        removeSessionsMessages,
      };
    }

    it('purges the deleted session from the log history', async () => {
      const { config } = createConfig({
        currentSessionId: 'current',
        removeSession: vi.fn().mockResolvedValue(true),
      });
      const { logger, removeSessionsMessages } = createLogger();
      const { result } = renderHook(() =>
        useDeleteCommand({ config, addItem: vi.fn(), logger }),
      );

      await act(async () => {
        result.current.handleDelete('deleted-id');
        await flushAsync();
      });

      expect(removeSessionsMessages).toHaveBeenCalledWith(['deleted-id']);
    });

    it('does not purge when the session was not removed', async () => {
      // Nothing was deleted, so its prompts must stay in ↑-history.
      // （何も削除されていないので、そのプロンプトは ↑キー履歴に残らなければならない）
      const { config } = createConfig({
        currentSessionId: 'current',
        removeSession: vi.fn().mockResolvedValue(false),
      });
      const { logger, removeSessionsMessages } = createLogger();
      const { result } = renderHook(() =>
        useDeleteCommand({ config, addItem: vi.fn(), logger }),
      );

      await act(async () => {
        result.current.handleDelete('missing-id');
        await flushAsync();
      });

      expect(removeSessionsMessages).not.toHaveBeenCalled();
    });

    it('purges exactly the sessions a batch delete removed', async () => {
      const removeSessions = vi.fn().mockResolvedValue({
        removed: ['a', 'b'],
        notFound: ['gone'],
        errors: [
          { sessionId: 'locked', error: new Error('permission denied') },
        ],
      });
      const { config } = createConfig({
        currentSessionId: 'current',
        removeSessions,
      });
      const { logger, removeSessionsMessages } = createLogger();
      const { result } = renderHook(() =>
        useDeleteCommand({ config, addItem: vi.fn(), logger }),
      );

      await act(async () => {
        result.current.handleDeleteMany(['a', 'b', 'gone', 'locked']);
        await flushAsync();
      });

      // One call for the whole batch, not one per id: `.flat()` alone cannot tell
      // `[['a'],['b']]` from `[['a','b']]`, so the count is what pins the shape.
      //
      // 日本語
      // 一括削除全体で 1 回の呼び出しであり、id ごとに 1 回ではない。`.flat()` だけでは
      // `[['a'],['b']]` と `[['a','b']]` を区別できないので、呼び出し回数で形を固定する。
      // 【補足】purge の対象は removed の 2 件だけで、notFound / errors のものは含まれない。
      expect(removeSessionsMessages).toHaveBeenCalledTimes(1);
      expect(removeSessionsMessages).toHaveBeenCalledWith(['a', 'b']);
    });

    it('still reports success when the purge rejects', async () => {
      // The purge is fire-and-forget; a failing one must not turn a
      // successful delete into an error toast or an unhandled rejection.
      //
      // 日本語
      // ログからの削除（purge）は投げっぱなし（fire-and-forget: 完了を待たない）。それが失敗しても、
      // 成功した削除をエラートーストに変えたり、未処理の reject（unhandled rejection）にしたりしてはならない。
      // 【補足】vi.spyOn(console, 'error') でエラー出力を捕捉し、テスト出力を汚さずに内容を検証する。
      const consoleError = vi
        .spyOn(console, 'error')
        .mockImplementation(() => {});
      const { config } = createConfig({
        currentSessionId: 'current',
        removeSession: vi.fn().mockResolvedValue(true),
      });
      const { logger, removeSessionsMessages } = createLogger();
      removeSessionsMessages.mockRejectedValue(new Error('disk full'));
      const addItem = vi.fn();
      const { result } = renderHook(() =>
        useDeleteCommand({ config, addItem, logger }),
      );

      await act(async () => {
        result.current.handleDelete('deleted-id');
        await flushAsync();
      });

      expect(addItem).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'info',
          text: 'Session deleted successfully.',
        }),
        expect.any(Number),
      );
      expect(consoleError).toHaveBeenCalledWith(
        'Failed to purge deleted sessions from log:',
        expect.objectContaining({ message: 'disk full' }),
      );
      consoleError.mockRestore();
    });

    // 【補足】logger が渡されていない場合は purge を行わず、それでも削除は正常に完了すること。
    it('is a no-op when no logger is wired up', async () => {
      const { config } = createConfig({
        currentSessionId: 'current',
        removeSession: vi.fn().mockResolvedValue(true),
      });
      const addItem = vi.fn();
      const { result } = renderHook(() =>
        useDeleteCommand({ config, addItem }),
      );

      await act(async () => {
        result.current.handleDelete('deleted-id');
        await flushAsync();
      });

      expect(addItem).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'info',
          text: 'Session deleted successfully.',
        }),
        expect.any(Number),
      );
    });
  });
});
