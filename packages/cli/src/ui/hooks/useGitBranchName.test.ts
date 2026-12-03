/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from 'vitest';
import { act } from 'react';
import { renderHook } from '@testing-library/react';
import {
  resolveBranchName,
  watchRepoBranch,
} from '@qwen-code/qwen-code-core/utils/gitDirect.js';
import {
  useGitBranchName,
  BRANCH_POLL_INTERVAL_MS,
  primeGitBranchName,
} from './useGitBranchName.js';

// The hook is a thin wrapper over core's gitDirect helpers; the direct-read
// logic itself is covered by core's gitDirect.test.ts. Here we mock those two
// functions and exercise the hook's wiring and lifecycle.
//
// 日本語
// このフックはコアの gitDirect ヘルパーを包む薄いラッパーで、.git を直接読むロジック自体は
// コアの gitDirect.test.ts でテストされている。ここではその 2 関数をモックし、
// フックの配線（呼び出し方）とライフサイクル（購読・解除・ポーリング）を検証する。
// 【補足】このファイルの役割: useGitBranchName.ts（フッターに出す現在の git ブランチ名を追跡するフック）のテスト。
// resolveBranchName = ブランチ名を 1 回読む関数、watchRepoBranch = 変更監視を登録し解除関数（disposer）を返す関数。
vi.mock('@qwen-code/qwen-code-core/utils/gitDirect.js', () => ({
  resolveBranchName: vi.fn(),
  watchRepoBranch: vi.fn(),
}));

const mockResolve = resolveBranchName as Mock;
const mockWatch = watchRepoBranch as Mock;

const CWD = '/test/project';

// 【補足】Promise の then 連鎖（マイクロタスク）を何段か進めて、フック内の非同期処理を完了させるヘルパー。
// await Promise.resolve() を 1 回行うごとにマイクロタスクキューが 1 段進む。10 回は十分な余裕を持たせた値。
async function flushAsyncEffects() {
  for (let i = 0; i < 10; i++) {
    await Promise.resolve();
  }
}

describe('useGitBranchName', () => {
  beforeEach(() => {
    mockResolve.mockReset();
    mockWatch.mockReset();
    // Default: the watcher registers and hands back a no-op disposer.
    // 既定: 監視の登録は成功し、何もしない解除関数（disposer）を返す。
    mockWatch.mockResolvedValue(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  // 【補足】primeGitBranchName（起動時に startInteractiveUI.tsx から呼ばれる先読み）でキャッシュした値が、
  // effect 実行前の最初の描画から使われること。起動直後にフッターのブランチ名がちらつかないようにするため。
  it('starts from a primed branch name before any effect runs', async () => {
    mockResolve.mockResolvedValue('primed');
    await primeGitBranchName('/primed/project');

    const { result } = renderHook(() => useGitBranchName('/primed/project'));

    expect(result.current).toBe('primed');
  });

  it('reads the branch name on mount', async () => {
    mockResolve.mockResolvedValue('main');

    const { result } = renderHook(() => useGitBranchName(CWD));
    await act(async () => {
      await flushAsyncEffects();
    });

    expect(result.current).toBe('main');
  });

  it('is undefined when not in a git repository', async () => {
    mockResolve.mockResolvedValue(undefined);

    const { result } = renderHook(() => useGitBranchName(CWD));
    await act(async () => {
      await flushAsyncEffects();
    });

    expect(result.current).toBeUndefined();
  });

  it('subscribes to branch changes for the given cwd', async () => {
    mockResolve.mockResolvedValue('main');

    renderHook(() => useGitBranchName(CWD));
    await act(async () => {
      await flushAsyncEffects();
    });

    expect(mockWatch).toHaveBeenCalledWith(CWD, expect.any(Function));
  });

  // 【補足】watchRepoBranch に渡された onChange を横取りして fire に保存し、手動で呼んで変更通知を再現する。
  it('refreshes the branch name when the watcher fires', async () => {
    mockResolve.mockResolvedValueOnce('main').mockResolvedValueOnce('develop');
    let fire: (() => void) | undefined;
    mockWatch.mockImplementation(async (_cwd: string, onChange: () => void) => {
      fire = onChange;
      return () => {};
    });

    const { result } = renderHook(() => useGitBranchName(CWD));
    await act(async () => {
      await flushAsyncEffects();
    });
    expect(result.current).toBe('main');

    await act(async () => {
      fire?.();
      await flushAsyncEffects();
    });
    expect(result.current).toBe('develop');
  });

  it('ignores a stale refresh that resolves after a newer one', async () => {
    mockResolve.mockResolvedValueOnce('main');
    let fire: (() => void) | undefined;
    mockWatch.mockImplementation(async (_cwd: string, onChange: () => void) => {
      fire = onChange;
      return () => {};
    });

    // Two concurrent reads whose resolution order we control: the first one
    // started (stale) resolves last, the second (fresh) resolves first.
    //
    // 日本語
    // 完了順をテスト側で制御できる 2 つの並行読み込み。先に始まった方（古い stale）が最後に完了し、
    // 後から始まった方（新しい fresh）が先に完了する。
    // 【補足】`let x!: T` の `!` は「後で必ず代入される」と TypeScript に伝える明確な代入アサーション。
    let resolveStale!: (value: string) => void;
    let resolveFresh!: (value: string) => void;
    const stale = new Promise<string>((resolve) => {
      resolveStale = resolve;
    });
    const fresh = new Promise<string>((resolve) => {
      resolveFresh = resolve;
    });
    mockResolve.mockReturnValueOnce(stale).mockReturnValueOnce(fresh);

    const { result } = renderHook(() => useGitBranchName(CWD));
    await act(async () => {
      await flushAsyncEffects();
    });
    expect(result.current).toBe('main');

    // Start both refreshes; each begins its read before either resolves.
    // 2 回の再読み込みを開始する。どちらも完了する前に読み込みを始める。
    await act(async () => {
      fire?.();
      fire?.();
      await flushAsyncEffects();
    });

    // The newer read resolves first with the switched branch.
    // 新しい読み込みが、切り替え後のブランチ名で先に完了する。
    await act(async () => {
      resolveFresh('develop');
      await flushAsyncEffects();
    });
    expect(result.current).toBe('develop');

    // The older read resolves later with the pre-switch value; the generation
    // guard discards it instead of flashing the stale branch name.
    //
    // 日本語
    // 古い読み込みは切り替え前の値で後から完了する。世代（generation）番号のガードがそれを破棄するので、
    // 古いブランチ名が一瞬表示されることはない。
    await act(async () => {
      resolveStale('main');
      await flushAsyncEffects();
    });
    expect(result.current).toBe('develop');
  });

  // 【補足】アンマウント時に監視を解除すること（解除しないと fs.watch のハンドルがリークする）。
  it('disposes the watcher on unmount', async () => {
    mockResolve.mockResolvedValue('main');
    const dispose = vi.fn();
    mockWatch.mockResolvedValue(dispose);

    const { unmount } = renderHook(() => useGitBranchName(CWD));
    await act(async () => {
      await flushAsyncEffects();
    });

    unmount();
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it('disposes immediately if the watcher resolves after unmount', async () => {
    mockResolve.mockResolvedValue('main');
    const dispose = vi.fn();
    let resolveWatch!: (d: () => void) => void;
    mockWatch.mockImplementation(
      () =>
        new Promise<() => void>((resolve) => {
          resolveWatch = resolve;
        }),
    );

    const { unmount } = renderHook(() => useGitBranchName(CWD));
    // Let init() progress past the initial read to the pending watch setup.
    // init() を初回の読み込みの先、未完了の監視登録の待ちまで進める。
    // 【補足】監視登録の完了前にアンマウントされても、登録完了時点で即座に解除されること（リーク防止）を確認する。
    await act(async () => {
      await flushAsyncEffects();
    });
    unmount();

    await act(async () => {
      resolveWatch(dispose);
      await flushAsyncEffects();
    });

    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it('re-subscribes when cwd changes', async () => {
    mockResolve.mockResolvedValue('main');
    const dispose1 = vi.fn();
    const dispose2 = vi.fn();
    mockWatch.mockResolvedValueOnce(dispose1).mockResolvedValueOnce(dispose2);

    const { rerender } = renderHook(({ cwd }) => useGitBranchName(cwd), {
      initialProps: { cwd: '/repo-a' },
    });
    await act(async () => {
      await flushAsyncEffects();
    });
    expect(mockWatch).toHaveBeenCalledWith('/repo-a', expect.any(Function));

    rerender({ cwd: '/repo-b' });
    await act(async () => {
      await flushAsyncEffects();
    });

    // The old repo's watcher is disposed, and the new cwd is resolved + watched.
    // 古いリポジトリの監視は解除され、新しい cwd でブランチ名の読み込みと監視が行われる。
    expect(dispose1).toHaveBeenCalledTimes(1);
    expect(mockResolve).toHaveBeenCalledWith('/repo-b');
    expect(mockWatch).toHaveBeenCalledWith('/repo-b', expect.any(Function));
  });

  it('still renders the branch if watcher setup rejects', async () => {
    mockResolve.mockResolvedValue('main');
    mockWatch.mockRejectedValue(new Error('watch boom'));

    const { result } = renderHook(() => useGitBranchName(CWD));
    await act(async () => {
      await flushAsyncEffects();
    });

    // The initial read still rendered; the rejected setup is swallowed by the
    // hook's .catch() (no unhandled rejection).
    //
    // 日本語
    // 初回の読み込みは表示されたまま。失敗した監視登録はフックの .catch() で握りつぶされる
    // （未処理の Promise 拒否 unhandled rejection にはならない）。
    expect(result.current).toBe('main');
  });

  // 【補足】fs.watch が通知を取りこぼす環境（NFS や Docker overlay など）向けの 5 秒ポーリングを、
  // 偽タイマーで時間を進めて検証する。
  it('polls on the interval and updates when the branch changed', async () => {
    vi.useFakeTimers();
    mockResolve.mockResolvedValueOnce('main').mockResolvedValueOnce('develop');

    const { result } = renderHook(() => useGitBranchName(CWD));
    await act(async () => {
      await flushAsyncEffects();
    });
    expect(result.current).toBe('main');

    await act(async () => {
      vi.advanceTimersByTime(BRANCH_POLL_INTERVAL_MS);
      await flushAsyncEffects();
    });

    // The initial read plus one poll; the polled value replaced the stale one.
    // 初回の読み込み + 1 回のポーリング。ポーリングで得た値が古い値を置き換えた。
    expect(mockResolve).toHaveBeenCalledTimes(2);
    expect(result.current).toBe('develop');
  });

  it('keeps a stable value when polling finds no change', async () => {
    vi.useFakeTimers();
    mockResolve.mockResolvedValue('main');

    const { result } = renderHook(() => useGitBranchName(CWD));
    await act(async () => {
      await flushAsyncEffects();
    });
    expect(result.current).toBe('main');

    await act(async () => {
      vi.advanceTimersByTime(BRANCH_POLL_INTERVAL_MS * 3);
      await flushAsyncEffects();
    });

    // The poll ran repeatedly, but the unchanged value left the state stable.
    // ポーリングは繰り返し実行されたが、値が変わらないので状態はそのまま。
    expect(mockResolve.mock.calls.length).toBeGreaterThan(1);
    expect(result.current).toBe('main');
  });

  it('stops polling after unmount', async () => {
    vi.useFakeTimers();
    mockResolve.mockResolvedValue('main');
    const clearIntervalSpy = vi.spyOn(global, 'clearInterval');

    const { unmount } = renderHook(() => useGitBranchName(CWD));
    await act(async () => {
      await flushAsyncEffects();
    });
    const callsAfterMount = mockResolve.mock.calls.length;

    unmount();
    expect(clearIntervalSpy).toHaveBeenCalled();

    await act(async () => {
      vi.advanceTimersByTime(BRANCH_POLL_INTERVAL_MS * 2);
      await flushAsyncEffects();
    });

    // No further polls fire once the timer is cleared on unmount.
    // アンマウント時にタイマーが解除されたので、それ以降ポーリングは実行されない。
    expect(mockResolve.mock.calls.length).toBe(callsAfterMount);
  });
});
