/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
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
  createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  registerWorkspaceGitBranchRoutes,
  registerWorkspaceQualifiedGitBranchRoutes,
  sendGitError,
} from './workspace-git-branches.js';

// 【補足】このファイルの役割: ./workspace-git-branches.ts が登録するブランチ系 Git ルート
// （GET branches / POST checkout・branch・push・pull・commit）のテスト。
// 大きく次の 4 種類を検証する:
//   1. 入力バリデーション（不正な型・組み合わせを 400 で弾く）— 実 git は不要
//   2. 信頼されていないワークスペース（untrusted）で全エンドポイントが 403 になる trust guard
//   3. 一時ディレクトリに作った「本物の git リポジトリ」に対する動作
//      （エラー分類 sendGitError、パスの伏せ字化 redaction、stash/force 付き pull・checkout）
//   4. ワークスペース指定版ルート `/workspaces/:workspace/...` の generation guard・trust guard・入力検証
// HTTP リクエストは supertest の request(app) で Express アプリに直接送る（実ポートは開かない）。
// 本番での登録元は packages/cli/src/serve/server.ts。

// 【補足】本番の mutate ミドルウェア（変更系ルートの認可ゲート。server.ts の createMutationGate で
// 作られる）を素通しにするスタブ。
// `mutate({ strict: true })` のように「オプションを受け取ってミドルウェアを返す関数」として
// 呼ばれるため、引数を無視して next() だけ呼ぶミドルウェアを返す。`as never` は型合わせのための
// キャスト（Java の無検査キャストに近い）で、テストでは認可の挙動を対象外にしている。
const passthroughMutate = () =>
  ((_req: unknown, _res: unknown, next: () => void) => next()) as never;

// 【補足】プライマリ用ルート（`/workspace/git/...`）だけを登録した Express アプリを作る。
// boundWorkspace は実在しないパス '/work/main' なので、git を実行する前段の
// バリデーションで 400 を返すケースの検証専用。
function app() {
  const app = express();
  app.use(express.json());
  registerWorkspaceGitBranchRoutes(app, {
    boundWorkspace: '/work/main',
    sendBridgeError,
    mutate: passthroughMutate,
  });
  return app;
}

// 【補足】入力バリデーションの検証群。リクエストボディの各フィールドが期待する型
// （文字列・真偽値）でない場合や、同時指定できないオプションの組み合わせを 400 と
// 個別のエラーコードで拒否することを確認する。クライアント（Web UI 等）はこのエラーコードで
// 表示を分岐するため、コードの値そのものが契約になっている。
describe('workspace Git branch routes', () => {
  // 【補足】先頭が `-` のブランチ名は git に「オプション」として解釈されうる
  // （引数インジェクション。例: `--output=/tmp/pwn` で任意ファイルへの書き込み）。
  // そのため git を呼ぶ前に invalid_branch_name で拒否されることを検証する。
  it.each(['-evil', '-f', '--output=/tmp/pwn'])(
    'rejects a dash-prefixed branch name %s with 400 invalid_branch_name',
    async (name) => {
      const response = await request(app())
        .post('/workspace/git/branch')
        .send({ name });

      expect(response.status).toBe(400);
      expect(response.body).toEqual({
        error: 'invalid_branch_name',
        message: 'Invalid branch name',
      });
    },
  );

  it('rejects a wrong-typed startPoint with 400', async () => {
    const response = await request(app())
      .post('/workspace/git/branch')
      .send({ name: 'release', startPoint: 1234567 });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('invalid_start_point');
  });

  it('rejects a wrong-typed fetchOnly with 400', async () => {
    const response = await request(app())
      .post('/workspace/git/pull')
      .send({ fetchOnly: 'true' });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('invalid_fetch_only');
  });

  it('rejects a wrong-typed rebase with 400', async () => {
    const response = await request(app())
      .post('/workspace/git/pull')
      .send({ rebase: 'yes' });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('invalid_rebase');
  });

  it('rejects a wrong-typed stash with 400', async () => {
    const response = await request(app())
      .post('/workspace/git/pull')
      .send({ stash: 'yes' });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('invalid_stash');
  });

  it('rejects a wrong-typed force with 400', async () => {
    const response = await request(app())
      .post('/workspace/git/pull')
      .send({ force: 1 });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('invalid_force');
  });

  // 【補足】stash（ローカル変更を退避して pull）と force（ローカル変更を破棄して pull）は
  // 意味が正反対なので同時指定を拒否する。
  it('rejects combining stash and force with 400', async () => {
    const response = await request(app())
      .post('/workspace/git/pull')
      .send({ stash: true, force: true });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('invalid_stash_force');
  });

  // 【補足】fetchOnly（作業ツリーを触らず fetch だけ行う）では stash/force が意味を持たないため、
  // 組み合わせを拒否する。`%o` は vitest がテスト名にオブジェクトを埋め込む書式指定子。
  it.each([{ stash: true }, { force: true }])(
    'rejects combining fetchOnly with %o with 400',
    async (extra) => {
      const response = await request(app())
        .post('/workspace/git/pull')
        .send({ fetchOnly: true, ...extra });

      expect(response.status).toBe(400);
      expect(response.body.error).toBe('invalid_fetch_only_combination');
    },
  );

  it('rejects a checkout with a missing ref with 400', async () => {
    const response = await request(app())
      .post('/workspace/git/checkout')
      .send({});

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('missing_ref');
  });

  it('rejects a checkout with an invalid ref with 400', async () => {
    const response = await request(app())
      .post('/workspace/git/checkout')
      .send({ ref: 'bad ref' });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('invalid_ref');
  });

  it('rejects a wrong-typed checkout stash with 400', async () => {
    const response = await request(app())
      .post('/workspace/git/checkout')
      .send({ ref: 'main', stash: 'yes' });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('invalid_stash');
  });

  it('rejects a wrong-typed checkout force with 400', async () => {
    const response = await request(app())
      .post('/workspace/git/checkout')
      .send({ ref: 'main', force: 1 });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('invalid_force');
  });

  it('rejects combining checkout stash and force with 400', async () => {
    const response = await request(app())
      .post('/workspace/git/checkout')
      .send({ ref: 'main', stash: true, force: true });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('invalid_stash_force');
  });

  it('rejects a wrong-typed setUpstream with 400', async () => {
    const response = await request(app())
      .post('/workspace/git/push')
      .send({ setUpstream: 'yes' });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('invalid_set_upstream');
  });

  it('rejects a commit with a missing message with 400', async () => {
    const response = await request(app())
      .post('/workspace/git/commit')
      .send({});

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('missing_message');
  });

  it('rejects a wrong-typed all with 400', async () => {
    const response = await request(app())
      .post('/workspace/git/commit')
      .send({ message: 'x', all: 'yes' });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('invalid_all');
  });
});

// 【補足】プライマリ用（legacy）ルートの trust guard の検証。isWorkspaceTrusted が false を返す
// 未信頼ワークスペースでは、読み取り（GET branches）も含む 6 エンドポイントすべてが
// 403 / code=untrusted_workspace になる。未信頼フォルダで git を実行すると、そのリポジトリの
// 設定（フックや設定ファイル経由のコマンド）が実行されうるため、安全側に倒している。
describe('legacy route trust guard', () => {
  it('rejects all six legacy endpoints when the workspace is untrusted', async () => {
    const app = express();
    app.use(express.json());
    registerWorkspaceGitBranchRoutes(app, {
      boundWorkspace: '/work/main',
      sendBridgeError,
      isWorkspaceTrusted: () => false,
      mutate: passthroughMutate,
    });

    const get = await request(app).get('/workspace/git/branches');
    expect(get.status).toBe(403);
    expect(get.body.code).toBe('untrusted_workspace');

    // 【補足】`as const` で配列をタプルのリテラル型として固定し、method が 'post' 型になるため
    // `request(app)[method]` のような動的なメソッド呼び出しが型安全に書ける。
    for (const [method, path, body] of [
      ['post', '/workspace/git/checkout', { ref: 'main' }],
      ['post', '/workspace/git/branch', { name: 'feat' }],
      ['post', '/workspace/git/push', {}],
      ['post', '/workspace/git/pull', {}],
      ['post', '/workspace/git/commit', { message: 'x' }],
    ] as const) {
      const res = await request(app)[method](path).send(body);
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('untrusted_workspace');
    }
  });
});

// 【補足】テストで作った一時ディレクトリの一覧。afterEach でまとめて削除する。
const tmpRoots: string[] = [];

// 【補足】テストの前準備用に git を同期実行するヘルパー。execFileSync はシェルを経由しない
// （引数を配列で渡す）ので、引用符のエスケープが不要。失敗時は例外を投げる。
function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

// 【補足】一時ディレクトリに初期コミット（a.txt = "one\n"）だけを持つリポジトリを作る。
// realpathSync で実パスに正規化するのは、macOS の /tmp -> /private/tmp のような
// シンボリックリンク経由のパスだと、git が出力するパスと一致せず伏せ字の検証が狂うため。
// user.email/name と commit.gpgsign=false を設定し、実行環境の git 設定に依存しないようにしている。
function makeRepo(): string {
  const dir = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-gitbranch-route-')),
  );
  tmpRoots.push(dir);
  git(dir, 'init', '-q');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'Test');
  git(dir, 'config', 'commit.gpgsign', 'false');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'init');
  return dir;
}

/**
 * Give `dir` a bare upstream plus a second clone that stands in for another
 * developer; `pull.rebase` is pinned so a diverged pull merges regardless of
 * the host's git policy.
 *
 * 日本語
 * `dir` に bare の上流リポジトリ（origin）と、「別の開発者」役となる 2 つ目の clone を用意する。
 * `pull.rebase` を固定しているので、分岐（diverged）した状態での pull は、ホストの git 設定に
 * 関係なくマージになる。
 * 【補足】戻り値は clone のパス。テストはこの clone でコミット・push して
 * 「リモートが先に進んだ」状態を作る（commitAndPush 参照）。
 */
function makeUpstream(dir: string): string {
  const remote = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-gitbranch-remote-')),
  );
  tmpRoots.push(remote);
  git(remote, 'init', '-q', '--bare');
  git(dir, 'remote', 'add', 'origin', remote);
  git(dir, 'config', 'pull.rebase', 'false');
  git(dir, 'push', '-q', '-u', 'origin', 'HEAD');
  const clone = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-gitbranch-clone-')),
  );
  tmpRoots.push(clone);
  git(clone, 'clone', '-q', remote, '.');
  git(clone, 'config', 'user.email', 'other@example.com');
  git(clone, 'config', 'user.name', 'Other');
  git(clone, 'config', 'commit.gpgsign', 'false');
  return clone;
}

// 【補足】cwd のリポジトリでファイルを書き換え、コミットして origin に push する。
function commitAndPush(cwd: string, file: string, content: string): void {
  fs.writeFileSync(path.join(cwd, file), content);
  git(cwd, 'add', '.');
  git(cwd, 'commit', '-q', '-m', `edit ${file}`);
  git(cwd, 'push', '-q', 'origin', 'HEAD');
}

// 【補足】実在するリポジトリ（cwd）をワークスペースとしてプライマリ用ルートを登録したアプリを作る。
function appWithWorkspace(cwd: string) {
  const app = express();
  app.use(express.json());
  registerWorkspaceGitBranchRoutes(app, {
    boundWorkspace: cwd,
    sendBridgeError,
    mutate: passthroughMutate,
  });
  return app;
}

// 【補足】splice(0) で配列を空にしつつ中身を取り出し、作成した一時ディレクトリを削除する。
afterEach(() => {
  for (const dir of tmpRoots.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// 【補足】本物の git リポジトリを使った統合寄りのテスト群（"R10 #2" はレビュー指摘の番号と推測）。
// 主な観点は「git のエラーを正しいエラーコードに分類するか」と
// 「応答にリポジトリの絶対パス（dir）が漏れないか（<workspace> 等に伏せ字化されるか）」。
describe('workspace Git branch routes against a real repo (R10 #2)', () => {
  // 【補足】リンクされた worktree（git worktree add で作る追加の作業ツリー）から、メインの
  // チェックアウトで使用中のブランチへ checkout すると git はメイン側の絶対パスを含むエラーを出す。
  // そのパスが <workspace> に置換され、応答に dir が含まれないことを検証する。
  it('redacts the main checkout path from a linked-worktree Git error', async () => {
    const dir = makeRepo();
    const mainBranch = git(dir, 'branch', '--show-current').trim();
    const worktree = path.join(dir, '.qwen', 'worktrees', 'linked');
    fs.mkdirSync(path.dirname(worktree), { recursive: true });
    git(dir, 'worktree', 'add', '-q', '-b', 'linked', worktree);

    const response = await request(appWithWorkspace(worktree))
      .post('/workspace/git/checkout')
      .send({ ref: mainBranch });

    expect(response.status).toBe(500);
    expect(JSON.stringify(response.body)).not.toContain(dir);
    expect(JSON.stringify(response.body)).toContain('<workspace>');
  });

  // 【補足】commit --all（all: true）は `add -A` の前に `write-tree` でインデックスの
  // スナップショットを取る（失敗時に元へ戻せるようにするためと推測）。それが失敗したら
  // コミットを中止し、パスを伏せた 500 を返すことを検証する。
  it('rejects a commit --all when write-tree cannot snapshot the index', async () => {
    const dir = makeRepo();
    fs.writeFileSync(path.join(dir, 'b.txt'), 'two\n');
    // Wedge the index lock so `write-tree` fails before `add -A` runs.
    // インデックスのロックファイルを置いて固め、`add -A` の実行前に `write-tree` が失敗するようにする。
    fs.writeFileSync(path.join(dir, '.git', 'index.lock'), '');

    const response = await request(appWithWorkspace(dir))
      .post('/workspace/git/commit')
      .send({ message: 'feat: x', all: true });

    expect(response.status).toBe(500);
    const body = JSON.stringify(response.body);
    expect(body).not.toContain(dir);
    expect(body).toContain('failed to snapshot index');
  });

  // 【補足】ワークスペースがリポジトリのサブディレクトリの場合、git のエラーには cwd ではなく
  // Git ルート（祖先ディレクトリ）のパスが出る。cwd だけでなく Git ルートも伏せ字にすることを検証する。
  it('does not leak the git root when the workspace is a sub-directory', async () => {
    const dir = makeRepo();
    const sub = path.join(dir, 'packages', 'app');
    fs.mkdirSync(sub, { recursive: true });
    // Wedge the index lock so write-tree fails.
    // インデックスのロックを固めて write-tree を失敗させる。
    fs.writeFileSync(path.join(dir, '.git', 'index.lock'), '');

    const response = await request(appWithWorkspace(sub))
      .post('/workspace/git/commit')
      .send({ message: 'feat: x', all: true });

    expect(response.status).toBe(500);
    const body = JSON.stringify(response.body);
    expect(body).not.toContain(dir);
    expect(body).toContain('failed to snapshot index');
  });

  // 【補足】origin はあるが `-u` を付けずに push したため追跡ブランチ（upstream）が未設定の状態。
  // 引数なし pull は git が「no tracking information」で失敗し、それが 400 no_upstream に分類される。
  it('classifies a pull with no tracking information as no_upstream', async () => {
    const dir = makeRepo();
    const remote = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-gitbranch-remote-')),
    );
    tmpRoots.push(remote);
    git(remote, 'init', '-q', '--bare');
    git(dir, 'remote', 'add', 'origin', remote);
    git(dir, 'push', '-q', 'origin', 'HEAD');

    const response = await request(appWithWorkspace(dir))
      .post('/workspace/git/pull')
      .send({});

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('no_upstream');
  });

  // 【補足】リモートとローカルの両方で a.txt が変更され、ローカル変更が未コミットのまま
  // オプションなしの pull をすると、git は「上書きされる」として拒否する。これが 409
  // dirty_working_tree になり、クライアントは stash/force の選択肢を提示できる。
  it('classifies a plain pull on a dirty tree as dirty_working_tree', async () => {
    const dir = makeRepo();
    const clone = makeUpstream(dir);
    commitAndPush(clone, 'a.txt', 'remote\n');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'local\n');

    const response = await request(appWithWorkspace(dir))
      .post('/workspace/git/pull')
      .send({});

    expect(response.status).toBe(409);
    expect(response.body.error).toBe('dirty_working_tree');
    expect(JSON.stringify(response.body)).not.toContain(dir);
  });

  it('classifies a plain pull directory-collision refusal as dirty_working_tree', async () => {
    const dir = makeRepo();
    const clone = makeUpstream(dir);
    // The upstream tracks a FILE at path d while the local tree holds d
    // as an untracked directory: the merge refuses with the
    // directory-collision shape. Plain pull throws git's error raw, so
    // the shared classifier types it — the alternation reaches pull, not
    // just checkout.
    //
    // 日本語
    // 上流は パス d を「ファイル」として追跡しているが、ローカルの作業ツリーでは d が未追跡の
    // 「ディレクトリ」になっている: マージはディレクトリ衝突の形で拒否される。オプションなしの
    // pull は git のエラーをそのまま投げるので、共通の分類器（sendGitError）が型付けする —
    // この正規表現の選択肢（alternation）は checkout だけでなく pull にも届く。
    commitAndPush(clone, 'd', 'remote\n');
    fs.mkdirSync(path.join(dir, 'd'));
    fs.writeFileSync(path.join(dir, 'd', 'blocker.txt'), 'local\n');

    const response = await request(appWithWorkspace(dir))
      .post('/workspace/git/pull')
      .send({});

    expect(response.status).toBe(409);
    expect(response.body.error).toBe('dirty_working_tree');
    expect(JSON.stringify(response.body)).not.toContain(dir);
  });

  it('classifies a branch-creation directory-collision refusal as dirty_working_tree', async () => {
    const dir = makeRepo();
    const mainBranch = git(dir, 'branch', '--show-current').trim();
    // A start point tracking a FILE at path d while the worktree holds d
    // as an untracked directory: checkout -b refuses with the same shape,
    // and branch creation routes its raw git error through the same
    // classifier.
    //
    // 日本語
    // 開始点（start point）がパス d を「ファイル」として追跡し、作業ツリーでは d が未追跡の
    // 「ディレクトリ」になっている: `checkout -b` も同じ形で拒否し、ブランチ作成は git の生の
    // エラーを同じ分類器に通す。
    git(dir, 'checkout', '-q', '-b', 'start');
    fs.writeFileSync(path.join(dir, 'd'), 'tracked\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', 'track d as a file');
    git(dir, 'checkout', '-q', mainBranch);
    fs.mkdirSync(path.join(dir, 'd'));
    fs.writeFileSync(path.join(dir, 'd', 'blocker.txt'), 'local\n');

    const response = await request(appWithWorkspace(dir))
      .post('/workspace/git/branch')
      .send({ name: 'created', startPoint: 'start' });

    expect(response.status).toBe(409);
    expect(response.body.error).toBe('dirty_working_tree');
    expect(JSON.stringify(response.body)).not.toContain(dir);
  });

  it('classifies a plain checkout directory-collision refusal as dirty_working_tree', async () => {
    const dir = makeRepo();
    const mainBranch = git(dir, 'branch', '--show-current').trim();
    // The primary route: the popover turns this 409 into the stash/discard
    // offer, so the plain path must keep surfacing git's raw text to the
    // shared classifier — typing the refusal as GitCheckoutFailure would
    // silently remove the offer.
    //
    // 日本語
    // 主要な経路: ポップオーバー（Web UI のブランチ切り替え画面）はこの 409 を「退避（stash）/
    // 破棄（discard）」の提案に変える。だからオプションなしの経路は git の生テキストを共通の
    // 分類器に渡し続けなければならない — この拒否を GitCheckoutFailure として型付けしてしまうと、
    // 提案が黙って消えてしまう。
    git(dir, 'checkout', '-q', '-b', 'start');
    fs.writeFileSync(path.join(dir, 'd'), 'tracked\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', 'track d as a file');
    git(dir, 'checkout', '-q', mainBranch);
    fs.mkdirSync(path.join(dir, 'd'));
    fs.writeFileSync(path.join(dir, 'd', 'blocker.txt'), 'local\n');

    const response = await request(appWithWorkspace(dir))
      .post('/workspace/git/checkout')
      .send({ ref: 'start' });

    expect(response.status).toBe(409);
    expect(response.body.error).toBe('dirty_working_tree');
    expect(JSON.stringify(response.body)).not.toContain(dir);
  });

  // The classifier is shared by every workspace git route, so the file that
  // owns it must be able to go red when the table changes — including the
  // remote-specific branches the remotes routes depend on.
  // 分類器はすべてのワークスペース git ルートで共有されているので、それを所有するこのファイルの
  // テストは、分類表が変わったときに失敗（red）になれなければならない — remotes ルートが依存する
  // リモート固有の分岐も含めて。
  describe('sendGitError classification table', () => {
    // 【補足】Express の Response を最小限に模したオブジェクトで sendGitError を直接呼び、
    // 設定されたステータスと JSON ボディを取り出すヘルパー。status() が自分自身を返すのは
    // `res.status(409).json(...)` というメソッドチェーンを成立させるため。
    function classify(stderr: string): {
      status: number;
      body: Record<string, unknown>;
    } {
      const out: { status: number; body: Record<string, unknown> } = {
        status: 0,
        body: {},
      };
      const res = {
        status(code: number) {
          out.status = code;
          return res;
        },
        json(body: Record<string, unknown>) {
          out.body = body;
          return res;
        },
      };
      sendGitError(
        res as never,
        { stderr, stdout: '' },
        'test-route',
        sendBridgeError,
        '/work/main',
      );
      return out;
    }

    // 【補足】[git の stderr, 期待 HTTP ステータス, 期待エラーコード] の表駆動テスト。
    // 特に「リモート名や URL に別の分岐のキーワード（dirty, already exists, not a git repository
    // など）を含めても、git 自身のメッセージ先頭で正しく分類されるか」を重点的に確認している。
    // リモート名は利用者が自由に付けられるため、キーワードの部分一致に頼ると誤分類されうる。
    it.each([
      [
        'error: remote dirty-cache already exists.',
        409,
        'remote_already_exists',
      ],
      ["error: No such remote: 'dirty-cache'", 404, 'no_such_remote'],
      // A remote whose NAME matches an earlier keyword branch must still
      // classify by the remote-specific shape.
      // 前の方のキーワード分岐と一致する「名前」のリモートでも、リモート固有の形で分類されなければならない。
      ["error: No such remote: 'not a git repository'", 404, 'no_such_remote'],
      // Keyword-carrying names: the anchored shapes must keep git's own
      // line-initial message prefix as the match, not the echoed name.
      // キーワードを含む名前: 行頭固定の形は、出力に埋め込まれた名前ではなく、git 自身の
      // 行頭のメッセージ接頭辞で一致を判定し続けなければならない。
      [
        "error: No such remote: 'a remote b already exists'",
        404,
        'no_such_remote',
      ],
      [
        'error: remote no such remote already exists.',
        409,
        'remote_already_exists',
      ],
      [
        "error: No such remote: 'could not remove config section'",
        404,
        'no_such_remote',
      ],
      [
        "error: No such remote: 'remote still configured after removal'",
        404,
        'no_such_remote',
      ],
      // The remaining keyword branches must stay behind the anchored
      // remote shapes too: a remote can be named after any of them.
      // 残りのキーワード分岐も、行頭固定のリモート系の形より後ろに置かれていなければならない:
      // リモートはそのどれと同じ名前にもできるから。
      ["error: No such remote: 'nothing to commit'", 404, 'no_such_remote'],
      ["error: No such remote: 'detached HEAD'", 404, 'no_such_remote'],
      ["error: No such remote: 'no upstream'", 404, 'no_such_remote'],
      // And for the remaining anchored remote branches.
      // 残りの行頭固定のリモート系分岐についても同様。
      ["error: No such remote: 'invalid refspec'", 404, 'no_such_remote'],
      [
        "error: No such remote: 'remote already configured in an inherited scope'",
        404,
        'no_such_remote',
      ],
      // A config-chosen VALUE can carry a real newline (git unescapes \n
      // in quoted values), so an injected line-2 prefix must never be
      // claimed: only line 1 (or git's two-line lock chain) classifies.
      // 設定で選べる「値」は本物の改行を含みうる（git は引用符付きの値の中の \n を展開する）ので、
      // 注入された 2 行目の接頭辞で分類を奪われてはならない: 分類に使うのは 1 行目
      // （または git 自身の 2 行のロック連鎖）だけ。
      [
        "fatal: invalid refspec '+refs/heads/*\nfatal: No such remote: 'spoofed''",
        409,
        'remote_config_unparsable',
      ],
      [
        "fatal: invalid refspec '+refs/heads/*\nerror: could not remove config section 'remote.x''",
        409,
        'remote_config_unparsable',
      ],
      [
        "error: could not lock config file .git/config\nerror: Could not remove config section 'remote.dirty-cache'",
        409,
        'git_config_write_failed',
      ],
      // A long lock line must not push the write failure's line-2
      // prefix past the client-message slice: classification reads the
      // full redacted detail. The filler is a long RELATIVE path — an
      // absolute one would collapse to <path> under the fail-closed
      // sweep and pull line 2 back inside the slice, neutering the
      // row's discrimination.
      //
      // 日本語
      // 長いロック行によって、書き込み失敗の 2 行目の接頭辞がクライアント向けメッセージの切り出し
      // 範囲（512 文字）の外に押し出されても分類できること: 分類は伏せ字済みの「全文」を読む。
      // 埋め草には長い「相対」パスを使う — 絶対パスだとフェイルクローズの一掃で <path> に潰れて
      // 2 行目が切り出し範囲内に戻ってしまい、この行の判別力が失われるため。
      [
        `error: could not lock config file ${'deep/'.repeat(150)}config\nerror: could not remove config section 'remote.origin'`,
        409,
        'git_config_write_failed',
      ],
      [
        "fatal: could not unset 'branch.main.remote'",
        409,
        'git_config_write_failed',
      ],
      [
        "error: could not lock config file .git/config\nfatal: Could not set 'remote.origin.url' to 'https://example.com/o/r.git'",
        409,
        'git_config_write_failed',
      ],
      [
        "fatal: Could not set 'remote.dirty-cache.url' to 'https://example.com/o/r.git'",
        409,
        'git_config_write_failed',
      ],
      // The echoed name/URL inside a config-write message must not be
      // claimed by the loose remote shapes that run after it.
      // config 書き込みメッセージに埋め込まれた名前や URL が、その後に評価される緩いリモート系の
      // 形に誤って一致してはならない。
      [
        "error: could not lock config file .git/config\nerror: Could not remove config section 'remote.no such remote'",
        409,
        'git_config_write_failed',
      ],
      [
        "error: could not lock config file .git/config\nfatal: Could not set 'remote.foo.url' to '/tmp/no such remote/x'",
        409,
        'git_config_write_failed',
      ],
      [
        "fatal: invalid refspec '+refs/heads/*'",
        409,
        'remote_config_unparsable',
      ],
      ['fatal: not a git repository', 404, 'not_a_git_repository'],
      ['fatal: invalid reference: refs/heads/x', 404, 'not_a_git_repository'],
      [
        'error: Your local changes to the following files would be overwritten by merge',
        409,
        'dirty_working_tree',
      ],
      [
        'error: The following untracked working tree files would be overwritten by checkout:\n\tnew.txt\nPlease move or remove them before you switch branches.\nAborting',
        409,
        'dirty_working_tree',
      ],
      [
        'error: Updating the following directories would lose untracked files in them:\n\td\n\nAborting',
        409,
        'dirty_working_tree',
      ],
      ['fatal: a branch named x already exists', 409, 'branch_already_exists'],
      ['remote still configured after removal', 409, 'remote_still_configured'],
      [
        'remote section lives in an included config file',
        409,
        'remote_section_in_included_file',
      ],
      [
        'remote already configured in an inherited scope',
        409,
        'remote_shadows_inherited',
      ],
    ])('maps %j to %i %s', (stderr, status, code) => {
      const out = classify(stderr);
      expect(out.status).toBe(status);
      expect(out.body['error']).toBe(code);
    });

    it('bounds the loose keyword branches to the capped slice', () => {
      // A keyword past the 512 cap (a `dirty-cache.git` URL deep in a
      // long push rejection) is not a dirty tree — the loose branches
      // match the bounded slice, while the anchored remote branches
      // still read the full detail.
      //
      // 日本語
      // 512 文字の上限より後ろにあるキーワード（長い push 拒否メッセージの奥にある
      // `dirty-cache.git` という URL など）は dirty tree を意味しない — 緩い分岐は上限付きの
      // 切り出しにだけ一致し、行頭固定のリモート系分岐は引き続き全文を読む。
      const deep = `${'x'.repeat(600)} dirty`;
      const out = classify(deep);
      expect(out.body['error']).not.toBe('dirty_working_tree');
      // The positive arm still fires when the keyword is inside the cap.
      // キーワードが上限内にあれば、肯定側の分岐は引き続き発火する（対照実験）。
      const early = classify('error: the working tree is dirty');
      expect(early.status).toBe(409);
      expect(early.body['error']).toBe('dirty_working_tree');
      // The not-a-repo family shares the bound: past the cap its
      // keywords must leave a long unclassified dump unclassified.
      // not-a-repo 系も同じ上限を共有する: 上限より後ろのキーワードでは、長い未分類の出力は
      // 未分類のままでなければならない。
      const deepRepo = classify(`${'x'.repeat(600)} not a git repository`);
      expect(deepRepo.body['error']).not.toBe('not_a_git_repository');
      const deepRef = classify(`${'x'.repeat(600)} invalid reference`);
      expect(deepRef.body['error']).not.toBe('not_a_git_repository');
      // The directory-collision alternation shares the bound too: a
      // plain pull's fetch summary can push the refusal past the cap,
      // and then it stays unclassified (the inside-the-cap control is
      // the classification-table row for this message).
      // ディレクトリ衝突の選択肢も同じ上限を共有する: オプションなし pull の fetch 要約が拒否
      // メッセージを上限の外に押し出すことがあり、その場合は未分類のまま（上限内の対照例は、
      // 分類表にあるこのメッセージの行）。
      const deepDir = classify(
        `${'x'.repeat(600)}\nerror: Updating the following directories would lose untracked files in them:\n\td\n\nAborting`,
      );
      expect(deepDir.body['error']).not.toBe('dirty_working_tree');
    });

    it('anchors the remote-already-exists arm to line 1', () => {
      // The anchored arm binds line 1 only, so a remote-already-exists
      // text on a later line falls to the loose keyword arm instead.
      // 行頭固定の分岐は 1 行目にしか一致しないので、後の行にある remote-already-exists の
      // テキストは、代わりに緩いキーワード分岐（"already exists" → branch_already_exists）に落ちる。
      const out = classify(
        'fatal: pushing failed\nfatal: remote dup already exists.',
      );
      expect(out.status).toBe(409);
      expect(out.body['error']).toBe('branch_already_exists');
    });

    it('keeps redaction linear over a long whitespace-free run', () => {
      // A bare remote's pre-receive hook prints one long line (sideband
      // data bypasses git's vreportf cap): an arm scanning an unbounded
      // \S* prefix per payload position costs O(L^2) of synchronous CPU
      // on the daemon's single event loop — before the 512-char slice
      // ever applies. The bound is deliberately loose: the quadratic arm
      // it discriminates against costs ~17 s on this payload.
      //
      // 日本語
      // bare リモートの pre-receive フックは 1 本の長い行を出力しうる（サイドバンドのデータは git の
      // vreportf による長さ制限を通らない）: 各位置から無制限の \S* 接頭辞を走査する正規表現分岐は
      // O(L^2) の同期 CPU を消費し、デーモンの唯一のイベントループを止める — しかも 512 文字の
      // 切り出しが適用される前に。上限（10 秒）は意図的に緩い: 検出対象の二次オーダーの分岐は
      // このペイロードで約 17 秒かかる。
      // 【補足】正規表現のバックトラッキングによる ReDoS（正規表現 DoS）の回帰テスト。
      // Node.js はシングルスレッドなので、1 リクエストの重い同期処理が全クライアントを止めてしまう。
      const start = Date.now();
      const out = classify(`remote: ${'a'.repeat(200_000)}`);
      expect(Date.now() - start).toBeLessThan(10_000);
      expect(out.status).not.toBe(0);
      // The labeled arm still redacts the build-time system path,
      // prefix included, when the same kind of payload carries it.
      // 同種のペイロードがビルド時に決まるシステム設定パスを含む場合も、ラベル付きの分岐は
      // 接頭辞ごとそれを伏せ字にする。
      const labeled = classify(
        `/opt/homebrew/etc/gitconfig ${'a'.repeat(100_000)}`,
      );
      const text = String(labeled.body['error'] ?? labeled.body['message']);
      expect(text).toContain('<home>');
      expect(text).not.toContain('/opt/homebrew');
    });

    it('sweeps absolute paths in config-error shapes no arm enumerates', () => {
      // The ` in file ` arm owns the whole config-error family to end of
      // line — a SPACE-BEARING include target keeps no tail (the sweep's
      // whitespace-token boundary cannot own that class).
      // ` in file ` 分岐は config エラー系の行末までをすべて引き受ける — 空白を含む include 先の
      // パスでも末尾が残らない（空白区切りのトークン単位で動く一掃処理では、この種類を扱えないため）。
      const out = classify(
        "fatal: bad numeric config value '999999999999999999999' for 'core.abbrev' in file /tmp/probe/inc sha/red/bad5.gitconfig: out of range",
      );
      const text = String(out.body['error'] ?? out.body['message']);
      expect(text).not.toContain('/tmp/probe');
      expect(text).not.toContain('bad5.gitconfig');
      expect(text).not.toContain('sha/red');
      // The fail-closed sweep owns what no shape arm names: any
      // surviving absolute-path token goes, whatever sentence wraps it.
      // どの形の分岐も扱わないものは、フェイルクローズの一掃が引き受ける: 残った絶対パス風の
      // トークンは、どんな文に囲まれていても消される。
      const other = classify(
        'fatal: cannot parse /tmp/probe/inc/shared/bad5.gitconfig header',
      );
      const otherText = String(other.body['error'] ?? other.body['message']);
      expect(otherText).not.toContain('/tmp/probe');
      expect(otherText).toContain('<path>');
      // An apostrophe-bearing include target stops the quoted arm's
      // [^']* payload early: the prefix still redacts, and the tail
      // carries no absolute-path token for the sweep to miss.
      // アポストロフィを含む include 先は、引用符付き分岐の [^']* ペイロードを途中で止めてしまう:
      // それでも接頭辞は伏せ字になり、残りの部分には一掃が見逃すような絶対パストークンは含まれない。
      const apos = classify(
        "fatal: unable to access '/tmp/probe/Team's cfg.gitconfig': No such file or directory",
      );
      const aposText = String(apos.body['error'] ?? apos.body['message']);
      expect(aposText).not.toContain('/tmp/probe');
      expect(aposText).not.toContain('s cfg.gitconfig');
      // Git's quoted-path convention carries a SPACE-BEARING payload
      // inside quotes (git's die(_("'%s' …)) family, e.g. `fatal:
      // '<path>' does not appear to be a git repository`): the sweep's
      // whitespace-token boundary would keep everything past the first
      // space, so the quoted-path arm owns the whole quoted payload.
      // git の「引用符付きパス」の慣習では、空白を含むペイロードが引用符の中に入る（git の
      // die(_("'%s' …)) 系。例: `fatal: '<path>' does not appear to be a git repository`）:
      // 空白区切りトークンの一掃では最初の空白より後ろが残ってしまうので、引用符付きパスの分岐が
      // 引用符内のペイロード全体を引き受ける。
      const quoted = classify(
        "fatal: '/tmp/probe/My Repos/app.git' does not appear to be a git repository",
      );
      const quotedText = String(quoted.body['error'] ?? quoted.body['message']);
      expect(quotedText).not.toContain('My Repos');
      expect(quotedText).not.toContain('app.git');
      expect(quotedText).toContain('<path>');
      // An apostrophe INSIDE the quoted path stops the quoted-path
      // arm's raw payload early (git prints the path unescaped); the
      // fragment arm drops everything up to the closing quote.
      // 引用符付きパスの「内部」にアポストロフィがあると、その分岐の生のペイロードは途中で止まる
      // （git はパスをエスケープせずに出力する）。断片を扱う分岐が閉じ引用符までをすべて落とす。
      const aposPath = classify(
        "fatal: '/Users/o'brien/git/qwen-code' does not appear to be a git repository",
      );
      const aposPathText = String(
        aposPath.body['error'] ?? aposPath.body['message'],
      );
      expect(aposPathText).not.toContain('brien');
      expect(aposPathText).toContain('<path>');
      // The transport negative control: a URL's slashes follow the
      // scheme's colon, so the sweep leaves it verbatim.
      // 通信エラー側の否定的対照例: URL のスラッシュはスキームのコロンの後に続くので、一掃処理は
      // それをそのまま残す（リモート URL はユーザーが原因を把握するのに必要な情報）。
      const url = classify(
        "fatal: unable to access 'https://example.invalid/org/repo.git/': Could not resolve host",
      );
      const urlText = String(url.body['error'] ?? url.body['message']);
      expect(urlText).toContain('https://example.invalid/org/repo.git/');
    });

    it('classifies the stdout half of the detail too', () => {
      // Empty stdout/stderr parts are dropped before the join, so a shape
      // arriving on stdout alone sits at line 1 — the anchored branches
      // match line 1 only.
      // 空の stdout/stderr は結合前に捨てられるので、stdout だけに出た形は 1 行目に来る —
      // 行頭固定の分岐は 1 行目にだけ一致する。
      const out = { status: 0, body: {} as Record<string, unknown> };
      const res = {
        status(code: number) {
          out.status = code;
          return res;
        },
        json(body: Record<string, unknown>) {
          out.body = body;
          return res;
        },
      };
      sendGitError(
        res as never,
        { stdout: "error: No such remote: 'gone'", stderr: '' },
        'test-route',
        sendBridgeError,
        '/work/main',
      );
      expect(out.status).toBe(404);
      expect(out.body['error']).toBe('no_such_remote');
    });

    it('redacts the main gitdir a linked worktree cannot reach via its toplevel', () => {
      // A linked worktree's .git is a FILE pointing into the main
      // repository's .git dir; git echoes THAT absolute path for
      // config-lock failures, and neither the cwd substitution nor
      // findGitRoot covers it — the path must still not leave the
      // process boundary.
      //
      // 日本語
      // リンクされた worktree の .git は「ファイル」で、メインリポジトリの .git ディレクトリ内を
      // 指している。git は config のロック失敗時に「その」絶対パスを出力するが、cwd の置換でも
      // findGitRoot でも拾えない — それでもそのパスがプロセス境界の外に出てはならない。
      // 【補足】このテストは実際の git を呼ばず、`.git` ファイル・commondir・FIFO・シンボリックリンク等の
      // 「リポジトリっぽい構造」を手で作り、stderr 文字列を直接与えて伏せ字の挙動だけを網羅的に確認する。
      // 後半では HOME / XDG_CONFIG_HOME 環境変数を一時的に書き換えるため、finally で必ず元に戻している。
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-redact-'));
      try {
        // 【補足】任意の cwd で sendGitError を呼ぶ版の classify。未分類時の委譲先 sendBridgeError も
        // スタブにして、500 とメッセージを out に記録する。
        function classifyAt(
          cwd: string,
          stderr: string,
        ): { status: number; body: Record<string, unknown> } {
          const out = { status: 0, body: {} as Record<string, unknown> };
          const res = {
            status(code: number) {
              out.status = code;
              return res;
            },
            json(body: Record<string, unknown>) {
              out.body = body;
              return res;
            },
          };
          sendGitError(
            res as never,
            { stdout: '', stderr },
            'test-route',
            (_response, error) => {
              out.status = 500;
              const message =
                error instanceof Error ? error.message : String(error);
              out.body = {
                error: message,
                message,
              };
            },
            cwd,
          );
          return out;
        }
        const mainGit = path.join(root, 'main', '.git');
        const wtGit = path.join(mainGit, 'worktrees', 'wt');
        fs.mkdirSync(wtGit, { recursive: true });
        const wt = path.join(root, 'wt');
        fs.mkdirSync(wt, { recursive: true });
        fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${wtGit}\n`);
        const out = classifyAt(
          wt,
          `error: could not lock config file ${mainGit}/config\nerror: Could not remove config section 'remote.origin'`,
        );
        expect(out.status).toBe(409);
        expect(out.body['error']).toBe('git_config_write_failed');
        const message = String(out.body['message']);
        expect(message).toContain('<workspace>/config');
        expect(message).not.toContain(mainGit);
        expect(message).not.toContain(root);

        const managed = path.join(
          root,
          'main',
          '.qwen',
          'worktrees',
          'dirty-fix',
        );
        const managedGit = path.join(mainGit, 'worktrees', 'dirty-fix');
        fs.mkdirSync(managedGit, { recursive: true });
        fs.mkdirSync(managed, { recursive: true });
        fs.writeFileSync(path.join(managed, '.git'), `gitdir: ${managedGit}\n`);
        const wedged = classifyAt(
          managed,
          `fatal: Unable to create '${managedGit}/index.lock': File exists.`,
        );
        expect(wedged.body['message']).toBe(
          "fatal: Unable to create '<workspace>/index.lock': File exists.",
        );
        expect(wedged.body['error']).not.toBe('dirty_working_tree');

        // A cwd BELOW the worktree root must not disable the redaction:
        // the .git file lives at the git root, which is probed instead.
        // worktree ルートより「下」の cwd でも伏せ字が無効になってはならない: .git ファイルは
        // Git ルートにあるので、代わりにそちらを調べる。
        const sub = path.join(wt, 'sub');
        fs.mkdirSync(sub, { recursive: true });
        const outSub = classifyAt(
          sub,
          `error: could not lock config file ${mainGit}/config\nerror: Could not remove config section 'remote.origin'`,
        );
        expect(String(outSub.body['message'])).not.toContain(mainGit);
        expect(String(outSub.body['message'])).toContain('<workspace>/config');

        // A submodule's gitdir (under the superproject, conventionally a
        // RELATIVE gitdir: value) is outside the workspace tree too.
        // サブモジュールの gitdir（スーパープロジェクト配下にあり、慣習的に「相対」の gitdir: 値）も
        // ワークスペースツリーの外にある。
        const superGit = path.join(root, 'super', '.git', 'modules', 'sub');
        fs.mkdirSync(superGit, { recursive: true });
        const subWt = path.join(root, 'super', 'sub');
        fs.mkdirSync(subWt, { recursive: true });
        fs.writeFileSync(
          path.join(subWt, '.git'),
          `gitdir: ${path.relative(subWt, superGit)}\n`,
        );
        const outModule = classifyAt(
          subWt,
          `error: could not lock config file ${superGit}/config\nerror: Could not remove config section 'remote.origin'`,
        );
        expect(String(outModule.body['message'])).not.toContain(superGit);
        expect(String(outModule.body['message'])).toContain(
          '<workspace>/config',
        );

        // A gitdir whose parent is NOT named worktrees (a relocated
        // admin dir) is resolved through the commondir FILE git writes
        // inside it, not the layout heuristic.
        // 親ディレクトリが worktrees という名前「ではない」gitdir（移設された管理ディレクトリ）は、
        // ディレクトリ配置からの推測ではなく、git がその中に書く commondir ファイル経由で解決する。
        const movedGit = path.join(root, 'moved-admin');
        fs.mkdirSync(movedGit, { recursive: true });
        fs.writeFileSync(
          path.join(movedGit, 'commondir'),
          `${path.relative(movedGit, mainGit)}\n`,
        );
        const movedWt = path.join(root, 'moved-wt');
        fs.mkdirSync(movedWt, { recursive: true });
        fs.writeFileSync(path.join(movedWt, '.git'), `gitdir: ${movedGit}\n`);
        const outMoved = classifyAt(
          movedWt,
          `error: could not lock config file ${mainGit}/config\nerror: Could not remove config section 'remote.origin'`,
        );
        expect(String(outMoved.body['message'])).not.toContain(mainGit);
        expect(String(outMoved.body['message'])).toContain(
          '<workspace>/config',
        );

        // A FIFO commondir must not wedge the daemon's synchronous head
        // read on this shared error path: openSync on a FIFO blocks until
        // a writer appears. The guard answers null as for any unreadable
        // target; the gitdir arm still redacts the admin dir itself (the
        // main dir is simply unknowable in this shape — git's own error
        // would name the commondir path, not the main gitdir).
        //
        // 日本語
        // FIFO（名前付きパイプ）の commondir が、この共有エラー経路でデーモンの同期的な先頭読み込みを
        // 固まらせてはならない: FIFO に対する openSync は書き込み側が現れるまでブロックする。
        // ガードは読めない対象と同様に null を返す。gitdir 分岐は管理ディレクトリ自体を引き続き
        // 伏せ字にする（この形ではメインのディレクトリは単に知りようがない — git 自身のエラーも
        // メインの gitdir ではなく commondir のパスを示すはず）。
        // 【補足】mkfifo は Windows に無いため POSIX 環境でだけ実行する。
        if (process.platform !== 'win32') {
          const fifoGit = path.join(root, 'fifo-admin');
          fs.mkdirSync(fifoGit, { recursive: true });
          execFileSync('mkfifo', [path.join(fifoGit, 'commondir')]);
          const fifoWt = path.join(root, 'fifo-wt');
          fs.mkdirSync(fifoWt, { recursive: true });
          fs.writeFileSync(path.join(fifoWt, '.git'), `gitdir: ${fifoGit}\n`);
          const outFifo = classifyAt(
            fifoWt,
            `error: could not lock config file ${fifoGit}/config\nerror: Could not remove config section 'remote.origin'`,
          );
          expect(String(outFifo.body['message'])).not.toContain(fifoGit);
          expect(String(outFifo.body['message'])).toContain(
            '<workspace>/config',
          );
        }

        // Deliberate over-redaction: the parser accepts forms beyond
        // git's same-line grammar, because over-redaction cannot leak.
        // 意図的な過剰伏せ字: パーサーは git の「同じ行」の文法より広い形（ここでは `gitdir:` の後で
        // 改行する形）も受け付ける。伏せ字が多すぎても情報は漏れないため。
        const nlWt = path.join(root, 'nl-wt');
        fs.mkdirSync(nlWt, { recursive: true });
        fs.writeFileSync(path.join(nlWt, '.git'), `gitdir:\n ${wtGit}\n`);
        const outNl = classifyAt(
          nlWt,
          `error: could not lock config file ${mainGit}/config\nerror: Could not remove config section 'remote.origin'`,
        );
        expect(String(outNl.body['message'])).not.toContain(mainGit);
        expect(String(outNl.body['message'])).toContain('<workspace>/config');

        // The .git file is workspace-controlled content on the daemon's
        // shared error path: the read is head-bounded, and a valid
        // target inside the head must still parse past an oversize tail.
        // .git ファイルはワークスペース側が制御できる内容で、デーモンの共有エラー経路で読まれる:
        // 読み込みは先頭の一定サイズに制限され、その範囲内にある有効な対象は、巨大な末尾が
        // 続いていても解析できなければならない。
        const bigWt = path.join(root, 'big-wt');
        fs.mkdirSync(bigWt, { recursive: true });
        fs.writeFileSync(
          path.join(bigWt, '.git'),
          `gitdir: ${wtGit}\n${'x'.repeat(128 * 1024)}`,
        );
        const outBig = classifyAt(
          bigWt,
          `error: could not lock config file ${mainGit}/config\nerror: Could not remove config section 'remote.origin'`,
        );
        expect(String(outBig.body['message'])).not.toContain(mainGit);
        expect(String(outBig.body['message'])).toContain('<workspace>/config');

        // git echoes the REALPATHED spelling of the gitdir (macOS
        // /tmp -> /private/tmp, or any symlink component): a gitfile
        // pointing through a symlink must redact the canonical form.
        // git は gitdir の「実パス化した」表記を出力する（macOS の /tmp -> /private/tmp や、任意の
        // シンボリックリンクを含むパス）: シンボリックリンク経由を指す gitfile では、正規化後の形を
        // 伏せ字にしなければならない。
        const alias = path.join(root, 'alias-git');
        fs.symlinkSync(mainGit, alias, 'dir');
        const aliasWt = path.join(root, 'alias-wt');
        fs.mkdirSync(aliasWt, { recursive: true });
        fs.writeFileSync(path.join(aliasWt, '.git'), `gitdir: ${alias}\n`);
        const realMain = fs.realpathSync(mainGit);
        const outAlias = classifyAt(
          aliasWt,
          `error: could not lock config file ${realMain}/config\nerror: Could not remove config section 'remote.origin'`,
        );
        expect(String(outAlias.body['message'])).not.toContain(realMain);
        expect(String(outAlias.body['message'])).toContain(
          '<workspace>/config',
        );

        // Inherited config files git echoes by absolute path when one is
        // malformed — the child env always reads the defaults (gitEnv
        // strips the redirectors), so they are redacted too.
        // 継承される設定ファイルは、不正な形式のとき git が絶対パスで出力する — 子プロセスの環境は
        // 常に既定の場所を読む（gitEnv がリダイレクト用の環境変数を除去する）ので、それらも伏せ字にする。
        const home = process.env['HOME'];
        expect(home).toBeTruthy();
        const outCfg = classifyAt(
          wt,
          `fatal: bad config line 1 in file ${path.join(home!, '.gitconfig')}`,
        );
        // The unclassified fall-through carries the text in `error`.
        // 未分類のフォールスルーではテキストが `error` に入る。
        const cfgText = String(outCfg.body['error'] ?? outCfg.body['message']);
        expect(cfgText).not.toContain(home!);
        expect(cfgText).toContain('<home>');

        // A NUL byte in the gitdir target: git reads it with C-string
        // semantics (truncated at the NUL), while Node's fs layer
        // rejects NUL — the redaction key must be the truncated form
        // git will actually echo.
        // gitdir の対象に NUL バイトがある場合: git は C 文字列として読む（NUL で切れる）一方、
        // Node の fs 層は NUL を拒否する — 伏せ字のキーは git が実際に出力する、切り詰められた形で
        // なければならない。
        fs.writeFileSync(
          path.join(wt, '.git'),
          Buffer.concat([
            Buffer.from('gitdir: '),
            Buffer.from(wtGit),
            Buffer.from([0]),
            Buffer.from('junk\n'),
          ]),
        );
        const outNul = classifyAt(
          wt,
          `error: could not lock config file ${wtGit}/config\nerror: Could not remove config section 'remote.origin'`,
        );
        expect(String(outNul.body['message'])).not.toContain(wtGit);
        expect(String(outNul.body['message'])).toContain('<workspace>/config');

        // The NUL-truncated target with the head cut mid-padding: the
        // truncated-head arm must key on the NUL-normalized form too —
        // git's C-string echo never contains the NUL a raw-capture key
        // would require, so the prefix token would never match.
        // NUL で切れる対象で、さらに読み込み先頭が埋め草の途中で切れる場合: 先頭切り詰め用の分岐も
        // NUL 正規化後の形をキーにしなければならない — git の C 文字列出力には、生のまま取り込んだ
        // キーが要求する NUL が決して含まれないので、接頭辞トークンが一致しなくなるため。
        const padWt = path.join(root, 'pad-wt');
        fs.mkdirSync(padWt, { recursive: true });
        fs.writeFileSync(
          path.join(padWt, '.git'),
          Buffer.concat([
            Buffer.from('gitdir: '),
            Buffer.from(wtGit),
            Buffer.from([0]),
            Buffer.from('x'.repeat(16 * 1024)),
          ]),
        );
        const outPad = classifyAt(
          padWt,
          `error: could not lock config file ${wtGit}/config\nerror: Could not remove config section 'remote.origin'`,
        );
        expect(String(outPad.body['message'])).not.toContain(wtGit);
        expect(String(outPad.body['message'])).toContain('<workspace>');

        // The prefix-token arm consumes the key's WHOLE whitespace-
        // delimited token: a glued non-whitespace tail (git echoes the
        // target verbatim; sideband glue can extend the run) must not
        // survive on the wire, and a key-less long run must not cost
        // the daemon's single event loop a quadratic scan.
        // 接頭辞トークン分岐は、キーを含む空白区切りトークン「全体」を消費する: 空白なしで連結された
        // 末尾（git は対象をそのまま出力し、サイドバンドの連結で連続が伸びうる）が通信に残っては
        // ならず、キーを含まない長い連続がデーモンの唯一のイベントループに二次オーダーの走査を
        // 強いてもならない。
        const glued = classifyAt(
          padWt,
          `error: could not lock config file ${wtGit}${'a'.repeat(100_000)}`,
        );
        const gluedText = String(glued.body['message']);
        expect(gluedText).not.toContain(wtGit);
        expect(gluedText).not.toContain('aaaa');

        // The commondir pointer gets the same C-string NUL truncation:
        // a NUL-bearing pointer to a sibling outside the worktrees
        // heuristic must still redact the path git resolves.
        // commondir のポインタにも同じ C 文字列としての NUL 切り詰めを適用する: worktrees の
        // 配置推測から外れた兄弟ディレクトリを指す NUL 入りのポインタでも、git が解決するパスを
        // 伏せ字にしなければならない。
        const gd = path.join(root, 'gd');
        fs.mkdirSync(gd, { recursive: true });
        fs.writeFileSync(
          path.join(gd, 'commondir'),
          Buffer.concat([
            Buffer.from('../main2'),
            Buffer.from([0]),
            Buffer.from('junk\n'),
          ]),
        );
        const nulCommonWt = path.join(root, 'nul-common-wt');
        fs.mkdirSync(nulCommonWt, { recursive: true });
        fs.writeFileSync(path.join(nulCommonWt, '.git'), `gitdir: ${gd}\n`);
        const outCommon = classifyAt(
          nulCommonWt,
          `error: could not lock config file ${path.join(root, 'main2')}/config\nerror: Could not remove config section 'remote.origin'`,
        );
        expect(String(outCommon.body['message'])).not.toContain('main2');
        expect(String(outCommon.body['message'])).toContain(
          '<workspace>/config',
        );

        // git's xdg_config_home resolution: a set-but-EMPTY
        // $XDG_CONFIG_HOME falls back to ~/.config (it is not a relative
        // 'git/config'), and $XDG_CONFIG_HOME is honored with no $HOME
        // at all — the redaction must mirror both.
        // git の xdg_config_home の解決規則: 設定されているが「空」の $XDG_CONFIG_HOME は
        // ~/.config にフォールバックし（相対の 'git/config' にはならない）、$HOME がまったく
        // 無くても $XDG_CONFIG_HOME は尊重される — 伏せ字処理も両方を同じように扱う必要がある。
        // 【補足】process.env を書き換えるため、元の値を保存して finally で復元する。
        const prevHome = process.env['HOME'];
        const prevXdg = process.env['XDG_CONFIG_HOME'];
        try {
          process.env['XDG_CONFIG_HOME'] = '';
          const xdgFallback = path.join(home!, '.config', 'git', 'config');
          const outEmpty = classifyAt(
            wt,
            `fatal: bad config line 1 in file ${xdgFallback}`,
          );
          const emptyText = String(
            outEmpty.body['error'] ?? outEmpty.body['message'],
          );
          expect(emptyText).toContain('<home>');
          expect(emptyText).not.toContain(home!);

          process.env['XDG_CONFIG_HOME'] = path.join(root, 'xdg');
          delete process.env['HOME'];
          const xdgOnly = path.join(root, 'xdg', 'git', 'config');
          const outXdg = classifyAt(
            wt,
            `fatal: bad config line 1 in file ${xdgOnly}`,
          );
          const xdgText = String(
            outXdg.body['error'] ?? outXdg.body['message'],
          );
          expect(xdgText).toContain('<home>');
          expect(xdgText).not.toContain(path.join(root, 'xdg'));

          // git concatenates HOME/XDG verbatim (`%s/.gitconfig` % $HOME):
          // a trailing-slash value echoes a double-slash spelling that a
          // path.join'd key never matches.
          // git は HOME/XDG をそのまま連結する（`%s/.gitconfig` % $HOME）: 末尾スラッシュ付きの値だと
          // 二重スラッシュの表記が出力され、path.join で作ったキーとは決して一致しない。
          const fakeHome = path.join(root, 'home');
          process.env['HOME'] = `${fakeHome}/`;
          delete process.env['XDG_CONFIG_HOME'];
          const outSlash = classifyAt(
            wt,
            `fatal: bad config line 1 in file ${fakeHome}//.gitconfig`,
          );
          const slashText = String(
            outSlash.body['error'] ?? outSlash.body['message'],
          );
          expect(slashText).toContain('<home>');
          expect(slashText).not.toContain(fakeHome);

          // The XDG fallback keeps the verbatim junction too: git builds
          // it as `%s/.config/git/config` % $HOME, double slash and all.
          // XDG のフォールバックもそのままの連結を保つ: git は `%s/.config/git/config` % $HOME として
          // 組み立てるので、二重スラッシュもそのまま出る。
          const outFallback = classifyAt(
            wt,
            `fatal: bad config line 1 in file ${fakeHome}//.config/git/config`,
          );
          const fallbackText = String(
            outFallback.body['error'] ?? outFallback.body['message'],
          );
          expect(fallbackText).toContain('<home>');
          expect(fallbackText).not.toContain(fakeHome);

          const fakeXdg = path.join(root, 'xdg2');
          process.env['XDG_CONFIG_HOME'] = `${fakeXdg}/`;
          const outXdgSlash = classifyAt(
            wt,
            `fatal: bad config line 1 in file ${fakeXdg}//git/config`,
          );
          const xdgSlashText = String(
            outXdgSlash.body['error'] ?? outXdgSlash.body['message'],
          );
          expect(xdgSlashText).toContain('<home>');
          expect(xdgSlashText).not.toContain(fakeXdg);
        } finally {
          if (prevHome === undefined) delete process.env['HOME'];
          else process.env['HOME'] = prevHome;
          if (prevXdg === undefined) delete process.env['XDG_CONFIG_HOME'];
          else process.env['XDG_CONFIG_HOME'] = prevXdg;
        }

        // include.path pulls config files from arbitrary locations, and
        // git echoes those targets in the same two shapes — redact the
        // payload wherever it points (the default locations keep their
        // <home> label: the shape arms run after them and skip '<').
        // include.path は任意の場所から設定ファイルを読み込み、git はその対象を同じ 2 つの形で
        // 出力する — どこを指していてもペイロードを伏せ字にする（既定の場所は <home> ラベルを保つ:
        // 形ベースの分岐はそれらの後に実行され、'<' で始まるものは飛ばすため）。
        const shared = path.join(root, 'team', 'company.gitconfig');
        const outInclude = classifyAt(
          wt,
          `fatal: bad config line 3 in file ${shared}`,
        );
        const includeText = String(
          outInclude.body['error'] ?? outInclude.body['message'],
        );
        expect(includeText).toContain('<config>');
        expect(includeText).not.toContain(root);
        const outAccess = classifyAt(
          wt,
          `fatal: unable to access '${shared}': Permission denied`,
        );
        const accessText = String(
          outAccess.body['error'] ?? outAccess.body['message'],
        );
        expect(accessText).toContain('<config>');
        expect(accessText).not.toContain(root);

        // git echoes the config path UNQUOTED in the bad-config-line
        // shape — a space-bearing path must redact whole, not to the
        // first space.
        // git は bad-config-line の形では設定パスを引用符「なし」で出力する — 空白を含むパスも、
        // 最初の空白までではなく全体が伏せ字にならなければならない。
        const spaced = path.join(root, 'team dir', 'company.gitconfig');
        const outSpaced = classifyAt(
          wt,
          `fatal: bad config line 3 in file ${spaced}`,
        );
        const spacedText = String(
          outSpaced.body['error'] ?? outSpaced.body['message'],
        );
        // The whole path goes, tail included.
        // 末尾も含めてパス全体が消える。
        expect(spacedText).toBe('fatal: bad config line 3 in file <config>');

        // The unable-to-access shape is also git's TRANSPORT error: a
        // remote URL is not a config target and must survive verbatim.
        // unable-to-access の形は git の「通信」エラーでもある: リモート URL は設定ファイルの
        // 対象ではないので、そのまま残らなければならない。
        const outUrl = classifyAt(
          wt,
          "fatal: unable to access 'https://example.invalid/org/repo.git/': Could not resolve host",
        );
        const urlText = String(outUrl.body['error'] ?? outUrl.body['message']);
        expect(urlText).toContain('https://example.invalid/org/repo.git/');
        expect(urlText).not.toContain('<config>');

        // A Windows drive-letter path is an absolute config target too.
        // Windows のドライブレター付きパスも絶対パスの設定対象である。
        const winShared = 'D:\\a\\_temp\\team\\company.gitconfig';
        const outWin = classifyAt(
          wt,
          `fatal: unable to access '${winShared}': Permission denied`,
        );
        const winText = String(outWin.body['error'] ?? outWin.body['message']);
        expect(winText).toContain('<config>');
        expect(winText).not.toContain('_temp');

        // git-for-Windows predominantly echoes forward-slash paths.
        // Git for Windows は主にスラッシュ区切りのパスを出力する。
        const winFwd = 'D:/a/_temp/team/company.gitconfig';
        const outFwd = classifyAt(
          wt,
          `fatal: unable to access '${winFwd}': Permission denied`,
        );
        const fwdText = String(outFwd.body['error'] ?? outFwd.body['message']);
        expect(fwdText).toContain('<config>');
        expect(fwdText).not.toContain('_temp');

        // So is a UNC share path.
        // UNC 共有パス（`\\server\share\...`）も同様。
        const uncShared = String.raw`\\server\share\team.gitconfig`;
        const outUnc = classifyAt(
          wt,
          `fatal: unable to access '${uncShared}': Permission denied`,
        );
        const uncText = String(outUnc.body['error'] ?? outUnc.body['message']);
        expect(uncText).toContain('<config>');
        expect(uncText).not.toContain('server');

        // The system gitconfig path is build-time (ETC_GITCONFIG) —
        // Homebrew git reads /opt/homebrew/etc/gitconfig — so any path
        // ENDING in /etc/gitconfig redacts, prefix included.
        // システムの gitconfig のパスはビルド時に決まる（ETC_GITCONFIG）— Homebrew の git は
        // /opt/homebrew/etc/gitconfig を読む — ので、/etc/gitconfig で「終わる」パスは接頭辞ごと伏せ字にする。
        const outEtc = classifyAt(
          wt,
          'fatal: bad config line 1 in file /etc/gitconfig',
        );
        const etcText = String(outEtc.body['error'] ?? outEtc.body['message']);
        expect(etcText).toContain('<home>');
        expect(etcText).not.toContain('/etc/gitconfig');
        const outBrew = classifyAt(
          wt,
          'fatal: bad config line 1 in file /opt/homebrew/etc/gitconfig',
        );
        const brewText = String(
          outBrew.body['error'] ?? outBrew.body['message'],
        );
        expect(brewText).toContain('<home>');
        expect(brewText).not.toContain('/opt/homebrew');
        expect(brewText).not.toContain('etc/gitconfig');

        // A gitdir line longer than the read head: git echoes the WHOLE
        // target, so the truncated capture redacts as a prefix token —
        // the tail past the head must not reach the client either.
        // 読み込み先頭サイズより長い gitdir 行: git は対象「全体」を出力するので、切り詰めて
        // 取り込んだものは接頭辞トークンとして伏せ字にする — 先頭範囲より後ろの末尾もクライアントに
        // 届いてはならない。
        const longTarget = `/${'p'.repeat(9 * 1024)}`;
        const longWt = path.join(root, 'long-wt');
        fs.mkdirSync(longWt, { recursive: true });
        fs.writeFileSync(path.join(longWt, '.git'), `gitdir: ${longTarget}\n`);
        const outLong = classifyAt(
          longWt,
          `fatal: not a git repository: ${longTarget}`,
        );
        const longMessage = String(outLong.body['message']);
        expect(longMessage).toContain('<workspace>');
        expect(longMessage).not.toContain('p'.repeat(100));
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    });
  });

  // 【補足】ここから pull の stash/force オプションの実動作テスト。
  // stash: true は「ローカル変更を自動 stash → pull → stash を戻す（pop 相当）」。
  // リモートは別ファイル（remote-only.txt）だけを変更しているので衝突せず、両方の変更が残り、
  // stash 一覧も空に戻ることを確認する。
  it('updates a dirty tree and restores the local changes with stash', async () => {
    const dir = makeRepo();
    const clone = makeUpstream(dir);
    commitAndPush(clone, 'remote-only.txt', 'remote\n');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'local\n');

    const response = await request(appWithWorkspace(dir))
      .post('/workspace/git/pull')
      .send({ stash: true });

    expect(response.status).toBe(200);
    expect(response.body.success).toBe(true);
    expect(response.body.stashRestoreConflict).toBeUndefined();
    expect(fs.readFileSync(path.join(dir, 'remote-only.txt'), 'utf8')).toBe(
      'remote\n',
    );
    expect(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8')).toBe('local\n');
    expect(git(dir, 'stash', 'list').trim()).toBe('');
  });

  // 【補足】リモートとローカルが同じ a.txt を変更している場合、pull 自体は成功（200）するが
  // stash の復元が衝突する。このとき stashRestoreConflict: true と stash エントリの SHA を返し、
  // エントリは消さずに残す（ユーザーが手動で回収できるように）ことを検証する。
  it('reports stashRestoreConflict when the stash restore conflicts', async () => {
    const dir = makeRepo();
    const clone = makeUpstream(dir);
    commitAndPush(clone, 'a.txt', 'remote\n');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'local\n');

    const response = await request(appWithWorkspace(dir))
      .post('/workspace/git/pull')
      .send({ stash: true });

    expect(response.status).toBe(200);
    expect(response.body.stashRestoreConflict).toBe(true);
    expect(response.body.stashSha).toBe(
      git(dir, 'rev-parse', 'refs/stash').trim(),
    );
    expect(git(dir, 'stash', 'list')).toContain('auto-stash before pull');
  });

  it('maps a recovered stash pull failure to 409 pull_failed with the path redacted', async () => {
    const dir = makeRepo();
    const clone = makeUpstream(dir);
    commitAndPush(clone, 'a.txt', 'remote\n');
    // A conflicting local commit so the merge stops, plus untracked work
    // the auto-stash has to bring back.
    // マージが止まるように衝突するローカルコミットを作り、さらに自動 stash が戻すべき未追跡の作業も置く。
    // 【補足】期待値: マージは中止され（MERGE_HEAD が残らない）、未追跡ファイルは復元され、
    // 409 pull_failed のメッセージに「restored」が含まれ、パスは伏せ字になる。
    fs.writeFileSync(path.join(dir, 'a.txt'), 'local commit\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', 'local');
    fs.writeFileSync(path.join(dir, 'b.txt'), 'untracked\n');

    const response = await request(appWithWorkspace(dir))
      .post('/workspace/git/pull')
      .send({ stash: true });

    expect(response.status).toBe(409);
    expect(response.body.error).toBe('pull_failed');
    expect(response.body.message).toContain('restored');
    expect(JSON.stringify(response.body)).not.toContain(dir);
    expect(fs.readFileSync(path.join(dir, 'b.txt'), 'utf8')).toBe(
      'untracked\n',
    );
    expect(fs.existsSync(path.join(dir, '.git', 'MERGE_HEAD'))).toBe(false);
  });

  // 【補足】force: true はローカルの変更（追跡ファイルの編集・未追跡ファイル）を破棄してから
  // 上流に合わせる。a.txt が元の "one" に戻り、b.txt が消え、リモートの変更が入ることを確認する。
  it('discards the local changes and updates with force', async () => {
    const dir = makeRepo();
    const clone = makeUpstream(dir);
    commitAndPush(clone, 'remote-only.txt', 'remote\n');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'local\n');
    fs.writeFileSync(path.join(dir, 'b.txt'), 'untracked\n');

    const response = await request(appWithWorkspace(dir))
      .post('/workspace/git/pull')
      .send({ force: true });

    expect(response.status).toBe(200);
    expect(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8')).toBe('one\n');
    expect(fs.existsSync(path.join(dir, 'b.txt'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'remote-only.txt'))).toBe(true);
  });

  // 【補足】ローカルに未 push のコミットがある（上流と分岐している）場合、force は
  // ローカルコミットまで失わせるおそれがあるため拒否され 409 diverged になる。
  // 拒否時に作業ツリーの変更（a.txt）が破棄されていないことも確認する。
  it('maps the force refusal on a diverged branch to 409 diverged', async () => {
    const dir = makeRepo();
    const clone = makeUpstream(dir);
    commitAndPush(clone, 'remote-only.txt', 'remote\n');
    fs.writeFileSync(path.join(dir, 'local-only.txt'), 'local\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', 'local');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'local\n');

    const response = await request(appWithWorkspace(dir))
      .post('/workspace/git/pull')
      .send({ force: true });

    expect(response.status).toBe(409);
    expect(response.body.error).toBe('diverged');
    expect(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8')).toBe('local\n');
  });

  // 【補足】ワークスペースがリポジトリのサブディレクトリの場合、force はワークスペース外
  // （dir/a.txt）の変更まで破棄してしまうため対応しない（409 force_unsupported）。
  // 内外どちらの変更も残っていることを確認する。
  it('maps the subdirectory force refusal to 409 force_unsupported without discarding', async () => {
    const dir = makeRepo();
    const clone = makeUpstream(dir);
    commitAndPush(clone, 'remote-only.txt', 'remote\n');
    const sub = path.join(dir, 'packages', 'app');
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(path.join(sub, 'index.txt'), 'app\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', 'app');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'outside edit\n');
    fs.writeFileSync(path.join(sub, 'index.txt'), 'inside edit\n');

    const response = await request(appWithWorkspace(sub))
      .post('/workspace/git/pull')
      .send({ force: true });

    expect(response.status).toBe(409);
    expect(response.body.error).toBe('force_unsupported');
    expect(JSON.stringify(response.body)).not.toContain(dir);
    expect(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8')).toBe(
      'outside edit\n',
    );
    expect(fs.readFileSync(path.join(sub, 'index.txt'), 'utf8')).toBe(
      'inside edit\n',
    );
  });

  it.skipIf(process.platform === 'win32')(
    'redacts the repository path from a successful pull whose restore failed',
    async () => {
      const dir = makeRepo();
      const clone = makeUpstream(dir);
      commitAndPush(clone, 'remote-only.txt', 'remote\n');
      fs.writeFileSync(path.join(dir, 'a.txt'), 'local\n');
      // Wedge refs/stash after the merge so dropping the restored entry
      // fails with git's "Unable to create '<abs path>.lock'" notice.
      // マージ後に refs/stash を固め、復元済みエントリの削除（drop）が git の
      // "Unable to create '<絶対パス>.lock'" という通知で失敗するようにする。
      // 【補足】post-merge フックで refs/stash.lock を作ることで、pull 成功後の stash drop だけを
      // 失敗させている。hooksPath を明示するのはホストのグローバルなフック設定の影響を避けるため。
      // シェルスクリプトのフックは Windows で動かないので it.skipIf で除外している。
      git(dir, 'config', 'core.hooksPath', path.join(dir, '.git', 'hooks'));
      const hook = path.join(dir, '.git', 'hooks', 'post-merge');
      fs.writeFileSync(hook, '#!/bin/sh\n: > .git/refs/stash.lock\n');
      fs.chmodSync(hook, 0o755);

      const response = await request(appWithWorkspace(dir))
        .post('/workspace/git/pull')
        .send({ stash: true });

      expect(response.status).toBe(200);
      expect(response.body.output).toContain('could not be dropped');
      // The kept entry is named by SHA, not only by its volatile slot.
      // 残したエントリは、変わりうるスロット番号（stash@{0} など）だけでなく SHA で示される。
      expect(response.body.output).toContain(
        git(dir, 'rev-parse', 'refs/stash').trim(),
      );
      expect(response.body.output).toContain('<workspace>');
      expect(JSON.stringify(response.body)).not.toContain(dir);
    },
  );

  // 【補足】衝突でマージが途中で止まった（MERGE_HEAD がある）状態で stash 付き pull を呼ぶと、
  // 進行中の操作を壊さないよう 409 operation_in_progress で拒否し、MERGE_HEAD を残すことを検証する。
  it('maps an in-progress merge to 409 operation_in_progress', async () => {
    const dir = makeRepo();
    const clone = makeUpstream(dir);
    commitAndPush(clone, 'a.txt', 'remote\n');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'local commit\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', 'local');
    git(dir, 'fetch', '-q');
    expect(() => git(dir, 'merge', '--no-edit', '@{upstream}')).toThrow();
    fs.writeFileSync(path.join(dir, 'a.txt'), 'resolved\n');
    git(dir, 'add', 'a.txt');

    const response = await request(appWithWorkspace(dir))
      .post('/workspace/git/pull')
      .send({ stash: true });

    expect(response.status).toBe(409);
    expect(response.body.error).toBe('operation_in_progress');
    expect(response.body.message).toContain('merge');
    expect(fs.existsSync(path.join(dir, '.git', 'MERGE_HEAD'))).toBe(true);
  });

  // 【補足】ワークスペースのパス自体に "dirty" という語が含まれていても、緩いキーワード判定が
  // パス由来の文字列に反応して dirty_working_tree に誤分類しないこと（伏せ字後の文字列で判定する）を検証する。
  it('does not misclassify a non-dirty error when the workspace path contains "dirty"', async () => {
    const parent = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-dirty-utils-')),
    );
    tmpRoots.push(parent);
    const dir = path.join(parent, 'dirty-project');
    fs.mkdirSync(dir);
    git(dir, 'init', '-q');
    git(dir, 'config', 'user.email', 'test@example.com');
    git(dir, 'config', 'user.name', 'Test');
    git(dir, 'config', 'commit.gpgsign', 'false');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', 'init');
    // Wedge the index lock so write-tree fails (a 500, not a dirty-tree 409).
    // インデックスのロックを固めて write-tree を失敗させる（dirty-tree の 409 ではなく 500 になるはず）。
    fs.writeFileSync(path.join(dir, '.git', 'index.lock'), '');

    const response = await request(appWithWorkspace(dir))
      .post('/workspace/git/commit')
      .send({ message: 'feat: x', all: true });

    expect(response.status).toBe(500);
    expect(response.body.error).not.toBe('dirty_working_tree');
  });
});

// 【補足】checkout の「ローカル変更がある場合の解決策」（stash / force）を実リポジトリで検証する群。
// Web UI では、オプションなし checkout が 409 dirty_working_tree を返すと、ユーザーに
// 「変更を退避して切り替え（stash）」か「変更を破棄して切り替え（force）」を選ばせる。
describe('checkout resolutions against a real repo', () => {
  /** The main branch with a dirty a.txt; feature carries a conflicting one. （main ブランチで a.txt が未コミット変更あり。feature ブランチには衝突する a.txt がある） */
  function dirtyCheckoutRepo(): string {
    const dir = makeRepo();
    const mainBranch = git(dir, 'branch', '--show-current').trim();
    git(dir, 'checkout', '-q', '-b', 'feature');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'feature\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', 'feature');
    git(dir, 'checkout', '-q', mainBranch);
    fs.writeFileSync(path.join(dir, 'a.txt'), 'local edit\n');
    return dir;
  }

  it('classifies a plain dirty checkout as 409 dirty_working_tree', async () => {
    const dir = dirtyCheckoutRepo();

    const response = await request(appWithWorkspace(dir))
      .post('/workspace/git/checkout')
      .send({ ref: 'feature' });

    expect(response.status).toBe(409);
    expect(response.body.error).toBe('dirty_working_tree');
    expect(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8')).toBe(
      'local edit\n',
    );
  });

  // 【補足】stash 付き checkout: 変更（未追跡の b.txt も含む）を stash に退避して切り替える。
  // pull と違い、退避した変更は切り替え先に適用せず stash エントリとして残し、その SHA を返す
  // （別ブランチの変更を新しいブランチに持ち込まないため）。
  it('stash checkout switches and reports the kept entry', async () => {
    const dir = dirtyCheckoutRepo();
    fs.writeFileSync(path.join(dir, 'b.txt'), 'untracked\n');

    const response = await request(appWithWorkspace(dir))
      .post('/workspace/git/checkout')
      .send({ ref: 'feature', stash: true });

    expect(response.status).toBe(200);
    expect(response.body.branch).toBe('feature');
    expect(response.body.detached).toBe(false);
    expect(response.body.stashSha).toMatch(/^[0-9a-f]{40}$/);
    expect(git(dir, 'stash', 'list')).toContain('auto-stash before checkout');
    expect(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8')).toBe('feature\n');
    expect(fs.existsSync(path.join(dir, 'b.txt'))).toBe(false);
  });

  // 【補足】force 付き checkout: 変更を破棄して切り替える。stash は作られない（stashSha なし）。
  it('force checkout discards the local changes and switches', async () => {
    const dir = dirtyCheckoutRepo();
    fs.writeFileSync(path.join(dir, 'b.txt'), 'untracked\n');

    const response = await request(appWithWorkspace(dir))
      .post('/workspace/git/checkout')
      .send({ ref: 'feature', force: true });

    expect(response.status).toBe(200);
    expect(response.body.branch).toBe('feature');
    expect(response.body.stashSha).toBeUndefined();
    expect(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8')).toBe('feature\n');
    expect(fs.existsSync(path.join(dir, 'b.txt'))).toBe(false);
  });

  // 【補足】存在しないブランチへの stash 付き checkout: 切り替えに失敗したら退避した変更を
  // 元に戻し（stash 一覧は空）、409 checkout_failed（メッセージに "restored"）を返す。
  it('maps a failed stash checkout to 409 checkout_failed with the changes restored', async () => {
    const dir = dirtyCheckoutRepo();

    const response = await request(appWithWorkspace(dir))
      .post('/workspace/git/checkout')
      .send({ ref: 'missing-branch', stash: true });

    expect(response.status).toBe(409);
    expect(response.body.error).toBe('checkout_failed');
    expect(response.body.message).toContain('restored');
    expect(JSON.stringify(response.body)).not.toContain(dir);
    expect(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8')).toBe(
      'local edit\n',
    );
    expect(git(dir, 'stash', 'list').trim()).toBe('');
  });

  // 【補足】force 付き checkout は、切り替え先の ref が解決できない場合に「先に変更だけ破棄して
  // 切り替えは失敗」という最悪の結果にならないよう、破棄前に拒否することを検証する。
  it('force checkout refuses an unresolvable ref without discarding', async () => {
    const dir = dirtyCheckoutRepo();

    const response = await request(appWithWorkspace(dir))
      .post('/workspace/git/checkout')
      .send({ ref: 'missing-branch', force: true });

    expect(response.status).toBe(409);
    expect(response.body.error).toBe('checkout_failed');
    expect(response.body.message).toContain('cannot discard and switch');
    expect(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8')).toBe(
      'local edit\n',
    );
  });

  it('forwards the kept stash entry when a post-checkout hook refuses after the switch', async () => {
    const dir = dirtyCheckoutRepo();
    fs.writeFileSync(path.join(dir, 'b.txt'), 'untracked\n');
    git(dir, 'config', 'core.hooksPath', path.join(dir, '.git', 'hooks'));
    // The hook fails the checkout after HEAD moved: the switch completed,
    // so the entry must be kept (not applied onto the new branch) and its
    // SHA forwarded to the client.
    // フックは HEAD が移動した「後」に checkout を失敗させる: 切り替え自体は完了しているので、
    // エントリは（新しいブランチに適用せず）残し、その SHA をクライアントに伝えなければならない。
    const hook = path.join(dir, '.git', 'hooks', 'post-checkout');
    fs.writeFileSync(hook, '#!/bin/sh\nexit 1\n');
    fs.chmodSync(hook, 0o755);

    const response = await request(appWithWorkspace(dir))
      .post('/workspace/git/checkout')
      .send({ ref: 'feature', stash: true });

    expect(response.status).toBe(409);
    expect(response.body.error).toBe('checkout_failed');
    expect(response.body.message).toContain(
      'switched, but the checkout reported a failure',
    );
    expect(response.body.stashSha).toMatch(/^[0-9a-f]{40}$/);
    expect(git(dir, 'stash', 'list')).toContain('auto-stash before checkout');
    expect(git(dir, 'branch', '--show-current').trim()).toBe('feature');
    // The entry was not applied onto the new branch.
    // エントリは新しいブランチに適用されていない。
    expect(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8')).toBe('feature\n');
    expect(fs.existsSync(path.join(dir, 'b.txt'))).toBe(false);
  });

  it('keeps the entry naming ahead of the message bound on a long hook detail', async () => {
    const dir = dirtyCheckoutRepo();
    git(dir, 'config', 'core.hooksPath', path.join(dir, '.git', 'hooks'));
    // A hook detail far past the client-visible bound: the entry naming
    // must sit ahead of it so the bound cannot truncate the only record
    // of where the changes went.
    // クライアントに見える上限（512 文字）をはるかに超えるフックの詳細出力: エントリの案内は
    // それより前に置かれていなければならない。さもないと、変更の行き先を示す唯一の記録が上限で
    // 切り捨てられてしまう。
    const hook = path.join(dir, '.git', 'hooks', 'post-checkout');
    fs.writeFileSync(
      hook,
      `#!/bin/sh\necho "${'x'.repeat(600)}" >&2\nexit 1\n`,
    );
    fs.chmodSync(hook, 0o755);

    const response = await request(appWithWorkspace(dir))
      .post('/workspace/git/checkout')
      .send({ ref: 'feature', stash: true });

    expect(response.status).toBe(409);
    expect(response.body.stashSha).toMatch(/^[0-9a-f]{40}$/);
    expect(response.body.message).toContain('kept in stash entry');
    expect(response.body.message).toContain(response.body.stashSha);
    expect(response.body.message.length).toBeLessThanOrEqual(512);
  });

  // 【補足】pull と同様、サブディレクトリのワークスペースでの force checkout は
  // ワークスペース外の変更まで破棄しうるので 409 force_unsupported で拒否する。
  it('maps the subdirectory force refusal to 409 force_unsupported without discarding', async () => {
    const dir = dirtyCheckoutRepo();
    const sub = path.join(dir, 'packages', 'app');
    fs.mkdirSync(sub, { recursive: true });

    const response = await request(appWithWorkspace(sub))
      .post('/workspace/git/checkout')
      .send({ ref: 'feature', force: true });

    expect(response.status).toBe(409);
    expect(response.body.error).toBe('force_unsupported');
    expect(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8')).toBe(
      'local edit\n',
    );
  });

  it('redacts the worktree path from a typed force refusal', async () => {
    const dir = dirtyCheckoutRepo();
    // A branch held by a linked worktree: git's refusal names the worktree
    // by absolute path, so the typed 409 branch must redact it.
    // リンクされた worktree が使用中のブランチ: git の拒否メッセージはその worktree を絶対パスで
    // 示すので、型付きの 409 分岐（GitCheckoutFailure 経由）でも伏せ字にしなければならない。
    const worktree = path.join(dir, '.qwen', 'worktrees', 'linked');
    fs.mkdirSync(path.dirname(worktree), { recursive: true });
    git(dir, 'worktree', 'add', '-q', worktree, 'feature');

    const response = await request(appWithWorkspace(dir))
      .post('/workspace/git/checkout')
      .send({ ref: 'feature', force: true });

    expect(response.status).toBe(409);
    expect(response.body.error).toBe('checkout_failed');
    expect(JSON.stringify(response.body)).toContain('<workspace>');
    expect(JSON.stringify(response.body)).not.toContain(dir);
    expect(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8')).toBe(
      'local edit\n',
    );
  });

  // 【補足】ローカルでの merge が衝突で止まった状態での stash 付き checkout も、
  // 進行中の操作を壊さないよう 409 operation_in_progress で拒否する。
  it('maps an in-progress merge to 409 operation_in_progress', async () => {
    const dir = makeRepo();
    const mainBranch = git(dir, 'branch', '--show-current').trim();
    git(dir, 'checkout', '-q', '-b', 'feature');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'feature\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', 'feature');
    git(dir, 'checkout', '-q', mainBranch);
    fs.writeFileSync(path.join(dir, 'a.txt'), 'main\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', 'main');
    expect(() => git(dir, 'merge', 'feature')).toThrow();

    const response = await request(appWithWorkspace(dir))
      .post('/workspace/git/checkout')
      .send({ ref: 'feature', stash: true });

    expect(response.status).toBe(409);
    expect(response.body.error).toBe('operation_in_progress');
    expect(response.body.message).toContain('merge');
    expect(fs.existsSync(path.join(dir, '.git', 'MERGE_HEAD'))).toBe(true);
  });
});

// 【補足】ワークスペース指定版ルート（`/workspaces/:workspace/git/...`）の generation guard の検証。
// generationGuard はワークスペースのランタイム世代を表し、close() 済み（ランタイムが停止・
// 入れ替え中）なら、古いランタイムで git を実行しないよう 503 workspace_runtime_unavailable を返す。
// プライマリのランタイムへフォールバックしないことが重要（AGENTS.md のレビュー規約にもある）。
describe('workspace qualified Git branch routes (generation guard)', () => {
  // 【補足】テスト用の最小限の WorkspaceRuntime を作る。必要なフィールドだけを持つオブジェクトを
  // `as unknown as WorkspaceRuntime` で型変換している（TypeScript の構造的型付けでは、
  // 足りないプロパティがあると直接の代入はエラーになるため二段階キャストで回避する）。
  function qualifiedRuntime(
    workspaceId: string,
    workspaceCwd: string,
    trusted: boolean,
  ): WorkspaceRuntime {
    return {
      workspaceId,
      workspaceCwd,
      primary: workspaceId === 'primary',
      trusted,
      env: { mode: 'parent-process', overlayKeys: [] },
      bridge: { publishWorkspaceEvent: vi.fn() } as unknown as AcpSessionBridge,
    } as unknown as WorkspaceRuntime;
  }

  it('returns runtime-unavailable when the generation is already closed', async () => {
    const generationGuard = createWorkspaceGenerationGuard();
    generationGuard.close();
    const guarded = {
      ...qualifiedRuntime('primary', '/work/main', true),
      generationGuard,
    };
    const app = express();
    app.use(express.json());
    registerWorkspaceQualifiedGitBranchRoutes(app, {
      workspaceRegistry: createWorkspaceRegistry([guarded]),
      sendBridgeError,
      mutate: passthroughMutate,
    });

    const response = await request(app).get('/workspaces/primary/git/branches');

    expect(response.status).toBe(503);
    expect(response.body.code).toBe('workspace_runtime_unavailable');
  });

  it('returns runtime-unavailable on POST checkout when the generation is closed', async () => {
    const generationGuard = createWorkspaceGenerationGuard();
    generationGuard.close();
    const guarded = {
      ...qualifiedRuntime('primary', '/work/main', true),
      generationGuard,
    };
    const app = express();
    app.use(express.json());
    registerWorkspaceQualifiedGitBranchRoutes(app, {
      workspaceRegistry: createWorkspaceRegistry([guarded]),
      sendBridgeError,
      mutate: passthroughMutate,
    });

    const response = await request(app)
      .post('/workspaces/primary/git/checkout')
      .send({ ref: 'main' });

    expect(response.status).toBe(503);
    expect(response.body.code).toBe('workspace_runtime_unavailable');
  });
});

// 【補足】ワークスペース指定版ルートの trust guard。runtime.trusted が false なら
// legacy ルートと同様に 6 エンドポイントすべてが 403 untrusted_workspace になる。
describe('workspace qualified Git branch routes (trust guard)', () => {
  function qualifiedRuntime(
    workspaceId: string,
    workspaceCwd: string,
    trusted: boolean,
  ): WorkspaceRuntime {
    return {
      workspaceId,
      workspaceCwd,
      primary: workspaceId === 'primary',
      trusted,
      env: { mode: 'parent-process', overlayKeys: [] },
      bridge: { publishWorkspaceEvent: vi.fn() } as unknown as AcpSessionBridge,
    } as unknown as WorkspaceRuntime;
  }

  it('rejects all six qualified endpoints when the workspace is untrusted', async () => {
    const app = express();
    app.use(express.json());
    registerWorkspaceQualifiedGitBranchRoutes(app, {
      workspaceRegistry: createWorkspaceRegistry([
        qualifiedRuntime('primary', '/work/main', false),
      ]),
      sendBridgeError,
      mutate: passthroughMutate,
    });

    const get = await request(app).get('/workspaces/primary/git/branches');
    expect(get.status).toBe(403);
    expect(get.body.code).toBe('untrusted_workspace');

    for (const [method, path, body] of [
      ['post', '/workspaces/primary/git/checkout', { ref: 'main' }],
      ['post', '/workspaces/primary/git/branch', { name: 'feat' }],
      ['post', '/workspaces/primary/git/push', {}],
      ['post', '/workspaces/primary/git/pull', {}],
      ['post', '/workspaces/primary/git/commit', { message: 'x' }],
    ] as const) {
      const res = await request(app)[method](path).send(body);
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('untrusted_workspace');
    }
  });
});

// 【補足】ワークスペース指定版ルートの入力検証と、実リポジトリでの一覧取得の検証。
describe('workspace qualified Git branch routes (input validation)', () => {
  function trustedRuntime(workspaceCwd: string): WorkspaceRuntime {
    return {
      workspaceId: 'primary',
      workspaceCwd,
      primary: true,
      trusted: true,
      env: { mode: 'parent-process', overlayKeys: [] },
      bridge: { publishWorkspaceEvent: vi.fn() } as unknown as AcpSessionBridge,
    } as unknown as WorkspaceRuntime;
  }

  it('rejects a dash-prefixed branch name on the qualified route', async () => {
    const app = express();
    app.use(express.json());
    registerWorkspaceQualifiedGitBranchRoutes(app, {
      workspaceRegistry: createWorkspaceRegistry([
        trustedRuntime('/work/main'),
      ]),
      sendBridgeError,
      mutate: passthroughMutate,
    });

    const response = await request(app)
      .post('/workspaces/primary/git/branch')
      .send({ name: '-evil' });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('invalid_branch_name');
  });

  // 【補足】クエリ `?cwd=` で操作対象ディレクトリを指定できるが、ワークスペース外（/etc 等）を
  // 指す値は 400 invalid_cwd で拒否する（パストラバーサル対策）ことを全変更系エンドポイントで確認する。
  it('rejects a cwd that escapes the workspace on mutation endpoints', async () => {
    const dir = makeRepo();
    const app = express();
    app.use(express.json());
    registerWorkspaceQualifiedGitBranchRoutes(app, {
      workspaceRegistry: createWorkspaceRegistry([trustedRuntime(dir)]),
      sendBridgeError,
      mutate: passthroughMutate,
    });

    for (const [method, path, body] of [
      ['post', '/workspaces/primary/git/checkout', { ref: 'main' }],
      ['post', '/workspaces/primary/git/branch', { name: 'feat' }],
      ['post', '/workspaces/primary/git/push', {}],
      ['post', '/workspaces/primary/git/pull', {}],
      ['post', '/workspaces/primary/git/commit', { message: 'x' }],
    ] as const) {
      const res = await request(app)[method](`${path}?cwd=/etc`).send(body);
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('invalid_cwd');
    }
  });

  // 【補足】正常系: 実リポジトリのブランチ一覧が取得でき、local に HEAD のブランチと
  // 追加した feature-x が含まれることを確認する。
  it('lists branches from a real repo via the qualified route', async () => {
    const dir = makeRepo();
    git(dir, 'branch', 'feature-x');
    const app = express();
    app.use(express.json());
    registerWorkspaceQualifiedGitBranchRoutes(app, {
      workspaceRegistry: createWorkspaceRegistry([trustedRuntime(dir)]),
      sendBridgeError,
      mutate: passthroughMutate,
    });

    const response = await request(app).get('/workspaces/primary/git/branches');

    expect(response.status).toBe(200);
    expect(response.body.available).toBe(true);
    const names = response.body.local.map((b: { name: string }) => b.name);
    expect(names).toContain(response.body.head);
    expect(names).toContain('feature-x');
  });
});
