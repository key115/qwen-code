/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * The seam between these routes and git itself.
 *
 * `workspace-git-worktrees.test.ts` mocks the whole core git layer to pin the
 * route's decisions, which means it would pass just as well if
 * `removeGitWorktree` did nothing at all. Everything here runs against real
 * temporary repositories with nothing mocked, so each assertion is about what
 * git actually did to the filesystem: a refusal that leaves the checkout in
 * place, a forced removal that deletes it, a stale registration that goes away
 * alone, and the one registration git refuses to remove at any force level —
 * a directory that outlived its gitfile — reaching the prune fallback with its
 * files untouched.
 *
 * 日本語
 * これらのルートと git 本体との継ぎ目（seam）。
 *
 * `workspace-git-worktrees.test.ts` はルートの判断を固定するために core の git 層全体をモックして
 * いるので、`removeGitWorktree` が何もしなかったとしても同じように通ってしまう。ここではすべてを
 * 本物の一時リポジトリに対して、何もモックせずに実行するので、各アサーションは git が実際に
 * ファイルシステムに何をしたかについてのものになる: チェックアウトを残したままの拒否、それを削除する
 * 強制削除、単独で消える stale（実体が無くなった）登録、そして git がどの強制レベルでも削除を拒否する
 * 唯一の登録 — gitfile より長生きしたディレクトリ — が、ファイルに手を付けずに prune への
 * フォールバックに到達すること。
 */

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import express from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import { sendBridgeError } from '../server/error-response.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { registerWorkspaceQualifiedGitWorktreeRoutes } from './workspace-git-worktrees.js';

// 【補足】このファイルの役割: ./workspace-git-worktrees.ts の worktree 管理ルート
// （`GET .../git/worktrees` 一覧、`GET .../git/worktrees/status` 状態、
// `POST .../git/worktrees/remove` 削除）を、モックなしの本物の git で検証する統合テスト。
// 削除は破壊的操作なので、ルートは「強制（force: true）で何が失われるか」を先に調べて 409 で
// 知らせる設計になっている。ここではその各拒否理由（worktree_dirty / worktree_locked /
// worktree_unmerged_commits / worktree_nested_repository / worktree_in_use / worktree_is_main /
// worktree_is_workspace）と、git が通常の削除を拒否する壊れた登録を prune で片付けるフォールバックが、
// 実際のファイルシステム上で正しく動くかを確かめる。
// 実 git を何度も起動するため、各テストに 20〜30 秒のタイムアウト（it の第 3 引数）を設定している。
// モック版の単体テストは同じディレクトリの workspace-git-worktrees.test.ts。

/** The wire shape the list route emits, as the tests read it back. （一覧ルートが返す通信上の形。テストが読み戻す際の型） */
interface ListedWorktree {
  path: string;
  head: string;
  branch: string | null;
  isMain: boolean;
  isWorkspace: boolean;
  slug?: string;
  prunable?: string;
  locked?: string;
}
// 【補足】ListedWorktree の各フィールド: path=worktree の絶対パス、head=HEAD のコミット SHA、
// branch=チェックアウト中のブランチ（detached なら null）、isMain=メインの作業ツリーか、
// isWorkspace=現在のワークスペース自身か、slug=デーモンが管理する `.qwen/worktrees/<slug>` の名前、
// prunable=git が prune 可能と判断した理由、locked=ロック理由（理由なしのロックは空文字）。

// 【補足】作成した一時ディレクトリ。afterEach で削除する。
const tmpRoots: string[] = [];

/**
 * git with the host's own configuration out of the way.
 *
 * Every repository these tests build configures what it needs. Leaving the
 * machine's `~/.gitconfig` readable would let a test pass here because the
 * author has an identity or a hook path set, and fail on a runner that does
 * not — which is exactly how a commit made in a submodule clone got through.
 *
 * 日本語
 * ホスト自身の設定を除外した状態で git を実行する。
 *
 * これらのテストが作るリポジトリはどれも必要なものを自分で設定する。マシンの `~/.gitconfig` を
 * 読めるままにしておくと、作者の環境では ID やフックのパスが設定されているから通り、それらが無い
 * CI ランナーでは失敗する、ということが起こる — サブモジュールの clone 内で行ったコミットが
 * すり抜けたのはまさにこの経緯である。
 * 【補足】GIT_CONFIG_GLOBAL / GIT_CONFIG_SYSTEM を /dev/null にしてグローバル・システム設定を無効化する。
 * ただしこれはフィクスチャ準備用の git だけで、テスト対象のルートは process.env をそのまま使う。
 */
function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_SYSTEM: '/dev/null',
    },
  });
}

/** Give a repository the identity and the quiet the fixtures need. （フィクスチャに必要な ID（user.name/email）と、余計な動作をしない静かな設定をリポジトリに与える） */
function configure(dir: string): void {
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'Test');
  git(dir, 'config', 'commit.gpgsign', 'false');
  // Neutralize an inherited global core.hooksPath (hook managers installed
  // machine-wide), which would otherwise run somebody else's hooks here.
  // 継承されたグローバルな core.hooksPath（マシン全体に入れたフックマネージャー）を無効化する。
  // さもないと、ここで他人のフックが実行されてしまう。
  git(dir, 'config', 'core.hooksPath', path.join(dir, '.git', 'hooks'));
}

// 【補足】main ブランチに初期コミットを作り、slugs の各要素について `qwen/<slug>` ブランチの
// リンク worktree を追加する。戻り値は本体リポジトリのパスと worktree のパス配列（slugs と同順）。
/** A repository with `.qwen/worktrees/<slug>` checkouts, as the daemon makes. （デーモンが作るのと同じ `.qwen/worktrees/<slug>` のチェックアウトを持つリポジトリ） */
function makeRepo(slugs: string[] = []): { repo: string; worktrees: string[] } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-wt-routes-'));
  tmpRoots.push(root);
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  configure(repo);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'init');
  const worktrees = slugs.map((slug) => {
    const target = path.join(repo, '.qwen', 'worktrees', slug);
    git(repo, 'worktree', 'add', '-q', target, '-b', `qwen/${slug}`);
    return target;
  });
  return { repo, worktrees };
}

// 【補足】テスト用の WorkspaceRuntime を作る。liveSessions は、そのワークスペースで実行中の
// セッション（worktree.path を持つものはその worktree を使用中）として bridge.listWorkspaceSessions が
// 返す一覧。削除ルートは使用中の worktree を worktree_in_use で拒否する。
function runtime(
  workspaceCwd: string,
  liveSessions: Array<{ sessionId: string; worktree?: { path: string } }> = [],
  workspaceId = 'primary',
): WorkspaceRuntime {
  return {
    workspaceId,
    workspaceCwd,
    primary: workspaceId === 'primary',
    trusted: true,
    // Session state beside the repository under test: the removal gate reads
    // session sidecars, and without this it would read the real home's.
    // テスト対象リポジトリの隣に置くセッション状態: 削除ゲートはセッションのサイドカーファイルを
    // 読むので、これが無いと本物のホームディレクトリのものを読んでしまう。
    sessionRuntimeBaseDir: path.join(workspaceCwd, '..', '.session-runtime'),
    // A real runtime carries the daemon's whole environment, which is what
    // puts git on PATH; a sparse overlay here would not reach git at all.
    // 本物のランタイムはデーモンの環境変数をすべて持っており、それが git を PATH に載せている。
    // ここで疎な（一部だけの）オーバーレイにすると git にまったく到達できない。
    env: { mode: 'parent-process', overlayKeys: [], effectiveEnv: process.env },
    bridge: {
      publishWorkspaceEvent: vi.fn(),
      // Bound to one workspace, like the real bridge: any other cwd is `[]`.
      // 本物の bridge と同様に 1 つのワークスペースに紐づく: それ以外の cwd では `[]` を返す。
      listWorkspaceSessions: (cwd: string) =>
        cwd === workspaceCwd ? liveSessions : [],
    } as unknown as AcpSessionBridge,
  } as unknown as WorkspaceRuntime;
}

// 【補足】worktree ルートを登録した Express アプリを作る。mutate は認可を素通しにするスタブ。
function mount(runtimes: WorkspaceRuntime[]) {
  const app = express();
  app.use(express.json());
  registerWorkspaceQualifiedGitWorktreeRoutes(app, {
    workspaceRegistry: createWorkspaceRegistry(runtimes),
    sendBridgeError,
    mutate:
      () =>
      (_req: unknown, _res: unknown, next: () => void): void =>
        next(),
  });
  return app;
}

/** Paths git still has registered, as the route's own listing sees them. （ルート自身の一覧から見た、git にまだ登録されている worktree のパス一覧。[0] は常にメイン） */
async function registeredPaths(app: express.Express): Promise<string[]> {
  const response = await request(app).get('/workspaces/primary/git/worktrees');
  expect(response.status).toBe(200);
  return (response.body.worktrees as ListedWorktree[]).map(
    (entry) => entry.path,
  );
}

afterEach(() => {
  for (const root of tmpRoots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe('workspace git worktree routes against real git', () => {
  // 【補足】一覧の正常系: メイン（isMain かつ現在のワークスペース）が先頭、管理下の worktree は
  // slug 付きで 2 番目に並ぶ。パス比較は realpath で正規化して行う（macOS の /tmp 対策）。
  it('lists the real repository, marking the workspace and managed slugs', async () => {
    const { repo, worktrees } = makeRepo(['swift-fox']);
    const app = mount([runtime(repo)]);

    const response = await request(app).get(
      '/workspaces/primary/git/worktrees',
    );

    expect(response.status).toBe(200);
    expect(response.body.available).toBe(true);
    const entries = response.body.worktrees as ListedWorktree[];
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({
      isMain: true,
      isWorkspace: true,
      branch: 'main',
    });
    expect(entries[0].head).toMatch(/^[0-9a-f]{40}$/);
    expect(entries[1]).toMatchObject({
      isMain: false,
      isWorkspace: false,
      branch: 'qwen/swift-fox',
      slug: 'swift-fox',
    });
    expect(fs.realpathSync(entries[1].path)).toBe(
      fs.realpathSync(worktrees[0]),
    );
  }, 20_000);

  // 【補足】状態ルートが worktree の変更数（untracked / staged など）を返すこと、そして
  // このリポジトリの worktree として登録されていない任意のパスは 404 worktree_not_found で
  // 拒否する（他のリポジトリを覗く道具にさせない）ことを検証する。
  it('reads a real worktree’s counters and refuses an arbitrary path', async () => {
    const { repo, worktrees } = makeRepo(['swift-fox']);
    fs.writeFileSync(path.join(worktrees[0], 'untracked.txt'), 'x\n');
    const app = mount([runtime(repo)]);
    const listed = (await registeredPaths(app))[1];

    const status = await request(app).get(
      `/workspaces/primary/git/worktrees/status?path=${encodeURIComponent(listed)}`,
    );
    expect(status.status).toBe(200);
    expect(status.body).toMatchObject({
      available: true,
      branch: 'qwen/swift-fox',
      untracked: 1,
      staged: 0,
    });

    // A directory that is a real git repository but not one of this
    // repository's worktrees is still refused, so the probe cannot be aimed.
    // 本物の git リポジトリであっても、このリポジトリの worktree の 1 つでないディレクトリは拒否される。
    // だから状態の問い合わせを任意の場所に向けることはできない。
    const other = makeRepo().repo;
    const refused = await request(app).get(
      `/workspaces/primary/git/worktrees/status?path=${encodeURIComponent(other)}`,
    );
    expect(refused.status).toBe(404);
    expect(refused.body.code).toBe('worktree_not_found');
  }, 20_000);

  it('answers for the main worktree, whose `.git` is a directory', async () => {
    // No linked worktree: `.qwen/worktrees/` would itself be untracked and
    // the count is the assertion here.
    // リンク worktree は作らない: 作ると `.qwen/worktrees/` 自体が未追跡になり、ここでの
    // アサーションである件数が狂うため。
    const { repo } = makeRepo();
    fs.writeFileSync(path.join(repo, 'untracked.txt'), 'x\n');
    const app = mount([runtime(repo)]);
    const main = (await registeredPaths(app))[0];

    const status = await request(app).get(
      `/workspaces/primary/git/worktrees/status?path=${encodeURIComponent(main)}`,
    );

    // The readability gate asks whether `<path>/.git` is a gitfile, which is
    // how git reaches a *linked* worktree. The main worktree is the one entry
    // that legitimately keeps a `.git` directory instead, so it needs the
    // exception — without it the repository's own checkout is the only one
    // the tab cannot show state for.
    // 読み取り可能性のゲートは `<path>/.git` が gitfile（gitdir を指すファイル）かどうかを問う。
    // それが git が「リンクされた」worktree に到達する方法だからである。メインの worktree は
    // 正当に `.git` を「ディレクトリ」として持つ唯一のエントリなので例外扱いが必要 — それが無いと、
    // リポジトリ自身のチェックアウトだけがタブで状態を表示できなくなる。
    expect(status.status).toBe(200);
    expect(status.body).toMatchObject({
      available: true,
      branch: 'main',
      untracked: 1,
    });
  }, 20_000);

  it('carries a lock git recorded without a reason', async () => {
    const { repo, worktrees } = makeRepo(['locked-fox']);
    // `git worktree lock` with no `--reason` records a bare `locked` line, so
    // the reason is the empty string. Presence is the lock; anything that
    // tests this field for truthiness drops the lock altogether.
    // `--reason` なしの `git worktree lock` は中身のない `locked` 行を記録するので、理由は空文字になる。
    // 「存在すること」がロックを意味する。このフィールドを真偽値（truthy）で判定する処理は、
    // ロックを丸ごと見落としてしまう。
    // 【補足】JavaScript では空文字 '' は falsy なので、`if (entry.locked)` と書くとロックを見逃す。
    git(repo, 'worktree', 'lock', worktrees[0]);
    const app = mount([runtime(repo)]);

    const listed = await request(app).get('/workspaces/primary/git/worktrees');

    expect(listed.status).toBe(200);
    const entry = (listed.body.worktrees as ListedWorktree[])[1];
    expect(entry.locked).toBe('');
  }, 20_000);

  // 【補足】削除の基本形「2 段階クリック」: 未コミット変更がある worktree は 1 回目で 409
  // worktree_dirty（changes = 変更数）を返して残し、force: true の 2 回目で実際に削除する。
  // 削除しても worktree のブランチ（qwen/swift-fox）は消さないことも確認する。
  it('refuses a dirty worktree, then deletes it from disk when forced', async () => {
    const { repo, worktrees } = makeRepo(['swift-fox']);
    fs.writeFileSync(path.join(worktrees[0], 'work.txt'), 'in progress\n');
    const app = mount([runtime(repo)]);
    const listed = (await registeredPaths(app))[1];

    const refused = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: listed });
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ code: 'worktree_dirty', changes: 1 });
    // The refusal is the point: the checkout is still there.
    // 拒否こそが要点: チェックアウトはまだ残っている。
    expect(fs.existsSync(worktrees[0])).toBe(true);

    const forced = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: listed, force: true });
    expect(forced.status).toBe(200);
    expect(fs.existsSync(worktrees[0])).toBe(false);
    expect(await registeredPaths(app)).toHaveLength(1);
    // Removal drops the checkout, never the branch.
    // 削除が消すのはチェックアウトであって、ブランチは決して消さない。
    expect(git(repo, 'branch', '--list', 'qwen/swift-fox').trim()).toBe(
      'qwen/swift-fox',
    );
  }, 20_000);

  // 【補足】変更のない worktree は force なしで 1 回で削除できる。
  it('removes a clean worktree without force', async () => {
    const { repo, worktrees } = makeRepo(['swift-fox']);
    const app = mount([runtime(repo)]);
    const listed = (await registeredPaths(app))[1];

    const response = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: listed });

    expect(response.status).toBe(200);
    expect(fs.existsSync(worktrees[0])).toBe(false);
    // git really deleted it, so nothing is claimed about leftovers.
    // git が本当に削除したので、残骸については何も主張しない（directoryRemains などのキーが無い）。
    expect(response.body).toEqual({ removed: true, path: listed });
    expect(await registeredPaths(app)).toHaveLength(1);
  }, 20_000);

  // 【補足】ディレクトリが既に消えた stale な登録が 2 つあるとき、指定した 1 つ（gone-a）だけを
  // 登録解除し、もう 1 つ（gone-b）は残すこと。
  it('drops one stale registration and leaves the repository’s others', async () => {
    const { repo, worktrees } = makeRepo(['gone-a', 'gone-b']);
    fs.rmSync(worktrees[0], { recursive: true, force: true });
    fs.rmSync(worktrees[1], { recursive: true, force: true });
    const app = mount([runtime(repo)]);
    const listed = await registeredPaths(app);
    expect(listed).toHaveLength(3);

    const response = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: listed[1] });

    expect(response.status).toBe(200);
    // Repository-wide prune would have taken `gone-b` with it.
    // リポジトリ全体に対する prune だったら `gone-b` まで一緒に消していたはず。
    expect(await registeredPaths(app)).toEqual([listed[0], listed[2]]);
  }, 20_000);

  // 【補足】worktree の `.git`（gitfile）だけが消えてディレクトリが残った登録の削除。git の
  // `worktree remove` はこれを拒否するので prune にフォールバックし、登録だけ解除してファイルは残す。
  // 応答の directoryRemains: true で「ディレクトリはまだある」ことを UI に伝える。
  it('clears a registration whose directory outlived its gitfile, keeping the files', async () => {
    const { repo, worktrees } = makeRepo(['orphan']);
    const kept = path.join(worktrees[0], 'kept.txt');
    fs.writeFileSync(kept, 'not mine to delete\n');
    fs.rmSync(path.join(worktrees[0], '.git'));
    const app = mount([runtime(repo)]);
    const listed = await request(app).get('/workspaces/primary/git/worktrees');
    const entry = (listed.body.worktrees as ListedWorktree[])[1];
    expect(entry.prunable).toBeTruthy();

    // `git worktree remove` rejects this at every force level, so the route
    // falls back to prune. Removal is about the registration, never the
    // directory's contents.
    // `git worktree remove` はどの強制レベルでもこれを拒否するので、ルートは prune に
    // フォールバックする。削除が扱うのは登録であって、ディレクトリの中身では決してない。
    const response = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: entry.path });

    expect(response.status).toBe(200);
    expect(await registeredPaths(app)).toHaveLength(1);
    expect(fs.readFileSync(kept, 'utf8')).toBe('not mine to delete\n');
    // The row is about to disappear from the tab, which on its own reads as
    // "the directory is gone". It is not, and the response says so.
    // 行はまもなくタブから消え、それだけだと「ディレクトリが無くなった」と読める。実際はそうではなく、
    // 応答がそれを伝える。
    expect(response.body.directoryRemains).toBe(true);
  }, 20_000);

  it('leaves the repository\u2019s other stale entries alone when it prunes', async () => {
    const { repo, worktrees } = makeRepo(['orphan', 'vanished']);
    // `orphan` keeps its directory and loses its gitfile: git refuses it
    // per-path at every force level, so it is the one that reaches prune.
    // `orphan` はディレクトリを残して gitfile を失う: git はパス指定ではどの強制レベルでも拒否する
    // ので、prune に到達するのはこちら。
    // 【補足】このテストは prune フォールバックの安全性を検証する。`git worktree prune` は
    // リポジトリ全体の stale 登録を一括で消してしまうため、ルートは対象以外の stale 登録（vanished）を
    // 一時的にロック（シールド）してから prune し、終わったらロックを外す。対象（orphan）だけが消え、
    // vanished は登録もコミットも残り、シールドのロックも残っていないことを確認する。
    fs.rmSync(path.join(worktrees[0], '.git'));
    // `vanished` is stale too, and repository-wide prune would take it — with
    // the admin directory that is the last thing pointing at its commits.
    // `vanished` も stale で、リポジトリ全体の prune はこれも消してしまう — そのコミットを指す
    // 最後のもの（管理ディレクトリ `.git/worktrees/vanished`）ごと。
    const survivorHead = git(repo, 'rev-parse', 'qwen/vanished').trim();
    fs.rmSync(worktrees[1], { recursive: true, force: true });
    const app = mount([runtime(repo)]);
    const listed = await registeredPaths(app);
    expect(listed).toHaveLength(3);

    const response = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: listed.find((entry) => entry.endsWith('orphan'))! });

    expect(response.status).toBe(200);
    const after = await registeredPaths(app);
    expect(after.some((entry) => entry.endsWith('orphan'))).toBe(false);
    expect(after.some((entry) => entry.endsWith('vanished'))).toBe(true);
    // And the shield is released, not left on the survivor.
    // そしてシールドは解除されており、生き残った方に残されていない。
    // 【補足】`.find(...)!` の `!` は「undefined ではない」とコンパイラに伝える非 null アサーション。
    const rows = await request(app).get('/workspaces/primary/git/worktrees');
    const survivor = (rows.body.worktrees as ListedWorktree[]).find((row) =>
      row.path.endsWith('vanished'),
    )!;
    expect(survivor.locked).toBeUndefined();
    expect(survivor.head).toBe(survivorHead);
  }, 20_000);

  it('ignores a stray file in the admin directory', async () => {
    const { repo, worktrees } = makeRepo(['orphan']);
    fs.rmSync(path.join(worktrees[0], '.git'));
    // `git worktree prune -v` names this too ("not a valid directory"), and
    // counting it would fail the removal for a reason that has nothing to do
    // with any worktree.
    // `git worktree prune -v` はこれも（"not a valid directory" として）挙げるが、それを数えると
    // どの worktree とも無関係な理由で削除が失敗してしまう。
    // 【補足】.DS_Store は macOS の Finder が勝手に作るファイル。管理ディレクトリに紛れ込みうる。
    fs.writeFileSync(path.join(repo, '.git', 'worktrees', '.DS_Store'), 'x');
    const app = mount([runtime(repo)]);
    const listed = (await registeredPaths(app))[1];

    const response = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: listed });

    expect(response.status).toBe(200);
    expect(await registeredPaths(app)).toHaveLength(1);
  }, 20_000);

  it('refuses rather than pruning past a registration the listing cannot show', async () => {
    const { repo, worktrees } = makeRepo(['orphan', 'hidden']);
    // `orphan` keeps its directory and loses its gitfile: git refuses it
    // per-path, so it reaches the prune fallback.
    // `orphan` はディレクトリを残して gitfile を失う: git はパス指定では拒否するので、
    // prune へのフォールバックに到達する。
    fs.rmSync(path.join(worktrees[0], '.git'));
    // `hidden` loses the admin side's gitdir file, which takes it out of
    // `git worktree list` entirely — and out of reach of a lock — while
    // leaving it prunable. Its admin directory holds the only HEAD and
    // reflog for its commits.
    // `hidden` は管理ディレクトリ側の gitdir ファイルを失う。これにより `git worktree list` から
    // 完全に消え — したがってロック（シールド）も掛けられない — のに、prune の対象にはなる。
    // その管理ディレクトリは、そのコミットの唯一の HEAD と reflog を持っている。
    const hiddenAdmin = path.join(repo, '.git', 'worktrees', 'hidden');
    fs.rmSync(path.join(hiddenAdmin, 'gitdir'));
    const app = mount([runtime(repo)]);
    const listed = await registeredPaths(app);
    expect(listed.some((entry) => entry.endsWith('hidden'))).toBe(false);

    const response = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: listed.find((entry) => entry.endsWith('orphan'))! });

    // A failed removal is retryable; a bystander's commits are not.
    // 失敗した削除はやり直せるが、巻き添えになったコミットは取り戻せない。
    // 【補足】だから一覧に見えない prune 対象がある場合は、prune せずにエラー（4xx/5xx）で拒否する。
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(fs.existsSync(hiddenAdmin)).toBe(true);
  }, 20_000);

  it('never answers for a broken worktree with the main worktree\u2019s state', async () => {
    const { repo, worktrees } = makeRepo(['stranded', 'orphan']);
    // `stranded` is locked, so git does not mark it prunable, and has lost
    // its gitfile, so git cannot reach it either. `orphan` has lost its
    // gitfile without a lock, which is the shape that still reaches the
    // removal path. Meanwhile the MAIN worktree is dirty.
    // `stranded` はロックされているので git は prunable と見なさず、しかも gitfile を失っているので
    // git から到達もできない。`orphan` はロックなしで gitfile を失った形で、これは削除経路に到達する形。
    // その一方で「メイン」の worktree には未コミット変更がある。
    // 【補足】gitfile が無いディレクトリで git を実行すると、祖先を遡ってメインの worktree を
    // 見つけてしまう。その結果を壊れた worktree の状態として返さないことを検証する。
    git(repo, 'worktree', 'lock', worktrees[0], '--reason', 'held');
    fs.rmSync(path.join(worktrees[0], '.git'));
    fs.rmSync(path.join(worktrees[1], '.git'));
    fs.writeFileSync(path.join(repo, 'a.txt'), 'changed\n');
    fs.writeFileSync(path.join(repo, 'untracked-in-main.txt'), 'x\n');
    const app = mount([runtime(repo)]);
    // git lists linked worktrees in directory order, not creation order.
    // git はリンク worktree を作成順ではなくディレクトリ順に列挙する（だから名前で探す）。
    const listed = await registeredPaths(app);
    const stranded = listed.find((p) => p.endsWith('stranded'))!;
    const orphan = listed.find((p) => p.endsWith('orphan'))!;

    const status = await request(app).get(
      `/workspaces/primary/git/worktrees/status?path=${encodeURIComponent(stranded)}`,
    );
    expect(status.status).toBe(200);
    // Without the readability guard this reports branch `main` and the main
    // worktree's counters under the stranded worktree's path.
    // 読み取り可能性のガードが無いと、stranded worktree のパスの下で、ブランチ `main` と
    // メイン worktree の件数が報告されてしまう。
    expect(status.body).toEqual({ v: 1, path: stranded, available: false });

    // The removal path has its own copy of that guard. Without it the probe
    // walks up to the dirty MAIN worktree and refuses this removal over
    // changes that live there — the lock is not what stops it, since this
    // entry carries none.
    // 削除経路にもそのガードの複製がある。それが無いと、問い合わせが未コミット変更のある「メイン」
    // worktree まで遡り、そちらにある変更を理由にこの削除を拒否してしまう — このエントリには
    // ロックが無いので、止めているのはロックではない。
    const removal = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: orphan });
    expect(removal.status).toBe(200);
    expect(removal.body.code).toBeUndefined();
    expect(fs.existsSync(path.join(repo, 'untracked-in-main.txt'))).toBe(true);
  }, 20_000);

  it('never answers with another repository created in the worktree\u2019s place', async () => {
    const { repo, worktrees } = makeRepo(['salvaged']);
    fs.rmSync(path.join(worktrees[0], '.git'));
    // Someone runs `git init` in what is left of the stranded checkout. Its
    // `.git` is a real directory now, so a naive existence check would probe
    // it and report an unrelated repository's branch as this worktree's.
    // 誰かが取り残されたチェックアウトの残骸で `git init` を実行した。その `.git` は今や本物の
    // ディレクトリなので、単純な存在チェックだとそれを調べ、無関係なリポジトリのブランチを
    // この worktree のものとして報告してしまう。
    git(worktrees[0], 'init', '-q', '-b', 'salvage');
    const app = mount([runtime(repo)]);
    const entry = (await registeredPaths(app))[1];

    const status = await request(app).get(
      `/workspaces/primary/git/worktrees/status?path=${encodeURIComponent(entry)}`,
    );

    expect(status.status).toBe(200);
    expect(status.body).toEqual({ v: 1, path: entry, available: false });
  }, 20_000);

  it('refuses a worktree another workspace is registered at by symlink', async () => {
    const { repo, worktrees } = makeRepo(['swift-fox']);
    // A workspace root reaches the daemon however the user spelled it. git
    // reports realpaths, so comparing the two as strings would miss this and
    // let a forced removal delete another workspace's checkout.
    // ワークスペースのルートは、ユーザーがどう書いたかのままデーモンに届く。git は実パス（realpath）を
    // 報告するので、両者を文字列として比較するとこれを見逃し、強制削除が別のワークスペースの
    // チェックアウトを消してしまう。
    // 【補足】secondary ワークスペースはシンボリックリンク経由で swift-fox worktree を指している。
    // force: true でも 409 worktree_is_workspace で拒否されることを検証する。
    const link = path.join(path.dirname(repo), 'link-to-fox');
    fs.symlinkSync(worktrees[0], link);
    const app = mount([runtime(repo), runtime(link, [], 'secondary')]);
    const listed = (await registeredPaths(app))[1];

    const response = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: listed, force: true });

    expect(response.status).toBe(409);
    expect(response.body.code).toBe('worktree_is_workspace');
    expect(fs.existsSync(worktrees[0])).toBe(true);
    expect(await registeredPaths(app)).toHaveLength(2);
  }, 20_000);

  it('refuses a detached worktree holding commits no ref keeps', async () => {
    const { repo, worktrees } = makeRepo(['adrift']);
    // Commit inside the worktree, then leave its branch behind: the worktree
    // is the only thing pointing at that commit.
    // worktree 内でコミットしてからブランチを置き去りにする（detach してブランチを削除する）:
    // そのコミットを指しているのはこの worktree だけになる。
    // 【補足】このまま削除するとコミットは到達不能になり失われるので、409
    // worktree_unmerged_commits（unmergedHead にそのコミットの SHA）で警告することを検証する。
    fs.writeFileSync(path.join(worktrees[0], 'work.txt'), 'kept?\n');
    git(worktrees[0], 'add', '.');
    git(worktrees[0], 'commit', '-q', '-m', 'orphan');
    const orphaned = git(worktrees[0], 'rev-parse', 'HEAD').trim();
    git(worktrees[0], 'checkout', '-q', '--detach', 'HEAD');
    git(repo, 'branch', '-D', 'qwen/adrift');
    const app = mount([runtime(repo)]);
    const listed = (await registeredPaths(app))[1];

    // git itself calls the worktree clean.
    // git 自身はこの worktree をクリーン（変更なし）と判断している。
    const state = await request(app).get(
      `/workspaces/primary/git/worktrees/status?path=${encodeURIComponent(listed)}`,
    );
    expect(state.body).toMatchObject({ staged: 0, unstaged: 0, untracked: 0 });

    const refused = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: listed });

    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({
      code: 'worktree_unmerged_commits',
      unmergedHead: orphaned,
    });
    expect(fs.existsSync(worktrees[0])).toBe(true);

    const forced = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: listed, force: true });
    expect(forced.status).toBe(200);
  }, 20_000);

  // 【補足】リポジトリ設定 status.showUntrackedFiles=no で未追跡ファイルが git status に出なくても、
  // 削除ゲートは未追跡ファイルを数えて 409 worktree_dirty にすることを検証する。
  it('counts untracked files the repository told git to hide', async () => {
    const { repo, worktrees } = makeRepo(['hidden']);
    git(repo, 'config', 'status.showUntrackedFiles', 'no');
    fs.writeFileSync(path.join(worktrees[0], 'unsaved.txt'), 'mine\n');
    const app = mount([runtime(repo)]);
    const listed = (await registeredPaths(app))[1];

    const refused = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: listed });

    // git's own check is blinded by the same setting, so this gate is the
    // only thing between the file and a one-click deletion.
    // git 自身のチェックも同じ設定で目隠しされるので、このゲートだけがファイルとワンクリック削除の
    // 間に立つ唯一の防壁である。
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ code: 'worktree_dirty', changes: 1 });
    expect(fs.existsSync(path.join(worktrees[0], 'unsaved.txt'))).toBe(true);
  }, 20_000);

  // 【補足】セキュリティテスト: リポジトリ設定 core.fsmonitor に指定されたプログラムは git の
  // インデックス更新時に実行されうる（任意コード実行）。削除ルートの状態確認でそれが実行されない
  // （マーカーファイル fsmonitor-ran が作られない）ことを検証する。
  it('never runs a program the repository nominated', async () => {
    const { repo } = makeRepo(['swift-fox']);
    const ran = path.join(repo, 'fsmonitor-ran');
    const hook = path.join(repo, 'fsmonitor.sh');
    fs.writeFileSync(hook, `#!/bin/sh\ntouch ${JSON.stringify(ran)}\nexit 0\n`);
    fs.chmodSync(hook, 0o755);
    // A worktree's own repository chooses this, and git runs it on the index
    // refresh a removal's status check triggers.
    // これは worktree 自身のリポジトリが選べる設定で、git は削除時の状態確認が引き起こす
    // インデックス更新でそれを実行する。
    git(repo, 'config', 'core.fsmonitor', hook);
    const app = mount([runtime(repo)]);
    const listed = (await registeredPaths(app))[1];

    const response = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: listed });

    expect(response.status).toBe(200);
    expect(fs.existsSync(ran)).toBe(false);
  }, 20_000);

  it('lets a tag keep a detached worktree\u2019s commits', async () => {
    const { repo, worktrees } = makeRepo(['tagged']);
    fs.writeFileSync(path.join(worktrees[0], 'work.txt'), 'kept\n');
    git(worktrees[0], 'add', '.');
    git(worktrees[0], 'commit', '-q', '-m', 'tagged work');
    git(worktrees[0], 'checkout', '-q', '--detach', 'HEAD');
    git(repo, 'tag', 'keepsake', 'qwen/tagged');
    git(repo, 'branch', '-D', 'qwen/tagged');
    const app = mount([runtime(repo)]);
    const listed = (await registeredPaths(app))[1];

    const response = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: listed });

    // A tag keeps them just as a branch would; refusing here would be a
    // warning about a loss that is not going to happen.
    // タグもブランチと同じようにコミットを保持する。ここで拒否すると、起こりもしない損失についての
    // 警告になってしまう。
    expect(response.status).toBe(200);
  }, 20_000);

  // 【補足】ロックされた worktree は 1 回目に 409 worktree_locked（reason にロック理由）で拒否し、
  // force: true で削除できることを検証する。
  it('refuses a locked worktree until force is given', async () => {
    const { repo, worktrees } = makeRepo(['locked-fox']);
    git(repo, 'worktree', 'lock', '--reason', 'held by a build', worktrees[0]);
    const app = mount([runtime(repo)]);
    const listed = (await registeredPaths(app))[1];

    const refused = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: listed });

    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({
      code: 'worktree_locked',
      reason: 'held by a build',
    });
    expect(fs.existsSync(worktrees[0])).toBe(true);

    // git clears a lock under `--force --force`, so the second click is not
    // a promise the daemon cannot keep.
    // git は `--force --force` でロックを解除するので、2 回目のクリックはデーモンが守れない約束ではない。
    const forced = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: listed, force: true });

    expect(forced.status).toBe(200);
    expect(fs.existsSync(worktrees[0])).toBe(false);
    expect(await registeredPaths(app)).toHaveLength(1);
  }, 20_000);

  it('never calls an unclearable registration a lock', async () => {
    const { repo, worktrees } = makeRepo(['stuck']);
    git(repo, 'worktree', 'lock', '--reason', 'held', worktrees[0]);
    fs.rmSync(path.join(worktrees[0], '.git'));
    const app = mount([runtime(repo)]);
    const stuck = (await registeredPaths(app)).find((entry) =>
      entry.endsWith('stuck'),
    )!;

    const refused = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: stuck });

    // A directory that outlived its gitfile is the one shape force never
    // clears, and the lock keeps prune away from it. Reporting a lock here
    // would put a "Remove anyway" button on a refusal it cannot answer.
    // gitfile より長生きしたディレクトリは force でも決して解除できない唯一の形で、しかもロックが
    // prune を寄せ付けない。ここでロックと報告すると、応えられない拒否に「それでも削除」ボタンを
    // 付けることになってしまう。
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect(refused.body.code).not.toBe('worktree_locked');
    expect(refused.body.code).not.toBe('worktree_remove_refused');

    const forced = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: stuck, force: true });

    // Which is the point: it really cannot be removed from here.
    // それが要点: これは本当にここからは削除できない。
    expect(forced.status).toBeGreaterThanOrEqual(400);
    expect(await registeredPaths(app)).toContain(stuck);
  }, 20_000);

  it('prunes a dangling symlink, and says what it left behind', async () => {
    const { repo, worktrees } = makeRepo(['adrift']);
    fs.rmSync(worktrees[0], { recursive: true, force: true });
    fs.symlinkSync(path.join(repo, 'nowhere'), worktrees[0]);
    const app = mount([runtime(repo)]);
    const listed = await request(app).get('/workspaces/primary/git/worktrees');
    const entry = (listed.body.worktrees as ListedWorktree[]).find(
      (row) => !row.isMain,
    )!;
    // Unlocked, so git marks it prunable — a second shape it refuses per-path
    // and clears with prune, alongside a directory that outlived its gitfile.
    // ロックされていないので git は prunable と判断する — gitfile より長生きしたディレクトリと並ぶ、
    // git がパス指定では拒否し prune で片付ける 2 つ目の形。
    expect(entry.prunable).toBeTruthy();

    const response = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: entry.path });

    expect(response.status).toBe(200);
    expect(await registeredPaths(app)).toHaveLength(1);
    // The link is still there. `existsSync` follows it and would call the
    // path empty, which is the whole reason this asks `lstat`.
    // リンクはまだ残っている。`existsSync` はリンクを辿るので（リンク先が無いため）パスは空だと
    // 答えてしまう — だからこそ、ここでは `lstat`（リンク自体を調べる）を使う。
    expect(fs.lstatSync(worktrees[0]).isSymbolicLink()).toBe(true);
    expect(response.body.directoryRemains).toBe(true);
  }, 20_000);

  it('offers no force for a lock whose path is a dangling symlink', async () => {
    const { repo, worktrees } = makeRepo(['adrift']);
    git(repo, 'worktree', 'lock', '--reason', 'hold', worktrees[0]);
    // Nothing resolves at the path any more, but something is still there:
    // git finds the link and fails validating a gitfile through it.
    // パスにはもう何も解決されないが、何かはまだそこにある: git はリンクを見つけ、それを通じた
    // gitfile の検証で失敗する。
    // 【補足】ロック付きでも force で解除できない形なので、worktree_locked（= force で解決可能）とは
    // 報告せず、force しても失敗し登録が残ることを検証する。
    fs.rmSync(worktrees[0], { recursive: true, force: true });
    fs.symlinkSync(path.join(repo, 'nowhere'), worktrees[0]);
    const app = mount([runtime(repo)]);
    const adrift = (await registeredPaths(app)).find((entry) =>
      entry.endsWith('adrift'),
    )!;

    const refused = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: adrift });

    expect(refused.body.code).not.toBe('worktree_locked');

    const forced = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: adrift, force: true });

    expect(forced.status).toBeGreaterThanOrEqual(400);
    expect(await registeredPaths(app)).toContain(adrift);
  }, 20_000);

  it('bounds and redacts a lock reason before it reaches a browser', async () => {
    const { repo, worktrees } = makeRepo(['noisy']);
    // `--reason` is written by anyone who can run git here, and it is
    // unbounded. It reaches the tab twice: as the badge's tooltip and, now,
    // as the sentence beside a destructive button.
    // `--reason` はここで git を実行できる誰もが書けて、長さの制限もない。それはタブに 2 回現れる:
    // バッジのツールチップとして、そして今では破壊的ボタンの横の文として。
    // 【補足】理由に含まれるリポジトリの絶対パスが伏せられ、長さが 512 以下に切り詰められることを、
    // 一覧と削除拒否の両方の応答で確認する。
    const reason = `see ${repo}/secret.txt ${'x'.repeat(4000)}`;
    git(repo, 'worktree', 'lock', '--reason', reason, worktrees[0]);
    const app = mount([runtime(repo)]);

    const listed = await request(app).get('/workspaces/primary/git/worktrees');
    const entry = (listed.body.worktrees as ListedWorktree[]).find(
      (row) => !row.isMain,
    )!;
    expect(entry.locked!.length).toBeLessThanOrEqual(512);
    expect(entry.locked).not.toContain(repo);

    const refused = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: entry.path });

    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('worktree_locked');
    expect(refused.body.reason.length).toBeLessThanOrEqual(512);
    expect(refused.body.reason).not.toContain(repo);
  }, 20_000);

  it('never cuts a lock reason in half an astral character', async () => {
    const { repo, worktrees } = makeRepo(['emoji']);
    // The bound counts UTF-16 units, so this one lands between the halves.
    // 上限は UTF-16 単位で数えるので、この文字（絵文字）はちょうど上限の位置で 2 つの半分の間に来る。
    // 【補足】U+1F600 のような BMP 外（astral）の文字は JavaScript 文字列ではサロゲートペア
    // （2 つの UTF-16 コード単位）になる。512 単位で単純に切ると上位サロゲート（0xD800〜0xDBFF）だけが
    // 末尾に残り壊れた文字になるので、そうならないことを検証する。
    git(
      repo,
      'worktree',
      'lock',
      '--reason',
      `${'x'.repeat(511)}\u{1F600}tail`,
      worktrees[0],
    );
    const app = mount([runtime(repo)]);

    const listed = await request(app).get('/workspaces/primary/git/worktrees');
    const locked = (listed.body.worktrees as ListedWorktree[]).find(
      (row) => !row.isMain,
    )!.locked!;

    expect(locked.length).toBeLessThanOrEqual(512);
    const last = locked.charCodeAt(locked.length - 1);
    expect(last >= 0xd800 && last <= 0xdbff).toBe(false);
  }, 20_000);

  // 【補足】サブモジュールを初期化済みの worktree は、git が「クリーン」と判断しても git の
  // `worktree remove` は拒否する。ルートは git に聞く前にそれを検出して 409
  // worktree_nested_repository（submodules: true）で知らせ、force で削除できることを検証する。
  // `-c protocol.file.allow=always` はローカルパスからのサブモジュール clone を許可するため
  // （git 2.38.1 以降は既定で禁止）。
  it('offers force for a clean worktree git refuses over submodules', async () => {
    const { repo } = makeRepo();
    const inner = makeRepo().repo;
    git(
      repo,
      '-c',
      'protocol.file.allow=always',
      'submodule',
      'add',
      '-q',
      inner,
      'sub',
    );
    git(repo, 'commit', '-q', '-m', 'add submodule');
    const target = path.join(repo, '.qwen', 'worktrees', 'swift-fox');
    git(repo, 'worktree', 'add', '-q', target, '-b', 'qwen/swift-fox');
    git(
      target,
      '-c',
      'protocol.file.allow=always',
      'submodule',
      'update',
      '--init',
      '-q',
    );
    const app = mount([runtime(repo)]);
    const listed = (await registeredPaths(app))[1];

    // Nothing earlier can catch this: git reports the worktree as clean.
    // より前のどのゲートもこれを捕まえられない: git はこの worktree をクリーンと報告する。
    const state = await request(app).get(
      `/workspaces/primary/git/worktrees/status?path=${encodeURIComponent(listed)}`,
    );
    expect(state.body).toMatchObject({
      available: true,
      staged: 0,
      unstaged: 0,
      untracked: 0,
      conflicted: 0,
    });

    const refused = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: listed });

    expect(refused.status).toBe(409);
    // Named before git is asked, because forcing past git's own sentence
    // takes the submodule's repository with it and git never says so.
    // git に聞く前に名指しする。git 自身の文言を押し切って強制すると、サブモジュールのリポジトリまで
    // 一緒に消え、しかも git はそれを一切言わないからである。
    expect(refused.body).toMatchObject({
      code: 'worktree_nested_repository',
      submodules: true,
    });
    expect(fs.existsSync(target)).toBe(true);

    const forced = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: listed, force: true });

    expect(forced.status).toBe(200);
    expect(fs.existsSync(target)).toBe(false);
  }, 30_000);

  // 【補足】deinit されたサブモジュール（作業ディレクトリは空だが、リポジトリ本体は worktree の管理
  // ディレクトリ配下の modules/sub に残っている）も worktree_nested_repository として知らせ、force で
  // それごと削除されることを検証する。
  it('names a submodule repository nobody has checked out', async () => {
    const { repo } = makeRepo();
    const inner = makeRepo().repo;
    git(
      repo,
      '-c',
      'protocol.file.allow=always',
      'submodule',
      'add',
      '-q',
      inner,
      'sub',
    );
    git(repo, 'commit', '-q', '-m', 'add submodule');
    const target = path.join(repo, '.qwen', 'worktrees', 'swift-fox');
    git(repo, 'worktree', 'add', '-q', target, '-b', 'qwen/swift-fox');
    git(
      target,
      '-c',
      'protocol.file.allow=always',
      'submodule',
      'update',
      '--init',
      '-q',
    );
    // The submodule's clone is a third repository: it inherits neither the
    // superproject's configuration nor the origin's, so it needs its own.
    // サブモジュールの clone は 3 つ目のリポジトリ: スーパープロジェクトの設定も origin の設定も
    // 継承しないので、独自の設定が必要。
    configure(path.join(target, 'sub'));
    // A commit that exists only inside the submodule's own repository, which
    // is what a removal would take with it.
    // サブモジュール自身のリポジトリの中にしか存在しないコミット。削除すると一緒に失われるもの。
    fs.writeFileSync(path.join(target, 'sub', 'only-here.txt'), 'x\n');
    git(path.join(target, 'sub'), 'add', '.');
    git(path.join(target, 'sub'), 'commit', '-q', '-m', 'only here');
    // Deinitialising empties the submodule's working directory. git stops
    // reporting it — `git submodule status` marks it `-` — while the
    // repository it built stays under the admin directory, so asking the
    // checkout alone answers that there is nothing to lose.
    // deinit するとサブモジュールの作業ディレクトリは空になる。git はそれを報告しなくなる —
    // `git submodule status` は `-` と表示する — 一方で、作られたリポジトリは管理ディレクトリの
    // 配下に残る。だからチェックアウトだけを調べると「失うものは何もない」という答えになってしまう。
    git(target, 'submodule', 'deinit', '-f', 'sub');
    const modules = path.join(
      repo,
      '.git',
      'worktrees',
      'swift-fox',
      'modules',
      'sub',
    );
    expect(fs.existsSync(modules)).toBe(true);

    const app = mount([runtime(repo)]);
    const listed = (await registeredPaths(app))[1];

    // Clean, so no other gate refuses either.
    // クリーンなので、他のゲートも拒否しない（拒否するのはネストしたリポジトリのゲートだけ）。
    const state = await request(app).get(
      `/workspaces/primary/git/worktrees/status?path=${encodeURIComponent(listed)}`,
    );
    expect(state.body).toMatchObject({ staged: 0, unstaged: 0, untracked: 0 });

    const refused = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: listed });

    expect(refused.body).toMatchObject({
      code: 'worktree_nested_repository',
      submodules: true,
    });
    expect(fs.existsSync(modules)).toBe(true);

    const forced = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: listed, force: true });

    // Which is the point of naming it: the second click really does take the
    // repository, and the commit only it held goes with it.
    // それが名指しする理由: 2 回目のクリックは本当にリポジトリを消し、そこにしかなかったコミットも
    // 一緒に失われる。
    expect(forced.status).toBe(200);
    expect(fs.existsSync(modules)).toBe(false);
  }, 30_000);

  // 【補足】メインの worktree（リポジトリ本体）は force: true でも削除させない（409 worktree_is_main）。
  it('refuses to remove the main worktree of a real repository', async () => {
    const { repo } = makeRepo(['swift-fox']);
    const app = mount([runtime(repo)]);
    const listed = await registeredPaths(app);

    const response = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: listed[0], force: true });

    expect(response.status).toBe(409);
    expect(response.body.code).toBe('worktree_is_main');
    expect(fs.existsSync(repo)).toBe(true);
  }, 20_000);

  // 【補足】実行中のセッションが使っている worktree は 409 worktree_in_use（sessions = セッション数）で
  // 拒否し、force: true なら削除する。
  it('refuses a worktree that hosts a live session until forced', async () => {
    const { repo, worktrees } = makeRepo(['swift-fox']);
    const app = mount([
      runtime(repo, [{ sessionId: 'live', worktree: { path: worktrees[0] } }]),
    ]);
    const listed = (await registeredPaths(app))[1];

    const refused = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: listed });
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({
      code: 'worktree_in_use',
      sessions: 1,
    });
    expect(fs.existsSync(worktrees[0])).toBe(true);

    const forced = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: listed, force: true });
    expect(forced.status).toBe(200);
    expect(fs.existsSync(worktrees[0])).toBe(false);
  }, 20_000);

  it('lists a bare repository first and refuses to remove it', async () => {
    const { repo } = makeRepo();
    const root = path.dirname(repo);
    git(root, 'clone', '--bare', '-q', repo, 'bare.git');
    const bare = path.join(root, 'bare.git');
    git(bare, 'worktree', 'add', '-q', path.join(root, 'linked'), '-b', 'side');
    const app = mount([runtime(bare)]);

    const listed = await request(app).get('/workspaces/primary/git/worktrees');
    const entries = listed.body.worktrees as ListedWorktree[];

    // The bare entry is always the first one git prints, which is what marks
    // it main. The route's separate `bare` guard is redundancy on a
    // destructive path, not a second way in.
    // bare のエントリは git が常に最初に出力するもので、それがメインであることの印になる。ルートにある
    // 別個の `bare` ガードは破壊的経路での冗長な安全策であって、2 つ目の入口ではない。
    // 【補足】bare リポジトリ（作業ツリーを持たない `clone --bare`）をワークスペースにしたケース。
    expect(entries[0]).toMatchObject({ bare: true, isMain: true });
    expect(entries[1]).toMatchObject({ bare: false, isMain: false });

    const response = await request(app)
      .post('/workspaces/primary/git/worktrees/remove')
      .send({ path: entries[0].path, force: true });

    expect(response.status).toBe(409);
    expect(response.body.code).toBe('worktree_is_main');
  }, 20_000);

  // 【補足】Git リポジトリ外ではエラーにせず 200 + available: false と空の一覧を返す。
  it('reports available:false outside a git repository', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-wt-norepo-'));
    tmpRoots.push(dir);
    const app = mount([runtime(dir)]);

    const response = await request(app).get(
      '/workspaces/primary/git/worktrees',
    );

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ available: false, worktrees: [] });
  }, 20_000);
});
