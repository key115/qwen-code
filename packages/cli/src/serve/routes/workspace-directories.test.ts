/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: workspace-directories.ts の registerWorkspaceDirectoriesRoutes() が登録する
// ワークスペースの「追加ディレクトリ」（設定 context.includeDirectories）管理 API のテスト。
// - GET /workspaces/:workspace/directories … ワークスペース設定（.qwen/settings.json）から一覧を読み、絶対パスに解決して返す。
// - POST / DELETE … 追加・削除をランタイム（ACP 子プロセス）へ bridge.invokeWorkspaceCommand() で転送し、
//   返ってきた JSON-RPC エラー（data.errorKind）を HTTP ステータスとエラーコードに対応付ける。
// ワークスペースレジストリとランタイムは makeApp() 内の最小限の偽物で、本番の登録元は packages/cli/src/serve/server.ts。
import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import {
  sendBridgeError as sendBridgeErrorResponse,
  type SendBridgeError,
} from '../server/error-response.js';
import { registerWorkspaceDirectoriesRoutes } from './workspace-directories.js';

// 【補足】scratch はテストごとの一時ディレクトリ、workspace はその下のワークスペースディレクトリ（scratch/ws）。
let scratch: string;
let workspace: string;

beforeEach(async () => {
  // Canonicalize the temp root: macOS `os.tmpdir()` returns `/var/...` while
  // the route resolves entries through `realpath` (`/private/var/...`).
  // 一時ディレクトリのルートを正規化（canonicalize）しておく: macOS の `os.tmpdir()` は `/var/...` を返すが、
  // ルートは `realpath` で各エントリーを解決する（`/private/var/...`）ため、そのままだと期待値と一致しない。
  scratch = await fsp.realpath(
    await fsp.mkdtemp(path.join(os.tmpdir(), 'qwen-ws-dirs-')),
  );
  workspace = path.join(scratch, 'ws');
  await fsp.mkdir(workspace);
});

afterEach(async () => {
  await fsp.rm(scratch, { recursive: true, force: true });
});

// 【補足】テスト用アプリを作る。options で次を差し替えられる:
// - trusted: ワークスペースの信頼状態、invoke: ランタイムへのコマンド転送（bridge.invokeWorkspaceCommand）のモック。
// - runtimeEnv / envMode: ランタイムの実効環境変数（設定中の ${VAR} 展開に使われる）とその由来。
// - sshWorkspace: SSH ワークスペースであることを示す印。sendBridgeError: ブリッジ失敗時の共通エラー応答関数。
// registry は ID 'ws-1' または cwd でエントリーを引ける最小限の偽物（`as never` で型検査を回避）。
function makeApp(
  options: {
    trusted?: boolean;
    workspaceCwd?: string;
    invoke?: ReturnType<typeof vi.fn>;
    runtimeEnv?: Readonly<Record<string, string | undefined>>;
    envMode?: 'parent-process' | 'runtime-overlay';
    sshWorkspace?: { host: string; directory: string };
    sendBridgeError?: SendBridgeError;
  } = {},
) {
  const invoke = options.invoke ?? vi.fn();
  const workspaceCwd = options.workspaceCwd ?? workspace;
  const runtime = {
    workspaceCwd,
    trusted: options.trusted ?? true,
    bridge: { invokeWorkspaceCommand: invoke },
    routeFileSystemFactory: { sshWorkspace: options.sshWorkspace },
    env: {
      mode: options.envMode ?? 'runtime-overlay',
      overlayKeys: Object.keys(options.runtimeEnv ?? {}),
      effectiveEnv: options.runtimeEnv ?? process.env,
    },
  };
  const entry = {
    workspaceId: 'ws-1',
    workspaceCwd,
    state: 'active',
    current: { runtime },
    primary: true,
    removable: false,
    internal: false,
  };
  const registry = {
    getEntryByWorkspaceId: (id: string) =>
      id === 'ws-1' || id === workspaceCwd ? entry : undefined,
    getEntryByWorkspaceCwd: (cwd: string) =>
      cwd === workspaceCwd ? entry : undefined,
    listEntries: () => [entry],
  };
  const app = express();
  app.use(express.json());
  registerWorkspaceDirectoriesRoutes(app, {
    workspaceRegistry: registry as never,
    mutate: () => (_req, _res, next) => next(),
    ...(options.sendBridgeError
      ? { sendBridgeError: options.sendBridgeError as never }
      : {}),
  });
  return { app, invoke };
}

// 【補足】ワークスペース設定ファイル（.qwen/settings.json）に context.includeDirectories を書き込むヘルパー。
async function writeWorkspaceSettings(directories: string[]): Promise<void> {
  await fsp.mkdir(path.join(workspace, '.qwen'), { recursive: true });
  await fsp.writeFile(
    path.join(workspace, '.qwen', 'settings.json'),
    JSON.stringify({ context: { includeDirectories: directories } }),
  );
}

// 【補足】一覧取得（GET）のテスト群。
describe('GET /workspaces/:workspace/directories', () => {
  // 【補足】ワークスペース設定の追加ディレクトリを、プライマリディレクトリと共にバージョン付き（v: 1）の形で返すことを検証。
  it('lists the workspace-scope extra directories', async () => {
    const extra = path.join(scratch, 'extra');
    await fsp.mkdir(extra);
    await writeWorkspaceSettings([extra]);
    const { app } = makeApp();

    const res = await request(app).get('/workspaces/ws-1/directories');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      v: 1,
      primaryDirectory: workspace,
      directories: [extra],
    });
  });

  // 【補足】設定に includeDirectories が無ければ空配列を返すことを検証。
  it('returns an empty list when the key is absent', async () => {
    const { app } = makeApp();
    const res = await request(app).get('/workspaces/ws-1/directories');
    expect(res.status).toBe(200);
    expect(res.body.directories).toEqual([]);
  });

  // 【補足】設定に相対パスで保存された項目は、ワークスペースを基準に絶対パスへ解決して表示用に返すことを検証。
  it('resolves a relative persisted entry for display', async () => {
    const extra = path.join(scratch, 'extra');
    await fsp.mkdir(extra);
    await writeWorkspaceSettings([path.relative(workspace, extra)]);
    const { app } = makeApp();

    const res = await request(app).get('/workspaces/ws-1/directories');

    expect(res.status).toBe(200);
    expect(res.body.directories).toEqual([extra]);
  });

  // 【補足】設定中の ${VAR} は、デーモンのプロセス環境ではなく、選択したランタイムの実効環境（ワークスペースの .env などの
  // オーバーレイ）で展開されることを検証。
  it('resolves a variable that only the selected runtime environment defines', async () => {
    const outside = path.join(scratch, 'outside');
    await fsp.mkdir(outside);
    await writeWorkspaceSettings(['${QWEN_TEST_EXTRA_DIR}']);
    // The daemon process must not carry the variable: only the runtime
    // overlay (a workspace `.env`) defines it for the sessions.
    // デーモンのプロセスはこの変数を持っていてはならない: セッション用にそれを定義するのはランタイムの
    // オーバーレイ（ワークスペースの `.env`）だけ。
    expect(process.env['QWEN_TEST_EXTRA_DIR']).toBeUndefined();
    const { app } = makeApp({
      runtimeEnv: {
        ...process.env,
        QWEN_TEST_EXTRA_DIR: outside,
      } as NodeJS.ProcessEnv,
    });

    const res = await request(app).get('/workspaces/ws-1/directories');

    expect(res.status).toBe(200);
    expect(res.body.directories).toEqual([outside]);
  });

  // 【補足】未信頼のワークスペースは 403 untrusted_workspace で拒否することを検証。
  it('refuses an untrusted workspace', async () => {
    const { app } = makeApp({ trusted: false });
    const res = await request(app).get('/workspaces/ws-1/directories');
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('untrusted_workspace');
  });

  // 【補足】SSH ワークスペースではディレクトリ管理をサポートしないので 409 directory_management_unsupported を返すことを検証。
  it('refuses an SSH workspace', async () => {
    // Registration rewrites an `ssh://` URL to a local mirror directory, so a
    // production SSH workspace reaches this route with a plain local cwd and
    // only the runtime's own SSH marker distinguishes it.
    // 登録時に `ssh://` URL はローカルのミラーディレクトリに書き換えられるので、本番の SSH ワークスペースは
    // 普通のローカル cwd でこのルートに届き、区別できるのはランタイム自身が持つ SSH の印だけである。
    const { app } = makeApp({
      sshWorkspace: { host: 'host', directory: '/srv/ws' },
    });
    const res = await request(app).get('/workspaces/ws-1/directories');
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('directory_management_unsupported');
  });
});

// 【補足】追加（POST）のテスト群。
describe('POST /workspaces/:workspace/directories', () => {
  // 【補足】絶対パスの追加要求を { action: 'add', path } としてランタイムへ転送し、その結果を返すことを検証。
  it('forwards an absolute path to the runtime', async () => {
    const extra = path.join(scratch, 'extra');
    const invoke = vi.fn().mockResolvedValue({
      primaryDirectory: workspace,
      directories: [extra],
      changed: true,
      warnings: [],
    });
    const { app } = makeApp({ invoke });

    const res = await request(app)
      .post('/workspaces/ws-1/directories')
      .send({ path: extra });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ directories: [extra], changed: true });
    expect(invoke).toHaveBeenCalledWith(
      expect.stringContaining('workspace/directories'),
      { action: 'add', path: extra },
    );
  });

  // 【補足】相対パスの追加はランタイムに届く前に 400 invalid_path で拒否することを検証（基準ディレクトリが曖昧になるため【推測】）。
  it('rejects a relative path before reaching the runtime', async () => {
    const invoke = vi.fn();
    const { app } = makeApp({ invoke });

    const res = await request(app)
      .post('/workspaces/ws-1/directories')
      .send({ path: 'extra' });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_path');
    expect(invoke).not.toHaveBeenCalled();
  });

  // 【補足】ランタイムが返す JSON-RPC エラー（-32602 = 不正なパラメーター、errorKind: primary_directory）を 400 に対応付けることを検証
  // （プライマリディレクトリ自体は追加できない）。
  it('maps a primary-directory add to 400', async () => {
    const invoke = vi.fn().mockRejectedValue(
      Object.assign(
        new Error(
          'The primary workspace directory is already part of the workspace',
        ),
        {
          code: -32602,
          data: { errorKind: 'primary_directory' },
        },
      ),
    );
    const { app } = makeApp({ invoke });

    const res = await request(app)
      .post('/workspaces/ws-1/directories')
      .send({ path: workspace });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('primary_directory');
  });

  // 【補足】存在しないディレクトリのエラー（errorKind: directory_not_found）を 404 に対応付けることを検証。
  it('maps a missing directory to 404', async () => {
    const invoke = vi.fn().mockRejectedValue(
      Object.assign(new Error('Directory not found'), {
        code: -32002,
        data: { errorKind: 'directory_not_found' },
      }),
    );
    const { app } = makeApp({ invoke });

    const res = await request(app)
      .post('/workspaces/ws-1/directories')
      .send({ path: path.join(scratch, 'missing') });

    expect(res.status).toBe(404);
    expect(res.body.code).toBe('directory_not_found');
  });

  // 【補足】このルート固有の errorKind を持たないブリッジ失敗は、共通のエラー変換関数（sendBridgeError）に委ねることを検証。
  it('delegates unclassified bridge failures to the shared mapper', async () => {
    // A freshly opened workspace spawns its control channel on the first
    // mutation; that spawn can time out or be refused while the child starts,
    // which carries none of this route's error kinds. The shared mapper owns
    // those retryable semantics (503/504 + Retry-After), so the fallback must
    // reach it instead of collapsing into a flat 500 runtime_error.
    // 日本語
    // 開いたばかりのワークスペースは、最初の変更操作で制御チャネルを起動する。子プロセスの起動中はその起動が
    // タイムアウトしたり拒否されたりすることがあり、それはこのルートのどの errorKind にも当たらない。
    // そうした再試行可能な意味付け（503/504 + Retry-After）は共通の変換関数が担っているので、フォールバックは
    // 一律の 500 runtime_error にまとめず、そこへ届かなければならない。
    const shared = vi.fn(sendBridgeErrorResponse);
    const invoke = vi
      .fn()
      .mockRejectedValue(new Error('AcpSessionBridge spawn timed out'));
    const { app } = makeApp({ invoke, sendBridgeError: shared });

    const res = await request(app)
      .post('/workspaces/ws-1/directories')
      .send({ path: path.join(scratch, 'extra') });

    expect(shared).toHaveBeenCalledOnce();
    expect(res.status).not.toBe(200);
  });

  // 【補足】制限の厳しいサンドボックスモードのエラー（errorKind: restrictive_sandbox）を 409 に対応付けることを検証。
  it('maps restrictive sandbox to 409', async () => {
    const invoke = vi.fn().mockRejectedValue(
      Object.assign(new Error('Restrictive sandbox mode active'), {
        code: -32003,
        data: { errorKind: 'restrictive_sandbox' },
      }),
    );
    const { app } = makeApp({ invoke });

    const res = await request(app)
      .post('/workspaces/ws-1/directories')
      .send({ path: path.join(scratch, 'extra') });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('restrictive_sandbox');
  });
});

// 【補足】削除（DELETE）のテスト群。削除対象のパスはクエリ文字列 ?path= で渡す。
describe('DELETE /workspaces/:workspace/directories', () => {
  // 【補足】クエリのパスを { action: 'remove', path } としてランタイムへ転送することを検証。
  it('forwards the remove action with the query path', async () => {
    const extra = path.join(scratch, 'extra');
    const invoke = vi.fn().mockResolvedValue({
      primaryDirectory: workspace,
      directories: [],
      changed: true,
      warnings: [],
    });
    const { app } = makeApp({ invoke });

    const res = await request(app)
      .delete('/workspaces/ws-1/directories')
      .query({ path: extra });

    expect(res.status).toBe(200);
    expect(res.body.directories).toEqual([]);
    expect(invoke).toHaveBeenCalledWith(
      expect.stringContaining('workspace/directories'),
      { action: 'remove', path: extra },
    );
  });

  // 【補足】削除では相対パスもそのまま転送することを検証（設定に相対パスで保存された項目を指定して削除できるようにするため【推測】）。
  it('forwards a relative removal path', async () => {
    const invoke = vi.fn().mockResolvedValue({
      primaryDirectory: workspace,
      directories: [],
      changed: true,
      warnings: [],
    });
    const { app } = makeApp({ invoke });

    const res = await request(app)
      .delete('/workspaces/ws-1/directories')
      .query({ path: '../extra' });

    expect(res.status).toBe(200);
    expect(invoke).toHaveBeenCalledWith(
      expect.stringContaining('workspace/directories'),
      { action: 'remove', path: '../extra' },
    );
  });

  // 【補足】プライマリ（初期）ディレクトリを削除しようとしたエラー（errorKind: initial_directory）を 400 に対応付けることを検証。
  it('maps a primary-directory removal to 400', async () => {
    const invoke = vi.fn().mockRejectedValue(
      Object.assign(
        new Error('The primary workspace directory cannot be removed'),
        {
          code: -32602,
          data: { errorKind: 'initial_directory' },
        },
      ),
    );
    const { app } = makeApp({ invoke });

    const res = await request(app)
      .delete('/workspaces/ws-1/directories')
      .query({ path: workspace });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('initial_directory');
  });

  // 【補足】?path= が無い削除要求は 400 invalid_path で拒否することを検証。
  it('rejects a missing query path', async () => {
    const { app } = makeApp();
    const res = await request(app).delete('/workspaces/ws-1/directories');
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_path');
  });
});
