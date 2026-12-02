/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile, execFileSync, spawn } from 'node:child_process';
import {
  mkdtempSync,
  mkdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import express from 'express';
import supertest from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SshWorkspaceError } from '@qwen-code/qwen-code-core/services/ssh-workspace.js';
import type { SshWorkspace } from '@qwen-code/qwen-code-core/services/ssh-workspace.js';
import { SSH_WORKSPACE_SCRIPT } from '@qwen-code/qwen-code-core/services/ssh-workspace-script.js';
import {
  createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { registerSshWorkspaceBoundary } from './ssh-workspace.js';

// 【補足】このファイルの役割: ./ssh-workspace.ts の registerSshWorkspaceBoundary() を検証するテスト。
// これは `/workspaces/:workspace/...` 配下で対象が SSH リモートワークスペースのリクエストを横取りする
// 「境界」ミドルウェアで、(1) SSH でも動くルートは通常ルートへ素通し、(2) Git の状態・差分・check-ignore は
// SSH 越しにリモートの git を実行して応答、(3) それ以外は 501 で拒否する。
// - 本物の SSH 接続はせず、SshWorkspaceClient（packages/core/src/services/ssh-workspace.ts）を偽クラスに
//   差し替える。execute は「リモート」ディレクトリ（一時ディレクトリ）でローカルの /bin/sh を実行し、
//   request はリモート側ヘルパースクリプト（SSH_WORKSPACE_SCRIPT、Python）をローカルの python3 で実行する。
//   これにより、コマンドの組み立て・クォート・出力解析は本物どおりに検証できる。
// - 素通しされたリクエストは末尾のフォールバックミドルウェアで 599（localRouteReached）を返すので、
//   「境界が処理した（200/400/501/503 など）」か「通常ルートへ渡した（599）」かを区別できる。

// 【補足】偽 SshWorkspaceClient が使うスパイ群。create はコンストラクタに渡されたワークスペース設定の記録用、
// dispose は各リクエスト後に SSH 接続が確実に破棄されること（リソースリーク防止）の確認に使う。
const ssh = vi.hoisted(() => ({
  execute: vi.fn(),
  request: vi.fn(),
  dispose: vi.fn(),
  create: vi.fn(),
}));
vi.mock(
  '@qwen-code/qwen-code-core/services/ssh-workspace.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/services/ssh-workspace.js')
      >();
    return {
      ...actual,
      SshWorkspaceClient: class {
        constructor(workspace: SshWorkspace) {
          ssh.create(workspace);
        }
        execute = ssh.execute;
        request = ssh.request;
        dispose = ssh.dispose;
      },
    };
  },
);

// 【補足】/bin/sh・シンボリックリンク・POSIX パスを前提とするため Windows ではスキップする。
describe.skipIf(process.platform === 'win32')(
  'SSH workspace boundary and Git inspection',
  () => {
    let directory: string;
    let remote: string;
    let primary: WorkspaceRuntime;
    let runtime: WorkspaceRuntime;
    let registry: ReturnType<typeof createWorkspaceRegistry>;
    let app: ReturnType<typeof express>;
    const executeFile = promisify(execFile);
    // 【補足】テストごとの準備:
    // - remote: SSH 先のリモートディレクトリに見立てたフォルダ（git リポジトリはテスト内で作る）
    // - anchor: SSH ワークスペースのローカル側の識別用パス（workspaceCwd）
    // - local: primary（通常のローカル）ワークスペース
    // - レジストリに primary と SSH ランタイムを登録し、境界ミドルウェア → プロセス全体のルート
    //   （/workspaces/registrations）→ 599 を返すフォールバック、の順で Express に組み込む。
    // - ssh.execute / ssh.request の実装を、ローカル実行で代用するものに設定する。
    beforeEach(() => {
      directory = realpathSync(mkdtempSync(join(tmpdir(), 'qwen-ssh-routes-')));
      remote = join(directory, 'remote');
      const anchor = join(directory, 'anchor');
      const local = join(directory, 'local');
      for (const dir of [remote, anchor, local]) mkdirSync(dir);
      primary = {
        workspaceId: 'primary',
        workspaceCwd: local,
        primary: true,
        trusted: true,
        routeFileSystemFactory: {},
      } as WorkspaceRuntime;
      runtime = {
        workspaceId: 'ssh-workspace',
        workspaceCwd: anchor,
        primary: false,
        trusted: true,
        generationGuard: createWorkspaceGenerationGuard(),
        routeFileSystemFactory: {
          sshWorkspace: { host: 'fixture-host', directory: remote },
        },
      } as WorkspaceRuntime;
      registry = createWorkspaceRegistry([primary, runtime]);
      app = express();
      app.use(express.json());
      registerSshWorkspaceBoundary(app, registry);
      app.get('/workspaces/registrations', (_req, res) =>
        res.json({ registrations: [] }),
      );
      app.use((_req, res) => res.status(599).json({ localRouteReached: true }));
      // 【補足】execute の代用: リモートディレクトリで `sh -c command` を実行し、終了コードを含む
      // { stdout, stderr, exitCode } を返す。execFile は非 0 終了で例外を投げるので catch で結果形式に変換する。
      ssh.execute.mockImplementation(async (command: string) => {
        try {
          const result = await executeFile('/bin/sh', ['-c', command], {
            cwd: remote,
            maxBuffer: 32 * 1024 * 1024,
          });
          return { ...result, exitCode: 0 };
        } catch (error) {
          const failure = error as Error & {
            code: number;
            stdout: string;
            stderr: string;
          };
          return {
            stdout: failure.stdout,
            stderr: failure.stderr,
            exitCode: failure.code,
          };
        }
      });
      // 【補足】request の代用: リモートヘルパースクリプトを python3 で起動し、{ root, operation, params } を
      // 標準入力に JSON で渡して、標準出力の JSON 応答（ok / result / error）を解釈する。
      // ok=false なら SshWorkspaceError として reject する（本物のクライアントと同じ失敗の形）。
      ssh.request.mockImplementation(
        (operation: string, params: Record<string, unknown>) =>
          new Promise((resolve, reject) => {
            const child = spawn('python3', ['-c', SSH_WORKSPACE_SCRIPT]);
            let stdout = '';
            let stderr = '';
            child.stdout.on('data', (chunk: Buffer) => {
              stdout += chunk.toString();
            });
            child.stderr.on('data', (chunk: Buffer) => {
              stderr += chunk.toString();
            });
            child.on('error', reject);
            child.on('close', (code) => {
              if (code !== 0) {
                reject(new Error(stderr));
                return;
              }
              const reply = JSON.parse(stdout) as {
                ok: boolean;
                result: unknown;
                error?: { code: string; message: string };
              };
              if (reply.ok) resolve(reply.result);
              else
                reject(
                  new SshWorkspaceError(
                    reply.error!.code,
                    reply.error!.message,
                  ),
                );
            });
            child.stdin.end(
              JSON.stringify({ root: remote, operation, params }),
            );
          }),
      );
    });
    afterEach(() => {
      rmSync(directory, { recursive: true, force: true });
      vi.clearAllMocks();
      vi.unstubAllEnvs();
    });

    // 【補足】リモートディレクトリで git を直接実行するテスト準備用ヘルパー。`core.hooksPath=/dev/null` で
    // 利用者環境の git フックが走らないようにしている。init() はリポジトリを作り、既定で初期コミットも作る。
    function git(...args: string[]) {
      return execFileSync(
        'git',
        ['-c', 'core.hooksPath=/dev/null', '-C', remote, ...args],
        { encoding: 'utf8' },
      );
    }
    function init(commit = true) {
      git('init', '-q');
      git('config', 'user.name', 'SSH Test');
      git('config', 'user.email', 'ssh-test@example.invalid');
      git('config', 'commit.gpgsign', 'false');
      if (commit) {
        writeFileSync(join(remote, 'tracked.txt'), 'before\n');
        git('add', '.');
        git('commit', '-qm', 'initial');
      }
    }
    const url = (suffix: string) => `/workspaces/ssh-workspace${suffix}`;

    // 【補足】check-ignore がリモートリポジトリの .gitignore で判定すること、シングルクォートや改行を含む
    // パス名もそのまま（シェル展開されず）扱えること、既に追跡済み（強制 add 済み）のファイルは無視扱いに
    // ならないことを検証する。execute 2 回 = リポジトリ判定 1 回 + check-ignore 1 回。
    // ワークスペース外を指す `../outside` は SSH 実行前に 400 で拒否される。
    it('checks ignores in the remote repository with literal pathnames', async () => {
      init();
      writeFileSync(join(remote, '.gitignore'), '*.log\n');
      writeFileSync(join(remote, 'tracked.log'), 'tracked');
      git('add', '-f', 'tracked.log');
      const files = ['tracked.log', "quoted ' name\n.log", 'source.ts'];
      const response = await supertest(app)
        .post(url('/git/check-ignore'))
        .send({ paths: files });
      expect(response.status).toBe(200);
      expect(response.body.ignoredPaths).toEqual([files[1]]);
      expect(ssh.execute).toHaveBeenCalledTimes(2);
      expect(
        (
          await supertest(app)
            .post(url('/git/check-ignore'))
            .send({ paths: ['../outside'] })
        ).status,
      ).toBe(400);
    });

    // 【補足】リモートが git リポジトリでない場合は、エラーではなく空の結果を返すことを検証する。
    it('returns no ignored paths for a remote non-Git directory', async () => {
      const response = await supertest(app)
        .post(url('/git/check-ignore'))
        .send({ paths: ['file.ts'] });
      expect(response.status).toBe(200);
      expect(response.body).toEqual({ v: 1, ignoredPaths: [] });
    });

    // 【補足】check-ignore はパスを 16 件ずつのバッチに分けて問い合わせる（コマンドライン長の制限対策）。
    // 17 件ならリポジトリ判定 1 回 + バッチ 2 回 = execute 3 回になり、17 件目も取りこぼさないことを検証する。
    it('splits remote queries at sixteen paths without dropping the remainder', async () => {
      init();
      writeFileSync(join(remote, '.gitignore'), '*.log\n');
      const paths = Array.from(
        { length: 17 },
        (_, index) => `file-${index}.log`,
      );
      const response = await supertest(app)
        .post(url('/git/check-ignore'))
        .send({ paths });
      expect(response.status).toBe(200);
      expect(response.body.ignoredPaths).toEqual(paths);
      expect(ssh.execute).toHaveBeenCalledTimes(3);
    });

    // 【補足】シンボリックリンクを経由するパス（link/file.ts）があると git check-ignore はそのパスでエラーに
    // なりうるが、そのせいで同じバッチ内の他のパスの判定結果を失わないことを検証する。
    it('retains other ignore verdicts around a remote symlink-parent path', async () => {
      init();
      writeFileSync(join(remote, '.gitignore'), '*.log\n');
      mkdirSync(join(remote, 'source'));
      symlinkSync('source', join(remote, 'link'));
      const response = await supertest(app)
        .post(url('/git/check-ignore'))
        .send({ paths: ['first.log', 'link/file.ts', 'last.log'] });
      expect(response.status).toBe(200);
      expect(response.body.ignoredPaths).toEqual(['first.log', 'last.log']);
    });

    // 【補足】リモートが git リポジトリでない場合、/git と /git/diff がローカル版 API と同じ形の
    // 「リポジトリなし」応答を返し、ローカルの git ルート（599）へは流れないことを検証する。
    // 差分はキャッシュさせない（Cache-Control: no-store）こと、SSH クライアントが正しい接続先で
    // 生成されることも確認する。
    it('returns the local API non-repository shapes without reaching a local Git route', async () => {
      const status = await supertest(app).get(url('/git'));
      expect(status.status).toBe(200);
      expect(status.body).toEqual({
        v: 2,
        workspaceCwd: runtime.workspaceCwd,
        branch: null,
      });
      const diff = await supertest(app).get(url('/git/diff'));
      expect(diff.status).toBe(200);
      expect(diff.body).toMatchObject({
        available: false,
        filesCount: 0,
        linesAdded: 0,
        linesRemoved: 0,
        files: [],
        hiddenCount: 0,
      });
      expect(diff.headers['cache-control']).toBe('no-store');
      expect(ssh.create).toHaveBeenCalledWith({
        host: 'fixture-host',
        directory: remote,
      });
    });

    // 【補足】git status の集計（ステージ済み・未ステージ・未追跡・競合・stash 数）が正しいことと、
    // リクエスト後に SSH 接続が 1 回破棄されることを検証する。
    it('counts staged, unstaged and untracked remote entries', async () => {
      init();
      writeFileSync(join(remote, 'tracked.txt'), 'after\n');
      writeFileSync(join(remote, 'staged.txt'), 'staged\n');
      git('add', 'staged.txt');
      writeFileSync(join(remote, 'untracked.txt'), 'untracked\n');
      const response = await supertest(app).get(url('/git'));
      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({
        v: 2,
        staged: 1,
        unstaged: 1,
        untracked: 1,
        conflicted: 0,
        stashCount: 0,
      });
      expect(ssh.dispose).toHaveBeenCalledOnce();
    });

    // 【補足】stash 数が実際のリモートリポジトリの stash から数えられることを検証する。
    it('counts actual remote stashes', async () => {
      init();
      writeFileSync(join(remote, 'tracked.txt'), 'stash change');
      git('add', '.');
      git('stash', 'push', '-m', 'test stash');
      const response = await supertest(app).get(url('/git'));
      expect(response.status).toBe(200);
      expect(response.body.stashCount).toBe(1);
    });

    // 【補足】bare リポジトリ（作業ツリーを持たない）では差分を出せないため、501 と所定のメッセージで
    // 拒否することを検証する。
    it('rejects a bare repository with the declared working-tree error', async () => {
      git('init', '--bare', '-q');
      const response = await supertest(app).get(url('/git'));
      expect(response.status).toBe(501);
      expect(response.body.error).toContain('requires a working tree');
    });

    // 【補足】git 実行中にワークスペースランタイムの世代（generation）が閉じられた（削除・再登録などで
    // 無効化された）場合、その結果を使って処理を続けず 503 workspace_runtime_unavailable を返し、
    // 以後の git 実行を行わず、SSH 接続を破棄することを検証する。
    it('stops after an in-flight Git result when its runtime generation closes', async () => {
      ssh.execute.mockImplementationOnce(async () => {
        runtime.generationGuard!.close();
        return { stdout: 'true\n', stderr: '', exitCode: 0 };
      });
      const response = await supertest(app).get(url('/git'));
      expect(response.status).toBe(503);
      expect(response.body.code).toBe('workspace_runtime_unavailable');
      expect(ssh.execute).toHaveBeenCalledOnce();
      expect(ssh.dispose).toHaveBeenCalledOnce();
    });

    // 【補足】セキュリティ検証: シェル特殊文字（' ; $(...)）を含むファイル名がコマンドとして解釈されず
    // リテラルとして扱われること（コマンドインジェクション防止）と、デーモンの環境変数 GIT_DIR が
    // リモートの git コマンドに引き継がれて別リポジトリを参照しないことを検証する。
    // 未追跡数が 0 なのは、`touch injected` が実行されていない（injected ファイルが作られていない）証拠。
    it('treats hostile file names literally and clears inherited Git selectors', async () => {
      init();
      const name = "file ' ; $(touch injected).txt";
      writeFileSync(join(remote, name), 'before\n');
      git('add', '--', name);
      git('commit', '-qm', 'quoted file');
      writeFileSync(join(remote, name), 'after\n');
      vi.stubEnv('GIT_DIR', join(directory, 'wrong-repository'));
      const response = await supertest(app)
        .get(url('/git/diff/file'))
        .query({ path: name });
      expect(response.status).toBe(200);
      expect(response.body.hunks[0].lines).toContain('+after');
      const status = await supertest(app).get(url('/git'));
      expect(status.body.untracked).toBe(0);
    });

    // 【補足】HTTP クライアントが切断すると、実行中のリモート git コマンドに渡した AbortSignal が中断され、
    // SSH 接続も破棄されることを検証する。started/cancelled は「実行開始」「中止検知」を待つための Deferred。
    // 切断を再現するため実サーバーを起動し、fetch を AbortController で中止している。
    it('cancels an active remote Git request when the HTTP client disconnects', async () => {
      let started!: () => void;
      let cancelled!: () => void;
      const start = new Promise<void>((resolve) => {
        started = resolve;
      });
      const cancel = new Promise<void>((resolve) => {
        cancelled = resolve;
      });
      ssh.execute.mockImplementationOnce(
        (_command, options) =>
          new Promise((_resolve, reject) => {
            options.signal.addEventListener(
              'abort',
              () => {
                cancelled();
                reject(
                  new SshWorkspaceError('cancelled', 'client disconnected'),
                );
              },
              { once: true },
            );
            started();
          }),
      );
      const server = app.listen(0, '127.0.0.1');
      const abort = new AbortController();
      try {
        await new Promise<void>((resolve) => server.once('listening', resolve));
        const address = server.address();
        if (!address || typeof address === 'string')
          throw new Error('No HTTP address');
        const response = fetch(
          `http://127.0.0.1:${address.port}${url('/git')}`,
          { signal: abort.signal },
        ).catch((error: unknown) => error);
        await start;
        abort.abort();
        await response;
        await cancel;
        expect(ssh.execute).toHaveBeenCalledOnce();
        await vi.waitFor(() => expect(ssh.dispose).toHaveBeenCalledOnce());
      } finally {
        abort.abort();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });

    // 【補足】変更ファイル数が 500 件を超える場合、件数だけ返してファイル別の詳細は省略し（hiddenCount に計上）、
    // 未追跡ファイルの行数集計（ssh.request）も行わないことを検証する（大規模リポジトリでの負荷対策）。
    it('returns counts without details above the 500-file threshold', async () => {
      init();
      for (let index = 0; index < 501; index++)
        writeFileSync(join(remote, `file-${index}.txt`), 'line\n');
      const response = await supertest(app).get(url('/git/diff'));
      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({
        available: true,
        filesCount: 501,
        files: [],
        hiddenCount: 501,
      });
      expect(ssh.request).not.toHaveBeenCalled();
    });

    // 【補足】ワークスペース自体のメタデータ取得・名前変更・削除（`/workspaces/:id` そのもの）は境界で
    // 横取りせず、本来のルート（ここでは 599）に渡すことを検証する。
    it('keeps SSH workspace metadata, rename and removal on their owning routes', async () => {
      expect((await supertest(app).get(url(''))).status).toBe(599);
      expect((await supertest(app).patch(url(''))).status).toBe(599);
      expect((await supertest(app).delete(url(''))).status).toBe(599);
      expect(ssh.execute).not.toHaveBeenCalled();
    });

    // 【補足】未追跡ファイルの追加行数は全件（60 ファイル × 2 行 = 120 行）を集計しつつ、応答の files は
    // 50 件に制限し、残り 10 件を hiddenCount に入れることを検証する。行数集計はリモートヘルパーの
    // gitUntrackedStats 操作を 1 回だけ呼んでまとめて行う。
    it('counts all untracked lines while limiting rendered rows to 50', async () => {
      init();
      for (let index = 0; index < 60; index++)
        writeFileSync(join(remote, `file-${index}.txt`), 'one\ntwo\n');
      const response = await supertest(app).get(url('/git/diff'));
      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({
        available: true,
        filesCount: 60,
        linesAdded: 120,
        linesRemoved: 0,
        hiddenCount: 10,
      });
      expect(response.body.files).toHaveLength(50);
      expect(ssh.request).toHaveBeenCalledOnce();
      expect(ssh.request).toHaveBeenCalledWith(
        'gitUntrackedStats',
        expect.objectContaining({ paths: expect.any(Array) }),
        expect.any(AbortSignal),
      );
    });

    // 【補足】バイナリファイルとシンボリックリンクはどちらもバイナリ扱いで一覧に出し、リンク先
    // （ワークスペース外の秘密ファイル）を辿って内容を読まないことを検証する（情報漏洩防止）。
    // リンクの個別差分は available: false で、応答のどこにもリンク先の内容が含まれない。
    it('handles binary files and symbolic links without following the link or failing the overview', async () => {
      init();
      writeFileSync(join(remote, 'binary'), Buffer.from([0, 1, 2]));
      symlinkSync(join(directory, 'outside-secret'), join(remote, 'link'));
      writeFileSync(
        join(directory, 'outside-secret'),
        'outside-secret-content',
      );
      const response = await supertest(app).get(url('/git/diff'));
      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({ filesCount: 2, linesAdded: 0 });
      expect(response.body.files).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: 'binary',
            isBinary: true,
            isUntracked: true,
          }),
          expect.objectContaining({
            path: 'link',
            isBinary: true,
            isUntracked: true,
          }),
        ]),
      );
      const file = await supertest(app)
        .get(url('/git/diff/file'))
        .query({ path: 'link' });
      expect(file.status).toBe(200);
      expect(file.body).toMatchObject({ available: false, hunks: [] });
      expect(JSON.stringify(response.body)).not.toContain(
        'outside-secret-content',
      );
    });

    // 【補足】巨大な未追跡ファイル（約 17MB）は全体を読まずにプレビューを打ち切り、truncated: true を返すこと、
    // 個別差分の表示行数が上限（400 行）に制限されることを検証する。
    it('marks large untracked previews as truncated without reading the whole file', async () => {
      init();
      writeFileSync(
        join(remote, 'large.txt'),
        'line\n'.repeat(450) + 'x'.repeat(17 * 1024 * 1024),
      );
      const overview = await supertest(app).get(url('/git/diff'));
      expect(overview.status).toBe(200);
      expect(overview.body.files[0]).toMatchObject({
        path: 'large.txt',
        isBinary: false,
        truncated: true,
      });
      const file = await supertest(app)
        .get(url('/git/diff/file'))
        .query({ path: 'large.txt' });
      expect(file.status).toBe(200);
      expect(file.body.truncated).toBe(true);
      expect(file.body.hunks[0].lines).toHaveLength(400);
    });

    // 【補足】まだコミットが 1 つもない（unborn）ブランチでも、ステージ済みと作業ツリーの変更を合わせた
    // 差分を出せることを検証する（HEAD が存在しないので通常の `git diff HEAD` が使えないケース）。
    it('includes staged and working changes on an unborn branch', async () => {
      init(false);
      writeFileSync(join(remote, 'new.txt'), 'staged\n');
      git('add', 'new.txt');
      writeFileSync(join(remote, 'new.txt'), 'working\nsecond\n');
      const response = await supertest(app).get(url('/git/diff'));
      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({
        filesCount: 1,
        linesAdded: 2,
        linesRemoved: 0,
      });
      const file = await supertest(app)
        .get(url('/git/diff/file'))
        .query({ path: 'new.txt' });
      expect(file.status).toBe(200);
      expect(file.body.hunks[0].lines).toEqual(['+working', '+second']);
    });

    // 【補足】削除ファイルに isDeleted が付くこと、リネーム（oldPath 指定）の個別差分では旧ファイルとの
    // 比較による差分（追加行 +five と共通行 ' two'）が得られることを検証する。
    it('marks deletions and preserves rename hunks with a literal old path', async () => {
      init();
      writeFileSync(join(remote, 'rename-old.txt'), 'one\ntwo\nthree\nfour\n');
      git('add', '.');
      git('commit', '-qm', 'add rename source');
      git('rm', 'tracked.txt');
      git('mv', 'rename-old.txt', 'rename-new.txt');
      writeFileSync(
        join(remote, 'rename-new.txt'),
        'one\ntwo\nthree\nfour\nfive\n',
      );
      const response = await supertest(app).get(url('/git/diff'));
      expect(response.status).toBe(200);
      expect(response.body.files).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ path: 'tracked.txt', isDeleted: true }),
        ]),
      );
      const file = await supertest(app)
        .get(url('/git/diff/file'))
        .query({ path: 'rename-new.txt', oldPath: 'rename-old.txt' });
      expect(file.status).toBe(200);
      expect(file.body.hunks[0].lines).toContain('+five');
      expect(file.body.hunks[0].lines).toContain(' two');
    });

    // 【補足】マージ途中（.git/MERGE_HEAD が存在）の状態では、status に operation: 'merge' を報告し、
    // 中間状態の差分は表示しない（available: false）ことを検証する。
    it('reports transient operations and hides diffs while a merge is in progress', async () => {
      init();
      writeFileSync(join(remote, '.git/MERGE_HEAD'), git('rev-parse', 'HEAD'));
      const status = await supertest(app).get(url('/git'));
      expect(status.status).toBe(200);
      expect(status.body.operation).toBe('merge');
      const diff = await supertest(app).get(url('/git/diff'));
      expect(diff.status).toBe(200);
      expect(diff.body.available).toBe(false);
    });

    // 【補足】ワークスペースを ID・`/.` 付きパス・シンボリックリンク経由のパスのどれで指定しても、
    // 正規化されて同じ SSH ワークスペースと判定され、非対応操作（git push）が 501 で拒否されることを検証する
    // （別名指定で境界をすり抜けてローカル実行されるのを防ぐ）。
    it('rejects unsupported operations through canonical and symlink workspace selectors', async () => {
      const alias = join(directory, 'alias');
      symlinkSync(runtime.workspaceCwd, alias);
      for (const selector of [
        'ssh-workspace',
        `${runtime.workspaceCwd}/.`,
        alias,
      ]) {
        const response = await supertest(app).post(
          `/workspaces/${encodeURIComponent(selector)}/git/push`,
        );
        expect(response.status).toBe(501);
        expect(response.body.code).toBe('ssh_workspace_operation_unsupported');
      }
      expect(ssh.execute).not.toHaveBeenCalled();
    });

    // 【補足】ローカル（primary）ワークスペースや、まだ登録されていないローカルパス、プロセス全体の
    // ルート（/workspaces/registrations）は境界の対象外として素通しされることを検証する。
    it('passes local workspaces and process-global registration routes through', async () => {
      expect(
        (await supertest(app).post('/workspaces/primary/git/push')).status,
      ).toBe(599);
      expect(
        (await supertest(app).get('/workspaces/registrations')).status,
      ).toBe(200);
      expect(
        (
          await supertest(app).post(
            `/workspaces/${encodeURIComponent(join(directory, 'cold-local-workspace'))}/sessions`,
          )
        ).status,
      ).toBe(599);
      expect(ssh.execute).not.toHaveBeenCalled();
    });

    // 【補足】SSH ワークスペースでも動作するルート（セッション保存・ファイル API・信頼設定・権限・
    // ランタイム制御など）は素通し（599）、ローカル実行が前提のプロジェクト系サービス（MCP、スキル、拡張、
    // ローカルでファイルを開く等）と未知の新ルートは 501 で拒否されることを網羅的に検証する。
    // 未知のルートを既定で拒否する（許可リスト方式）ことで、新ルート追加時の安全性を保つ。
    // ランタイムがドレイン（停止待ち）中でも、信頼の要求・付与は素通しされることも確認している。
    it('preserves local session storage and runtime controls while rejecting project services', async () => {
      for (const suffix of [
        '/acp',
        '/sessions',
        '/file',
        '/file/bytes',
        '/stat',
        '/list',
        '/glob',
        '/voice',
        '/sessions/search',
        '/sessions/live-state',
        '/session-info',
        '/session-groups',
        '/session/id/export',
        '/session/id/archive/export',
        '/session/id/transcript',
        '/session/id/turn-index',
        '/session/id/tool-calls',
        '/session/id/turns/prompt/hooks',
        '/trust',
        '/permissions',
        '/runtime/status',
        '/providers',
        '/tools',
      ]) {
        expect((await supertest(app).get(url(suffix))).status).toBe(599);
      }
      for (const suffix of [
        '/acp',
        '/voice',
        '/language',
        '/voice/transcribe',
        '/trust/request',
        '/trust/grant',
        '/permissions',
        '/runtime/ensure',
        '/runtime/stop',
        '/sessions/archive',
        '/sessions/unarchive',
        '/sessions/delete',
        '/session-groups',
      ]) {
        expect((await supertest(app).post(url(suffix))).status).toBe(599);
      }
      for (const suffix of [
        '/session/id/metadata',
        '/session/id/organization',
        '/session-groups/group',
      ]) {
        expect((await supertest(app).patch(url(suffix))).status).toBe(599);
      }
      expect(
        (await supertest(app).delete(url('/session-groups/group'))).status,
      ).toBe(599);
      expect((await supertest(app).delete(url('/acp'))).status).toBe(599);
      for (const suffix of [
        '/runtime/mcp',
        '/skills',
        '/extensions',
        '/local-open',
        '/permissions/new-unsafe-operation',
        '/sessions/new-unsafe-operation',
      ]) {
        expect((await supertest(app).get(url(suffix))).status).toBe(501);
      }
      registry.beginDrain(runtime);
      for (const suffix of ['/trust/request', '/trust/grant']) {
        expect((await supertest(app).post(url(suffix))).status).toBe(599);
      }
      expect(ssh.execute).not.toHaveBeenCalled();
    });

    // 【補足】フェイルクローズ（安全側に倒して拒否）の検証: 信頼されていないワークスペースは 403、
    // ドレイン中や世代が閉じたランタイムは workspace_runtime_unavailable となり、いずれも SSH を実行しない。
    it('fails closed for untrusted, draining and closed-generation SSH runtimes', async () => {
      const mutable = runtime as { trusted: boolean };
      mutable.trusted = false;
      expect((await supertest(app).get(url('/git'))).status).toBe(403);
      expect(
        (
          await supertest(app)
            .post(url('/git/check-ignore'))
            .send({ paths: ['file.ts'] })
        ).status,
      ).toBe(403);
      mutable.trusted = true;
      registry.beginDrain(runtime);
      expect((await supertest(app).get(url('/git'))).body.code).toBe(
        'workspace_runtime_unavailable',
      );
      registry.cancelDrain(runtime);
      runtime.generationGuard!.close();
      expect((await supertest(app).get(url('/git'))).body.code).toBe(
        'workspace_runtime_unavailable',
      );
      expect(ssh.execute).not.toHaveBeenCalled();
    });

    // 【補足】ワークスペース外を指すパス（相対の `..`、POSIX 絶対パス、Windows 形式の絶対パス）は 400、
    // クエリでの cwd 上書きは 501 となり、いずれも SSH を開始する前に拒否されることを検証する。
    it('rejects invalid file paths and workspace overrides before starting SSH', async () => {
      for (const file of ['../outside', '/etc/passwd', 'C:/outside']) {
        expect(
          (
            await supertest(app)
              .get(url('/git/diff/file'))
              .query({ path: file })
          ).status,
        ).toBe(400);
      }
      expect(
        (await supertest(app).get(url('/git')).query({ cwd: remote })).status,
      ).toBe(501);
      expect(ssh.execute).not.toHaveBeenCalled();
    });

    // 【補足】SSH 接続の失敗は 503 ssh_workspace_unavailable として返し、ローカルの git にフォールバックせず、
    // 再試行もせず（execute 1 回）、接続を破棄することを検証する。
    it('returns connection failures without reaching local Git or retrying', async () => {
      ssh.execute.mockRejectedValueOnce(
        new SshWorkspaceError('ssh_failed', 'connection lost'),
      );
      const response = await supertest(app).get(url('/git'));
      expect(response.status).toBe(503);
      expect(response.body).toMatchObject({
        code: 'ssh_workspace_unavailable',
        error: 'connection lost',
      });
      expect(ssh.execute).toHaveBeenCalledOnce();
      expect(ssh.dispose).toHaveBeenCalledOnce();
    });
  },
);
