/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import type { WorktreeSession } from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';
import { useWorktreeSession } from './useWorktreeSession.js';

// 【補足】このファイルの役割: useWorktreeSession（useWorktreeSession.ts）の単体テスト。
// このフックは AppContainer.tsx などから呼ばれ、`<chatsDir>/<sessionId>.worktree.json`（サイドカー
// ファイル）をディレクトリ監視（fs.watch）して、現在のセッションが git worktree 上で動作中かを返す。
// 主眼は「セッションの所有権（ownership）」: /resume などで sessionId が切り替わったとき、
// 前セッションの値・遅れて届いた読み込み結果・古いウォッチャーが新セッションに混ざらないことを検証する。
// ファイル読み取り・mkdir・fs.watch はすべてモックで、Promise の解決タイミングをテスト側で制御する。

// 【補足】モック関数の置き場。vi.hoisted() により vi.mock() のファクトリ（ファイル先頭へ巻き上げられる）から
// 参照できる。read: サイドカー読み取り、mkdir: 監視対象ディレクトリ作成、watch: fs.watch の代替。

const mocks = vi.hoisted(() => ({
  read: vi.fn<(path: string) => Promise<WorktreeSession | null>>(),
  mkdir: vi.fn(),
  watch: vi.fn(),
}));
vi.mock('@qwen-code/qwen-code-core/services/worktreeSessionService.js', () => ({
  readWorktreeSession: mocks.read,
}));
vi.mock('node:fs', () => ({ default: { watch: mocks.watch } }));
vi.mock('node:fs/promises', () => ({ default: { mkdir: mocks.mkdir } }));

// 【補足】読み取り結果として返す典型的な worktree 情報（作業ツリーのパス・ブランチ・元の場所など）。
const worktree: WorktreeSession = {
  slug: 'one',
  worktreePath: '/repo/.worktrees/one',
  worktreeBranch: 'worktree/one',
  originalCwd: '/repo',
  originalBranch: 'main',
  originalHeadCommit: 'a'.repeat(40),
};

describe('useWorktreeSession session ownership', () => {
  let sessionId: string;
  let config: Config;
  let watchers: Array<{
    notify: (event: string, file: string | null) => void;
    close: ReturnType<typeof vi.fn>;
  }>;
  // 【補足】各テスト前の共通準備:
  // - config はセッション ID とサイドカーのパス計算だけを持つ最小モック。sessionId 変数を書き換えると
  //   getSessionId() の戻り値が変わり、セッション切り替えを再現できる。
  // - watch のモックは呼ばれるたびに { notify, close } を watchers 配列に積む。notify を呼べば
  //   ファイル変更イベントを手動で発火でき、close が呼ばれたかで監視の後始末を確認できる。
  beforeEach(() => {
    vi.clearAllMocks();
    sessionId = 'first';
    config = {
      getSessionId: () => sessionId,
      getSessionService: () => ({
        getWorktreeSessionPath: (id: string) => `/sessions/${id}.worktree.json`,
      }),
      getShellExecutionSandbox: () => undefined,
    } as unknown as Config;
    watchers = [];
    mocks.mkdir.mockResolvedValue(undefined);
    mocks.read.mockResolvedValue(worktree);
    mocks.watch.mockImplementation((_path, notify) => {
      const watcher = { notify, close: vi.fn() };
      watchers.push(watcher);
      return watcher;
    });
  });

  // 【補足】セッション切り替え時の一連の流れを検証する:
  // 1. 最初のセッションで値を読み込み、ウォッチャーを 1 つ作る
  // 2. sessionId を 'second' に変えて rerender → 新しい読み込みが終わる前でも即座に null を返し
  //    （前セッションの worktree を表示しない）、古いウォッチャーを close する
  // 3. 新しいパスで読み込みが行われ、結果が反映され、新しいウォッチャーが作られる
  // 4. 読み込みは「初回」と「ウォッチャー設置後の再読み込み」の 2 回行われる
  // resolveSecond は Promise の resolve 関数を外へ取り出したもので、好きなタイミングで解決できる。
  // `let x!: T` の `!` は「後で必ず代入される」と TypeScript に伝える明確な代入アサーション。
  it('rebinds the sidecar and clears the old value before a resumed session loads', async () => {
    const { result, rerender, unmount } = renderHook(() =>
      useWorktreeSession(config),
    );
    await waitFor(() => expect(result.current).toBe(worktree));
    await waitFor(() => expect(watchers).toHaveLength(1));
    let resolveSecond!: (value: WorktreeSession | null) => void;
    mocks.read.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSecond = resolve;
        }),
    );
    sessionId = 'second';
    rerender();
    expect(result.current).toBeNull();
    expect(watchers[0].close).toHaveBeenCalledOnce();
    expect(mocks.read).toHaveBeenLastCalledWith(
      '/sessions/second.worktree.json',
    );
    const next = { ...worktree, slug: 'two', worktreeBranch: 'worktree/two' };
    // The post-watcher reread must receive this fresh value too.
    // ウォッチャー設置後の再読み込みでも、この新しい値を受け取らせる必要がある。
    mocks.read.mockResolvedValue(next);
    await act(async () => resolveSecond(next));
    await waitFor(() => expect(result.current).toBe(next));
    await waitFor(() => expect(watchers).toHaveLength(2));
    expect(
      mocks.read.mock.calls.filter(
        ([filePath]) => filePath === '/sessions/second.worktree.json',
      ),
    ).toHaveLength(2);
    unmount();
    expect(watchers[1].close).toHaveBeenCalledOnce();
  });

  // 【補足】前セッションの読み込みが新セッションの読み込みより遅れて完了した場合でも、
  // 古い結果で上書きされないことを確認する（effect のクリーンアップで cancelled=true になるため）。
  it('ignores a late read from the previous session', async () => {
    let finishOld!: (value: WorktreeSession | null) => void;
    mocks.read.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishOld = resolve;
        }),
    );
    const { result, rerender } = renderHook(() => useWorktreeSession(config));
    const next = { ...worktree, slug: 'new' };
    mocks.read.mockResolvedValue(next);
    sessionId = 'second';
    rerender();
    await waitFor(() => expect(result.current).toBe(next));
    await act(async () => finishOld(worktree));
    expect(result.current).toBe(next);
  });

  // 【補足】前セッションの mkdir が、セッション切り替え後に遅れて完了したケース。
  // 実装は mkdir 後に cancelled を確認するため、古いセッション用のウォッチャーは作られず、
  // 新セッションのウォッチャー 1 つだけが残る。これが無いとウォッチャーが漏れて閉じられなくなる。
  it('does not install the old watcher if mkdir resolves after session replacement', async () => {
    let finishMkdir!: () => void;
    mocks.mkdir.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishMkdir = resolve;
        }),
    );
    const { rerender, unmount } = renderHook(() => useWorktreeSession(config));
    sessionId = 'second';
    rerender();
    await waitFor(() => expect(watchers).toHaveLength(1));
    await act(async () => finishMkdir());
    expect(watchers).toHaveLength(1);
    unmount();
    expect(watchers[0].close).toHaveBeenCalledOnce();
  });

  // 【補足】ディレクトリ監視のイベント絞り込みを検証する:
  // - 別セッションのサイドカー名のイベント → 読み込まない
  // - 自セッションのサイドカー名のイベント → 再読み込み（ここでは null を返させ、削除を表現）
  // - ファイル名が null のイベント（OS によっては名前が取れない）→ 念のため再読み込み
  it('reloads on the owned sidecar or an unnamed directory event and handles deletion', async () => {
    const { result } = renderHook(() => useWorktreeSession(config));
    await waitFor(() => expect(watchers).toHaveLength(1));
    await waitFor(() => expect(result.current).toBe(worktree));
    const readsBeforeUnrelated = mocks.read.mock.calls.length;
    // Unrelated events must not add reads beyond the initial watcher reload.
    // 無関係なファイルのイベントでは、ウォッチャー設置時の再読み込み以上に読み込みを増やしてはならない。
    act(() => watchers[0].notify('rename', 'unrelated.worktree.json'));
    expect(mocks.read).toHaveBeenCalledTimes(readsBeforeUnrelated);
    mocks.read.mockResolvedValueOnce(null);
    await act(async () => watchers[0].notify('rename', 'first.worktree.json'));
    expect(result.current).toBeNull();
    await act(async () => watchers[0].notify('change', null));
    expect(result.current).toBe(worktree);
    expect(mocks.read).toHaveBeenCalledTimes(readsBeforeUnrelated + 2);
  });

  // 【補足】シェル実行サンドボックスが有効な場合、ホスト側のファイル（サイドカー）に一切触れない
  // （読み取り・ディレクトリ作成・監視のいずれも行わない）ことを確認する。
  // `await act(async () => {})` は保留中の非同期処理と状態更新を一度流し切るための定型句。
  it('does not access host sidecars while tool sandboxing is active', async () => {
    config = {
      ...config,
      getShellExecutionSandbox: () => ({ network: 'closed' }),
    } as Config;
    const { result } = renderHook(() => useWorktreeSession(config));
    await act(async () => {});
    expect(result.current).toBeNull();
    expect(mocks.read).not.toHaveBeenCalled();
    expect(mocks.mkdir).not.toHaveBeenCalled();
    expect(mocks.watch).not.toHaveBeenCalled();
  });
});
