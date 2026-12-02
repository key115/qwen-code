/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: routes/workspace-git-worktrees.ts の registerWorkspaceQualifiedGitWorktreeRoutes()
// が登録する Git worktree 管理ルート（一覧 `GET .../git/worktrees`、状態 `GET .../git/worktrees/status`、
// 削除 `POST .../git/worktrees/remove`）の単体テスト（git コマンドはすべてモック版）。
// 実 git を使う結合テストは隣の workspace-git-worktrees.real-git.test.ts にある。
// 削除ルートの安全設計（force 無しの 1 回目で「失われるもの」をすべて列挙して 409 で止める、
// 実行中セッション・ロック・サブモジュール・ブランチに無いコミット等の保護、prunable な登録に対する
// シールドロック＋ `git worktree prune` のフォールバック、リポジトリ単位の直列化）を重点的に検証する。
// モックしても、ルートが fs で `.git` の有無を確認するため、worktree のパスは一時ディレクトリに実在させている。
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import express from 'express';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  commitIsReachable,
  dryRunGitWorktreePrune,
  listGitWorktrees,
  lockGitWorktree,
  pruneGitWorktrees,
  removeGitWorktree,
  unlockGitWorktree,
  worktreeAdminHoldsModules,
  worktreeHoldsSubmodules,
} from '@qwen-code/qwen-code-core/utils/git-worktrees.js';
import { getGitWorkingTreeStatus } from '@qwen-code/qwen-code-core/utils/gitDiff.js';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import { sendBridgeError } from '../server/error-response.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { createWorkspaceRuntimeSessionService } from '../workspace-runtime-storage.js';
import { readWorktreeSessionStrict } from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';
import {
  PRUNE_GUARD_REASON,
  pruneTurnsHeld,
  registerWorkspaceQualifiedGitWorktreeRoutes,
} from './workspace-git-worktrees.js';

// Spread over the real module rather than replacing it: `realpathOrSelf` is
// a pure path helper the route compares paths with, and a stub for it would
// make every comparison here agree with itself for the wrong reason.
//
// 日本語
// 実モジュールを置き換えるのではなく、その上にスプレッドで重ねる: `realpathOrSelf` はルートがパス比較に使う
// 純粋なパスヘルパーであり、それをスタブにすると、ここでの比較がすべて誤った理由で自分自身と一致してしまう。
vi.mock('@qwen-code/qwen-code-core/utils/git-worktrees.js', async (real) => ({
  ...(await real<
    typeof import('@qwen-code/qwen-code-core/utils/git-worktrees.js')
  >()),
  commitIsReachable: vi.fn(),
  listGitWorktrees: vi.fn(),
  lockGitWorktree: vi.fn(),
  pruneGitWorktrees: vi.fn(),
  dryRunGitWorktreePrune: vi.fn(),
  removeGitWorktree: vi.fn(),
  unlockGitWorktree: vi.fn(),
  worktreeAdminHoldsModules: vi.fn(),
  worktreeHoldsSubmodules: vi.fn(),
}));
// The real reader, wrapped: a writer racing the read is a timing, and only a
// queued answer makes it happen on every run.
// 実物の読み取り関数をラップしたもの: 読み取りと競合する書き込みはタイミングの問題であり、
// キューに積んだ応答（mockImplementationOnce 等）だけが、それを毎回の実行で確実に起こせる。
vi.mock(
  '@qwen-code/qwen-code-core/services/worktreeSessionService.js',
  async (real) => {
    const actual =
      await real<
        typeof import('@qwen-code/qwen-code-core/services/worktreeSessionService.js')
      >();
    return {
      ...actual,
      readWorktreeSessionStrict: vi.fn(actual.readWorktreeSessionStrict),
    };
  },
);
// 【補足】作業ツリーの状態取得（git status 相当）は丸ごとモックし、テストごとに返す状態を指定する。
vi.mock('@qwen-code/qwen-code-core/utils/gitDiff.js', () => ({
  getGitWorkingTreeStatus: vi.fn(),
}));

const listMock = vi.mocked(listGitWorktrees);
const pruneMock = vi.mocked(pruneGitWorktrees);
const removeMock = vi.mocked(removeGitWorktree);
const lockMock = vi.mocked(lockGitWorktree);
const unlockMock = vi.mocked(unlockGitWorktree);
const reachableMock = vi.mocked(commitIsReachable);
const submodulesMock = vi.mocked(worktreeHoldsSubmodules);
const adminModulesMock = vi.mocked(worktreeAdminHoldsModules);
const dryRunMock = vi.mocked(dryRunGitWorktreePrune);
const statusMock = vi.mocked(getGitWorkingTreeStatus);

// 【補足】ルート登録時に mutate() へ渡されたオプションを記録する素通しのゲート。
// 破壊的な削除ルートが strict（明示的なトークン必須）で登録されていることの検証に使う。
const mutateOptions: Array<{ strict?: boolean } | undefined> = [];
const passthroughMutate = (opts?: { strict?: boolean }) => {
  mutateOptions.push(opts);
  return ((_req: unknown, _res: unknown, next: () => void) => next()) as never;
};

// The route asks the filesystem whether a listed worktree still has a
// `.git` to read before probing its state, so the fixture paths have to be
// real even though every git command is mocked.
//
// 日本語
// ルートは、一覧にある worktree の状態を調べる前に、その worktree にまだ読める `.git` があるかを
// ファイルシステムに問い合わせる。そのため git コマンドはすべてモックしていても、フィクスチャのパスは実在させる必要がある。
const ROOT = fs.realpathSync(
  fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-wt-routes-mocked-')),
);
const LINKED_PATH = path.join(ROOT, '.qwen', 'worktrees', 'swift-fox');

afterAll(() => {
  fs.rmSync(ROOT, { recursive: true, force: true });
});

// 【補足】フィクスチャ: MAIN はメインの作業ツリー（リポジトリ本体）、LINKED は管理ディレクトリ
// （.qwen/worktrees/）配下の qwen 管理の worktree、OUTSIDE は管理ディレクトリ外のデタッチ HEAD の worktree。
// CLEAN は変更が何も無い作業ツリーの状態。
const MAIN = {
  path: ROOT,
  head: 'a'.repeat(40),
  branch: 'main',
  detached: false,
  bare: false,
  isMain: true,
};
const LINKED = {
  path: LINKED_PATH,
  head: 'b'.repeat(40),
  branch: 'qwen/swift-fox',
  detached: false,
  bare: false,
  isMain: false,
};
const OUTSIDE = {
  path: '/elsewhere/scratch',
  head: 'c'.repeat(40),
  branch: null,
  detached: true,
  bare: false,
  isMain: false,
};

const CLEAN = {
  branch: 'qwen/swift-fox',
  detached: false,
  hasHead: true,
  hasUpstream: false,
  ahead: 0,
  behind: 0,
  staged: 0,
  unstaged: 0,
  untracked: 0,
  conflicted: 0,
  stashCount: 0,
};

// 【補足】テスト用ランタイムを作る。liveSessions はブリッジが返す実行中セッション（worktree 内で
// 動いているものは worktree.path を持つ）で、削除ルートの「実行中セッションがある worktree は消さない」検証に使う。
function runtime(
  workspaceId: string,
  workspaceCwd: string,
  trusted: boolean,
  liveSessions: Array<{
    sessionId: string;
    worktree?: { path: string };
  }> = [],
  // `live-conversation` provenance is what the registry calls internal, and
  // internal entries are the ones `listEntries` / `list` leave out.
  // `live-conversation` という由来（provenance）は、レジストリが内部（internal）と呼ぶものであり、
  // 内部エントリは `listEntries` / `list` が除外するものである。
  internal = false,
): WorkspaceRuntime {
  return {
    workspaceId,
    workspaceCwd,
    primary: workspaceId === 'primary',
    trusted,
    ...(internal ? { provenance: 'live-conversation' } : {}),
    // Session state under this suite's own temp root: the removal gate reads
    // session sidecars, and without this it would read the real home's.
    // セッション状態はこのスイート専用の一時ルートの下に置く: 削除の関門はセッションのサイドカーファイルを
    // 読むので、これが無いと実際のホームディレクトリのものを読んでしまう。
    sessionRuntimeBaseDir: path.join(ROOT, '.session-runtime'),
    env: { mode: 'parent-process', overlayKeys: [], effectiveEnv: {} },
    bridge: {
      publishWorkspaceEvent: vi.fn(),
      // The real bridge is bound to one workspace and answers `[]` for any
      // other cwd, so the fake has to honour its argument — otherwise a
      // caller that asks the wrong bridge the wrong question still gets
      // sessions back here while getting nothing in production.
      // 本物のブリッジは 1 つのワークスペースに結び付いており、他の cwd には `[]` を返す。そのため偽物も
      // 引数を尊重しなければならない — さもないと、間違ったブリッジに間違った問い合わせをした呼び出し元が、
      // 本番では何も得られないのに、ここではセッションを受け取れてしまう。
      listWorkspaceSessions: (cwd: string) =>
        cwd === workspaceCwd ? liveSessions : [],
    } as unknown as AcpSessionBridge,
  } as unknown as WorkspaceRuntime;
}

/**
 * A runtime whose environment is an object of its own.
 *
 * Every other fixture carries an equal empty one, so an environment dropped
 * or swapped on its way to git passes an equality check; identity is what
 * tells "this workspace's environment" from "an environment".
 *
 * 日本語
 * 環境変数オブジェクトとして自分専用のものを持つランタイム。
 *
 * 他のフィクスチャはすべて等価な空オブジェクトを持つので、git に渡る途中で環境が落ちたり
 * 差し替わったりしても等価性チェックは通ってしまう。「このワークスペースの環境」と「何らかの環境」を
 * 区別できるのは同一性（toBe による参照比較）である。
 */
function runtimeWithOwnEnv(workspaceId: string, workspaceCwd: string) {
  const rt = runtime(workspaceId, workspaceCwd, true);
  const effectiveEnv = { QWEN_FIXTURE_WORKSPACE: workspaceId };
  (rt as unknown as { env: { effectiveEnv: object } }).env = {
    ...rt.env,
    effectiveEnv,
  };
  return { rt, effectiveEnv };
}

function registry(runtimes: WorkspaceRuntime[]): WorkspaceRegistry {
  return createWorkspaceRegistry(runtimes);
}

// 【補足】ルートを登録したアプリとレジストリを返す（レジストリを操作するテスト用）。mount() はアプリだけを返す簡易版。
function mountWithRegistry(runtimes: WorkspaceRuntime[]) {
  const workspaceRegistry = registry(runtimes);
  const app = express();
  app.use(express.json());
  registerWorkspaceQualifiedGitWorktreeRoutes(app, {
    workspaceRegistry,
    sendBridgeError,
    mutate: passthroughMutate,
  });
  return { app, workspaceRegistry };
}

function mount(runtimes: WorkspaceRuntime[]) {
  return mountWithRegistry(runtimes).app;
}

describe('workspace git worktree routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mutateOptions.length = 0;
    // Rebuilt rather than topped up: a test that leaves a `.git` *directory*
    // behind would make every later one fail writing the gitfile.
    // 追記ではなく作り直す: `.git` を「ディレクトリ」として残したテストがあると、以降のすべてのテストが
    // gitfile（`gitdir: ...` を書いたファイル）の書き込みに失敗してしまう。
    fs.rmSync(LINKED_PATH, { recursive: true, force: true });
    fs.mkdirSync(LINKED_PATH, { recursive: true });
    fs.writeFileSync(path.join(LINKED_PATH, '.git'), 'gitdir: /somewhere\n');
    listMock.mockResolvedValue([MAIN, LINKED, OUTSIDE]);
    statusMock.mockResolvedValue(CLEAN);
    // git deletes the checkout as part of a successful removal, so the fake
    // has to as well: the route reports whether the directory outlived the
    // registration, and a fake that never deletes would make every success
    // look like a removal git could not finish.
    // git は削除成功の一部としてチェックアウトも消すので、偽物もそうしなければならない: ルートは
    // ディレクトリが登録より長生きしたかを報告するので、決して消さない偽物では、すべての成功が
    // 「git が完了できなかった削除」に見えてしまう。
    removeMock.mockImplementation(async (_cwd, target) => {
      fs.rmSync(target, { recursive: true, force: true });
    });
    lockMock.mockResolvedValue(undefined);
    unlockMock.mockResolvedValue(undefined);
    // Detached entries are the exception, so the default is "some ref has it".
    // デタッチ状態のエントリは例外的なので、既定は「どこかの参照（ref）がそのコミットを持っている」とする。
    reachableMock.mockResolvedValue(true);
    submodulesMock.mockResolvedValue('absent');
    adminModulesMock.mockResolvedValue('absent');
    // Shielded, so git says it would drop only the entry that was asked for,
    // and names it as that entry rather than merely counting one.
    // シールド済みなので、git は要求されたエントリだけを削除すると答え、しかも件数だけでなく
    // そのエントリそのものとして名前を挙げる（dry run の既定結果）。
    dryRunMock.mockResolvedValue([
      { id: 'swift-fox', worktreePath: LINKED_PATH },
    ]);
    pruneMock.mockResolvedValue(undefined);
  });

  // 【補足】選択したワークスペースの worktree 一覧を返し、ワークスペース自身の worktree に isWorkspace: true、
  // 管理ディレクトリ配下のものに slug（ディレクトリ名）を付けることを検証する。
  it('lists worktrees of the selected workspace with workspace and slug marks', async () => {
    const app = mount([
      runtime('primary', '/work/other', true),
      runtime('secondary', ROOT, true),
    ]);
    const response = await request(app).get(
      '/workspaces/secondary/git/worktrees',
    );
    expect(response.status).toBe(200);
    expect(listMock).toHaveBeenCalledWith(ROOT, {});
    expect(response.body).toEqual({
      v: 1,
      workspaceCwd: ROOT,
      available: true,
      worktrees: [
        { ...MAIN, isWorkspace: true },
        { ...LINKED, isWorkspace: false, slug: 'swift-fox' },
        { ...OUTSIDE, isWorkspace: false },
      ],
    });
  });

  // 【補足】名前が `..` で始まる管理 worktree（`..data`）も親ディレクトリと誤認せず slug を付けることを検証する。
  it('names a managed worktree whose own name begins with two dots', async () => {
    // `..data` sits inside the managed directory, so it has a slug; a
    // prefix test on the relative path reads it as the parent and drops it.
    // `..data` は管理ディレクトリの内側にあるので slug を持つ。相対パスに対する接頭辞判定（`..` で始まるか）だと、
    // それを親ディレクトリと読み違えて落としてしまう。
    const dotted = {
      ...LINKED,
      path: path.join(ROOT, '.qwen', 'worktrees', '..data'),
    };
    listMock.mockResolvedValue([MAIN, dotted]);
    const app = mount([runtime('primary', ROOT, true)]);

    const response = await request(app).get(
      '/workspaces/primary/git/worktrees',
    );

    expect(response.body.worktrees[1].slug).toBe('..data');
  });

  // 【補足】git が一覧を取得できない（Git リポジトリでない等）場合は available:false の 200 を返すことを検証する。
  it('reports available:false when git cannot list the repository', async () => {
    listMock.mockRejectedValue(new Error('not a git repository'));
    const app = mount([runtime('primary', ROOT, true)]);
    const response = await request(app).get(
      '/workspaces/primary/git/worktrees',
    );
    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      v: 1,
      workspaceCwd: ROOT,
      available: false,
      worktrees: [],
    });
  });

  // 【補足】未信頼ワークスペースは git を呼ぶ前に 403 で拒否することを検証する。
  it('refuses an untrusted workspace', async () => {
    const app = mount([runtime('primary', ROOT, false)]);
    const response = await request(app).get(
      '/workspaces/primary/git/worktrees',
    );
    expect(response.status).toBe(403);
    expect(listMock).not.toHaveBeenCalled();
  });

  // 【補足】破壊的な削除ルートが mutate({ strict: true }) で登録されていることを検証する。
  it('runs the destructive route behind the strict mutation gate', async () => {
    mount([runtime('primary', ROOT, true)]);
    // The strict gate is what demands an explicit mutation token; registering
    // without it would let a plain request delete a worktree.
    // strict ゲートこそが明示的な変更用トークンを要求するものであり、それ無しで登録すると、
    // 普通のリクエストで worktree を削除できてしまう。
    expect(mutateOptions).toEqual([{ strict: true }]);
  });

  // 【補足】status / remove ルートも未信頼ワークスペースを 403 で拒否し、git に到達しないことを検証する。
  it('refuses an untrusted workspace on the status and remove routes', async () => {
    const app = mount([runtime('primary', ROOT, false)]);

    const status = await request(app).get(
      `/workspaces/primary/git/worktrees/status?path=${encodeURIComponent(LINKED.path)}`,
    );
    expect(status.status).toBe(403);

    const removal = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: LINKED.path });
    expect(removal.status).toBe(403);

    // Neither route reached git at all.
    // どちらのルートも git には一切到達していない。
    expect(listMock).not.toHaveBeenCalled();
    expect(removeMock).not.toHaveBeenCalled();
  });

  // 【補足】一覧取得の途中で世代が閉じた（ワークスペースが差し替えられた）場合に 503 を返し、
  // 古い一覧を返さないことを検証する。assertOpen は 1 回目だけ成功し、2 回目以降は例外を投げる。
  it('answers runtime-unavailable when the generation closes mid-flight', async () => {
    // Open when the handler starts, closed by the time git answers: the
    // workspace was replaced while the listing ran.
    // ハンドラー開始時は開いており、git が応答する時点では閉じている: 一覧取得の実行中にワークスペースが差し替えられた状況。
    const assertOpen = vi
      .fn()
      .mockImplementationOnce(() => {})
      .mockImplementation(() => {
        throw Object.assign(new Error('generation closed'), {
          code: 'workspace_generation_closed',
        });
      });
    const guarded = {
      ...runtime('primary', ROOT, true),
      generationGuard: { assertOpen },
    } as unknown as WorkspaceRuntime;
    const app = mount([guarded]);

    const listing = await request(app).get('/workspaces/primary/git/worktrees');
    expect(listing.status).toBe(503);
    expect(listing.body.code).toBe('workspace_runtime_unavailable');
    expect(listing.body.worktrees).toBeUndefined();
  });

  // 【補足】一覧にある worktree の作業ツリー状態を返すこと、no-store / nosniff ヘッダー、ワークスペース固有の環境変数で
  // git を実行すること、一覧に無いパスは 404 worktree_not_found、path 未指定は 400 になることを検証する。
  it('returns the working-tree status of a listed worktree only', async () => {
    statusMock.mockResolvedValue({
      ...CLEAN,
      staged: 1,
      unstaged: 2,
      untracked: 3,
      conflicted: 4,
      ahead: 5,
      behind: 6,
    });
    const { rt, effectiveEnv } = runtimeWithOwnEnv('primary', ROOT);
    const app = mount([rt]);
    const ok = await request(app).get(
      `/workspaces/primary/git/worktrees/status?path=${encodeURIComponent(LINKED.path)}`,
    );
    expect(ok.status).toBe(200);
    // Every forwarded field, with a distinct value each: against an all-zero
    // fixture any of them could be forwarded as a constant unnoticed.
    // 転送されるすべてのフィールドを、それぞれ異なる値で検証する: すべて 0 のフィクスチャでは、
    // どれかが定数として転送されていても気付けない。
    expect(ok.body).toEqual({
      v: 1,
      path: LINKED.path,
      available: true,
      branch: 'qwen/swift-fox',
      detached: false,
      hasHead: true,
      staged: 1,
      unstaged: 2,
      untracked: 3,
      conflicted: 4,
      ahead: 5,
      behind: 6,
    });
    // Working-tree state goes stale the moment anything writes to the
    // checkout, so it is never a cacheable answer.
    // 作業ツリーの状態はチェックアウトに何かが書き込まれた瞬間に古くなるので、キャッシュ可能な応答には決してならない。
    expect(ok.headers['cache-control']).toBe('no-store');
    expect(ok.headers['x-content-type-options']).toBe('nosniff');
    // In this workspace's environment, not the daemon's: a git child that
    // inherits the process's instead runs under whatever `GIT_DIR` the
    // daemon was started with, and answers about that repository.
    // デーモンの環境ではなく、このワークスペースの環境で実行する: プロセスの環境を継承した git 子プロセスは、
    // デーモン起動時の `GIT_DIR` の下で動き、そのリポジトリについて答えてしまう。
    expect(statusMock).toHaveBeenCalledTimes(1);
    expect(statusMock.mock.calls[0]?.[0]).toBe(LINKED.path);
    expect(statusMock.mock.calls[0]?.[1]?.env).toBe(effectiveEnv);

    const unknown = await request(app).get(
      '/workspaces/primary/git/worktrees/status?path=%2Fnot%2Fa%2Fworktree',
    );
    expect(unknown.status).toBe(404);
    expect(unknown.body.code).toBe('worktree_not_found');
    expect(statusMock).toHaveBeenCalledTimes(1);

    const missing = await request(app).get(
      '/workspaces/primary/git/worktrees/status',
    );
    expect(missing.status).toBe(400);
  });

  // 【補足】コミットが 1 つも無いリポジトリ（unborn HEAD）の hasHead: false がそのまま返ることを検証する。
  it('forwards an unborn HEAD as hasHead: false', async () => {
    // The composer keys its worktree eligibility on this field; a
    // constant-true forward would send a no-commit repo to a create
    // path the daemon refuses.
    // コンポーザー（入力欄）は worktree が使えるかどうかをこのフィールドで判定する。常に true を転送すると、
    // コミットの無いリポジトリを、デーモンが拒否する作成経路へ送ってしまう。
    statusMock.mockResolvedValue({ ...CLEAN, branch: 'main', hasHead: false });
    const app = mount([runtime('primary', ROOT, true)]);
    const ok = await request(app).get(
      `/workspaces/primary/git/worktrees/status?path=${encodeURIComponent(LINKED.path)}`,
    );
    expect(ok.status).toBe(200);
    expect(ok.body.hasHead).toBe(false);
  });

  // 【補足】変更が無くセッションも無い linked worktree は force 無しで削除され、{ removed: true, path } を返すことを検証する。
  // removeGitWorktree にはリポジトリルート・対象パス・{ force: false }・ワークスペースの環境変数が渡る。
  it('removes a clean, idle linked worktree', async () => {
    const app = mount([runtime('primary', ROOT, true)]);
    const response = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: LINKED.path });
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ removed: true, path: LINKED.path });
    expect(removeMock).toHaveBeenCalledWith(
      ROOT,
      LINKED.path,
      { force: false },
      {},
    );
  });

  // 【補足】force 指定でも、メインの worktree（409 worktree_is_main）や、登録済みワークスペースそのものである
  // worktree（409 worktree_is_workspace）は決して削除しないことを検証する。
  it('never removes the main worktree or a registered workspace', async () => {
    const app = mount([
      runtime('primary', ROOT, true),
      runtime('secondary', OUTSIDE.path, true),
    ]);
    const main = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: MAIN.path, force: true });
    expect(main.status).toBe(409);
    expect(main.body.code).toBe('worktree_is_main');

    const workspace = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: OUTSIDE.path, force: true });
    expect(workspace.status).toBe(409);
    expect(workspace.body.code).toBe('worktree_is_workspace');
    expect(removeMock).not.toHaveBeenCalled();
  });

  // 【補足】未コミット変更がある worktree は 1 回目（force 無し）で 409 worktree_dirty と変更数を返し、
  // 2 回目（force: true）で強制削除されることを検証する（「2 回目のクリック」の安全設計）。
  it('refuses a dirty worktree until force is given, then force-removes it', async () => {
    statusMock.mockResolvedValue({ ...CLEAN, unstaged: 2, untracked: 1 });
    const app = mount([runtime('primary', ROOT, true)]);
    const refused = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: LINKED.path });
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ code: 'worktree_dirty', changes: 3 });
    expect(removeMock).not.toHaveBeenCalled();

    const forced = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: LINKED.path, force: true });
    expect(forced.status).toBe(200);
    expect(removeMock).toHaveBeenCalledWith(
      ROOT,
      LINKED.path,
      { force: true },
      {},
    );
  });

  // 【補足】その worktree 内で実行中のセッションがある場合は 409 worktree_in_use とセッション数を返すことを検証する。
  // 別 worktree のセッション（s2）や worktree 外のセッション（s3）は数えない。
  it('refuses a worktree with live sessions until force is given', async () => {
    const app = mount([
      runtime('primary', ROOT, true, [
        { sessionId: 's1', worktree: { path: LINKED.path } },
        {
          sessionId: 's2',
          worktree: { path: '/work/main/.qwen/worktrees/other' },
        },
        { sessionId: 's3' },
      ]),
    ]);
    const refused = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: LINKED.path });
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({
      code: 'worktree_in_use',
      sessions: 1,
    });
    // Clean, so there is nothing else to warn about.
    // 変更は無いので、他に警告すべきことはない（changes は含まれない）。
    expect(refused.body.changes).toBeUndefined();

    const forced = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: LINKED.path, force: true });
    expect(forced.status).toBe(200);
  });

  // 【補足】別のワークスペースのランタイムが抱えるセッションも数えることを検証する（ランタイムをまたいだ集計）。
  it('counts a session that belongs to another registered workspace', async () => {
    // The worktree is not itself a registered workspace, so the
    // `worktree_is_workspace` refusal does not fire; only the cross-runtime
    // session count stands between the request and a live session losing its
    // checkout.
    //
    // 日本語
    // この worktree 自体は登録済みワークスペースではないので、`worktree_is_workspace` による拒否は発動しない。
    // リクエストと、実行中セッションがチェックアウトを失う事態との間に立ちはだかるのは、ランタイムをまたいだ
    // セッション数のカウントだけである。
    const app = mount([
      runtime('primary', ROOT, true, []),
      runtime('secondary', '/work/other', true, [
        { sessionId: 'elsewhere', worktree: { path: LINKED.path } },
      ]),
    ]);
    const refused = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: LINKED.path });
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({
      code: 'worktree_in_use',
      sessions: 1,
    });
    expect(removeMock).not.toHaveBeenCalled();
  });

  // 【補足】終了処理中（draining）のワークスペースのセッションも数えることを検証する。
  it('counts a session in a workspace that is draining', async () => {
    // A draining workspace still holds its bridge and its live sessions; it
    // just stops being `active`, which is what hides it from `listAll`.
    // 終了処理中のワークスペースもブリッジと実行中セッションを保持している。`active` でなくなるだけであり、
    // それが `listAll` から隠される理由である。
    const draining = runtime('secondary', '/work/other', true, [
      { sessionId: 'draining', worktree: { path: LINKED.path } },
    ]);
    const { app, workspaceRegistry } = mountWithRegistry([
      runtime('primary', ROOT, true),
      draining,
    ]);
    expect(workspaceRegistry.beginDrain(draining)).toBe(true);

    const refused = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: LINKED.path });

    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({
      code: 'worktree_in_use',
      sessions: 1,
    });
    expect(removeMock).not.toHaveBeenCalled();
  });

  // 【補足】内部（internal、一覧に出ない）ランタイムのセッションも数え、内部ランタイムのルートである worktree も
  // worktree_is_workspace として削除を拒否することを検証する。
  it('counts a session an internal runtime hosts, and refuses its root', async () => {
    const hosting = mount([
      runtime('primary', ROOT, true),
      runtime(
        'scratch',
        '/work/scratch',
        true,
        [{ sessionId: 'internal', worktree: { path: LINKED.path } }],
        true,
      ),
    ]);
    const inUse = await request(hosting)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: LINKED.path });
    expect(inUse.status).toBe(409);
    expect(inUse.body).toMatchObject({ code: 'worktree_in_use', sessions: 1 });

    const rooted = mount([
      runtime('primary', ROOT, true),
      runtime('scratch', OUTSIDE.path, true, [], true),
    ]);
    const isWorkspace = await request(rooted)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: OUTSIDE.path, force: true });
    expect(isWorkspace.status).toBe(409);
    expect(isWorkspace.body.code).toBe('worktree_is_workspace');
    expect(removeMock).not.toHaveBeenCalled();
  });

  // 【補足】`.git` が消えた worktree には作業ツリーの状態問い合わせをしない（すると親のメイン worktree の状態を
  // 答えてしまう）ことを、status ルートと remove ルートの両方で検証する。
  it('does not probe a worktree whose gitfile is gone, prunable or not', async () => {
    // git never marks a locked worktree prunable, so the listing still looks
    // healthy while `<path>/.git` is gone. Probing would walk up and answer
    // about the main worktree.
    // git はロックされた worktree を決して prunable とマークしないので、`<path>/.git` が消えていても一覧上は
    // 健全に見える。状態を問い合わせると親ディレクトリへ遡り、メイン worktree について答えてしまう。
    fs.rmSync(path.join(LINKED_PATH, '.git'));
    const locked = { ...LINKED, locked: 'held' };
    listMock.mockResolvedValue([MAIN, locked]);
    const app = mount([runtime('primary', ROOT, true)]);

    const status = await request(app).get(
      `/workspaces/primary/git/worktrees/status?path=${encodeURIComponent(LINKED_PATH)}`,
    );
    expect(status.status).toBe(200);
    expect(status.body).toEqual({
      v: 1,
      path: LINKED_PATH,
      available: false,
    });

    // This is the one shape `--force --force` never clears: the directory
    // outlived its gitfile, and the lock keeps prune away from it. Calling
    // that a lock would offer a second click with nowhere to land, so git's
    // own refusal is what comes back — and the working tree is never asked,
    // because the answer would be the main worktree's.
    //
    // 日本語
    // これは `--force --force` でも決して片付かない唯一の形: ディレクトリが gitfile より長生きし、ロックが prune を
    // 遠ざけている。それをロックと呼ぶと、行き場の無い 2 回目のクリックを提示することになるので、git 自身の拒否を
    // そのまま返す — そして作業ツリーの状態は決して問い合わせない。答えがメイン worktree のものになってしまうからだ。
    removeMock.mockRejectedValue(
      new Error(
        "fatal: validation failed, cannot remove working tree: '.git' does not exist",
      ),
    );
    const refused = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: LINKED_PATH });

    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect(refused.body.code).not.toBe('worktree_locked');
    expect(refused.body.code).not.toBe('worktree_remove_refused');
    expect(refused.body.code).not.toBe('worktree_dirty');
    expect(statusMock).not.toHaveBeenCalled();
  });

  // 【補足】prunable（実体が消えた）登録はパス指定で削除し、状態問い合わせをしないことを検証する。
  it('removes a stale registration by path, without a working-tree probe', async () => {
    // A listed prunable entry never has a `<path>/.git` — that is what makes
    // git call it prunable in the first place.
    // 一覧にある prunable なエントリには `<path>/.git` が決して無い — そもそもそれが git が prunable と呼ぶ理由である。
    fs.rmSync(path.join(LINKED_PATH, '.git'));
    listMock.mockResolvedValue([
      MAIN,
      { ...LINKED, prunable: 'gitdir file points to non-existent location' },
    ]);
    const app = mount([runtime('primary', ROOT, true)]);
    const response = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: LINKED.path });
    expect(response.status).toBe(200);
    // Per-path, so the repository's other stale registrations survive; and no
    // status probe, because a missing directory has no working tree to read.
    // パス単位なので、リポジトリの他の stale な登録は残る。また状態の問い合わせもしない。存在しない
    // ディレクトリには読むべき作業ツリーが無いからだ。
    expect(removeMock).toHaveBeenCalledWith(
      ROOT,
      LINKED.path,
      { force: false },
      {},
    );
    expect(statusMock).not.toHaveBeenCalled();
  });

  // 【補足】git が stale な登録の削除を拒否した場合にだけ `git worktree prune` にフォールバックし、
  // ディレクトリが残っていることを directoryRemains: true で知らせることを検証する。
  it('falls back to prune only when git refuses a stale registration', async () => {
    const stale = {
      ...LINKED,
      prunable: 'gitdir file points to non-existent location',
    };
    fs.rmSync(path.join(LINKED_PATH, '.git'));
    // The listing the request reads; the one it re-reads when the removal
    // fails (still there, so this is a real refusal); the one it reads to
    // find the other stale registrations to shield; and the one after the
    // prune (gone).
    //
    // 日本語
    // listMock の応答を順番に積む: リクエストが読む一覧、削除失敗時に読み直す一覧（まだあるので本物の拒否）、
    // シールドすべき他の stale な登録を探すために読む一覧、そして prune 後の一覧（消えている）。
    listMock
      .mockResolvedValueOnce([MAIN, stale])
      .mockResolvedValueOnce([MAIN, stale])
      .mockResolvedValueOnce([MAIN, stale])
      .mockResolvedValueOnce([MAIN, stale])
      .mockResolvedValueOnce([MAIN]);
    // git rejects a registration whose directory outlived its gitfile at every
    // force level; prune is the only command that clears it.
    // git は、ディレクトリが gitfile より長生きした登録をどの force レベルでも拒否する。それを片付けられるのは prune だけである。
    removeMock.mockRejectedValue(
      new Error(
        "fatal: validation failed, cannot remove working tree: '.git' does not exist",
      ),
    );
    const app = mount([runtime('primary', ROOT, true)]);

    const response = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: LINKED.path });

    expect(response.status).toBe(200);
    // Prune clears registrations and deletes no files, so whatever outlived
    // the gitfile is still on disk and the response says so.
    // prune は登録を消すだけでファイルは削除しないので、gitfile より長生きしたものはディスクに残っており、応答もそう伝える。
    expect(response.body).toEqual({
      removed: true,
      path: LINKED.path,
      directoryRemains: true,
    });
    expect(removeMock).toHaveBeenCalledTimes(1);
    expect(pruneMock).toHaveBeenCalledWith(ROOT, {});
    // Nothing else was stale, so nothing needed shielding.
    // 他に stale なものは無かったので、シールドの必要は無かった。
    expect(lockMock).not.toHaveBeenCalled();
  });

  // 【補足】他の stale な登録（巻き添えになりうる bystander）をロックで保護（シールド）できなかった場合は、
  // prune せずにエラーを返すことを検証する。
  it('refuses rather than pruning past a bystander it could not shield', async () => {
    const stale = {
      ...LINKED,
      prunable: 'gitdir file points to non-existent location',
    };
    const bystander = {
      ...LINKED,
      path: path.join(ROOT, 'other'),
      prunable: 'gitdir file points to non-existent location',
    };
    fs.rmSync(path.join(LINKED_PATH, '.git'));
    listMock.mockResolvedValue([MAIN, stale, bystander]);
    removeMock.mockRejectedValue(new Error('fatal: validation failed'));
    lockMock.mockRejectedValue(new Error('fatal: could not open for writing'));
    const app = mount([runtime('primary', ROOT, true)]);

    const response = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: LINKED.path });

    // A failed removal is something the user can retry; a bystander's
    // commits are not. And the error is about the worktree they asked for.
    // 失敗した削除はユーザーがやり直せるが、巻き添えになった worktree のコミットはやり直せない。
    // そしてエラーはユーザーが要求した worktree についてのものである。
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(pruneMock).not.toHaveBeenCalled();
    expect(JSON.stringify(response.body)).toContain('validation failed');
  });

  // 【補足】シールド中に新たに stale になった登録（latecomer）も追加でロックし、prune 後に解除することを検証する。
  it('shields a registration that goes stale while it is locking', async () => {
    const stale = {
      ...LINKED,
      prunable: 'gitdir file points to non-existent location',
    };
    const latecomer = {
      ...LINKED,
      path: path.join(ROOT, 'latecomer'),
      prunable: 'gitdir file points to non-existent location',
    };
    fs.rmSync(path.join(LINKED_PATH, '.git'));
    listMock
      // The request's listing; the re-list after git refuses; the first
      // shield pass, where a second registration has gone stale since; the
      // second pass, where locking it has taken away its prunable mark; and
      // the listing after the prune.
      //
      // 日本語
      // リクエストの一覧、git が拒否した後の再一覧、2 つ目の登録がその間に stale になっている最初のシールド処理、
      // それをロックしたことで prunable 表示が消えた 2 回目の処理、そして prune 後の一覧。
      .mockResolvedValueOnce([MAIN, stale])
      // The request's listing; the re-list after git refuses; the first
      // shield pass, where a second registration has gone stale since; the
      // second pass, where locking it has taken away its prunable mark; and
      // the listing after the prune.
      //
      // 日本語
      // （上と同じコメントの重複）リクエストの一覧、git 拒否後の再一覧、最初のシールド処理、2 回目の処理、prune 後の一覧。
      // 【補足】実際の応答は 1 番目〜6 番目の mockResolvedValueOnce の順に返る（同一コメントが 2 回書かれている）。
      .mockResolvedValueOnce([MAIN, stale])
      .mockResolvedValueOnce([MAIN, stale])
      .mockResolvedValueOnce([MAIN, stale, latecomer])
      .mockResolvedValueOnce([MAIN, stale])
      .mockResolvedValueOnce([MAIN]);
    removeMock.mockRejectedValue(new Error('fatal: validation failed'));
    const app = mount([runtime('primary', ROOT, true)]);

    const response = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: LINKED.path });

    expect(response.status).toBe(200);
    expect(lockMock).toHaveBeenCalledWith(
      ROOT,
      latecomer.path,
      expect.stringContaining('qwen-code'),
      {},
    );
    expect(unlockMock).toHaveBeenCalledWith(ROOT, latecomer.path, {});
  });

  // 【補足】異常終了した過去の削除が残したシールドロック（PRUNE_GUARD_REASON の理由文字列）は、ユーザーのロック
  // として拒否せず解除してから削除することを検証する。
  it('releases a shield lock it left behind instead of refusing on it', async () => {
    // The reason this route writes when it shields, left by a removal that
    // died in between. git refuses such an entry at every force level and
    // prune skips it, so it is stuck until this recognises it.
    // このルートがシールドするときに書き込む理由文字列で、途中で異常終了した削除が残したもの。git はそのような
    // エントリをどの force レベルでも拒否し、prune も飛ばすので、このルートがそれを見分けるまで動かせない。
    const stranded = {
      ...LINKED,
      locked: 'qwen-code: held while pruning another worktree',
    };
    listMock.mockResolvedValue([MAIN, stranded]);
    const app = mount([runtime('primary', ROOT, true)]);

    const response = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: LINKED.path });

    expect(unlockMock).toHaveBeenCalledWith(ROOT, LINKED.path, {});
    expect(response.status).toBe(200);
  });

  // 【補足】自前のシールドロックで prunable 表示が隠れていた stale エントリを、ロック解除→再読み込み→prune の流れで
  // 1 回のクリックで片付けることを検証する。
  it('clears a stale entry its own shield lock stranded, in one click', async () => {
    // The lock is exactly what stops git marking the entry prunable, so the
    // listing this request read says it is not — and the fallback that would
    // clear it is keyed on that mark. Releasing the lock without re-reading
    // leaves the user with git's raw refusal and a second click to make.
    //
    // 日本語
    // このロックこそが git がエントリを prunable とマークするのを止めているので、このリクエストが読んだ一覧では
    // prunable ではないとされる — そしてそれを片付けるフォールバックはその印をきっかけに動く。読み直さずに
    // ロックを解除するだけだと、ユーザーには git の生の拒否と、もう 1 回のクリックが残される。
    const guarded = {
      ...LINKED,
      locked: 'qwen-code: held while pruning another worktree',
    };
    const stale = {
      ...LINKED,
      prunable: 'gitdir file points to non-existent location',
    };
    fs.rmSync(path.join(LINKED_PATH, '.git'));
    listMock
      .mockResolvedValueOnce([MAIN, guarded])
      .mockResolvedValueOnce([MAIN, guarded])
      .mockResolvedValueOnce([MAIN, stale])
      .mockResolvedValueOnce([MAIN, stale])
      .mockResolvedValueOnce([MAIN, stale])
      .mockResolvedValueOnce([MAIN]);
    removeMock.mockRejectedValue(new Error('fatal: validation failed'));
    const app = mount([runtime('primary', ROOT, true)]);

    const response = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: LINKED.path });

    expect(unlockMock).toHaveBeenCalledWith(ROOT, LINKED.path, {});
    expect(pruneMock).toHaveBeenCalledTimes(1);
    expect(response.status).toBe(200);
  });

  // 【補足】prune を実行する前に dry run で「何が削除されるか」を git に確認することを検証する。
  it('asks git what the prune would take before letting it run', async () => {
    const stale = {
      ...LINKED,
      prunable: 'gitdir file points to non-existent location',
    };
    fs.rmSync(path.join(LINKED_PATH, '.git'));
    listMock
      .mockResolvedValueOnce([MAIN, stale])
      .mockResolvedValueOnce([MAIN, stale])
      .mockResolvedValueOnce([MAIN, stale])
      .mockResolvedValueOnce([MAIN, stale])
      .mockResolvedValueOnce([MAIN]);
    removeMock.mockRejectedValue(new Error('fatal: validation failed'));
    const app = mount([runtime('primary', ROOT, true)]);

    const response = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: LINKED.path });

    // The listing is not the set prune drops, so the authorisation has to
    // come from git rather than from what the route can see.
    // 一覧は prune が削除する集合と同じではないので、許可はルートから見えるものではなく git 自身から得なければならない。
    expect(dryRunMock).toHaveBeenCalledWith(ROOT, {});
    expect(dryRunMock.mock.invocationCallOrder[0]).toBeLessThan(
      pruneMock.mock.invocationCallOrder[0],
    );
    expect(response.status).toBe(200);
  });

  // 【補足】force 指定の削除でも、自前のシールドロックは解除してから削除することを検証する。
  it('releases its own shield lock on a forced removal too', async () => {
    const guarded = {
      ...LINKED,
      locked: 'qwen-code: held while pruning another worktree',
    };
    listMock
      .mockResolvedValueOnce([MAIN, guarded])
      .mockResolvedValueOnce([MAIN, guarded])
      .mockResolvedValueOnce([MAIN, LINKED]);
    const app = mount([runtime('primary', ROOT, true)]);

    const forced = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: LINKED.path, force: true });

    // Forcing skips every refusal, but the lock is this route's own litter
    // and git would refuse the removal until it goes.
    // force はすべての拒否を飛ばすが、このロックはこのルート自身の残骸であり、それが消えるまで git は削除を拒否する。
    expect(unlockMock).toHaveBeenCalledWith(ROOT, LINKED.path, {});
    expect(forced.status).toBe(200);
  });

  // 【補足】ルート自身の関門（ここでは worktree_dirty）で止めた場合にも、ネストしたリポジトリ（サブモジュール）の
  // 存在を submodules: true で知らせることを検証する。
  it('names a nested repository on a refusal git never made', async () => {
    // The submodule probe used to hang off git's own refusal, so a worktree
    // stopped by one of this route's gates lost its nested repository to the
    // second click without a word.
    // サブモジュールの検査はかつて git 自身の拒否にぶら下がっていたので、このルートの関門のいずれかで止められた
    // worktree は、何の警告もないまま 2 回目のクリックでネストしたリポジトリを失っていた。
    submodulesMock.mockResolvedValue('present');
    statusMock.mockResolvedValue({ ...CLEAN, untracked: 2 });
    listMock.mockResolvedValue([MAIN, LINKED]);
    const app = mount([runtime('primary', ROOT, true)]);

    const refused = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: LINKED.path });

    expect(refused.body).toMatchObject({
      code: 'worktree_dirty',
      changes: 2,
      submodules: true,
    });
  });

  // 【補足】デタッチ HEAD のコミットがどこかのブランチから到達可能か判定できない場合は、安全側に倒して
  // 409 worktree_unmerged_commits を返すことを検証する。
  it('warns when it cannot tell whether a commit is kept', async () => {
    const detached = { ...LINKED, branch: null, detached: true };
    listMock.mockResolvedValue([MAIN, detached]);
    reachableMock.mockRejectedValue(new Error('fatal: bad object'));
    const app = mount([runtime('primary', ROOT, true)]);

    const refused = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: LINKED.path });

    // Not knowing is a reason to ask, not a reason to go ahead.
    // 分からないことは確認する理由であって、先に進む理由ではない。
    expect(refused.body).toMatchObject({ code: 'worktree_unmerged_commits' });
  });

  // 【補足】prune フォールバック後もエントリが残っていた場合は、成功扱いにせず git の拒否をエラーとして返すことを検証する。
  it('reports git\u2019s refusal when the prune fallback did not clear the entry', async () => {
    const stale = {
      ...LINKED,
      prunable: 'gitdir file points to non-existent location',
    };
    fs.rmSync(path.join(LINKED_PATH, '.git'));
    // Still listed after the prune — git skips a worktree that has been
    // locked since the request read the listing.
    // prune 後もまだ一覧にある — git は、リクエストが一覧を読んだ後にロックされた worktree を飛ばすため。
    listMock.mockResolvedValue([MAIN, stale]);
    removeMock.mockRejectedValue(new Error('fatal: validation failed'));
    const app = mount([runtime('primary', ROOT, true)]);

    const response = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: LINKED.path });

    expect(pruneMock).toHaveBeenCalledTimes(1);
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(response.body.removed).toBeUndefined();
  });

  // 【補足】git が別の理由（ロック中など）で削除を拒否した場合は、prune でごまかさないことを検証する。
  it('never prunes to paper over a removal git refused for another reason', async () => {
    removeMock.mockRejectedValue(new Error('fatal: is a locked working tree'));
    const app = mount([runtime('primary', ROOT, true)]);

    const response = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: LINKED.path });

    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(pruneMock).not.toHaveBeenCalled();
  });

  // 【補足】起動後に enter_worktree で worktree に入ったセッション（ブリッジの要約には現れず、サイドカーファイルにだけ
  // 記録される）も数えることを検証する。サイドカーの各状態（シンボリックリンク経由の別名、supersededBy、
  // 読めない、リンク、書き込み途中、レコードでない JSON、無し、別 worktree）ごとの扱いを順に確認する。
  it('counts a session that entered the worktree after it started', async () => {
    // `enter_worktree` records where a running session went in that
    // session's worktree sidecar and nowhere in the bridge's summary. The
    // tab puts the session's chip on the row from the sidecar; the gate has
    // to see the same thing, or the first click deletes the checkout from
    // under a session the user was just shown.
    //
    // 日本語
    // `enter_worktree` は、実行中のセッションがどこへ入ったかをそのセッションの worktree サイドカーに記録し、
    // ブリッジの要約には一切記録しない。タブはサイドカーを基にセッションのチップを行に表示するので、関門も
    // 同じものを見なければならない。さもないと、ユーザーがたった今見せられたセッションの足元から、最初の
    // クリックでチェックアウトを削除してしまう。
    const moved = { sessionId: 'aaaaaaaa-1111-4222-8333-444444444444' };
    const rt = runtime('primary', ROOT, true, [moved]);
    const sidecar = createWorkspaceRuntimeSessionService(
      rt,
    ).getWorktreeSessionPathForArchiveState(moved.sessionId, 'active');
    fs.mkdirSync(path.dirname(sidecar), { recursive: true });
    const record = {
      slug: 'swift-fox',
      worktreePath: LINKED_PATH,
      worktreeBranch: 'qwen/swift-fox',
      originalCwd: ROOT,
      originalBranch: 'main',
      originalHeadCommit: 'a'.repeat(40),
    };
    fs.writeFileSync(sidecar, JSON.stringify(record));
    try {
      const app = mount([rt]);
      const remove = () =>
        request(app)
          .post('/workspaces/primary/git/worktrees/remove')
          .send({ path: LINKED_PATH });
      const refused = await remove();
      expect(refused.status).toBe(409);
      expect(refused.body).toMatchObject({
        code: 'worktree_in_use',
        sessions: 1,
      });
      expect(refused.body.sessionsUnknown).toBeUndefined();
      expect(refused.body.error).toBe(
        'Sessions are still running in this worktree',
      );

      // Recorded under another spelling of the same directory.
      // 同じディレクトリの別表記（シンボリックリンク）で記録されている場合。
      const alias = path.join(ROOT, 'alias-of-linked');
      fs.symlinkSync(LINKED_PATH, alias);
      fs.writeFileSync(
        sidecar,
        JSON.stringify({ ...record, worktreePath: alias }),
      );
      expect((await remove()).body).toMatchObject({ sessions: 1 });
      fs.rmSync(alias);
      fs.writeFileSync(sidecar, JSON.stringify(record));

      // Handed on by a worktree reset that could not stop it: the session is
      // still running inside the checkout, and the tab still shows its chip.
      // 止められなかった worktree のリセットにより引き継がれた場合: セッションはまだチェックアウト内で動いており、
      // タブもまだそのチップを表示している。
      fs.writeFileSync(
        sidecar,
        JSON.stringify({ ...record, supersededBy: 'someone-else' }),
      );
      const handedOn = await remove();
      expect(handedOn.status).toBe(409);
      expect(handedOn.body).toMatchObject({ sessions: 1 });

      // There but unreadable: it may name this worktree, so it holds the
      // removal — without being claimed as a session running here.
      // 存在するが読めない場合: この worktree を指している可能性があるので削除は止める — ただし、ここで動いている
      // セッションとしては数えない（sessionsUnknown として報告する）。
      fs.rmSync(sidecar);
      fs.mkdirSync(sidecar);
      const unreadable = await remove();
      expect(unreadable.status).toBe(409);
      expect(unreadable.body).toMatchObject({
        code: 'worktree_in_use',
        sessions: 0,
        sessionsUnknown: 1,
      });
      expect(unreadable.body.error).toBe(
        'Could not tell whether a running session is in this worktree',
      );
      fs.rmSync(sidecar, { recursive: true });

      // A link is not followed, even to a record naming this worktree.
      // リンクは、この worktree を指すレコードへのものであっても辿らない。
      const target = path.join(path.dirname(sidecar), 'elsewhere.json');
      fs.writeFileSync(target, JSON.stringify(record));
      fs.symlinkSync(target, sidecar);
      const linked = await remove();
      expect(linked.body).toMatchObject({ sessions: 0, sessionsUnknown: 1 });
      fs.rmSync(sidecar);
      expect(removeMock).not.toHaveBeenCalled();

      // A file that does not parse is also what an in-place rewrite shows
      // between its truncate and its write, for as long as the writer
      // stalls there: it may be about to name this worktree.
      // 解析できないファイルは、その場での書き換えが切り詰め（truncate）と書き込みの間にある間、書き手が
      // そこで止まっている限り見えるものでもある: これからこの worktree を指そうとしているかもしれない。
      for (const torn of ['', '{"slug":']) {
        fs.writeFileSync(sidecar, torn);
        expect((await remove()).body).toMatchObject({
          sessions: 0,
          sessionsUnknown: 1,
        });
      }
      expect(removeMock).not.toHaveBeenCalled();

      // Parses, and is not a record: it names no worktree, and the session
      // list puts no chip anywhere for it either.
      // 解析はできるがレコードではない場合: どの worktree も指しておらず、セッション一覧もどこにもチップを置かない。
      fs.mkdirSync(LINKED_PATH, { recursive: true });
      fs.writeFileSync(path.join(LINKED_PATH, '.git'), 'gitdir: /somewhere\n');
      fs.writeFileSync(sidecar, JSON.stringify({ ...record, slug: 1 }));
      const notARecord = await remove();
      expect(notARecord.status).toBe(200);
      expect(notARecord.body.sessionsUnknown).toBeUndefined();

      // No sidecar at all: a live session that never moved holds nothing.
      // サイドカーが全く無い場合: 一度も移動していない実行中セッションは何も保持しない。
      fs.rmSync(sidecar);
      fs.mkdirSync(LINKED_PATH, { recursive: true });
      fs.writeFileSync(path.join(LINKED_PATH, '.git'), 'gitdir: /somewhere\n');
      expect((await remove()).status).toBe(200);

      // A sidecar naming some other worktree says nothing about this one.
      // 別の worktree を指すサイドカーは、この worktree については何も語らない。
      fs.writeFileSync(
        sidecar,
        JSON.stringify({ ...record, worktreePath: path.join(ROOT, 'other') }),
      );
      fs.mkdirSync(LINKED_PATH, { recursive: true });
      fs.writeFileSync(path.join(LINKED_PATH, '.git'), 'gitdir: /somewhere\n');
      const elsewhere = await remove();
      expect(elsewhere.status).toBe(200);
    } finally {
      fs.rmSync(path.dirname(sidecar), { recursive: true, force: true });
    }
  });

  // 【補足】各セッションのサイドカーを、そのセッションが属するワークスペースの保存先から読むことを検証する。
  // 旧形式（UUID 以前）の ID やサブエージェント ID も対象にし、パストラバーサルになる ID（'../escape'）は読まない。
  it('reads each session\u2019s sidecar where its own workspace keeps it', async () => {
    // A session the bridge places in another worktree may have entered this
    // one since; a session with a pre-UUID id still has a transcript, and so
    // a chip; and a session of another workspace keeps its sidecar in that
    // workspace's storage, not the selected one's.
    //
    // 日本語
    // ブリッジが別の worktree に置いているセッションも、その後この worktree に入っているかもしれない。UUID 以前の
    // 形式の ID を持つセッションもトランスクリプトを持つのでチップがある。そして別ワークスペースのセッションは、
    // 選択中のワークスペースではなく、自分のワークスペースのストレージにサイドカーを保存している。
    const record = {
      slug: 'swift-fox',
      worktreePath: LINKED_PATH,
      worktreeBranch: 'qwen/swift-fox',
      originalCwd: ROOT,
      originalBranch: 'main',
      originalHeadCommit: 'a'.repeat(40),
    };
    const primary = runtime('primary', ROOT, true, [
      {
        sessionId: 'bbbbbbbb-1111-4222-8333-444444444444',
        worktree: { path: path.join(ROOT, 'other') },
      },
      { sessionId: '0123456789abcdef0123456789abcdef' },
      { sessionId: 'dddddddd-1111-4222-8333-444444444444-agent-reviewer' },
      // Not an id any listing reads a transcript for, and one that would
      // name a file outside the chats directory if it were read.
      // どの一覧もトランスクリプトを読まない ID であり、もし読めば chats ディレクトリの外のファイルを指してしまうもの。
      { sessionId: '../escape' },
    ]);
    const secondary = runtime('secondary', '/work/other', true, [
      { sessionId: 'cccccccc-1111-4222-8333-444444444444' },
      // Also listed here, where its sidecar cannot be read: a session
      // already counted is not also one nobody could place.
      // ここにも一覧されているが、ここではサイドカーを読めない: 既に数えたセッションを、
      // 「誰も所在を特定できないセッション」として重ねて数えることはしない。
      { sessionId: 'bbbbbbbb-1111-4222-8333-444444444444' },
    ]);
    const written: string[] = [];
    const write = (rt: WorkspaceRuntime, sessionId: string) => {
      const sidecar = createWorkspaceRuntimeSessionService(
        rt,
      ).getWorktreeSessionPathForArchiveState(sessionId, 'active');
      fs.mkdirSync(path.dirname(sidecar), { recursive: true });
      fs.writeFileSync(sidecar, JSON.stringify(record));
      written.push(path.dirname(sidecar));
    };
    write(primary, 'bbbbbbbb-1111-4222-8333-444444444444');
    write(primary, '0123456789abcdef0123456789abcdef');
    write(primary, 'dddddddd-1111-4222-8333-444444444444-agent-reviewer');
    write(secondary, 'cccccccc-1111-4222-8333-444444444444');
    fs.mkdirSync(
      createWorkspaceRuntimeSessionService(
        secondary,
      ).getWorktreeSessionPathForArchiveState(
        'bbbbbbbb-1111-4222-8333-444444444444',
        'active',
      ),
    );
    const escaped = createWorkspaceRuntimeSessionService(
      primary,
    ).getWorktreeSessionPathForArchiveState('../escape', 'active');
    fs.writeFileSync(escaped, JSON.stringify(record));
    written.push(escaped);
    try {
      const refused = await request(mount([primary, secondary]))
        .post('/workspaces/primary/git/worktrees/remove')
        .send({ path: LINKED_PATH });
      expect(refused.body).toMatchObject({
        code: 'worktree_in_use',
        sessions: 4,
      });
      expect(refused.body.sessionsUnknown).toBeUndefined();
      expect(removeMock).not.toHaveBeenCalled();
    } finally {
      for (const dir of written) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  // 【補足】サイドカーの読み取りが書き込みと競合した場合に最大 2 回まで読み直し（合計 3 回）、それでも
  // 確定しなければ「不明（sessionsUnknown）」として削除を止めることを検証する。
  it('asks a sidecar again when a writer raced the read, and only twice', async () => {
    const strictMock = vi.mocked(readWorktreeSessionStrict);
    const real = (
      await vi.importActual<
        typeof import('@qwen-code/qwen-code-core/services/worktreeSessionService.js')
      >('@qwen-code/qwen-code-core/services/worktreeSessionService.js')
    ).readWorktreeSessionStrict;
    const moved = { sessionId: 'eeeeeeee-1111-4222-8333-444444444444' };
    const rt = runtime('primary', ROOT, true, [moved]);
    const sidecar = createWorkspaceRuntimeSessionService(
      rt,
    ).getWorktreeSessionPathForArchiveState(moved.sessionId, 'active');
    fs.mkdirSync(path.dirname(sidecar), { recursive: true });
    fs.writeFileSync(
      sidecar,
      JSON.stringify({
        slug: 'swift-fox',
        worktreePath: LINKED_PATH,
        worktreeBranch: 'qwen/swift-fox',
        originalCwd: ROOT,
        originalBranch: 'main',
        originalHeadCommit: 'a'.repeat(40),
      }),
    );
    const raced = {
      state: 'invalid' as const,
      reason: 'sidecar identity changed during read',
    };
    // What a read between an in-place truncate and its write sees.
    // その場での切り詰めと書き込みの間に読んだときに見える結果。
    const torn = { state: 'invalid' as const, reason: 'invalid sidecar JSON' };
    const gone = {
      state: 'invalid' as const,
      reason: 'sidecar disappeared during read',
    };
    const notARecord = {
      state: 'invalid' as const,
      reason: 'invalid sidecar contents',
    };
    const app = mount([rt]);
    const remove = () =>
      request(app)
        .post('/workspaces/primary/git/worktrees/remove')
        .send({ path: LINKED_PATH });
    try {
      // Two raced reads, then the real one: the record still holds.
      // 競合した読み取りが 2 回、その後に実際の読み取り: レコードは依然として有効。
      strictMock.mockReset();
      strictMock.mockImplementation(real);
      strictMock.mockResolvedValueOnce(raced).mockResolvedValueOnce(torn);
      const second = await remove();
      expect(second.body).toMatchObject({ sessions: 1 });
      expect(second.body.sessionsUnknown).toBeUndefined();
      expect(strictMock).toHaveBeenCalledTimes(3);

      // Three raced reads: bounded, and what is left is unknown, not a pass.
      // 競合した読み取りが 3 回: 回数に上限があり、残る結果は「不明」であって「通過」ではない。
      strictMock.mockClear();
      strictMock
        .mockResolvedValueOnce(raced)
        .mockResolvedValueOnce(raced)
        .mockResolvedValueOnce(raced);
      const bounded = await remove();
      expect(bounded.status).toBe(409);
      expect(bounded.body).toMatchObject({ sessions: 0, sessionsUnknown: 1 });
      expect(strictMock).toHaveBeenCalledTimes(3);

      // Not a record once, and something else the other times: the file was
      // changing under the reads, which is not a file that names nothing.
      // 1 回は「レコードではない」、他の回は別の結果: 読み取り中にファイルが変化していたのであり、
      // 「何も指していないファイル」とは言えない。
      strictMock.mockClear();
      strictMock
        .mockResolvedValueOnce(notARecord)
        .mockResolvedValueOnce(raced)
        .mockResolvedValueOnce(notARecord);
      const mixed = await remove();
      expect(mixed.body).toMatchObject({ sessions: 0, sessionsUnknown: 1 });

      // A writer stalled between truncate and write looks the same on every
      // read, and a file that vanishes on every read is still being written.
      // 切り詰めと書き込みの間で止まった書き手は毎回同じに見え、毎回消えるファイルはまだ書き込み中である。
      for (const held of [torn, gone]) {
        strictMock.mockClear();
        strictMock
          .mockResolvedValueOnce(held)
          .mockResolvedValueOnce(held)
          .mockResolvedValueOnce(held);
        expect((await remove()).body).toMatchObject({
          sessions: 0,
          sessionsUnknown: 1,
        });
      }
      expect(removeMock).not.toHaveBeenCalled();
    } finally {
      strictMock.mockReset();
      strictMock.mockImplementation(real);
      fs.rmSync(path.dirname(sidecar), { recursive: true, force: true });
    }
  });

  // 【補足】worktree 内の実行中セッションを 1 つで打ち切らず、ランタイムをまたいで全部数えることを検証する。
  it('counts every live session in the worktree, not just one', async () => {
    const app = mount([
      runtime('primary', ROOT, true, [
        { sessionId: 's1', worktree: { path: LINKED_PATH } },
        { sessionId: 's2', worktree: { path: LINKED_PATH } },
      ]),
      runtime('secondary', '/work/other', true, [
        { sessionId: 's3', worktree: { path: LINKED_PATH } },
      ]),
    ]);

    const refused = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: LINKED_PATH });

    expect(refused.body).toMatchObject({
      code: 'worktree_in_use',
      sessions: 3,
    });
  });

  // 【補足】ユーザーがロックした worktree は 409 worktree_locked とロック理由を返し、force まで削除しないことを検証する。
  it('refuses a locked worktree until force is given', async () => {
    listMock.mockResolvedValue([
      MAIN,
      { ...LINKED, locked: 'held by a build' },
    ]);
    const app = mount([runtime('primary', ROOT, true)]);

    const refused = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: LINKED.path });

    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({
      code: 'worktree_locked',
      reason: 'held by a build',
    });
    // Answered from the listing: git is never asked to refuse it.
    // 一覧から判断して応答する: git に拒否させることは決してしない。
    expect(removeMock).not.toHaveBeenCalled();
    expect(refused.body.changes).toBeUndefined();

    const forced = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: LINKED.path, force: true });

    expect(forced.status).toBe(200);
    expect(removeMock).toHaveBeenCalledWith(
      ROOT,
      LINKED.path,
      { force: true },
      {},
    );
  });

  // 【補足】ロックやセッションによる拒否でも、未コミット変更の数（changes）を一緒に返すことを検証する。
  it('names the uncommitted work a lock or a session would hide', async () => {
    // The second click overrides every refusal at once, so a refusal that
    // only names the lock or the session sends the user past uncommitted
    // work it never mentioned.
    // 2 回目のクリックはすべての拒否を一度に上書きするので、ロックやセッションだけを挙げる拒否は、
    // 言及しなかった未コミット作業を越えてユーザーを先に進ませてしまう。
    statusMock.mockResolvedValue({ ...CLEAN, unstaged: 2, untracked: 1 });
    const locked = { ...LINKED, locked: 'held by a build' };
    listMock.mockResolvedValue([MAIN, locked]);

    const lockedApp = mount([runtime('primary', ROOT, true)]);
    const byLock = await request(lockedApp)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: LINKED.path });

    expect(byLock.status).toBe(409);
    expect(byLock.body).toMatchObject({
      code: 'worktree_locked',
      reason: 'held by a build',
      changes: 3,
    });

    listMock.mockResolvedValue([MAIN, LINKED]);
    const busyApp = mount([
      runtime('primary', ROOT, true, [
        { sessionId: 's1', worktree: { path: LINKED.path } },
      ]),
    ]);
    const bySession = await request(busyApp)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: LINKED.path });

    expect(bySession.status).toBe(409);
    expect(bySession.body).toMatchObject({
      code: 'worktree_in_use',
      sessions: 1,
      changes: 3,
    });
  });

  // 【補足】ディレクトリごと消えたロック済み worktree も 1 回目は worktree_locked で止め、force で削除できる
  // （prune フォールバックは使わない）ことを検証する。
  it('still offers force for a lock whose directory is gone entirely', async () => {
    // Nothing left for git to validate, so `--force --force` clears this one
    // even though it is locked — and git never marks a locked entry
    // prunable, so the fallback is not what saves it.
    // git が検証すべきものが何も残っていないので、ロックされていても `--force --force` でこれは片付く —
    // そして git はロックされたエントリを決して prunable とマークしないので、救うのはフォールバックではない。
    fs.rmSync(LINKED_PATH, { recursive: true, force: true });
    listMock.mockResolvedValue([MAIN, { ...LINKED, locked: 'held' }]);
    const app = mount([runtime('primary', ROOT, true)]);

    const refused = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: LINKED.path });

    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('worktree_locked');

    const forced = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: LINKED.path, force: true });

    expect(forced.status).toBe(200);
    expect(pruneMock).not.toHaveBeenCalled();
  });

  // 【補足】ロックと実行中セッションが両方ある場合、より破壊的な影響を持つセッション（worktree_in_use）を優先して報告することを検証する。
  it('reports the sessions first when a worktree is locked as well', async () => {
    // Forcing past a lock destroys nothing — the lock is bookkeeping, and the
    // row carries its badge. Forcing past a session strands a checkout, so
    // that is the refusal the user has to read.
    // ロックを force で越えても何も壊れない — ロックは管理上の記録であり、行にはそのバッジが付く。
    // セッションを force で越えるとチェックアウトが取り残されるので、ユーザーが読むべきなのはそちらの拒否である。
    listMock.mockResolvedValue([MAIN, { ...LINKED, locked: 'held' }]);
    const app = mount([
      runtime('primary', ROOT, true, [
        { sessionId: 's1', worktree: { path: LINKED.path } },
        { sessionId: 's2', worktree: { path: LINKED.path } },
      ]),
    ]);

    const refused = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: LINKED.path });

    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({
      code: 'worktree_in_use',
      sessions: 2,
    });
  });

  // 【補足】パスの調査が失敗（ELOOP）した場合に「何も無い」と扱わず、statusUnknown: true で警告し、
  // force 削除後も directoryRemains: true でディレクトリが残っている可能性を伝えることを検証する。
  it('never reads "cannot look" as "nothing is there"', async () => {
    // A self-referencing symlink in the path makes every `stat` and `lstat`
    // fail with ELOOP rather than ENOENT — the same shape as an unreadable
    // parent directory, without depending on who the tests run as.
    // パス中の自己参照シンボリックリンクにより、すべての `stat` と `lstat` が ENOENT ではなく ELOOP で失敗する —
    // 読めない親ディレクトリと同じ形であり、しかもテストを実行するユーザーに依存しない。
    const loop = path.join(ROOT, 'loop');
    fs.rmSync(loop, { recursive: true, force: true });
    fs.symlinkSync(loop, loop);
    const trapped = path.join(loop, 'wt');
    const entry = { ...LINKED, path: trapped, locked: 'on removable media' };
    listMock.mockResolvedValue([MAIN, entry]);
    // git drops the registration and deletes nothing, which is what it does
    // when it cannot reach the checkout.
    // git は登録を消すだけで何も削除しない。チェックアウトに到達できないときの git の挙動である。
    removeMock.mockResolvedValue(undefined);
    const app = mount([runtime('primary', ROOT, true)]);

    const refused = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: trapped });

    // Not being able to count the work is not the same as there being none,
    // and this refusal is the only thing the user reads before forcing.
    // 作業を数えられないことは、作業が無いことと同じではない。そしてこの拒否は、ユーザーが force する前に読む唯一のものである。
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({
      code: 'worktree_locked',
      statusUnknown: true,
    });

    const forced = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: trapped, force: true });

    // The checkout is still out there. Saying nothing would let the row
    // vanish and read as "the directory went".
    // チェックアウトはまだどこかに残っている。何も言わないと、行が消えて「ディレクトリも消えた」と読まれてしまう。
    expect(forced.status).toBe(200);
    expect(forced.body.directoryRemains).toBe(true);
  });

  // 【補足】作業ツリーの状態が読めない（null）ことは警告（statusUnknown）であり、セッションやロックによる拒否を
  // 覆い隠さないこと、他に拒否理由が無いときだけ worktree_status_unknown が拒否理由になることを検証する。
  it('never lets an unreadable working tree hide a session or a lock', async () => {
    // Not being able to count the uncommitted work is a warning, not a
    // refusal of its own. Returning it here would send the user past a live
    // session the confirmation never named.
    // 未コミット作業を数えられないことは警告であって、それ自体が拒否ではない。ここでそれを返すと、
    // 確認画面で一度も名前の出なかった実行中セッションを越えてユーザーを進ませてしまう。
    statusMock.mockResolvedValue(null);
    listMock.mockResolvedValue([MAIN, LINKED]);
    const busy = mount([
      runtime('primary', ROOT, true, [
        { sessionId: 's1', worktree: { path: LINKED.path } },
      ]),
    ]);

    const bySession = await request(busy)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: LINKED.path });

    expect(bySession.status).toBe(409);
    expect(bySession.body).toMatchObject({
      code: 'worktree_in_use',
      sessions: 1,
      statusUnknown: true,
    });

    listMock.mockResolvedValue([MAIN, { ...LINKED, locked: 'held' }]);
    const lockedApp = mount([runtime('primary', ROOT, true)]);
    const byLock = await request(lockedApp)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: LINKED.path });

    expect(byLock.body).toMatchObject({
      code: 'worktree_locked',
      reason: 'held',
      statusUnknown: true,
    });

    // With nothing else to refuse on, it is the refusal.
    // 他に拒否する理由が無ければ、それ（状態不明）が拒否理由になる。
    listMock.mockResolvedValue([MAIN, LINKED]);
    const alone = mount([runtime('primary', ROOT, true)]);
    const byStatus = await request(alone)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: LINKED.path });

    expect(byStatus.status).toBe(409);
    expect(byStatus.body.code).toBe('worktree_status_unknown');
  });

  // 【補足】デタッチ HEAD のコミットがどのブランチからも到達できない場合は 409 worktree_unmerged_commits で止め、
  // 到達可能なら削除を許すことを検証する。
  it('refuses a detached worktree whose commits no ref keeps', async () => {
    const detached = { ...LINKED, branch: null, detached: true };
    listMock.mockResolvedValue([MAIN, detached]);
    reachableMock.mockResolvedValue(false);
    const app = mount([runtime('primary', ROOT, true)]);

    const refused = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: LINKED.path });

    // Nothing on disk is dirty, so no counter sees this; the commits simply
    // stop being reachable when the entry goes.
    // ディスク上には変更が無いので、どのカウンターもこれを捉えない。エントリが消えるとコミットが到達不能になるだけである。
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({
      code: 'worktree_unmerged_commits',
      unmergedHead: detached.head,
    });
    expect(reachableMock).toHaveBeenCalledWith(ROOT, detached.head, {});
    expect(removeMock).not.toHaveBeenCalled();

    // A branch keeps them, so there is nothing to warn about.
    // ブランチがそれらを保持しているので、警告すべきことは無い。
    reachableMock.mockResolvedValue(true);
    const allowed = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: LINKED.path });
    expect(allowed.status).toBe(200);
  });

  // 【補足】進行中の操作（rebase 等）と失われるコミットの情報が、別の理由（セッション）による拒否の応答にも含まれることを検証する。
  it('carries an unfinished operation and lost commits on any refusal', async () => {
    // Moving either field out of the shared payload and into the branch that
    // names it is invisible to a test that only ever drives that branch.
    // どちらかのフィールドを共有ペイロードから外し、それを扱う分岐の中だけに移しても、その分岐しか
    // 通らないテストでは検出できない（だから別の拒否理由の分岐で確認する）。
    const detached = { ...LINKED, branch: null, detached: true };
    listMock.mockResolvedValue([MAIN, detached]);
    reachableMock.mockResolvedValue(false);
    statusMock.mockResolvedValue({ ...CLEAN, operation: 'rebase' });
    const app = mount([
      runtime('primary', ROOT, true, [
        { sessionId: 's1', worktree: { path: LINKED.path } },
      ]),
    ]);

    const refused = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: LINKED.path });

    expect(refused.body).toMatchObject({
      code: 'worktree_in_use',
      sessions: 1,
      operation: 'rebase',
      unmergedHead: detached.head,
    });
  });

  // 【補足】dry run が別の worktree を削除すると答えた場合は prune を実行しないことを検証する。
  it('never prunes when git would take a different worktree', async () => {
    const stale = {
      ...LINKED,
      prunable: 'gitdir file points to non-existent location',
    };
    fs.rmSync(path.join(LINKED_PATH, '.git'));
    listMock.mockResolvedValue([MAIN, stale]);
    removeMock.mockRejectedValue(new Error('fatal: validation failed'));
    // One entry, but not this one: a count alone would let the prune take a
    // bystander and report it as this removal.
    // エントリは 1 つだが、これではない: 件数だけで判断すると、prune が巻き添えの worktree を消し、それをこの削除として報告してしまう。
    dryRunMock.mockResolvedValue([
      { id: 'someone-else', worktreePath: path.join(ROOT, 'someone-else') },
    ]);
    const app = mount([runtime('primary', ROOT, true)]);

    const response = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: LINKED.path });

    expect(pruneMock).not.toHaveBeenCalled();
    expect(response.status).toBeGreaterThanOrEqual(400);
  });

  // 【補足】登録済みワークスペースが worktree の内側にある場合も worktree_is_workspace で拒否し、
  // どのワークスペースかを workspaceCwd で返すことを検証する。
  it('refuses a worktree a registered workspace sits inside', async () => {
    // Removing the worktree takes the workspace with it, exactly as it would
    // if the workspace were the worktree's own root.
    // worktree を削除するとワークスペースも一緒に消える。ワークスペースが worktree のルートそのものである場合とまったく同じである。
    const inside = path.join(LINKED_PATH, 'nested', 'project');
    const app = mount([
      runtime('primary', ROOT, true),
      runtime('secondary', inside, true),
    ]);

    const refused = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: LINKED.path, force: true });

    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('worktree_is_workspace');
    // Which workspace: the request named the worktree, and a workspace
    // rooted somewhere below it is not something the caller can work back to
    // from that.
    // どのワークスペースか: リクエストは worktree を指定しており、その下のどこかをルートとするワークスペースは、
    // 呼び出し元がそこから逆算できるものではない。
    expect(refused.body.workspaceCwd).toBe(inside);
    expect(removeMock).not.toHaveBeenCalled();
  });

  // 【補足】削除処理中に世代が閉じた場合、git を呼ぶ直前に再確認して 503 を返し、何も削除しないことを検証する。
  it('never reports a removal to a generation that closed under it', async () => {
    // Open when the work starts, closed by the time git is done: six
    // subprocesses is plenty of time for the workspace to be replaced.
    // 作業開始時は開いており、git の完了時には閉じている: 6 つのサブプロセスを実行する間に、ワークスペースが差し替えられる時間は十分にある。
    const assertOpen = vi
      .fn()
      .mockImplementationOnce(() => {})
      .mockImplementation(() => {
        throw Object.assign(new Error('generation closed'), {
          code: 'workspace_generation_closed',
        });
      });
    const guarded = {
      ...runtime('primary', ROOT, true),
      generationGuard: { assertOpen },
    } as unknown as WorkspaceRuntime;
    const app = mount([guarded]);

    const response = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: LINKED.path });

    expect(response.status).toBe(503);
    expect(response.body.code).toBe('workspace_runtime_unavailable');
    expect(response.body.removed).toBeUndefined();
    // And, more to the point, nothing was deleted: the generation is asked
    // again right before git is, not only before answering.
    // そして何より、何も削除されていない: 世代は応答の直前だけでなく、git を呼ぶ直前にも再確認される。
    expect(removeMock).not.toHaveBeenCalled();
  });

  // 【補足】prune 実行直前にも世代を再確認し、閉じていれば prune せず 503 を返すことを検証する（3 回目の assertOpen で閉じる）。
  it('asks the generation again before the prune it is about to run', async () => {
    // Open through the gathering and the removal git refused; closed by the
    // time the fallback has proven its shield. The prune is repository-wide
    // and deletes an admin directory, so it is the last point at which a
    // replaced workspace can still be spared.
    //
    // 日本語
    // 情報収集と git が拒否した削除の間は開いており、フォールバックがシールドを検証し終えた時点では閉じている。
    // prune はリポジトリ全体に作用し、管理ディレクトリを削除するので、差し替えられたワークスペースを守れる最後の地点である。
    let asked = 0;
    const assertOpen = vi.fn(() => {
      asked += 1;
      if (asked >= 3) {
        throw Object.assign(new Error('generation closed'), {
          code: 'workspace_generation_closed',
        });
      }
    });
    const stale = { ...LINKED, prunable: 'gitdir file does not exist' };
    listMock.mockResolvedValue([MAIN, stale]);
    removeMock.mockRejectedValue(new Error('fatal: validation failed'));
    const guarded = {
      ...runtime('primary', ROOT, true),
      generationGuard: { assertOpen },
    } as unknown as WorkspaceRuntime;
    const app = mount([guarded]);

    const response = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: LINKED.path });

    expect(response.status).toBe(503);
    expect(dryRunMock).toHaveBeenCalled();
    expect(pruneMock).not.toHaveBeenCalled();
  });

  // 【補足】prune 完了後のシールド解除（unlock）が失敗しても、削除自体の成功（200）を失敗に置き換えないことを検証する。
  it('never turns a prune it finished into a failure it did not', async () => {
    const stale = {
      ...LINKED,
      prunable: 'gitdir file points to non-existent location',
    };
    const bystander = {
      ...LINKED,
      path: path.join(ROOT, 'other'),
      prunable: 'gitdir file points to non-existent location',
    };
    fs.rmSync(path.join(LINKED_PATH, '.git'));
    listMock
      .mockResolvedValueOnce([MAIN, stale, bystander])
      .mockResolvedValueOnce([MAIN, stale, bystander])
      .mockResolvedValueOnce([MAIN, stale, bystander])
      .mockResolvedValueOnce([MAIN, stale, bystander])
      .mockResolvedValueOnce([MAIN, stale])
      .mockResolvedValueOnce([MAIN]);
    removeMock.mockRejectedValue(new Error('fatal: validation failed'));
    // Releasing the shield is cleanup, and a rejection here would replace an
    // outcome that already happened — the retry would then answer 404.
    // シールドの解除は後片付けであり、ここでの reject は既に起きた結果を置き換えてしまう —
    // そうなると再試行は 404 を返すことになる。
    unlockMock.mockRejectedValue(new Error('fatal: could not unlock'));
    const app = mount([runtime('primary', ROOT, true)]);

    const response = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: LINKED.path });

    expect(pruneMock).toHaveBeenCalledTimes(1);
    expect(response.status).toBe(200);
  });

  // 【補足】未到達コミットによる拒否が優先される場合でも、状態不明（statusUnknown）の警告を一緒に返すことを検証する。
  it('carries the rest even when the unmerged refusal is the one that wins', async () => {
    // Two kinds of loss at once: the commits nothing keeps, and a working
    // tree that could not be read at all. Reporting only the first sends the
    // user past the second without a word.
    // 2 種類の損失が同時にある: どこにも保持されないコミットと、全く読めなかった作業ツリー。
    // 1 つ目だけを報告すると、2 つ目について何も言わずにユーザーを先に進ませてしまう。
    const detached = { ...LINKED, branch: null, detached: true };
    listMock.mockResolvedValue([MAIN, detached]);
    reachableMock.mockResolvedValue(false);
    statusMock.mockResolvedValue(null);
    const app = mount([runtime('primary', ROOT, true)]);

    const refused = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: LINKED.path });

    expect(refused.body).toMatchObject({
      code: 'worktree_unmerged_commits',
      unmergedHead: detached.head,
      statusUnknown: true,
    });
  });

  // 【補足】ブランチ上の worktree ではコミット到達可能性の確認（コストの高い探索）をしないことを検証する。
  it('never asks about reachability for a worktree on a branch', async () => {
    listMock.mockResolvedValue([MAIN, LINKED]);
    const app = mount([runtime('primary', ROOT, true)]);

    await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: LINKED.path });

    // The branch is what keeps them; the walk would be pure cost.
    // ブランチがそれらを保持している。到達可能性の探索は純粋なコストにしかならない。
    expect(reachableMock).not.toHaveBeenCalled();
  });

  // 【補足】変更数がすべて 0 でも、rebase などの操作が進行中なら 409 worktree_operation_in_progress で止めることを検証する。
  it('refuses an unfinished rebase that leaves every counter at zero', async () => {
    statusMock.mockResolvedValue({ ...CLEAN, operation: 'rebase' });
    listMock.mockResolvedValue([MAIN, LINKED]);
    const app = mount([runtime('primary', ROOT, true)]);

    const refused = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: LINKED.path });

    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({
      code: 'worktree_operation_in_progress',
      operation: 'rebase',
    });

    const forced = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: LINKED.path, force: true });
    expect(forced.status).toBe(200);
  });

  // 【補足】リポジトリ設定で非表示にされた未追跡ファイルも数える（countHiddenUntracked: true）よう git に依頼し、
  // ワークスペース固有の環境変数オブジェクトそのものを渡すことを検証する。
  it('asks git for untracked files the repository hides', async () => {
    listMock.mockResolvedValue([MAIN, LINKED]);
    const { rt, effectiveEnv } = runtimeWithOwnEnv('primary', ROOT);
    const app = mount([rt]);

    await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: LINKED.path });

    // `status.showUntrackedFiles = no` blinds git's own safety check too, so
    // this gate has to override it or the files are destroyed unannounced.
    // `status.showUntrackedFiles = no` は git 自身の安全チェックも見えなくするので、この関門がそれを上書きしなければ、
    // ファイルは予告なく破壊されてしまう。
    expect(statusMock).toHaveBeenCalledWith(LINKED.path, {
      countHiddenUntracked: true,
      env: effectiveEnv,
    });
    // The very object, not one equal to it.
    // 等価なオブジェクトではなく、まさに同一のオブジェクトであること。
    expect(statusMock.mock.calls[0]?.[1]?.env).toBe(effectiveEnv);
  });

  // 【補足】サブモジュール（ネストしたリポジトリ）を持つ worktree は、git に聞く前に 409 worktree_nested_repository で止め、
  // force で何が失われるかを伝えることを検証する。
  it('says a nested repository goes with the removal it is refusing', async () => {
    listMock.mockResolvedValue([MAIN, LINKED]);
    submodulesMock.mockResolvedValue('present');
    const app = mount([runtime('primary', ROOT, true)]);

    const refused = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: LINKED.path });

    // Refused before git is asked: its own sentence names submodules without
    // saying what forcing past it takes, and this one does.
    // git に聞く前に拒否する: git 自身の文はサブモジュールに触れるが、force で越えると何が失われるかは言わない。この拒否はそれを言う。
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({
      code: 'worktree_nested_repository',
      submodules: true,
    });
    expect(removeMock).not.toHaveBeenCalled();
  });

  // 【補足】gitfile が無い（チェックアウト側に問い合わせられない）場合は、管理ディレクトリ側の検査だけで
  // ネストしたリポジトリを検出することを検証する。
  it('warns about a nested repository no checkout is left to ask about', async () => {
    // With no gitfile there is nothing to run `git submodule status` in, so
    // the admin side is the only thing left that can answer — and it is the
    // side the repository is on.
    // gitfile が無いと `git submodule status` を実行する場所が無いので、答えられるのは管理側だけである —
    // そしてリポジトリがあるのもその側である。
    fs.rmSync(path.join(LINKED_PATH, '.git'));
    listMock.mockResolvedValue([
      MAIN,
      { ...LINKED, prunable: 'gitdir file points to non-existent location' },
    ]);
    adminModulesMock.mockResolvedValue('present');
    const app = mount([runtime('primary', ROOT, true)]);

    const refused = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: LINKED.path });

    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('worktree_nested_repository');
    expect(submodulesMock).not.toHaveBeenCalled();
  });

  // 【補足】staged / conflicted / unstaged / untracked のどの種類の未コミット作業も変更数に数え、1 回目で止めることを
  // ループで検証する。
  it('counts staged and conflicted work, not only what is unstaged', async () => {
    // Every kind of uncommitted work a forced removal would discard has to
    // reach the count, or a worktree whose only changes are staged — or in
    // conflict — is removed on the first click with no confirmation at all.
    // force 削除で失われるあらゆる種類の未コミット作業がカウントに反映されなければならない。さもないと、
    // 変更が staged だけ — あるいは競合中だけ — の worktree が、確認なしに最初のクリックで削除されてしまう。
    for (const field of [
      'staged',
      'conflicted',
      'unstaged',
      'untracked',
    ] as const) {
      vi.clearAllMocks();
      listMock.mockResolvedValue([MAIN, LINKED]);
      removeMock.mockResolvedValue(undefined);
      statusMock.mockResolvedValue({ ...CLEAN, [field]: 2 });
      const app = mount([runtime('primary', ROOT, true)]);

      const refused = await request(app)
        .post('/workspaces/primary/git/worktrees/remove')
        .send({ path: LINKED.path });

      // The field travels with the assertion, so a failure names the kind
      // of change that slipped through.
      // フィールド名をアサーションに含めておくことで、失敗時にどの種類の変更がすり抜けたかが分かる。
      expect([field, refused.status, refused.body.code]).toEqual([
        field,
        409,
        'worktree_dirty',
      ]);
      expect([field, refused.body.changes]).toEqual([field, 2]);
      expect([field, removeMock.mock.calls.length]).toEqual([field, 0]);
    }
  });

  // 【補足】理由の無いロック（locked: ''）もロックとして扱い、reason フィールドは含めないことを検証する。
  it('refuses a lock git recorded without a reason, and names none', async () => {
    // A bare `locked` line means an empty reason, which is a lock all the
    // same. Reporting `reason: ""` would render as a lock with a blank
    // explanation.
    // 理由の無い `locked` 行は空の理由を意味し、それでもロックであることに変わりはない。
    // `reason: ""` を返すと、説明欄が空白のロックとして表示されてしまう。
    listMock.mockResolvedValue([MAIN, { ...LINKED, locked: '' }]);
    const app = mount([runtime('primary', ROOT, true)]);

    const refused = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: LINKED.path });

    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('worktree_locked');
    expect(refused.body.reason).toBeUndefined();
  });

  // 【補足】git 自身が削除を拒否した場合（初期化済みサブモジュール等）に 409 worktree_remove_refused で force を提示し、
  // git のメッセージ（detail）を 512 文字以内に切り詰め、サロゲートペアの片割れを残さないことを検証する。
  it('offers force when git refused a removal that changed nothing', async () => {
    // git calls a worktree holding initialised submodules clean and still
    // refuses to remove it without force, so nothing earlier can catch this.
    // git は初期化済みサブモジュールを持つ worktree をクリーンとみなしつつ、force 無しでの削除は拒否する。
    // そのため、それより前の段階ではこれを捕捉できない。
    listMock.mockResolvedValue([MAIN, LINKED]);
    removeMock.mockRejectedValue(
      Object.assign(new Error('Command failed: git worktree remove'), {
        stderr:
          'fatal: working trees containing submodules cannot be moved or removed\n',
      }),
    );
    const app = mount([runtime('primary', ROOT, true)]);

    const refused = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: LINKED.path });

    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('worktree_remove_refused');
    expect(refused.body.detail).toContain('containing submodules');
    expect(pruneMock).not.toHaveBeenCalled();

    // git's prose goes into the confirmation body, so it is bounded like
    // every other git sentence a client is shown.
    // git の文章は確認画面の本文に入るので、クライアントに見せる他の git の文と同様に長さを制限する。
    removeMock.mockRejectedValue(
      Object.assign(new Error('Command failed: git worktree remove'), {
        stderr: `fatal: ${'verbose '.repeat(400)}`,
      }),
    );
    const long = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: LINKED.path });

    expect(long.body.code).toBe('worktree_remove_refused');
    expect(long.body.detail.length).toBeLessThanOrEqual(512);

    // And the bound counts UTF-16 units, so it must not leave half of an
    // astral character behind.
    // そして制限は UTF-16 のコード単位で数えるので、アストラル文字（絵文字など）の半分を残してはならない。
    removeMock.mockRejectedValue(
      Object.assign(new Error('Command failed: git worktree remove'), {
        // 'fatal: ' is 7 units, so the pair straddles the 512th.
        // 'fatal: ' は 7 単位なので、サロゲートペアがちょうど 512 番目をまたぐ。
        stderr: `fatal: ${'x'.repeat(504)}\u{1F600}tail`,
      }),
    );
    const astral = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: LINKED.path });

    const detail: string = astral.body.detail;
    const last = detail.charCodeAt(detail.length - 1);
    expect(last >= 0xd800 && last <= 0xdbff).toBe(false);
  });

  // 【補足】force 指定でも git に拒否された場合は、再度 force を提示せず git の失敗をそのまま返すことを検証する。
  it('never offers force twice for the same refusal', async () => {
    listMock.mockResolvedValue([MAIN, LINKED]);
    removeMock.mockRejectedValue(
      Object.assign(new Error('Command failed: git worktree remove'), {
        stderr:
          'fatal: working trees containing submodules cannot be moved or removed\n',
      }),
    );
    const app = mount([runtime('primary', ROOT, true)]);

    const forced = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: LINKED.path, force: true });

    // Forcing already failed, so a second click would spend itself on the
    // same refusal: git's own failure is what the user gets.
    // force は既に失敗しているので、2 回目のクリックは同じ拒否に費やされるだけである: ユーザーに返すのは git 自身の失敗である。
    expect(forced.status).toBeGreaterThanOrEqual(400);
    expect(forced.body.code).not.toBe('worktree_remove_refused');
  });

  // 【補足】どの force レベルでも git が拒否する状態（`.git` がディレクトリになっている）では force を提示しないことを検証する。
  it('never offers force for a registration git cannot validate', async () => {
    // Someone ran `git init` where the worktree was: git refuses this at
    // every force level, so a second click could only fail again.
    // 誰かが worktree の場所で `git init` を実行した: git はどの force レベルでもこれを拒否するので、2 回目のクリックは再び失敗するだけである。
    fs.rmSync(path.join(LINKED_PATH, '.git'));
    fs.mkdirSync(path.join(LINKED_PATH, '.git'));
    listMock.mockResolvedValue([MAIN, LINKED]);
    removeMock.mockRejectedValue(
      new Error(
        "fatal: validation failed, cannot remove working tree: '.git' is not a .git file, error code 10",
      ),
    );
    const app = mount([runtime('primary', ROOT, true)]);

    const response = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: LINKED.path });

    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(response.body.code).not.toBe('worktree_remove_refused');
    expect(pruneMock).not.toHaveBeenCalled();
  });

  // 【補足】作業ツリーを読めない場合は「変更なし」とみなさず 409 worktree_status_unknown で止めることを検証する。
  it('refuses when the working tree cannot be read at all', async () => {
    statusMock.mockResolvedValue(null);
    const app = mount([runtime('primary', ROOT, true)]);

    const response = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: LINKED_PATH });

    // Unreadable is not assumed clean: refuse, and let the user decide.
    // 読めないことをクリーンとはみなさない: 拒否して、ユーザーに判断させる。
    expect(response.status).toBe(409);
    expect(response.body.code).toBe('worktree_status_unknown');
    expect(removeMock).not.toHaveBeenCalled();
  });

  // 【補足】force は真偽値 true のときだけ有効で、'yes' のような truthy な文字列は force とみなさないことを検証する。
  it('treats anything but a true boolean as not forced', async () => {
    statusMock.mockResolvedValue({ ...CLEAN, untracked: 1 });
    const app = mount([runtime('primary', ROOT, true)]);

    const response = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: LINKED_PATH, force: 'yes' });

    // A truthy string is not consent to discard uncommitted work.
    // 真とみなされる文字列は、未コミット作業を捨てることへの同意ではない。
    expect(response.status).toBe(409);
    expect(response.body.code).toBe('worktree_dirty');
    expect(removeMock).not.toHaveBeenCalled();
  });

  // 【補足】git が失敗を返しても登録が消えていれば成功扱いにし、ディレクトリが残っていることを directoryRemains で伝えることを検証する。
  it('treats a dropped registration as done even when git reports failure', async () => {
    // git deletes the checkout and drops the registration as two steps and a
    // failed deletion does not stop the drop, so a rejection can still leave
    // the registration gone and the directory on disk.
    // git はチェックアウトの削除と登録の削除を 2 段階で行い、削除の失敗は登録の削除を止めない。そのため
    // reject されても、登録は消えてディレクトリはディスクに残っていることがある。
    listMock
      .mockResolvedValueOnce([MAIN, LINKED])
      .mockResolvedValueOnce([MAIN]);
    removeMock.mockRejectedValue(
      new Error("error: failed to delete '/x': Permission denied"),
    );
    const app = mount([runtime('primary', ROOT, true)]);

    const response = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: LINKED_PATH });

    expect(response.status).toBe(200);
    // Reported, because the confirmation the user answered promised the
    // directory would go and it is still there.
    // 報告する。ユーザーが答えた確認画面はディレクトリが消えると約束していたのに、まだ残っているからである。
    expect(response.body).toEqual({
      removed: true,
      path: LINKED_PATH,
      directoryRemains: true,
    });
    expect(fs.existsSync(LINKED_PATH)).toBe(true);
    expect(pruneMock).not.toHaveBeenCalled();
  });

  // 【補足】一覧に無いパスは 404 worktree_not_found、path 未指定は 400 になることを検証する。
  it('rejects an unknown path and a missing body path', async () => {
    const app = mount([runtime('primary', ROOT, true)]);
    const unknown = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: '/not/listed' });
    expect(unknown.status).toBe(404);
    expect(unknown.body.code).toBe('worktree_not_found');

    const missing = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({});
    expect(missing.status).toBe(400);
    expect(removeMock).not.toHaveBeenCalled();
  });

  // 【補足】deinit されたサブモジュール（チェックアウト側には現れず、管理ディレクトリ側にだけ残る）も検出することを検証する。
  it('names a nested repository the checkout no longer shows', async () => {
    // A deinitialised submodule keeps its repository under the worktree's
    // admin directory while `git submodule status` stops reporting it, so
    // asking the checkout alone answers that there is nothing to lose — and
    // git removes it without a word on the second click.
    //
    // 日本語
    // deinit されたサブモジュールは、`git submodule status` が報告しなくなった後も worktree の管理ディレクトリの下に
    // リポジトリを残す。そのためチェックアウトだけに問い合わせると失うものは無いと答えてしまい — git は 2 回目の
    // クリックで何も言わずにそれを削除してしまう。
    submodulesMock.mockResolvedValue('absent');
    adminModulesMock.mockResolvedValue('present');
    const app = mount([runtime('primary', ROOT, true)]);

    const refused = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: LINKED_PATH });

    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({
      code: 'worktree_nested_repository',
      submodules: true,
    });
    expect(removeMock).not.toHaveBeenCalled();
    // Asked about the worktree the request named, in the repository the
    // route is serving.
    // ルートが提供しているリポジトリの中で、リクエストが指定した worktree について問い合わせていること。
    expect(adminModulesMock).toHaveBeenCalledWith(ROOT, LINKED_PATH, {});
  });

  // 【補足】サブモジュール検査が両方失敗した場合は submodulesUnknown: true で「確認できなかった」と伝え、
  // 他の理由の拒否にも同じ情報を付けることを検証する。
  it('says it could not check, rather than that there is nothing to lose', async () => {
    // A probe that fails has not looked: a timeout, a corrupt index, a
    // directory the daemon may not read. Reading that as "no nested
    // repository" is how a forced removal deletes one nobody named — so the
    // refusal says what it could not tell, and the second click is the
    // user's to make knowing that.
    //
    // 日本語
    // 失敗した検査は「見ていない」のと同じ: タイムアウト、壊れたインデックス、デーモンが読めないディレクトリなど。
    // それを「ネストしたリポジトリは無い」と読むことこそ、force 削除が誰も名前を挙げなかったリポジトリを消してしまう
    // 原因である — だから拒否は確認できなかったことを伝え、それを知った上で 2 回目のクリックをするかはユーザーに委ねる。
    adminModulesMock.mockRejectedValue(new Error('EACCES: permission denied'));
    submodulesMock.mockRejectedValue(new Error('git ls-files timed out'));
    const app = mount([runtime('primary', ROOT, true)]);

    const refused = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: LINKED_PATH });

    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({
      code: 'worktree_nested_repository',
      submodulesUnknown: true,
    });
    // Not "there is one": nobody saw one.
    // 「ある」ではない: 誰も見ていないのだから。
    expect(refused.body.submodules).toBeUndefined();
    expect(removeMock).not.toHaveBeenCalled();

    // And the same uncertainty rides along on a refusal about something
    // else, since the second click overrides that one too.
    // そして同じ不確かさは、別の理由による拒否にも付いていく。2 回目のクリックはそれも上書きするからである。
    statusMock.mockResolvedValue({ ...CLEAN, unstaged: 2 });
    const dirty = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: LINKED_PATH });
    expect(dirty.body).toMatchObject({
      code: 'worktree_dirty',
      submodulesUnknown: true,
    });

    const forced = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: LINKED_PATH, force: true });
    expect(forced.status).toBe(200);
  });

  // 【補足】管理側・チェックアウト側のどちらか片方でも 'unknown' なら確認できなかったとして止めることを検証する。
  it('refuses on either side it could not look at, alone', async () => {
    // Each probe on its own, with the other answering "nothing here": one
    // side that could not look is enough to leave the question open.
    // それぞれの検査を単独で、もう一方は「何も無い」と答える状態で: 見られなかった側が 1 つあるだけで、問いは未解決のままになる。
    for (const [admin, checkout] of [
      ['unknown', 'absent'],
      ['absent', 'unknown'],
    ] as const) {
      vi.clearAllMocks();
      listMock.mockResolvedValue([MAIN, LINKED]);
      statusMock.mockResolvedValue(CLEAN);
      adminModulesMock.mockResolvedValue(admin);
      submodulesMock.mockResolvedValue(checkout);
      const app = mount([runtime('primary', ROOT, true)]);

      const refused = await request(app)
        .post('/workspaces/primary/git/worktrees/remove')
        .send({ path: LINKED_PATH });

      expect([admin, checkout, refused.status, refused.body.code]).toEqual([
        admin,
        checkout,
        409,
        'worktree_nested_repository',
      ]);
      expect(refused.body.submodulesUnknown).toBe(true);
      expect(removeMock).not.toHaveBeenCalled();
    }
  });

  // 【補足】片方で存在を確認でき、もう片方が不明なら、確認できた事実（submodules: true）を優先して伝えることを検証する。
  it('prefers what it saw to what it could not see', async () => {
    // One side found a repository; the other could not look. What is known
    // to be there is what the user is told.
    // 一方はリポジトリを見つけ、もう一方は見られなかった。ユーザーに伝えるのは、存在が分かっているものである。
    adminModulesMock.mockResolvedValue('present');
    submodulesMock.mockRejectedValue(new Error('git ls-files timed out'));
    const app = mount([runtime('primary', ROOT, true)]);

    const refused = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: LINKED_PATH });

    expect(refused.body).toMatchObject({
      code: 'worktree_nested_repository',
      submodules: true,
    });
    expect(refused.body.submodulesUnknown).toBeUndefined();
  });

  // 【補足】管理側が不明でもチェックアウト側に問い合わせ、存在が分かればそれを伝えることを検証する。
  it('still asks the checkout when the admin side could not look', async () => {
    // Not being able to see one side is no reason to stop at the other: if
    // the checkout does hold a repository, that is what the user is told —
    // not that it "could not be checked".
    // 片方が見えないことは、もう片方で止める理由にはならない: チェックアウトが実際にリポジトリを持っていれば、
    // 伝えるべきはそれであって「確認できなかった」ではない。
    adminModulesMock.mockResolvedValue('unknown');
    submodulesMock.mockResolvedValue('present');
    const app = mount([runtime('primary', ROOT, true)]);

    const refused = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: LINKED_PATH });

    expect(refused.body).toMatchObject({
      code: 'worktree_nested_repository',
      submodules: true,
    });
    expect(refused.body.submodulesUnknown).toBeUndefined();
  });

  // 【補足】gitfile の無い worktree にはチェックアウト側のサブモジュール検査をしない（親のメイン worktree の結果になる）ことを検証する。
  it('never asks a stranded worktree about its submodules', async () => {
    // `git submodule status` resolves the repository by walking up, so in a
    // worktree whose gitfile is gone it answers about the main worktree —
    // and this entry would be refused over somebody else's repository.
    // `git submodule status` は親ディレクトリへ遡ってリポジトリを解決するので、gitfile が消えた worktree では
    // メイン worktree について答えてしまう — そしてこのエントリが他人のリポジトリを理由に拒否されることになる。
    fs.rmSync(path.join(LINKED_PATH, '.git'));
    listMock.mockResolvedValue([
      MAIN,
      { ...LINKED, prunable: 'gitdir file points to non-existent location' },
    ]);
    adminModulesMock.mockResolvedValue('absent');
    const app = mount([runtime('primary', ROOT, true)]);

    const response = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: LINKED.path });

    expect(response.status).toBe(200);
    expect(submodulesMock).not.toHaveBeenCalled();
  });

  // 【補足】削除前の段階（シールドロック解除のための順番キー計算など）で起きた git の失敗も、未処理の reject にせず
  // 整形済みのエラー応答（スタックトレースを含まない）として返すことを検証する。
  it('answers a git failure it meets before the removal, redacted', async () => {
    // The shield lock this route left behind is released inside the
    // repository's turn, and computing that turn's key costs a listing of
    // its own. Its failure is a git failure like any other here — not
    // whatever the framework makes of an unhandled rejection.
    //
    // 日本語
    // このルートが残したシールドロックはリポジトリの順番の中で解除され、その順番のキーを計算するのにも
    // それ自体の一覧取得が必要になる。その失敗もここでは他と同じ git の失敗として扱う — フレームワークが
    // 未処理の reject をどう扱うかに任せるのではなく。
    listMock
      .mockResolvedValueOnce([MAIN, { ...LINKED, locked: PRUNE_GUARD_REASON }])
      .mockRejectedValue(
        new Error(`fatal: not a git repository: '${ROOT}/.git'`),
      );
    const app = mount([runtime('primary', ROOT, true)]);

    const response = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: LINKED.path });

    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(response.body.code ?? response.body.error).toBeTruthy();
    expect(JSON.stringify(response.body)).not.toContain('at Object.');
    expect(removeMock).not.toHaveBeenCalled();
  });

  // 【補足】同じリポジトリに属する複数ワークスペースからの同時削除でも、prune は同時に 1 つしか走らない
  // （peak が 1）ことを検証する。順番のキーは workspaceCwd ではなくリポジトリである。
  it('prunes one repository one removal at a time, across its workspaces', async () => {
    // `git worktree prune` is repository-wide, and the shield that narrows it
    // to one path only holds while nothing else is locking or unlocking
    // underneath it. Two workspaces of one repository are two different
    // `workspaceCwd`s and one prune, so the turn has to be keyed on the
    // repository — and the map that holds those turns has to keep the newest
    // one rather than the one that happened to finish.
    //
    // 日本語
    // `git worktree prune` はリポジトリ全体に作用し、それを 1 つのパスに絞り込むシールドは、その下で他に
    // ロック・アンロックをしているものが無い間しか効かない。1 つのリポジトリの 2 つのワークスペースは別々の
    // `workspaceCwd` だが prune は 1 つなので、順番はリポジトリをキーにしなければならない — そしてその順番を
    // 保持するマップは、たまたま完了したものではなく最新のものを保持しなければならない。
    const SECOND = path.join(ROOT, 'second-workspace');
    const THIRD = path.join(ROOT, 'third-workspace');
    const stale = [
      { cwd: ROOT, entry: { ...LINKED, path: path.join(ROOT, 'stale-a') } },
      { cwd: SECOND, entry: { ...LINKED, path: path.join(ROOT, 'stale-b') } },
      { cwd: THIRD, entry: { ...LINKED, path: path.join(ROOT, 'stale-c') } },
    ];
    const gone = new Set<string>();
    const mineFor = (cwd: string) =>
      stale.find((one) => one.cwd === cwd)!.entry;
    // Every workspace lists the same repository — git names the main worktree
    // first from any of them — and each sees only its own stale entry, so no
    // shield is needed and the prune is the only shared thing left.
    // どのワークスペースも同じリポジトリを一覧する — git はどこから聞かれてもメイン worktree を最初に挙げる —
    // そして各ワークスペースは自分の stale なエントリだけを見るので、シールドは不要で、共有されるのは prune だけになる。
    listMock.mockImplementation(async (cwd: string) => {
      const mine = mineFor(cwd);
      return gone.has(mine.path)
        ? [MAIN]
        : [MAIN, { ...mine, prunable: 'gitdir file points to non-existent' }];
    });
    dryRunMock.mockImplementation(async (cwd: string) => [
      { id: 'stale', worktreePath: mineFor(cwd).path },
    ]);
    removeMock.mockRejectedValue(
      new Error('fatal: validation failed, cannot remove working tree'),
    );
    let running = 0;
    let peak = 0;
    pruneMock.mockImplementation(async (cwd: string) => {
      running += 1;
      peak = Math.max(peak, running);
      await new Promise((resolve) => setTimeout(resolve, 15));
      gone.add(mineFor(cwd).path);
      running -= 1;
    });
    const app = mount([
      runtime('primary', ROOT, true),
      runtime('second', SECOND, true),
      runtime('third', THIRD, true),
    ]);

    const answers = await Promise.all(
      stale.map((one, index) =>
        request(app)
          .post(
            `/workspaces/${['primary', 'second', 'third'][index]}/git/worktrees/remove`,
          )
          .send({ path: one.entry.path }),
      ),
    );

    expect(answers.map((answer) => answer.status)).toEqual([200, 200, 200]);
    expect(pruneMock).toHaveBeenCalledTimes(3);
    expect(peak).toBe(1);
  });

  // 【補足】dry run の結果に名前の読めないエントリ（id: null）が含まれる場合は prune を許可しないことを検証する。
  it('refuses a prune that would take something it cannot name', async () => {
    // git announces one registration per line and writes the admin
    // directory's name into it verbatim; a name it cannot read leaves a
    // stand-in that names no worktree. Authorising on the entry that *was*
    // named would prune the other one with it.
    //
    // 日本語
    // git は 1 行に 1 つの登録を告知し、管理ディレクトリの名前をそのまま書き込む。読めない名前は、どの worktree も
    // 指さない代替表示になる。名前が挙がったエントリだけを根拠に許可すると、もう一方も一緒に prune してしまう。
    const stale = { ...LINKED, prunable: 'gitdir file does not exist' };
    removeMock.mockRejectedValue(new Error('fatal: validation failed'));
    const app = mount([runtime('primary', ROOT, true)]);
    for (const wouldDrop of [
      [
        { id: 'swift-fox', worktreePath: LINKED_PATH },
        { id: null, worktreePath: null },
      ],
      // And the stand-in on its own names nothing, so it is not this one
      // either — however many of them there are.
      // そして代替表示が単独でも何も指していないので、これでもない — いくつあったとしても。
      [{ id: null, worktreePath: null }],
    ]) {
      vi.clearAllMocks();
      listMock.mockResolvedValue([MAIN, stale]);
      removeMock.mockRejectedValue(new Error('fatal: validation failed'));
      dryRunMock.mockResolvedValue(wouldDrop);
      const refused = await request(app)
        .post('/workspaces/primary/git/worktrees/remove')
        .send({ path: LINKED.path });

      expect([wouldDrop.length, refused.status]).toEqual([
        wouldDrop.length,
        500,
      ]);
      expect(pruneMock).not.toHaveBeenCalled();
    }
  });

  // 【補足】処理完了後は順番待ちのマップ（pruneTurns）にリポジトリの行を残さない（メモリリークしない）ことを検証する。
  it('keeps no row for a repository once it is done with it', async () => {
    // The map is process-global and the daemon outlives many repositories,
    // so a row left behind for each one it ever pruned is a row per
    // repository forever.
    // このマップはプロセス全体で共有され、デーモンは多くのリポジトリより長生きするので、prune したリポジトリごとに行を残すと、リポジトリ 1 つにつき 1 行が永遠に残る。
    const before = pruneTurnsHeld();
    const stale = { ...LINKED, prunable: 'gitdir file does not exist' };
    listMock
      .mockResolvedValueOnce([MAIN, stale])
      .mockResolvedValueOnce([MAIN, stale])
      .mockResolvedValueOnce([MAIN, stale])
      .mockResolvedValueOnce([MAIN, stale])
      .mockResolvedValue([MAIN]);
    removeMock.mockRejectedValue(new Error('fatal: validation failed'));
    const app = mount([runtime('primary', ROOT, true)]);

    const response = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: LINKED.path });

    expect(response.status).toBe(200);
    expect(pruneMock).toHaveBeenCalledTimes(1);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(pruneTurnsHeld()).toBe(before);
  });

  // 【補足】worktree 内の `..data` という名前の子ディレクトリにあるワークスペースも、内側にあるとして削除を拒否することを検証する。
  it('refuses a workspace in a directory whose name begins with two dots', async () => {
    // `..data` is a child, not the parent: a prefix test on the relative
    // path calls it outside and lets the removal take the workspace in it.
    // `..data` は親ではなく子である: 相対パスへの接頭辞判定だとそれを外側と判断し、削除がその中のワークスペースを巻き込むのを許してしまう。
    const inside = path.join(LINKED_PATH, '..data');
    const app = mount([
      runtime('primary', ROOT, true),
      runtime('dotted', inside, true),
    ]);

    const response = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: LINKED_PATH, force: true });

    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({
      code: 'worktree_is_workspace',
      workspaceCwd: inside,
    });
    expect(removeMock).not.toHaveBeenCalled();
  });

  // On Windows a backslash is the separator, so this name is not a child
  // there; the shape is POSIX's, where it is an ordinary character.
  // Windows ではバックスラッシュが区切り文字なので、この名前はそこでは子にならない。これは通常の文字として扱われる POSIX での形である。
  // 【補足】it.skipIf(条件) は条件が真のときテストをスキップする。
  it.skipIf(process.platform === 'win32')(
    'refuses a workspace in a child whose name holds a backslash',
    async () => {
      const inside = path.join(LINKED_PATH, '..\\data');
      const app = mount([
        runtime('primary', ROOT, true),
        runtime('backslash', inside, true),
      ]);

      const response = await request(app)
        .post('/workspaces/primary/git/worktrees/remove')
        .send({ path: LINKED_PATH, force: true });

      expect(response.status).toBe(409);
      expect(response.body.code).toBe('worktree_is_workspace');
      expect(removeMock).not.toHaveBeenCalled();
    },
  );

  // 【補足】大文字小文字を区別しないファイルシステムでは、表記の異なるパスで登録されたワークスペースも同一とみなして
  // 拒否することを検証する（区別するファイルシステムでは別ディレクトリなので 200）。
  it('refuses a workspace registered under another spelling of the path', async () => {
    // A daemon that canonicalises an added workspace through the platform
    // records the spelling the disk has; git records the one it was given.
    // On a volume that folds case those are one directory, and a gate that
    // compares the bytes lets the removal through.
    //
    // 日本語
    // 追加されたワークスペースをプラットフォーム経由で正規化するデーモンは、ディスク上の表記を記録する。git は与えられた
    // 表記を記録する。大文字小文字を区別しないボリュームではそれらは同じディレクトリであり、バイト列で比較する関門は削除を通してしまう。
    const folded = path.join(path.dirname(LINKED_PATH), 'SWIFT-FOX');
    const foldsCase = fs.existsSync(folded);
    const app = mount([
      runtime('primary', ROOT, true),
      runtime('folded', folded, true),
    ]);

    const response = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: LINKED_PATH, force: true });

    // Where the volume does not fold, `SWIFT-FOX` really is somewhere else.
    // 大文字小文字を区別するボリュームでは、`SWIFT-FOX` は本当に別の場所である。
    expect([foldsCase, response.status]).toEqual([
      foldsCase,
      foldsCase ? 409 : 200,
    ]);
    if (foldsCase) {
      expect(response.body.code).toBe('worktree_is_workspace');
      expect(removeMock).not.toHaveBeenCalled();
    }
  });

  // 【補足】順番待ちマップの行を削除するのは、その行が自分の順番のままである場合に限ることを検証する。
  // 3 つの削除を順に投入し、手動で解放するゲート（Promise の resolve）で prune の実行タイミングを制御して、
  // 同時実行が起きない（peak が 1、enter/exit が交互に 6 件）ことを確認する。
  it('keeps the turn that is waiting, not the one that finished', async () => {
    const waitUntil = async (done: () => boolean) => {
      for (let tries = 0; tries < 200 && !done(); tries += 1) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      expect(done()).toBe(true);
    };
    // The turn map drops a repository's row once nothing is queued behind
    // it. "Nothing is queued" has to mean the row is still the one this turn
    // put there: a removal that settles while another is running would
    // otherwise drop that one's row, and the next arrival starts a second
    // prune of the same repository beside it.
    //
    // 日本語
    // 順番マップは、後ろに何も並んでいなければリポジトリの行を削除する。「何も並んでいない」とは、その行がまだこの順番の
    // 入れたものであることを意味しなければならない: さもないと、別の削除が実行中に完了した削除がその行を消してしまい、
    // 次に来たものが同じリポジトリの 2 つ目の prune を並行して始めてしまう。
    const SECOND = path.join(ROOT, 'second-workspace');
    const THIRD = path.join(ROOT, 'third-workspace');
    const ids = ['primary', 'second', 'third'] as const;
    const cwds = [ROOT, SECOND, THIRD];
    const stale = cwds.map((cwd, index) => ({
      cwd,
      entry: { ...LINKED, path: path.join(ROOT, `stale-${index}`) },
    }));
    const gone = new Set<string>();
    const mineFor = (cwd: string) =>
      stale.find((one) => one.cwd === cwd)!.entry;
    listMock.mockImplementation(async (cwd: string) => {
      const mine = mineFor(cwd);
      return gone.has(mine.path)
        ? [MAIN]
        : [MAIN, { ...mine, prunable: 'gitdir file does not exist' }];
    });
    dryRunMock.mockImplementation(async (cwd: string) => [
      { id: 'stale', worktreePath: mineFor(cwd).path },
    ]);
    removeMock.mockRejectedValue(new Error('fatal: validation failed'));

    // Registered before anything runs: a gate created after its prune has
    // already entered would never be opened.
    // 何かが動き出す前に登録しておく: prune が既に入った後に作られたゲートは、決して開かれない。
    const entered = new Map<string, () => void>();
    const enteredAt = new Map<string, Promise<void>>();
    const release = new Map<string, () => void>();
    for (const cwd of cwds) {
      enteredAt.set(
        cwd,
        new Promise<void>((resolve) => entered.set(cwd, resolve)),
      );
    }
    let running = 0;
    let peak = 0;
    const trace: string[] = [];
    pruneMock.mockImplementation(async (cwd: string) => {
      running += 1;
      peak = Math.max(peak, running);
      trace.push(`enter:${cwd}`);
      await new Promise<void>((resolve) => {
        release.set(cwd, resolve);
        entered.get(cwd)?.();
      });
      gone.add(mineFor(cwd).path);
      trace.push(`exit:${cwd}`);
      running -= 1;
    });
    const app = mount(ids.map((id, index) => runtime(id, cwds[index], true)));
    // `.then` is what sends a supertest request; holding the builder would
    // leave it unsent and every gate below waiting on it.
    // `.then` こそが supertest のリクエストを送信するものである。ビルダーを保持しているだけでは送信されず、以下のゲートはすべてそれを待ち続けることになる。
    const remove = (index: number) =>
      request(app)
        .post(`/workspaces/${ids[index]}/git/worktrees/remove`)
        .send({ path: stale[index].entry.path })
        .then((answer) => answer);

    const first = remove(0);
    await enteredAt.get(ROOT);
    // Queued behind the first, and — this is the point — still queued when
    // the first settles. `removeGitWorktree` is the last thing the route
    // does before taking its turn, so waiting for that call is how the test
    // knows the second removal has reached the queue rather than merely
    // been sent.
    //
    // 日本語
    // 1 つ目の後ろに並び — これが肝心な点だが — 1 つ目が完了した時点でもまだ並んでいる状態にする。
    // `removeGitWorktree` はルートが順番を取る前に行う最後の処理なので、その呼び出しを待つことで、テストは 2 つ目の削除が
    // 単に送信されただけでなくキューに到達したことを知る。
    const second = remove(1);
    await waitUntil(() =>
      removeMock.mock.calls.some((call) => call[1] === stale[1].entry.path),
    );
    await new Promise((resolve) => setTimeout(resolve, 30));
    release.get(ROOT)!();
    expect((await first).status).toBe(200);
    await enteredAt.get(SECOND);

    // Arrives while the second is still pruning: with the row dropped by the
    // first's settle, this one starts its own prune beside it.
    // 2 つ目がまだ prune している間に到着する: 1 つ目の完了で行が消されていたら、これは並行して自分の prune を始めてしまう。
    const third = remove(2);
    await waitUntil(() =>
      removeMock.mock.calls.some((call) => call[1] === stale[2].entry.path),
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    release.get(SECOND)!();
    expect((await second).status).toBe(200);
    await enteredAt.get(THIRD);
    release.get(THIRD)!();
    expect((await third).status).toBe(200);

    expect(pruneMock).toHaveBeenCalledTimes(3);
    expect([peak, trace.length]).toEqual([1, 6]);
  });
});
