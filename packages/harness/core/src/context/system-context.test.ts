/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { internalGitArgs } from '../utils/gitCommandPolicy.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runLogger } from '../utils/runLogger.js';

// 【補足】このファイルの役割: context/system-context.ts のテスト。
// system-context はモデルに渡す「セッション文脈（session_context 添付）」用に、現在のブランチ・
// git status・直近コミットなどの Git 情報を集める。収集は遅いので、起動時に先読み（prefetch）して
// Promise をセッション×ディレクトリ単位でキャッシュする。ここではキャッシュの単位・破棄・再試行と、
// git コマンドの実行方法（-C でディレクトリ指定、失敗時に「clean」と誤報告しない等）を検証する。
// git コマンドの実行（execFileNoThrow）と Git メタデータ読み取り（gitUtils）はすべてモック。

// 【補足】vi.hoisted() は vi.mock() のファクトリから参照するモック関数を、import より前に作るための仕組み
// （vi.mock 自体がファイル先頭に巻き上げられるため、普通の const では未初期化で参照できない）。
const mocks = vi.hoisted(() => ({
  createGitCommandEnv: vi.fn(() => ({ PATH: '/usr/bin' })),
  execFileNoThrow: vi.fn(),
  readGitHead: vi.fn(),
  resolveGitRepositoryLayout: vi.fn(),
}));

vi.mock('../utils/execFileNoThrow.js', () => ({
  execFileNoThrow: mocks.execFileNoThrow,
}));
vi.mock('../utils/gitUtils.js', () => ({
  createGitCommandEnv: mocks.createGitCommandEnv,
  GitMetadataProbeTimeoutError: class GitMetadataProbeTimeoutError extends Error {},
  readGitHead: mocks.readGitHead,
  resolveGitRepositoryLayout: mocks.resolveGitRepositoryLayout,
}));

import {
  clearSystemContext,
  collectGitContext,
  getSystemContext,
  takeSystemContextPrefetch,
} from './system-context.js';

describe('system context session cache', () => {
  // 【補足】既定では「Git リポジトリではない（layout=null）」状態にし、git コマンドはすべて成功・空出力とする。
  beforeEach(() => {
    mocks.resolveGitRepositoryLayout.mockResolvedValue(null);
    mocks.readGitHead.mockResolvedValue({
      ref: 'refs/heads/main',
      branch: 'main',
      commit: 'a'.repeat(40),
    });
    mocks.execFileNoThrow.mockImplementation(async () => ({
      stdout: '',
      stderr: '',
      code: 0,
    }));
  });

  // 【補足】キャッシュはモジュール内のグローバル状態なので、テストごとに両セッションのキャッシュを消す。
  afterEach(() => {
    clearSystemContext('session-a');
    clearSystemContext('session-b');
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  // 【補足】同じセッション・同じディレクトリなら同じ Promise を返す（git コマンドを重複実行しない）。
  it('reuses one promise for the same session and directory', () => {
    expect(getSystemContext('session-a', '/tmp/a')).toBe(
      getSystemContext('session-a', '/tmp/a'),
    );
  });

  // 【補足】ログが大量に出ないよう、キャッシュヒット（cache_hit=true）のログは最初の 1 回だけ出す。
  // `void` は Promise を意図的に待たないことを示す（未処理 Promise の lint 警告を避ける）。
  it('logs the first cache hit once per session and directory', () => {
    const log = vi.spyOn(runLogger, 'log').mockImplementation(() => {});

    void getSystemContext('session-a', '/tmp/a');
    void getSystemContext('session-a', '/tmp/a');
    void getSystemContext('session-a', '/tmp/a');

    expect(log).toHaveBeenCalledWith(
      expect.stringContaining('cache_hit=false'),
    );
    expect(
      log.mock.calls.filter(([message]) =>
        String(message).includes('cache_hit=true'),
      ),
    ).toHaveLength(1);
  });

  it('isolates directories within a session', () => {
    // A startup prewarm and the turn that consumes it can disagree on the
    // working directory. Sharing an entry across directories would let the turn
    // describe a repository it is no longer in.
    //
    // 日本語
    // 起動時の先読み（prewarm）と、それを使うターンとで作業ディレクトリが食い違うことがある。
    // ディレクトリをまたいでキャッシュを共有すると、そのターンがもう居ないリポジトリの情報を
    // モデルに伝えてしまう。
    expect(getSystemContext('session-a', '/tmp/a')).not.toBe(
      getSystemContext('session-a', '/tmp/b'),
    );
  });

  it('isolates concurrent sessions', () => {
    expect(getSystemContext('session-a', '/tmp/a')).not.toBe(
      getSystemContext('session-b', '/tmp/a'),
    );
  });

  // 【補足】takeSystemContextPrefetch(): 起動時の先読み結果（flight＝実行中の Promise）を 1 回だけ受け取る。
  // 2 回目は undefined。コンテキスト圧縮（compaction）で添付が消えた後は、collectGitContext() で
  // キャッシュを使わず最新の状態を取り直す（古い Git 状態をモデルに見せないため）。
  it('takes a startup flight once and collects without reusing it after compaction', async () => {
    const prefetch = getSystemContext('session-a', '/tmp/a');
    expect(takeSystemContextPrefetch('session-a', '/tmp/a')).toBe(prefetch);
    expect(takeSystemContextPrefetch('session-a', '/tmp/a')).toBeUndefined();
    await prefetch;
    const refreshed = collectGitContext('/tmp/a');
    expect(refreshed).not.toBe(prefetch);
    await refreshed;
  });

  // 【補足】ディレクトリが一致しない take は先読みを破棄して undefined を返す（その後同じディレクトリで take しても無い）。
  // 別セッションの先読みには影響しない。
  it('discards prefetch from a different directory without affecting another session', async () => {
    await getSystemContext('session-a', '/tmp/a');
    const other = getSystemContext('session-b', '/tmp/a');
    expect(takeSystemContextPrefetch('session-a', '/tmp/b')).toBeUndefined();
    expect(takeSystemContextPrefetch('session-a', '/tmp/a')).toBeUndefined();
    expect(takeSystemContextPrefetch('session-b', '/tmp/a')).toBe(other);
    await other;
  });

  // 【補足】clearSystemContext()（/clear コマンド時に呼ばれる）は、そのセッションの全ディレクトリ分を消し、
  // 他のセッションのキャッシュは残す。
  it('clears every directory of the requested session', () => {
    const firstA = getSystemContext('session-a', '/tmp/a');
    const secondA = getSystemContext('session-a', '/tmp/b');
    const firstB = getSystemContext('session-b', '/tmp/a');

    clearSystemContext('session-a');

    expect(getSystemContext('session-a', '/tmp/a')).not.toBe(firstA);
    expect(getSystemContext('session-a', '/tmp/b')).not.toBe(secondA);
    expect(getSystemContext('session-b', '/tmp/a')).toBe(firstB);
  });

  // 【補足】中断（AbortSignal）で失敗した Promise をキャッシュに残すと、以後ずっと失敗が返ってしまう。
  // そのため失敗した flight はキャッシュから追い出し、次の呼び出しで再試行できることを確認する。
  it('evicts a cancelled flight so a later call can retry', async () => {
    const abortController = new AbortController();
    const cancellationReason = new Error('cancel system context collection');
    abortController.abort(cancellationReason);

    const cancelled = getSystemContext('session-a', '/tmp/a', {
      signal: abortController.signal,
    });

    await expect(cancelled).rejects.toBe(cancellationReason);

    const retry = getSystemContext('session-a', '/tmp/a');
    expect(retry).not.toBe(cancelled);
    await expect(retry).resolves.toEqual({});
  });

  // 【補足】すべての git コマンドが「git <内部用共通引数> -C <リポジトリ> ...」の形で実行され、
  // 子プロセスの cwd オプションを使わないこと、環境変数・Windows のプロセスツリー後始末の設定が渡ることを確認する。
  // NODE_ENV を 'development' にしているのは、テスト環境では Git 収集を省略する分岐を回避するため【推測】。
  // execFileNoThrow のモックは引数に応じて出力を変え、既定ブランチ（symbolic-ref）やユーザー名を返す。
  it('runs required Git commands with -C instead of a child-process cwd', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    mocks.resolveGitRepositoryLayout.mockResolvedValue({
      worktreeRoot: '/workspace/repo',
      gitDir: '/workspace/repo/.git',
      commonDir: '/workspace/repo/.git',
      isWorktree: false,
    });
    mocks.execFileNoThrow.mockImplementation(
      async (_file: string, args: string[]) => ({
        stdout: args.includes('symbolic-ref')
          ? 'origin/main\n'
          : args.includes('user.name')
            ? 'Qwen User\n'
            : '',
        stderr: '',
        code: 0,
      }),
    );

    await getSystemContext('session-a', '/workspace/repo');

    expect(mocks.execFileNoThrow).toHaveBeenCalledWith(
      'git',
      [
        ...internalGitArgs(),
        '-C',
        '/workspace/repo',
        '--no-optional-locks',
        'log',
        '--oneline',
        '-n',
        '5',
      ],
      expect.anything(),
    );

    expect(mocks.execFileNoThrow).toHaveBeenCalled();
    for (const [file, args, options] of mocks.execFileNoThrow.mock.calls) {
      expect(file).toBe('git');
      expect(args.slice(0, internalGitArgs().length + 2)).toEqual([
        ...internalGitArgs(),
        '-C',
        '/workspace/repo',
      ]);
      expect(options).not.toHaveProperty('cwd');
      expect(options.env).toEqual({ PATH: '/usr/bin' });
      expect(options.windowsProcessTreeCleanup).toEqual({
        source: 'system-context',
      });
    }
  });

  // 【補足】git status が失敗したのに出力が空だからと「(clean)＝変更なし」と報告すると、モデルが誤った前提で動く。
  // 失敗時は Git 文脈自体を省略する（空オブジェクト）。
  it('omits Git context instead of reporting clean when status fails', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    mocks.resolveGitRepositoryLayout.mockResolvedValue({
      worktreeRoot: '/workspace/repo',
      gitDir: '/workspace/repo/.git',
      commonDir: '/workspace/repo/.git',
      isWorktree: false,
    });
    mocks.execFileNoThrow.mockImplementation(
      async (_file: string, args: string[]) => ({
        stdout: '',
        stderr: '',
        code: args.includes('status') ? 1 : 0,
      }),
    );

    await expect(
      getSystemContext('session-a', '/workspace/repo'),
    ).resolves.toEqual({});
  });

  // 【補足】status が成功して空出力のときだけ '(clean)' と報告する。
  it('reports clean only after a successful empty status', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    mocks.resolveGitRepositoryLayout.mockResolvedValue({
      worktreeRoot: '/workspace/repo',
      gitDir: '/workspace/repo/.git',
      commonDir: '/workspace/repo/.git',
      isWorktree: false,
    });

    const context = await getSystemContext('session-a', '/workspace/repo');

    expect(context['gitStatus']).toContain('Current branch: main');
    expect(context['gitStatus']).toContain('Status:\n(clean)');
  });

  // 【補足】git status は content filter（例: git-lfs の clean/smudge フィルタ）が設定されていると、
  // 外部コマンドを実行して遅くなったり副作用を起こしたりしうる。そのため事前に `git config --list` 相当で
  // フィルタ設定を調べ（filter probe）、以下の場合は status を実行しない:
  //   - 読み取りエラー / タイムアウト / 出力形式が不正 → 「フィルタ設定を確認できなかった」
  //   - フィルタ設定が見つかった（NUL 区切り出力に含まれる）→ 「フィルタが設定されている」
  // いずれもブランチ名などのメタデータは残し、'(clean)' とは報告しないことを確認する。
  it.each([
    {
      name: 'read error',
      result: { code: 2, stdout: '', stderr: 'invalid config' },
    },
    {
      name: 'filter driver containing a newline',
      result: { code: 0, stdout: 'filter.line\nbreak.clean\0' },
    },
    { name: 'timeout', result: { code: 1, stdout: '', timedOut: true } },
    {
      name: 'malformed output',
      result: { code: 0, stdout: 'filter.test.clean' },
    },
  ])(
    'keeps metadata without status after a filter probe $name',
    async ({ result }) => {
      vi.stubEnv('NODE_ENV', 'development');
      mocks.resolveGitRepositoryLayout.mockResolvedValue({
        worktreeRoot: '/workspace/repo',
        gitDir: '/workspace/repo/.git',
        commonDir: '/workspace/repo/.git',
      });
      mocks.execFileNoThrow.mockImplementation(
        async (_file: string, args: string[]) =>
          args.includes('--list')
            ? result
            : { code: 0, stdout: '', stderr: '' },
      );
      const context = await getSystemContext('session-a', '/workspace/repo');
      expect(context['gitStatus']).toContain('Current branch: main');
      expect(context['gitStatus']).toContain(
        result.stdout.includes('\0')
          ? 'not collected: Git content filters are configured'
          : 'not collected: Git filter configuration could not be verified',
      );
      expect(context['gitStatus']).not.toContain('(clean)');
      expect(
        mocks.execFileNoThrow.mock.calls.some(([, args]) =>
          args.includes('status'),
        ),
      ).toBe(false);
    },
  );

  // 【補足】status がタイムアウトした結果はキャッシュせず、次回の呼び出しで取り直す（一時的な遅さで恒久的に情報を失わないため）。
  it('evicts a timed-out Git status flight', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    mocks.resolveGitRepositoryLayout.mockResolvedValue({
      worktreeRoot: '/workspace/repo',
      gitDir: '/workspace/repo/.git',
      commonDir: '/workspace/repo/.git',
      isWorktree: false,
    });
    mocks.execFileNoThrow.mockImplementation(
      async (_file: string, args: string[]) => ({
        stdout: '',
        stderr: '',
        code: args.includes('status') ? 1 : 0,
        timedOut: args.includes('status'),
      }),
    );

    const timedOut = getSystemContext('session-a', '/workspace/repo');
    await expect(timedOut).resolves.toEqual({});
    expect(getSystemContext('session-a', '/workspace/repo')).not.toBe(timedOut);
  });
});
