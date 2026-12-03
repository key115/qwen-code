/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { render } from '../../test-utils/render.js';
import { waitFor } from '../../test-utils/async.js';
import { useGitBranchName } from './useGitBranchName.js';
import { fs, vol } from 'memfs';
import path from 'node:path';
import {
  readGitHead,
  resolveGitRepositoryLayout,
} from '@qwen-code/core';

// 【補足】このファイルの役割: ./useGitBranchName.ts の単体テスト。
// useGitBranchName(cwd) は ui/AppContainer.tsx から呼ばれ、フッター等に表示する現在の Git ブランチ名を返すフック。
// 動作:
//   1. core の resolveGitRepositoryLayout() でリポジトリの .git ディレクトリ（worktree なら worktree 用の gitDir）を特定
//   2. readGitHead() で HEAD を読み、ブランチ名（detached HEAD ならコミットハッシュ先頭 7 文字）を返す
//   3. <gitDir>/logs/HEAD（reflog。checkout のたびに追記される）を fs.watch で監視し、変化したら再取得する
// `git` コマンドを子プロセスで起動せず、ファイルを直接読むことで軽量化している（テスト名の "without starting Git"）。

// 【補足】core の Git 読み取り関数 2 つをモックにし、戻り値をテストごとに指定する。
vi.mock('@qwen-code/core', async () => {
  const original = await vi.importActual<
    typeof import('@qwen-code/core')
  >('@qwen-code/core');
  return {
    ...original,
    readGitHead: vi.fn(),
    resolveGitRepositoryLayout: vi.fn(),
  };
});

// 【補足】node:fs と node:fs/promises を memfs（メモリ上の仮想ファイルシステム）に差し替える。
// 実ディスクに触れず、vol.fromJSON({パス: 内容}) で任意のファイル構成を作れる。
// writeSync だけ本物を残しているのは、テスト基盤（Ink の出力など）が実際の標準出力へ書き込むのに使うため。【推測】
vi.mock('node:fs', async () => {
  const memfs = await vi.importActual<typeof import('memfs')>('memfs');
  const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
  Object.defineProperty(memfs.fs, 'writeSync', {
    configurable: true,
    value: actual.writeSync,
  });
  return {
    ...memfs.fs,
    writeSync: actual.writeSync,
    default: memfs.fs,
  };
});

vi.mock('node:fs/promises', async () => {
  const memfs = await vi.importActual<typeof import('memfs')>('memfs');
  return { ...memfs.fs.promises, default: memfs.fs.promises };
});

// 【補足】仮想 FS 上のプロジェクトルートと、監視対象となる reflog ファイル（.git/logs/HEAD）のパス。
const CWD = '/test/project';
const GIT_DIR = path.join(CWD, '.git');
const GIT_LOGS_HEAD_PATH = path.join(GIT_DIR, 'logs', 'HEAD');

describe('useGitBranchName', () => {
  beforeEach(() => {
    vol.reset();
    vol.fromJSON({
      [GIT_LOGS_HEAD_PATH]: 'ref: refs/heads/main',
    });
    vi.mocked(resolveGitRepositoryLayout).mockResolvedValue({
      worktreeRoot: CWD,
      gitDir: GIT_DIR,
      commonDir: GIT_DIR,
      isWorktree: false,
    });
    vi.mocked(readGitHead).mockResolvedValue({
      ref: 'refs/heads/main',
      branch: 'main',
      commit: 'a'.repeat(40),
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const renderGitBranchNameHook = async (cwd: string) => {
    let hookResult: ReturnType<typeof useGitBranchName>;
    function TestComponent() {
      hookResult = useGitBranchName(cwd);
      return null;
    }
    const result = await render(<TestComponent />);
    return {
      result: {
        get current() {
          return hookResult;
        },
      },
      unmount: result.unmount,
    };
  };

  // 【補足】通常のブランチ（main）にいるとき、git コマンドを使わず core の関数経由でブランチ名を返すこと。
  it('returns the symbolic branch without starting Git', async () => {
    const { result } = await renderGitBranchNameHook(CWD);

    await waitFor(() => expect(result.current).toBe('main'));
    expect(resolveGitRepositoryLayout).toHaveBeenCalledWith(CWD);
    expect(readGitHead).toHaveBeenCalled();
  });

  // 【補足】Git リポジトリ外（layout が null）なら undefined を返し、HEAD の読み取りもしないこと。
  // `await act(async () => undefined)` は保留中の非同期処理と React の更新を 1 回流すための待機。
  it('returns undefined outside a repository', async () => {
    vi.mocked(resolveGitRepositoryLayout).mockResolvedValue(null);

    const { result } = await renderGitBranchNameHook(CWD);

    await act(async () => undefined);
    expect(result.current).toBeUndefined();
    expect(readGitHead).not.toHaveBeenCalled();
  });

  // 【補足】detached HEAD（ブランチ名がなくコミットを直接チェックアウトした状態）では、
  // コミットハッシュの先頭 7 文字を表示用に返すこと。
  it('returns a short commit hash for detached HEAD', async () => {
    vi.mocked(readGitHead).mockResolvedValue({ commit: 'a1b2c3d4e5f6' });

    const { result } = await renderGitBranchNameHook(CWD);

    await waitFor(() => expect(result.current).toBe('a1b2c3d'));
  });

  // 【補足】git worktree の場合、監視すべき reflog はメインの .git ではなく .git/worktrees/<名前>/logs/HEAD である。
  // resolveGitRepositoryLayout が返した gitDir 側を fs.watch していること、そのファイルが書き換わったら
  // ブランチ名を再取得して main → develop に更新されることを確認する。
  // readGitHead は 1 回目だけ main、2 回目以降は develop を返すように設定している（mockResolvedValueOnce）。
  it('updates the branch when the resolved worktree reflog changes', async () => {
    const worktreeGitDir = '/test/repository/.git/worktrees/project';
    const worktreeLogsHead = path.join(worktreeGitDir, 'logs', 'HEAD');
    vol.fromJSON({ [worktreeLogsHead]: 'initial\n' });
    vi.mocked(resolveGitRepositoryLayout).mockResolvedValue({
      worktreeRoot: CWD,
      gitDir: worktreeGitDir,
      commonDir: '/test/repository/.git',
      isWorktree: true,
    });
    vi.mocked(readGitHead)
      .mockResolvedValueOnce({ branch: 'main' })
      .mockResolvedValue({ branch: 'develop' });
    const watchSpy = vi.spyOn(fs, 'watch');

    const { result } = await renderGitBranchNameHook(CWD);
    await waitFor(() => expect(result.current).toBe('main'));
    await waitFor(() => {
      expect(watchSpy).toHaveBeenCalledWith(
        worktreeLogsHead,
        expect.any(Function),
      );
    });

    await act(async () => {
      fs.writeFileSync(worktreeLogsHead, 'changed\n');
    });

    await waitFor(() => expect(result.current).toBe('develop'));
  });

  // 【補足】reflog ファイルが存在しない（新規リポジトリや reflog 無効化）と監視の準備は失敗するが、
  // 例外を外に出さず、初回取得したブランチ名は正しく表示されることを確認する。
  it('handles watcher setup errors silently', async () => {
    vol.unlinkSync(GIT_LOGS_HEAD_PATH);

    const { result } = await renderGitBranchNameHook(CWD);

    await waitFor(() => expect(result.current).toBe('main'));
  });

  // 【補足】アンマウント時に fs.watch の監視（FSWatcher）を close() すること。閉じ忘れるとファイル監視の
  // ハンドルが残り続け、プロセス終了を妨げたりリソースを浪費したりする。
  it('closes the watcher on unmount', async () => {
    const closeMock = vi.fn();
    const watchMock = vi.spyOn(fs, 'watch').mockReturnValue({
      close: closeMock,
    } as unknown as ReturnType<typeof fs.watch>);

    const { unmount } = await renderGitBranchNameHook(CWD);
    await waitFor(() => expect(watchMock).toHaveBeenCalled());

    unmount();
    expect(closeMock).toHaveBeenCalled();
  });
});
