/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `POST /workspace/setup-github`（./workspace-setup-github.ts、CLI の
// `/setup-github` コマンドの HTTP 版）のテスト。ルート単体ではなく ../server.ts の createServeApp() で
// デーモンの Express アプリ全体を組み立てるので、認証（bearer トークン・ループバック判定）や信頼判定、
// 世代ガードといった実際のミドルウェア連携ごと検証できる。
// 本体の setupGithub()（../../services/setup-github.ts、GitHub からワークフローを取得して書き込む処理）は
// vi.mock で差し替え、各テストで「呼ばれたか・どの引数か・途中で fileOps を呼ぶとどうなるか」を制御する。
// 主な検証観点: 認可と同意、完了イベント配信、世代クローズ時の 503、未信頼・シンボリックリンクでの書き込み拒否、
// プロキシ設定の解決順（信頼前はワークスペース設定を使わない）、エラー応答からの絶対パス除去。

import { randomBytes } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createServeApp } from '../server.js';
import {
  canonicalizeWorkspace,
  createWorkspaceFileSystemFactory,
} from '../fs/index.js';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import type { BridgeEvent } from '@qwen-code/acp-bridge/eventBus';
import type { ServeOptions } from '../types.js';
import {
  resetHomeEnvBootstrapForTesting,
  SETTINGS_DIRECTORY_NAME,
} from '../../config/settings.js';
import {
  resetTrustedFoldersForTesting,
  TRUSTED_FOLDERS_FILENAME,
  TrustLevel,
} from '../../config/trustedFolders.js';

// 【補足】vi.hoisted() は vi.mock() の工場関数より先に評価される（ファイル先頭へ巻き上げられる）ため、
// モック工場から参照する値はここで作る必要がある。MockSetupGithubError は本物の SetupGithubError と同じ形
// （code・HTTP status・部分結果 partialResult）を持つ偽クラスで、ルート側のエラー変換を検証するのに使う。
const setupGithubMocks = vi.hoisted(() => {
  class MockSetupGithubError extends Error {
    readonly code: string;
    readonly status: number;
    readonly partial: boolean;
    readonly partialResult?: unknown;

    constructor(
      code: string,
      message: string,
      status: number,
      partialResult?: unknown,
    ) {
      super(message);
      this.name = 'SetupGithubError';
      this.code = code;
      this.status = status;
      this.partial = partialResult !== undefined;
      this.partialResult = partialResult;
    }
  }

  return {
    setupGithub: vi.fn(),
    SetupGithubError: MockSetupGithubError,
  };
});

// 【補足】標準エラー出力への書き込みを記録するモック（予期しないエラーのログ出力の検証用）。
const mockWriteStderrLine = vi.hoisted(() => vi.fn());

vi.mock('../../services/setup-github.js', () => ({
  setupGithub: setupGithubMocks.setupGithub,
  SetupGithubError: setupGithubMocks.SetupGithubError,
}));

vi.mock('../../utils/stdioHelpers.js', () => ({
  writeStderrLine: mockWriteStderrLine,
}));

// 【補足】デーモンの起動オプション。ループバックアドレスで待ち受ける http-bridge モードを想定する
// （supertest が直接アプリを呼ぶので、実際にポートは開かない）。
const baseOpts: ServeOptions = {
  hostname: '127.0.0.1',
  port: 4180,
  mode: 'http-bridge',
};

const originalQwenHome = process.env['QWEN_HOME'];
const originalTrustedFoldersPath =
  process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'];

interface Harness {
  workspace: string;
  scratch: string;
  bridgeEvents: BridgeEvent[];
  app: ReturnType<typeof createServeApp>;
}

// 【補足】Host ヘッダーに設定するループバックのホスト名。デーモンは Host を見てローカルからのアクセスかを判定する
// （DNS リバインディング対策を含む【推測】）ため、テストでも正しい Host を明示する。
function loopbackHost(): string {
  return `127.0.0.1:${baseOpts.port}`;
}

// 【補足】テストごとの環境を作る。手順:
// 1. 一時ディレクトリに ws（ワークスペース）と home（QWEN_HOME）を作る
// 2. QWEN_HOME と信頼済みフォルダー一覧ファイルのパスを環境変数で一時ディレクトリへ向け、キャッシュをリセットする
// 3. ワークスペース用ファイルシステム抽象（信頼状態つき）と、イベントを配列に記録する偽ブリッジを用意する
// 4. createServeApp() でデーモンのアプリ全体を組み立てる
// オプション:
// - token: bearer トークン（指定するとトークン必須になる）/ trusted: ファイルシステム側の信頼状態
// - hotReload: ワークスペース信頼のホットリロードを有効にし、WorkspaceRegistry の世代ガードが働く構成にする
// - runtimeEnv / daemonEnv: プライマリランタイムの実効環境変数と、デーモン本体の環境変数（プロキシ解決の検証用）
// - hostname: 待ち受けホスト名（ループバック以外にするとトークン無しアクセスが拒否される）
async function makeHarness(
  opts: {
    token?: string;
    trusted?: boolean;
    runtimeEnv?: Readonly<NodeJS.ProcessEnv>;
    daemonEnv?: Readonly<NodeJS.ProcessEnv>;
    hotReload?: boolean;
    hostname?: string;
  } = {},
): Promise<Harness> {
  const scratch = await fsp.mkdtemp(
    path.join(
      os.tmpdir(),
      `qwen-setup-github-route-${randomBytes(4).toString('hex')}-`,
    ),
  );
  const wsDir = path.join(scratch, 'ws');
  const home = path.join(scratch, 'home');
  await fsp.mkdir(home, { recursive: true });
  await fsp.mkdir(wsDir);
  process.env['QWEN_HOME'] = home;
  process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'] = path.join(
    home,
    TRUSTED_FOLDERS_FILENAME,
  );
  resetHomeEnvBootstrapForTesting();
  resetTrustedFoldersForTesting();
  const workspace = canonicalizeWorkspace(wsDir);
  const events: BridgeEvent[] = [];
  const bridgeEvents: BridgeEvent[] = [];
  const fsFactory = createWorkspaceFileSystemFactory({
    boundWorkspaces: [workspace],
    trusted: opts.trusted ?? true,
    emit: (event) => events.push(event),
  });
  const bridge = {
    knownClientIds: () => new Set(['client-1']),
    publishWorkspaceEvent: (event: BridgeEvent) => {
      bridgeEvents.push(event);
    },
  } as unknown as AcpSessionBridge;
  const app = createServeApp(
    {
      ...baseOpts,
      workspace,
      token: opts.token,
      hostname: opts.hostname ?? baseOpts.hostname,
    },
    undefined,
    {
      bridge,
      fsFactory,
      ...(opts.hotReload
        ? {
            workspaceTrustHotReloadAvailable: true,
            getSessionBridges: () => [bridge],
            primaryWorkspaceTrusted: true,
          }
        : {}),
      daemonEnv: opts.daemonEnv ?? {},
      ...(opts.runtimeEnv
        ? {
            primaryRuntimeEnv: {
              mode: 'runtime-overlay' as const,
              overlayKeys: Object.keys(opts.runtimeEnv),
              effectiveEnv: opts.runtimeEnv,
            },
          }
        : {}),
    },
  );
  return { workspace, scratch, bridgeEvents, app };
}

// 【補足】一時ディレクトリを削除し、変更した環境変数とキャッシュを元に戻す。
// テスト内でハーネスを作り直す場合も、先に teardown() してから makeHarness() を呼んでいる。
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

async function writeJson(file: string, value: unknown): Promise<void> {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.writeFile(file, JSON.stringify(value, null, 2), 'utf8');
}

// 【補足】setupGithub() の成功結果の見本（リリースタグ v1.2.3、ワークフロー 1 件を書き込み、.gitignore を更新）。
function setupResult() {
  return {
    kind: 'github_setup',
    workspaceCwd: '/work',
    gitRepoRoot: '/work',
    releaseTag: 'v1.2.3',
    readmeUrl:
      'https://github.com/QwenLM/qwen-code-action/blob/v1.2.3/README.md#quick-start',
    secretsUrl: 'https://github.com/owner/repo/settings/secrets/actions',
    workflows: [
      {
        sourcePath: 'qwen-dispatch/qwen-dispatch.yml',
        path: '.github/workflows/qwen-dispatch.yml',
        status: 'written',
        sizeBytes: 12,
      },
    ],
    gitignore: { path: '.gitignore', status: 'updated' },
    warnings: [],
  };
}

describe('POST /workspace/setup-github', () => {
  let h: Harness;

  // 【補足】既定ではトークン 'secret' 必須のデーモンを用意する。別構成が必要なテストは作り直す。
  beforeEach(async () => {
    setupGithubMocks.setupGithub.mockReset();
    mockWriteStderrLine.mockClear();
    h = await makeHarness({ token: 'secret' });
  });

  afterEach(async () => {
    await teardown(h);
  });

  // 【補足】トークン未設定のデーモンでも、ループバック（127.0.0.1）からのアクセスなら実行できることを検証する。
  it('runs on trusted loopback without a token', async () => {
    await teardown(h);
    h = await makeHarness();
    setupGithubMocks.setupGithub.mockResolvedValueOnce(setupResult());
    const res = await request(h.app)
      .post('/workspace/setup-github')
      .set('Host', loopbackHost())
      .send({ consent: true });

    expect(res.status).toBe(200);
    expect(res.body.releaseTag).toBe('v1.2.3');
    expect(setupGithubMocks.setupGithub).toHaveBeenCalledOnce();
  });

  // 【補足】ループバック以外（192.0.2.1 はドキュメント用 IP）で待ち受けるトークン無しのデーモンでは、
  // 401 token_required で拒否し、setupGithub を呼ばないことを検証する（リポジトリへの書き込みは強い権限が必要）。
  it('denies a non-trusted tokenless embed before setup', async () => {
    await teardown(h);
    h = await makeHarness({ hostname: '192.0.2.1' });
    const res = await request(h.app)
      .post('/workspace/setup-github')
      .send({ consent: true });

    expect(res.status).toBe(401);
    expect(res.body.code).toBe('token_required');
    expect(setupGithubMocks.setupGithub).not.toHaveBeenCalled();
  });

  // 【補足】本文に consent: true が無ければ 400 github_setup_consent_required で拒否することを検証する。
  // リポジトリにファイルを書き込む操作なので、利用者の明示的な同意を必須にしている。
  it('requires consent', async () => {
    const res = await request(h.app)
      .post('/workspace/setup-github')
      .set('Host', loopbackHost())
      .set('Authorization', 'Bearer secret')
      .send({});

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('github_setup_consent_required');
    expect(setupGithubMocks.setupGithub).not.toHaveBeenCalled();
  });

  // 【補足】正常系。結果の要約を 200 で返し、setupGithub にワークスペースを cwd / workspaceRoot として渡し、
  // github_setup_completed イベントを要求元クライアント ID（X-Qwen-Client-Id）付きで配信することを検証する。
  it('returns workflow summary and publishes github_setup_completed', async () => {
    setupGithubMocks.setupGithub.mockResolvedValueOnce(setupResult());

    const res = await request(h.app)
      .post('/workspace/setup-github')
      .set('Host', loopbackHost())
      .set('Authorization', 'Bearer secret')
      .set('X-Qwen-Client-Id', 'client-1')
      .send({ consent: true });

    expect(res.status).toBe(200);
    expect(res.body.releaseTag).toBe('v1.2.3');
    expect(setupGithubMocks.setupGithub).toHaveBeenCalledWith(
      expect.objectContaining({
        cwd: h.workspace,
        workspaceRoot: h.workspace,
      }),
    );
    expect(h.bridgeEvents).toEqual([
      expect.objectContaining({
        type: 'github_setup_completed',
        originatorClientId: 'client-1',
        data: expect.objectContaining({ releaseTag: 'v1.2.3' }),
      }),
    ]);
  });

  // 【補足】setupGithub の実行中にランタイムの世代ガードが閉じられた（ワークスペースの入れ替え等）場合、
  // 完了イベントを配信せず 503 workspace_runtime_unavailable を返すことを検証する。
  // h.app.locals['workspaceRegistry'] は server.ts がアプリに保存しているレジストリで、テストから直接ガードを閉じる。
  it('does not publish completion after the runtime generation closes', async () => {
    await teardown(h);
    h = await makeHarness({ token: 'secret', hotReload: true });
    setupGithubMocks.setupGithub.mockImplementationOnce(async () => {
      const registry = h.app.locals['workspaceRegistry'] as {
        primaryEntry: { current?: { guard: { close(): void } } };
      };
      registry.primaryEntry.current?.guard.close();
      return setupResult();
    });

    const res = await request(h.app)
      .post('/workspace/setup-github')
      .set('Host', loopbackHost())
      .set('Authorization', 'Bearer secret')
      .send({ consent: true });

    expect(res.status).toBe(503);
    expect(res.body.code).toBe('workspace_runtime_unavailable');
    expect(h.bridgeEvents).toEqual([]);
  });

  // 【補足】世代が閉じた後に fileOps.ensureWorkflowDirectory()（.github/workflows の作成）を呼ぶと、
  // ファイル操作側で世代チェックに引っかかり、再試行可能な 503 になることを検証する。
  it('returns retryable unavailable when generation closes before directory setup', async () => {
    await teardown(h);
    h = await makeHarness({ token: 'secret', hotReload: true });
    setupGithubMocks.setupGithub.mockImplementationOnce(
      async (opts: {
        workspaceRoot: string;
        fileOps: {
          ensureWorkflowDirectory(gitRepoRoot: string): Promise<void>;
        };
      }) => {
        const registry = h.app.locals['workspaceRegistry'] as {
          primaryEntry: { current?: { guard: { close(): void } } };
        };
        registry.primaryEntry.current?.guard.close();
        await opts.fileOps.ensureWorkflowDirectory(opts.workspaceRoot);
        return setupResult();
      },
    );

    const res = await request(h.app)
      .post('/workspace/setup-github')
      .set('Host', loopbackHost())
      .set('Authorization', 'Bearer secret')
      .send({ consent: true });

    expect(res.status).toBe(503);
    expect(res.body.code).toBe('workspace_runtime_unavailable');
    expect(h.bridgeEvents).toEqual([]);
  });

  // 【補足】未信頼ワークスペースでは fileOps.assertCanWrite() が失敗し、403 github_setup_untrusted_workspace を返し、
  // .github ディレクトリが作られていないことを検証する。
  // `assertCanWrite?.()` はメソッドが存在するときだけ呼ぶオプショナル呼び出し。
  it('rejects untrusted workspace before creating workflow directory', async () => {
    await teardown(h);
    h = await makeHarness({ token: 'secret', trusted: false });
    setupGithubMocks.setupGithub.mockImplementationOnce(
      async (opts: {
        fileOps: {
          assertCanWrite?(): void;
          ensureWorkflowDirectory(gitRepoRoot: string): Promise<void>;
        };
      }) => {
        opts.fileOps.assertCanWrite?.();
        return setupResult();
      },
    );

    const res = await request(h.app)
      .post('/workspace/setup-github')
      .set('Host', loopbackHost())
      .set('Authorization', 'Bearer secret')
      .send({ consent: true });

    expect(res.status).toBe(403);
    expect(res.body.code).toBe('github_setup_untrusted_workspace');
    await expect(
      fsp.access(path.join(h.workspace, '.github')),
    ).rejects.toBeDefined();
  });

  // 【補足】TOCTOU（確認と使用の間の競合）攻撃の再現。fsp.mkdir を spyOn で差し替え、.github を作ろうとした瞬間に
  // 別の場所を指すシンボリックリンクを作って EEXIST を投げさせる。ルートがこれを検出して
  // 400 github_setup_invalid_workspace で拒否する（リンク先＝ワークスペース外に書き込まない）ことを検証する。
  // finally で mockRestore() し、他テストに spy を残さない。
  it('rejects a directory that becomes a symlink before mkdir completes', async () => {
    const realMkdir = fsp.mkdir;
    const target = path.join(h.scratch, 'symlink-target');
    const githubDir = path.join(h.workspace, '.github');
    const mkdirSpy = vi
      .spyOn(fsp, 'mkdir')
      .mockImplementation(
        async (
          input: Parameters<typeof fsp.mkdir>[0],
          options?: Parameters<typeof fsp.mkdir>[1],
        ) => {
          if (String(input) === githubDir) {
            await realMkdir(target, { recursive: true });
            await fsp.symlink(target, githubDir);
            throw Object.assign(new Error('already exists'), {
              code: 'EEXIST',
            });
          }
          return realMkdir(input, options);
        },
      );
    setupGithubMocks.setupGithub.mockImplementationOnce(
      async (opts: {
        fileOps: {
          ensureWorkflowDirectory(gitRepoRoot: string): Promise<void>;
        };
      }) => {
        await opts.fileOps.ensureWorkflowDirectory(h.workspace);
        return setupResult();
      },
    );

    try {
      const res = await request(h.app)
        .post('/workspace/setup-github')
        .set('Host', loopbackHost())
        .set('Authorization', 'Bearer secret')
        .send({ consent: true });

      expect(res.status).toBe(400);
      expect(res.body.code).toBe('github_setup_invalid_workspace');
    } finally {
      mkdirSpy.mockRestore();
    }
  });

  // 【補足】リポジトリルート自体がシンボリックリンクの場合も 400 で拒否し、リンク先に .github を作らないこと、
  // エラー応答にリンク元・リンク先のパスを含めないことを検証する。
  it('rejects a symlinked repository root before creating workflow directories', async () => {
    const realRoot = path.join(h.scratch, 'real-root');
    const linkRoot = path.join(h.scratch, 'link-root');
    await fsp.mkdir(realRoot, { recursive: true });
    await fsp.symlink(realRoot, linkRoot, 'dir');
    setupGithubMocks.setupGithub.mockImplementationOnce(
      async (opts: {
        fileOps: {
          ensureWorkflowDirectory(gitRepoRoot: string): Promise<void>;
        };
      }) => {
        await opts.fileOps.ensureWorkflowDirectory(linkRoot);
        return setupResult();
      },
    );

    const res = await request(h.app)
      .post('/workspace/setup-github')
      .set('Host', loopbackHost())
      .set('Authorization', 'Bearer secret')
      .send({ consent: true });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('github_setup_invalid_workspace');
    expect(JSON.stringify(res.body)).not.toContain(linkRoot);
    expect(JSON.stringify(res.body)).not.toContain(realRoot);
    await expect(
      fsp.access(path.join(realRoot, '.github')),
    ).rejects.toBeDefined();
  });

  // 【補足】フォルダー信頼が有効で、まだ信頼されていないワークスペースでは、ワークスペースの settings.json の
  // proxy を使わずユーザー設定の proxy を使うことを検証する。未信頼リポジトリが通信を任意のプロキシへ
  // 向けられないようにするため（GitHub への通信の盗聴・改ざん防止）。
  it('does not use workspace proxy settings before trust is established', async () => {
    await writeJson(path.join(h.scratch, 'home', 'settings.json'), {
      proxy: 'http://user-proxy.example:8080',
      security: { folderTrust: { enabled: true } },
    });
    await writeJson(
      path.join(h.workspace, SETTINGS_DIRECTORY_NAME, 'settings.json'),
      {
        proxy: 'http://workspace-proxy.example:8080',
      },
    );
    setupGithubMocks.setupGithub.mockResolvedValueOnce(setupResult());

    const res = await request(h.app)
      .post('/workspace/setup-github')
      .set('Host', loopbackHost())
      .set('Authorization', 'Bearer secret')
      .send({ consent: true });

    expect(res.status).toBe(200);
    expect(setupGithubMocks.setupGithub).toHaveBeenCalledWith(
      expect.objectContaining({
        proxy: 'http://user-proxy.example:8080',
      }),
    );
  });

  // 【補足】ワークスペース設定側で folderTrust.enabled: false にしても信頼チェックを無効化できず、
  // 引き続きユーザー設定の proxy が使われることを検証する（リポジトリが自分で信頼を外す抜け道を塞ぐ）。
  it('does not let workspace settings disable fallback trust checks', async () => {
    await writeJson(path.join(h.scratch, 'home', 'settings.json'), {
      proxy: 'http://user-proxy.example:8080',
      security: { folderTrust: { enabled: true } },
    });
    await writeJson(
      path.join(h.workspace, SETTINGS_DIRECTORY_NAME, 'settings.json'),
      {
        proxy: 'http://workspace-proxy.example:8080',
        security: { folderTrust: { enabled: false } },
      },
    );
    setupGithubMocks.setupGithub.mockResolvedValueOnce(setupResult());

    const res = await request(h.app)
      .post('/workspace/setup-github')
      .set('Host', loopbackHost())
      .set('Authorization', 'Bearer secret')
      .send({ consent: true });

    expect(res.status).toBe(200);
    expect(setupGithubMocks.setupGithub).toHaveBeenCalledWith(
      expect.objectContaining({
        proxy: 'http://user-proxy.example:8080',
      }),
    );
  });

  // 【補足】信頼済みフォルダー一覧に TRUST_FOLDER で登録した後は、ワークスペース設定の proxy が優先されることを検証する。
  it('uses workspace proxy settings after trust is established', async () => {
    await writeJson(path.join(h.scratch, 'home', 'settings.json'), {
      proxy: 'http://user-proxy.example:8080',
      security: { folderTrust: { enabled: true } },
    });
    await writeJson(path.join(h.scratch, 'home', TRUSTED_FOLDERS_FILENAME), {
      [h.workspace]: TrustLevel.TRUST_FOLDER,
    });
    resetTrustedFoldersForTesting();
    await writeJson(
      path.join(h.workspace, SETTINGS_DIRECTORY_NAME, 'settings.json'),
      {
        proxy: 'http://workspace-proxy.example:8080',
      },
    );
    setupGithubMocks.setupGithub.mockResolvedValueOnce(setupResult());

    const res = await request(h.app)
      .post('/workspace/setup-github')
      .set('Host', loopbackHost())
      .set('Authorization', 'Bearer secret')
      .send({ consent: true });

    expect(res.status).toBe(200);
    expect(setupGithubMocks.setupGithub).toHaveBeenCalledWith(
      expect.objectContaining({
        proxy: 'http://workspace-proxy.example:8080',
      }),
    );
  });

  // 【補足】設定に proxy が無い場合のフォールバックとして、デーモン本体の HTTPS_PROXY ではなく、
  // そのワークスペースを所有するランタイムの実効環境変数（runtime-overlay）の HTTPS_PROXY を使うことを検証する。
  it('uses the owning runtime environment for proxy fallback', async () => {
    await teardown(h);
    h = await makeHarness({
      token: 'secret',
      runtimeEnv: { HTTPS_PROXY: 'http://runtime-proxy.example:8080' },
      daemonEnv: { HTTPS_PROXY: 'http://daemon-proxy.example:8080' },
    });
    setupGithubMocks.setupGithub.mockResolvedValueOnce(setupResult());

    const res = await request(h.app)
      .post('/workspace/setup-github')
      .set('Host', loopbackHost())
      .set('Authorization', 'Bearer secret')
      .send({ consent: true });

    expect(res.status).toBe(200);
    expect(setupGithubMocks.setupGithub).toHaveBeenCalledWith(
      expect.objectContaining({
        proxy: 'http://runtime-proxy.example:8080',
      }),
    );
  });

  // 【補足】SetupGithubError のメッセージにワークスペースの絶対パスが含まれていても、応答本文からは除去される
  // ことを検証する（サーバーのディレクトリ構成やユーザー名をクライアントへ漏らさない）。
  it('redacts setup-github filesystem paths from client errors', async () => {
    setupGithubMocks.setupGithub.mockRejectedValueOnce(
      new setupGithubMocks.SetupGithubError(
        'github_setup_invalid_workspace',
        `${h.workspace}/.github must not be a symlink.`,
        400,
      ),
    );

    const res = await request(h.app)
      .post('/workspace/setup-github')
      .set('Host', loopbackHost())
      .set('Authorization', 'Bearer secret')
      .send({ consent: true });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('github_setup_invalid_workspace');
    expect(JSON.stringify(res.body)).not.toContain(h.workspace);
  });

  // 【補足】SetupGithubError 以外の予期しない例外は、詳細を隠した汎用メッセージの 500 github_setup_failed にし、
  // 詳細は標準エラー出力（デーモンのログ）にだけ '[setup-github] unexpected error:' として出すことを検証する。
  it('uses a generic setup-github message for unexpected errors', async () => {
    setupGithubMocks.setupGithub.mockRejectedValueOnce(
      new Error(`${h.workspace}/internal dependency failed`),
    );

    const res = await request(h.app)
      .post('/workspace/setup-github')
      .set('Host', loopbackHost())
      .set('Authorization', 'Bearer secret')
      .send({ consent: true });

    expect(res.status).toBe(500);
    expect(res.body).toEqual({
      error: 'An internal error occurred during GitHub setup.',
      code: 'github_setup_failed',
      status: 500,
    });
    expect(mockWriteStderrLine).toHaveBeenCalledWith(
      expect.stringContaining('[setup-github] unexpected error:'),
    );
  });

  // 【補足】GitHub のリリース情報取得失敗（上流サービスの失敗）は、エラーが持つ status どおり 502 Bad Gateway に
  // 変換されることを検証する。
  it('maps release lookup failure to 502', async () => {
    setupGithubMocks.setupGithub.mockRejectedValueOnce(
      new setupGithubMocks.SetupGithubError(
        'github_release_lookup_failed',
        'Unable to look up release',
        502,
      ),
    );

    const res = await request(h.app)
      .post('/workspace/setup-github')
      .set('Host', loopbackHost())
      .set('Authorization', 'Bearer secret')
      .send({ consent: true });

    expect(res.status).toBe(502);
    expect(res.body.code).toBe('github_release_lookup_failed');
  });

  // 【補足】ワークフローの一部だけ書き込めた（1 件目成功、2 件目が ENOSPC: ディスク容量不足で失敗）場合、
  // 500 github_workflow_write_failed に partial: true と途中結果（result）を添えて返すこと、
  // 個々のエラーメッセージ内の絶対パスは `<workspace>` に置き換えられることを検証する。
  it('surfaces workflow write failure as partial', async () => {
    const partial = {
      ...setupResult(),
      partial: true,
      workflows: [
        {
          sourcePath: 'qwen-dispatch/qwen-dispatch.yml',
          path: '.github/workflows/qwen-dispatch.yml',
          status: 'written',
          sizeBytes: 12,
        },
        {
          sourcePath: 'qwen-assistant/qwen-invoke.yml',
          path: '.github/workflows/qwen-invoke.yml',
          status: 'failed',
          error: `ENOSPC: open ${h.workspace}/.github/workflows/qwen-invoke.yml`,
        },
      ],
    };
    setupGithubMocks.setupGithub.mockRejectedValueOnce(
      new setupGithubMocks.SetupGithubError(
        'github_workflow_write_failed',
        'Unable to write workflow',
        500,
        partial,
      ),
    );

    const res = await request(h.app)
      .post('/workspace/setup-github')
      .set('Host', loopbackHost())
      .set('Authorization', 'Bearer secret')
      .send({ consent: true });

    expect(res.status).toBe(500);
    expect(res.body.code).toBe('github_workflow_write_failed');
    expect(res.body.partial).toBe(true);
    expect(res.body.result.workflows[1]).toMatchObject({
      path: '.github/workflows/qwen-invoke.yml',
      status: 'failed',
      error: 'ENOSPC: open <workspace>/.github/workflows/qwen-invoke.yml',
    });
    expect(res.body.result.workflows[1].error).not.toContain(h.workspace);
  });
});
