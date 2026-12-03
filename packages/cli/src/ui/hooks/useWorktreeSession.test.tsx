/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  writeWorktreeSession,
  clearWorktreeSession,
  type Config,
  type WorktreeSession,
} from '@qwen-code/qwen-code-core';
import { useWorktreeSession } from './useWorktreeSession.js';
import * as WorktreeSessionService from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';

// 【補足】このファイルの役割: useWorktreeSession.ts（セッションが git worktree 上で動いているかを
// サイドカー JSON `<chatsDir>/<sessionId>.worktree.json` の監視で React へ伝えるフック）の単体テスト。
// 呼び出し元は ui/AppContainer.tsx などで、戻り値はフッターの worktree 表示に使われる。
// 一時ディレクトリに実際のサイドカーファイルを書き込み、fs.watch による変更検知（作成・削除・
// 「削除済み（worktreeRemoved）」への更新）がフックの戻り値に反映されるかを確かめる。
// 非同期の読み込みとウォッチャー登録の競合（race condition）で古い値が表示されないことも検証している。
const SESSION_ID = 'test-session-id';

// 【補足】watcherGate: フックのウォッチャー登録処理（setupWatcher）を途中で一時停止させるための仕掛け。
// active が設定されている間に、フックが監視対象ディレクトリへ mkdir を呼ぶと、
//   1. active を消費して（1 回だけ有効）started() でテスト側へ「止まった」ことを通知し
//   2. release の Promise が解決されるまで待ってから本物の mkdir を実行する。
// これで「初回読み込み後〜ウォッチャー登録前」にファイルを書き換えるという、
// 通常はタイミング次第でしか起きない状況を確実に再現できる。
const watcherGate = vi.hoisted(() => ({
  active: undefined as
    | {
        directory: string;
        started: () => void;
        release: Promise<void>;
      }
    | undefined,
}));
// 【補足】node:fs/promises を部分モック化し、mkdir だけを上の watcherGate 対応版に包む。
// `import * as fs` と default import の両方から同じ関数が見えるよう、default にも同じオブジェクトを入れる。
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const wrapped = {
    ...actual,
    mkdir: async (...args: Parameters<typeof actual.mkdir>) => {
      const gate = watcherGate.active;
      if (gate && String(args[0]) === gate.directory) {
        watcherGate.active = undefined;
        gate.started();
        await gate.release;
      }
      return actual.mkdir(...args);
    },
  };
  return { ...wrapped, default: wrapped };
});

// 【補足】フックが使う Config のメソッドだけを持つ最小モック。サイドカーの保存先パスを
// テストごとの一時ディレクトリへ向ける。
function makeMockConfig(sidecarPath: string): Config {
  return {
    getSessionId: () => SESSION_ID,
    getSessionService: () => ({
      getWorktreeSessionPath: (_id: string) => sidecarPath,
    }),
  } as unknown as Config;
}

// 【補足】テスト用のサイドカー内容（worktree のスラッグ・パス・ブランチと元の作業場所）。
const sample: WorktreeSession = {
  slug: 'my-feature',
  worktreePath: '/repo/.qwen/worktrees/my-feature',
  worktreeBranch: 'worktree-my-feature',
  originalCwd: '/repo',
  originalBranch: 'main',
  originalHeadCommit: 'a'.repeat(40),
};

describe('useWorktreeSession', () => {
  let tmpDir: string;
  let sidecarPath: string;

  // 【補足】テストごとに OS の一時ディレクトリ配下に専用フォルダを作り、終了後に再帰削除する。
  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'use-wt-session-'));
    sidecarPath = path.join(tmpDir, 'session.worktree.json');
    watcherGate.active = undefined;
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  // 【補足】ツール実行サンドボックス（bwrap）が有効なときは、サイドカーがあっても null を返し、
  // セッションサービスにも触れない（＝監視を張らない）こと。サイドカーファイル自体は消されずに残る。
  it('ignores worktree sidecars and skips watcher setup in tool sandbox', async () => {
    await writeWorktreeSession(sidecarPath, sample);
    const config = makeMockConfig(sidecarPath);
    config.getShellExecutionSandbox = vi
      .fn()
      .mockReturnValue({ backend: 'bwrap' });
    const sessionService = vi.spyOn(config, 'getSessionService');
    const { result } = renderHook(() => useWorktreeSession(config));
    expect(result.current).toBeNull();
    expect(sessionService).not.toHaveBeenCalled();
    expect(await fs.readFile(sidecarPath, 'utf8')).toContain(sample.slug);
  });

  // 【補足】サイドカーが無ければ null。
  it('returns null when no sidecar exists', async () => {
    const config = makeMockConfig(sidecarPath);
    const { result } = renderHook(() => useWorktreeSession(config));
    // No sidecar yet → load() resolves to null on mount. （まだサイドカーが無い → マウント時の読み込みは null で終わる）
    await new Promise((r) => setTimeout(r, 50));
    expect(result.current).toBeNull();
  });

  // 【補足】マウント時点でサイドカーがあれば、その内容を読み込んで返す。
  it('returns the parsed sidecar when one exists at mount time', async () => {
    await writeWorktreeSession(sidecarPath, sample);
    const config = makeMockConfig(sidecarPath);
    const { result } = renderHook(() => useWorktreeSession(config));
    // Wait for the initial async load to complete + flush React state. （最初の非同期読み込みの完了と React の状態反映を待つ）
    await vi.waitFor(
      () => {
        expect(result.current).not.toBeNull();
      },
      { timeout: 1000 },
    );
    expect(result.current?.slug).toBe(sample.slug);
    expect(result.current?.worktreePath).toBe(sample.worktreePath);
  });

  // 【補足】サイドカーが worktreeRemoved（worktree は削除済みだが、復元用アーカイブの情報を保持した状態）に
  // 更新されたら、アクティブな worktree とは見なさず null を返すこと。ファイル自体は消さずに残す。
  it('does not expose a retained-removal binding as an active worktree', async () => {
    await writeWorktreeSession(sidecarPath, sample);
    const config = makeMockConfig(sidecarPath);
    const { result } = renderHook(() => useWorktreeSession(config));
    await vi.waitFor(() => {
      expect(result.current?.slug).toBe(sample.slug);
    });

    await writeWorktreeSession(sidecarPath, {
      ...sample,
      worktreeRemoved: {
        archiveKey: 'session.1.1.worktree-snapshot.tar.gz',
      },
    });

    await vi.waitFor(() => {
      expect(result.current).toBeNull();
    });
    await expect(fs.readFile(sidecarPath, 'utf8')).resolves.toContain(
      'session.1.1.worktree-snapshot.tar.gz',
    );
  });

  // 【補足】ウォッチャー登録前に書き換えられた変更も取りこぼさないことの検証。手順:
  //   1. watcherGate でフックの mkdir（＝ウォッチャー登録の直前）を止める
  //   2. 初回読み込みで sample が表示されるのを待つ
  //   3. 止めている間にサイドカーを worktreeRemoved に書き換える（fs.watch はまだ無いので通知されない）
  //   4. ゲートを開放すると、フックはウォッチャー登録後にもう一度読み込むので null に更新される
  // `let x!: T` の `!` は「後で必ず代入される」と TypeScript に伝える明確な代入アサーション。
  it('refreshes after a retained binding is written before watcher registration', async () => {
    await writeWorktreeSession(sidecarPath, sample);
    let unblockWatcher!: () => void;
    let notifyWatcherBlocked!: () => void;
    const watcherBlocked = new Promise<void>((resolve) => {
      notifyWatcherBlocked = resolve;
    });
    const releaseWatcher = new Promise<void>((resolve) => {
      unblockWatcher = resolve;
    });
    watcherGate.active = {
      directory: path.dirname(sidecarPath),
      started: notifyWatcherBlocked,
      release: releaseWatcher,
    };

    try {
      const config = makeMockConfig(sidecarPath);
      const { result } = renderHook(() => useWorktreeSession(config));
      await watcherBlocked;
      await vi.waitFor(() => {
        expect(result.current?.slug).toBe(sample.slug);
      });
      await writeWorktreeSession(sidecarPath, {
        ...sample,
        worktreeRemoved: {
          archiveKey: 'session.1.1.worktree-snapshot.tar.gz',
        },
      });
      unblockWatcher();

      await vi.waitFor(() => {
        expect(result.current).toBeNull();
      });
      await expect(fs.readFile(sidecarPath, 'utf8')).resolves.toContain(
        'session.1.1.worktree-snapshot.tar.gz',
      );
    } finally {
      unblockWatcher();
      watcherGate.active = undefined;
    }
  });

  // 【補足】読み込み結果の追い越し対策（readSequence）の検証。手順:
  //   1. readWorktreeSession を spy し、1 回目の読み込み（active な sample を読む）を firstGate で止める
  //   2. サイドカーを worktreeRemoved に書き換え、2 回目以降の読み込みを発生させて先に完了させる → null
  //   3. その後で 1 回目（古い）読み込みを完了させても、古い active な値で上書きされず null のまま
  // 古い結果が後から届いて「削除済みの worktree がアクティブ」と誤表示されるのを防ぐ。
  it('does not let a late older read publish an active worktree over a retained binding', async () => {
    await writeWorktreeSession(sidecarPath, sample);
    const readActual = WorktreeSessionService.readWorktreeSession;
    let releaseFirst!: () => void;
    let releaseLater!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const laterGate = new Promise<void>((resolve) => {
      releaseLater = resolve;
    });
    const read = vi
      .spyOn(WorktreeSessionService, 'readWorktreeSession')
      .mockImplementation(async (filePath, options) => {
        const invocation = read.mock.calls.length;
        const observed = await readActual(filePath, options);
        if (invocation === 1) {
          await firstGate;
        } else {
          await laterGate;
        }
        return observed;
      });
    const { result } = renderHook(() =>
      useWorktreeSession(makeMockConfig(sidecarPath)),
    );
    await vi.waitFor(() => {
      expect(read).toHaveBeenCalledOnce();
    });

    await writeWorktreeSession(sidecarPath, {
      ...sample,
      worktreeRemoved: {
        archiveKey: 'session.1.1.worktree-snapshot.tar.gz',
      },
    });
    await vi.waitFor(() => {
      expect(read.mock.calls.length).toBeGreaterThanOrEqual(2);
    });
    releaseLater();
    await Promise.all(read.mock.results.slice(1).map((entry) => entry.value));

    expect(result.current).toBeNull();
    releaseFirst();
    await act(async () => {
      await read.mock.results[0]!.value;
    });
    expect(result.current).toBeNull();
    await expect(fs.readFile(sidecarPath, 'utf8')).resolves.toContain(
      'session.1.1.worktree-snapshot.tar.gz',
    );
    read.mockRestore();
  });

  // 【補足】サイドカーが削除される（exit_worktree ツール実行）と null に戻ること。
  it('reacts to sidecar deletion (clear)', async () => {
    await writeWorktreeSession(sidecarPath, sample);
    const config = makeMockConfig(sidecarPath);
    const { result } = renderHook(() => useWorktreeSession(config));
    await vi.waitFor(
      () => {
        expect(result.current?.slug).toBe(sample.slug);
      },
      { timeout: 1000 },
    );
    // Simulate exit_worktree clearing the sidecar. （exit_worktree がサイドカーを消す動作を模擬する）
    await clearWorktreeSession(sidecarPath);
    await vi.waitFor(
      () => {
        expect(result.current).toBeNull();
      },
      { timeout: 2000 },
    );
  });

  // 【補足】マウント後にサイドカーが作られる（enter_worktree ツール実行）と、その内容が反映されること。
  // ディレクトリを監視しているので、ファイルが存在しなかった状態からでも検知できる。
  it('reacts to sidecar creation (enter_worktree after mount)', async () => {
    const config = makeMockConfig(sidecarPath);
    const { result } = renderHook(() => useWorktreeSession(config));
    // Starts null because no sidecar at mount. （マウント時にサイドカーが無いので最初は null）
    await new Promise((r) => setTimeout(r, 50));
    expect(result.current).toBeNull();

    // Simulate enter_worktree writing the sidecar after the hook mounted. （フックのマウント後に enter_worktree がサイドカーを書く動作を模擬する）
    await writeWorktreeSession(sidecarPath, sample);

    await vi.waitFor(
      () => {
        expect(result.current?.slug).toBe(sample.slug);
      },
      { timeout: 2000 },
    );
  });
});
