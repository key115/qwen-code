/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// routes/workspace-permissions.ts の registerWorkspacePermissionsRoutes() が登録する
// 単数形ルート GET/POST /workspace/permissions（権限ルール allow/ask/deny の取得・更新）を検証するテスト。
// - 実際の express アプリに登録し、supertest で HTTP リクエストを投げて応答を確認する（サーバーは起動しない）。
// - QWEN_HOME と信頼フォルダーファイルのパスを一時ディレクトリへ向け、本物の settings.json を書いて
//   loadSettings() による読み込み・マージ結果を検証する（開発者自身の ~/.qwen を汚さないため）。
// - 書き込み（POST）は DaemonWorkspaceService.setWorkspacePermissionRules() をモックし、
//   「稼働中の ACP 子プロセスへ依頼する」経路と「子プロセスが無い（409）」経路を切り替えて確認する。
// 本番では packages/cli/src/serve/server.ts が同じ関数で本物の依存を注入して登録する。
import express from 'express';
import type { Request, Response } from 'express';
import { randomBytes } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import {
  resetHomeEnvBootstrapForTesting,
  SETTINGS_DIRECTORY_NAME,
} from '../../config/settings.js';
import {
  MAX_PERMISSION_RULES_COUNT,
  MAX_PERMISSION_RULE_LENGTH,
} from '../../config/permission-settings.js';
import {
  resetTrustedFoldersForTesting,
  TRUSTED_FOLDERS_FILENAME,
  TrustLevel,
} from '../../config/trustedFolders.js';
import { registerWorkspacePermissionsRoutes } from './workspace-permissions.js';
import type { DaemonWorkspaceService } from '../workspace-service/types.js';
import { WorkspacePermissionRulesSessionRequiredError } from '../workspace-service/types.js';

// 【補足】各テストで使う「試験台（harness）」の型。express アプリ、一時ディレクトリのパス群、
// 呼び出しを記録するモック関数（vi.fn）をまとめて持つ。
// persistSetting はルートに注入されないモックで、「設定ファイルへの直接書き込みが起きていないこと」を
// 表明するためのプレースホルダーとして使われている【推測】（現実装は常に未呼び出し）。
interface Harness {
  app: express.Application;
  scratch: string;
  workspace: string;
  home: string;
  setWorkspacePermissionRules: ReturnType<typeof vi.fn>;
  persistSetting: ReturnType<typeof vi.fn>;
}

// 【補足】テストが書き換える環境変数の元の値を退避しておき、teardown() で復元する。
const originalQwenHome = process.env['QWEN_HOME'];
const originalTrustedFoldersPath =
  process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'];

// 【補足】本番の safeBody と同等の簡易版。JSON ボディがオブジェクトでなければ空オブジェクトを返す。
function safeBody(req: Request): Record<string, unknown> {
  return req.body && typeof req.body === 'object'
    ? (req.body as Record<string, unknown>)
    : {};
}

async function writeJson(file: string, value: unknown): Promise<void> {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.writeFile(file, JSON.stringify(value, null, 2), 'utf8');
}

// 【補足】テストごとに新しい一時ディレクトリ（home / workspace）と express アプリを作る。
// 1. mkdtemp で衝突しない一時ディレクトリを作成
// 2. QWEN_HOME 等を一時ディレクトリへ向け、settings / trustedFolders のモジュール内キャッシュをリセット
// 3. setWorkspacePermissionRules のモック（既定は「稼働中セッションなし」例外を投げる）を用意
// 4. registerWorkspacePermissionsRoutes() に最小限の依存を注入してルートを登録
// mutate は認可ゲートを素通しする no-op ミドルウェア、parseAndValidateClientId は
// 'unknown-client' だけを 400 で拒否する簡易版（null を返すとルートは処理を打ち切る契約）。
// `as unknown as DaemonWorkspaceService` は必要なメソッドだけ持つオブジェクトを型変換で押し通す
// テスト用の常套手段（Java の部分モックに近い）。
async function makeHarness(opts?: {
  setWorkspacePermissionRules?: ReturnType<typeof vi.fn>;
}): Promise<Harness> {
  const scratch = await fsp.mkdtemp(
    path.join(
      os.tmpdir(),
      `qwen-permission-routes-${randomBytes(4).toString('hex')}-`,
    ),
  );
  const home = path.join(scratch, 'home');
  const workspace = path.join(scratch, 'workspace');
  await fsp.mkdir(home, { recursive: true });
  await fsp.mkdir(workspace, { recursive: true });
  process.env['QWEN_HOME'] = home;
  process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'] = path.join(
    home,
    TRUSTED_FOLDERS_FILENAME,
  );
  resetHomeEnvBootstrapForTesting();
  resetTrustedFoldersForTesting();

  const app = express();
  app.use(express.json());
  const setWorkspacePermissionRules =
    opts?.setWorkspacePermissionRules ??
    vi.fn(async () => {
      throw new WorkspacePermissionRulesSessionRequiredError();
    });
  const persistSetting = vi.fn();
  const workspaceService = {
    setWorkspacePermissionRules,
  } as unknown as DaemonWorkspaceService;

  registerWorkspacePermissionsRoutes(app, {
    boundWorkspace: workspace,
    mutate: () => (_req, _res, next) => next(),
    safeBody,
    workspace: workspaceService,
    parseAndValidateClientId: (req: Request, res: Response) => {
      const clientId = req.get('X-Qwen-Client-Id');
      if (clientId === 'unknown-client') {
        res.status(400).json({
          error: 'Unknown client id',
          code: 'invalid_client_id',
        });
        return null;
      }
      return clientId;
    },
  });

  return {
    app,
    scratch,
    workspace,
    home,
    setWorkspacePermissionRules,
    persistSetting,
  };
}

// 【補足】一時ディレクトリを削除し、環境変数とモジュール内キャッシュを元に戻す（テスト間の干渉防止）。
// 環境変数は「元々未設定なら delete」しないと、文字列 'undefined' が入ってしまう点に注意。
async function teardown(h: Harness): Promise<void> {
  await fsp.rm(h.scratch, { recursive: true, force: true });
  if (originalQwenHome === undefined) {
    delete process.env['QWEN_HOME'];
  } else {
    process.env['QWEN_HOME'] = originalQwenHome;
  }
  if (originalTrustedFoldersPath === undefined) {
    delete process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'];
  } else {
    process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'] = originalTrustedFoldersPath;
  }
  resetHomeEnvBootstrapForTesting();
  resetTrustedFoldersForTesting();
}

// 【補足】各 it の前に新しい harness を作り、後で必ず片付ける。個別のモックが必要なテストは
// 冒頭で teardown(h) してから makeHarness({...}) で作り直している。
describe('workspace permissions routes', () => {
  let h: Harness;

  beforeEach(async () => {
    h = await makeHarness();
  });

  afterEach(async () => {
    await teardown(h);
  });

  // 【補足】ユーザー設定（~/.qwen/settings.json 相当）とワークスペース設定（<workspace>/.qwen/settings.json）を
  // 両方書き、GET がスコープ別のルール・ファイルパス・マージ結果（merged）・信頼状態を返すことを検証する。
  // isWorkspaceTrusted を注入していないので信頼扱い（isTrusted: true）になり、ワークスペース設定も読まれる。
  it('GET returns scoped and merged permission rules', async () => {
    await writeJson(path.join(h.home, 'settings.json'), {
      permissions: {
        allow: ['Bash(git *)'],
        deny: ['Read(.env)'],
      },
    });
    await writeJson(
      path.join(h.workspace, SETTINGS_DIRECTORY_NAME, 'settings.json'),
      {
        permissions: {
          allow: ['Edit(src/**)'],
          ask: ['Bash(npm *)'],
        },
      },
    );

    const res = await request(h.app).get('/workspace/permissions');

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      v: 1,
      user: {
        path: path.join(h.home, 'settings.json'),
        rules: {
          allow: ['Bash(git *)'],
          ask: [],
          deny: ['Read(.env)'],
        },
      },
      workspace: {
        path: path.join(h.workspace, SETTINGS_DIRECTORY_NAME, 'settings.json'),
        rules: {
          allow: ['Edit(src/**)'],
          ask: ['Bash(npm *)'],
          deny: [],
        },
      },
      merged: {
        allow: ['Bash(git *)', 'Edit(src/**)'],
        ask: ['Bash(npm *)'],
        deny: ['Read(.env)'],
      },
      isTrusted: true,
    });
  });

  // 【補足】設定の永続化手段が無い構成でも GET（読み取り）は動くことを検証する。
  // 【推測】以前は harness に「永続化サービスなし」のオプションがあった名残で、現在は通常の harness を作り直しているだけ。
  it('GET remains available when settings persistence is unavailable', async () => {
    await teardown(h);
    h = await makeHarness();
    await writeJson(path.join(h.home, 'settings.json'), {
      permissions: {
        allow: ['Bash(git *)'],
      },
    });

    const res = await request(h.app).get('/workspace/permissions');

    expect(res.status).toBe(200);
    expect(res.body.user.rules.allow).toEqual(['Bash(git *)']);
  });

  // 【補足】稼働中の ACP 子プロセス（live）が応答を返す場合、POST はその応答をそのまま 200 で返すことを検証。
  // サービスへは「ルート名・ワークスペース cwd・変更元クライアント ID（X-Qwen-Client-Id ヘッダー）」の
  // コンテキストと、正規化済みのルール更新内容が渡る。ファイルへの直接書き込み（persistSetting）は起きない。
  it('POST can update through a live ACP child when settings persistence is unavailable', async () => {
    const acpResponse = {
      v: 1,
      user: {
        path: path.join(h.home, 'settings.json'),
        rules: { allow: ['Bash(git status)'], ask: [], deny: [] },
      },
      workspace: {
        path: path.join(h.workspace, SETTINGS_DIRECTORY_NAME, 'settings.json'),
        rules: { allow: [], ask: [], deny: [] },
      },
      merged: { allow: ['Bash(git status)'], ask: [], deny: [] },
      isTrusted: true,
    };
    const live = vi.fn(async () => acpResponse);
    await teardown(h);
    h = await makeHarness({ setWorkspacePermissionRules: live });

    const res = await request(h.app)
      .post('/workspace/permissions')
      .set('X-Qwen-Client-Id', 'client-1')
      .send({
        scope: 'user',
        ruleType: 'allow',
        rules: ['Bash(git status)'],
      });

    expect(res.status).toBe(200);
    expect(res.body).toEqual(acpResponse);
    expect(live).toHaveBeenCalledWith(
      {
        route: 'POST /workspace/permissions',
        workspaceCwd: h.workspace,
        originatorClientId: 'client-1',
      },
      {
        scope: 'user',
        ruleType: 'allow',
        rules: ['Bash(git status)'],
      },
    );
    expect(h.persistSetting).not.toHaveBeenCalled();
  });

  // 【補足】入力検証の 4 パターンを検証する:
  // scope が user/workspace 以外 → invalid_scope、ruleType が allow/ask/deny 以外 → invalid_rule_type、
  // rules が配列でない → invalid_rules、ルール文字列の括弧が閉じていない構文エラー → invalid_rules（いずれも 400）。
  it('POST rejects invalid scope ruleType rules and malformed rule syntax', async () => {
    const invalidScope = await request(h.app)
      .post('/workspace/permissions')
      .send({ scope: 'system', ruleType: 'allow', rules: [] });
    expect(invalidScope.status).toBe(400);
    expect(invalidScope.body.code).toBe('invalid_scope');

    const invalidRuleType = await request(h.app)
      .post('/workspace/permissions')
      .send({ scope: 'user', ruleType: 'maybe', rules: [] });
    expect(invalidRuleType.status).toBe(400);
    expect(invalidRuleType.body.code).toBe('invalid_rule_type');

    const invalidRules = await request(h.app)
      .post('/workspace/permissions')
      .send({ scope: 'user', ruleType: 'allow', rules: 'Bash(git *)' });
    expect(invalidRules.status).toBe(400);
    expect(invalidRules.body.code).toBe('invalid_rules');

    const malformedRule = await request(h.app)
      .post('/workspace/permissions')
      .send({ scope: 'user', ruleType: 'allow', rules: ['Bash(git *'] });
    expect(malformedRule.status).toBe(400);
    expect(malformedRule.body.code).toBe('invalid_rules');
    expect(h.persistSetting).not.toHaveBeenCalled();
  });

  // 【補足】件数上限（MAX_PERMISSION_RULES_COUNT）と 1 ルールの長さ上限（MAX_PERMISSION_RULE_LENGTH）を
  // 1 つ超えた入力が 400 になり、ACP 子プロセスへの依頼（setWorkspacePermissionRules）まで到達しないことを検証。
  // 巨大な入力でデーモンや子プロセスに負荷をかけさせないための防御。
  it('POST rejects oversized rule lists before invoking ACP', async () => {
    const tooManyRules = await request(h.app)
      .post('/workspace/permissions')
      .send({
        scope: 'user',
        ruleType: 'allow',
        rules: Array.from(
          { length: MAX_PERMISSION_RULES_COUNT + 1 },
          (_, index) => `Bash(echo ${index})`,
        ),
      });
    expect(tooManyRules.status).toBe(400);
    expect(tooManyRules.body.code).toBe('invalid_rules');

    const tooLongRule = await request(h.app)
      .post('/workspace/permissions')
      .send({
        scope: 'user',
        ruleType: 'allow',
        rules: [`Bash(${'x'.repeat(MAX_PERMISSION_RULE_LENGTH + 1)})`],
      });
    expect(tooLongRule.status).toBe(400);
    expect(tooLongRule.body.code).toBe('invalid_rules');
    expect(h.setWorkspacePermissionRules).not.toHaveBeenCalled();
  });

  // 【補足】送られたルールが正規化（前後の空白除去と重複排除）されてからサービスに渡ることを検証する。
  // ' Bash(git status) ' と 'Bash(git status)' は 1 件にまとまる。
  // 【注意: 実装との差異】テスト名は settings_changed の発行に触れているが、このテストではイベント発行を検証していない
  // （発行は ACP 子プロセス側の責務で、ここではモックしているため）。
  it('POST replaces one scoped rule list through a live ACP child and publishes settings_changed', async () => {
    const acpResponse = {
      v: 1,
      user: {
        path: path.join(h.home, 'settings.json'),
        rules: { allow: ['Bash(git status)'], ask: [], deny: [] },
      },
      workspace: {
        path: path.join(h.workspace, SETTINGS_DIRECTORY_NAME, 'settings.json'),
        rules: { allow: [], ask: [], deny: [] },
      },
      merged: { allow: ['Bash(git status)'], ask: [], deny: [] },
      isTrusted: true,
    };
    const live = vi.fn(async () => acpResponse);
    await teardown(h);
    h = await makeHarness({ setWorkspacePermissionRules: live });

    const res = await request(h.app)
      .post('/workspace/permissions')
      .set('X-Qwen-Client-Id', 'client-1')
      .send({
        scope: 'user',
        ruleType: 'allow',
        rules: [' Bash(git status) ', 'Bash(git status)'],
      });

    expect(res.status).toBe(200);
    expect(res.body).toEqual(acpResponse);
    expect(live).toHaveBeenCalledWith(
      {
        route: 'POST /workspace/permissions',
        workspaceCwd: h.workspace,
        originatorClientId: 'client-1',
      },
      {
        scope: 'user',
        ruleType: 'allow',
        rules: ['Bash(git status)'],
      },
    );
    expect(h.persistSetting).not.toHaveBeenCalled();
  });

  // 【補足】既に settings.json に保存されている構文不正なルール（'Bash(git *'）は、更新時に送り返されても
  // 拒否されずに保持されることを検証する。normalizePermissionRules() の existingRules オプションにより、
  // 既存の不正ルールが原因でユーザーが他のルールを追加できなくなる事態を防ぐ。
  it('POST preserves already-stored malformed permission rules', async () => {
    await teardown(h);
    const live = vi.fn();
    h = await makeHarness({ setWorkspacePermissionRules: live });
    const acpResponse = {
      v: 1,
      user: {
        path: path.join(h.home, 'settings.json'),
        rules: { allow: ['Bash(git *', 'Bash(git status)'], ask: [], deny: [] },
      },
      workspace: {
        path: path.join(h.workspace, SETTINGS_DIRECTORY_NAME, 'settings.json'),
        rules: { allow: [], ask: [], deny: [] },
      },
      merged: { allow: ['Bash(git *', 'Bash(git status)'], ask: [], deny: [] },
      isTrusted: true,
    };
    live.mockResolvedValueOnce(acpResponse);
    await writeJson(path.join(h.home, 'settings.json'), {
      permissions: {
        allow: ['Bash(git *'],
      },
    });

    const res = await request(h.app)
      .post('/workspace/permissions')
      .send({
        scope: 'user',
        ruleType: 'allow',
        rules: ['Bash(git *', 'Bash(git status)'],
      });

    expect(res.status).toBe(200);
    expect(live).toHaveBeenCalledWith(expect.any(Object), {
      scope: 'user',
      ruleType: 'allow',
      rules: ['Bash(git *', 'Bash(git status)'],
    });
  });

  // 【補足】上と対になるテスト。既存に無い「新しく追加される」不正ルールは 400 で拒否され、
  // ACP への依頼も行われないことを検証する。
  it('POST still rejects newly malformed permission rules', async () => {
    await writeJson(path.join(h.home, 'settings.json'), {
      permissions: {
        allow: ['Bash(git status)'],
      },
    });

    const res = await request(h.app)
      .post('/workspace/permissions')
      .send({
        scope: 'user',
        ruleType: 'allow',
        rules: ['Bash(git status)', 'Bash(git *'],
      });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_rules');
    expect(h.setWorkspacePermissionRules).not.toHaveBeenCalled();
  });

  // 【補足】既定のモックは WorkspacePermissionRulesSessionRequiredError を投げる。
  // 稼働中の ACP セッションが無いときは 409 Conflict（permission_session_required）を返し、
  // デーモンが自分でファイルに書き込む代替経路を取らないことを検証する。
  it('POST returns 409 when no ACP child is running', async () => {
    const res = await request(h.app)
      .post('/workspace/permissions')
      .send({
        scope: 'workspace',
        ruleType: 'deny',
        rules: [' Read(.env) ', 'Read(.env)', 'Bash(rm *)'],
      });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('permission_session_required');
    expect(h.setWorkspacePermissionRules).toHaveBeenCalled();
    expect(h.persistSetting).not.toHaveBeenCalled();
  });

  // 【補足】サービスが code: 'workspace_generation_closed' のエラー（ワークスペースのランタイム世代が既に閉じた）を
  // 投げた場合、sendGenerationClosedError() により 503 + Retry-After: 1（再試行可能）へ変換されることを検証する。
  // `Object.assign(new Error(...), { code })` は Error に任意プロパティを足す JS の慣用句。
  it('POST maps a closed runtime generation to retryable unavailable', async () => {
    await teardown(h);
    h = await makeHarness({
      setWorkspacePermissionRules: vi.fn(async () => {
        throw Object.assign(new Error('closed'), {
          code: 'workspace_generation_closed',
        });
      }),
    });

    const res = await request(h.app)
      .post('/workspace/permissions')
      .send({
        scope: 'user',
        ruleType: 'deny',
        rules: ['Read(.env)'],
      });

    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBe('1');
    expect(res.body.code).toBe('workspace_runtime_unavailable');
  });

  // 【補足】フォルダー信頼機能を有効にし、ワークスペースを DO_NOT_TRUST に設定した状態でも、
  // ACP 子プロセスが無ければ 409 となり、デーモンがファイルへ直接書き込まないことを検証する。
  // この harness は isWorkspaceTrusted を注入していないため、ルート側の 403（untrusted_workspace）判定には到達しない点に注意。
  it('POST does not persist untrusted workspace rules without a live ACP child', async () => {
    await writeJson(path.join(h.home, 'settings.json'), {
      security: { folderTrust: { enabled: true } },
    });
    await writeJson(path.join(h.home, TRUSTED_FOLDERS_FILENAME), {
      [h.workspace]: TrustLevel.DO_NOT_TRUST,
    });
    resetTrustedFoldersForTesting();

    const res = await request(h.app)
      .post('/workspace/permissions')
      .send({
        scope: 'workspace',
        ruleType: 'deny',
        rules: ['Read(.env)'],
      });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('permission_session_required');
    expect(h.persistSetting).not.toHaveBeenCalled();
  });
});
