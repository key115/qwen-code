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
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { gitEnv } from '@qwen-code/qwen-code-core';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import { sendBridgeError } from '../server/error-response.js';
import {
  createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { registerWorkspaceQualifiedGitRemotesRoutes } from './workspace-git-remotes.js';

// 【補足】このファイルの役割: ./workspace-git-remotes.ts のリモート管理ルートのテスト。
// - `GET /workspaces/:workspace/git/remotes`（一覧）
// - `POST .../git/remote`（追加）、`POST .../git/remote/remove`（削除）
// 検証は 3 グループ: (1) trust / generation / cwd / mutate のガード、(2) 名前・URL の入力検証、
// (3) 本物の git リポジトリでの追加・削除・一覧とエラー分類
// （分類器 sendGitError は ./workspace-git-branches.ts にあり共用）。
// git の重複チェックなどは system / global / local のすべての設定スコープを見るため、ホスト環境の
// ~/.gitconfig や /etc/gitconfig に影響されないよう、テストごとに一時 HOME を作り
// 「密閉された（hermetic）」環境変数 fixtureEnv で git を動かすのがこのファイルの要点。

// 【補足】mutate ミドルウェア（変更系ルートの認可）を素通しにするスタブ。
const passthroughMutate = () =>
  ((_req: unknown, _res: unknown, next: () => void) => next()) as never;

// 【補足】作成した一時ディレクトリ。afterEach で削除する。
const tmpRoots: string[] = [];

// Hermetic global scope: git's duplicate and no-such-remote checks resolve
// across every scope, so a host carrying a global [remote …] section or an
// org-wide insteadOf rewrite would otherwise decide these assertions.
// HOME/XDG reach the fixtures and the code under test through this env;
// its GIT_CONFIG_NOSYSTEM reaches only the fixtures, because gitEnv strips
// that key — the listing's scope filter is what keeps host system/global
// remotes out of the read-side assertions.
//
// 日本語
// 密閉されたグローバルスコープ: git の重複チェックと no-such-remote チェックはすべてのスコープに
// またがって解決されるので、ホストがグローバルな [remote …] セクションや組織全体の insteadOf
// 書き換えを持っていると、それがこれらのアサーションの結果を決めてしまう。HOME/XDG はこの env を
// 通じてフィクスチャ（テスト準備用の git 呼び出し）とテスト対象コードの両方に届く。一方
// GIT_CONFIG_NOSYSTEM はフィクスチャにしか届かない（gitEnv がそのキーを除去するため）—
// 読み取り側のアサーションからホストの system/global のリモートを締め出しているのは、
// 一覧取得側のスコープフィルターである。
let fixtureEnv: NodeJS.ProcessEnv;
let tmpHome: string;

// A named `[remote "<name>"]` section record is three components
// (`remote.<name>.<subkey>`): a dot must precede the `=`. The scan
// stops at the `=` so a two-component `remote.pushDefault` — plain,
// followed by any dotted key, or carrying a dot in its VALUE — never
// reads as a section (which would skip the whole suite on hosts whose
// ambient config merely sets pushDefault); the component class ALSO
// excludes NEWLINE because `git config --global --list` is not
// NUL-framed: a multi-line VALUE's continuation line could otherwise
// start a false match. Residual, recorded: a section whose NAME
// contains `=` (`[remote "a=b"]`, a legal name) lists as
// `remote.a=b.url=…` and no longer matches — on such a host the
// env-passthrough witness silently stops discriminating; the
// pushDefault false-positive this rule removes is the common shape.
//
// 日本語
// 名前付きの `[remote "<name>"]` セクションのレコードは 3 要素（`remote.<name>.<subkey>`）なので、
// `=` より前にドットがなければならない。走査は `=` で止まるので、2 要素の `remote.pushDefault`
// — 単独の場合も、ドット付きキーが後に続く場合も、値（VALUE）にドットを含む場合も — がセクションと
// 読まれることはない（読まれると、周囲の設定が pushDefault を設定しているだけのホストでスイート全体が
// 止まってしまう）。要素の文字クラスは改行（NEWLINE）も除外する。`git config --global --list` は
// NUL 区切りではないので、複数行の値の継続行が誤一致の起点になりうるためである。
// 既知の残課題（記録済み）: 名前に `=` を含むセクション（`[remote "a=b"]`、合法な名前）は
// `remote.a=b.url=…` と出力されて一致しなくなる — そのようなホストでは env 受け渡しの検証
// （witness）が黙って判別力を失う。この規則で排除した pushDefault の誤検知の方がよくある形である。
// 【補足】`m` フラグで `^` が各行頭に一致する。下のテストでこの関数自体の正しさを確認している。
function ambientDefinesRemoteSection(list: string): boolean {
  return /^remote\.[^=\n]*\./m.test(list);
}

// 【補足】テスト用ヘルパー ambientDefinesRemoteSection 自体のテスト（describe の外に置かれた
// トップレベルの it）。pushDefault や改行をまたぐ誤一致を起こさず、3 要素のキーだけを検出することを確認する。
it('reads the ambient remote-section guard without crossing lines', () => {
  expect(
    ambientDefinesRemoteSection('remote.pushdefault=fork\ncore.x=y\n'),
  ).toBe(false);
  expect(ambientDefinesRemoteSection('remote.pushdefault=fork')).toBe(false);
  expect(ambientDefinesRemoteSection('remote.pushdefault=my.fork\n')).toBe(
    false,
  );
  // A multi-line value's continuation line must not start a match: the
  // `=` stop alone would let `[^=]*` cross the newline.
  // 複数行の値の継続行が一致の起点になってはならない: `=` で止めるだけだと `[^=]*` が改行をまたいでしまう。
  expect(ambientDefinesRemoteSection('a.b=x\nremote.y\nz.w=1\n')).toBe(false);
  expect(ambientDefinesRemoteSection('core.x=y\nremote.foo.url=z\n')).toBe(
    true,
  );
  expect(ambientDefinesRemoteSection('remote.a.b.url=z\n')).toBe(true);
  expect(
    ambientDefinesRemoteSection('remote.origin.url=https://x/y.git\n'),
  ).toBe(true);
  expect(ambientDefinesRemoteSection('')).toBe(false);
});

// gitEnv strips GIT_CONFIG_NOSYSTEM before the code under test spawns
// git, so a host /etc/gitconfig remote section would decide the
// inherited-scope assertions — fail loudly HERE, not as unrelated red
// tests elsewhere in the file.
// gitEnv はテスト対象コードが git を起動する前に GIT_CONFIG_NOSYSTEM を除去するので、ホストの
// /etc/gitconfig にある remote セクションが継承スコープ系のアサーションを左右してしまう —
// ファイル内の無関係なテストが赤くなる形ではなく、「ここで」はっきり失敗させる。
// 【補足】beforeAll はこのファイルの全テストの前に 1 回だけ実行される前提条件チェック。
beforeAll(() => {
  let systemList = '';
  try {
    systemList = execFileSync('git', ['config', '--system', '--list'], {
      encoding: 'utf8',
      env: gitEnv({ ...process.env }),
    });
  } catch {
    // No readable system config file: the hermetic precondition holds.
    // 読めるシステム設定ファイルが無い: 密閉性の前提は成り立つ。
  }
  // The system guard stays BROAD on purpose: an inherited
  // `remote.pushDefault` (a two-component key, no [remote] section)
  // whose value equals the removed name is a refusal trigger in the
  // certify path's all-scope surviving-keys half, so it must fail
  // loudly here too. Only the GLOBAL guard uses the three-component
  // shape below.
  // システム側のガードは意図的に「広く」保つ: 継承された `remote.pushDefault`（2 要素のキーで
  // [remote] セクションではない）の値が削除対象の名前と等しい場合、それは削除の確認経路
  // （全スコープの残存キーを調べる部分）で拒否の引き金になるので、ここでもはっきり失敗させる
  // 必要がある。3 要素の形を使うのは下のグローバル側のガードだけである。
  if (/^remote\./m.test(systemList)) {
    throw new Error(
      'host /etc/gitconfig defines remote.* config (a [remote] section or pushDefault) — the inherited-scope assertions are not hermetic on this host',
    );
  }
  // The env-passthrough witness seeds the shadow at the fixture's global
  // scope and drops to ambient env when the passthrough is broken — an
  // ambient remote.origin.* would answer 409 either way, so the witness
  // would silently stop discriminating. Fail loudly instead.
  // env 受け渡しの検証テスト（'threads the resolved runtime env ...'）は、フィクスチャの
  // グローバルスコープに同名の設定（shadow）を仕込み、受け渡しが壊れていると周囲の環境
  // （ambient env）に落ちる。周囲に remote.origin.* があるとどちらの場合も 409 になるので、
  // その検証は黙って判別力を失う。代わりにはっきり失敗させる。
  let ambientGlobal = '';
  try {
    ambientGlobal = execFileSync('git', ['config', '--global', '--list'], {
      encoding: 'utf8',
      env: gitEnv({ ...process.env }),
    });
  } catch {
    // No readable global config: the discrimination premise holds.
    // 読めるグローバル設定が無い: 判別の前提は成り立つ。
  }
  if (ambientDefinesRemoteSection(ambientGlobal)) {
    throw new Error(
      'host ~/.gitconfig defines a [remote] section — the env-passthrough witness is not discriminating on this host',
    );
  }
});

// 【補足】フィクスチャ用の git 実行ヘルパー。密閉環境 fixtureEnv で実行する点が他のテストと異なる。
function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: fixtureEnv });
}

// 【補足】初期コミット付きの一時リポジトリを作る。
function makeRepo(): string {
  const dir = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-gitremotes-route-')),
  );
  tmpRoots.push(dir);
  git(dir, 'init', '-q');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'Test');
  git(dir, 'config', 'commit.gpgsign', 'false');
  // Neutralize an inherited global core.hooksPath (hook managers installed
  // machine-wide would otherwise run on every fixture commit).
  // 継承されたグローバルな core.hooksPath を無効化する（マシン全体にインストールされたフック
  // マネージャーが、フィクスチャのコミットのたびに実行されてしまうため）。
  git(dir, 'config', 'core.hooksPath', path.join(dir, '.git', 'hooks'));
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'init');
  return dir;
}

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-gitremotes-home-'));
  tmpRoots.push(tmpHome);
  // Built through the same scrubber the code under test uses, so a host
  // that redirects config by env cannot split the fixtures from the code
  // they assert on.
  // テスト対象コードと同じ除去関数（gitEnv）で組み立てるので、環境変数で設定をリダイレクトする
  // ホストでも、フィクスチャとそれを検証するコードとで見る設定が食い違うことはない。
  // 【補足】HOME と XDG_CONFIG_HOME を空の一時ディレクトリに向けることで、グローバル設定を
  // テストごとに空の状態から始める。
  fixtureEnv = {
    ...gitEnv({ ...process.env, HOME: tmpHome, XDG_CONFIG_HOME: tmpHome }),
    GIT_CONFIG_NOSYSTEM: '1',
  };
});

afterEach(() => {
  for (const dir of tmpRoots.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// 【補足】信頼済みのプライマリ・ランタイムを作る。env.effectiveEnv に fixtureEnv を入れることで、
// ルートが git 子プロセスに渡す環境もこの密閉環境になる。
function trustedRuntime(workspaceCwd: string): WorkspaceRuntime {
  return {
    workspaceId: 'primary',
    workspaceCwd,
    primary: true,
    trusted: true,
    env: {
      mode: 'parent-process',
      overlayKeys: [],
      effectiveEnv: fixtureEnv,
    },
    bridge: { publishWorkspaceEvent: vi.fn() } as unknown as AcpSessionBridge,
  } as unknown as WorkspaceRuntime;
}

// 【補足】与えたレジストリでリモート管理ルートを登録した Express アプリを作る。
// `ReturnType<typeof createWorkspaceRegistry>` は「関数の戻り値の型」を取り出すユーティリティ型。
function appFor(registry: ReturnType<typeof createWorkspaceRegistry>) {
  const app = express();
  app.use(express.json());
  registerWorkspaceQualifiedGitRemotesRoutes(app, {
    workspaceRegistry: registry,
    sendBridgeError,
    mutate: passthroughMutate,
  });
  return app;
}

// 【補足】ルートの前段ガードの検証群（git の動作そのものではなく、実行してよいかの判定）。
describe('workspace qualified Git remotes routes (guards)', () => {
  // 【補足】未信頼ワークスペースでは一覧・追加・削除の 3 エンドポイントすべてが 403。
  it('rejects all three endpoints when the workspace is untrusted', async () => {
    const app = appFor(
      createWorkspaceRegistry([
        {
          ...trustedRuntime('/work/main'),
          trusted: false,
        } as WorkspaceRuntime,
      ]),
    );

    const get = await request(app).get('/workspaces/primary/git/remotes');
    expect(get.status).toBe(403);
    expect(get.body.code).toBe('untrusted_workspace');

    for (const [method, path, body] of [
      ['post', '/workspaces/primary/git/remote', { name: 'x', url: 'y' }],
      ['post', '/workspaces/primary/git/remote/remove', { name: 'x' }],
    ] as const) {
      const res = await request(app)[method](path).send(body);
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('untrusted_workspace');
    }
  });

  // 【補足】?cwd= がワークスペース外（/etc）を指す変更系リクエストは 400 invalid_cwd。
  it('rejects a cwd that escapes the workspace on mutation endpoints', async () => {
    const dir = makeRepo();
    const app = appFor(createWorkspaceRegistry([trustedRuntime(dir)]));

    for (const [path, body] of [
      ['/workspaces/primary/git/remote', { name: 'x', url: 'y' }],
      ['/workspaces/primary/git/remote/remove', { name: 'x' }],
    ] as const) {
      const res = await request(app).post(`${path}?cwd=/etc`).send(body);
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('invalid_cwd');
    }
  });

  // 【補足】登録されていないワークスペース ID（ここではパス風の文字列を URL エンコードしたもの）は
  // 400 workspace_mismatch。プライマリへフォールバックしない。
  it('answers workspace_mismatch for an unknown workspace', async () => {
    const dir = makeRepo();
    const app = appFor(createWorkspaceRegistry([trustedRuntime(dir)]));

    const response = await request(app).get(
      `/workspaces/${encodeURIComponent('/no/such/workspace')}/git/remotes`,
    );
    expect(response.status).toBe(400);
    expect(response.body.code).toBe('workspace_mismatch');
  });

  // 【補足】ランタイムの世代が閉じていれば 3 エンドポイントとも 503 workspace_runtime_unavailable。
  it('returns runtime-unavailable on all three endpoints when the generation is closed', async () => {
    const generationGuard = createWorkspaceGenerationGuard();
    generationGuard.close();
    const guarded = {
      ...trustedRuntime('/work/main'),
      generationGuard,
    };
    const app = appFor(createWorkspaceRegistry([guarded]));

    const get = await request(app).get('/workspaces/primary/git/remotes');
    expect(get.status).toBe(503);
    expect(get.body.code).toBe('workspace_runtime_unavailable');

    for (const [method, path, body] of [
      ['post', '/workspaces/primary/git/remote', { name: 'x', url: 'y' }],
      ['post', '/workspaces/primary/git/remote/remove', { name: 'x' }],
    ] as const) {
      const res = await request(app)[method](path).send(body);
      expect(res.status).toBe(503);
      expect(res.body.code).toBe('workspace_runtime_unavailable');
    }
  });

  // 【補足】mutate を vi.fn で記録し、ルート登録時に「変更系 POST 2 本がそれぞれ
  // mutate({ strict: true }) を要求し、GET は要求しない」ことを検証する。
  // strict は「検証済みの資格情報（認証）を要求する」厳格なゲートを意味する
  // （本番の mutate は packages/cli/src/serve/server.ts の createMutationGate で作られる）。
  it('requests strict mutation gating on both mutating routes', () => {
    const mutate = vi.fn(
      (_opts?: { strict?: boolean }) =>
        ((_req: unknown, _res: unknown, next: () => void) => next()) as never,
    );
    const app = express();
    app.use(express.json());
    registerWorkspaceQualifiedGitRemotesRoutes(app, {
      workspaceRegistry: createWorkspaceRegistry([
        trustedRuntime('/work/main'),
      ]),
      sendBridgeError,
      mutate,
    });
    // Per call, not any-call: each POST registers its own strict gate
    // (the GET registers none), so one missing gate cannot hide behind
    // the other.
    // 「どれかの呼び出し」ではなく呼び出しごとに確認する: 各 POST はそれぞれ自分の strict ゲートを
    // 登録する（GET は登録しない）ので、片方のゲートが欠けても、もう片方の陰に隠れることはない。
    expect(mutate).toHaveBeenNthCalledWith(1, { strict: true });
    expect(mutate).toHaveBeenNthCalledWith(2, { strict: true });
    // And no third registration (the GET stays ungated).
    // そして 3 回目の登録はない（GET はゲートなしのまま）。
    expect(mutate).toHaveBeenCalledTimes(2);
  });

  it('answers 503 when the generation closes mid-listing', async () => {
    const dir = makeRepo();
    git(dir, 'remote', 'add', 'origin', 'https://example.com/o/r.git');
    // The handler asserts the generation before AND after the git
    // listing: the post-await assert is what turns a mid-flight close
    // into 503 instead of a 200 attributed to a dead generation.
    // ハンドラーは git の一覧取得の「前と後」の両方で世代を確認する: await の後の確認があるから、
    // 実行中に世代が閉じた場合に、既に死んだ世代の結果として 200 を返すのではなく 503 にできる。
    // 【補足】assertOpen を vi.fn で差し替え、1 回目（実行前）は通過、2 回目（実行後）は
    // 'workspace_generation_closed' コードの例外を投げることで、実行中の close を模擬している。
    const assertOpen = vi
      .fn()
      .mockImplementationOnce(() => {})
      .mockImplementationOnce(() => {
        throw Object.assign(new Error('generation closed'), {
          code: 'workspace_generation_closed',
        });
      });
    const guarded = {
      ...trustedRuntime(dir),
      generationGuard: { assertOpen },
    } as unknown as WorkspaceRuntime;
    const app = appFor(createWorkspaceRegistry([guarded]));

    const response = await request(app).get('/workspaces/primary/git/remotes');

    expect(response.status).toBe(503);
    expect(response.body.code).toBe('workspace_runtime_unavailable');
    expect(response.body.remotes).toBeUndefined();
  });
});

// 【補足】リモート名・URL の入力検証の群。不正な値は git を呼ぶ前に 400 で拒否する。
describe('workspace qualified Git remotes routes (input validation)', () => {
  function validatedApp() {
    // Validation happens before any filesystem or git access, so a
    // nonexistent workspace path is enough (same as the sibling branch
    // suite); without a `?cwd=` query the resolver returns the registered
    // cwd untouched.
    //
    // 日本語
    // 検証はファイルシステムや git へのアクセスより前に行われるので、存在しないワークスペースの
    // パスで十分である（兄弟のブランチ系テストスイートと同じ）。`?cwd=` クエリが無ければ、
    // リゾルバーは登録済みの cwd をそのまま返す。
    return appFor(createWorkspaceRegistry([trustedRuntime('/work/main')]));
  }

  // 【補足】追加時のリモート名の拒否例: `-` 始まり（オプション注入）、空白、スラッシュ、`..`、空、
  // `.` 始まり、`.lock` 終わり（git の ref 名規則に違反し、ロックファイルと紛らわしい）。
  it.each(['-evil', 'a b', 'a/b', 'a..b', '', '.x', 'x.lock'])(
    'rejects remote name %j on add with 400 invalid_remote_name',
    async (name) => {
      const response = await request(validatedApp())
        .post('/workspaces/primary/git/remote')
        .send({ name, url: 'https://example.com/o/r.git' });

      expect(response.status).toBe(400);
      expect(response.body.error).toBe('invalid_remote_name');
    },
  );

  // 【補足】URL の拒否例: 空、`-upload-pack=x`（git のオプションとして解釈されると任意コマンド
  // 実行につながる）、改行入り（設定ファイルへの別行の注入）。
  it.each(['', '-upload-pack=x', 'a\nb'])(
    'rejects remote url %j on add with 400 invalid_remote_url',
    async (url) => {
      const response = await request(validatedApp())
        .post('/workspaces/primary/git/remote')
        .send({ name: 'origin', url });

      expect(response.status).toBe(400);
      expect(response.body.error).toBe('invalid_remote_url');
    },
  );

  // 【補足】文字列以外（数値）の name / url も同じエラーコードで拒否する。
  it('rejects a wrong-typed name on add with 400', async () => {
    const response = await request(validatedApp())
      .post('/workspaces/primary/git/remote')
      .send({ name: 42, url: 'https://example.com/o/r.git' });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('invalid_remote_name');
  });

  it('rejects a wrong-typed url on add with 400', async () => {
    const response = await request(validatedApp())
      .post('/workspaces/primary/git/remote')
      .send({ name: 'origin', url: 42 });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('invalid_remote_url');
  });

  // 【補足】削除時の検証は追加時より緩い（既存の名前を消せるように）が、空・NUL 文字・
  // スラッシュ入りは拒否する。`-` 始まりは拒否しない点に注意（下の '-evil' 削除のテスト参照）。
  it.each(['', 'a\0b', 'origin/staging'])(
    'rejects remote name %j on remove with 400 invalid_remote_name',
    async (name) => {
      const response = await request(validatedApp())
        .post('/workspaces/primary/git/remote/remove')
        .send({ name });

      expect(response.status).toBe(400);
      expect(response.body.error).toBe('invalid_remote_name');
    },
  );
});

// 【補足】本物の git リポジトリでの動作と、git エラーの分類を検証する群。
describe('workspace qualified Git remotes routes against a real repo', () => {
  // 【補足】一覧の正常系: fetch 用と push 用の URL（set-url --push で別にできる）が返り、
  // 追加の URL 数・promisor（部分クローン用）・独自 refspec・その他設定の数も要約される。
  it('lists remotes with fetch and push urls', async () => {
    const dir = makeRepo();
    git(dir, 'remote', 'add', 'origin', 'https://example.com/o/r.git');
    git(dir, 'remote', 'add', 'upstream', 'https://example.com/u/r.git');
    git(
      dir,
      'remote',
      'set-url',
      '--push',
      'upstream',
      'git@example.com:u/r.git',
    );
    const app = appFor(createWorkspaceRegistry([trustedRuntime(dir)]));

    const response = await request(app).get('/workspaces/primary/git/remotes');

    expect(response.status).toBe(200);
    expect(response.body.available).toBe(true);
    expect(response.body.remotes).toEqual([
      {
        name: 'origin',
        fetchUrl: 'https://example.com/o/r.git',
        pushUrl: 'https://example.com/o/r.git',
        extraFetchUrls: 0,
        extraPushUrls: 0,
        promisor: false,
        customRefspec: false,
        otherSettings: 0,
      },
      {
        name: 'upstream',
        fetchUrl: 'https://example.com/u/r.git',
        pushUrl: 'git@example.com:u/r.git',
        extraFetchUrls: 0,
        extraPushUrls: 0,
        promisor: false,
        customRefspec: false,
        otherSettings: 0,
      },
    ]);
  });

  // 【補足】追加の正常系: 応答に追加後の最新一覧が入り、実際に git の設定にも追加されている。
  it('adds a remote and answers with the fresh list', async () => {
    const dir = makeRepo();
    const app = appFor(createWorkspaceRegistry([trustedRuntime(dir)]));

    const response = await request(app)
      .post('/workspaces/primary/git/remote')
      .send({ name: 'origin', url: 'https://example.com/o/r.git' });

    expect(response.status).toBe(200);
    expect(response.body.remotes).toEqual([
      {
        name: 'origin',
        fetchUrl: 'https://example.com/o/r.git',
        pushUrl: 'https://example.com/o/r.git',
        extraFetchUrls: 0,
        extraPushUrls: 0,
        promisor: false,
        customRefspec: false,
        otherSettings: 0,
      },
    ]);
    expect(git(dir, 'remote')).toBe('origin\n');
  });

  // 【補足】`ext::` のようなリモートヘルパー URL は fetch 時に任意のシェルコマンドを実行できる
  // （例: `ext::sh -c touch /tmp/pwned`）。これを 400 で拒否し、リモートが追加されないことを確認する。
  it('rejects a command-executing helper url with 400 invalid_remote_url', async () => {
    const dir = makeRepo();
    const app = appFor(createWorkspaceRegistry([trustedRuntime(dir)]));

    const response = await request(app)
      .post('/workspaces/primary/git/remote')
      .send({ name: 'mirror', url: 'ext::sh -c touch /tmp/pwned' });

    expect(response.status).toBe(400);
    expect(response.body.error).toBe('invalid_remote_url');
    expect(git(dir, 'remote')).toBe('');
  });

  // 【補足】同名リモートの重複追加は 409 remote_already_exists で、パスは応答に漏れない。
  it('answers 409 remote_already_exists on a duplicate add', async () => {
    const dir = makeRepo();
    git(dir, 'remote', 'add', 'origin', 'https://example.com/o/r.git');
    const app = appFor(createWorkspaceRegistry([trustedRuntime(dir)]));

    const response = await request(app)
      .post('/workspaces/primary/git/remote')
      .send({ name: 'origin', url: 'https://example.com/other.git' });

    expect(response.status).toBe(409);
    expect(response.body.error).toBe('remote_already_exists');
    expect(JSON.stringify(response.body)).not.toContain(dir);
  });

  it('threads the resolved runtime env into the git subprocesses', async () => {
    const dir = makeRepo();
    // A same-name section at GLOBAL scope of the fixture env (HOME =
    // tmpHome): the add pre-flight sees it only when the runtime's
    // effectiveEnv — not the ambient process.env — reaches the git
    // subprocess. Dropping the env passthrough turns this into a 200.
    // フィクスチャ env のグローバルスコープ（HOME = tmpHome）に同名のセクションを置く: 追加前の
    // 事前チェックがそれを見つけられるのは、周囲の process.env ではなく、ランタイムの
    // effectiveEnv が git 子プロセスに届いた場合だけである。env の受け渡しを外すと 200 になる。
    // 【補足】期待値の remote_shadows_inherited は「継承スコープの同名リモートを覆い隠す追加」の拒否。
    git(
      dir,
      'config',
      '--global',
      'remote.origin.url',
      'https://global.example/o.git',
    );
    const app = appFor(createWorkspaceRegistry([trustedRuntime(dir)]));

    const response = await request(app)
      .post('/workspaces/primary/git/remote')
      .send({ name: 'origin', url: 'https://example.com/o/r.git' });

    expect(response.status).toBe(409);
    expect(response.body.error).toBe('remote_shadows_inherited');
  });

  // 【補足】削除の正常系: 応答に削除後の最新一覧が入り、実際の設定からも消えている。
  it('removes a remote and answers with the fresh list', async () => {
    const dir = makeRepo();
    git(dir, 'remote', 'add', 'origin', 'https://example.com/o/r.git');
    git(dir, 'remote', 'add', 'upstream', 'https://example.com/u/r.git');
    const app = appFor(createWorkspaceRegistry([trustedRuntime(dir)]));

    const response = await request(app)
      .post('/workspaces/primary/git/remote/remove')
      .send({ name: 'origin' });

    expect(response.status).toBe(200);
    expect(response.body.remotes).toEqual([
      {
        name: 'upstream',
        fetchUrl: 'https://example.com/u/r.git',
        pushUrl: 'https://example.com/u/r.git',
        extraFetchUrls: 0,
        extraPushUrls: 0,
        promisor: false,
        customRefspec: false,
        otherSettings: 0,
      },
    ]);
    expect(git(dir, 'remote')).toBe('upstream\n');
  });

  it('classifies a config-write lock contention as git_config_write_failed', async () => {
    const dir = makeRepo();
    git(dir, 'remote', 'add', 'dirty-cache', 'https://example.com/d/r.git');
    // A stale or concurrent lock makes git's remove fail with a message that
    // echoes the name as `remote.dirty-cache` and must not be read as a
    // dirty working tree.
    // 古い（または並行する）ロックにより git の削除が失敗し、そのメッセージは名前を
    // `remote.dirty-cache` として含む。これを dirty working tree と読んではならない。
    // 【補足】削除が失敗した後も設定が残っている（中途半端に壊れていない）ことも確認している。
    fs.writeFileSync(path.join(dir, '.git', 'config.lock'), '');
    const app = appFor(createWorkspaceRegistry([trustedRuntime(dir)]));

    const response = await request(app)
      .post('/workspaces/primary/git/remote/remove')
      .send({ name: 'dirty-cache' });

    expect(response.status).toBe(409);
    expect(response.body.error).toBe('git_config_write_failed');
    expect(
      git(dir, 'config', '--local', '--get', 'remote.dirty-cache.url').trim(),
    ).toBe('https://example.com/d/r.git');
  });

  it('classifies the lock contention a tracking branch produces', async () => {
    const dir = makeRepo();
    git(dir, 'remote', 'add', 'dirty-cache', 'https://example.com/d/r.git');
    // The ordinary case — removing a remote the user has branches from:
    // git dies unsetting the branch key first, and its two-line chain
    // ends in `could not unset 'branch.` instead of `could not remove
    // config section` (probed on git 2.43).
    // ふつうのケース — ユーザーが追跡ブランチを持っているリモートの削除: git は先にブランチのキーの
    // 削除で失敗し、その 2 行の連鎖は `could not remove config section` ではなく
    // `could not unset 'branch.` で終わる（git 2.43 で確認）。
    git(dir, 'config', 'branch.main.remote', 'dirty-cache');
    git(dir, 'config', 'branch.main.merge', 'refs/heads/main');
    fs.writeFileSync(path.join(dir, '.git', 'config.lock'), '');
    const app = appFor(createWorkspaceRegistry([trustedRuntime(dir)]));

    const response = await request(app)
      .post('/workspaces/primary/git/remote/remove')
      .send({ name: 'dirty-cache' });

    expect(response.status).toBe(409);
    expect(response.body.error).toBe('git_config_write_failed');
    expect(
      git(dir, 'config', '--local', '--get', 'remote.dirty-cache.url').trim(),
    ).toBe('https://example.com/d/r.git');
    expect(
      git(dir, 'config', '--local', '--get', 'branch.main.remote').trim(),
    ).toBe('dirty-cache');
  });

  // 【補足】分類器の前の方の分岐のキーワード（'not a git repository'）と同じ名前のリモートを
  // 削除しても、404 not_a_git_repository ではなく 404 no_such_remote に分類されること。
  it('classifies removing a remote named like an earlier branch as no_such_remote', async () => {
    const dir = makeRepo();
    const app = appFor(createWorkspaceRegistry([trustedRuntime(dir)]));

    const response = await request(app)
      .post('/workspaces/primary/git/remote/remove')
      .send({ name: 'not a git repository' });

    expect(response.status).toBe(404);
    expect(response.body.error).toBe('no_such_remote');
  });

  // Removal accepts any name git itself lists (the argv is `--`-terminated),
  // so a dash-leading name is a lookup miss, not a validation refusal.
  // 削除は git 自身が一覧に出すどんな名前でも受け付ける（引数列は `--` で終端されている）ので、
  // `-` 始まりの名前は検証による拒否ではなく、見つからない（lookup miss）扱いになる。
  // 【補足】`--` 以降の引数は git がオプションとして解釈しないので、注入の心配がない。
  it('answers 404 no_such_remote when removing a dash-leading name', async () => {
    const dir = makeRepo();
    const app = appFor(createWorkspaceRegistry([trustedRuntime(dir)]));

    const response = await request(app)
      .post('/workspaces/primary/git/remote/remove')
      .send({ name: '-evil' });

    expect(response.status).toBe(404);
    expect(response.body.error).toBe('no_such_remote');
  });

  // 【補足】存在しないリモートの削除は 404 no_such_remote で、パスは応答に漏れない。
  it('answers 404 no_such_remote when removing an unknown remote', async () => {
    const dir = makeRepo();
    const app = appFor(createWorkspaceRegistry([trustedRuntime(dir)]));

    const response = await request(app)
      .post('/workspaces/primary/git/remote/remove')
      .send({ name: 'missing' });

    expect(response.status).toBe(404);
    expect(response.body.error).toBe('no_such_remote');
    expect(JSON.stringify(response.body)).not.toContain(dir);
  });

  // git echoes the user-chosen remote name in its error messages, so a name
  // colliding with an earlier classifier substring must not steer the
  // shared sendGitError into the wrong code (or, for remove, the wrong
  // status).
  // git はユーザーが選んだリモート名をエラーメッセージ中にそのまま出すので、分類器の前の方の
  // 部分文字列（ここでは "dirty"）と衝突する名前が、共有の sendGitError を誤ったエラーコード
  // （削除の場合は誤ったステータス）に誘導してはならない。
  it('classifies a duplicate add of a remote named dirty-cache as remote_already_exists', async () => {
    const dir = makeRepo();
    git(dir, 'remote', 'add', 'dirty-cache', 'https://example.com/d/r.git');
    const app = appFor(createWorkspaceRegistry([trustedRuntime(dir)]));

    const response = await request(app)
      .post('/workspaces/primary/git/remote')
      .send({ name: 'dirty-cache', url: 'https://example.com/other.git' });

    expect(response.status).toBe(409);
    expect(response.body.error).toBe('remote_already_exists');
  });

  it('classifies removing a missing remote named dirty-cache as 404 no_such_remote', async () => {
    const dir = makeRepo();
    const app = appFor(createWorkspaceRegistry([trustedRuntime(dir)]));

    const response = await request(app)
      .post('/workspaces/primary/git/remote/remove')
      .send({ name: 'dirty-cache' });

    expect(response.status).toBe(404);
    expect(response.body.error).toBe('no_such_remote');
  });

  // 【補足】Git リポジトリ外のワークスペースで一覧を取ると 404 not_a_git_repository（パスは伏せる）。
  it('answers 404 not_a_git_repository outside a repo', async () => {
    const dir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-notrepo-route-')),
    );
    tmpRoots.push(dir);
    // rev-parse walks ancestors: stop the walk at the fixture root, or a
    // TMPDIR inside a git checkout makes this "not a repo" a real one
    // (GIT_CEILING_DIRECTORIES survives gitEnv's re-scrub).
    // rev-parse は祖先ディレクトリを遡って .git を探す: フィクスチャのルートで探索を止めないと、
    // TMPDIR が git のチェックアウト内にある環境では、この「リポジトリでない」場所が本物の
    // リポジトリになってしまう（GIT_CEILING_DIRECTORIES は gitEnv の再除去後も残る）。
    const app = appFor(
      createWorkspaceRegistry([
        {
          ...trustedRuntime(dir),
          env: {
            mode: 'parent-process',
            overlayKeys: [],
            effectiveEnv: {
              ...fixtureEnv,
              GIT_CEILING_DIRECTORIES: path.dirname(dir),
            },
          },
        } as unknown as WorkspaceRuntime,
      ]),
    );

    const response = await request(app).get('/workspaces/primary/git/remotes');

    expect(response.status).toBe(404);
    expect(response.body.error).toBe('not_a_git_repository');
    expect(JSON.stringify(response.body)).not.toContain(dir);
  });

  // 【補足】ワークスペース内のサブディレクトリを ?cwd= で指定した場合は受け付け、応答の
  // workspaceCwd にもそのサブディレクトリが入る（リモートはリポジトリ単位なので同じ 1 件が見える）。
  it('honors a contained ?cwd= pointing at a subdirectory of the repo', async () => {
    const dir = makeRepo();
    git(dir, 'remote', 'add', 'origin', 'https://example.com/o/r.git');
    const sub = path.join(dir, 'packages', 'app');
    fs.mkdirSync(sub, { recursive: true });
    const app = appFor(createWorkspaceRegistry([trustedRuntime(dir)]));

    const response = await request(app).get(
      `/workspaces/primary/git/remotes?cwd=${encodeURIComponent(sub)}`,
    );

    expect(response.status).toBe(200);
    expect(response.body.remotes).toHaveLength(1);
    expect(response.body.workspaceCwd).toBe(sub);
  });
});
