/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: routes/workspace-github-prs.ts の registerWorkspaceQualifiedGitHubPrsRoutes()
// が登録する GitHub PR 関連ルートの単体テスト。
// - `GET  /workspaces/:workspace/github/prs`（PR 一覧）
// - `POST /workspaces/:workspace/github/prs/create`（PR 作成）
// - `GET  /workspaces/:workspace/github/prs/:number/files`（PR の変更ファイル一覧）
// - `GET  /workspaces/:workspace/github/default-branch`（既定ブランチ）
// 実処理は core の gh（GitHub CLI）ラッパー関数で、ここではすべてモックする。主な検証観点:
// ワークスペースの解決・信頼チェック、gh の結果種別（ok / not_a_repo / cli_unavailable / failed）の
// HTTP 応答への変換、エラーメッセージからのホストのパス情報の除去（リモートクライアントに
// ホストのディレクトリ構成を漏らさない）、同時リクエストの集約（coalescing）とキャッシュ。
import express from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createGitHubPullRequest,
  fetchGitHubPullRequests,
  fetchGitHubPullRequestFiles,
  getDefaultBranch,
  type FetchGitHubPullRequestFilesResult,
} from '@qwen-code/qwen-code-core';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import { sendBridgeError } from '../server/error-response.js';
import {
  createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
  type WorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { registerWorkspaceQualifiedGitHubPrsRoutes } from './workspace-github-prs.js';

// 【補足】core パッケージのうち gh を実行する 4 関数だけをモックに差し替え、他は実物を使う。
vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@qwen-code/qwen-code-core')>()),
  createGitHubPullRequest: vi.fn(),
  fetchGitHubPullRequests: vi.fn(),
  fetchGitHubPullRequestFiles: vi.fn(),
  getDefaultBranch: vi.fn(),
}));

// 【補足】vi.hoisted() は vi.mock() のファクトリより先に評価される値を作る（vi.mock は巻き上げられるため、
// 通常の const はファクトリ実行時点ではまだ未初期化になる）。ルートが生の gh エラーを
// サーバー側デバッグログに出したかを検証するために使う。
const mockDebugLogger = vi.hoisted(() => ({
  debug: vi.fn(),
  warn: vi.fn(),
}));
vi.mock('@qwen-code/qwen-code-core/utils/debugLogger.js', () => ({
  createDebugLogger: () => mockDebugLogger,
}));

const createGitHubPullRequestMock = vi.mocked(createGitHubPullRequest);
const fetchGitHubPullRequestsMock = vi.mocked(fetchGitHubPullRequests);
const fetchGitHubPullRequestFilesMock = vi.mocked(fetchGitHubPullRequestFiles);
const getDefaultBranchMock = vi.mocked(getDefaultBranch);

// 【補足】認可ゲート mutate を素通しにするスタブ。`as never` は型検査を通すためだけのキャスト。
const passthroughMutate = () =>
  ((_req: unknown, _res: unknown, next: () => void) => next()) as never;

// 【補足】テスト用ランタイム。effectiveEnv を渡すと、そのワークスペース固有の実効環境変数
// （例: GH_TOKEN）を持つ構成を再現する。未指定時はキー自体を含めない（デーモン本体の環境を使う扱い）。
function runtime(
  workspaceId: string,
  workspaceCwd: string,
  trusted: boolean,
  effectiveEnv?: Record<string, string | undefined>,
): WorkspaceRuntime {
  return {
    workspaceId,
    workspaceCwd,
    primary: workspaceId === 'primary',
    trusted,
    env: {
      mode: 'parent-process',
      overlayKeys: [],
      ...(effectiveEnv !== undefined ? { effectiveEnv } : {}),
    },
    bridge: { publishWorkspaceEvent: vi.fn() } as unknown as AcpSessionBridge,
  } as unknown as WorkspaceRuntime;
}

function registry(runtimes: WorkspaceRuntime[]): WorkspaceRegistry {
  return createWorkspaceRegistry(runtimes);
}

// 【補足】プライマリ 1 つだけのレジストリでルートを登録した express アプリを返す簡易ヘルパー。
// cacheTtlMs（PR 一覧キャッシュの有効期間）を上書きできる。
function mount(deps: { cacheTtlMs?: number } = {}) {
  const app = express();
  registerWorkspaceQualifiedGitHubPrsRoutes(app, {
    workspaceRegistry: registry([runtime('primary', '/work/main', true)]),
    sendBridgeError,
    mutate: passthroughMutate,
    ...deps,
  });
  return app;
}

// 【補足】テストで使う PR 一覧の 1 件分のサンプルデータ。
const PR = {
  number: 42,
  title: 'Add a thing',
  url: 'https://github.com/o/r/pull/42',
  author: 'octocat',
  headRefName: 'feat/thing',
  state: 'open' as const,
  reviewDecision: 'approved' as const,
  checks: 'passing' as const,
  updatedAt: 1_800_000_000,
};

describe('workspace GitHub PR routes', () => {
  // 【補足】モックの呼び出し履歴をテストごとにリセットする（実装の差し替えは各テストで設定する）。
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // 【補足】選択したワークスペース（secondary）の cwd で gh が呼ばれ、`{ v, workspaceCwd, available: true, pullRequests }` 形式で返ることを検証する。
  it('lists pull requests for the selected trusted workspace', async () => {
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [PR],
    });
    const app = express();
    const primary = runtime('primary', '/work/main', true);
    const secondary = runtime('secondary', '/work/secondary', true);
    registerWorkspaceQualifiedGitHubPrsRoutes(app, {
      workspaceRegistry: registry([primary, secondary]),
      sendBridgeError,
      mutate: passthroughMutate,
    });

    const response = await request(app).get('/workspaces/secondary/github/prs');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      v: 1,
      workspaceCwd: '/work/secondary',
      available: true,
      pullRequests: [PR],
    });
    expect(fetchGitHubPullRequestsMock).toHaveBeenCalledWith(
      '/work/secondary',
      undefined,
    );
  });

  // 【補足】Git リポジトリでない場合はエラーにせず available:false と空配列を 200 で返すことを検証する（UI 側で「PR 機能なし」として扱える）。
  it('returns available:false when the workspace is not a git repository', async () => {
    fetchGitHubPullRequestsMock.mockResolvedValue({ kind: 'not_a_repo' });
    const app = express();
    registerWorkspaceQualifiedGitHubPrsRoutes(app, {
      workspaceRegistry: registry([runtime('primary', '/work/main', true)]),
      sendBridgeError,
      mutate: passthroughMutate,
    });

    const response = await request(app).get('/workspaces/primary/github/prs');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      v: 1,
      workspaceCwd: '/work/main',
      available: false,
      pullRequests: [],
    });
  });

  // 【補足】未信頼ワークスペースは gh を実行する前に 403 で拒否することを検証する。
  it('rejects an untrusted workspace before calling gh', async () => {
    const app = express();
    registerWorkspaceQualifiedGitHubPrsRoutes(app, {
      workspaceRegistry: registry([
        runtime('primary', '/work/main', true),
        runtime('untrusted', '/work/untrusted', false),
      ]),
      sendBridgeError,
      mutate: passthroughMutate,
    });

    const response = await request(app).get('/workspaces/untrusted/github/prs');

    expect(response.status).toBe(403);
    expect(response.body.code).toBe('untrusted_workspace');
    expect(fetchGitHubPullRequestsMock).not.toHaveBeenCalled();
  });

  // 【補足】未知のワークスペース ID は 400 workspace_mismatch とし、プライマリにフォールバックしないことを検証する。
  it('rejects an unknown workspace before calling gh', async () => {
    const app = express();
    registerWorkspaceQualifiedGitHubPrsRoutes(app, {
      workspaceRegistry: registry([runtime('primary', '/work/main', true)]),
      sendBridgeError,
      mutate: passthroughMutate,
    });

    const response = await request(app).get('/workspaces/missing/github/prs');

    expect(response.status).toBe(400);
    expect(response.body.code).toBe('workspace_mismatch');
    expect(fetchGitHubPullRequestsMock).not.toHaveBeenCalled();
  });

  // 【補足】gh コマンドが見つからない場合は 502 github_cli_unavailable になることを検証する。
  it('maps a missing gh binary to github_cli_unavailable', async () => {
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'cli_unavailable',
    });
    const app = express();
    registerWorkspaceQualifiedGitHubPrsRoutes(app, {
      workspaceRegistry: registry([runtime('primary', '/work/main', true)]),
      sendBridgeError,
      mutate: passthroughMutate,
    });

    const response = await request(app).get('/workspaces/primary/github/prs');

    expect(response.status).toBe(502);
    expect(response.body.code).toBe('github_cli_unavailable');
  });

  // 【補足】gh 失敗時は 502 github_prs_failed とし、エラーメッセージ中のワークスペースパスを `<workspace>` に置換することを検証する。
  it('maps gh failures to github_prs_failed and sanitizes workspace paths', async () => {
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'failed',
      message: 'fatal: /work/main is not a GitHub remote',
      gitRoot: '/work/main',
    });
    const app = express();
    registerWorkspaceQualifiedGitHubPrsRoutes(app, {
      workspaceRegistry: registry([runtime('primary', '/work/main', true)]),
      sendBridgeError,
      mutate: passthroughMutate,
    });

    const response = await request(app).get('/workspaces/primary/github/prs');

    expect(response.status).toBe(502);
    expect(response.body).toMatchObject({
      error: 'fatal: <workspace> is not a GitHub remote',
      code: 'github_prs_failed',
    });
    expect(response.body.error).not.toContain('/work/main');
  });

  // 【補足】spawn 失敗メッセージに含まれる gh の絶対パスが `<path>` に置換されることを検証する。
  it('sweeps an absolute gh binary path out of a spawn failure', async () => {
    // The resolver can hand the child an absolute install path; Node embeds
    // it in the spawn error, and this body is what remote clients read. Only
    // a fail-closed absolute-path sweep keeps the host layout out.
    // リゾルバーは子プロセスに絶対パスのインストール先を渡すことがあり、Node はそれを spawn エラーに埋め込む。
    // この本文はリモートクライアントが読むものなので、安全側に倒した（fail-closed）絶対パスの一掃だけが
    // ホストのディレクトリ構成の漏洩を防げる。
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'failed',
      message: 'spawn /Users/alice/.local/bin/gh EACCES',
      gitRoot: '/work/main',
    });
    const app = express();
    registerWorkspaceQualifiedGitHubPrsRoutes(app, {
      workspaceRegistry: registry([runtime('primary', '/work/main', true)]),
      sendBridgeError,
      mutate: passthroughMutate,
    });

    const response = await request(app).get('/workspaces/primary/github/prs');

    expect(response.status).toBe(502);
    expect(response.body.code).toBe('github_prs_failed');
    expect(response.body.error).toBe('spawn <path> EACCES');
    expect(response.body.error).not.toContain('/Users/alice');
  });

  // 【補足】空白を含む gh のパスでも、結果の binary フィールドの値で丸ごと置換されることを検証する。
  it('redacts the resolved fallback binary even when its path has spaces', async () => {
    // A whitespace-bounded token sweep cannot own `/Users/John Smith/...`; the
    // producer's exact value is the only thing that can.
    // 空白区切りのトークン単位の一掃では `/Users/John Smith/...` を丸ごと扱えない。
    // それができるのは生成元（producer）が持つ正確な値だけである。
    const binary = '/Users/John Smith/.local/bin/gh';
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'failed',
      message: `spawn ${binary} EACCES`,
      gitRoot: '/work/main',
      binary,
    });
    const app = mount();

    const response = await request(app).get('/workspaces/primary/github/prs');

    expect(response.status).toBe(502);
    expect(response.body.error).toBe('spawn <path> EACCES');
    expect(response.body.error).not.toContain('Smith');
    expect(response.body.error).not.toContain('.local');
  });

  // 【補足】`=` やバッククォートの直後に連結されたパスも置換対象になることを検証する。
  it('sweeps paths glued after = and a backtick', async () => {
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'failed',
      message:
        'open=/Users/alice/.config/gh/hosts.yml; see `/Users/alice/.ssh/config`',
      gitRoot: '/work/main',
    });
    const app = mount();

    const response = await request(app).get('/workspaces/primary/github/prs');

    expect(response.status).toBe(502);
    expect(response.body.error).not.toContain('/Users/alice');
    expect(response.body.error).toContain('<path>');
  });

  // 【補足】Windows 形式（`C:\...` のドライブレター、`\\host\share` の UNC パス）も置換されることを検証する。
  it('sweeps drive-letter and UNC paths', async () => {
    // gh's own stderr is the producer here; the Windows shapes the sweep
    // names must not survive on a Windows daemon host.
    // ここでの生成元は gh 自身の stderr。Windows 上のデーモンホストでは、一掃処理が対象とする
    // Windows 形式のパスが残ってはならない。
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'failed',
      message:
        'could not open C:\\Users\\alice\\hosts.yml; spawn \\\\host\\share\\gh EACCES',
      gitRoot: '/work/main',
    });
    const app = mount();

    const response = await request(app).get('/workspaces/primary/github/prs');

    expect(response.status).toBe(502);
    expect(response.body.error).not.toContain('alice');
    expect(response.body.error).not.toContain('share');
    expect(response.body.error).toContain('<path>');
  });

  // 【補足】PR 作成ルートでも spawn 失敗のパスが置換されることを検証する。
  it('sweeps an absolute path out of a PR create spawn failure', async () => {
    createGitHubPullRequestMock.mockResolvedValue({
      kind: 'failed',
      message: 'spawn /Users/alice/.local/bin/gh EACCES',
      gitRoot: '/work/main',
    });
    const app = express();
    app.use(express.json());
    registerWorkspaceQualifiedGitHubPrsRoutes(app, {
      workspaceRegistry: registry([runtime('primary', '/work/main', true)]),
      sendBridgeError,
      mutate: passthroughMutate,
    });

    const response = await request(app)
      .post('/workspaces/primary/github/prs/create')
      .send({ title: 'Add a thing' });

    expect(response.status).toBe(502);
    expect(response.body.error).toBe('spawn <path> EACCES');
    expect(response.body.error).not.toContain('/Users/alice');
  });

  // 【補足】応答本文はパスを伏せる一方、デバッグログには生のメッセージを残す（運用者が原因調査できる）ことを検証する。
  it('logs the raw gh failure server-side while redacting the body', async () => {
    const raw = 'spawn /Users/alice/.local/bin/gh EACCES';
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'failed',
      message: raw,
      gitRoot: '/work/main',
    });
    const app = mount();

    const response = await request(app).get('/workspaces/primary/github/prs');

    expect(mockDebugLogger.debug).toHaveBeenCalledWith(
      'GitHub PR list failed',
      {
        workspaceCwd: '/work/main',
        gitRoot: '/work/main',
        message: raw,
      },
    );
    expect(response.body.error).not.toContain('/Users/alice');
  });

  // 【補足】表示上限（512 文字）をまたぐ位置にあるパスも、切り詰めの前に置換されることを検証する（先に切ると途中までのパスが残る）。
  it('sanitizes a path straddling the display cap before truncating', async () => {
    const gitRoot = '/work/main';
    // Place the git root across the 512-char display boundary; the route must
    // redact it before truncating, not cut it off mid-token.
    // Git ルートを 512 文字の表示境界をまたぐ位置に置く。ルートはトークンの途中で切るのではなく、
    // 切り詰める前に伏せ字にしなければならない。
    const message = 'e'.repeat(505) + gitRoot + ' denied';
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'failed',
      message,
      gitRoot,
    });
    const app = express();
    registerWorkspaceQualifiedGitHubPrsRoutes(app, {
      workspaceRegistry: registry([runtime('primary', '/work/main', true)]),
      sendBridgeError,
      mutate: passthroughMutate,
    });

    const response = await request(app).get('/workspaces/primary/github/prs');

    expect(response.status).toBe(502);
    expect(response.body.code).toBe('github_prs_failed');
    expect(response.body.error).not.toContain(gitRoot);
    expect(response.body.error.length).toBeLessThanOrEqual(512);
  });

  // 【補足】ワークスペース cwd の親にある Git ルートのパスも置換されることを検証する。
  it('sanitizes the git root (not just the workspace cwd) on PR create failure', async () => {
    // gh runs at the git root, which may be a parent of the workspace cwd; a
    // failure message can embed that root, so it must be redacted too.
    // gh は Git ルートで実行され、そのルートはワークスペース cwd の親であることがある。失敗メッセージに
    // そのルートが埋め込まれうるので、それも伏せ字にしなければならない。
    createGitHubPullRequestMock.mockResolvedValue({
      kind: 'failed',
      message: 'fatal: /work is not a GitHub remote',
      gitRoot: '/work',
    });
    const app = express();
    app.use(express.json());
    registerWorkspaceQualifiedGitHubPrsRoutes(app, {
      workspaceRegistry: registry([runtime('primary', '/work/main', true)]),
      sendBridgeError,
      mutate: passthroughMutate,
    });

    const response = await request(app)
      .post('/workspaces/primary/github/prs/create')
      .send({ title: 'Add a thing' });

    expect(response.status).toBe(502);
    expect(response.body).toMatchObject({
      error: 'fatal: <workspace> is not a GitHub remote',
      code: 'github_pr_create_failed',
    });
    expect(response.body.error).not.toContain('/work');
  });

  // 【補足】PR 作成で Git リポジトリでない場合は 404 not_a_git_repository になることを検証する。
  it('maps a not-a-repo result to 404 on PR create', async () => {
    createGitHubPullRequestMock.mockResolvedValue({ kind: 'not_a_repo' });
    const app = express();
    app.use(express.json());
    registerWorkspaceQualifiedGitHubPrsRoutes(app, {
      workspaceRegistry: registry([runtime('primary', '/work/main', true)]),
      sendBridgeError,
      mutate: passthroughMutate,
    });

    const response = await request(app)
      .post('/workspaces/primary/github/prs/create')
      .send({ title: 'Add a thing' });

    expect(response.status).toBe(404);
    expect(response.body).toEqual({ error: 'not_a_git_repository' });
  });

  // 【補足】PR 作成で gh が無い場合も 502 github_cli_unavailable になることを検証する。
  it('maps a missing gh binary to 502 on PR create', async () => {
    createGitHubPullRequestMock.mockResolvedValue({
      kind: 'cli_unavailable',
    });
    const app = express();
    app.use(express.json());
    registerWorkspaceQualifiedGitHubPrsRoutes(app, {
      workspaceRegistry: registry([runtime('primary', '/work/main', true)]),
      sendBridgeError,
      mutate: passthroughMutate,
    });

    const response = await request(app)
      .post('/workspaces/primary/github/prs/create')
      .send({ title: 'Add a thing' });

    expect(response.status).toBe(502);
    expect(response.body.code).toBe('github_cli_unavailable');
  });

  // 【補足】core 関数が想定外の例外を投げた場合は sendBridgeError（汎用エラー変換）に任せて 500 になることを検証する。
  it('falls back to the bridge error mapper on unexpected throws', async () => {
    fetchGitHubPullRequestsMock.mockRejectedValue(new Error('boom'));
    const app = express();
    registerWorkspaceQualifiedGitHubPrsRoutes(app, {
      workspaceRegistry: registry([runtime('primary', '/work/main', true)]),
      sendBridgeError,
      mutate: passthroughMutate,
    });

    const response = await request(app).get('/workspaces/primary/github/prs');

    expect(response.status).toBe(500);
    expect(response.body.error).toBe('boom');
  });

  // 【補足】世代が閉じたランタイムでは default-branch ルートが 503 workspace_runtime_unavailable を返すことを検証する。
  it('returns runtime-unavailable on default-branch when the generation is closed', async () => {
    const generationGuard = createWorkspaceGenerationGuard();
    generationGuard.close();
    const guarded = {
      ...runtime('primary', '/work/main', true),
      generationGuard,
    };
    const app = express();
    registerWorkspaceQualifiedGitHubPrsRoutes(app, {
      workspaceRegistry: registry([guarded]),
      sendBridgeError,
      mutate: passthroughMutate,
    });

    const response = await request(app).get(
      '/workspaces/primary/github/default-branch',
    );

    expect(response.status).toBe(503);
    expect(response.body.code).toBe('workspace_runtime_unavailable');
  });

  // 【補足】PR 作成成功時に 201 と url / number を返し、ボディの title 等が core 関数に渡ることを検証する。
  it('creates a pull request and returns 201 with url and number', async () => {
    createGitHubPullRequestMock.mockResolvedValue({
      kind: 'ok',
      url: 'https://github.com/o/r/pull/43',
      number: 43,
    });
    const app = express();
    app.use(express.json());
    registerWorkspaceQualifiedGitHubPrsRoutes(app, {
      workspaceRegistry: registry([runtime('primary', '/work/main', true)]),
      sendBridgeError,
      mutate: passthroughMutate,
    });

    const response = await request(app)
      .post('/workspaces/primary/github/prs/create')
      .send({ title: 'Add a thing' });

    expect(response.status).toBe(201);
    expect(response.body).toEqual({
      url: 'https://github.com/o/r/pull/43',
      number: 43,
    });
    expect(createGitHubPullRequestMock).toHaveBeenCalledWith(
      '/work/main',
      {
        title: 'Add a thing',
        body: undefined,
        base: undefined,
        head: undefined,
      },
      undefined,
    );
  });

  // 【補足】既定ブランチ（例: origin/main）を返すことを検証する。
  it('returns the default branch for a trusted workspace', async () => {
    getDefaultBranchMock.mockResolvedValue('origin/main');
    const app = express();
    registerWorkspaceQualifiedGitHubPrsRoutes(app, {
      workspaceRegistry: registry([runtime('primary', '/work/main', true)]),
      sendBridgeError,
      mutate: passthroughMutate,
    });

    const response = await request(app).get(
      '/workspaces/primary/github/default-branch',
    );

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ branch: 'origin/main' });
    expect(getDefaultBranchMock).toHaveBeenCalledWith('/work/main', undefined);
  });

  // 【補足】既定ブランチが判定できない（null）場合は origin/main を返すことを検証する。
  it('falls back to origin/main when getDefaultBranch returns null', async () => {
    getDefaultBranchMock.mockResolvedValue(null);
    const app = express();
    registerWorkspaceQualifiedGitHubPrsRoutes(app, {
      workspaceRegistry: registry([runtime('primary', '/work/main', true)]),
      sendBridgeError,
      mutate: passthroughMutate,
    });

    const response = await request(app).get(
      '/workspaces/primary/github/default-branch',
    );

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ branch: 'origin/main' });
  });

  // 【補足】PR の変更ファイル一覧と規模（追加・削除行数、headSha）を返し、Cache-Control: no-store が付くことを検証する。
  it('returns a PR file list and scale for a trusted workspace', async () => {
    fetchGitHubPullRequestFilesMock.mockResolvedValue({
      kind: 'ok',
      files: {
        files: [{ path: 'src/a.ts', additions: 10, deletions: 2 }],
        hiddenCount: 0,
        additions: 10,
        deletions: 2,
        headSha: 'abc1234',
      },
    });
    const app = mount();

    const response = await request(app).get(
      '/workspaces/primary/github/prs/42/files',
    );

    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toContain('no-store');
    expect(response.body).toEqual({
      v: 1,
      workspaceCwd: '/work/main',
      available: true,
      files: [{ path: 'src/a.ts', additions: 10, deletions: 2 }],
      hiddenCount: 0,
      additions: 10,
      deletions: 2,
      headSha: 'abc1234',
    });
    expect(fetchGitHubPullRequestFilesMock).toHaveBeenCalledWith(
      '/work/main',
      42,
      undefined,
      undefined,
    );
  });

  // 【補足】同時リクエストの集約キーに cwd が含まれることを検証する。gates 配列に resolve 関数を溜めて gh 呼び出しを保留させ、2 件とも別々に呼ばれたことを確認してから順に解決する。
  it('keeps concurrent same-number requests in different workspaces separate', async () => {
    // The coalescing key's cwd component: the same PR number in two
    // workspaces is two different probes and two different gh calls.
    // 集約キーの cwd 成分: 2 つのワークスペースにある同じ PR 番号は、別々の問い合わせであり別々の gh 呼び出しになる。
    const gates: Array<(r: FetchGitHubPullRequestFilesResult) => void> = [];
    fetchGitHubPullRequestFilesMock.mockImplementation(
      () =>
        new Promise<FetchGitHubPullRequestFilesResult>((resolve) => {
          gates.push(resolve);
        }),
    );
    const app = express();
    registerWorkspaceQualifiedGitHubPrsRoutes(app, {
      workspaceRegistry: registry([
        runtime('primary', '/work/main', true),
        runtime('secondary', '/work/second', true),
      ]),
      sendBridgeError,
      mutate: passthroughMutate,
    });

    const p1 = request(app)
      .get('/workspaces/primary/github/prs/42/files')
      .then((r) => r);
    const p2 = request(app)
      .get('/workspaces/secondary/github/prs/42/files')
      .then((r) => r);
    await new Promise((r) => setTimeout(r, 50));
    expect(gates).toHaveLength(2);
    gates[0]!({
      kind: 'ok',
      files: {
        files: [{ path: 'main.ts', additions: 1, deletions: 0 }],
        hiddenCount: 0,
        additions: 1,
        deletions: 0,
        headSha: 'mmm',
      },
    });
    gates[1]!({
      kind: 'ok',
      files: {
        files: [{ path: 'second.ts', additions: 2, deletions: 0 }],
        hiddenCount: 0,
        additions: 2,
        deletions: 0,
        headSha: 'sss',
      },
    });
    const [r1, r2] = await Promise.all([p1, p2]);

    expect(r1.body.files).toEqual([
      { path: 'main.ts', additions: 1, deletions: 0 },
    ]);
    expect(r2.body.files).toEqual([
      { path: 'second.ts', additions: 2, deletions: 0 },
    ]);
    expect(fetchGitHubPullRequestFilesMock).toHaveBeenCalledTimes(2);
    expect(fetchGitHubPullRequestFilesMock).toHaveBeenNthCalledWith(
      1,
      '/work/main',
      42,
      undefined,
      undefined,
    );
    expect(fetchGitHubPullRequestFilesMock).toHaveBeenNthCalledWith(
      2,
      '/work/second',
      42,
      undefined,
      undefined,
    );
  });

  // 【補足】`?repo=owner/repo`（別リポジトリの PR を見る指定）が core 関数に渡ることを検証する。
  it('forwards the repo query parameter to the core helper', async () => {
    fetchGitHubPullRequestFilesMock.mockResolvedValue({
      kind: 'ok',
      files: {
        files: [],
        hiddenCount: 0,
        additions: 0,
        deletions: 0,
        headSha: '',
      },
    });
    const app = mount();

    const response = await request(app).get(
      '/workspaces/primary/github/prs/42/files?repo=other%2Frepo',
    );

    expect(response.status).toBe(200);
    expect(fetchGitHubPullRequestFilesMock).toHaveBeenCalledWith(
      '/work/main',
      42,
      undefined,
      'other/repo',
    );
  });

  // 【補足】repo クエリが複数指定された場合は 400 parse_error で拒否することを検証する。
  it('rejects a repeated repo query key with 400 before calling gh', async () => {
    // Express's simple parser turns a repeated key into an array; dropping it
    // silently would answer with a same-numbered local PR instead.
    // Express の simple パーサーは重複したキーを配列に変換する。それを黙って捨てると、代わりに
    // 同じ番号のローカルリポジトリの PR で応答してしまう。
    const app = mount();
    const response = await request(app).get(
      '/workspaces/primary/github/prs/42/files?repo=a%2Fb&repo=c%2Fd',
    );
    expect(response.status).toBe(400);
    expect(response.body.errorKind).toBe('parse_error');
    expect(fetchGitHubPullRequestFilesMock).not.toHaveBeenCalled();
  });

  // 【補足】空の repo 指定は 400 parse_error で拒否することを検証する。
  it('rejects an empty repo query value with 400 before calling gh', async () => {
    const app = mount();
    const response = await request(app).get(
      '/workspaces/primary/github/prs/42/files?repo=',
    );
    expect(response.status).toBe(400);
    expect(response.body.errorKind).toBe('parse_error');
    expect(fetchGitHubPullRequestFilesMock).not.toHaveBeenCalled();
  });

  // 【補足】core が reason: 'invalid_repo' を返した場合は 502 ではなく 400 parse_error に変換することを検証する。
  it('maps a malformed repo slug to 400, not a gh failure', async () => {
    // A slug the core validator refuses (three path segments) is a caller
    // error, not a gh failure. (`../..` is NOT such a case: '.' is in the slug
    // charset, so it is valid-format and resolves via gh like any other repo.)
    // The route classifies by the machine-readable reason the core test pins,
    // not the prose — rewording the message must not turn this into a 502.
    // コアのバリデーターが拒否するスラッグ（パス区切りが 3 つ）は呼び出し側のエラーであり、gh の失敗ではない。
    // （`../..` はこれに該当しない: '.' はスラッグの文字集合に含まれるので形式上は有効で、他のリポジトリと
    // 同様に gh 経由で解決される。）ルートは文章ではなく、コア側のテストが固定している機械可読な reason で
    // 分類する — メッセージの言い回しを変えても 502 になってはならない。
    fetchGitHubPullRequestFilesMock.mockResolvedValue({
      kind: 'failed',
      message: 'invalid pull request repository',
      reason: 'invalid_repo',
      gitRoot: '/work/main',
    });
    const app = mount();
    const response = await request(app).get(
      '/workspaces/primary/github/prs/42/files?repo=owner%2Frepo%2Fextra',
    );
    expect(response.status).toBe(400);
    expect(response.body.errorKind).toBe('parse_error');
    expect(fetchGitHubPullRequestFilesMock).toHaveBeenCalledWith(
      '/work/main',
      42,
      undefined,
      'owner/repo/extra',
    );
  });

  // 【補足】ワークスペース固有の環境変数（GH_TOKEN を含む）が core 関数の第 3 引数として渡ることを検証する。
  it('forwards the workspace effectiveEnv to the PR files helper', async () => {
    // A workspace whose GH_TOKEN comes from its overlay must run gh under that
    // identity, not the daemon host's; pin the env argument is the overlay.
    // GH_TOKEN がオーバーレイ（ワークスペース固有の環境変数）から来るワークスペースでは、デーモンホストではなく
    // その ID で gh を実行しなければならない。env 引数がオーバーレイであることを固定（検証）する。
    fetchGitHubPullRequestFilesMock.mockResolvedValue({
      kind: 'ok',
      files: {
        files: [],
        hiddenCount: 0,
        additions: 0,
        deletions: 0,
        headSha: '',
      },
    });
    const overlay = { GH_TOKEN: 'workspace-token' };
    const app = express();
    registerWorkspaceQualifiedGitHubPrsRoutes(app, {
      workspaceRegistry: registry([
        runtime('primary', '/work/main', true, overlay),
      ]),
      sendBridgeError,
      mutate: passthroughMutate,
    });

    const response = await request(app).get(
      '/workspaces/primary/github/prs/42/files',
    );

    expect(response.status).toBe(200);
    expect(fetchGitHubPullRequestFilesMock).toHaveBeenCalledWith(
      '/work/main',
      42,
      overlay,
      undefined,
    );
  });

  // 【補足】PR ファイル一覧ルートでも空白を含む gh のパスが丸ごと置換されることを検証する。
  it('redacts the resolved fallback binary with spaces for PR files', async () => {
    // A whitespace-bounded sweep cannot own `/Users/John Smith/...`; only the
    // producer's exact binary value redacts it whole out of the 502 body.
    // 空白区切りの一掃では `/Users/John Smith/...` を扱えない。502 の本文から丸ごと伏せられるのは、
    // 生成元が持つ正確な binary の値だけである。
    const binary = '/Users/John Smith/.local/bin/gh';
    fetchGitHubPullRequestFilesMock.mockResolvedValue({
      kind: 'failed',
      message: `spawn ${binary} EACCES`,
      gitRoot: '/work/main',
      binary,
    });
    const app = mount();

    const response = await request(app).get(
      '/workspaces/primary/github/prs/42/files',
    );

    expect(response.status).toBe(502);
    expect(response.body.error).toBe('spawn <path> EACCES');
    expect(response.body.error).not.toContain('Smith');
    expect(response.body.error).not.toContain('.local');
  });

  // 【補足】同じ PR への同時リクエストは実行中の 1 つの gh 呼び出しを共有する（集約される）ことを検証する。
  it('coalesces concurrent same-PR files requests into one gh call', async () => {
    let resolveLoad: (r: FetchGitHubPullRequestFilesResult) => void = () => {};
    const gate = new Promise<FetchGitHubPullRequestFilesResult>((r) => {
      resolveLoad = r;
    });
    fetchGitHubPullRequestFilesMock.mockImplementation(() => gate);
    const app = mount();

    const p1 = request(app)
      .get('/workspaces/primary/github/prs/42/files')
      .then((r) => r);
    const p2 = request(app)
      .get('/workspaces/primary/github/prs/42/files')
      .then((r) => r);
    await new Promise((r) => setTimeout(r, 50));
    resolveLoad({
      kind: 'ok',
      files: {
        files: [],
        hiddenCount: 0,
        additions: 0,
        deletions: 0,
        headSha: '',
      },
    });
    const [r1, r2] = await Promise.all([p1, p2]);

    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(fetchGitHubPullRequestFilesMock).toHaveBeenCalledTimes(1);
  });

  // 【補足】集約キーに PR 番号が含まれ、別番号の同時リクエストが混ざらないことを検証する。
  it('keeps concurrent requests for different PR numbers separate', async () => {
    // The coalescing key must discriminate on number: collapsing it to cwd
    // would hand the second caller the first PR's files under its own request.
    // 集約キーは番号で区別しなければならない: cwd だけに潰すと、2 番目の呼び出し元に、
    // 自分の要求に対する応答として 1 番目の PR のファイルを渡してしまう。
    const gates: Array<(r: FetchGitHubPullRequestFilesResult) => void> = [];
    fetchGitHubPullRequestFilesMock.mockImplementation(
      () =>
        new Promise<FetchGitHubPullRequestFilesResult>((resolve) => {
          gates.push(resolve);
        }),
    );
    const app = mount();

    const p1 = request(app)
      .get('/workspaces/primary/github/prs/42/files')
      .then((r) => r);
    const p2 = request(app)
      .get('/workspaces/primary/github/prs/43/files')
      .then((r) => r);
    await new Promise((r) => setTimeout(r, 50));
    expect(gates).toHaveLength(2);
    gates[0]!({
      kind: 'ok',
      files: {
        files: [{ path: 'a.ts', additions: 1, deletions: 0 }],
        hiddenCount: 0,
        additions: 1,
        deletions: 0,
        headSha: 'aaa',
      },
    });
    gates[1]!({
      kind: 'ok',
      files: {
        files: [{ path: 'b.ts', additions: 2, deletions: 0 }],
        hiddenCount: 0,
        additions: 2,
        deletions: 0,
        headSha: 'bbb',
      },
    });
    const [r1, r2] = await Promise.all([p1, p2]);

    expect(r1.body.files).toEqual([
      { path: 'a.ts', additions: 1, deletions: 0 },
    ]);
    expect(r2.body.files).toEqual([
      { path: 'b.ts', additions: 2, deletions: 0 },
    ]);
    expect(fetchGitHubPullRequestFilesMock).toHaveBeenCalledTimes(2);
    expect(fetchGitHubPullRequestFilesMock).toHaveBeenNthCalledWith(
      1,
      '/work/main',
      42,
      undefined,
      undefined,
    );
    expect(fetchGitHubPullRequestFilesMock).toHaveBeenNthCalledWith(
      2,
      '/work/main',
      43,
      undefined,
      undefined,
    );
  });

  // 【補足】集約キーに repo が含まれ、同じ番号でも別リポジトリなら別々に取得することを検証する。
  it('keeps concurrent requests for the same number in different repos separate', async () => {
    // The coalescing key must discriminate on repo: a same-numbered PR in
    // another repository is a different PR with its own files and head.
    // 集約キーは repo で区別しなければならない: 別リポジトリの同じ番号の PR は、独自のファイルと head を持つ別の PR である。
    const gates: Array<(r: FetchGitHubPullRequestFilesResult) => void> = [];
    fetchGitHubPullRequestFilesMock.mockImplementation(
      () =>
        new Promise<FetchGitHubPullRequestFilesResult>((resolve) => {
          gates.push(resolve);
        }),
    );
    const app = mount();

    const p1 = request(app)
      .get('/workspaces/primary/github/prs/42/files?repo=o%2Fr')
      .then((r) => r);
    const p2 = request(app)
      .get('/workspaces/primary/github/prs/42/files?repo=x%2Fy')
      .then((r) => r);
    await new Promise((r) => setTimeout(r, 50));
    expect(gates).toHaveLength(2);
    gates[0]!({
      kind: 'ok',
      files: {
        files: [{ path: 'r.ts', additions: 1, deletions: 0 }],
        hiddenCount: 0,
        additions: 1,
        deletions: 0,
        headSha: 'rrr',
      },
    });
    gates[1]!({
      kind: 'ok',
      files: {
        files: [{ path: 'y.ts', additions: 2, deletions: 0 }],
        hiddenCount: 0,
        additions: 2,
        deletions: 0,
        headSha: 'yyy',
      },
    });
    const [r1, r2] = await Promise.all([p1, p2]);

    expect(r1.body.files).toEqual([
      { path: 'r.ts', additions: 1, deletions: 0 },
    ]);
    expect(r2.body.files).toEqual([
      { path: 'y.ts', additions: 2, deletions: 0 },
    ]);
    expect(fetchGitHubPullRequestFilesMock).toHaveBeenCalledTimes(2);
    expect(fetchGitHubPullRequestFilesMock).toHaveBeenNthCalledWith(
      1,
      '/work/main',
      42,
      undefined,
      'o/r',
    );
    expect(fetchGitHubPullRequestFilesMock).toHaveBeenNthCalledWith(
      2,
      '/work/main',
      42,
      undefined,
      'x/y',
    );
  });

  // 【補足】完了後の逐次リクエストは集約されず、毎回新しく取得することを検証する。
  it('re-reads fresh data on a sequential repeat request', async () => {
    // The in-flight entry must clear once settled, or a later open serves a
    // frozen snapshot for the daemon's lifetime. Deleting the clear leaves the
    // second request reusing the settled promise (one call instead of two).
    // 実行中エントリは完了したら消さなければならない。さもないと、後の取得がデーモンの稼働中ずっと
    // 固まったスナップショットを返してしまう。消す処理を削除すると、2 回目の要求が完了済みの Promise を
    // 再利用する（呼び出しが 2 回ではなく 1 回になる）。
    fetchGitHubPullRequestFilesMock.mockResolvedValue({
      kind: 'ok',
      files: {
        files: [],
        hiddenCount: 0,
        additions: 0,
        deletions: 0,
        headSha: '',
      },
    });
    const app = mount();
    const first = await request(app).get(
      '/workspaces/primary/github/prs/42/files',
    );
    const second = await request(app).get(
      '/workspaces/primary/github/prs/42/files',
    );
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(fetchGitHubPullRequestFilesMock).toHaveBeenCalledTimes(2);
  });

  // 【補足】存在しない `?cwd=` 指定は gh を呼ぶ前に 400 で拒否することを検証する。
  it('rejects an invalid cwd query with 400 before calling gh', async () => {
    const app = mount();
    const response = await request(app).get(
      '/workspaces/primary/github/prs/42/files?cwd=%2Fnonexistent-xyz',
    );
    expect(response.status).toBe(400);
    expect(fetchGitHubPullRequestFilesMock).not.toHaveBeenCalled();
  });

  // 【補足】Git リポジトリ外では PR ファイル一覧も available:false と空配列を返すことを検証する。
  it('returns available:false for a PR files request outside a git repo', async () => {
    fetchGitHubPullRequestFilesMock.mockResolvedValue({ kind: 'not_a_repo' });
    const app = mount();

    const response = await request(app).get(
      '/workspaces/primary/github/prs/42/files',
    );

    expect(response.status).toBe(200);
    expect(response.body.available).toBe(false);
    expect(response.body.files).toEqual([]);
  });

  // 【補足】PR 番号が正の整数でない（'abc' / '0' / '-3' / '1.5'）場合は 400 parse_error で拒否することを検証する。
  it('rejects a non-integer PR number before calling gh', async () => {
    const app = mount();

    for (const bad of ['abc', '0', '-3', '1.5']) {
      const response = await request(app).get(
        `/workspaces/primary/github/prs/${bad}/files`,
      );
      expect(response.status).toBe(400);
      expect(response.body.errorKind).toBe('parse_error');
    }
    expect(fetchGitHubPullRequestFilesMock).not.toHaveBeenCalled();
  });

  // 【補足】未信頼ワークスペースでは PR ファイル一覧も 403 で拒否することを検証する。
  it('rejects an untrusted workspace before fetching PR files', async () => {
    const app = express();
    registerWorkspaceQualifiedGitHubPrsRoutes(app, {
      workspaceRegistry: registry([
        runtime('primary', '/work/main', true),
        runtime('untrusted', '/work/untrusted', false),
      ]),
      sendBridgeError,
      mutate: passthroughMutate,
    });

    const response = await request(app).get(
      '/workspaces/untrusted/github/prs/42/files',
    );

    expect(response.status).toBe(403);
    expect(response.body.code).toBe('untrusted_workspace');
    expect(fetchGitHubPullRequestFilesMock).not.toHaveBeenCalled();
  });

  // 【補足】PR ファイル一覧でも gh が無い場合は 502 github_cli_unavailable になることを検証する。
  it('maps a missing gh binary to github_cli_unavailable for PR files', async () => {
    fetchGitHubPullRequestFilesMock.mockResolvedValue({
      kind: 'cli_unavailable',
    });
    const app = mount();

    const response = await request(app).get(
      '/workspaces/primary/github/prs/42/files',
    );

    expect(response.status).toBe(502);
    expect(response.body.code).toBe('github_cli_unavailable');
  });

  // 【補足】PR ファイル一覧の失敗時、応答はパスを伏せ、デバッグログには生のメッセージを残すことを検証する。
  it('redacts a gh failure message and logs it server-side', async () => {
    const raw = 'spawn /Users/alice/.local/bin/gh EACCES';
    fetchGitHubPullRequestFilesMock.mockResolvedValue({
      kind: 'failed',
      message: raw,
      gitRoot: '/work/main',
      binary: '/Users/alice/.local/bin/gh',
    });
    const app = mount();

    const response = await request(app).get(
      '/workspaces/primary/github/prs/42/files',
    );

    expect(response.status).toBe(502);
    expect(response.body.code).toBe('github_pr_files_failed');
    expect(response.body.error).not.toContain('/Users/alice');
    expect(mockDebugLogger.debug).toHaveBeenCalledWith(
      'GitHub PR files failed',
      {
        workspaceCwd: '/work/main',
        gitRoot: '/work/main',
        message: raw,
      },
    );
  });
});

// 【補足】PR 一覧のキャッシュ（cacheTtlMs）と実行中リクエストの集約を検証するグループ。
describe('workspace GitHub PR routes — caching', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // 【補足】TTL 内の 2 回目の一覧取得はキャッシュから返し、gh を再実行しないことを検証する。
  it('serves a cached ok result within the TTL without re-running gh', async () => {
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [PR],
    });
    const app = mount({ cacheTtlMs: 60_000 });

    const first = await request(app).get('/workspaces/primary/github/prs');
    const second = await request(app).get('/workspaces/primary/github/prs');

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(second.body.pullRequests).toEqual([PR]);
    expect(fetchGitHubPullRequestsMock).toHaveBeenCalledTimes(1);
  });

  // 【補足】TTL 0 ではキャッシュせず毎回 gh を実行することを検証する。
  it('reloads on every request when the TTL is 0', async () => {
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [PR],
    });
    const app = mount({ cacheTtlMs: 0 });

    await request(app).get('/workspaces/primary/github/prs');
    await request(app).get('/workspaces/primary/github/prs');

    expect(fetchGitHubPullRequestsMock).toHaveBeenCalledTimes(2);
  });

  // 【補足】失敗結果はキャッシュしない（gh 未ログインを直した後の次の取得で再試行される）ことを検証する。
  it('does not cache a failed result (the next open retries gh)', async () => {
    fetchGitHubPullRequestsMock
      .mockResolvedValueOnce({
        kind: 'failed',
        message: 'gh: not logged in',
        gitRoot: '/work/main',
      })
      .mockResolvedValueOnce({ kind: 'ok', pullRequests: [PR] });
    const app = mount({ cacheTtlMs: 60_000 });

    const first = await request(app).get('/workspaces/primary/github/prs');
    expect(first.status).toBe(502);
    expect(first.body.code).toBe('github_prs_failed');

    const second = await request(app).get('/workspaces/primary/github/prs');
    expect(second.status).toBe(200);
    expect(second.body.pullRequests).toEqual([PR]);
    expect(fetchGitHubPullRequestsMock).toHaveBeenCalledTimes(2);
  });

  // 【補足】TTL 0 でも、実行中の読み込みは同時リクエスト間で共有され gh が 1 回だけ呼ばれることを検証する。
  it('coalesces concurrent opens onto a single in-flight gh load', async () => {
    let calls = 0;
    let resolveLoad: (r: {
      kind: 'ok';
      pullRequests: Array<typeof PR>;
    }) => void = () => {};
    const gate = new Promise<{ kind: 'ok'; pullRequests: Array<typeof PR> }>(
      (r) => {
        resolveLoad = r;
      },
    );
    fetchGitHubPullRequestsMock.mockImplementation(() => {
      calls++;
      return gate;
    });
    // TTL 0 would normally reload each request; the pending load must still be
    // shared so two concurrent opens spawn gh once. `.then` forces supertest to
    // send now (it is otherwise lazy), so both handlers reach getPullRequests
    // while the single load is still pending.
    // TTL 0 なら通常は要求ごとに再読み込みするが、保留中の読み込みは共有され、同時に 2 回開いても gh は
    // 1 回しか起動しないはずである。`.then` は supertest に即座に送信させる（そうしないと遅延実行される）ので、
    // 単一の読み込みが保留中のうちに両方のハンドラーが getPullRequests に到達する。
    const app = mount({ cacheTtlMs: 0 });

    const p1 = request(app)
      .get('/workspaces/primary/github/prs')
      .then((r) => r);
    const p2 = request(app)
      .get('/workspaces/primary/github/prs')
      .then((r) => r);
    await new Promise((r) => setTimeout(r, 50));
    resolveLoad({ kind: 'ok', pullRequests: [PR] });
    const [r1, r2] = await Promise.all([p1, p2]);

    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(calls).toBe(1);
  });
});
