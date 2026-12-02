/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile, execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as gitIgnored from '../server/git-ignored.js';
import * as routeRuntime from '../workspace-route-runtime.js';
import {
  collectGitIgnoredPaths,
  getGitIgnoredPaths,
} from '../server/git-ignored.js';
import { sendBridgeError } from '../server/error-response.js';
import {
  createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import type { WorkspaceGitState } from '../workspace-git-state.js';
import { registerWorkspaceQualifiedGitRoutes } from './workspace-git.js';

// 【補足】このファイルの役割: `POST /workspaces/:workspace/git/check-ignore`（渡された相対パスのうち
// .gitignore 等で無視されるものを返す）のテスト。ルートは ./workspace-git.ts、
// 判定本体（`git check-ignore -z --stdin` の実行と二分探索による再試行）は ../server/git-ignored.ts。
// 主な検証観点:
//   - クライアント切断・タイムアウト時に AbortSignal で git 子プロセスを中断すること
//   - 環境変数（HOME 等）はワークスペースのランタイムのスナップショットだけを使うこと
//   - 本物の git の無視ルール（ネストした .gitignore、否定パターン、追跡済みファイル、
//     グローバル excludes、サブモジュール、シンボリックリンク、リンク worktree）に従うこと
//   - 不正なパス（絶対パス・`..`・NUL など）や 257 件以上を 400 で拒否すること
//   - 未信頼・未知・世代が閉じたランタイムを拒否し、プライマリへフォールバックしないこと
// 一時ディレクトリ `directory` をプライマリ、その下の `repo` を選択ワークスペース（'selected'）とする。

// 【補足】node:child_process を部分モックし、execFile だけを「本物を呼ぶ spy」に置き換える。
// 実際の git は実行されるが、execFile に渡されたオプション（signal / timeout）を後から検査できる。
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, execFile: vi.fn(actual.execFile) };
});

// 【補足】directory: テストごとの一時ルート（プライマリのワークスペース）。repo: その下の git リポジトリ。
let directory: string;
let repo: string;

// 【補足】repo で git を同期実行する前準備用ヘルパー。
function git(...args: string[]) {
  return execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
}

// 【補足】テストごとに空の git リポジトリを新規作成する。realpath で実パスに正規化するのは、
// macOS の /tmp シンボリックリンク等で git の出力パスとずれないようにするため。
beforeEach(async () => {
  directory = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-ignore-')),
  );
  repo = path.join(directory, 'repo');
  await fs.mkdir(repo);
  git('init', '--quiet');
});

// 【補足】vi.spyOn で差し替えた関数を元に戻し、一時ディレクトリを削除する。
afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(directory, { recursive: true, force: true });
});

// 【補足】ワークスペース指定版の Git ルートを登録した Express アプリを作る。
// - trusted: 選択ワークスペースの信頼状態
// - env: 選択ランタイムの環境変数設定。mode 'parent-process' はデーモンの環境を継承、
//   'runtime-overlay' はランタイム独自のスナップショット（effectiveEnv）を使う
// - daemonEnv: デーモン自身の環境変数（スナップショットが無い parent-process の場合に使われる）
// 戻り値の generationGuard を close() すると「ランタイム停止」を模擬できる。
// gitState は check-ignore では使わないので空オブジェクトを型変換して渡している。
function mount(
  trusted = true,
  env: WorkspaceRuntime['env'] = {
    mode: 'parent-process',
    overlayKeys: [],
    effectiveEnv: process.env,
  },
  daemonEnv: NodeJS.ProcessEnv = process.env,
) {
  const generationGuard = createWorkspaceGenerationGuard();
  const runtime = {
    workspaceId: 'selected',
    workspaceCwd: repo,
    primary: false,
    trusted,
    generationGuard,
    env,
  } as WorkspaceRuntime;
  const primary = {
    ...runtime,
    workspaceId: 'primary',
    workspaceCwd: directory,
    primary: true,
    env: {
      mode: 'parent-process' as const,
      overlayKeys: [],
      effectiveEnv: process.env,
    },
  };
  const app = express();
  app.use(express.json());
  registerWorkspaceQualifiedGitRoutes(app, {
    workspaceRegistry: createWorkspaceRegistry([primary, runtime]),
    gitState: {} as WorkspaceGitState,
    sendBridgeError,
    daemonEnv,
  });
  return { app, generationGuard };
}

describe('workspace Git ignore query', () => {
  // 【補足】クライアントが HTTP 接続を切ったら、実行中の git 問い合わせを中断（abort）することを検証する。
  // supertest では途中切断を表現できないため、実際に app.listen(0) でランダムポートに待ち受け、
  // fetch + AbortController で送信後に接続を切る。getGitIgnoredPaths は spy で
  // 「signal の abort イベントを待つだけの Promise」に差し替え、
  //   ready   = 問い合わせが始まった
  //   stopped = abort が伝わって cancelled() が呼ばれた
  // の 2 つの Promise で進行を同期している。stopped が解決しなければテストはタイムアウトで失敗する。
  // `let started!:` の `!` は「後で必ず代入される」とコンパイラに伝える明確な代入アサーション。
  it('aborts an active Git probe when the client disconnects', async () => {
    let started!: () => void;
    let cancelled!: () => void;
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    const stopped = new Promise<void>((resolve) => {
      cancelled = resolve;
    });
    const query = vi
      .spyOn(gitIgnored, 'getGitIgnoredPaths')
      .mockImplementationOnce(
        async (_cwd, _paths, _env, signal) =>
          new Promise((_resolve, reject) => {
            signal!.addEventListener(
              'abort',
              () => {
                cancelled();
                reject(signal!.reason);
              },
              { once: true },
            );
            started();
          }),
      );
    const { app } = mount();
    const server = app.listen(0, '127.0.0.1');
    const abort = new AbortController();
    try {
      await new Promise<void>((resolve) => server.once('listening', resolve));
      const address = server.address();
      if (!address || typeof address === 'string')
        throw new Error('No HTTP address');
      const response = fetch(
        `http://127.0.0.1:${address.port}/workspaces/selected/git/check-ignore`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ paths: ['file.ts'] }),
          signal: abort.signal,
        },
      ).catch((error: unknown) => error);
      await ready;
      abort.abort();
      await response;
      await stopped;
      expect(query).toHaveBeenCalledOnce();
    } finally {
      // 【補足】後始末: 接続をすべて閉じてからサーバーを停止する。closeAllConnections は
      // Node 18.2+ のメソッドなので、古い型定義でも動くよう `?.()`（存在すれば呼ぶ）で呼んでいる。
      abort.abort();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  // 【補足】getGitIgnoredPaths を直接呼び、spy した execFile に渡されたオプションを検査する。
  // timeout が 5 秒であること、呼び出し元の signal が（AbortSignal.any で合成された）子プロセス用
  // signal に伝播することを確認する。中断された場合も例外ではなく空配列で解決する（それまでの結果を返す）。
  it('passes the request abort signal to the Git child process', async () => {
    const exec = vi.mocked(execFile);
    exec.mockClear();
    const controller = new AbortController();
    const pending = getGitIgnoredPaths(
      repo,
      ['file.ts'],
      process.env,
      controller.signal,
    );
    const options = exec.mock.calls.at(-1)?.[2] as unknown as
      | { signal?: AbortSignal; timeout?: number }
      | undefined;
    expect(options?.timeout).toBe(5_000);
    expect(options?.signal?.aborted).toBe(false);
    controller.abort();
    expect(options?.signal?.aborted).toBe(true);
    await expect(pending).resolves.toEqual([]);
  });

  // 【補足】parent-process モードで effectiveEnv（環境のスナップショット）が無いランタイムでは、
  // デーモンの環境（daemonEnv）の HOME を使うので、そこの ~/.gitconfig にある
  // core.excludesFile（グローバル無視ファイル）が効くことを検証する。
  it('inherits daemon global excludes only for a parent-process runtime without a snapshot', async () => {
    const home = path.join(directory, 'daemon-home');
    await fs.mkdir(home);
    const excludes = path.join(home, 'excludes');
    await fs.writeFile(excludes, '*.daemon-global\n');
    await fs.writeFile(
      path.join(home, '.gitconfig'),
      `[core]\nexcludesFile = ${excludes}\n`,
    );
    const { app } = mount(
      true,
      { mode: 'parent-process', overlayKeys: [] },
      { ...process.env, HOME: home },
    );
    const response = await request(app)
      .post('/workspaces/selected/git/check-ignore')
      .send({ paths: ['ignored.daemon-global', 'source.ts'] });
    expect(response.status).toBe(200);
    expect(response.body.ignoredPaths).toEqual(['ignored.daemon-global']);
  });

  // 【補足】git 実行より前の段階（cwd の解決中）にクライアントが切断した場合、解決完了後も
  // git 問い合わせ自体を始めないことを検証する。resolveSessionManagedGitCwdForRoute を spy で
  // 「外から finish() で完了させる Promise」に差し替え、切断（res の 'close'）を待ってから完了させる。
  // setImmediate を 1 回待つのは、完了後の非同期処理（マイクロタスク）が進む機会を与えてから
  // 「呼ばれていない」ことを確認するため。
  it('skips Git probes when the client disconnects during cwd resolution', async () => {
    let started!: () => void;
    let closed!: () => void;
    let finish: (cwd: string) => void = () => {};
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    const disconnected = new Promise<void>((resolve) => {
      closed = resolve;
    });
    vi.spyOn(
      routeRuntime,
      'resolveSessionManagedGitCwdForRoute',
    ).mockImplementationOnce(async (_req, res) => {
      res.once('close', closed);
      started();
      return new Promise<string>((resolve) => {
        finish = resolve;
      });
    });
    const query = vi
      .spyOn(gitIgnored, 'getGitIgnoredPaths')
      .mockResolvedValueOnce([]);
    const { app } = mount();
    const server = app.listen(0, '127.0.0.1');
    const abort = new AbortController();
    try {
      await new Promise<void>((resolve) => server.once('listening', resolve));
      const address = server.address();
      if (!address || typeof address === 'string')
        throw new Error('No HTTP address');
      const response = fetch(
        `http://127.0.0.1:${address.port}/workspaces/selected/git/check-ignore`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ paths: ['file.ts'] }),
          signal: abort.signal,
        },
      ).catch((error: unknown) => error);
      await ready;
      abort.abort();
      await response;
      await disconnected;
      finish(repo);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(query).not.toHaveBeenCalled();
    } finally {
      finish(repo);
      abort.abort();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  // 【補足】runtime-overlay モードでは、選択ランタイムの環境スナップショット（effectiveEnv）
  // 「だけ」を git に渡し、デーモンの process.env を混ぜないことを検証する。スナップショットが
  // undefined なら空オブジェクト {} を渡す（デーモン環境へフォールバックしない）。
  // ワークスペースごとに異なる HOME・認証情報などが別ワークスペースに漏れないための分離。
  it.each([{ HOME: '/selected-workspace-home' }, undefined])(
    'uses only the selected runtime environment snapshot (%j)',
    async (env) => {
      const query = vi
        .spyOn(gitIgnored, 'getGitIgnoredPaths')
        .mockResolvedValueOnce([]);
      const { app } = mount(true, {
        mode: 'runtime-overlay',
        overlayKeys: [],
        effectiveEnv: env,
      });
      const response = await request(app)
        .post('/workspaces/selected/git/check-ignore')
        .send({ paths: ['file.ts'] });
      expect(response.status).toBe(200);
      expect(query).toHaveBeenCalledWith(
        repo,
        ['file.ts'],
        env ?? {},
        expect.any(AbortSignal),
      );
    },
  );

  // 【補足】git 問い合わせが失敗（出力上限超過など）したら 503 git_ignore_unavailable を返す。
  // 内部のエラーメッセージ（'Git output exceeded its limit'）はクライアントに出さない。
  it('reports an unavailable Git query as a service failure', async () => {
    vi.spyOn(gitIgnored, 'getGitIgnoredPaths').mockRejectedValueOnce(
      new Error('Git output exceeded its limit'),
    );
    const { app } = mount();
    const response = await request(app)
      .post('/workspaces/selected/git/check-ignore')
      .send({ paths: ['file.ts'] });
    expect(response.status).toBe(503);
    expect(response.body).toEqual({
      code: 'git_ignore_unavailable',
      error: 'Git ignore status is unavailable',
    });
  });

  // 【補足】1 リクエストあたりのパス数の上限は 256 件ちょうどまで受け付ける（境界値テスト。
  // 257 件で 400 になることは下の 'rejects invalid path batches' で確認している）。
  it('accepts exactly 256 paths', async () => {
    await fs.writeFile(path.join(repo, '.gitignore'), '*.log\n');
    const { app } = mount();
    const paths = Array.from(
      { length: 256 },
      (_, index) => `file-${index}.log`,
    );
    const response = await request(app)
      .post('/workspaces/selected/git/check-ignore')
      .send({ paths });
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ v: 1, ignoredPaths: paths });
  });

  // 【補足】サブモジュール（ここでは vendor を入れ子リポジトリとして add）配下のパスを含めると、
  // git check-ignore はバッチ全体を「is in submodule」でエラー終了する。二分探索で問題のパスを
  // 切り離し、前後のパス（ignored.log / another.log）の判定結果は失わないことを検証する。
  // コミット時の `-c core.hooksPath=/dev/null` はホストのフック設定の影響を避けるため。
  it('retains parent ignore verdicts around a submodule path', async () => {
    await fs.writeFile(path.join(repo, '.gitignore'), '*.log\n');
    const vendor = path.join(repo, 'vendor');
    await fs.mkdir(vendor);
    execFileSync('git', ['init', '--quiet'], { cwd: vendor });
    await fs.writeFile(path.join(vendor, 'module.ts'), 'module');
    execFileSync('git', ['add', 'module.ts'], { cwd: vendor });
    execFileSync(
      'git',
      [
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@example.com',
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'commit.gpgsign=false',
        'commit',
        '--quiet',
        '-m',
        'module',
      ],
      { cwd: vendor },
    );
    git('add', 'vendor');
    expect(
      await getGitIgnoredPaths(
        repo,
        ['ignored.log', 'vendor/module.ts', 'another.log'],
        process.env,
      ),
    ).toEqual(['ignored.log', 'another.log']);
  });

  // 【補足】collectGitIgnoredPaths を直接呼ぶ単体テスト。query は常に「beyond a symbolic link」で
  // 失敗する（終了コード 128）ので二分探索が延々と続きうるが、git 呼び出し回数が上限（32 回）以内に
  // 収まり、それまでに判明した結果（ignored.log）は保持されることを検証する。
  it('bounds recursive isolation and retains known results', async () => {
    const query = vi.fn(async () => ({
      exitCode: 128,
      stdout: './ignored.log\0',
      stderr: 'beyond a symbolic link',
    }));
    const paths = [
      'ignored.log',
      ...Array.from({ length: 255 }, (_, index) => `link/file-${index}.ts`),
    ];
    expect(
      await collectGitIgnoredPaths(paths, query, AbortSignal.timeout(1_000)),
    ).toEqual(['ignored.log']);
    expect(query.mock.calls.length).toBeLessThanOrEqual(32);
  });

  // 【補足】全バッチで共有する期限（AbortSignal.timeout(25ms)）に達したら、残りのバッチ
  // （unqueried.ts）は問い合わせずに打ち切り、それまでの結果（known.log）を返すことを検証する。
  // batchSize = 1 にして 1 パスずつ問い合わせさせ、2 回目の問い合わせは期限まで待ってから失敗する。
  it('stops on its shared deadline without losing earlier results', async () => {
    const signal = AbortSignal.timeout(25);
    const query = vi.fn(async (paths: readonly string[]) => {
      if (paths[0] === 'known.log')
        return { exitCode: 0, stdout: './known.log\0', stderr: '' };
      await new Promise<void>((resolve) =>
        signal.addEventListener('abort', () => resolve(), { once: true }),
      );
      throw signal.reason;
    });
    expect(
      await collectGitIgnoredPaths(
        ['known.log', 'unknown.ts', 'unqueried.ts'],
        query,
        signal,
        1,
      ),
    ).toEqual(['known.log']);
    expect(query).toHaveBeenCalledTimes(2);
  });

  // 【補足】git 問い合わせの実行中にランタイムの世代が閉じた場合、結果が返ってきても古い
  // ランタイムの結果は返さず 503 workspace_runtime_unavailable（Retry-After: 1 で再試行を促す）
  // にすることを検証する。
  it('rejects generation closure after an in-flight probe', async () => {
    let finish: (paths: string[]) => void = () => {};
    let started: () => void = () => {};
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    vi.spyOn(gitIgnored, 'getGitIgnoredPaths').mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
          started();
        }),
    );
    const { app, generationGuard } = mount();
    const response = request(app)
      .post('/workspaces/selected/git/check-ignore')
      .send({ paths: ['file.ts'] })
      .then((result) => result);
    await ready;
    generationGuard.close();
    finish([]);
    const result = await response;
    expect(result.status).toBe(503);
    expect(result.body.code).toBe('workspace_runtime_unavailable');
    expect(result.headers['retry-after']).toBe('1');
  });
  // 【補足】本物の git の無視ルールに従うことの総合テスト:
  //   - tracked.log は *.log に一致するが `add -f` で追跡済みなので無視されない
  //   - cache/ ディレクトリ配下は無視される
  //   - .qwenignore（Qwen Code 独自の無視ファイル）は git の判定には影響しない（source.ts は返らない）
  //   - ネストした .gitignore の否定パターン `!keep.tmp` で keep.tmp は除外される
  //   - 空白・改行を含むパスも NUL 区切り（-z）で正しく扱える
  it('uses real Git rules and preserves tracked and explicitly included paths', async () => {
    await fs.writeFile(path.join(repo, '.gitignore'), '*.log\ncache/\n');
    await fs.writeFile(path.join(repo, 'tracked.log'), 'tracked');
    git('add', '-f', 'tracked.log');
    await fs.mkdir(path.join(repo, 'nested'));
    await fs.writeFile(
      path.join(repo, 'nested/.gitignore'),
      '*.tmp\n!keep.tmp\n',
    );
    await fs.writeFile(path.join(repo, '.qwenignore'), 'source.ts\n');
    const paths = [
      'tracked.log',
      'ignored.log',
      'cache/script.py',
      'source.ts',
      'nested/drop.tmp',
      'nested/keep.tmp',
      'space and\nnewline.log',
    ];
    const { app } = mount();
    const response = await request(app)
      .post('/workspaces/selected/git/check-ignore')
      .send({ paths });
    expect(response.status).toBe(200);
    expect(response.body.ignoredPaths).toEqual([
      'ignored.log',
      'cache/script.py',
      'nested/drop.tmp',
      'space and\nnewline.log',
    ]);
    expect(response.headers['cache-control']).toBe('no-store');
  });

  // 【補足】HOME 配下の ~/.gitconfig にあるグローバル excludes は尊重する一方、GIT_DIR /
  // GIT_INDEX_FILE のような「対象リポジトリを別の場所に向ける」環境変数は gitEnv() で除去され
  // 無視されることを検証する（これらが効くと存在しないパスを見て失敗するはず）。
  it('honors global excludes and ignores inherited Git repository redirects', async () => {
    const home = path.join(directory, 'home');
    await fs.mkdir(home);
    const excludes = path.join(home, 'excludes');
    await fs.writeFile(excludes, '*.global\n');
    await fs.writeFile(
      path.join(home, '.gitconfig'),
      `[core]\nexcludesFile = ${excludes}\n`,
    );
    const env = {
      ...process.env,
      HOME: home,
      GIT_DIR: '/does-not-exist',
      GIT_INDEX_FILE: '/does-not-exist',
    };
    expect(
      await getGitIgnoredPaths(repo, ['file.global', 'normal.ts'], env),
    ).toEqual(['file.global']);
  });

  // 【補足】Git リポジトリ外（directory 直下）では「not a git repository」を無視対象なしとして扱い、
  // エラーにせず空配列を返す。
  it('retains contained files outside a Git repository', async () => {
    expect(
      await getGitIgnoredPaths(directory, ['normal.ts'], process.env),
    ).toEqual([]);
  });

  // 【補足】シンボリックリンク（link -> source）を経由するパスは git が「beyond a symbolic link」で
  // バッチ全体を失敗させる。二分探索でそのパスだけを除外し、他の判定結果を保持することを検証する。
  it('keeps ignore verdicts when another path crosses a symbolic link', async () => {
    await fs.writeFile(path.join(repo, '.gitignore'), '*.log\n');
    await fs.mkdir(path.join(repo, 'source'));
    await fs.symlink('source', path.join(repo, 'link'), 'dir');
    expect(
      await getGitIgnoredPaths(
        repo,
        ['first.log', 'link/file.ts', 'last.log'],
        process.env,
      ),
    ).toEqual(['first.log', 'last.log']);
  });

  // 【補足】リンクされた worktree（`git worktree add --detach`）をワークスペースにした場合も、
  // その worktree のインデックス（tracked.log は追跡済み）と無視ルールで判定されることを検証する。
  it('uses a linked worktree index and ignore rules', async () => {
    await fs.writeFile(path.join(repo, '.gitignore'), '*.log\n');
    await fs.writeFile(path.join(repo, 'tracked.log'), 'tracked');
    git('add', '-f', '.gitignore', 'tracked.log');
    git(
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.com',
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '--quiet',
      '-m',
      'fixture',
    );
    const worktree = path.join(directory, 'worktree');
    git(
      '-c',
      'core.hooksPath=/dev/null',
      'worktree',
      'add',
      '--quiet',
      '--detach',
      worktree,
    );
    expect(
      await getGitIgnoredPaths(
        worktree,
        ['tracked.log', 'new.log'],
        process.env,
      ),
    ).toEqual(['new.log']);
  });

  // 【補足】不正なパス一覧を 400 で拒否する表駆動テスト: 絶対パス、`..` による脱出、
  // Windows のドライブレター、バックスラッシュ、NUL 文字、'.'、文字列以外（42）、257 件（上限超過）。
  // it.each の各行は配列として展開されて引数になるので、`(...paths)` で受けると
  // 行の配列そのものがリクエストの paths になる（最後の行は 257 要素の配列）。
  it.each([
    ['/outside/file'],
    ['../outside'],
    ['nested/../../outside'],
    ['C:/outside'],
    ['a\\b'],
    ['nul\0file'],
    ['.'],
    [42],
    Array.from({ length: 257 }, () => 'file'),
  ])('rejects invalid path batches: %j', async (...paths) => {
    const { app } = mount();
    expect(
      (
        await request(app)
          .post('/workspaces/selected/git/check-ignore')
          .send({ paths })
      ).status,
    ).toBe(400);
  });

  // 【補足】ランタイム選択の失敗系をまとめて確認: 未信頼 → 403、未知の ID → 400、
  // 世代が閉じている → 503 + Retry-After: 1。
  it('rejects an untrusted, unknown or closed runtime', async () => {
    const { app } = mount(false);
    expect(
      (
        await request(app)
          .post('/workspaces/selected/git/check-ignore')
          .send({ paths: [] })
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .post('/workspaces/missing/git/check-ignore')
          .send({ paths: [] })
      ).status,
    ).toBe(400);
    const closed = mount();
    closed.generationGuard.close();
    const response = await request(closed.app)
      .post('/workspaces/selected/git/check-ignore')
      .send({ paths: [] });
    expect(response.status).toBe(503);
    expect(response.body.code).toBe('workspace_runtime_unavailable');
    expect(response.headers['retry-after']).toBe('1');
  });

  // 【補足】?cwd= で指定したディレクトリを検証すること: 選択ワークスペース（repo）の外
  // （親の directory = プライマリの場所）は 400 にし、プライマリへフォールバックしない。
  // 一方 repo 内のサブディレクトリなら受け付け、そこを基準に判定する（nested/.gitignore が効く）。
  it('validates the requested cwd instead of falling back to the primary', async () => {
    const { app } = mount();
    expect(
      (
        await request(app)
          .post('/workspaces/selected/git/check-ignore')
          .query({ cwd: directory })
          .send({ paths: [] })
      ).status,
    ).toBe(400);
    await fs.mkdir(path.join(repo, 'nested'));
    await fs.writeFile(path.join(repo, 'nested/.gitignore'), '*.tmp\n');
    const response = await request(app)
      .post('/workspaces/selected/git/check-ignore')
      .query({ cwd: path.join(repo, 'nested') })
      .send({ paths: ['file.tmp'] });
    expect(response.status).toBe(200);
    expect(response.body.ignoredPaths).toEqual(['file.tmp']);
  });
});
