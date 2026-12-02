/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import express from 'express';
import request from 'supertest';
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import {
  createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
  WorkspaceGenerationClosedError,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  autofixPrPaths,
  MAX_PUSHES,
  writeState,
  type AutofixPrState,
} from '../../commands/autofix-pr/state.js';
import {
  listAutofixPrWatches,
  registerAutofixPrWatchesRoutes,
  registerWorkspaceQualifiedAutofixPrWatchesRoutes,
} from './autofix-pr-watches.js';

// 【補足】このファイルの役割: packages/cli/src/serve/routes/autofix-pr-watches.ts のテスト。
// `qwen autofix-pr`（PR を監視して自動修正するコマンド）の監視（watch）一覧を Web Shell 向けに返す読み取り専用ルート
// （GET /autofix-pr/watches と GET /workspaces/:workspace/autofix-pr/watches）と、その中身を作る listAutofixPrWatches() を検証する。
// モックは最小限で、一時ディレクトリに本物の git リポジトリと worktree を作り、本物の状態ファイル（.qwen/tmp/autofix-pr-<n>-state.json）
// を書いてから読み取らせる。検証の柱は次の 4 つ:
// 1. `status` コマンドと同じ情報を返すが、git にしか分からない情報やデーモンに無意味な情報（thisSession 等）は含めない
// 2. git の実行は clone の worktree 一覧取得 1 回だけで、読んだファイルを一切変更しない
// 3. 未信頼ワークスペース・ランタイム世代の終了時には一覧を返さない
// 4. 読めない状態ファイルはエラーとして名前を挙げるが、他の worktree のパスなどは漏らさない

// 【補足】HEAD は PR の先頭コミット SHA の代わり（40 桁の 16 進文字列）。
const HEAD = 'a'.repeat(40);

// 【補足】ワークスペースレジストリに登録するための最小限の WorkspaceRuntime を作る。
// bridge.publishWorkspaceEvent はモックで、イベント発行の副作用を持たない。
// `as unknown as WorkspaceRuntime` は、互換性の無い型同士を一度 unknown を経由させて強制変換する TypeScript の書き方。
function runtime(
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

describe('autofix-pr watch routes', () => {
  let root: string;
  let paths: ReturnType<typeof autofixPrPaths>;
  // 【補足】root は各テストの一時 git リポジトリ（realpathSync で macOS の /private などのシンボリックリンクを解決済み）、
  // paths はそのリポジトリでの PR #7 用の監視ファイル群のパス。git() は git コマンドを同期実行して出力を返すヘルパー。
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

  // 【補足】PR #7（o/r リポジトリ）を監視中という状態ファイルの内容を作るファクトリー。
  // Partial<AutofixPrState> は全プロパティを省略可能にした型で、patch で一部だけ上書きできる（Java のビルダーに近い使い方）。
  // 既に 2 回プッシュ済みで、人の判断待ち（needsHuman）が 1 件ある状態にしている。
  const watchState = (patch: Partial<AutofixPrState> = {}): AutofixPrState => ({
    version: 1,
    sessionId: 'session-a',
    host: 'github.com',
    owner: 'o',
    repo: 'r',
    prNumber: 7,
    remote: 'origin',
    pushTarget: 'origin',
    headRefName: 'feat',
    baseRefName: 'main',
    branch: paths.branch,
    worktreePath: paths.worktreePath,
    viewer: 'me',
    prAuthor: 'me',
    lastKnownHeadSha: HEAD,
    pushedShas: [],
    handledCommentIds: [],
    postedCommentIds: [],
    pushCount: 2,
    needsHuman: [
      { sha: HEAD, at: '2026-10-26T10:00:00.000Z', text: 'Pick a name' },
    ],
    watch: { every: 2, reply: true, instructions: '', task: 'feedc0ffee12' },
    ...patch,
  });

  // 【補足】各テストの前に一時ディレクトリへ main ブランチのリポジトリを作り、空コミットを 1 つ置いてから
  // PR #7 の状態ファイルを書き込む。afterEach でディレクトリごと削除する。
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'autofix-watches-')));
    git(root, 'init', '-q', '-b', 'main');
    git(root, 'config', 'user.email', 't@example.com');
    git(root, 'config', 'user.name', 't');
    git(root, 'commit', '-q', '--allow-empty', '-m', 'base');
    paths = autofixPrPaths(root, 7);
    mkdirSync(dirname(paths.statePath), { recursive: true });
    writeState(paths.statePath, watchState());
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  // 【補足】監視一覧の正常系: 状態ファイル・チェック済みファイル・修正中（fix）ファイルから、PR 番号・URL・プッシュ回数・
  // 人の判断待ち・監視設定・修正の進行状況（fresh: 開始から間もない）などを組み立てて返すことを検証する。
  it('lists the watches of the clone from its files, as status does', async () => {
    // Work `status` would report, which the daemon does not look for.
    // `status` なら報告する（worktree 内の未コミット）作業だが、デーモンはそれを調べない。
    git(root, 'worktree', 'add', '-q', '-b', paths.branch, paths.worktreePath);
    writeFileSync(join(paths.worktreePath, 'wip.txt'), 'wip');
    writeFileSync(paths.checkedPath, '');
    writeFileSync(
      paths.fixPath,
      JSON.stringify({
        version: 1,
        attempt: '0123456789ab',
        task: 'feedc0ffee12',
        head: HEAD,
        startedAt: new Date().toISOString(),
      }),
    );
    const view = await listAutofixPrWatches(root);
    expect(view).toMatchObject({
      v: 1,
      available: true,
      now: expect.any(String),
      watches: [
        {
          pr: 7,
          repo: 'o/r',
          url: 'https://github.com/o/r/pull/7',
          pushes: 2,
          maxPushes: MAX_PUSHES,
          session: 'session-a',
          lastCheck: expect.any(String),
          needsHuman: [
            { sha: HEAD, at: '2026-10-26T10:00:00.000Z', text: 'Pick a name' },
          ],
          watch: { every: 2, task: 'feedc0ffee12' },
          fix: { attempt: '0123456789ab', fresh: true },
        },
      ],
    });
    expect(view.root).toBe(root);
    // No daemon session is the session it would name, and what only git
    // tells is not asked for.
    // デーモンのセッションが「このセッション（thisSession）」に当たることは無く、git にしか分からない情報は問い合わせない。
    // そのため、これらのキーは結果に含まれない。
    for (const key of [
      'thisSession',
      'worktreePath',
      'gitTrusted',
      'worktreeWork',
      'pushTarget',
    ]) {
      expect(view.watches[0]).not.toHaveProperty(key);
    }
    expect(view).not.toHaveProperty('unreadable');
  });

  // 【補足】リンクされた worktree やサブディレクトリから呼んでも、同じ clone の監視（PR #7）を見つけられることを検証する。
  // 環境変数 GIT_DIR を無関係なリポジトリに向けても影響されない（デーモンの環境変数が git の対象を乗っ取らない）ことも確認する。
  it("finds the clone's watches from a linked worktree and a subdirectory, whatever GIT_DIR says", async () => {
    const linked = join(root, '..', `${root.split('/').at(-1)}-linked`);
    git(root, 'worktree', 'add', '-q', '-b', 'other', linked);
    const sub = join(root, 'src', 'deep');
    mkdirSync(sub, { recursive: true });
    const elsewhere = realpathSync(mkdtempSync(join(tmpdir(), 'autofix-gd-')));
    git(elsewhere, 'init', '-q');
    vi.stubEnv('GIT_DIR', join(elsewhere, '.git'));
    try {
      for (const cwd of [linked, sub]) {
        const view = await listAutofixPrWatches(cwd);
        expect(view.watches.map((watch) => watch.pr)).toEqual([7]);
      }
    } finally {
      vi.unstubAllEnvs();
      rmSync(linked, { recursive: true, force: true });
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  // 【補足】監視の状態ファイルが（メインではなく）リンクされた worktree 側にある場合でも、メインワークスペースから一覧できる。
  it('lists a watch rooted in a linked worktree from the main workspace', async () => {
    // A daemon session in a linked worktree roots its watch there; the clone
    // listing scans every worktree, so the main workspace still lists it.
    // リンクされた worktree で動くデーモンセッションは、そこを監視の起点にする。clone 単位の一覧はすべての
    // worktree を走査するので、メインワークスペースからもその監視が一覧される。
    rmSync(paths.statePath, { force: true });
    const linked = join(root, '..', `${root.split('/').at(-1)}-linked`);
    git(root, 'worktree', 'add', '-q', '--detach', linked);
    try {
      const linkedPaths = autofixPrPaths(linked, 7);
      mkdirSync(dirname(linkedPaths.statePath), { recursive: true });
      writeState(
        linkedPaths.statePath,
        watchState({
          branch: linkedPaths.branch,
          worktreePath: linkedPaths.worktreePath,
        }),
      );
      const view = await listAutofixPrWatches(root);
      expect(view.available).toBe(true);
      expect(view.root).toBe(root);
      expect(view.watches.map((watch) => watch.pr)).toEqual([7]);
    } finally {
      git(root, 'worktree', 'remove', '--force', linked);
      rmSync(linked, { recursive: true, force: true });
    }
  });

  // 【補足】実行される git コマンドが `git -C <root> worktree list --porcelain -z` の 1 回だけであることを検証する。
  // PATH の先頭に「呼び出し引数をログに書いてから本物の git を exec する」シェルスクリプト（shim）を置き、呼び出しを記録する。
  // シェルスクリプトを使うため Windows では skipIf でスキップする。
  it.skipIf(process.platform === 'win32')(
    'runs no git command but the one that finds the clone',
    async () => {
      // Work `status` would look for in the worktree, and a gitfile it would
      // check with git.
      // `status` なら worktree 内で探す作業と、git で確認するはずの gitfile（.git ファイル）を用意しておく。
      git(
        root,
        'worktree',
        'add',
        '-q',
        '-b',
        paths.branch,
        paths.worktreePath,
      );
      writeFileSync(join(paths.worktreePath, 'wip.txt'), 'wip');
      const shim = realpathSync(mkdtempSync(join(tmpdir(), 'autofix-shim-')));
      const log = join(shim, 'calls.log');
      const real = execFileSync('sh', ['-c', 'command -v git'], {
        encoding: 'utf8',
      }).trim();
      writeFileSync(
        join(shim, 'git'),
        `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\nexec '${real}' "$@"\n`,
        { mode: 0o755 },
      );
      vi.stubEnv('PATH', `${shim}:${process.env['PATH'] ?? ''}`);
      try {
        const view = await listAutofixPrWatches(root);
        expect(view.watches.map((watch) => watch.pr)).toEqual([7]);
        const calls = readFileSync(log, 'utf8').trim().split('\n');
        expect(calls).toEqual([`-C ${root} worktree list --porcelain -z`]);
      } finally {
        vi.unstubAllEnvs();
        rmSync(shim, { recursive: true, force: true });
      }
    },
  );

  // 【補足】git リポジトリでないディレクトリでは available: false・監視なしを返す。
  // また、一覧取得が読み取り専用であること（チェック済みファイル checkedPath の更新時刻 mtime を変えない）を検証する。
  it('holds no watch outside a git repository, and changes no file it reads', async () => {
    const plain = realpathSync(mkdtempSync(join(tmpdir(), 'autofix-plain-')));
    try {
      expect(await listAutofixPrWatches(plain)).toEqual({
        v: 1,
        available: false,
        watches: [],
      });
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
    writeFileSync(paths.checkedPath, '');
    const old = new Date('2026-10-01T00:00:00.000Z');
    utimesSync(paths.checkedPath, old, old);
    await listAutofixPrWatches(root);
    expect(statSync(paths.checkedPath).mtimeMs).toBe(old.getTime());
  });

  // 【補足】壊れた状態ファイル（PR #9）があっても、読める監視（PR #7）は返しつつ、読めないものは unreadable に
  // 「cleanup 9 --force で片付けられる」という案内付きで列挙することを検証する。
  it('names a state file it cannot read, beside the watches it can', async () => {
    const other = autofixPrPaths(root, 9);
    writeFileSync(other.statePath, '{');
    const view = await listAutofixPrWatches(root);
    expect(view.watches.map((watch) => watch.pr)).toEqual([7]);
    expect(view.unreadable).toEqual([
      { pr: 9, error: expect.stringMatching(/cleanup 9 --force/) },
    ]);
  });

  // 【補足】主ワークスペース用ルート: 信頼されている間は 200（キャッシュ禁止 no-store 付き）で一覧を返し、
  // 信頼が外れたら 403 untrusted_workspace を返す。信頼状態はリクエストごとに評価される。
  it('serves the primary workspace only while it is trusted', async () => {
    let trusted = true;
    const app = express();
    registerAutofixPrWatchesRoutes(app, {
      boundWorkspace: root,
      isWorkspaceTrusted: () => trusted,
    });
    const ok = await request(app).get('/autofix-pr/watches');
    expect(ok.status).toBe(200);
    expect(ok.headers['cache-control']).toMatch(/no-store/);
    expect(ok.body.watches.map((watch: { pr: number }) => watch.pr)).toEqual([
      7,
    ]);
    trusted = false;
    const refused = await request(app).get('/autofix-pr/watches');
    expect(refused.status).toBe(403);
    expect(refused.body.code).toBe('untrusted_workspace');
  });

  // 【補足】ワークスペース ID 付きルート: 信頼済みの primary は 200、未信頼の second は 403、未知の nowhere はエラーで、
  // いずれの拒否でも watches を返さない。
  it('serves a registered workspace only when it is trusted', async () => {
    const app = express();
    registerWorkspaceQualifiedAutofixPrWatchesRoutes(app, {
      workspaceRegistry: createWorkspaceRegistry([
        runtime('primary', root, true),
        runtime('second', join(root, 'src'), false),
      ]),
    });
    const ok = await request(app).get('/workspaces/primary/autofix-pr/watches');
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ available: true, watches: [{ pr: 7 }] });
    const refused = await request(app).get(
      '/workspaces/second/autofix-pr/watches',
    );
    expect(refused.status).toBe(403);
    const unknown = await request(app).get(
      '/workspaces/nowhere/autofix-pr/watches',
    );
    // Refused before anything is read, as every qualified route refuses it.
    // ワークスペース ID 付きのルートはどれも同じように、何も読む前に拒否する。
    expect(unknown.status).toBeGreaterThanOrEqual(400);
    expect(unknown.body).not.toHaveProperty('watches');
  });

  // 【補足】git の応答を待つ間にワークスペースが削除・置き換えられた（ランタイム世代が閉じた）場合、古い一覧を返さないことを
  // 3 つの入口で検証する: listAutofixPrWatches() 直接呼び出し（例外）、主ワークスペース用ルート（503）、
  // 既に閉じた世代ガードを持つワークスペース ID 付きルート（503）。
  it('lists nothing for a workspace removed or replaced while git was asked', async () => {
    // Open as the request starts, closed by the time git answers.
    // リクエスト開始時は開いていて、git が応答する頃には閉じている（世代アサーションは 2 回目の呼び出しで例外を投げる）。
    let calls = 0;
    const closesDuringGit = () => {
      calls += 1;
      if (calls > 1) throw new WorkspaceGenerationClosedError();
    };
    await expect(listAutofixPrWatches(root, closesDuringGit)).rejects.toThrow(
      WorkspaceGenerationClosedError,
    );

    const primary = express();
    calls = 0;
    registerAutofixPrWatchesRoutes(primary, {
      boundWorkspace: root,
      captureGenerationAssertion: () => closesDuringGit,
    });
    const fromPrimary = await request(primary).get('/autofix-pr/watches');
    expect(fromPrimary.status).toBe(503);
    expect(fromPrimary.body.code).toBe('workspace_runtime_unavailable');
    expect(fromPrimary.body).not.toHaveProperty('watches');

    const closed = createWorkspaceGenerationGuard();
    closed.close();
    const qualified = express();
    registerWorkspaceQualifiedAutofixPrWatchesRoutes(qualified, {
      workspaceRegistry: createWorkspaceRegistry([
        { ...runtime('primary', root, true), generationGuard: closed },
      ]),
    });
    const fromQualified = await request(qualified).get(
      '/workspaces/primary/autofix-pr/watches',
    );
    expect(fromQualified.status).toBe(503);
    expect(fromQualified.body).not.toHaveProperty('watches');
  });

  // 【補足】別の worktree にある読めない状態ファイルのエラーから、その worktree のパスやファイル名を伏せる（redact）ことを検証する。
  // 一覧は Web Shell（ブラウザ）に返るので、ファイルシステムの内部パスを外に出さないための配慮。
  it('redacts sibling worktree paths from the unreadable errors', async () => {
    const linked = join(root, '..', `${root.split('/').at(-1)}-linked`);
    git(root, 'worktree', 'add', '-q', '--detach', linked);
    try {
      const linkedPaths = autofixPrPaths(linked, 9);
      mkdirSync(dirname(linkedPaths.statePath), { recursive: true });
      // The filename says PR 9 but the state says PR 7: unreadable.
      // ファイル名は PR 9 なのに中身は PR 7: 矛盾しているので読めない（unreadable）扱いになる。
      writeState(linkedPaths.statePath, watchState());
      const view = await listAutofixPrWatches(root);
      expect(view.unreadable?.some((u) => u.pr === 9)).toBe(true);
      const json = JSON.stringify(view);
      expect(json).not.toContain(linked);
      expect(json).not.toContain('autofix-pr-9-state.json');
    } finally {
      git(root, 'worktree', 'remove', '--force', linked);
      rmSync(linked, { recursive: true, force: true });
    }
  });
});
