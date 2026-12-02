/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./session-pr-backfill.ts のユニットテスト。
// セッションと PR（GitHub のプルリクエスト / Aone の MR）の紐づけ（バインディング）を
// 後から埋める処理を、以下の 3 つの公開関数を通して検証する:
//   - parsePrNumberFromWorktree(): ワークツリーの slug/ブランチ名（`pr-<N>` / `worktree-pr-<N>`）から PR 番号を取り出す
//   - backfillWorkspaceSessionPrs() / bindSessionPrsFromPromptCommand(): トランスクリプト中の
//     `/review N`・`/verify-pr N` コマンドやワークツリー規約から番号を集め、`gh pr list`
//     （Aone なら `a1 repo mr view`）で URL を解決し、`<sessionId>.pr.json` サイドカーへ書き込む
//   - registerSessionPrBackfillRoutes(): HTTP ルート `POST /sessions/backfill-prs`（supertest で叩く）
// 実ファイルシステム（os.tmpdir() 配下の一時ディレクトリ）と実 git リポジトリ（git init）を使い、
// ネットワークを伴う GitHub/リモート URL 取得だけを vi.mock でモックする統合寄りのテスト。
import { execSync } from 'node:child_process';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SESSION_PR_LIST_LIMIT,
  Storage,
  fetchAttributionRepoKeys,
  fetchGitHubPullRequests,
  fetchRemoteWebUrl,
  readSessionPrs,
  upsertSessionPr,
  writeSessionPrs,
  SessionService,
} from '@qwen-code/qwen-code-core';
import { SessionArchivingError } from '../acp-session-bridge.js';
import {
  AONE_MAX_MR_VIEW_CALLS_PER_RUN,
  AoneCommandError,
  type AoneMrBackend,
} from '../server/aone-mrs.js';
import { sendBridgeError } from '../server/error-response.js';
import {
  DaemonDrainingError,
  SessionArchiveCoordinator,
} from '../server/session-archive.js';
import * as sessionListModule from '../server/session-list.js';
import { createWorkspaceRuntimeSessionService } from '../workspace-runtime-storage.js';
import {
  WorkspaceGenerationClosedError,
  createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
  type WorkspaceGenerationGuard,
  type WorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import type { SessionPrInfo } from '@qwen-code/acp-bridge/bridgeTypes';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import {
  backfillWorkspaceSessionPrs,
  bindSessionPrsFromPromptCommand,
  parsePrNumberFromWorktree,
  registerSessionPrBackfillRoutes,
} from './session-pr-backfill.js';

// 【補足】vi.hoisted() は vi.mock() のファクトリより先に評価される値を作る仕組み
// （vi.mock はファイル先頭へ巻き上げられるため、通常の const は参照できない）。
// テストごとに `current` へ関数を入れておくと、モック内の readSessionPrs/replaceSessionPrs が
// 1 度だけそれを実行する「割り込みフック」として機能し、並行書き込みのタイミングを決定的に再現できる。
const sidecarReadHook = vi.hoisted(() => ({
  current: undefined as { path: string; run: () => Promise<void> } | undefined,
}));
const sidecarCommitHook = vi.hoisted(() => ({
  current: undefined as (() => Promise<void>) | undefined,
}));

// 【補足】コアパッケージの部分モック: 実装（importOriginal）をそのまま展開し、
// ネットワークや gh CLI を叩く 3 関数（fetchAttributionRepoKeys / fetchGitHubPullRequests /
// fetchRemoteWebUrl）だけを vi.fn() に差し替える。readSessionPrs/replaceSessionPrs は
// 本物を呼んだ上でフックを差し込むラッパー。
vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>();
  return {
    ...original,
    fetchAttributionRepoKeys: vi.fn(),
    fetchGitHubPullRequests: vi.fn(),
    fetchRemoteWebUrl: vi.fn(),
    // Test seam: fires a concurrent writer between the backfill's
    // out-of-queue snapshot read and its queued write, deterministically.
    //
    // 日本語
    // テスト用の差し込み口: バックフィル処理の「キュー外でのスナップショット読み取り」と
    // 「キューに入れた書き込み」の間で、並行する書き込み処理を決定的に発火させる。
    readSessionPrs: vi.fn(
      async (
        filePath: string,
        options?: Parameters<typeof original.readSessionPrs>[1],
      ) => {
        const result = await original.readSessionPrs(filePath, options);
        const hook = sidecarReadHook.current;
        if (hook && hook.path === filePath) {
          sidecarReadHook.current = undefined;
          await hook.run();
        }
        return result;
      },
    ),
    // Test seam: fires a concurrent writer right after the backfill's
    // queued rewrite commits, before the continuation that follows it —
    // the deterministic interleaving the live-entry sync must survive.
    //
    // 日本語
    // テスト用の差し込み口: バックフィルのキューに入れた書き換えがコミットされた直後、
    // その後に続く処理（continuation）の前で並行書き込みを発火させる——
    // 実行中エントリの同期（live-entry sync）が耐えなければならない、決定的な割り込み順序。
    replaceSessionPrs: vi.fn(
      async (
        filePath: string,
        plan: Parameters<typeof original.replaceSessionPrs>[1],
      ) => {
        const result = await original.replaceSessionPrs(filePath, plan);
        const hook = sidecarCommitHook.current;
        if (hook) {
          sidecarCommitHook.current = undefined;
          await hook();
        }
        return result;
      },
    ),
  };
});

const fetchAttributionRepoKeysMock = vi.mocked(fetchAttributionRepoKeys);
const fetchGitHubPullRequestsMock = vi.mocked(fetchGitHubPullRequests);
const fetchRemoteWebUrlMock = vi.mocked(fetchRemoteWebUrl);

// 【補足】registerSessionPrBackfillRoutes() に渡す mutate ミドルウェア（認可等）の代わりに、
// 何もせず next() を呼ぶだけのダミー。`as never` は型を合わせるためのキャスト。
const passthroughMutate = () =>
  ((_req: unknown, _res: unknown, next: () => void) => next()) as never;

// listSessions only scans UUID-pattern file names.
// listSessions は UUID 形式のファイル名しかスキャンしないため、テスト用セッション ID も UUID 形式にする。
const SESSION_A = '00000000-0000-4000-8000-000000000001';
const SESSION_B = '00000000-0000-4000-8000-000000000002';
const SESSION_C = '00000000-0000-4000-8000-000000000003';
const SESSION_D = '00000000-0000-4000-8000-000000000004';
const SESSION_E = '00000000-0000-4000-8000-000000000005';
const SESSION_F = '00000000-0000-4000-8000-000000000006';
const SESSION_G = '00000000-0000-4000-8000-000000000007';

// 【補足】fetchGitHubPullRequests のモック戻り値に使う、`gh pr list` 1 件分の PR フィクスチャを作る。
// URL は常に https://github.com/o/r/pull/<N>（リポジトリ o/r）なので、ワークスペースの
// origin もデフォルトで o/r にしている（beforeEach の fetchRemoteWebUrlMock を参照）。
function pr(
  number: number,
  headRefName: string,
  state: 'open' | 'merged' | 'closed' | 'draft' = 'open',
) {
  return {
    number,
    title: `PR ${number}`,
    url: `https://github.com/o/r/pull/${number}`,
    author: 'octocat',
    headRefName,
    state,
    reviewDecision: null,
    checks: 'passing' as const,
    updatedAt: 1_800_000_000,
  };
}

// 【補足】ワークツリーのサイドカーに残る slug/ブランチ名の命名規約から PR 番号を取り出す純粋関数のテスト。
describe('parsePrNumberFromWorktree', () => {
  // 【補足】slug `pr-<N>` から番号を読めること。
  it('parses the pr-<N> slug convention', () => {
    expect(parsePrNumberFromWorktree('pr-123', 'worktree-pr-123')).toBe(123);
  });

  // 【補足】slug が規約外でも、ブランチ `worktree-pr-<N>` から番号を読めること。
  it('parses the worktree-pr-<N> branch convention', () => {
    expect(parsePrNumberFromWorktree('my-thing', 'worktree-pr-7')).toBe(7);
  });

  // 【補足】slug とブランチが食い違うときは slug が優先されること。
  it('prefers the slug over the branch', () => {
    expect(parsePrNumberFromWorktree('pr-1', 'worktree-pr-2')).toBe(1);
  });

  // 【補足】数字以外・番号なし・未指定・10 桁以上（1〜9 桁の上限超過）はすべて undefined になること。
  it('rejects non-conventional slugs and branches', () => {
    expect(parsePrNumberFromWorktree('pr-abc', 'worktree-pr-abc')).toBe(
      undefined,
    );
    expect(parsePrNumberFromWorktree('pr-', 'worktree-')).toBeUndefined();
    expect(parsePrNumberFromWorktree(undefined, undefined)).toBeUndefined();
    expect(parsePrNumberFromWorktree('pr-1234567890', undefined)).toBe(
      undefined,
    );
  });

  // 【補足】番号 0（および先頭ゼロの `pr-00`）は PR 番号として採用しないこと。
  it('rejects a zero PR number', () => {
    // `pr-0` is a legal user slug, but binding number 0 invalidates the
    // whole sidecar (isValidSessionPr requires a positive number).
    //
    // 日本語
    // `pr-0` はユーザーが付けられる正当な slug だが、番号 0 をバインドするとサイドカー全体が
    // 無効になる（isValidSessionPr は正の番号を要求する）。
    expect(parsePrNumberFromWorktree('pr-0', 'worktree-pr-0')).toBeUndefined();
    expect(parsePrNumberFromWorktree('pr-00', undefined)).toBeUndefined();
    expect(parsePrNumberFromWorktree('custom', 'worktree-pr-0')).toBe(
      undefined,
    );
  });
});

// 【補足】ワークスペース単位のバックフィル本体 backfillWorkspaceSessionPrs() のテスト群。
// 各テストは一時ディレクトリに実際のトランスクリプト（chats/<id>.jsonl）やサイドカーを作り、
// 関数を実行した後のサイドカー内容と戻り値の集計（scanned/bound/unresolved 等）を確認する。
describe('backfillWorkspaceSessionPrs', () => {
  let runtimeDir: string;
  let workspaceCwd: string;
  let runtime: WorkspaceRuntime;
  let sessionService: SessionService;

  // 【補足】各テストの前に: モックを初期化し、一時ディレクトリに runtime 用と workspace 用の
  // ディレクトリを作り、workspace を git リポジトリ化したうえで、最小限の WorkspaceRuntime を
  // `as unknown as` キャスト（Java でいう無検査キャストに近い）で組み立てる。
  beforeEach(async () => {
    vi.clearAllMocks();
    // The repo-key gate fail-closes without a resolvable workspace origin,
    // so tests default to the same repo the `pr()` fixture URLs belong to.
    //
    // 日本語
    // リポジトリキーのゲートは、ワークスペースの origin が解決できないと安全側（fail-closed）に倒れて
    // 何もバインドしないので、テストのデフォルトは `pr()` フィクスチャの URL と同じリポジトリにしておく。
    fetchRemoteWebUrlMock.mockResolvedValue('https://github.com/o/r');
    fetchAttributionRepoKeysMock.mockResolvedValue({});
    sidecarReadHook.current = undefined;
    sidecarCommitHook.current = undefined;
    runtimeDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-backfill-runtime-'),
    );
    workspaceCwd = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-backfill-work-'),
    );
    // A healthy workspace has refs/remotes/origin/HEAD — model it so head-
    // branch mapping runs; the fail-closed test deletes the symref.
    //
    // 日本語
    // 健全なワークスペースには refs/remotes/origin/HEAD がある——ヘッドブランチの対応付けが
    // 実行されるようにそれを再現する。fail-closed のテストではこのシンボリック参照を削除する。
    execSync('git init', { cwd: workspaceCwd, stdio: 'pipe' });
    execSync(
      'git symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/main',
      { cwd: workspaceCwd, stdio: 'pipe' },
    );
    process.env['QWEN_RUNTIME_DIR'] = runtimeDir;
    runtime = {
      workspaceId: 'primary',
      workspaceCwd,
      sessionRuntimeBaseDir: runtimeDir,
      primary: true,
      trusted: true,
      env: {
        mode: 'parent-process',
        overlayKeys: [],
        effectiveEnv: { GH_TOKEN: 'x' },
      },
      bridge: {
        markSessionCatalogChanged: vi.fn(),
        getSessionSummary: vi.fn(() => ({ sessionId: 'live' })),
      },
    } as unknown as WorkspaceRuntime;
    sessionService = createWorkspaceRuntimeSessionService(runtime);
  });

  afterEach(async () => {
    delete process.env['QWEN_RUNTIME_DIR'];
    await fsp.rm(runtimeDir, { recursive: true, force: true });
    await fsp.rm(workspaceCwd, { recursive: true, force: true });
  });

  // 【補足】テスト用ヘルパー: chats/<sessionId>.jsonl に `hello` というユーザーレコード 1 件だけの
  // トランスクリプトを作る（セッションが「永続化済み」としてスキャン対象になる最小構成）。
  async function seedSession(
    sessionId: string,
    gitBranch?: string,
  ): Promise<void> {
    const chatsDir = path.join(
      new Storage(workspaceCwd).getProjectDir(),
      'chats',
    );
    await fsp.mkdir(chatsDir, { recursive: true });
    const record = {
      uuid: `${sessionId}-user-1`,
      parentUuid: null,
      sessionId,
      timestamp: '2026-08-01T00:00:00.000Z',
      type: 'user',
      message: { role: 'user', parts: [{ text: 'hello' }] },
      cwd: workspaceCwd,
      ...(gitBranch !== undefined ? { gitBranch } : {}),
    };
    await fsp.writeFile(
      path.join(chatsDir, `${sessionId}.jsonl`),
      `${JSON.stringify(record)}\n`,
      'utf8',
    );
  }

  // Appends user records typing `/review <i>` for i in [from, to]; the
  // review source maps them straight to PR numbers (transcript branch
  // mapping was removed as measured noise).
  //
  // 日本語
  // ユーザーが `/review <i>`（i は [from, to] の範囲）と入力したユーザーレコードを追記する。
  // review の情報源はこれをそのまま PR 番号に対応付ける（トランスクリプトのブランチによる
  // 対応付けは、計測の結果ノイズとわかったので削除された）。
  async function seedReviewedNumbers(
    sessionId: string,
    from: number,
    to: number,
  ): Promise<void> {
    const chatsDir = path.join(
      new Storage(workspaceCwd).getProjectDir(),
      'chats',
    );
    await fsp.mkdir(chatsDir, { recursive: true });
    for (let i = from; i <= to; i++) {
      await fsp.appendFile(
        path.join(chatsDir, `${sessionId}.jsonl`),
        `${JSON.stringify({
          uuid: `${sessionId}-review-${i}`,
          parentUuid: i === from ? null : `${sessionId}-review-${i - 1}`,
          sessionId,
          timestamp: '2026-08-02T00:00:00.000Z',
          type: 'user',
          message: { role: 'user', parts: [{ text: `/review ${i}` }] },
          cwd: workspaceCwd,
        })}\n`,
        'utf8',
      );
    }
  }

  // 【補足】テスト用ヘルパー: ワークツリーのサイドカー（slug/ブランチ等を記録した JSON）を、
  // アクティブまたはアーカイブ側の所定パスに書き込む。命名規約からの番号取得の入力になる。
  async function seedWorktreeSidecar(
    sessionId: string,
    slug: string,
    branch: string,
    archiveState: 'active' | 'archived' = 'active',
  ): Promise<void> {
    const sidecarPath = sessionService.getWorktreeSessionPathForArchiveState(
      sessionId,
      archiveState,
    );
    await fsp.mkdir(path.dirname(sidecarPath), { recursive: true });
    await fsp.writeFile(
      sidecarPath,
      JSON.stringify({
        slug,
        worktreePath: `${workspaceCwd}/.qwen/worktrees/${slug}`,
        worktreeBranch: branch,
        originalCwd: workspaceCwd,
        originalBranch: 'main',
        originalHeadCommit: 'abc123',
      }),
      'utf8',
    );
  }

  // `source` stamps every seeded entry; omitted, the entries model
  // pre-provenance bindings (the sidecar ladder ranks those above reviews).
  //
  // 日本語
  // `source` は書き込む全エントリに刻まれる。省略した場合、エントリは来歴（provenance）情報が
  // 導入される前のバインディングを表す（サイドカーの優先度ラダーでは review より上に位置付けられる）。
  async function seedPrSidecar(
    sessionId: string,
    numbers: readonly number[],
    archiveState: 'active' | 'archived' = 'active',
    source?: 'create' | 'worktree' | 'review',
  ): Promise<string> {
    const prPath = sessionService.getPrSessionPathForArchiveState(
      sessionId,
      archiveState,
    );
    await fsp.mkdir(path.dirname(prPath), { recursive: true });
    await fsp.writeFile(
      prPath,
      JSON.stringify({
        prs: numbers.map((number) => ({
          number,
          url: `https://github.com/o/r/pull/${number}`,
          createdAt: '2026-08-01T00:00:00.000Z',
          ...(source ? { source } : {}),
        })),
      }),
      'utf8',
    );
    return prPath;
  }

  // 【補足】テスト用ヘルパー: トランスクリプトを chats/archive/ へ移動し、セッションをアーカイブ状態にする。
  async function archiveSession(sessionId: string): Promise<void> {
    const chatsDir = path.join(
      new Storage(workspaceCwd).getProjectDir(),
      'chats',
    );
    await fsp.mkdir(path.join(chatsDir, 'archive'), { recursive: true });
    await fsp.rename(
      path.join(chatsDir, `${sessionId}.jsonl`),
      path.join(chatsDir, 'archive', `${sessionId}.jsonl`),
    );
  }

  // 【補足】検証内容: ワークツリー slug `pr-123` から番号を得て、gh pr list の結果から URL と状態を解決し、
  // source: 'worktree' としてサイドカーに書き込むこと。gh の呼び出しオプションも固定されていること。
  it('binds the PR named by the slug convention using the gh URL', async () => {
    await seedSession(SESSION_A);
    await seedWorktreeSidecar(SESSION_A, 'pr-123', 'worktree-pr-123');
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(123, 'worktree-pr-123')],
    });

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result).toMatchObject({
      scanned: 1,
      bound: 1,
      unresolved: 0,
      ghAvailable: true,
    });
    // The fetch options are load-bearing: state 'all' makes merged heads
    // bindable, and slim avoids the GraphQL timeouts on large queries.
    //
    // 日本語
    // fetch のオプションは重要: state 'all' でマージ済みのヘッドもバインド可能になり、
    // slim で大きなクエリでの GraphQL タイムアウトを避ける。
    expect(fetchGitHubPullRequestsMock).toHaveBeenCalledWith(
      workspaceCwd,
      { GH_TOKEN: 'x' },
      { state: 'all', limit: 500, slim: true },
    );
    expect(fetchGitHubPullRequestsMock).toHaveBeenCalledTimes(1);
    const prs = await readSessionPrs(
      sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
    );
    expect(prs).toEqual([
      {
        number: 123,
        url: 'https://github.com/o/r/pull/123',
        createdAt: expect.any(String),
        state: 'open',
        source: 'worktree',
      },
    ]);
  });

  // 【補足】検証内容: マージ済み PR も終了状態（state: 'merged'）付きでバインドされること。
  it('binds a merged PR with its terminal state', async () => {
    // `--state all` is load-bearing because merged heads are bindable (the
    // common case for stale worktrees); the accept side needs a witness.
    //
    // 日本語
    // `--state all` が重要なのは、マージ済みのヘッドがバインド可能だから（古いワークツリーでは
    // これがよくあるケース）。受け入れ側にもそれを確認するテストが必要。
    await seedReviewedNumbers(SESSION_A, 31, 31);
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(31, 'b-1', 'merged')],
    });

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result).toMatchObject({ scanned: 1, bound: 1 });
    const prs = await readSessionPrs(
      sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
    );
    expect(prs?.[0]).toMatchObject({ number: 31, state: 'merged' });
  });

  // 【補足】ワークスペースの origin が Aone（Alibaba 社内の GitLab 系コードレビュー基盤）の場合のテスト群。
  // Aone では gh が使えないため、番号→URL の解決は AoneMrBackend.view（`a1 repo mr view`）で行う。
  describe('on an Aone workspace', () => {
    // 【補足】AoneMrBackend のフェイク。既定では、どの番号でも code.alibaba-inc.com の
    // codereview URL と state 'merged' を返す。overrides で個別のメソッドを差し替えられる。
    function fakeAoneBackend(
      overrides: Partial<AoneMrBackend> = {},
    ): AoneMrBackend {
      return {
        view: vi.fn(async (repoPath: string, id: number) => ({
          number: id,
          url: `https://code.alibaba-inc.com/${repoPath}/codereview/${id}`,
          state: 'merged' as const,
        })),
        ...overrides,
      };
    }

    // Platform detection reads the real origin; the mocked remote lookup
    // must agree so the legacy-shape detector sees the same web root.
    //
    // 日本語
    // プラットフォーム検出は実際の origin を読むので、モックしたリモート取得もそれと一致させ、
    // 旧形式の検出器が同じ Web ルートを見るようにする。
    function aoneOrigin(repoPath = 'jspt/agentic_coding'): void {
      execSync(
        `git remote add origin git@gitlab.alibaba-inc.com:${repoPath}.git`,
        { cwd: workspaceCwd, stdio: 'pipe' },
      );
      fetchRemoteWebUrlMock.mockResolvedValue(
        `https://gitlab.alibaba-inc.com/${repoPath}`,
      );
    }

    // 【補足】検証内容: Aone ワークスペースで `/review <.../pull/N>` という URL 形式が来ても、
    // その URL をそのまま保存せず、番号だけを使って mr view で正しい codereview URL を解決すること。
    it('resolves a /review url form through mr view instead of lending its URL', async () => {
      // The only `/pull/<N>` form an Aone workspace can see is the shape
      // the pre-Aone backfill fabricated (e.g. pasted from an old badge);
      // it names the number, never the link — persisting it would freeze
      // a dead page into the sidecar until a later run repairs it.
      //
      // 日本語
      // Aone ワークスペースで見える `/pull/<N>` 形式は、Aone 対応前のバックフィルが捏造した形
      // （例: 古いバッジからコピーされたもの）だけである。それは番号を示すがリンクとしては
      // 正しくない——そのまま永続化すると、後の実行で修復されるまで死んだページを
      // サイドカーに固定してしまう。
      aoneOrigin();
      await seedSession(SESSION_A);
      await appendUserText(
        SESSION_A,
        '/review https://gitlab.alibaba-inc.com/jspt/agentic_coding/pull/888',
      );
      const backend = fakeAoneBackend({
        view: vi.fn(async (repoPath: string, id: number) => ({
          number: id,
          url: `https://code.alibaba-inc.com/${repoPath}/codereview/${id}`,
          state: 'open' as const,
        })),
      });

      const result = await backfillWorkspaceSessionPrs(
        runtime,
        undefined,
        undefined,
        { aoneBackend: backend },
      );

      expect(backend.view).toHaveBeenCalledWith('jspt/agentic_coding', 888);
      expect(result).toMatchObject({ bound: 1, platform: 'aone' });
      const prs = await readSessionPrs(
        sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
      );
      expect(prs).toEqual([
        {
          number: 888,
          url: 'https://code.alibaba-inc.com/jspt/agentic_coding/codereview/888',
          createdAt: expect.any(String),
          state: 'open',
          source: 'review',
          // The /review command stamps its role on every binding form it
          // mints, the URL form included (role-aware bound delivery).
          //
          // 日本語
          // /review コマンドは、生成するすべてのバインディング形式（URL 形式も含む）に役割（role）を刻む
          // （役割を考慮したバインド済み配信のため）。
          role: 'review',
        },
      ]);
    });

    // 【補足】検証内容: ネストしたグループ構成で、兄弟リポジトリ（group/subgroup/other）を指す URL 形式は
    // 番号すら提供せず無視され、同じリポジトリ（group/subgroup/project）を指す形式だけがバインドされること。
    it('ignores a /review url form naming a sibling nested-group repo', async () => {
      // The two-segment repo key collapses `group/subgroup/project` and
      // `group/subgroup/other` onto the same key; the Aone form gate
      // compares the full path, so a sibling's form supplies nothing —
      // not even its number.
      //
      // 日本語
      // 2 セグメントのリポジトリキーでは `group/subgroup/project` と `group/subgroup/other` が
      // 同じキーに潰れてしまう。Aone の形式ゲートはフルパスで比較するので、兄弟リポジトリの形式は
      // 何も提供しない——番号さえも。
      aoneOrigin('group/subgroup/project');
      await seedSession(SESSION_A);
      await appendUserText(
        SESSION_A,
        '/review https://gitlab.alibaba-inc.com/group/subgroup/other/pull/5',
      );
      await seedSession(SESSION_B);
      await appendUserText(
        SESSION_B,
        '/review https://gitlab.alibaba-inc.com/group/subgroup/project/pull/5',
      );
      const backend = fakeAoneBackend();

      const result = await backfillWorkspaceSessionPrs(
        runtime,
        undefined,
        undefined,
        { aoneBackend: backend },
      );

      expect(result).toMatchObject({
        scanned: 2,
        bound: 1,
        unresolved: 0,
        platform: 'aone',
      });
      expect(backend.view).toHaveBeenCalledTimes(1);
      expect(backend.view).toHaveBeenCalledWith('group/subgroup/project', 5);
      expect(
        await readSessionPrs(
          sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
        ),
      ).toBeNull();
      const prsB = await readSessionPrs(
        sessionService.getPrSessionPathForArchiveState(SESSION_B, 'active'),
      );
      expect(prsB?.[0]).toMatchObject({
        number: 5,
        url: 'https://code.alibaba-inc.com/group/subgroup/project/codereview/5',
        source: 'review',
      });
    });

    // 【補足】検証内容: Aone では slug 規約の番号も mr view で解決し、URL を捏造しないこと。
    // gh 系（fetchGitHubPullRequests / fetchAttributionRepoKeys）は一切呼ばれず、ghAvailable も付かない。
    it('resolves the slug convention through mr view, never fabricating', async () => {
      aoneOrigin();
      await seedSession(SESSION_A);
      await seedWorktreeSidecar(SESSION_A, 'pr-26430560', 'wt-local-only');
      const backend = fakeAoneBackend();

      const result = await backfillWorkspaceSessionPrs(
        runtime,
        undefined,
        undefined,
        { aoneBackend: backend },
      );

      expect(result).toMatchObject({
        scanned: 1,
        bound: 1,
        unresolved: 0,
        platform: 'aone',
      });
      expect(result.ghAvailable).toBeUndefined();
      expect(fetchGitHubPullRequestsMock).not.toHaveBeenCalled();
      expect(fetchAttributionRepoKeysMock).not.toHaveBeenCalled();
      expect(backend.view).toHaveBeenCalledWith(
        'jspt/agentic_coding',
        26430560,
      );
      const prs = await readSessionPrs(
        sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
      );
      expect(prs).toEqual([
        {
          number: 26430560,
          url: 'https://code.alibaba-inc.com/jspt/agentic_coding/codereview/26430560',
          createdAt: expect.any(String),
          state: 'merged',
          source: 'worktree',
        },
      ]);
    });

    // 【補足】検証内容: トランスクリプト中の `/review N` の番号も mr view で解決し、source: 'review' で書き込むこと。
    it('resolves /review numbers through mr view', async () => {
      aoneOrigin();
      await seedReviewedNumbers(SESSION_A, 26430560, 26430560);
      const backend = fakeAoneBackend({
        view: vi.fn(async (repoPath: string, id: number) => ({
          number: id,
          url: `https://code.alibaba-inc.com/${repoPath}/codereview/${id}`,
          state: 'open' as const,
        })),
      });

      const result = await backfillWorkspaceSessionPrs(
        runtime,
        undefined,
        undefined,
        { aoneBackend: backend },
      );

      expect(result).toMatchObject({ bound: 1, platform: 'aone' });
      const prs = await readSessionPrs(
        sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
      );
      expect(prs?.[0]).toMatchObject({
        number: 26430560,
        url: 'https://code.alibaba-inc.com/jspt/agentic_coding/codereview/26430560',
        state: 'open',
        source: 'review',
      });
    });

    // 【補足】検証内容: mr view が失敗（403）しても、GitHub のようにリモート Web URL から
    // URL を組み立てるフォールバックはせず、unresolved として何も書き込まないこと。
    it('never falls back to the remote web URL for an Aone number', async () => {
      aoneOrigin();
      await seedSession(SESSION_A);
      await seedWorktreeSidecar(SESSION_A, 'pr-888', 'wt-local-only');
      const backend = fakeAoneBackend({
        view: vi.fn(async () => {
          throw new AoneCommandError('403 Forbidden');
        }),
      });

      const result = await backfillWorkspaceSessionPrs(
        runtime,
        undefined,
        undefined,
        { aoneBackend: backend },
      );

      expect(result).toMatchObject({
        bound: 0,
        unresolved: 1,
        platform: 'aone',
      });
      expect(
        await readSessionPrs(
          sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
        ),
      ).toBeNull();
    });

    // 【補足】検証内容: 1 回の実行あたりの mr view 呼び出し数が AONE_MAX_MR_VIEW_CALLS_PER_RUN（25）で
    // 打ち切られ、超過分は unresolved として次回に持ち越されること。さらに 2 回目の実行では、
    // バインド済みの番号に予算を使わず残りが収束すること。
    it('caps mr view calls per run', async () => {
      aoneOrigin();
      // Distinct convention numbers across sessions, one view each, until
      // the cap; the excess stays unresolved for the next run.
      //
      // 日本語
      // セッションごとに異なる規約番号を用意し、上限まで 1 件ずつ view する。
      // 超過分は次回の実行のために unresolved のまま残る。
      const view = vi.fn(async (repoPath: string, id: number) => ({
        number: id,
        url: `https://code.alibaba-inc.com/${repoPath}/codereview/${id}`,
        state: 'merged' as const,
      }));
      for (let i = 0; i < AONE_MAX_MR_VIEW_CALLS_PER_RUN + 2; i++) {
        const sessionId = `00000000-0000-4000-8000-${String(100 + i).padStart(12, '0')}`;
        await seedSession(sessionId);
        await seedWorktreeSidecar(sessionId, `pr-${9000 + i}`, 'wt-local-only');
      }
      const backend = fakeAoneBackend({ view });

      const result = await backfillWorkspaceSessionPrs(
        runtime,
        undefined,
        undefined,
        { aoneBackend: backend },
      );

      expect(view).toHaveBeenCalledTimes(AONE_MAX_MR_VIEW_CALLS_PER_RUN);
      expect(result).toMatchObject({
        bound: AONE_MAX_MR_VIEW_CALLS_PER_RUN,
        unresolved: 2,
        platform: 'aone',
      });

      // Steady state: the second run re-plans all 25 already-bound numbers
      // but must NOT spend the view budget re-attesting them (their stored
      // URLs match this repo's detailUrl shape) — the two still-unbound
      // sessions get the budget and converge. A re-attestation regressor
      // exhausts the 25 calls on the bound numbers and leaves run 2 with
      // bound: 0, unresolved: 2, forever.
      //
      // 日本語
      // 定常状態: 2 回目の実行ではバインド済みの 25 個の番号すべてを再計画するが、
      // それらを再確認（re-attest）するために view の予算を使ってはならない（保存済み URL は
      // このリポジトリの detailUrl の形と一致するため）——まだバインドされていない 2 セッションに
      // 予算が回って収束する。再確認してしまう退行があると、バインド済みの番号に 25 回を使い切り、
      // 2 回目以降も bound: 0, unresolved: 2 のまま永遠に変わらなくなる。
      const second = await backfillWorkspaceSessionPrs(
        runtime,
        undefined,
        undefined,
        { aoneBackend: backend },
      );
      expect(view).toHaveBeenCalledTimes(AONE_MAX_MR_VIEW_CALLS_PER_RUN + 2);
      expect(second).toMatchObject({
        bound: 2,
        unresolved: 0,
        platform: 'aone',
      });
    });

    // 【補足】検証内容: ホスト名が `*.alibaba-inc.com` でも GitHub Enterprise 形式の origin なら
    // Aone 扱いせず GitHub（gh）経路のままになること。
    it('keeps a GHE-shaped origin on the GitHub path', async () => {
      // `*.alibaba-inc.com` also names GitHub Enterprise instances; such a
      // workspace must stay on gh (which resolves the enterprise host from
      // the origin) instead of being displaced onto a1.
      //
      // 日本語
      // `*.alibaba-inc.com` は GitHub Enterprise のインスタンス名にも使われる。そのような
      // ワークスペースは a1 に追いやられず、gh（origin からエンタープライズのホストを解決する）
      // のままでなければならない。
      execSync(
        'git remote add origin git@ghe.alibaba-inc.com:team/project.git',
        { cwd: workspaceCwd, stdio: 'pipe' },
      );
      await seedSession(SESSION_A);
      await seedWorktreeSidecar(SESSION_A, 'pr-5', 'worktree-pr-5');
      fetchGitHubPullRequestsMock.mockResolvedValue({
        kind: 'ok',
        pullRequests: [pr(5, 'worktree-pr-5', 'merged')],
      });
      const backend = fakeAoneBackend();

      const result = await backfillWorkspaceSessionPrs(
        runtime,
        undefined,
        undefined,
        { aoneBackend: backend },
      );

      expect(result).toMatchObject({
        platform: 'github',
        ghAvailable: true,
        bound: 1,
      });
      expect(backend.view).not.toHaveBeenCalled();
      const prs = await readSessionPrs(
        sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
      );
      expect(prs?.[0]).toMatchObject({
        number: 5,
        url: 'https://github.com/o/r/pull/5',
        state: 'merged',
      });
    });

    // 【補足】検証内容: 同じ番号を持つ「他リポジトリ」のバインディング（github.com/elsewhere/...）は
    // 自リポジトリのものとみなされず、上限（cap）計算で追い出し対象にもならないこと。
    it('keeps a foreign same-numbered binding out of the cap plan', async () => {
      aoneOrigin();
      // Two planned numbers: a reviewed number colliding with a foreign
      // binding, plus a convention number — the cap pressure that trims the
      // colliding number unless the identity guard keeps it foreign.
      //
      // 日本語
      // 計画される番号は 2 つ: 他リポジトリのバインディングと衝突するレビュー番号と、規約番号——
      // 同一性ガードがそれを他リポジトリのものと判定しない限り、衝突した番号が切り詰められてしまう
      // ほどの上限の圧力をかける。
      await seedReviewedNumbers(SESSION_A, 26430560, 26430560);
      await seedWorktreeSidecar(SESSION_A, 'pr-500', 'wt-local-only');
      // Fill the sidecar to the cap; the metadata route accepts any http(s)
      // pr.url, so a foreign entry can carry the colliding number.
      //
      // 日本語
      // サイドカーを上限まで埋める。メタデータルートは任意の http(s) の pr.url を受け付けるので、
      // 他リポジトリのエントリが衝突する番号を持ちうる。
      const foreign: number[] = [];
      for (let i = 1; i < SESSION_PR_LIST_LIMIT; i++) {
        foreign.push(1000 + i);
      }
      await seedPrSidecar(SESSION_A, foreign);
      const prPath = sessionService.getPrSessionPathForArchiveState(
        SESSION_A,
        'active',
      );
      await upsertSessionPr(prPath, {
        number: 26430560,
        url: 'https://github.com/elsewhere/other/pull/26430560',
      });
      const backend = fakeAoneBackend();

      const result = await backfillWorkspaceSessionPrs(
        runtime,
        undefined,
        undefined,
        { aoneBackend: backend },
      );

      expect(result).toMatchObject({
        bound: 0,
        platform: 'aone',
        overLimit: 1,
      });
      // The colliding number is already bound, so it is never viewed; the
      // github-shaped entries are foreign to this repoPath and hold their
      // slots.
      //
      // 日本語
      // 衝突した番号はすでにバインド済みなので view されない。github 形式のエントリは
      // この repoPath にとって他リポジトリのものなので、そのスロットを保持する。
      expect(backend.view).toHaveBeenCalledTimes(1);
      expect(backend.view).toHaveBeenCalledWith('jspt/agentic_coding', 500);
      const prs = await readSessionPrs(prPath);
      const collided = prs?.find((p) => p.number === 26430560);
      expect(collided?.url).toBe(
        'https://github.com/elsewhere/other/pull/26430560',
      );
      expect(prs).toHaveLength(SESSION_PR_LIST_LIMIT);
    });

    // 【補足】検証内容: 上限いっぱいのサイドカーに新しい MR が加わると、再計画されたエントリ
    // （位置が最も古い番号 1）が追い出され、新しい MR 11 が入ること。既存エントリの再確認 view は発生しない。
    it('evicts a re-planned entry when a full sidecar gains a new MR', async () => {
      aoneOrigin();
      // A long-lived session at the cap: number 1 is re-offered this run,
      // MR 11 does not exist in the sidecar yet. Every entry is a review
      // binding, so the cap trims by position.
      //
      // 日本語
      // 上限に達した長寿命のセッション: 番号 1 はこの実行で再提示され、MR 11 はまだサイドカーに無い。
      // すべてのエントリが review バインディングなので、上限による切り詰めは位置で行われる。
      await seedReviewedNumbers(SESSION_A, 1, 1);
      await seedReviewedNumbers(SESSION_A, 11, 11);
      const prPath = sessionService.getPrSessionPathForArchiveState(
        SESSION_A,
        'active',
      );
      await fsp.mkdir(path.dirname(prPath), { recursive: true });
      await fsp.writeFile(
        prPath,
        JSON.stringify({
          prs: Array.from({ length: SESSION_PR_LIST_LIMIT }, (_, i) => ({
            number: i + 1,
            url: `https://code.alibaba-inc.com/jspt/agentic_coding/codereview/${i + 1}`,
            createdAt: '2026-08-01T00:00:00.000Z',
            state: 'merged',
            source: 'review',
          })),
        }),
        'utf8',
      );
      const view = vi.fn(async (repoPath: string, id: number) => ({
        number: id,
        url: `https://code.alibaba-inc.com/${repoPath}/codereview/${id}`,
        state: 'merged' as const,
      }));
      const backend = fakeAoneBackend({ view });

      const result = await backfillWorkspaceSessionPrs(
        runtime,
        undefined,
        undefined,
        { aoneBackend: backend },
      );

      // The existing entries match the exact detailUrl shape of this
      // repoPath, so the closed identity guard classifies them own — and
      // trimmable — WITHOUT a re-attestation view; the only view is the
      // new binding's. Without the shape check every entry counted
      // foreign, slots fell to zero, and the new MR was overLimit forever.
      //
      // 日本語
      // 既存エントリはこの repoPath の detailUrl の形と完全に一致するので、閉じた同一性ガードは
      // 再確認の view なしでそれらを自リポジトリのもの——したがって切り詰め可能——と分類する。
      // view は新しいバインディングの 1 回だけ。形のチェックが無いと全エントリが他リポジトリ扱いになり、
      // 空きスロットが 0 になって、新しい MR は永遠に overLimit のままだった。
      expect(view).toHaveBeenCalledTimes(1);
      expect(view).toHaveBeenCalledWith('jspt/agentic_coding', 11);
      expect(result).toMatchObject({
        bound: 1,
        overLimit: 1,
        platform: 'aone',
      });
      const prs = await readSessionPrs(prPath);
      expect(prs?.map((p) => p.number)).toEqual([
        2, 3, 4, 5, 6, 7, 8, 9, 10, 11,
      ]);
    });

    // 【補足】検証内容: Aone 対応前に捏造された `/pull/` 形式の古いバインディングを mr view で修復し、
    // createdAt を保ったまま正しい codereview URL と状態に書き換えること（bound は増えず written が 1）。
    it('repairs a legacy fabricated /pull/ binding via mr view', async () => {
      aoneOrigin();
      await seedSession(SESSION_A);
      await seedWorktreeSidecar(SESSION_A, 'pr-777', 'wt-local-only');
      // The pre-Aone backfill persisted this fabricated shape; without
      // repair its state stays frozen and burns one view call per refresh
      // sweep.
      //
      // 日本語
      // Aone 対応前のバックフィルがこの捏造された形を永続化していた。修復しないと状態が凍結したままになり、
      // 更新の一括処理（refresh sweep）のたびに view 呼び出しを 1 回浪費する。
      const prPath = sessionService.getPrSessionPathForArchiveState(
        SESSION_A,
        'active',
      );
      const seeded = await upsertSessionPr(prPath, {
        number: 777,
        url: 'https://gitlab.alibaba-inc.com/jspt/agentic_coding/pull/777',
        source: 'worktree',
      });

      const result = await backfillWorkspaceSessionPrs(
        runtime,
        undefined,
        undefined,
        { aoneBackend: fakeAoneBackend() },
      );

      expect(result).toMatchObject({
        platform: 'aone',
        bound: 0,
        written: 1,
      });
      const prs = await readSessionPrs(prPath);
      expect(prs).toEqual([
        {
          number: 777,
          url: 'https://code.alibaba-inc.com/jspt/agentic_coding/codereview/777',
          createdAt: seeded[0]?.createdAt,
          state: 'merged',
          source: 'worktree',
        },
      ]);
    });

    // 【補足】検証内容: mr view が失敗した場合、捏造された古いバインディングは修復も削除もされず、
    // そのまま（written: 0）残ること。失敗時に壊すより、次回の修復機会を待つ設計。
    it('leaves a legacy fabricated binding untouched when mr view fails', async () => {
      aoneOrigin();
      await seedSession(SESSION_A);
      await seedWorktreeSidecar(SESSION_A, 'pr-888', 'wt-local-only');
      const prPath = sessionService.getPrSessionPathForArchiveState(
        SESSION_A,
        'active',
      );
      const seeded = await upsertSessionPr(prPath, {
        number: 888,
        url: 'https://gitlab.alibaba-inc.com/jspt/agentic_coding/pull/888',
      });
      const backend = fakeAoneBackend({
        view: vi.fn(async () => {
          throw new AoneCommandError('403 Forbidden');
        }),
      });

      const result = await backfillWorkspaceSessionPrs(
        runtime,
        undefined,
        undefined,
        { aoneBackend: backend },
      );

      expect(result).toMatchObject({ bound: 0, written: 0, platform: 'aone' });
      const prs = await readSessionPrs(prPath);
      expect(prs).toEqual([
        {
          number: 888,
          url: 'https://gitlab.alibaba-inc.com/jspt/agentic_coding/pull/888',
          createdAt: seeded[0]?.createdAt,
        },
      ]);
    });

    // 【補足】検証内容: 今回の計画に含まれない捏造エントリ（999）も、計画済みバインディング（500）と
    // 並行して修復されること。修復は計画対象だけでなく既存の全エントリを走査する。
    it('repairs an unplanned fabricated entry alongside a planned binding', async () => {
      aoneOrigin();
      // The fabricated number sits OUTSIDE this run's planned list while a
      // reviewed number binds — repair iterates every existing entry,
      // never just the planned ones.
      //
      // 日本語
      // 捏造された番号はこの実行の計画リストの「外」にあり、レビューした番号がバインドされる——
      // 修復は計画済みのものだけでなく、既存のすべてのエントリを走査しなければならない。
      await seedReviewedNumbers(SESSION_A, 500, 500);
      const prPath = sessionService.getPrSessionPathForArchiveState(
        SESSION_A,
        'active',
      );
      const seeded = await upsertSessionPr(prPath, {
        number: 999,
        url: 'https://gitlab.alibaba-inc.com/jspt/agentic_coding/pull/999',
      });
      const backend = fakeAoneBackend({
        view: vi.fn(async (repoPath: string, id: number) => ({
          number: id,
          url: `https://code.alibaba-inc.com/${repoPath}/codereview/${id}`,
          state: id === 500 ? ('open' as const) : ('merged' as const),
        })),
      });

      const result = await backfillWorkspaceSessionPrs(
        runtime,
        undefined,
        undefined,
        { aoneBackend: backend },
      );

      expect(result).toMatchObject({ bound: 1, platform: 'aone' });
      const prs = await readSessionPrs(prPath);
      expect(prs).toEqual([
        {
          number: 999,
          url: 'https://code.alibaba-inc.com/jspt/agentic_coding/codereview/999',
          createdAt: seeded[0]?.createdAt,
          state: 'merged',
        },
        {
          number: 500,
          url: 'https://code.alibaba-inc.com/jspt/agentic_coding/codereview/500',
          createdAt: expect.any(String),
          state: 'open',
          source: 'review',
          role: 'review',
        },
      ]);
    });

    // 【補足】検証内容: 計画対象が 1 つも無い実行でも、捏造された古いバインディングの修復は行われること。
    it('repairs a legacy fabricated binding when nothing is planned this run', async () => {
      aoneOrigin();
      // No worktree sidecar and no /review command: nothing is planned —
      // repair must still run, or the fabricated entry stays frozen and
      // burns one capped view call per refresh sweep, forever.
      //
      // 日本語
      // ワークツリーのサイドカーも /review コマンドも無い: 何も計画されない——それでも修復は
      // 実行されなければならない。さもないと捏造エントリが凍結されたままになり、更新の一括処理の
      // たびに上限付きの view 呼び出しを 1 回ずつ、永遠に浪費し続ける。
      await seedSession(SESSION_A);
      const prPath = sessionService.getPrSessionPathForArchiveState(
        SESSION_A,
        'active',
      );
      const seeded = await upsertSessionPr(prPath, {
        number: 777,
        url: 'https://gitlab.alibaba-inc.com/jspt/agentic_coding/pull/777',
      });
      const view = vi.fn(async (repoPath: string, id: number) => ({
        number: id,
        url: `https://code.alibaba-inc.com/${repoPath}/codereview/${id}`,
        state: 'merged' as const,
      }));

      const result = await backfillWorkspaceSessionPrs(
        runtime,
        undefined,
        undefined,
        { aoneBackend: fakeAoneBackend({ view }) },
      );

      expect(view).toHaveBeenCalledWith('jspt/agentic_coding', 777);
      expect(result).toMatchObject({
        scanned: 1,
        bound: 0,
        written: 1,
        platform: 'aone',
      });
      const prs = await readSessionPrs(prPath);
      expect(prs).toEqual([
        {
          number: 777,
          url: 'https://code.alibaba-inc.com/jspt/agentic_coding/codereview/777',
          createdAt: seeded[0]?.createdAt,
          state: 'merged',
        },
      ]);
    });
  });
  // 【補足】検証内容: gh が draft と返した PR は、サイドカーには 'open' として保存されること。
  it('persists a draft PR as open', async () => {
    // The sidecar snapshot has no 'draft' variant, and isValidSessionPr
    // rejects it — a persisted 'draft' would hide the session's bindings.
    //
    // 日本語
    // サイドカーのスナップショットには 'draft' という値が無く、isValidSessionPr もそれを拒否する——
    // 'draft' を永続化するとセッションのバインディング全体が見えなくなってしまう。
    await seedReviewedNumbers(SESSION_A, 44, 44);
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(44, 'b-1', 'draft')],
    });

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result).toMatchObject({ scanned: 1, bound: 1 });
    const prs = await readSessionPrs(
      sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
    );
    expect(prs?.[0]).toMatchObject({ number: 44, state: 'open' });
  });

  // 【補足】検証内容: gh が使えずリモートも解決できないとき、未解決の候補が複数あっても
  // fetchRemoteWebUrl（git リモートの取得）はワークスペースあたり 1 回しか呼ばれないこと（メモ化）。
  it('resolves the git remote at most once per workspace', async () => {
    // With gh unavailable and no resolvable remote, three unresolved
    // convention candidates must cost one remote lookup, not one per
    // session.
    //
    // 日本語
    // gh が使えず解決可能なリモートも無い状況では、未解決の規約候補が 3 つあっても、
    // リモートの取得はセッションごとではなく 1 回で済まなければならない。
    await seedSession(SESSION_B);
    await seedWorktreeSidecar(SESSION_B, 'pr-1', 'worktree-pr-1');
    await seedSession(SESSION_C);
    await seedWorktreeSidecar(SESSION_C, 'pr-2', 'worktree-pr-2');
    await seedSession(SESSION_D);
    await seedWorktreeSidecar(SESSION_D, 'pr-3', 'worktree-pr-3');
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'cli_unavailable',
    });
    fetchRemoteWebUrlMock.mockResolvedValue(undefined);

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result).toMatchObject({ bound: 0, unresolved: 3 });
    // An unresolved convention number must not reach a write: a url-less
    // entry fails isValidSessionPr and would void the whole sidecar.
    //
    // 日本語
    // 未解決の規約番号は書き込みに到達してはならない: URL の無いエントリは isValidSessionPr に
    // 失敗し、サイドカー全体を無効にしてしまう。
    expect(
      await readSessionPrs(
        sessionService.getPrSessionPathForArchiveState(SESSION_B, 'active'),
      ),
    ).toBeNull();
    expect(fetchRemoteWebUrlMock).toHaveBeenCalledTimes(1);
  });

  // 【補足】検証内容: gh が使えない（cli_unavailable）とき、git の origin から
  // https://github.com/o/r/pull/<N> を組み立てるフォールバックでバインドし、ghAvailable: false を返すこと。
  it('falls back to the remote web URL when gh is unavailable', async () => {
    execSync('git init', { cwd: workspaceCwd, stdio: 'pipe' });
    execSync('git remote add origin git@github.com:o/r.git', {
      cwd: workspaceCwd,
      stdio: 'pipe',
    });
    await seedSession(SESSION_B);
    await seedWorktreeSidecar(SESSION_B, 'pr-7', 'worktree-pr-7');
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'cli_unavailable',
    });

    const result = await backfillWorkspaceSessionPrs(runtime);

    // A failed gh fetch degrades to the git-remote fallback — the result
    // must say so, or a degraded run is indistinguishable from an empty one.
    //
    // 日本語
    // gh の取得失敗は git リモートによるフォールバックに劣化する——結果にそれを示さないと、
    // 劣化した実行と空の実行を区別できない。
    expect(result).toMatchObject({
      bound: 1,
      unresolved: 0,
      ghAvailable: false,
    });
    const prs = await readSessionPrs(
      sessionService.getPrSessionPathForArchiveState(SESSION_B, 'active'),
    );
    expect(prs?.[0]).toMatchObject({
      number: 7,
      url: 'https://github.com/o/r/pull/7',
    });
  });

  // 【補足】検証内容: 来歴（source）を持たない古い規約番号のエントリに、1 度だけ source: 'worktree' を
  // その場で付与（マイグレーション書き込み）し、2 回目の実行ではファイルを一切書き換えないこと（冪等性）。
  it('records provenance on a pre-provenance convention occupant once, then rewrites nothing', async () => {
    await seedSession(SESSION_D);
    await seedWorktreeSidecar(SESSION_D, 'pr-123', 'worktree-pr-123');
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_D,
      'active',
    );
    await fsp.mkdir(path.dirname(prPath), { recursive: true });
    await fsp.writeFile(
      prPath,
      JSON.stringify({
        prs: [
          {
            number: 123,
            url: 'https://github.com/o/r/pull/123',
            createdAt: '2026-08-01T00:00:00.000Z',
          },
        ],
      }),
      'utf8',
    );
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(123, 'worktree-pr-123')],
    });

    // The occupant is the session's own convention PR persisted before
    // provenance was recorded: the run promotes it in place (url,
    // createdAt, position untouched) so every capped writer ranks it the
    // way this planner does — one migration write, no binding.
    //
    // 日本語
    // この既存エントリ（occupant）は、来歴が記録されるようになる前に永続化された、セッション自身の
    // 規約 PR である: 実行はそれをその場で昇格させる（url・createdAt・位置は変えない）。これにより
    // 上限付きのすべての書き込み処理が、このプランナーと同じ順位付けをするようになる——
    // マイグレーションの書き込みが 1 回、新規バインドは無し。
    const result = await backfillWorkspaceSessionPrs(runtime);
    expect(result).toMatchObject({ bound: 0, alreadyBound: 1, written: 1 });
    expect(await readSessionPrs(prPath)).toEqual([
      {
        number: 123,
        url: 'https://github.com/o/r/pull/123',
        createdAt: '2026-08-01T00:00:00.000Z',
        source: 'worktree',
      },
    ]);

    const before = await fsp.readFile(prPath, 'utf8');
    const again = await backfillWorkspaceSessionPrs(runtime);
    expect(again).toMatchObject({ bound: 0, alreadyBound: 1, written: 0 });
    expect(await fsp.readFile(prPath, 'utf8')).toBe(before);
  });

  // 【補足】検証内容: フォーク（fork）チェックアウトで、既存エントリの URL が親リポジトリの PR の場合、
  // 帰属情報（fetchAttributionRepoKeys の parent）で確認された親ページによってのみ同一性が証明され、
  // 昇格されること。親が確認できない（別リポジトリのページ）場合は昇格しないこと。
  it('promotes a fork-layout convention occupant attested by the trusted parent page', async () => {
    // On a fork checkout the occupant's url is the PARENT repo's PR:
    // numberToUrl is gated to the fork's key and the remote shape is the
    // fork's, so only the confirmed parent page can attest the identity —
    // without that disjunct the promotion never lands in this layout and
    // the session's own PR stays evictable by every capped writer.
    //
    // 日本語
    // フォークのチェックアウトでは、既存エントリの url は「親」リポジトリの PR になる:
    // numberToUrl はフォークのキーでゲートされ、リモートの形もフォークのものなので、同一性を
    // 証明できるのは確認済みの親ページだけ——この条件（選言）が無いと、この構成では昇格が
    // 決して起こらず、セッション自身の PR が上限付きの書き込み処理のたびに追い出されうる状態のままになる。
    await seedSession(SESSION_A);
    await seedWorktreeSidecar(SESSION_A, 'pr-100', 'worktree-pr-100');
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    await fsp.mkdir(path.dirname(prPath), { recursive: true });
    await fsp.writeFile(
      prPath,
      JSON.stringify({
        prs: [
          {
            number: 100,
            url: 'https://github.com/parent/repo/pull/100',
            createdAt: '2026-08-01T00:00:00.000Z',
            source: 'review',
          },
        ],
      }),
      'utf8',
    );
    fetchRemoteWebUrlMock.mockResolvedValue('https://github.com/me/fork');
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [
        {
          ...pr(100, 'worktree-pr-100'),
          url: 'https://github.com/parent/repo/pull/100',
        },
      ],
    });
    fetchAttributionRepoKeysMock.mockResolvedValue({
      resolved: 'github.com/me/fork',
      parent: 'github.com/parent/repo',
    });

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result).toMatchObject({ bound: 0, alreadyBound: 1, written: 1 });
    expect(await readSessionPrs(prPath)).toEqual([
      {
        number: 100,
        url: 'https://github.com/parent/repo/pull/100',
        createdAt: '2026-08-01T00:00:00.000Z',
        source: 'worktree',
      },
    ]);
    // A DIVERGENT page must not attest: same shape, but attribution does
    // not confirm the parent — the occupant stays untouched.
    //
    // 日本語
    // 「食い違った」ページは証明に使ってはならない: 形は同じだが、帰属情報が親を確認しない——
    // 既存エントリはそのまま変更されない。
    await fsp.writeFile(
      prPath,
      JSON.stringify({
        prs: [
          {
            number: 100,
            url: 'https://github.com/stranger/repoB/pull/100',
            createdAt: '2026-08-01T00:00:00.000Z',
            source: 'review',
          },
        ],
      }),
      'utf8',
    );
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [
        {
          ...pr(100, 'worktree-pr-100'),
          url: 'https://github.com/stranger/repoB/pull/100',
        },
      ],
    });
    fetchAttributionRepoKeysMock.mockResolvedValue({
      resolved: 'github.com/me/fork',
    });
    const divergent = await backfillWorkspaceSessionPrs(runtime);
    expect(divergent).toMatchObject({ written: 0 });
    expect((await readSessionPrs(prPath))?.[0]?.source).toBe('review');
  });

  // 【補足】検証内容: この実行で同一性を証明できない既存エントリ（別リポジトリの同じ番号）は、
  // gh が使えない場合も、gh が別 URL を示した場合も、決して昇格されず書き換えられないこと。
  it('never promotes an occupant whose identity this run cannot attest', async () => {
    // A foreign same-numbered occupant sits at the convention number (a
    // divergent-page form or a dialog bind can put it there). With gh
    // unavailable the trim's same-PR check fails open — acceptable for
    // trimmability — but a provenance stamp is permanent: promoting this
    // entry would make a stranger's PR the session's highest-authority
    // binding, evicting its genuine bindings and blocking this repo's PR
    // 100 forever. Without attested identity the entry is left untouched.
    //
    // 日本語
    // 他リポジトリの同じ番号のエントリが規約番号の位置にある（食い違ったページの形式や
    // ダイアログでのバインドでそうなりうる）。gh が使えないと、切り詰め時の「同じ PR か」の判定は
    // 安全側に開く（fail open）——切り詰め可能性にとってはそれで許容できる——が、来歴の刻印は
    // 永続的である: このエントリを昇格すると、見知らぬ人の PR がセッションで最も権威の高い
    // バインディングになり、本物のバインディングを追い出し、このリポジトリの PR 100 を永遠に
    // ブロックしてしまう。同一性が証明されなければ、エントリには手を付けない。
    await seedSession(SESSION_A);
    await seedWorktreeSidecar(SESSION_A, 'pr-100', 'worktree-pr-100');
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    await fsp.mkdir(path.dirname(prPath), { recursive: true });
    await fsp.writeFile(
      prPath,
      JSON.stringify({
        prs: [
          {
            number: 100,
            url: 'https://github.com/stranger/other/pull/100',
            createdAt: '2026-08-01T00:00:00.000Z',
            source: 'review',
          },
        ],
      }),
      'utf8',
    );
    fetchGitHubPullRequestsMock.mockResolvedValue({ kind: 'cli_unavailable' });
    const before = await fsp.readFile(prPath, 'utf8');

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result).toMatchObject({ bound: 0, alreadyBound: 1, written: 0 });
    expect(await fsp.readFile(prPath, 'utf8')).toBe(before);

    // Once gh attests this repo's PR 100 at another url, the foreign entry
    // is not the same PR: it keeps its slot as a foreign occupant, still
    // unpromoted, and the convention number counts as displaced.
    //
    // 日本語
    // gh がこのリポジトリの PR 100 を別の url で証明したら、他リポジトリのエントリは同じ PR ではない:
    // 他リポジトリの占有者としてスロットを保持したまま昇格もされず、規約番号は「押し出された」扱いになる。
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(100, 'worktree-pr-100')],
    });
    const attested = await backfillWorkspaceSessionPrs(runtime);
    expect(attested).toMatchObject({ bound: 0, written: 0 });
    expect(await fsp.readFile(prPath, 'utf8')).toBe(before);
  });

  // 【補足】検証内容: `/review` で review としてバインドされた番号が、後でワークツリー規約にも該当した場合は
  // worktree へ昇格されること。逆に、来歴の無い（古い）エントリへの `/review` 再言及は降格にならず何も書かないこと。
  it('promotes a reviewed occupant the session now exists for, never the reverse', async () => {
    // `/review 100` bound 100 as a review; the session later gained the
    // `pr-100` worktree association. The planner protects the number at
    // convention rank, so the persisted entry must carry that rank too —
    // otherwise the next capped upsert evicts the session's own PR first.
    // A `/review` re-mention of a pre-provenance entry is NOT an upgrade
    // on the ladder (review ranks below unknown provenance) and writes
    // nothing. gh is unavailable: the entry's own `<remote>/pull/100`
    // shape attests its identity offline.
    //
    // 日本語
    // `/review 100` が 100 を review としてバインドし、その後セッションが `pr-100` ワークツリーと
    // 結びついた。プランナーはこの番号を規約の順位で保護するので、永続化されたエントリも同じ順位を
    // 持たなければならない——さもないと次の上限付き upsert がセッション自身の PR を真っ先に追い出す。
    // 来歴の無いエントリへの `/review` 再言及は、優先度ラダー上の格上げではない（review は来歴不明より
    // 下位）ので何も書かない。gh は使えない: エントリ自身の `<remote>/pull/100` という形が、
    // オフラインでその同一性を証明する。
    await seedSession(SESSION_A);
    await seedWorktreeSidecar(SESSION_A, 'pr-100', 'worktree-pr-100');
    await seedReviewedNumbers(SESSION_A, 100, 100);
    await seedReviewedNumbers(SESSION_A, 7, 7);
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    await fsp.mkdir(path.dirname(prPath), { recursive: true });
    await fsp.writeFile(
      prPath,
      JSON.stringify({
        prs: [
          {
            number: 7,
            url: 'https://github.com/o/r/pull/7',
            createdAt: '2026-08-01T00:00:00.000Z',
          },
          {
            number: 100,
            url: 'https://github.com/o/r/pull/100',
            createdAt: '2026-08-01T00:00:01.000Z',
            state: 'open',
            source: 'review',
          },
        ],
      }),
      'utf8',
    );
    fetchGitHubPullRequestsMock.mockResolvedValue({ kind: 'cli_unavailable' });

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result).toMatchObject({ bound: 0, alreadyBound: 2, written: 1 });
    expect(await readSessionPrs(prPath)).toEqual([
      {
        number: 7,
        url: 'https://github.com/o/r/pull/7',
        createdAt: '2026-08-01T00:00:00.000Z',
      },
      {
        number: 100,
        url: 'https://github.com/o/r/pull/100',
        createdAt: '2026-08-01T00:00:01.000Z',
        state: 'open',
        source: 'worktree',
      },
    ]);
  });

  // 【補足】検証内容: ワークツリーのサイドカーもコマンドも無いセッションはスキャンはされるがバインドされず、
  // 候補が 1 つも無ければ gh（fetchGitHubPullRequests）を起動すらしないこと。
  it('scans sessions without worktree sidecars without binding them', async () => {
    await seedSession(SESSION_E);
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [],
    });

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result).toMatchObject({
      scanned: 1,
      bound: 0,
      alreadyBound: 0,
      unresolved: 0,
    });
    // No candidates — gh must not be spawned at all.
    // 候補が無い——gh を一切起動してはならない。
    fetchGitHubPullRequestsMock.mockResolvedValue({ kind: 'not_a_repo' });
    await seedSession(SESSION_F);
    await backfillWorkspaceSessionPrs(runtime);
    expect(fetchGitHubPullRequestsMock).not.toHaveBeenCalled();
  });

  // 【補足】検証内容: 規約に合わない slug/ブランチ（my-thing）のセッションは何も変更されないこと。
  it('leaves sessions with no resolvable PR untouched', async () => {
    await seedSession(SESSION_G);
    await seedWorktreeSidecar(SESSION_G, 'my-thing', 'worktree-my-thing');
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [],
    });

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result).toMatchObject({ scanned: 1, bound: 0, unresolved: 0 });
  });

  // 【補足】検証内容: 12 個の `/review` があっても、サイドカーの上限（SESSION_PR_LIST_LIMIT = 10）までしか
  // バインドせず（古い順に 1, 2 が溢れる）、再実行しても結果が変わらない（冪等）こと。
  it('binds at most the sidecar cap and stays idempotent across runs', async () => {
    await seedSession(SESSION_A);
    await seedReviewedNumbers(SESSION_A, 1, 12);
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: Array.from({ length: 12 }, (_, i) =>
        pr(i + 1, `b-${i + 1}`),
      ),
    });

    const first = await backfillWorkspaceSessionPrs(runtime);
    expect(first).toMatchObject({ bound: 10, overLimit: 2 });
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    const afterFirst = await readSessionPrs(prPath);
    expect(afterFirst?.map((entry) => entry.number)).toEqual([
      3, 4, 5, 6, 7, 8, 9, 10, 11, 12,
    ]);

    const second = await backfillWorkspaceSessionPrs(runtime);
    expect(second).toMatchObject({
      bound: 0,
      alreadyBound: 10,
      overLimit: 2,
    });
    expect(await readSessionPrs(prPath)).toEqual(afterFirst);
  });

  // 【補足】検証内容: セッション一覧の 1 ページ（1000 件）を超える 1001 セッションのワークスペースでも、
  // 全件がスキャンされ、2 ページ目に相当する最古のセッションのバインディングも書き込まれること。
  it('scans every session of a workspace beyond one listing page', async () => {
    // The sweep enumerates every persisted session; a workspace with more
    // than a thousand sessions must be scanned and bound in full — a scan
    // that stops at the first page would silently backfill only it.
    //
    // 日本語
    // 一括処理（sweep）は永続化された全セッションを列挙する。1000 を超えるセッションを持つ
    // ワークスペースも全件スキャン・バインドされなければならない——最初のページで止まるスキャンだと、
    // そのページ分だけを黙ってバックフィルすることになる。
    const chatsDir = path.join(
      new Storage(workspaceCwd).getProjectDir(),
      'chats',
    );
    await fsp.mkdir(chatsDir, { recursive: true });
    const total = 1001;
    const baseSeconds = Math.floor(Date.now() / 1000) - total - 10;
    for (let chunk = 0; chunk < total; chunk += 100) {
      const batch: Array<Promise<unknown>> = [];
      for (let i = chunk; i < Math.min(chunk + 100, total); i++) {
        const sessionId = `00000000-0000-4000-8000-${i
          .toString(16)
          .padStart(12, '0')}`;
        const filePath = path.join(chatsDir, `${sessionId}.jsonl`);
        batch.push(
          fsp
            .writeFile(
              filePath,
              `${JSON.stringify({
                uuid: `${sessionId}-user-1`,
                parentUuid: null,
                sessionId,
                timestamp: '2026-08-01T00:00:00.000Z',
                type: 'user',
                message: { role: 'user', parts: [{ text: 'hello' }] },
                cwd: workspaceCwd,
              })}\n`,
              'utf8',
            )
            // Distinct mtimes; the mtime-tie hazard has its own test below.
            // mtime（更新時刻）はすべて異なる値にする。mtime が同値になる危険は下の専用テストで扱う。
            .then(() => fsp.utimes(filePath, baseSeconds + i, baseSeconds + i)),
        );
      }
      await Promise.all(batch);
    }
    // The only convention binding sits on the oldest session — page 2 of
    // the 1000-entry cursor.
    //
    // 日本語
    // 唯一の規約バインディングは最も古いセッションにある——1000 件単位カーソルの 2 ページ目。
    await seedWorktreeSidecar(
      '00000000-0000-4000-8000-000000000000',
      'pr-9',
      'worktree-pr-9',
    );
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(9, 'worktree-pr-9')],
    });

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result).toMatchObject({ scanned: 1001, bound: 1 });
    expect(
      await readSessionPrs(
        sessionService.getPrSessionPathForArchiveState(
          '00000000-0000-4000-8000-000000000000',
          'active',
        ),
      ),
    ).not.toBeNull();
  }, 30000);

  // 【補足】検証内容: 旧来のページ境界をまたいで mtime が同値のセッションがあっても、取りこぼさず両方を
  // スキャン・バインドすること（ページングをせずに全件列挙する実装であることの回帰テスト）。
  it('scans sessions whose mtime ties across the old page boundary', async () => {
    // listSessions pages with a strict `mtime < cursor` filter and returns
    // the page's last mtime as the cursor — sessions tied with that entry
    // are filtered out on every run, the hazard findSessionsByTitle
    // documents for not paging listSessions. Two files tied across the
    // 1000-entry boundary must both be scanned and bound.
    //
    // 日本語
    // listSessions は厳密な `mtime < cursor` フィルタでページングし、ページ最後の mtime をカーソルとして
    // 返す——そのエントリと mtime が同値のセッションは毎回フィルタで落とされる。これは findSessionsByTitle が
    // listSessions をページングしない理由として文書化している危険である。1000 件の境界をまたいで
    // 同値になった 2 ファイルは、両方ともスキャン・バインドされなければならない。
    const chatsDir = path.join(
      new Storage(workspaceCwd).getProjectDir(),
      'chats',
    );
    await fsp.mkdir(chatsDir, { recursive: true });
    const total = 1001;
    const baseSeconds = Math.floor(Date.now() / 1000) - total - 10;
    for (let chunk = 0; chunk < total; chunk += 100) {
      const batch: Array<Promise<unknown>> = [];
      for (let i = chunk; i < Math.min(chunk + 100, total); i++) {
        const sessionId = `00000000-0000-4000-8000-${i
          .toString(16)
          .padStart(12, '0')}`;
        const filePath = path.join(chatsDir, `${sessionId}.jsonl`);
        batch.push(
          fsp
            .writeFile(
              filePath,
              `${JSON.stringify({
                uuid: `${sessionId}-user-1`,
                parentUuid: null,
                sessionId,
                timestamp: '2026-08-01T00:00:00.000Z',
                type: 'user',
                message: { role: 'user', parts: [{ text: 'hello' }] },
                cwd: workspaceCwd,
              })}\n`,
              'utf8',
            )
            // Sessions 0 and 1 share an mtime; every other file is
            // distinct, so the tied pair straddles the boundary.
            //
            // 日本語
            // セッション 0 と 1 は同じ mtime を共有する。他のファイルはすべて異なるので、
            // 同値のペアが境界をまたぐことになる。
            .then(() =>
              fsp.utimes(
                filePath,
                i <= 1 ? baseSeconds : baseSeconds + i,
                i <= 1 ? baseSeconds : baseSeconds + i,
              ),
            ),
        );
      }
      await Promise.all(batch);
    }
    // Each twin carries a convention binding: whichever side of the lost
    // listing page one lands on, its binding must still be persisted.
    //
    // 日本語
    // 双子のそれぞれが規約バインディングを持つ: 失われる一覧ページのどちら側に入っても、
    // そのバインディングは永続化されなければならない。
    await seedWorktreeSidecar(
      '00000000-0000-4000-8000-000000000000',
      'pr-9',
      'worktree-pr-9',
    );
    await seedWorktreeSidecar(
      '00000000-0000-4000-8000-000000000001',
      'pr-10',
      'worktree-pr-10',
    );
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(9, 'worktree-pr-9'), pr(10, 'worktree-pr-10')],
    });

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result).toMatchObject({ scanned: 1001, bound: 2 });
    expect(
      await readSessionPrs(
        sessionService.getPrSessionPathForArchiveState(
          '00000000-0000-4000-8000-000000000000',
          'active',
        ),
      ),
    ).not.toBeNull();
    expect(
      await readSessionPrs(
        sessionService.getPrSessionPathForArchiveState(
          '00000000-0000-4000-8000-000000000001',
          'active',
        ),
      ),
    ).not.toBeNull();
  }, 30000);

  // 【補足】検証内容: 候補（レビュー 12 件＋規約番号 50）が上限を超えても、規約番号 50 は追い出されず、
  // 計画の最後に置かれてサイドカーで最も新しいエントリになること。
  it('keeps the convention number bound when candidates exceed the cap', async () => {
    await seedSession(SESSION_A);
    await seedReviewedNumbers(SESSION_A, 1, 12);
    await seedWorktreeSidecar(SESSION_A, 'pr-50', 'worktree-pr-50');
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [
        pr(50, 'worktree-pr-50'),
        ...Array.from({ length: 12 }, (_, i) => pr(i + 1, `b-${i + 1}`)),
      ],
    });

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result).toMatchObject({ bound: 10, overLimit: 3 });
    const prs = await readSessionPrs(
      sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
    );
    // The pr-<N> slug names the session's own PR — the cap slice must not
    // evict it in favor of reviewed numbers, and it is planned last so
    // it stays the sidecar's newest entry.
    //
    // 日本語
    // pr-<N> の slug はセッション自身の PR を指す——上限による切り出しで、レビューした番号を
    // 優先してそれを追い出してはならない。また計画の最後に置かれるので、サイドカーの最新エントリのままになる。
    expect(prs?.map((entry) => entry.number)).toEqual([
      4, 5, 6, 7, 8, 9, 10, 11, 12, 50,
    ]);
  });

  // 【補足】検証内容: 後の実行で新しい候補（13）が加わったとき、追い出されるのは古いレビュー番号であり、
  // 規約番号 50 は残り続けること。
  it('keeps the convention number bound when a later run adds a candidate', async () => {
    await seedSession(SESSION_A);
    await seedReviewedNumbers(SESSION_A, 1, 12);
    await seedWorktreeSidecar(SESSION_A, 'pr-50', 'worktree-pr-50');
    const fetchFor = (branchCount: number) =>
      fetchGitHubPullRequestsMock.mockResolvedValue({
        kind: 'ok',
        pullRequests: [
          pr(50, 'worktree-pr-50'),
          ...Array.from({ length: branchCount }, (_, i) =>
            pr(i + 1, `b-${i + 1}`),
          ),
        ],
      });
    fetchFor(12);
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );

    await backfillWorkspaceSessionPrs(runtime);
    expect(
      (await readSessionPrs(prPath))?.map((entry) => entry.number),
    ).toContain(50);

    // A new branch appears in the transcript and gh knows its PR: the new
    // binding must evict a reviewed number, not the convention one.
    //
    // 日本語
    // トランスクリプトに新しいブランチが現れ、gh がその PR を知っている: 新しいバインディングは
    // 規約の番号ではなく、レビューした番号を追い出さなければならない。
    // 【注意: 実装との差異】「新しいブランチ」とあるが、実際には seedReviewedNumbers で `/review 13` を追記している（ブランチ対応付けは削除済み）。
    await seedReviewedNumbers(SESSION_A, 13, 13);
    fetchFor(13);

    const second = await backfillWorkspaceSessionPrs(runtime);

    expect(second).toMatchObject({ bound: 1, alreadyBound: 9 });
    expect(
      (await readSessionPrs(prPath))?.map((entry) => entry.number),
    ).toContain(50);
  });

  // 【補足】検証内容: 上限未満の実行を 1 件ずつ積み重ねていった場合も、規約番号 50 は古い位置に
  // 取り残されず、上限を超える実行で最古のレビュー番号が追い出されて 50 が残ること。
  it('keeps the convention number bound across accumulating non-overflowing runs', async () => {
    await seedSession(SESSION_A);
    await seedWorktreeSidecar(SESSION_A, 'pr-50', 'worktree-pr-50');
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    const fetchFor = (branchCount: number) =>
      fetchGitHubPullRequestsMock.mockResolvedValue({
        kind: 'ok',
        pullRequests: [
          pr(50, 'worktree-pr-50'),
          ...Array.from({ length: branchCount }, (_, i) =>
            pr(i + 1, `b-${i + 1}`),
          ),
        ],
      });

    // The first run stays under the cap; the convention number must land as
    // the sidecar's newest entry, not its oldest...
    //
    // 日本語
    // 最初の実行は上限未満にとどまる。規約番号はサイドカーの最古ではなく最新のエントリとして
    // 入らなければならない……
    for (let i = 1; i <= 9; i++) {
      await seedReviewedNumbers(SESSION_A, i, i);
      fetchFor(i);
      await backfillWorkspaceSessionPrs(runtime);
    }
    expect(
      (await readSessionPrs(prPath))?.map((entry) => entry.number),
    ).toEqual([1, 50, 2, 3, 4, 5, 6, 7, 8, 9]);

    // ...so the run that crosses the cap evicts the oldest entry (a branch
    // mapping); the convention number stays bound.
    //
    // 日本語
    // ……そうすれば上限を超える実行では最古のエントリ（ブランチ対応付け）が追い出され、
    // 規約番号はバインドされたまま残る。
    // 【注意: 実装との差異】「ブランチ対応付け」とあるが、実際に追い出されるのは `/review` 由来の最古エントリ（1）。ブランチ対応付けは削除済みの旧情報源。
    await seedReviewedNumbers(SESSION_A, 10, 10);
    fetchFor(10);
    const last = await backfillWorkspaceSessionPrs(runtime);
    expect(last).toMatchObject({ bound: 1, alreadyBound: 9, overLimit: 1 });
    expect(
      (await readSessionPrs(prPath))?.map((entry) => entry.number),
    ).toEqual([50, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });

  // 【補足】検証内容: 修正前の実行で規約番号 50 が最古スロットに残っていても、上限による切り詰めで
  // 50 は追い出されず、レビュー番号同士の位置順で古いもの（1, 2）が追い出されること。
  it('keeps the convention number bound when a capped run trims the window', async () => {
    await seedSession(SESSION_A);
    await seedReviewedNumbers(SESSION_A, 1, 11);
    await seedWorktreeSidecar(SESSION_A, 'pr-50', 'worktree-pr-50');
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    // A pre-fix run left the convention number in the oldest slot; planning
    // counts it against the cap up front, so no write ever evicts it. The
    // occupants are review bindings, so the trim is positional among them.
    //
    // 日本語
    // 修正前の実行が規約番号を最古のスロットに残していた。計画段階で最初からそれを上限の枠に
    // 数えるので、どの書き込みもそれを追い出さない。他の占有者は review バインディングなので、
    // 切り詰めはそれらの間での位置順になる。
    await seedPrSidecar(
      SESSION_A,
      [50, 1, 2, 3, 4, 5, 6, 7, 8, 9],
      'active',
      'review',
    );
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [
        pr(50, 'worktree-pr-50'),
        ...Array.from({ length: 11 }, (_, i) => pr(i + 1, `b-${i + 1}`)),
      ],
    });

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result).toMatchObject({ bound: 2, alreadyBound: 8, overLimit: 2 });
    expect(
      (await readSessionPrs(prPath))?.map((entry) => entry.number),
    ).toEqual([50, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  });

  // 【補足】検証内容: 満杯のサイドカーに新しい番号が加わるとき、規約番号 50 と、この実行では再解決できない
  // ダイアログ由来の 99 は保持され、最古のレビュー番号 1 が追い出されること。
  it('keeps convention and dialog bindings when a new number joins a full sidecar', async () => {
    await seedSession(SESSION_A);
    await seedReviewedNumbers(SESSION_A, 1, 9);
    await seedWorktreeSidecar(SESSION_A, 'pr-50', 'worktree-pr-50');
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    // Already at the cap, with the convention number in the oldest slot and
    // a dialog-bound entry (99) this run cannot re-resolve; the new binding
    // displaces the oldest reviewed number, never 50 or 99.
    //
    // 日本語
    // すでに上限に達しており、規約番号が最古のスロットに、この実行では再解決できないダイアログ由来の
    // エントリ（99）がある。新しいバインディングは最古のレビュー番号を押し出し、50 や 99 は決して押し出さない。
    await seedPrSidecar(
      SESSION_A,
      [50, 1, 2, 3, 4, 5, 6, 7, 8, 99],
      'active',
      'review',
    );
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [
        pr(50, 'worktree-pr-50'),
        ...Array.from({ length: 9 }, (_, i) => pr(i + 1, `b-${i + 1}`)),
      ],
    });

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result).toMatchObject({ bound: 1, alreadyBound: 8, overLimit: 1 });
    expect(
      (await readSessionPrs(prPath))?.map((entry) => entry.number),
    ).toEqual([50, 2, 3, 4, 5, 6, 7, 8, 99, 9]);
  });

  // 【補足】検証内容: Git ダイアログで作られたバインディング（99）が、上限付きの実行を繰り返しても
  // 追い出されず、2 回目以降は結果が変わらない（溢れた番号が毎回 overLimit として報告されるだけ）こと。
  it('preserves dialog-created bindings across cascading capped runs', async () => {
    await seedSession(SESSION_A);
    await seedReviewedNumbers(SESSION_A, 1, 10);
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    // 99 was bound from the Git dialog and is never re-mentioned, so no
    // backfill run can ever re-resolve it — every run must plan around it
    // instead of evicting it. The reviewed occupants trim positionally.
    //
    // 日本語
    // 99 は Git ダイアログからバインドされ、二度と言及されないので、どのバックフィル実行でも
    // 再解決できない——毎回それを追い出すのではなく、それを避けて計画しなければならない。
    // レビュー由来の占有者は位置順で切り詰められる。
    await seedPrSidecar(
      SESSION_A,
      [1, 2, 3, 4, 5, 6, 7, 8, 9, 99],
      'active',
      'review',
    );
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: Array.from({ length: 10 }, (_, i) =>
        pr(i + 1, `b-${i + 1}`),
      ),
    });

    const first = await backfillWorkspaceSessionPrs(runtime);
    expect(first).toMatchObject({ bound: 1, alreadyBound: 8, overLimit: 1 });
    expect(
      (await readSessionPrs(prPath))?.map((entry) => entry.number),
    ).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 99, 10]);

    // Later runs stay idempotent: the displaced number is reported in
    // overLimit every time instead of cascading through the list.
    //
    // 日本語
    // 以降の実行は冪等のまま: 押し出された番号はリストを連鎖的に回っていくのではなく、
    // 毎回 overLimit として報告される。
    const second = await backfillWorkspaceSessionPrs(runtime);
    expect(second).toMatchObject({ bound: 0, alreadyBound: 9, overLimit: 1 });
    expect(
      (await readSessionPrs(prPath))?.map((entry) => entry.number),
    ).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 99, 10]);

    const third = await backfillWorkspaceSessionPrs(runtime);
    expect(third).toMatchObject({ bound: 0, alreadyBound: 9, overLimit: 1 });
  });

  // 【補足】検証内容: 上限による追い出しでサイドカーを書き換えたとき、実行中セッションのブリッジ側エントリ
  // （メモリ上のセッションサマリーの prs）も bridge.setSessionPrs で同期され、サイドバー一覧
  // （listWorkspaceSessionsForResponse）に追い出した番号が復活しないこと。
  it('syncs the live bridge entry when a capped plan evicts bindings', async () => {
    // The summary merge unions persisted sidecar and hydrated live entry by
    // number. An eviction that only rewrites the sidecar leaves the stale
    // entry resurrecting the evicted numbers until a daemon restart — the
    // rendered badge list even grows past the cap.
    //
    // 日本語
    // サマリーのマージ処理は、永続化されたサイドカーと、メモリに読み込まれた（hydrated）実行中エントリを
    // 番号で和集合にする。サイドカーだけを書き換える追い出しでは、古いエントリが残って追い出した番号を
    // デーモン再起動まで復活させ続ける——描画されるバッジ一覧が上限を超えて増えることさえある。
    await seedSession(SESSION_A);
    await seedReviewedNumbers(SESSION_A, 1, 12);
    await seedPrSidecar(
      SESSION_A,
      [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
      'active',
      'review',
    );
    // Models the real bridge: the live entry is hydrated from the full
    // sidecar (as a metadata PATCH does), and setSessionPrs overwrites it.
    //
    // 日本語
    // 本物のブリッジを模している: 実行中エントリは（メタデータ PATCH と同様に）サイドカー全体から
    // 読み込まれ、setSessionPrs がそれを上書きする。
    const hydrated = Array.from({ length: 10 }, (_, i) => ({
      number: i + 1,
      url: `https://github.com/o/r/pull/${i + 1}`,
    }));
    const liveSummary: {
      sessionId: string;
      workspaceCwd: string;
      createdAt: string;
      updatedAt: string;
      displayName: string;
      clientCount: number;
      hasActivePrompt: boolean;
      isArchived: boolean;
      prs: SessionPrInfo[];
    } = {
      sessionId: SESSION_A,
      workspaceCwd,
      createdAt: '2026-08-01T00:00:00.000Z',
      updatedAt: '2026-08-03T00:00:00.000Z',
      displayName: 'live session',
      clientCount: 0,
      hasActivePrompt: false,
      isArchived: false,
      prs: hydrated,
    };
    const bridge = {
      markSessionCatalogChanged: vi.fn(),
      setSessionPrs: vi.fn((sessionId: string, prs: SessionPrInfo[]) => {
        if (sessionId === SESSION_A) liveSummary.prs = prs;
      }),
      listWorkspaceSessions: vi.fn(() => [liveSummary]),
    };
    const runtimeWithBridge = {
      ...runtime,
      bridge,
    } as unknown as WorkspaceRuntime;
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: Array.from({ length: 12 }, (_, i) =>
        pr(i + 1, `b-${i + 1}`),
      ),
    });

    const result = await backfillWorkspaceSessionPrs(runtimeWithBridge);

    expect(result).toMatchObject({ bound: 2, written: 1, overLimit: 2 });
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    const persisted = await readSessionPrs(prPath);
    expect(persisted?.map((p) => p.number)).toEqual([
      3, 4, 5, 6, 7, 8, 9, 10, 11, 12,
    ]);
    // The hydrated entry of a live session must be rewritten to the
    // persisted membership, not left stale at the pre-eviction list.
    //
    // 日本語
    // 実行中セッションの読み込み済みエントリは、追い出し前の古いリストのまま放置されず、
    // 永続化された構成に書き換えられなければならない。
    expect(bridge.setSessionPrs).toHaveBeenCalledTimes(1);
    expect(bridge.setSessionPrs).toHaveBeenCalledWith(
      SESSION_A,
      persisted?.map(({ number, url, state, role, source }) => ({
        number,
        url,
        ...(state ? { state } : {}),
        ...(role ? { role } : {}),
        ...(source ? { source } : {}),
      })),
    );

    // End-to-end witness: the sidebar list merge must not resurrect the
    // evicted numbers from the stale hydrated entry.
    //
    // 日本語
    // エンドツーエンドの裏付け: サイドバー一覧のマージが、古い読み込み済みエントリから
    // 追い出した番号を復活させてはならない。
    const list = await sessionListModule.listWorkspaceSessionsForResponse(
      bridge as unknown as AcpSessionBridge,
      workspaceCwd,
      undefined,
      { runtimeBaseDir: runtimeDir },
    );
    const summary = list.sessions.find((s) => s.sessionId === SESSION_A);
    expect(summary?.prs?.map((p) => p.number)).toEqual([
      3, 4, 5, 6, 7, 8, 9, 10, 11, 12,
    ]);
  });

  // 【補足】検証内容: 再解決できないバインディング（99）は、最古のエントリであっても追い出されないこと。
  // 逐次の上限付き書き込みではなく、1 回の計画済み書き込みで処理されることの確認。
  it('never evicts an unresolvable binding even when it is the oldest entry', async () => {
    await seedSession(SESSION_A);
    await seedReviewedNumbers(SESSION_A, 1, 8);
    await seedReviewedNumbers(SESSION_A, 10, 11);
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    // The dialog binding is the OLDEST entry with displaced reviewed
    // numbers still on disk: sequential capped writes would rotate through
    // them and evict it mid-loop; a single planned write must keep it.
    //
    // 日本語
    // ダイアログのバインディングが「最古」のエントリで、押し出されたレビュー番号がまだディスク上にある:
    // 逐次の上限付き書き込みだとそれらを順に回してループ途中でこれを追い出してしまうが、
    // 1 回の計画済み書き込みならこれを保持しなければならない。
    await seedPrSidecar(
      SESSION_A,
      [99, 1, 2, 3, 4, 5, 6, 7, 8],
      'active',
      'review',
    );
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [
        ...Array.from({ length: 8 }, (_, i) => pr(i + 1, `b-${i + 1}`)),
        pr(10, 'b-10'),
        pr(11, 'b-11'),
      ],
    });

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result).toMatchObject({ bound: 2, alreadyBound: 7, overLimit: 1 });
    expect(
      (await readSessionPrs(prPath))?.map((entry) => entry.number),
    ).toEqual([99, 2, 3, 4, 5, 6, 7, 8, 10, 11]);
  });

  // 【補足】検証内容（GitHub 版）: 他リポジトリの同じ番号 #5 のバインディングは、この実行で解決した #5 とは
  // 別物として扱われ、スロットを保持し続けること（上限の計画から外れない）。
  it('keeps a foreign same-numbered binding out of the cap plan', async () => {
    await seedSession(SESSION_A);
    await seedReviewedNumbers(SESSION_A, 1, 9);
    // The sidecar holds a dialog-created binding to ANOTHER repository's
    // PR #5 (the metadata route validates number + url shape only, not
    // repository membership) among unresolvable dialog bindings, while
    // this run maps this repo's PRs #1-#9 — colliding on 5.
    //
    // 日本語
    // サイドカーには、解決できないダイアログ由来のバインディング群の中に、「別の」リポジトリの PR #5 への
    // ダイアログ由来バインディングがある（メタデータルートは番号と url の形だけを検証し、リポジトリへの
    // 所属は検証しない）。一方この実行では、このリポジトリの PR #1〜#9 を対応付ける——5 で衝突する。
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    await fsp.mkdir(path.dirname(prPath), { recursive: true });
    await fsp.writeFile(
      prPath,
      JSON.stringify({
        prs: [
          ...Array.from({ length: 8 }, (_, i) => ({
            number: 101 + i,
            url: `https://github.com/o/elsewhere/pull/${101 + i}`,
            createdAt: '2026-08-01T00:00:00.000Z',
          })),
          {
            number: 5,
            url: 'https://github.com/other-org/other-repo/pull/5',
            createdAt: '2026-08-01T00:00:00.000Z',
          },
        ],
      }),
      'utf8',
    );
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: Array.from({ length: 9 }, (_, i) =>
        pr(i + 1, `b-${i + 1}`),
      ),
    });

    const result = await backfillWorkspaceSessionPrs(runtime);

    // The foreign #5 is not the PR this run resolved for number 5, so it
    // keeps its slot instead of being trimmed out of the plan — evicting
    // it would let the next run silently flip the binding to this repo's
    // same-numbered PR.
    //
    // 日本語
    // 他リポジトリの #5 は、この実行が番号 5 として解決した PR ではないので、計画から切り詰められずに
    // スロットを保持する——追い出すと、次の実行がバインディングを黙ってこのリポジトリの同じ番号の PR に
    // すり替えてしまう。
    const prs = await readSessionPrs(prPath);
    expect(prs).toHaveLength(SESSION_PR_LIST_LIMIT);
    expect(prs?.map((entry) => entry.number)).toEqual([
      101, 102, 103, 104, 105, 106, 107, 108, 5, 9,
    ]);
    expect(prs?.find((entry) => entry.number === 5)?.url).toBe(
      'https://github.com/other-org/other-repo/pull/5',
    );
    expect(result).toMatchObject({ bound: 1, alreadyBound: 0, overLimit: 7 });
  });

  // 【補足】検証内容: 解決できないバインディングが上限を埋め尽くしている場合、新たには何もバインドせず
  // （overLimit として報告するだけ）、サイドカーをバイト単位で一切変更しないこと。
  it('binds nothing when unresolvable bindings already fill the cap', async () => {
    await seedSession(SESSION_A);
    await seedReviewedNumbers(SESSION_A, 1, 1);
    const prPath = await seedPrSidecar(
      SESSION_A,
      Array.from({ length: SESSION_PR_LIST_LIMIT }, (_, i) => 101 + i),
    );
    const before = await fsp.readFile(prPath, 'utf8');
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(1, 'b-1')],
    });

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result).toMatchObject({ bound: 0, alreadyBound: 0, overLimit: 1 });
    expect(await fsp.readFile(prPath, 'utf8')).toBe(before);
  });

  // 【補足】検証内容（並行性）: スナップショット読み取りとキューに入れた書き込みの間に、ダイアログから
  // 同じ番号 42 がバインドされても、そのユーザーのバインディングを消さないこと（sidecarReadHook で割り込みを再現）。
  it('keeps a binding that lands between the snapshot read and the queued write', async () => {
    await seedSession(SESSION_A);
    await seedReviewedNumbers(SESSION_A, 42, 43);
    const prPath = await seedPrSidecar(
      SESSION_A,
      Array.from({ length: 9 }, (_, i) => 101 + i),
    );
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(42, 'b-42'), pr(43, 'b-43')],
    });
    // The dialog binds #42 after the backfill's snapshot read and before
    // its queued write. This run resolved 42 too, so a plan frozen from
    // the snapshot sees a droppable-but-unplanned entry and must not
    // delete the user's binding.
    //
    // 日本語
    // ダイアログが、バックフィルのスナップショット読み取りの後・キューに入れた書き込みの前に #42 をバインドする。
    // この実行も 42 を解決しているので、スナップショットから固定された計画は「削除可能だが計画外」の
    // エントリを見ることになる。それでもユーザーのバインディングを削除してはならない。
    sidecarReadHook.current = {
      path: prPath,
      run: () =>
        upsertSessionPr(prPath, {
          number: 42,
          url: 'https://github.com/o/r/pull/42',
        }).then(() => undefined),
    };

    const result = await backfillWorkspaceSessionPrs(runtime);

    const prs = await readSessionPrs(prPath);
    expect(prs?.map((entry) => entry.number)).toEqual([
      101, 102, 103, 104, 105, 106, 107, 108, 109, 42,
    ]);
    expect(result).toMatchObject({ bound: 0, overLimit: 1 });
  });

  // 【補足】検証内容（並行性）: 割り込みで他の番号（99）がバインドされたとき、上限を超えて書き込むのではなく、
  // それを踏まえて計画し直し、上限（10 件）を守ること。
  it('re-plans around a concurrent foreign binding instead of exceeding the cap', async () => {
    await seedSession(SESSION_A);
    await seedReviewedNumbers(SESSION_A, 1, 2);
    const prPath = await seedPrSidecar(
      SESSION_A,
      Array.from({ length: 8 }, (_, i) => 101 + i),
    );
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(1, 'b-1'), pr(2, 'b-2')],
    });
    sidecarReadHook.current = {
      path: prPath,
      run: () =>
        upsertSessionPr(prPath, {
          number: 99,
          url: 'https://github.com/o/r/pull/99',
        }).then(() => undefined),
    };

    const result = await backfillWorkspaceSessionPrs(runtime);

    const prs = await readSessionPrs(prPath);
    expect(prs).toHaveLength(SESSION_PR_LIST_LIMIT);
    expect(prs?.map((entry) => entry.number)).toEqual([
      101, 102, 103, 104, 105, 106, 107, 108, 99, 2,
    ]);
    expect(result).toMatchObject({ bound: 1, overLimit: 1 });
  });

  // 【補足】検証内容（並行性）: 計画済みの番号 2 が並行してバインドされた場合、それを上限の枠に二重計上せず、
  // 10 個の異なる番号がちょうど 10 スロットに収まって何も切り詰められないこと。
  it('does not bill a concurrently bound planned number twice against the cap', async () => {
    await seedSession(SESSION_A);
    await seedReviewedNumbers(SESSION_A, 1, 2);
    const prPath = await seedPrSidecar(
      SESSION_A,
      Array.from({ length: 8 }, (_, i) => 101 + i),
    );
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(1, 'b-1'), pr(2, 'b-2')],
    });
    // The dialog binds #2 in the seam and the run resolves 1 and 2: the
    // fresh #2 already holds its slot, so the plan must not bill it again
    // as a member — all ten distinct numbers fit the ten slots, nothing
    // is trimmed, and the present #2 is not re-added.
    //
    // 日本語
    // ダイアログがその隙間で #2 をバインドし、実行は 1 と 2 を解決する: 新しい #2 はすでにスロットを
    // 占めているので、計画はそれを計画メンバーとして再度計上してはならない——10 個の異なる番号が
    // 10 スロットに収まり、何も切り詰められず、既にある #2 は再追加されない。
    sidecarReadHook.current = {
      path: prPath,
      run: () =>
        upsertSessionPr(prPath, {
          number: 2,
          url: 'https://github.com/o/r/pull/2',
        }).then(() => undefined),
    };

    const result = await backfillWorkspaceSessionPrs(runtime);

    const prs = await readSessionPrs(prPath);
    expect(prs?.map((entry) => entry.number)).toEqual([
      101, 102, 103, 104, 105, 106, 107, 108, 2, 1,
    ]);
    expect(result).toMatchObject({ bound: 1, alreadyBound: 0, overLimit: 0 });
  });

  // 【補足】検証内容（並行性）: スナップショットにすでにあった番号 5 を、実行中にクライアントが再バインドした場合、
  // それを切り詰めずに保持し、実行中エントリへの同期（setSessionPrs）にも 5 が含まれること。
  it('keeps a snapshot-held number a client re-binds during the run', async () => {
    await seedSession(SESSION_A);
    await seedReviewedNumbers(SESSION_A, 5, 7);
    const prPath = await seedPrSidecar(
      SESSION_A,
      [101, 102, 103, 104, 105, 106, 107, 108, 5],
    );
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(5, 'b-5'), pr(6, 'b-6'), pr(7, 'b-7')],
    });
    // The client re-binds #5 — a planned number the snapshot already held —
    // in the seam between the snapshot read and the queued rewrite. The
    // fresh entry is not the one this run planned for: trimming it out of
    // the plan would evict a binding the daemon just confirmed.
    //
    // 日本語
    // クライアントが #5——スナップショットがすでに持っていた計画済みの番号——を、スナップショット読み取りと
    // キューに入れた書き換えの間の隙間で再バインドする。新しいエントリはこの実行が計画したものではない:
    // それを計画から切り詰めると、デーモンが確認したばかりのバインディングを追い出すことになる。
    sidecarReadHook.current = {
      path: prPath,
      run: () =>
        upsertSessionPr(prPath, {
          number: 5,
          url: 'https://github.com/o/r/pull/5',
        }).then(() => undefined),
    };
    const setSessionPrs = vi.fn();
    const runtimeWithBridge = {
      ...runtime,
      bridge: { markSessionCatalogChanged: vi.fn(), setSessionPrs },
    } as unknown as WorkspaceRuntime;

    const result = await backfillWorkspaceSessionPrs(runtimeWithBridge);

    const prs = await readSessionPrs(prPath);
    expect(prs?.map((entry) => entry.number)).toEqual([
      101, 102, 103, 104, 105, 106, 107, 108, 5, 7,
    ]);
    expect(prs).toHaveLength(SESSION_PR_LIST_LIMIT);
    expect(result).toMatchObject({ bound: 1, overLimit: 1 });
    // The live-entry sync must publish the surviving binding, not the
    // cap-trimmed list that dropped it.
    //
    // 日本語
    // 実行中エントリの同期は、それを落とした上限切り詰め後のリストではなく、生き残ったバインディングを公開しなければならない。
    expect(setSessionPrs).toHaveBeenCalledWith(
      SESSION_A,
      expect.arrayContaining([expect.objectContaining({ number: 5 })]),
    );
  });

  // 【補足】検証内容（並行性）: 書き換えのコミット直後（sidecarCommitHook）にバインドが入った場合、
  // 実行中エントリの同期は書き換え時点のスナップショットではなく最新のリスト（99 を含む）を公開すること。
  it('syncs the live entry from the freshest list when a bind lands after the rewrite', async () => {
    // A dialog bind commits between the queued rewrite and the live-entry
    // sync: the sync must publish it, not the rewrite-time snapshot that
    // lacks it — a post-commit call with the snapshot would clobber the
    // bind from the live entry while the sidecar keeps it.
    //
    // 日本語
    // ダイアログのバインドが、キューに入れた書き換えと実行中エントリの同期の間にコミットされる:
    // 同期はそれを公開しなければならず、それを欠いた書き換え時点のスナップショットを公開してはならない——
    // コミット後にスナップショットで呼び出すと、サイドカーには残っているバインドを実行中エントリから消してしまう。
    await seedSession(SESSION_A);
    await seedReviewedNumbers(SESSION_A, 1, 2);
    const prPath = await seedPrSidecar(
      SESSION_A,
      Array.from({ length: 7 }, (_, i) => 101 + i),
    );
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(1, 'b-1'), pr(2, 'b-2')],
    });
    sidecarCommitHook.current = () =>
      upsertSessionPr(prPath, {
        number: 99,
        url: 'https://github.com/o/r/pull/99',
      }).then(() => undefined);
    const setSessionPrs = vi.fn();
    const runtimeWithBridge = {
      ...runtime,
      bridge: { markSessionCatalogChanged: vi.fn(), setSessionPrs },
    } as unknown as WorkspaceRuntime;

    const result = await backfillWorkspaceSessionPrs(runtimeWithBridge);

    expect(result).toMatchObject({ bound: 2, written: 1 });
    const prs = await readSessionPrs(prPath);
    expect(prs?.map((entry) => entry.number)).toEqual([
      101, 102, 103, 104, 105, 106, 107, 1, 2, 99,
    ]);
    expect(setSessionPrs).toHaveBeenCalledTimes(1);
    expect(setSessionPrs).toHaveBeenLastCalledWith(
      SESSION_A,
      expect.arrayContaining([expect.objectContaining({ number: 99 })]),
    );
  });

  // 【補足】検証内容: bound の集計には、実際に書き込みで永続化された新規バインディングだけを数えること
  // （並行して先にバインドされた 1 は数えない）。
  it('counts in bound only the bindings the write actually persisted', async () => {
    await seedSession(SESSION_A);
    await seedReviewedNumbers(SESSION_A, 1, 3);
    const prPath = await seedPrSidecar(
      SESSION_A,
      Array.from({ length: 7 }, (_, i) => 101 + i),
    );
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(1, 'b-1'), pr(2, 'b-2'), pr(3, 'b-3')],
    });
    // The concurrent bind is a number this run also resolved: it must not
    // be counted as bound again when the additions are deduped.
    //
    // 日本語
    // 並行するバインドは、この実行も解決した番号である: 追加分の重複排除の際に、
    // 再び bound として数えてはならない。
    sidecarReadHook.current = {
      path: prPath,
      run: () =>
        upsertSessionPr(prPath, {
          number: 1,
          url: 'https://github.com/o/r/pull/1',
        }).then(() => undefined),
    };

    const result = await backfillWorkspaceSessionPrs(runtime);

    const prs = await readSessionPrs(prPath);
    expect(prs?.map((entry) => entry.number)).toEqual([
      101, 102, 103, 104, 105, 106, 107, 1, 2, 3,
    ]);
    expect(result.bound).toBe(2);
  });

  // 【補足】検証内容（並行性）: 並行する upsert が上限で計画済みの番号 50 を追い出した場合、URL 無しで 50 を
  // 再追加しない（サイドカー全体を無効にしないため）こと。50 の再バインドは次回の実行に任せる。
  it('does not re-add a planned number a concurrent upsert evicted at the cap', async () => {
    await seedSession(SESSION_A);
    await seedReviewedNumbers(SESSION_A, 1, 8);
    await seedWorktreeSidecar(SESSION_A, 'pr-50', 'worktree-pr-50');
    const prPath = await seedPrSidecar(
      SESSION_A,
      [50, 1, 2, 3, 4, 5, 6, 7, 8, 99],
    );
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [
        pr(50, 'worktree-pr-50'),
        ...Array.from({ length: 8 }, (_, i) => pr(i + 1, `b-${i + 1}`)),
      ],
    });
    // The dialog binding lands in the seam and evicts 50 — the oldest
    // entry, a planned number the URL loop skipped because the snapshot
    // already held it. Re-adding 50 without a URL would persist an entry
    // isValidSessionPr rejects, voiding the whole sidecar; it must be left
    // to the next run to re-bind.
    //
    // 日本語
    // ダイアログのバインディングが隙間に入り込んで 50 を追い出す——50 は最古のエントリで、スナップショットが
    // すでに持っていたため URL ループが飛ばした計画済みの番号である。50 を URL 無しで再追加すると
    // isValidSessionPr が拒否するエントリを永続化し、サイドカー全体を無効にしてしまう。
    // 再バインドは次の実行に任せなければならない。
    sidecarReadHook.current = {
      path: prPath,
      run: () =>
        upsertSessionPr(prPath, {
          number: 77,
          url: 'https://github.com/o/r/pull/77',
        }).then(() => undefined),
    };

    const result = await backfillWorkspaceSessionPrs(runtime);

    const prs = await readSessionPrs(prPath);
    expect(prs).not.toBeNull();
    expect(prs?.map((entry) => entry.number)).toEqual([
      2, 3, 4, 5, 6, 7, 8, 99, 77,
    ]);
    expect(result).toMatchObject({ bound: 0, alreadyBound: 7, overLimit: 1 });
  });

  // 【補足】検証内容: 実行中にセッションが削除された場合、そのサイドカーを再作成（復活）させないこと。
  it('does not resurrect the sidecar of a session deleted mid-run', async () => {
    await seedSession(SESSION_A);
    await seedWorktreeSidecar(SESSION_A, 'pr-123', 'worktree-pr-123');
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(123, 'worktree-pr-123')],
    });
    // removeSession unlinks the sidecar outside the mutation queue; the
    // queued planner must see the session is gone and skip the write.
    //
    // 日本語
    // removeSession は変更キューの外でサイドカーを削除（unlink）する。キューに入ったプランナーは、
    // セッションが消えたことを確認して書き込みを飛ばさなければならない。
    sidecarReadHook.current = {
      path: prPath,
      run: async () => {
        await sessionService.removeSession(SESSION_A);
      },
    };

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result.bound).toBe(0);
    expect(await readSessionPrs(prPath)).toBeNull();
  });

  // 【補足】検証内容: スナップショットが空でない（99 を保持していた）場合でも、削除済みセッションの
  // サイドカーを復活させないこと。
  it('does not resurrect a deleted sidecar over a non-empty snapshot', async () => {
    await seedSession(SESSION_A);
    await seedReviewedNumbers(SESSION_A, 1, 1);
    // 99 is a dialog binding this run cannot re-resolve, while 1 still has
    // a URL: without the gone-session abort the write would recreate the
    // file the delete path just removed.
    //
    // 日本語
    // 99 はこの実行では再解決できないダイアログのバインディングで、1 にはまだ URL がある:
    // 「セッション消滅による中断」が無いと、書き込みが削除処理で消したばかりのファイルを再作成してしまう。
    const prPath = await seedPrSidecar(SESSION_A, [99]);
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(1, 'b-1')],
    });
    sidecarReadHook.current = {
      path: prPath,
      run: async () => {
        await sessionService.removeSession(SESSION_A);
      },
    };

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result.bound).toBe(0);
    expect(await readSessionPrs(prPath)).toBeNull();
  });

  // 【補足】検証内容: 実行中にセッションがアーカイブされた場合、アクティブ側にもアーカイブ側にも
  // はぐれたサイドカーを書き込まないこと。
  it('does not write a stray sidecar when the session is archived mid-run', async () => {
    await seedSession(SESSION_A);
    await seedWorktreeSidecar(SESSION_A, 'pr-123', 'worktree-pr-123');
    const activePrPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(123, 'worktree-pr-123')],
    });
    sidecarReadHook.current = {
      path: activePrPath,
      run: async () => {
        await sessionService.archiveSessions([SESSION_A]);
      },
    };

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result.bound).toBe(0);
    expect(await readSessionPrs(activePrPath)).toBeNull();
    expect(
      await readSessionPrs(
        sessionService.getPrSessionPathForArchiveState(SESSION_A, 'archived'),
      ),
    ).toBeNull();
  });

  // 【補足】テスト用ヘルパー: ランタイムにワークスペース世代ガード（WorkspaceGenerationGuard）を取り付けて返す。
  // ガードを close() すると、その世代のランタイムは「退役」扱いになり、以降の処理は
  // WorkspaceGenerationClosedError で中断される（信頼設定や環境変数の差し替え時に古い世代を止める仕組み）。
  function attachGuard(target: WorkspaceRuntime): WorkspaceGenerationGuard {
    const guard = createWorkspaceGenerationGuard();
    (target as { generationGuard?: WorkspaceGenerationGuard }).generationGuard =
      guard;
    return guard;
  }

  // 【補足】検証内容: すでに閉じた（退役した）ランタイム世代では gh を一切実行せず、
  // WorkspaceGenerationClosedError で reject し、何も書き込まないこと。
  it('never runs gh for a retired runtime generation', async () => {
    await seedSession(SESSION_A);
    await seedWorktreeSidecar(SESSION_A, 'pr-123', 'worktree-pr-123');
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(123, 'worktree-pr-123')],
    });
    // The route snapshots the runtime from the registry; a trust/env
    // replacement that lands before the scan finishes closes its guard, and
    // `gh` must not run with the retired generation's env.
    //
    // 日本語
    // ルートはレジストリからランタイムのスナップショットを取る。スキャン完了前に信頼設定/環境変数の
    // 差し替えが入るとそのガードが閉じられ、`gh` は退役した世代の環境変数で実行されてはならない。
    attachGuard(runtime).close();

    await expect(backfillWorkspaceSessionPrs(runtime)).rejects.toBeInstanceOf(
      WorkspaceGenerationClosedError,
    );

    expect(fetchGitHubPullRequestsMock).not.toHaveBeenCalled();
    expect(await readSessionPrs(prPath)).toBeNull();
  });

  // 【補足】検証内容: 実行の途中（スナップショット読み取りと書き込みの間）で世代が閉じられた場合、
  // 何もコミットせずに WorkspaceGenerationClosedError で reject すること。
  it('commits nothing once the runtime generation closes mid-run', async () => {
    await seedSession(SESSION_A);
    await seedWorktreeSidecar(SESSION_A, 'pr-123', 'worktree-pr-123');
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(123, 'worktree-pr-123')],
    });
    const guard = attachGuard(runtime);
    // The replacement lands between the out-of-queue snapshot read and the
    // queued write — the window every await in this run opens.
    //
    // 日本語
    // 差し替えは、キュー外のスナップショット読み取りとキューに入れた書き込みの間に入る——
    // この実行のすべての await が開く隙間。
    sidecarReadHook.current = {
      path: prPath,
      run: async () => {
        guard.close();
      },
    };

    await expect(backfillWorkspaceSessionPrs(runtime)).rejects.toBeInstanceOf(
      WorkspaceGenerationClosedError,
    );

    expect(fetchGitHubPullRequestsMock).toHaveBeenCalledTimes(1);
    expect(await readSessionPrs(prPath)).toBeNull();
  });

  // 【補足】検証内容: アーカイブレーン（SessionArchiveCoordinator の排他レーン）で保持中のセッションは
  // 今回は書き込まず writeErrors として報告し、レーン解放後の次回実行でバインドされること。
  it('defers a session held by an archive lane to the next run', async () => {
    await seedSession(SESSION_A);
    await seedWorktreeSidecar(SESSION_A, 'pr-123', 'worktree-pr-123');
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(123, 'worktree-pr-123')],
    });
    const archiveCoordinator = new SessionArchiveCoordinator();
    let release!: () => void;
    // An archive/delete in flight holds the session's exclusive lane across
    // its renames; the commit must not race it, so this run reports the
    // session as unwritable and the next run re-plans it.
    //
    // 日本語
    // 進行中のアーカイブ/削除は、リネームの間ずっとセッションの排他レーンを保持する。コミットはそれと
    // 競合してはならないので、この実行はセッションを書き込み不能として報告し、次の実行が計画し直す。
    const archiving = archiveCoordinator.runExclusiveMany(
      [SESSION_A],
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );

    const held = await backfillWorkspaceSessionPrs(
      runtime,
      undefined,
      undefined,
      {
        archiveCoordinator,
      },
    );
    expect(held).toMatchObject({ bound: 0, written: 0, writeErrors: 1 });
    expect(await readSessionPrs(prPath)).toBeNull();

    release();
    await archiving;
    const retried = await backfillWorkspaceSessionPrs(
      runtime,
      undefined,
      undefined,
      {
        archiveCoordinator,
      },
    );
    expect(retried).toMatchObject({ bound: 1, written: 1 });
    expect(retried.writeErrors).toBeUndefined();
    expect((await readSessionPrs(prPath))?.map((e) => e.number)).toEqual([123]);
  });

  // 【補足】検証内容: サイドカーの書き換えから実行中エントリの同期が終わるまで、セッションの排他レーンを
  // 保持し続けること（その間のアーカイブは SessionArchivingError で拒否され、同期後は解放される）。
  it('holds the session lane across the rewrite and the live-entry sync', async () => {
    await seedSession(SESSION_A);
    await seedWorktreeSidecar(SESSION_A, 'pr-123', 'worktree-pr-123');
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(123, 'worktree-pr-123')],
    });
    const archiveCoordinator = new SessionArchiveCoordinator();
    let archiveRefused = false;
    // Fires after the rewrite commits and before the live-entry sync: an
    // archive attempt in that gap must be refused, not interleaved, or the
    // sync would publish a list the archive move is about to split.
    //
    // 日本語
    // 書き換えのコミット後・実行中エントリの同期前に発火する: その隙間でのアーカイブの試みは、
    // 割り込ませるのではなく拒否されなければならない。さもないと、アーカイブの移動処理が分割しようとしている
    // リストを同期が公開してしまう。
    sidecarCommitHook.current = async () => {
      await expect(
        archiveCoordinator.runExclusiveMany([SESSION_A], async () => {}),
      ).rejects.toBeInstanceOf(SessionArchivingError);
      archiveRefused = true;
    };

    const result = await backfillWorkspaceSessionPrs(
      runtime,
      undefined,
      undefined,
      {
        archiveCoordinator,
      },
    );

    expect(archiveRefused).toBe(true);
    expect(result).toMatchObject({ bound: 1, written: 1 });
    // The lane is released once the sync is done.
    // 同期が終わればレーンは解放される。
    await expect(
      archiveCoordinator.runExclusiveMany([SESSION_A], async () => 'ok'),
    ).resolves.toBe('ok');
  });

  // 【補足】検証内容: デーモンがセッション保守を封印（sealMaintenanceAndWait: 終了準備のドレイン状態）した後は、
  // 実行が DaemonDrainingError で停止し、何も書き込まないこと。
  it('stops the run once the daemon seals session maintenance', async () => {
    await seedSession(SESSION_A);
    await seedWorktreeSidecar(SESSION_A, 'pr-123', 'worktree-pr-123');
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(123, 'worktree-pr-123')],
    });
    const archiveCoordinator = new SessionArchiveCoordinator();
    await archiveCoordinator.sealMaintenanceAndWait();

    await expect(
      backfillWorkspaceSessionPrs(runtime, undefined, undefined, {
        archiveCoordinator,
      }),
    ).rejects.toBeInstanceOf(DaemonDrainingError);

    expect(await readSessionPrs(prPath)).toBeNull();
  });

  // 【補足】検証内容: あるセッションのサイドカー書き込みが失敗しても、他のセッションのバックフィルは
  // 続行され、失敗は writeErrors として集計されること。
  it('keeps backfilling other sessions when one sidecar write fails', async () => {
    await seedReviewedNumbers(SESSION_A, 1, 1);
    await seedReviewedNumbers(SESSION_B, 2, 2);
    const prPathB = sessionService.getPrSessionPathForArchiveState(
      SESSION_B,
      'active',
    );
    // A directory at the sidecar path makes every write fail (EISDIR).
    // サイドカーのパスにディレクトリを置くと、すべての書き込みが失敗する（EISDIR）。
    await fsp.mkdir(prPathB, { recursive: true });
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(1, 'b-1'), pr(2, 'b-2')],
    });

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result).toMatchObject({ bound: 1, writeErrors: 1 });
    const prs = await readSessionPrs(
      sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
    );
    expect(prs?.[0]).toMatchObject({ number: 1 });
  });
  // 【補足】検証内容: `/review 55 --comment` のようにフラグ付きのコマンドからも番号を読み取り、
  // アーカイブ済みセッションでもアーカイブ側のサイドカーへバインドすること。
  it('binds the reviewed PR from a /review command, archived included', async () => {
    await seedSession(SESSION_C);
    const chatsDir = path.join(
      new Storage(workspaceCwd).getProjectDir(),
      'chats',
    );
    await fsp.appendFile(
      path.join(chatsDir, `${SESSION_C}.jsonl`),
      `${JSON.stringify({
        uuid: `${SESSION_C}-review`,
        parentUuid: `${SESSION_C}-user-1`,
        sessionId: SESSION_C,
        timestamp: '2026-08-02T00:00:00.000Z',
        type: 'user',
        message: { role: 'user', parts: [{ text: '/review 55 --comment' }] },
        cwd: workspaceCwd,
      })}\n`,
      'utf8',
    );
    await archiveSession(SESSION_C);
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(55, 'fix/55')],
    });

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result).toMatchObject({ scanned: 1, bound: 1 });
    const prs = await readSessionPrs(
      sessionService.getPrSessionPathForArchiveState(SESSION_C, 'archived'),
    );
    expect(prs?.[0]).toMatchObject({
      number: 55,
      url: 'https://github.com/o/r/pull/55',
    });
  });

  // 【補足】検証内容: `/review https://github.com/o/r/pull/43` という URL 形式からも PR をバインドすること。
  it('binds the URL form of /review', async () => {
    await seedSession(SESSION_G);
    const chatsDir = path.join(
      new Storage(workspaceCwd).getProjectDir(),
      'chats',
    );
    await fsp.appendFile(
      path.join(chatsDir, `${SESSION_G}.jsonl`),
      `${JSON.stringify({
        uuid: `${SESSION_G}-review`,
        parentUuid: `${SESSION_G}-user-1`,
        sessionId: SESSION_G,
        timestamp: '2026-08-02T00:00:00.000Z',
        type: 'user',
        message: {
          role: 'user',
          parts: [{ text: '/review https://github.com/o/r/pull/43 --comment' }],
        },
        cwd: workspaceCwd,
      })}\n`,
      'utf8',
    );
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(43, 'fix/43')],
    });

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result).toMatchObject({ bound: 1 });
    const prs = await readSessionPrs(
      sessionService.getPrSessionPathForArchiveState(SESSION_G, 'active'),
    );
    expect(prs?.[0]).toMatchObject({ number: 43 });
  });

  // 【補足】検証内容: liveCommand オプション（受け付け直後のプロンプト）で渡した `/review 77` は、
  // トランスクリプトがディスクに無くてもバインドされ、markSessionCatalogChanged で変更が通知されること。
  it('binds an admitted live /review prompt without a transcript', async () => {
    // A brand-new turn can bind before its user record reaches disk; the
    // live path injects the command instead of waiting for the sweep.
    //
    // 日本語
    // 新しいターンは、ユーザーレコードがディスクに届く前にバインドできる。ライブ経路は
    // 一括処理を待たず、コマンドを直接注入する。
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(77, 'fix/77')],
    });

    const result = await backfillWorkspaceSessionPrs(
      runtime,
      undefined,
      undefined,
      {
        liveCommand: {
          sessionId: SESSION_A,
          rawCommand: '/review 77 --comment',
        },
      },
    );

    expect(result).toMatchObject({ scanned: 1, bound: 1, unresolved: 0 });
    const prs = await readSessionPrs(
      sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
    );
    expect(prs?.[0]).toMatchObject({
      number: 77,
      url: 'https://github.com/o/r/pull/77',
      source: 'review',
    });
    // The live path does not run through the sweep route, so it must publish
    // its own write or the badge waits for unrelated catalog churn.
    //
    // 日本語
    // ライブ経路は一括処理のルートを通らないので、自分で書き込みを公開しなければならない。
    // さもないとバッジは無関係なカタログ変更が起こるまで待たされる。
    expect(runtime.bridge.markSessionCatalogChanged).toHaveBeenCalledTimes(1);
  });

  // 【補足】検証内容: liveCommand 指定時は対象セッションだけをスキャンし、他のセッション（SESSION_B）の
  // 古いコマンドはバインドしないこと。
  it('scans only the live session when a /review command arrives', async () => {
    // The sweep would bind SESSION_B's older command too; a live bind names
    // its own session and must not spend the whole workspace scan.
    //
    // 日本語
    // 一括処理なら SESSION_B の古いコマンドもバインドするだろうが、ライブのバインドは自分のセッションを
    // 指定しており、ワークスペース全体のスキャンにコストを使ってはならない。
    await seedSession(SESSION_B);
    await seedReviewedNumbers(SESSION_B, 66, 66);
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(66, 'fix/66'), pr(77, 'fix/77')],
    });

    const result = await backfillWorkspaceSessionPrs(
      runtime,
      undefined,
      undefined,
      {
        liveCommand: { sessionId: SESSION_A, rawCommand: '/review 77' },
      },
    );

    expect(result).toMatchObject({ scanned: 1, bound: 1 });
    expect(
      await readSessionPrs(
        sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
      ),
    ).toMatchObject([{ number: 77 }]);
    expect(
      await readSessionPrs(
        sessionService.getPrSessionPathForArchiveState(SESSION_B, 'active'),
      ),
    ).toBeNull();
  });

  // 【補足】検証内容: `/review 001_init.sql` のようにローカルファイルを指すコマンドは PR 1 とみなさず、
  // gh 呼び出しや書き込みを一切しないこと。
  it('does not bind a live /review naming a local file', async () => {
    // `/review 001_init.sql` is a file review, not PR 1 — the shared command
    // grammar must reject it before any platform query.
    //
    // 日本語
    // `/review 001_init.sql` はファイルのレビューであって PR 1 ではない——共通のコマンド文法が、
    // プラットフォームへの問い合わせ前にそれを拒否しなければならない。
    await backfillWorkspaceSessionPrs(runtime, undefined, undefined, {
      liveCommand: { sessionId: SESSION_A, rawCommand: '/review 001_init.sql' },
    });

    expect(fetchGitHubPullRequestsMock).not.toHaveBeenCalled();
    expect(runtime.bridge.markSessionCatalogChanged).not.toHaveBeenCalled();
    expect(
      await readSessionPrs(
        sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
      ),
    ).toBeNull();
  });

  // 【補足】検証内容: bindSessionPrsFromPromptCommand() に渡した `/verify-pr 77 --publish` でも番号がバインドされること。
  // source は 'review'（コマンド由来）になる。役割 role は別テストで検証する。
  it('binds a live /verify-pr number', async () => {
    // Deep verification names the PR it proves; the session must carry the
    // same badge a review of that PR would give it.
    //
    // 日本語
    // 詳細な検証は、それが証明する PR を指定している。セッションには、その PR をレビューしたときと
    // 同じバッジが付かなければならない。
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(77, 'fix/77')],
    });

    const result = await bindSessionPrsFromPromptCommand(
      runtime,
      SESSION_A,
      '/verify-pr 77 --publish',
    );

    expect(result).toMatchObject({ scanned: 1, bound: 1 });
    expect(
      await readSessionPrs(
        sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
      ),
    ).toMatchObject([
      {
        number: 77,
        url: 'https://github.com/o/r/pull/77',
        source: 'review',
      },
    ]);
  });

  // 【補足】検証内容: コマンドごとに役割（role）が刻まれること——`/review` は 'review'、`/verify-pr` は 'verify'。
  it('stamps the command role: /review mints review, /verify-pr mints verify', async () => {
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(77, 'fix/77'), pr(78, 'fix/78')],
    });

    await bindSessionPrsFromPromptCommand(runtime, SESSION_A, '/review 77');
    await bindSessionPrsFromPromptCommand(runtime, SESSION_A, '/verify-pr 78');

    expect(
      await readSessionPrs(
        sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
      ),
    ).toMatchObject([
      { number: 77, role: 'review' },
      { number: 78, role: 'verify' },
    ]);
  });

  // 【補足】検証内容: メタデータルートで明示された役割（role: 'fix'）は、後の `/review` の再提示で上書きされないこと。
  it('never overwrites an explicit role with a later command re-offer', async () => {
    // The fix session bound PR 77 explicitly through the metadata route;
    // a later /review of the same PR in the same session must not untype it.
    //
    // 日本語
    // 修正セッションがメタデータルート経由で PR 77 を明示的にバインドした。同じセッションで後から
    // 同じ PR を /review しても、その型付けを外してはならない。
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    await fsp.mkdir(path.dirname(prPath), { recursive: true });
    await fsp.writeFile(
      prPath,
      JSON.stringify({
        prs: [
          {
            number: 77,
            url: 'https://github.com/o/r/pull/77',
            createdAt: '2026-08-01T00:00:00.000Z',
            source: 'create',
            role: 'fix',
          },
        ],
      }),
      'utf8',
    );
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(77, 'fix/77')],
    });

    await bindSessionPrsFromPromptCommand(runtime, SESSION_A, '/review 77');

    expect(await readSessionPrs(prPath)).toMatchObject([
      { number: 77, role: 'fix' },
    ]);
  });

  // 【補足】検証内容: スペース無しでフラグがくっついた `/verify-pr 77--publish` でも、スペース有りと同様にバインドされること。
  it('binds a live /verify-pr number glued to its --flag', async () => {
    // Measured incident: `/verify-pr 15979--publish` (missing space) ran the
    // skill but left the session without a badge — the glued flag form must
    // bind exactly like the spaced one.
    //
    // 日本語
    // 実際に計測された事例: `/verify-pr 15979--publish`（スペース抜け）でスキルは実行されたが、セッションに
    // バッジが付かなかった——くっついたフラグの形式も、スペース区切りの形式とまったく同じにバインドしなければならない。
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(77, 'fix/77')],
    });

    const result = await bindSessionPrsFromPromptCommand(
      runtime,
      SESSION_A,
      '/verify-pr 77--publish',
    );

    expect(result).toMatchObject({ scanned: 1, bound: 1 });
    expect(
      await readSessionPrs(
        sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
      ),
    ).toMatchObject([{ number: 77, source: 'review' }]);
  });

  // 【補足】検証内容: `--repo o/r` がこのワークスペース自身のリポジトリを指す場合はバインドされること。
  it('binds a live /verify-pr whose --repo names this workspace', async () => {
    // `--repo o/r` is how a maintainer states the PR's repository explicitly;
    // when it is this workspace's own, the number is the same PR N.
    //
    // 日本語
    // `--repo o/r` はメンテナーが PR のリポジトリを明示する方法である。それがこのワークスペース自身の
    // ものなら、その番号は同じ PR N を指す。
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(78, 'fix/78')],
    });

    const result = await bindSessionPrsFromPromptCommand(
      runtime,
      SESSION_A,
      '/verify-pr 78 --repo o/r',
    );

    expect(result).toMatchObject({ scanned: 1, bound: 1 });
    expect(
      (
        await readSessionPrs(
          sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
        )
      )?.map((entry) => entry.number),
    ).toEqual([78]);
  });

  // 【補足】検証内容: `--repo other/x` で別リポジトリを指定した番号はバインドせず、repoDeclined として報告すること。
  it('does not bind a /verify-pr number scoped to another repository', async () => {
    // `--repo other/x 77` names another repo's PR 77 — a different PR from
    // this workspace's 77, which must never take its badge.
    //
    // 日本語
    // `--repo other/x 77` は別リポジトリの PR 77 を指す——このワークスペースの 77 とは異なる PR であり、
    // そのバッジを取らせてはならない。
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(77, 'fix/77')],
    });

    const result = await bindSessionPrsFromPromptCommand(
      runtime,
      SESSION_A,
      '/verify-pr 77 --repo other/x',
    );

    expect(result).toMatchObject({
      scanned: 1,
      bound: 0,
      written: 0,
      repoDeclined: 1,
    });
    expect(runtime.bridge.markSessionCatalogChanged).not.toHaveBeenCalled();
    expect(
      await readSessionPrs(
        sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
      ),
    ).toBeNull();
  });

  // 【補足】検証内容: `77--repo` のように値の無い --repo がくっついている場合、修飾なしと誤読せず辞退すること。
  it('declines a live /verify-pr whose glued --repo has no value', async () => {
    // The widened number boundary admits `77--repo`; the qualifier detector
    // must count the glued flag too, or the unreadable qualifier reads as no
    // qualifier and binds this workspace's PR 77 (measured regression).
    //
    // 日本語
    // 番号の境界を広げたことで `77--repo` が受理されるようになった。修飾子の検出器はくっついたフラグも
    // 数えなければならない。さもないと読めない修飾子が「修飾なし」と読まれ、このワークスペースの
    // PR 77 をバインドしてしまう（計測された退行）。
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(77, 'fix/77')],
    });

    const result = await bindSessionPrsFromPromptCommand(
      runtime,
      SESSION_A,
      '/verify-pr 77--repo',
    );

    expect(result).toMatchObject({
      scanned: 1,
      bound: 0,
      written: 0,
      repoDeclined: 1,
    });
    expect(runtime.bridge.markSessionCatalogChanged).not.toHaveBeenCalled();
    expect(
      await readSessionPrs(
        sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
      ),
    ).toBeNull();
  });

  // 【補足】検証内容: `77--repo=`（= の後が空）も辞退すること。
  it('declines a live /verify-pr whose glued --repo has an empty = value', async () => {
    // `77--repo=` is the discriminating shape for the `=` boundary in the
    // digit arm: the user typed a qualifier and omitted its value, so the
    // number must decline, not fall through to this workspace's PR 77.
    //
    // 日本語
    // `77--repo=` は、数字側の選択肢における `=` 境界を判別するための形である: ユーザーは修飾子を入力したが
    // 値を省略したので、番号は辞退されなければならず、このワークスペースの PR 77 にフォールスルーしてはならない。
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(77, 'fix/77')],
    });

    const result = await bindSessionPrsFromPromptCommand(
      runtime,
      SESSION_A,
      '/verify-pr 77--repo=',
    );

    expect(result).toMatchObject({
      scanned: 1,
      bound: 0,
      written: 0,
      repoDeclined: 1,
    });
    expect(
      await readSessionPrs(
        sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
      ),
    ).toBeNull();
  });

  // 【補足】検証内容: くっついた --repo の値が次の行にある場合も辞退すること。
  it('declines a live /verify-pr whose glued --repo value is on the next line', async () => {
    // A value on the next line is unreadable to the value grammar exactly as
    // in the spaced form; the glued flag must decline, not bind.
    //
    // 日本語
    // 次の行にある値は、スペース区切りの形式とまったく同様に値の文法では読めない。
    // くっついたフラグはバインドではなく辞退しなければならない。
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(77, 'fix/77')],
    });

    const result = await bindSessionPrsFromPromptCommand(
      runtime,
      SESSION_A,
      '/verify-pr 77--repo\nother/x',
    );

    expect(result).toMatchObject({
      scanned: 1,
      bound: 0,
      written: 0,
      repoDeclined: 1,
    });
    expect(
      await readSessionPrs(
        sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
      ),
    ).toBeNull();
  });

  // 【補足】検証内容: くっついた --repo でも値が読めて自リポジトリを指していれば、通常どおりバインドされること。
  it('binds a live /verify-pr whose glued --repo names this workspace', async () => {
    // A glued flag with a readable value is a normal qualifier: the own-repo
    // spelling binds exactly like the spaced form.
    //
    // 日本語
    // 値が読めるくっついたフラグは通常の修飾子である: 自リポジトリの表記は、スペース区切りの形式と
    // まったく同様にバインドされる。
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(78, 'fix/78')],
    });

    const result = await bindSessionPrsFromPromptCommand(
      runtime,
      SESSION_A,
      '/verify-pr 78--repo o/r',
    );

    expect(result).toMatchObject({ scanned: 1, bound: 1 });
    expect(
      (
        await readSessionPrs(
          sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
        )
      )?.map((entry) => entry.number),
    ).toEqual([78]);
  });

  // 【補足】検証内容: くっついた --repo が別リポジトリを指す場合は辞退すること。
  it('declines a live /verify-pr whose glued --repo names another repository', async () => {
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(79, 'fix/79')],
    });

    const result = await bindSessionPrsFromPromptCommand(
      runtime,
      SESSION_A,
      '/verify-pr 79--repo other/x',
    );

    expect(result).toMatchObject({
      scanned: 1,
      bound: 0,
      written: 0,
      repoDeclined: 1,
    });
    expect(
      await readSessionPrs(
        sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
      ),
    ).toBeNull();
  });

  // 【補足】検証内容: くっついたフラグが連鎖した末尾（例: `77--publish--repo`）のどこに --repo があっても検出し、
  // 値なし・空・次行の値はすべて辞退、読める値ならバインド、フラグ順が逆でも辞退すること。
  it('declines a live /verify-pr whose --repo is chained after another glued flag', async () => {
    // The command's tail is a CHAIN of glued flags; the qualifier detector
    // must recognise `--repo` anywhere in that chain, not only immediately
    // after the number. Missing, empty and next-line values all decline;
    // a readable value still binds, and the reverse flag order declines too.
    //
    // 日本語
    // コマンドの末尾はくっついたフラグの「連鎖」である。修飾子の検出器は、番号の直後だけでなく
    // その連鎖のどこにある `--repo` も認識しなければならない。値なし・空の値・次の行の値はすべて辞退し、
    // 読める値ならバインドし、フラグの順序が逆の場合も辞退する。
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(77, 'fix/77'), pr(78, 'fix/78'), pr(79, 'fix/79')],
    });

    const declined: Array<[string, string]> = [
      [SESSION_A, '/verify-pr 77--publish--repo'],
      [SESSION_B, '/verify-pr 77--publish--repo='],
      [SESSION_C, '/verify-pr 77--publish--repo\nother/x'],
      [SESSION_E, '/verify-pr 79--repo--publish'],
    ];
    for (const [sessionId, prompt] of declined) {
      const result = await bindSessionPrsFromPromptCommand(
        runtime,
        sessionId,
        prompt,
      );
      expect(result).toMatchObject({
        scanned: 1,
        bound: 0,
        written: 0,
        repoDeclined: 1,
      });
      expect(
        await readSessionPrs(
          sessionService.getPrSessionPathForArchiveState(sessionId, 'active'),
        ),
      ).toBeNull();
    }

    const readable = await bindSessionPrsFromPromptCommand(
      runtime,
      SESSION_D,
      '/verify-pr 78--publish--repo o/r',
    );
    expect(readable).toMatchObject({ scanned: 1, bound: 1 });
    expect(
      (
        await readSessionPrs(
          sessionService.getPrSessionPathForArchiveState(SESSION_D, 'active'),
        )
      )?.map((entry) => entry.number),
    ).toEqual([78]);
  });

  // 【補足】検証内容: くっついた --repo の `=` 表記（`78--repo=o/r`）でも自リポジトリならバインドされること。
  it('binds a live /verify-pr whose glued --repo uses the = spelling', async () => {
    // The flag-shaped tail admits `=value` so a glued qualifier keeps both
    // of its readable spellings.
    //
    // 日本語
    // フラグ形の末尾は `=value` を許容するので、くっついた修飾子も読める 2 通りの表記の両方を保てる。
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(78, 'fix/78')],
    });

    const result = await bindSessionPrsFromPromptCommand(
      runtime,
      SESSION_A,
      '/verify-pr 78--repo=o/r',
    );

    expect(result).toMatchObject({ scanned: 1, bound: 1 });
    expect(
      (
        await readSessionPrs(
          sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
        )
      )?.map((entry) => entry.number),
    ).toEqual([78]);
  });

  // 【補足】検証内容: プロンプト本文（ファイル名や引用例など）に数字がくっついた `--repo` が出てくるだけなら、
  // コマンドの修飾子とはみなさず、番号のみの指定として通常どおりバインドすること（誤った辞退をしない）。
  it('binds a bare number when prose merely mentions a digit-glued --repo', async () => {
    // The digit prefix on the flag detector serves the command's own glued
    // qualifier; a digit elsewhere in the prompt (a file name, a quoted
    // example) must not turn a legitimate bare binding into a decline.
    //
    // 日本語
    // フラグ検出器の数字プレフィックスは、コマンド自身のくっついた修飾子のためのもの。プロンプトの
    // 他の場所にある数字（ファイル名や引用された例）が、正当な番号のみのバインディングを辞退に変えてはならない。
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(42, 'fix/42')],
    });

    const resultA = await bindSessionPrsFromPromptCommand(
      runtime,
      SESSION_A,
      '/review 42 docs/a1--repo.md',
    );
    const resultB = await bindSessionPrsFromPromptCommand(
      runtime,
      SESSION_B,
      '/verify-pr 42 the "77--repo" token must decline',
    );
    // Line-final prose digits: the right-hand boundary alone cannot tell
    // these from the command's own glued qualifier — only anchoring to the
    // command's number can.
    //
    // 日本語
    // 行末にある本文中の数字: 右側の境界だけでは、これらをコマンド自身のくっついた修飾子と区別できない——
    // コマンドの番号に位置を固定（アンカー）することでしか区別できない。
    const resultC = await bindSessionPrsFromPromptCommand(
      runtime,
      SESSION_C,
      '/review 42 docs/a1--repo',
    );
    const resultD = await bindSessionPrsFromPromptCommand(
      runtime,
      SESSION_D,
      '/verify-pr 42 the 77--repo',
    );

    expect(resultA).toMatchObject({ scanned: 1, bound: 1 });
    expect(resultB).toMatchObject({ scanned: 1, bound: 1 });
    expect(resultC).toMatchObject({ scanned: 1, bound: 1 });
    expect(resultD).toMatchObject({ scanned: 1, bound: 1 });
    for (const sessionId of [SESSION_A, SESSION_B, SESSION_C, SESSION_D]) {
      expect(
        (
          await readSessionPrs(
            sessionService.getPrSessionPathForArchiveState(sessionId, 'active'),
          )
        )?.map((entry) => entry.number),
      ).toEqual([42]);
    }
  });

  // 【補足】検証内容: 番号部分 `42--notes` が /review のポリシーで拒否されても、同じ行の URL 形式（PR 7）は
  // フォールスルーしてバインドされること（ポリシー導入前の挙動を維持）。
  it('binds the URL evidence of a live /review whose bare token is a glued file path', async () => {
    // The per-command policy rejects the bare `42--notes`, but the prompt
    // still names PR 7 by URL — the alternation fell through to the URL arm
    // before the policy existed, and that binding must survive.
    //
    // 日本語
    // コマンドごとのポリシーは番号のみの `42--notes` を拒否するが、プロンプトは依然として URL で PR 7 を
    // 指している——ポリシーができる前は選択肢が URL 側の分岐へフォールスルーしていたので、
    // そのバインディングは維持されなければならない。
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(7, 'fix/7')],
    });

    const result = await bindSessionPrsFromPromptCommand(
      runtime,
      SESSION_A,
      '/review 42--notes https://github.com/o/r/pull/7',
    );

    expect(result).toMatchObject({ scanned: 1, bound: 1 });
    expect(
      await readSessionPrs(
        sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
      ),
    ).toMatchObject([{ number: 7, url: 'https://github.com/o/r/pull/7' }]);
  });

  // 【補足】検証内容: URL へのフォールバックはコマンド位置に固定されており、2 行目や引用符内の URL は
  // バインドの根拠にしないこと（戻り値は undefined＝言及なし）。
  it('does not bind a live /review URL that sits on a later line or behind a quote', async () => {
    // The URL fallback must stay anchored at command position with the same
    // gap the alternation uses: a URL on line 2 or inside quotes is evidence
    // the grammar deliberately excludes, and the merge base bound nothing.
    //
    // 日本語
    // URL へのフォールバックは、選択肢と同じ間隔の規則でコマンド位置に固定されたままでなければならない:
    // 2 行目や引用符の中の URL は文法が意図的に除外している根拠であり、マージベースでも何もバインドしていなかった。
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(7, 'fix/7')],
    });

    for (const [sessionId, prompt] of [
      [
        SESSION_A,
        '/review 42--notes\nsee https://github.com/o/r/pull/7 for context',
      ],
      [SESSION_B, '/review 42--notes "see https://github.com/o/r/pull/7"'],
    ] as Array<[string, string]>) {
      const result = await bindSessionPrsFromPromptCommand(
        runtime,
        sessionId,
        prompt,
      );
      // No mention at all: the live entry short-circuits before any scan.
      // 言及がまったく無い: ライブのエントリはスキャンの前に早期リターンする。
      expect(result).toBeUndefined();
      expect(
        await readSessionPrs(
          sessionService.getPrSessionPathForArchiveState(sessionId, 'active'),
        ),
      ).toBeNull();
    }
  });

  // 【補足】検証内容: `=value` 付きのくっついたリンク（`--publish=x`）の後に続く --repo も検出し、
  // 値が読めなければ辞退、読めて自リポジトリならバインドすること。
  it('declines a live /verify-pr whose --repo follows a valued glued link', async () => {
    // The chain and the number tail share one link grammar, so a `=value`
    // link does not stop the qualifier walk: an unreadable value after a
    // valued link still declines, and a readable one still binds.
    //
    // 日本語
    // 連鎖と番号の末尾は同じリンクの文法を共有するので、`=value` のリンクで修飾子の走査は止まらない:
    // 値付きリンクの後の読めない値はやはり辞退し、読める値ならやはりバインドする。
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(77, 'fix/77'), pr(78, 'fix/78')],
    });

    for (const [sessionId, prompt] of [
      [SESSION_A, '/verify-pr 77--publish=x--repo'],
      [SESSION_B, '/verify-pr 77--a=b--repo'],
    ] as Array<[string, string]>) {
      const result = await bindSessionPrsFromPromptCommand(
        runtime,
        sessionId,
        prompt,
      );
      expect(result).toMatchObject({
        scanned: 1,
        bound: 0,
        written: 0,
        repoDeclined: 1,
      });
      expect(
        await readSessionPrs(
          sessionService.getPrSessionPathForArchiveState(sessionId, 'active'),
        ),
      ).toBeNull();
    }

    const readable = await bindSessionPrsFromPromptCommand(
      runtime,
      SESSION_C,
      '/verify-pr 78--publish=x--repo o/r',
    );
    expect(readable).toMatchObject({ scanned: 1, bound: 1 });
    expect(
      (
        await readSessionPrs(
          sessionService.getPrSessionPathForArchiveState(SESSION_C, 'active'),
        )
      )?.map((entry) => entry.number),
    ).toEqual([78]);
  });

  // 【補足】検証内容: `/review 42` の後の本文に `--repo acme/widgets` があると辞退され、その辞退が
  // repoDeclined として集計されること（黙ったバインド漏れと区別するため）。
  it('reports a /review declined by a --repo in its later prose', async () => {
    // The qualifier is read off the whole prompt, so a pasted command in the
    // body counts. Declining is right, but the decline has to be counted —
    // otherwise the missing badge is indistinguishable from a silent miss.
    //
    // 日本語
    // 修飾子はプロンプト全体から読まれるので、本文に貼り付けられたコマンドも数に入る。辞退は正しいが、
    // その辞退は集計されなければならない——さもないと、バッジが無いことが黙った取りこぼしと区別できない。
    await seedSession(SESSION_A);
    await appendUserText(
      SESSION_A,
      '/review 42\nSee: gh pr view 9 --repo acme/widgets',
    );
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(42, 'fix/42')],
    });

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result).toMatchObject({ bound: 0, repoDeclined: 1 });
    expect(
      await readSessionPrs(
        sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
      ),
    ).toBeNull();
  });

  // 【補足】検証内容: 他リポジトリの URL 形式（other/x の PR 5）と、同じ他リポジトリに限定された番号指定を
  // マージしても修飾子が失われず、このワークスペースの PR 5 をバインドしないこと。
  it('keeps a url form and a qualified number from binding this repo', async () => {
    // The url form names another repo's PR 5 and the bare claim is scoped to
    // the same other repo: merging them must not drop the qualifier and bind
    // this workspace's PR 5, which is a different PR.
    //
    // 日本語
    // URL 形式は別リポジトリの PR 5 を指し、番号のみの指定も同じ別リポジトリに限定されている: それらを
    // マージする際に修飾子を落として、このワークスペースの PR 5（別の PR）をバインドしてはならない。
    const chatsDir = path.join(
      new Storage(workspaceCwd).getProjectDir(),
      'chats',
    );
    await fsp.mkdir(chatsDir, { recursive: true });
    const record = (text: string, parent: string | null) =>
      JSON.stringify({
        uuid: `${SESSION_A}-${text}`,
        parentUuid: parent,
        sessionId: SESSION_A,
        timestamp: '2026-08-02T00:00:00.000Z',
        type: 'user',
        message: { role: 'user', parts: [{ text }] },
        cwd: workspaceCwd,
      });
    await fsp.writeFile(
      path.join(chatsDir, `${SESSION_A}.jsonl`),
      `${record('/review https://github.com/other/x/pull/5', null)}\n` +
        `${record('/verify-pr 5 --repo other/x', `${SESSION_A}-url`)}\n`,
      'utf8',
    );
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(5, 'fix/5')],
    });

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result).toMatchObject({ scanned: 1, bound: 0, written: 0 });
    expect(
      await readSessionPrs(
        sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
      ),
    ).toBeNull();
  });

  // 【補足】検証内容: `/verify-pr-watch 77` は /verify-pr コマンドとして読まないこと（戻り値 undefined、gh 呼び出し無し）。
  it('does not read /verify-pr-watch as the command', async () => {
    // The `[ \t]+` separator after the command name rejects this, exactly
    // like `/review-skill`; the lookahead only closes the number.
    //
    // 日本語
    // コマンド名の後の `[ \t]+` 区切りが、`/review-skill` とまったく同様にこれを拒否する。
    // 先読み（lookahead）は番号を閉じるためだけのもの。
    const result = await bindSessionPrsFromPromptCommand(
      runtime,
      SESSION_A,
      '/verify-pr-watch 77',
    );

    expect(result).toBeUndefined();
    expect(fetchGitHubPullRequestsMock).not.toHaveBeenCalled();
  });

  // 【補足】検証内容: /review には本来 --repo フラグが無いが、紛れ込んだ `--repo other/x` があれば
  // 安全側（fail-closed）に倒して辞退すること。
  it('declines a /review that carries a stray --repo', async () => {
    // `/review` has no `--repo` flag, but the shared grammar reads the
    // qualifier off the prompt, so a stray one fails closed instead of
    // binding a number the reviewer scoped elsewhere. The badge is missing,
    // never wrong.
    //
    // 日本語
    // `/review` には `--repo` フラグが無いが、共通の文法はプロンプトから修飾子を読むので、紛れ込んだ
    // 修飾子は、レビュアーが別の場所に限定した番号をバインドするのではなく、安全側に倒れる。
    // バッジは「欠ける」ことはあっても「誤る」ことはない。
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(77, 'fix/77')],
    });

    const result = await bindSessionPrsFromPromptCommand(
      runtime,
      SESSION_A,
      '/review 77 --repo other/x',
    );

    expect(result).toMatchObject({ scanned: 1, bound: 0, written: 0 });
    expect(
      await readSessionPrs(
        sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
      ),
    ).toBeNull();
  });

  // 【補足】検証内容: TUI のターンが記録する slash_command システムレコード（systemPayload.rawCommand）からも
  // `/verify-pr` を読み取り、一括処理でバインドすること。
  it('binds a /verify-pr command recorded in the transcript', async () => {
    // A TUI turn records the typed command in the slash_command system
    // record; the sweep must read /verify-pr from it, not just /review.
    //
    // 日本語
    // TUI のターンは入力されたコマンドを slash_command システムレコードに記録する。一括処理は
    // /review だけでなく /verify-pr もそこから読まなければならない。
    const chatsDir = path.join(
      new Storage(workspaceCwd).getProjectDir(),
      'chats',
    );
    await fsp.mkdir(chatsDir, { recursive: true });
    await fsp.writeFile(
      path.join(chatsDir, `${SESSION_A}.jsonl`),
      `${JSON.stringify({
        uuid: `${SESSION_A}-verify-88`,
        parentUuid: null,
        sessionId: SESSION_A,
        timestamp: '2026-08-02T00:00:00.000Z',
        type: 'system',
        subtype: 'slash_command',
        systemPayload: {
          phase: 'invocation',
          rawCommand: '/verify-pr 88 --publish',
        },
        cwd: workspaceCwd,
      })}\n`,
      'utf8',
    );
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(88, 'fix/88')],
    });

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result).toMatchObject({ scanned: 1, bound: 1 });
    expect(
      (
        await readSessionPrs(
          sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
        )
      )?.map((entry) => entry.number),
    ).toEqual([88]);
  });

  // 【補足】検証内容: アーカイブ済みセッションに届いたライブの `/review` は、アーカイブ側のサイドカーへ書き込まれること。
  it('binds a live /review into the archive sidecar', async () => {
    // A prompt can arrive for a session that was archived mid-life; the live
    // path must resolve the location and write the archived sidecar.
    //
    // 日本語
    // アーカイブされたセッションにもプロンプトは届きうる。ライブ経路は保存場所を解決し、
    // アーカイブ側のサイドカーに書き込まなければならない。
    await seedSession(SESSION_A);
    await archiveSession(SESSION_A);
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(79, 'fix/79')],
    });

    const result = await backfillWorkspaceSessionPrs(
      runtime,
      undefined,
      undefined,
      {
        liveCommand: { sessionId: SESSION_A, rawCommand: '/review 79' },
      },
    );

    expect(result).toMatchObject({ scanned: 1, bound: 1 });
    expect(
      await readSessionPrs(
        sessionService.getPrSessionPathForArchiveState(SESSION_A, 'archived'),
      ),
    ).toMatchObject([{ number: 79 }]);
  });

  // 【補足】検証内容: gh のページに該当エントリが無くても、ライブ `/review` の URL 形式だけでバインドできること。
  it('binds the URL form of a live /review without a gh page entry', async () => {
    // The typed URL names the PR and its repo; the page lookup need not know
    // the number for the form to supply the binding.
    //
    // 日本語
    // 入力された URL が PR とそのリポジトリを指しているので、その形式がバインディングを供給するのに
    // ページ検索がその番号を知っている必要はない。
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [],
    });

    const result = await backfillWorkspaceSessionPrs(
      runtime,
      undefined,
      undefined,
      {
        liveCommand: {
          sessionId: SESSION_A,
          rawCommand: '/review https://github.com/o/r/pull/43 --comment',
        },
      },
    );

    expect(result).toMatchObject({ scanned: 1, bound: 1 });
    expect(
      await readSessionPrs(
        sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
      ),
    ).toMatchObject([{ number: 43, url: 'https://github.com/o/r/pull/43' }]);
  });

  // 【補足】検証内容: 信頼されていない（trusted: false）ワークスペースでは、ライブのプロンプトを一切バインドせず
  // gh も呼ばないこと（関数自体が信頼ゲートを持つ）。
  it('does not bind a live prompt in an untrusted workspace', async () => {
    // The wrapper is exported for the prompt route; the trust gate must hold
    // even if a caller forgets to check it.
    //
    // 日本語
    // このラッパーはプロンプトのルート向けに export されている。呼び出し側がチェックを忘れても
    // 信頼ゲートは守られなければならない。
    const untrusted = { ...runtime, trusted: false } as WorkspaceRuntime;
    await bindSessionPrsFromPromptCommand(untrusted, SESSION_A, '/review 80');

    expect(fetchGitHubPullRequestsMock).not.toHaveBeenCalled();
    expect(
      await readSessionPrs(
        sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
      ),
    ).toBeNull();
  });

  // 【補足】検証内容: 上限いっぱいの状態でライブ `/review 11` が来たら、古い review バインディングも計画に加わり、
  // 最古の 1 が追い出されて 11 が入ること（バッジが凍結しない）。
  it('evicts the oldest review when a live /review reaches the cap', async () => {
    // A live bind names only the new command. Older review bindings must
    // still join the cap plan, or a full sidecar freezes the badge forever.
    //
    // 日本語
    // ライブのバインドは新しいコマンドだけを指定する。古い review バインディングも上限の計画に
    // 加わらなければならない。さもないと満杯のサイドカーがバッジを永遠に凍結させてしまう。
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    await seedPrSidecar(
      SESSION_A,
      Array.from({ length: SESSION_PR_LIST_LIMIT }, (_, index) => index + 1),
      'active',
      'review',
    );
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(11, 'fix/11')],
    });

    const result = await backfillWorkspaceSessionPrs(
      runtime,
      undefined,
      undefined,
      {
        liveCommand: { sessionId: SESSION_A, rawCommand: '/review 11' },
      },
    );

    expect(result).toMatchObject({ bound: 1, overLimit: 1 });
    expect(
      (await readSessionPrs(prPath))?.map((entry) => entry.number),
    ).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  });

  // 【補足】検証内容: スナップショット後・レーン取得前にアーカイブが完了した場合、ライブのバインドは
  // アクティブ側ではなくアーカイブ側のサイドカーに書き込まれること。
  it('writes a live bind into the archived sidecar when the session is archived before the lane', async () => {
    // The shared lane serialises in-flight transitions only; an archive that
    // completed between the snapshot and the lane must not leave the bind in
    // the active directory.
    //
    // 日本語
    // 共有レーンが直列化するのは進行中の遷移だけである。スナップショットとレーン取得の間に完了した
    // アーカイブによって、バインドがアクティブ側のディレクトリに取り残されてはならない。
    await seedSession(SESSION_A);
    const archiveCoordinator = new SessionArchiveCoordinator();
    const activePrPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    const archivedPrPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'archived',
    );
    sidecarReadHook.current = {
      path: activePrPath,
      run: async () => {
        await archiveCoordinator.runExclusiveMany([SESSION_A], async () => {
          await archiveSession(SESSION_A);
        });
      },
    };
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(77, 'fix/77')],
    });

    const result = await backfillWorkspaceSessionPrs(
      runtime,
      undefined,
      undefined,
      {
        archiveCoordinator,
        liveCommand: { sessionId: SESSION_A, rawCommand: '/review 77' },
      },
    );

    expect(result).toMatchObject({ bound: 1, written: 1 });
    expect(await readSessionPrs(archivedPrPath)).toMatchObject([
      { number: 77 },
    ]);
    expect(await readSessionPrs(activePrPath)).toBeNull();
  });

  // 【補足】検証内容: ブリッジがセッションを知らず（getSessionSummary が例外）トランスクリプトも消えている場合、
  // それは削除とみなし、ライブのバインドでサイドカーを復活させないこと。
  it('does not resurrect a deleted live session sidecar', async () => {
    // The bridge no longer knows the session, so a missing transcript is a
    // deletion, not a brand-new turn.
    //
    // 日本語
    // ブリッジがもうセッションを知らないので、トランスクリプトが無いのは新しいターンではなく削除である。
    await seedSession(SESSION_A);
    const activePrPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    const archivedPrPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'archived',
    );
    const chatsDir = path.join(
      new Storage(workspaceCwd).getProjectDir(),
      'chats',
    );
    sidecarReadHook.current = {
      path: activePrPath,
      run: async () => {
        await fsp.rm(path.join(chatsDir, `${SESSION_A}.jsonl`));
      },
    };
    vi.mocked(runtime.bridge.getSessionSummary).mockImplementation(() => {
      throw new Error('SessionNotFound');
    });
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(77, 'fix/77')],
    });

    const result = await backfillWorkspaceSessionPrs(
      runtime,
      undefined,
      undefined,
      {
        liveCommand: { sessionId: SESSION_A, rawCommand: '/review 77' },
      },
    );

    expect(result).toMatchObject({ bound: 0, written: 0 });
    expect(runtime.bridge.markSessionCatalogChanged).not.toHaveBeenCalled();
    expect(await readSessionPrs(activePrPath)).toBeNull();
    expect(await readSessionPrs(archivedPrPath)).toBeNull();
  });

  // 【補足】検証内容: ライブの review で上限による追い出しが起きても、source: 'create'（セッションが作成した PR）の
  // バインディングは最古であっても追い出されないこと。
  it('keeps create bindings when a live review evicts at the cap', async () => {
    // The cap may displace weaker review bindings, never a created PR. Put
    // the create first (oldest) so a filter/rank regression evicts it first.
    //
    // 日本語
    // 上限が押し出してよいのは弱い review バインディングであって、作成した PR では決してない。
    // create を先頭（最古）に置くことで、フィルタや順位付けの退行があればそれが真っ先に追い出されるようにしている。
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    await fsp.mkdir(path.dirname(prPath), { recursive: true });
    await fsp.writeFile(
      prPath,
      JSON.stringify({
        prs: [
          {
            number: 100,
            url: 'https://github.com/o/r/pull/100',
            createdAt: '2026-07-01T00:00:00.000Z',
            source: 'create',
          },
          ...Array.from({ length: SESSION_PR_LIST_LIMIT - 1 }, (_, index) => ({
            number: index + 1,
            url: `https://github.com/o/r/pull/${index + 1}`,
            createdAt: '2026-08-01T00:00:00.000Z',
            source: 'review' as const,
          })),
        ],
      }),
      'utf8',
    );
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(11, 'fix/11')],
    });

    const result = await backfillWorkspaceSessionPrs(
      runtime,
      undefined,
      undefined,
      {
        liveCommand: { sessionId: SESSION_A, rawCommand: '/review 11' },
      },
    );

    expect(result).toMatchObject({ bound: 1, overLimit: 1 });
    expect(
      (await readSessionPrs(prPath))?.map((entry) => entry.number),
    ).toEqual([100, 2, 3, 4, 5, 6, 7, 8, 9, 11]);
  });

  // 【補足】検証内容: すでにバインド済みの番号 5 へのライブ `/review` は、上限いっぱいでも何も動かさない（no-op）こと。
  // createdAt も変わらず、カタログ変更通知も出ない。
  it('does not evict when the live review is already bound at the cap', async () => {
    // A repeat review is a no-op even at the cap: no occupant moves, and the
    // request itself is the only "already bound" count.
    //
    // 日本語
    // 繰り返しのレビューは上限に達していても何もしない: どの占有者も動かず、
    // リクエスト自体だけが唯一の「すでにバインド済み」として数えられる。
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    await seedPrSidecar(
      SESSION_A,
      Array.from({ length: SESSION_PR_LIST_LIMIT }, (_, index) => index + 1),
      'active',
      'review',
    );
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(5, 'fix/5')],
    });

    const result = await backfillWorkspaceSessionPrs(
      runtime,
      undefined,
      undefined,
      {
        liveCommand: { sessionId: SESSION_A, rawCommand: '/review 5' },
      },
    );

    expect(result).toMatchObject({
      bound: 0,
      written: 0,
      overLimit: 0,
      alreadyBound: 1,
    });
    const prs = await readSessionPrs(prPath);
    expect(prs?.map((entry) => entry.number)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10,
    ]);
    expect(
      prs?.every((entry) => entry.createdAt === '2026-08-01T00:00:00.000Z'),
    ).toBe(true);
    expect(runtime.bridge.markSessionCatalogChanged).not.toHaveBeenCalled();
  });

  // 【補足】検証内容: コミット時点でセッションの所在（active/archived）の取得が失敗したら、active と仮定せず
  // 安全側に倒して何も書き込まないこと。getSessionLocation の 3 回目の呼び出しだけを失敗させて再現する。
  it('fails closed when the commit-time session location cannot be resolved', async () => {
    // A live bind must not assume active when the location lookup fails.
    // ライブのバインドは、所在の検索が失敗したときに active だと仮定してはならない。
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    const getLocation = vi.spyOn(
      SessionService.prototype,
      'getSessionLocation',
    );
    getLocation
      .mockResolvedValueOnce('active')
      .mockResolvedValueOnce('active')
      .mockRejectedValueOnce(new Error('location unavailable'));
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(77, 'fix/77')],
    });

    try {
      const result = await backfillWorkspaceSessionPrs(
        runtime,
        undefined,
        undefined,
        {
          liveCommand: { sessionId: SESSION_A, rawCommand: '/review 77' },
        },
      );

      expect(result).toMatchObject({ bound: 0, written: 0 });
      expect(await readSessionPrs(prPath)).toBeNull();
    } finally {
      getLocation.mockRestore();
    }
  });

  // 【補足】検証内容: 巨大な `/review` プロンプト（http://a の 25,000 回繰り返し）は正規表現に渡す前に弾かれ、
  // 1 秒未満で終わること。正規表現のバックトラッキングによる ReDoS（正規表現 DoS）対策の回帰テスト。
  it(
    'does not scan an oversized review prompt',
    { timeout: 10_000 },
    async () => {
      // The grammar backtracks quadratically; the live hook must bound the
      // input before it reaches the regex. The elapsed assertion is what
      // makes removing the bound fail rather than merely run slowly.
      //
      // 日本語
      // 文法の正規表現は 2 乗オーダーでバックトラックする。ライブのフックは正規表現に届く前に入力長を
      // 制限しなければならない。経過時間のアサーションがあるからこそ、制限を外したときに「遅く動くだけ」
      // ではなく失敗するようになる。
      const prompt = '/review ' + 'http://a'.repeat(25_000);
      const started = Date.now();
      await bindSessionPrsFromPromptCommand(runtime, SESSION_A, prompt);
      expect(Date.now() - started).toBeLessThan(1_000);

      expect(fetchGitHubPullRequestsMock).not.toHaveBeenCalled();
      expect(
        await readSessionPrs(
          sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
        ),
      ).toBeNull();
    },
  );

  // 【補足】検証内容: 公開ラッパー bindSessionPrsFromPromptCommand() が liveCommand（対象セッションのみ）を注入し、
  // アーカイブレーン（runSharedMany）を対象セッションで取得すること。他のセッションはバインドされない。
  it('binds only the named session through the trusted wrapper', async () => {
    // The wrapper must inject liveCommand (target-only) and forward the lane.
    // ラッパーは liveCommand（対象のみ）を注入し、レーンを転送しなければならない。
    await seedSession(SESSION_B);
    await seedReviewedNumbers(SESSION_B, 66, 66);
    const coordinator = new SessionArchiveCoordinator();
    const laneSpy = vi.spyOn(coordinator, 'runSharedMany');
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(66, 'fix/66'), pr(77, 'fix/77')],
    });

    await bindSessionPrsFromPromptCommand(runtime, SESSION_A, '/review 77', {
      archiveCoordinator: coordinator,
    });

    expect(
      await readSessionPrs(
        sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
      ),
    ).toMatchObject([{ number: 77, source: 'review' }]);
    expect(
      await readSessionPrs(
        sessionService.getPrSessionPathForArchiveState(SESSION_B, 'active'),
      ),
    ).toBeNull();
    expect(laneSpy).toHaveBeenCalledWith([SESSION_A], expect.any(Function));
  });

  // 【補足】検証内容: レビュー系コマンドでないプロンプト（'hello there'）では、ワークツリーのサイドカーがあっても
  // パイプライン全体を実行しない（ラッパーの解析ゲートで止まる）こと。
  it('does not run the pipeline for a non-review prompt with a worktree sidecar', async () => {
    // Without the wrapper's parse gate this would sweep and bind pr-123.
    // ラッパーの解析ゲートが無いと、これは一括処理になって pr-123 をバインドしてしまう。
    await seedWorktreeSidecar(SESSION_C, 'pr-123', 'worktree-pr-123');

    await bindSessionPrsFromPromptCommand(runtime, SESSION_C, 'hello there');

    expect(fetchGitHubPullRequestsMock).not.toHaveBeenCalled();
    expect(
      await readSessionPrs(
        sessionService.getPrSessionPathForArchiveState(SESSION_C, 'active'),
      ),
    ).toBeNull();
  });

  // 【補足】検証内容: コミット時点でセッションの所在が 'conflict'（active と archived の両方にある等）なら、
  // ブリッジへの問い合わせにフォールスルーせず、どちらのディレクトリにも書き込まないこと。
  it('fails closed when the session location is conflicted at commit time', async () => {
    // A conflict must not fall through to the bridge probe and write into a
    // directory the resolver refused to disambiguate.
    //
    // 日本語
    // 競合（conflict）を、ブリッジへの問い合わせにフォールスルーさせて、リゾルバーが曖昧さの解消を
    // 拒否したディレクトリに書き込ませてはならない。
    const activePrPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    const archivedPrPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'archived',
    );
    const getLocation = vi.spyOn(
      SessionService.prototype,
      'getSessionLocation',
    );
    getLocation
      .mockResolvedValueOnce('active')
      .mockResolvedValueOnce('active')
      .mockResolvedValueOnce('conflict');
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(77, 'fix/77')],
    });

    try {
      const result = await backfillWorkspaceSessionPrs(
        runtime,
        undefined,
        undefined,
        {
          liveCommand: { sessionId: SESSION_A, rawCommand: '/review 77' },
        },
      );

      expect(result).toMatchObject({ bound: 0, written: 0 });
      expect(await readSessionPrs(activePrPath)).toBeNull();
      expect(await readSessionPrs(archivedPrPath)).toBeNull();
    } finally {
      getLocation.mockRestore();
    }
  });

  // 【補足】検証内容: アシスタントの発言やツール結果に含まれる `/review 55` はバインドの根拠にせず、
  // ユーザーのコマンドレコードだけを数えること。
  it('ignores /review mentions outside user text records', async () => {
    // Assistant prose and tool results quote `/review <N>` without
    // requesting one; only the user's command records count.
    //
    // 日本語
    // アシスタントの文章やツールの結果は、レビューを要求することなく `/review <N>` を引用する。
    // 数に入るのはユーザーのコマンドレコードだけ。
    await seedSession(SESSION_G);
    const chatsDir = path.join(
      new Storage(workspaceCwd).getProjectDir(),
      'chats',
    );
    await fsp.appendFile(
      path.join(chatsDir, `${SESSION_G}.jsonl`),
      `${JSON.stringify({
        uuid: `${SESSION_G}-assistant`,
        parentUuid: `${SESSION_G}-user-1`,
        sessionId: SESSION_G,
        timestamp: '2026-08-02T00:00:00.000Z',
        type: 'assistant',
        message: {
          role: 'model',
          parts: [{ text: 'I will run /review 55 for you.' }],
        },
        cwd: workspaceCwd,
      })}\n`,
      'utf8',
    );
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(55, 'fix/55')],
    });

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result).toMatchObject({ bound: 0 });
  });

  // 【補足】検証内容: トランスクリプトに記録されたセッションの git ブランチ名（gitBranch）からはバインドしないこと
  // （ノイズが多いことが計測でわかり、この情報源は削除された）。
  it('does not bind the session git branch (noise source removed)', async () => {
    await seedSession(SESSION_G, 'fix/thing');
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(42, 'fix/thing')],
    });

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result).toMatchObject({ scanned: 1, bound: 0 });
  });

  // 【補足】検証内容: トランスクリプト中の `gh pr create` 等のシェルコマンドの出力痕跡からはバインドしないこと
  // （偽造可能なため情報源から削除された）。候補が無いので gh も起動しない。
  it('does not bind PRs from transcript gh pr create traces (source removed)', async () => {
    // Transcript traces carry no gh-side attribution per historical command:
    // an echo-shaped command that merely mentions `gh pr create` passes the
    // execution gate and can print any same-repo URL, forging a binding.
    // Live creates bind through the shell post-hook (verified with gh
    // itself); backfill must not recover them from text.
    //
    // 日本語
    // トランスクリプトの痕跡には、過去のコマンドごとの gh 側の帰属情報が無い: `gh pr create` に言及するだけの
    // echo のようなコマンドでも実行ゲートを通過し、同じリポジトリの任意の URL を出力してバインディングを
    // 偽造できてしまう。ライブの PR 作成はシェルのポストフック（gh 自体で確認済み）を通じてバインドされる。
    // バックフィルはテキストからそれを復元してはならない。
    fetchRemoteWebUrlMock.mockResolvedValue('https://github.com/o/r');
    const sessionId = '00000000-0000-4000-8000-000000000008';
    await seedSession(sessionId);
    await appendShellCommand(
      sessionId,
      'gh pr create --title x --body y',
      'created\nhttps://github.com/o/r/pull/99\n',
    );
    await appendShellCommand(
      sessionId,
      'gh pr view 98 --json url -q .url',
      'https://github.com/o/r/pull/98\n',
    );
    await appendShellCommand(
      sessionId,
      'gh pr create --title x',
      'https://github.com/evil/other/pull/5\n',
    );
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'cli_unavailable',
    });

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result).toMatchObject({ scanned: 1, bound: 0 });
    // No candidates at all — gh must not be spawned for the run.
    // 候補がまったく無い——この実行のために gh を起動してはならない。
    expect(fetchGitHubPullRequestsMock).not.toHaveBeenCalled();
    expect(
      await readSessionPrs(
        sessionService.getPrSessionPathForArchiveState(sessionId, 'active'),
      ),
    ).toBeNull();
  });

  // 【補足】検証内容: ユーザーが付けた slug `pr-0` から番号 0 をバインドしないこと。
  it('never binds number 0 from a pr-0 user slug', async () => {
    fetchRemoteWebUrlMock.mockResolvedValue('https://github.com/o/r');
    await seedSession(SESSION_F);
    await seedWorktreeSidecar(SESSION_F, 'pr-0', 'worktree-pr-0');
    fetchGitHubPullRequestsMock.mockResolvedValue({ kind: 'not_a_repo' });

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result).toMatchObject({ bound: 0 });
  });

  // 【補足】検証内容（セキュリティ）: トランスクリプト内の sessionId が `../../pwn` のようなパストラバーサルを含む場合、
  // サイドカーのパスを組み立てる前に拒否し（scanned: 0）、chats ディレクトリの外にファイルを作らないこと。
  it('rejects traversal sessionIds before building sidecar paths', async () => {
    const fileName = '00000000-0000-4000-8000-00000000000a';
    const traversalId = '../../pwn';
    const chatsDir = path.join(
      new Storage(workspaceCwd).getProjectDir(),
      'chats',
    );
    await fsp.mkdir(chatsDir, { recursive: true });
    await fsp.writeFile(
      path.join(chatsDir, `${fileName}.jsonl`),
      `${JSON.stringify({
        uuid: `${fileName}-user-1`,
        parentUuid: null,
        sessionId: traversalId,
        timestamp: '2026-08-01T00:00:00.000Z',
        type: 'user',
        message: { role: 'user', parts: [{ text: 'hello' }] },
        cwd: workspaceCwd,
      })}\n`,
      'utf8',
    );
    fetchRemoteWebUrlMock.mockResolvedValue('https://github.com/o/r');
    fetchGitHubPullRequestsMock.mockResolvedValue({ kind: 'not_a_repo' });

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result).toMatchObject({ scanned: 0, bound: 0 });
    const escapedSidecar = sessionService.getPrSessionPathForArchiveState(
      traversalId,
      'active',
    );
    expect(path.relative(chatsDir, escapedSidecar).startsWith('..')).toBe(true);
    await expect(fsp.access(escapedSidecar)).rejects.toThrow();
  });

  // 【補足】transcriptRecord()/appendShellCommand() が生成するレコードの uuid・callId を一意にするための連番カウンター。
  let appendCounter = 0;

  // 【補足】テスト用ヘルパー: 追記用のトランスクリプトレコード（user または assistant）1 行分の JSON 文字列を作る。
  // Gemini 形式のメッセージなので、assistant の role は 'model' になる。
  function transcriptRecord(
    sessionId: string,
    type: 'user' | 'assistant',
    parts: unknown[],
  ): string {
    appendCounter += 1;
    return JSON.stringify({
      uuid: `${sessionId}-extra-${appendCounter}`,
      parentUuid: `${sessionId}-user-1`,
      sessionId,
      timestamp: '2026-08-02T00:00:00.000Z',
      type,
      message: { role: type === 'user' ? 'user' : 'model', parts },
      cwd: workspaceCwd,
    });
  }

  // 【補足】テスト用ヘルパー: 指定したテキストのユーザーレコードをトランスクリプトに追記する。
  // 関数宣言は巻き上げ（hoisting）されるので、これより上のテストからも呼べる。
  async function appendUserText(
    sessionId: string,
    text: string,
  ): Promise<void> {
    const chatsDir = path.join(
      new Storage(workspaceCwd).getProjectDir(),
      'chats',
    );
    await fsp.appendFile(
      path.join(chatsDir, `${sessionId}.jsonl`),
      transcriptRecord(sessionId, 'user', [{ text }]) + '\n',
      'utf8',
    );
  }

  // 【補足】テスト用ヘルパー: run_shell_command ツールの呼び出し（functionCall）と、その結果（functionResponse）の
  // 2 レコードを追記し、シェルコマンド実行の痕跡をトランスクリプトに再現する。
  async function appendShellCommand(
    sessionId: string,
    command: string,
    output: string,
  ): Promise<void> {
    appendCounter += 1;
    const callId = `call-${appendCounter}`;
    const chatsDir = path.join(
      new Storage(workspaceCwd).getProjectDir(),
      'chats',
    );
    await fsp.appendFile(
      path.join(chatsDir, `${sessionId}.jsonl`),
      transcriptRecord(sessionId, 'assistant', [
        {
          functionCall: {
            id: callId,
            name: 'run_shell_command',
            args: { command },
          },
        },
      ]) +
        '\n' +
        transcriptRecord(sessionId, 'user', [
          {
            functionResponse: {
              id: callId,
              name: 'run_shell_command',
              response: { output },
            },
          },
        ]) +
        '\n',
      'utf8',
    );
  }

  // 【補足】検証内容: ワークスペースのリポジトリキーが不明（origin 解決不可）なとき、gh のページに別リポジトリ
  // （upstream）の同じ番号の PR があってもバインドせず、安全側に倒すこと。
  it('fails closed on the gh page when the workspace repo key is unknown', async () => {
    // An upstream-only remote layout leaves no resolvable origin (key
    // undefined) while `gh pr list` still resolves a repo — the page map
    // must not bind that repo's PRs on a bare number collision.
    //
    // 日本語
    // upstream だけのリモート構成では解決可能な origin が無い（キーが undefined）一方で、`gh pr list` は
    // あるリポジトリを解決してしまう——ページのマップは、番号のみの衝突でそのリポジトリの PR をバインドしてはならない。
    fetchRemoteWebUrlMock.mockResolvedValue(undefined);
    await seedSession(SESSION_A);
    await seedWorktreeSidecar(SESSION_A, 'pr-42', 'worktree-pr-42');
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [
        {
          ...pr(42, 'whatever'),
          url: 'https://github.com/upstream-owner/upstream-repo/pull/42',
        },
      ],
    });

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result).toMatchObject({ bound: 0, unresolved: 1 });
    expect(
      await readSessionPrs(
        sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
      ),
    ).toBeNull();
  });

  // 【補足】検証内容: 8 件の永続化済みエントリに対して候補が 3 つ（規約 101、レビュー 102・103）ある場合、
  // 空きスロット 2 つだけを提供し（強いものを最後に）、既存の占有者は動かさず、最も弱い候補（102）は待たされること。
  it('offers only free sidecar slots, never evicting persisted occupants', async () => {
    // Seeded at 8 with two reviewed candidates plus the convention number:
    // the run offers only the two FREE slots (strongest last), leaves every
    // persisted occupant untouched, and the weakest candidate waits for a
    // free slot instead of displacing one.
    //
    // 日本語
    // 8 件で初期化し、レビュー候補 2 つと規約番号を用意する: 実行は 2 つの「空き」スロットだけを提供し
    // （強いものを最後に）、永続化済みの占有者には一切手を付けず、最も弱い候補は誰かを押し出すのではなく
    // 空きスロットを待つ。
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    await writeSessionPrs(
      prPath,
      Array.from({ length: 8 }, (_, i) => ({
        number: i + 1,
        url: `https://github.com/o/r/pull/${i + 1}`,
        createdAt: `2026-08-01T00:00:0${i}.000Z`,
        source: 'review' as const,
      })),
    );
    await seedSession(SESSION_A);
    await seedWorktreeSidecar(SESSION_A, 'pr-101', 'worktree-pr-101');
    await appendUserText(SESSION_A, '/review 102');
    await appendUserText(SESSION_A, '/review 103');
    fetchGitHubPullRequestsMock.mockResolvedValue({ kind: 'cli_unavailable' });

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result).toMatchObject({ bound: 2, alreadyBound: 0 });
    const final = await readSessionPrs(prPath);
    expect(final?.map((p) => p.number)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 103, 101,
    ]);
    expect(final?.[0]?.createdAt).toBe('2026-08-01T00:00:00.000Z');
  });

  // 【補足】検証内容: TUI でスラッシュコマンドを入力した場合（ユーザーレコードには展開済みのスキル本文が入る）、
  // slash_command システムレコードの rawCommand から `/review 55` を読み取ってバインドすること。
  it('binds /review typed through the TUI slash-command expansion', async () => {
    // The TUI records the EXPANDED skill body as the user record — the
    // typed command appended at its end is out of pattern reach; it
    // survives only in the slash_command system record's rawCommand.
    //
    // 日本語
    // TUI は「展開された」スキル本文をユーザーレコードとして記録する——入力されたコマンドはその末尾に
    // 追加されるのでパターンの届く範囲外にあり、slash_command システムレコードの rawCommand にしか残らない。
    await seedSession(SESSION_A);
    await seedSession(SESSION_B);
    const chatsDir = path.join(
      new Storage(workspaceCwd).getProjectDir(),
      'chats',
    );
    const expandedBody = {
      text: 'You are the /review skill. Steps: ...\n/review 55',
    };
    await fsp.appendFile(
      path.join(chatsDir, `${SESSION_A}.jsonl`),
      transcriptRecord(SESSION_A, 'user', [expandedBody]) +
        '\n' +
        JSON.stringify({
          uuid: `${SESSION_A}-slash`,
          parentUuid: `${SESSION_A}-user-1`,
          sessionId: SESSION_A,
          timestamp: '2026-08-02T00:00:00.000Z',
          type: 'system',
          subtype: 'slash_command',
          systemPayload: { phase: 'invocation', rawCommand: '/review 55' },
          cwd: workspaceCwd,
        }) +
        '\n',
      'utf8',
    );
    // Control: the expanded user record ALONE (no slash record) must not
    // bind — the command sits at the part's end, out of pattern reach.
    //
    // 日本語
    // 対照群: 展開されたユーザーレコード「だけ」（スラッシュレコード無し）ではバインドしてはならない——
    // コマンドはパートの末尾にあり、パターンの届く範囲外にある。
    await fsp.appendFile(
      path.join(chatsDir, `${SESSION_B}.jsonl`),
      transcriptRecord(SESSION_B, 'user', [expandedBody]) + '\n',
      'utf8',
    );
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(55, 'fix/55')],
    });

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result).toMatchObject({ bound: 1 });
    const prs = await readSessionPrs(
      sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
    );
    expect(prs?.[0]).toMatchObject({ number: 55 });
    expect(
      await readSessionPrs(
        sessionService.getPrSessionPathForArchiveState(SESSION_B, 'active'),
      ),
    ).toBeNull();
  });

  // 【補足】検証内容: 実行を重ねてレビュー番号が上限以上に蓄積しても、毎回再提示される規約番号 7 は
  // 生き残り、最も弱いレビュー番号（101）が押し出されること。
  it('keeps the convention binding across runs as weaker numbers accumulate', async () => {
    // Run 1 binds the convention number alone; later runs accumulate more
    // reviewed numbers than the sidecar cap holds. The convention number is
    // re-offered on every run and must survive each one — a plain
    // head-eviction drops it once enough weaker numbers land after it.
    //
    // 日本語
    // 実行 1 は規約番号だけをバインドする。後の実行ではサイドカーの上限より多いレビュー番号が蓄積する。
    // 規約番号は毎回再提示され、毎回生き残らなければならない——単純な先頭からの追い出しだと、
    // 十分な数の弱い番号が後ろに入った時点でそれを落としてしまう。
    await seedSession(SESSION_A);
    await seedWorktreeSidecar(SESSION_A, 'pr-7', 'worktree-pr-7');
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    fetchGitHubPullRequestsMock.mockResolvedValue({ kind: 'cli_unavailable' });

    const run1 = await backfillWorkspaceSessionPrs(runtime);
    expect(run1.bound).toBe(1);
    expect((await readSessionPrs(prPath))?.map((p) => p.number)).toEqual([7]);

    for (const n of [101, 102, 103, 104, 105]) {
      await appendUserText(SESSION_A, `/review ${n}`);
    }
    const run2 = await backfillWorkspaceSessionPrs(runtime);
    expect(run2.bound).toBe(5);
    expect((await readSessionPrs(prPath))?.map((p) => p.number)).toEqual([
      7, 101, 102, 103, 104, 105,
    ]);

    for (const n of [106, 107, 108, 109, 110]) {
      await appendUserText(SESSION_A, `/review ${n}`);
    }
    const run3 = await backfillWorkspaceSessionPrs(runtime);
    expect(run3.bound).toBe(5);
    const afterRun3 = await readSessionPrs(prPath);
    // The cap planner re-trims the re-offered reviewed window: the weakest
    // reviewed occupant (101) makes room for the newcomers, while the
    // convention binding — planned last — survives every run.
    //
    // 日本語
    // 上限のプランナーは再提示されたレビューの範囲を切り詰め直す: 最も弱いレビュー由来の占有者（101）が
    // 新参のために場所を空け、規約のバインディング——計画の最後に置かれる——はすべての実行で生き残る。
    expect(afterRun3?.map((p) => p.number)).toEqual([
      7, 102, 103, 104, 105, 106, 107, 108, 109, 110,
    ]);
  });

  // 【補足】検証内容: ユーザーテキストの文中（行頭以外）に出てくる `/review 77` や、パス中の `review-pr-<n> (#9205)` を
  // コマンドとして読まないこと（同梱スキル本文がユーザーレコードとして記録されるため）。
  it('does not bind /review named mid-prose in user text', async () => {
    // Bundled skill bodies are recorded verbatim as user records; a
    // line-anchored pattern must not read a `/review` mention inside prose
    // as a command — neither `/review <N>` mid-line nor one inside a
    // literal path followed by a `(#N)` token.
    //
    // 日本語
    // 同梱スキルの本文はそのままユーザーレコードとして記録される。行頭に固定されたパターンは、文中の
    // `/review` への言及をコマンドとして読んではならない——行の途中の `/review <N>` も、リテラルのパスの中で
    // `(#N)` トークンが後に続くものも。
    await seedSession(SESSION_A);
    await appendUserText(
      SESSION_A,
      'Save reports under .qwen/tmp/review-pr-<n> (#9205) and run /review 77 before merging',
    );
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(9205, 'docs'), pr(77, 'fix/77')],
    });

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result).toMatchObject({ bound: 0 });
    expect(
      await readSessionPrs(
        sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
      ),
    ).toBeNull();
  });

  // 【補足】検証内容: `/review 42 and fix #7` では、ユーザーが指定した 42 だけをバインドし、同じ行の後続トークン #7 は無視すること。
  it('binds the number the user named, not a later token on the line', async () => {
    await seedSession(SESSION_A);
    await appendUserText(SESSION_A, '/review 42 and fix #7');
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(42, 'fix/42'), pr(7, 'fix/7')],
    });

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result).toMatchObject({ bound: 1 });
    const prs = await readSessionPrs(
      sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
    );
    expect(prs?.map((p) => p.number)).toEqual([42]);
  });

  // 【補足】検証内容: 数字で始まるファイルパス（`001_init.sql`、`2026-08-25-notes.md`）を `/review` に渡しても
  // PR 番号として誤読しないこと。
  it('does not bind digit-leading file paths passed to /review', async () => {
    // `/review <file-path>` is another documented invocation form of the
    // review skill; a digit-leading path must not forge a binding on its
    // digit run (`001_init.sql` is not PR 1).
    //
    // 日本語
    // `/review <file-path>` は review スキルのもう 1 つの文書化された呼び出し形式である。数字で始まる
    // パスが、その数字部分でバインディングを偽造してはならない（`001_init.sql` は PR 1 ではない）。
    await seedSession(SESSION_A);
    await appendUserText(SESSION_A, '/review 001_init.sql');
    await appendUserText(SESSION_A, '/review 2026-08-25-notes.md');
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(1, 'fix/1'), pr(2026, 'fix/2026')],
    });

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result).toMatchObject({ bound: 0 });
    expect(
      await readSessionPrs(
        sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
      ),
    ).toBeNull();
  });

  // 【補足】検証内容: 一括処理（トランスクリプトのスキャン）でも、`/verify-pr 77--publish` のくっついたフラグ形式を
  // ライブ経路と同じ文法で読み、バインドすること。
  it('binds a transcript number glued to a --flag', async () => {
    // The sweep reads the same grammar as the live path: a user record
    // typing `/verify-pr 77--publish` without the space must still earn the
    // badge on the next backfill.
    //
    // 日本語
    // 一括処理はライブ経路と同じ文法を読む: スペース無しで `/verify-pr 77--publish` と入力したユーザーレコードも、
    // 次回のバックフィルでバッジを得なければならない。
    await seedSession(SESSION_A);
    await appendUserText(SESSION_A, '/verify-pr 77--publish');
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(77, 'fix/77')],
    });

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result).toMatchObject({ bound: 1 });
    expect(
      (
        await readSessionPrs(
          sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
        )
      )?.map((entry) => entry.number),
    ).toEqual([77]);
  });

  // 【補足】検証内容: `77-publish` や `78-` のような単一ダッシュの末尾はフラグではないので、バインドしないこと。
  it('does not bind a number followed by a single-dash suffix', async () => {
    // The glued `--flag` exception must not widen into single-dash tokens:
    // date-style file names (`2026-08-25-notes.md`, covered above) and a
    // trailing lone dash are not flags and must not forge a binding.
    //
    // 日本語
    // くっついた `--flag` の例外を単一ダッシュのトークンにまで広げてはならない: 日付形式のファイル名
    // （`2026-08-25-notes.md`、上でカバー済み）や末尾の単独のダッシュはフラグではなく、バインディングを偽造してはならない。
    await seedSession(SESSION_A);
    await appendUserText(SESSION_A, '/verify-pr 77-publish');
    await seedSession(SESSION_B);
    await appendUserText(SESSION_B, '/review 78-');
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(77, 'fix/77'), pr(78, 'fix/78')],
    });

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result).toMatchObject({ bound: 0 });
    expect(
      await readSessionPrs(
        sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
      ),
    ).toBeNull();
    expect(
      await readSessionPrs(
        sessionService.getPrSessionPathForArchiveState(SESSION_B, 'active'),
      ),
    ).toBeNull();
  });

  // 【補足】検証内容: ダブルダッシュを含むファイル名、数字だけの末尾、単独の `--` はフラグとみなさずバインドしないこと。
  // /review では拡張子なしパス（`42--notes`）も拒否し、/verify-pr でも同じ除外が直接効いていることを確認する。
  it('does not bind double-dash file names or a bare double-dash tail', async () => {
    // The glued exception is for flag-shaped tails only: a `--`-separated
    // file name, a digit-only tail, or a lone `--` is not a flag and must
    // not reopen the file-path forgery class.
    //
    // 日本語
    // くっついた形の例外はフラグ形の末尾だけのもの: `--` 区切りのファイル名、数字だけの末尾、単独の `--` は
    // フラグではなく、ファイルパスによる偽造という問題を再び開いてはならない。
    await seedSession(SESSION_A);
    await appendUserText(SESSION_A, '/review 42--diff.patch');
    await appendUserText(SESSION_A, '/review 2026--08-25-notes.md');
    await appendUserText(SESSION_A, '/review 3--implementation.md');
    await appendUserText(SESSION_A, '/review 42--');
    await appendUserText(SESSION_A, '/review 42--45');
    // Extension-less paths are indistinguishable from a glued flag, so
    // /review keeps the strict closure entirely — the tolerance is
    // /verify-pr's, which takes no file path.
    //
    // 日本語
    // 拡張子なしのパスはくっついたフラグと区別できないので、/review は厳密な閉じ方をそのまま維持する——
    // 許容は /verify-pr のもので、こちらはファイルパスを取らない。
    await appendUserText(SESSION_A, '/review 42--notes');
    await appendUserText(SESSION_A, '/review 3--implementation');
    // The same exclusions on the tolerance-holder itself: /review's policy
    // would mask a widened tail grammar, so /verify-pr must pin it directly.
    //
    // 日本語
    // 許容を持つ側そのものにも同じ除外を確認する: /review のポリシーは広がりすぎた末尾文法を覆い隠してしまうので、
    // /verify-pr で直接それを固定しなければならない。
    await appendUserText(SESSION_A, '/verify-pr 42--diff.patch');
    await appendUserText(SESSION_A, '/verify-pr 2026--08-25-notes.md');
    await appendUserText(SESSION_A, '/verify-pr 3--implementation.md');
    await appendUserText(SESSION_A, '/verify-pr 42--');
    await appendUserText(SESSION_A, '/verify-pr 42--45');
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(42, 'fix/42'), pr(2026, 'fix/2026'), pr(3, 'fix/3')],
    });

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result).toMatchObject({ bound: 0 });
    expect(
      await readSessionPrs(
        sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
      ),
    ).toBeNull();
  });

  // 【補足】検証内容（一括処理版）: 本文中に数字がくっついた --repo があるだけなら、番号のみのバインドを辞退しないこと。
  it('binds a transcript bare number beside prose mentioning digit-glued --repo', async () => {
    // The sweep shares the flag detector: prose digits must not decline a
    // legitimate bare binding here either, including the line-final shape
    // no right-hand boundary can distinguish.
    //
    // 日本語
    // 一括処理もフラグ検出器を共有している: ここでも本文中の数字が正当な番号のみのバインディングを
    // 辞退させてはならない。右側の境界では区別できない、行末にある形も含めて。
    await seedSession(SESSION_A);
    await appendUserText(SESSION_A, '/review 42 docs/a1--repo.md');
    await seedSession(SESSION_B);
    await appendUserText(SESSION_B, '/review 42 docs/a1--repo');
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(42, 'fix/42')],
    });

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result).toMatchObject({ bound: 2 });
    for (const sessionId of [SESSION_A, SESSION_B]) {
      expect(
        (
          await readSessionPrs(
            sessionService.getPrSessionPathForArchiveState(sessionId, 'active'),
          )
        )?.map((entry) => entry.number),
      ).toEqual([42]);
    }
  });

  // 【補足】検証内容（一括処理版）: 連鎖したくっついた --repo は値が無ければ辞退し、読める値（o/r）ならバインドすること。
  it('declines a chained glued --repo on the sweep and keeps its readable value', async () => {
    // The sweep shares the chain-aware qualifier detector.
    // 一括処理も連鎖を考慮した修飾子の検出器を共有している。
    await seedSession(SESSION_A);
    await appendUserText(SESSION_A, '/verify-pr 77--publish--repo');
    await seedSession(SESSION_B);
    await appendUserText(SESSION_B, '/verify-pr 78--publish--repo o/r');
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(77, 'fix/77'), pr(78, 'fix/78')],
    });

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result).toMatchObject({ bound: 1, repoDeclined: 1 });
    expect(
      await readSessionPrs(
        sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
      ),
    ).toBeNull();
    expect(
      (
        await readSessionPrs(
          sessionService.getPrSessionPathForArchiveState(SESSION_B, 'active'),
        )
      )?.map((entry) => entry.number),
    ).toEqual([78]);
  });

  // 【補足】検証内容（一括処理版）: 番号部分 `42--notes` が拒否されても、同じ行の URL 形式（PR 7）はバインドされること。
  it('binds the URL evidence of a transcript /review whose bare token is a glued file path', async () => {
    await seedSession(SESSION_A);
    await appendUserText(
      SESSION_A,
      '/review 42--notes https://github.com/o/r/pull/7',
    );
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(7, 'fix/7')],
    });

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result).toMatchObject({ bound: 1 });
    expect(
      await readSessionPrs(
        sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
      ),
    ).toMatchObject([{ number: 7, url: 'https://github.com/o/r/pull/7' }]);
  });

  // 【補足】検証内容（一括処理版）: 後続行・引用符内の URL はバインドせず、値付きリンクの後の --repo は辞退すること。
  it('keeps the anchored URL gap and the valued-link chain on the sweep', async () => {
    // The sweep shares both grammars: a later-line or quoted URL binds
    // nothing, and a --repo after a valued glued link still declines.
    //
    // 日本語
    // 一括処理は両方の文法を共有している: 後続行や引用符内の URL は何もバインドせず、
    // 値付きのくっついたリンクの後の --repo はやはり辞退する。
    await seedSession(SESSION_A);
    await appendUserText(
      SESSION_A,
      '/review 42--notes\nsee https://github.com/o/r/pull/7 for context',
    );
    await seedSession(SESSION_B);
    await appendUserText(
      SESSION_B,
      '/review 42--notes "see https://github.com/o/r/pull/7"',
    );
    await seedSession(SESSION_C);
    await appendUserText(SESSION_C, '/verify-pr 77--publish=x--repo');
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(7, 'fix/7'), pr(77, 'fix/77')],
    });

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result).toMatchObject({ bound: 0, repoDeclined: 1 });
    for (const sessionId of [SESSION_A, SESSION_B, SESSION_C]) {
      expect(
        await readSessionPrs(
          sessionService.getPrSessionPathForArchiveState(sessionId, 'active'),
        ),
      ).toBeNull();
    }
  });

  // 【補足】検証内容: 他リポジトリの URL 形式で指定された番号を、このワークスペースの同じ番号の PR として
  // バインドしないこと。また `/review 0` も数えない（unresolved にもならない）こと。
  it('rejects foreign-repo and zero /review numbers', async () => {
    // The URL form names another repo: resolution must not bind the
    // workspace's own same-numbered PR instead. `/review 0` must not count
    // either — PR 0 does not exist, and counting it would report a phantom
    // bind that never persists.
    //
    // 日本語
    // URL 形式は別のリポジトリを指している: 解決処理が代わりにワークスペース自身の同じ番号の PR を
    // バインドしてはならない。`/review 0` も数えてはならない——PR 0 は存在せず、数えると永続化されない
    // 幻のバインドを報告することになる。
    await seedSession(SESSION_A);
    await appendUserText(
      SESSION_A,
      '/review https://github.com/other-org/repoB/pull/42 --comment',
    );
    await seedSession(SESSION_B);
    await appendUserText(SESSION_B, '/review 0');
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(42, 'fix/42')],
    });

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result).toMatchObject({ bound: 0, unresolved: 0 });
    expect(
      await readSessionPrs(
        sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
      ),
    ).toBeNull();
    expect(
      await readSessionPrs(
        sessionService.getPrSessionPathForArchiveState(SESSION_B, 'active'),
      ),
    ).toBeNull();
  });

  // 【補足】検証内容: 候補が上限（10）を超える状態で再実行しても、追い出された弱い番号を再提示し続けて
  // リストを回転させず、2 回目は何も変わらない（規約番号 7 も残る）こと。
  it('stays idempotent when candidates exceed the sidecar cap', async () => {
    // With 11+ candidates, re-runs must not keep offering the weak numbers
    // the cap evicted: re-appending them after the convention entry would
    // rotate the persisted list on every run until the convention binding
    // itself falls off the head.
    //
    // 日本語
    // 候補が 11 以上あるとき、再実行で上限が追い出した弱い番号を提示し続けてはならない: 規約エントリの後に
    // それらを再追加すると、実行のたびに永続化リストが回転し、ついには規約バインディング自体が先頭から落ちてしまう。
    await seedSession(SESSION_A);
    await seedWorktreeSidecar(SESSION_A, 'pr-7', 'worktree-pr-7');
    for (const n of [1, 2, 3, 4, 5, 6, 8, 9, 10, 11, 12]) {
      await appendUserText(SESSION_A, `/review ${n}`);
    }
    fetchGitHubPullRequestsMock.mockResolvedValue({ kind: 'cli_unavailable' });
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );

    const run1 = await backfillWorkspaceSessionPrs(runtime);
    const afterRun1 = await readSessionPrs(prPath);
    const run2 = await backfillWorkspaceSessionPrs(runtime);
    const afterRun2 = await readSessionPrs(prPath);

    expect(run1.bound).toBe(10);
    expect(run2).toMatchObject({ bound: 0, alreadyBound: 10 });
    expect(afterRun2?.map((p) => p.number)).toEqual(
      afterRun1?.map((p) => p.number),
    );
    expect(afterRun2?.map((p) => p.number)).toContain(7);
  });

  // 【補足】検証内容: 再提示されない占有者（source: 'create' の 100）がスロットを持っている場合、提示数を空きスロット数に
  // 合わせることで、2 回目以降はリストがバイト単位で安定すること（createdAt の更新による回転が起きない）。
  it('stays idempotent when non-re-offered occupants hold slots', async () => {
    // A live `create` binding occupies a slot backfill never re-offers.
    // Offering past the free count would evict the weakest persisted entry
    // and re-append it with a fresh createdAt on every re-run — a
    // permanent rotation. Sizing the offer to the free slots keeps the
    // list byte-stable from run 2 on.
    //
    // 日本語
    // ライブの `create` バインディングは、バックフィルが決して再提示しないスロットを占めている。空き数を超えて
    // 提示すると、最も弱い永続化エントリを追い出し、再実行のたびに新しい createdAt で再追加する——永続的な回転になる。
    // 提示数を空きスロットに合わせることで、2 回目以降リストがバイト単位で安定する。
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    await writeSessionPrs(prPath, [
      {
        number: 100,
        url: 'https://github.com/o/r/pull/100',
        createdAt: '2026-08-01T00:00:00.000Z',
        source: 'create' as const,
      },
    ]);
    await seedSession(SESSION_A);
    for (const n of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]) {
      await appendUserText(SESSION_A, `/review ${n}`);
    }
    fetchGitHubPullRequestsMock.mockResolvedValue({ kind: 'cli_unavailable' });

    const run1 = await backfillWorkspaceSessionPrs(runtime);
    expect(run1.bound).toBe(SESSION_PR_LIST_LIMIT - 1);
    const afterRun1 = await readSessionPrs(prPath);
    expect(afterRun1?.map((p) => p.number)).toEqual([
      100, 2, 3, 4, 5, 6, 7, 8, 9, 10,
    ]);

    const run2 = await backfillWorkspaceSessionPrs(runtime);
    expect(run2).toMatchObject({ bound: 0 });
    expect(await readSessionPrs(prPath)).toEqual(afterRun1);
  });

  // 【補足】検証内容: gh のページがワークスペースと異なる（食い違った）リポジトリを示す場合、番号のみの規約番号を
  // そのページで解決せず、ワークスペース自身のリモート URL にフォールバックすること（状態 state も採用しない）。
  it('does not resolve bare numbers through a divergent gh page', async () => {
    // gh's repo resolution is git-config driven and can diverge from the
    // workspace repo entirely; an untrusted page must not feed a bare
    // convention number — the number falls back to the workspace's own
    // remote URL instead of binding the stranger's same-numbered PR.
    //
    // 日本語
    // gh のリポジトリ解決は git の設定に基づくので、ワークスペースのリポジトリとまったく異なることがある。
    // 信頼できないページを番号のみの規約番号に使ってはならない——番号は見知らぬリポジトリの同じ番号の PR を
    // バインドするのではなく、ワークスペース自身のリモート URL にフォールバックする。
    await seedSession(SESSION_A);
    await seedWorktreeSidecar(SESSION_A, 'pr-42', 'worktree-pr-42');
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [
        {
          ...pr(42, 'whatever'),
          url: 'https://github.com/stranger/repoB/pull/42',
          state: 'merged' as const,
        },
      ],
    });

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result).toMatchObject({ bound: 1 });
    const prs = await readSessionPrs(
      sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
    );
    expect(prs?.[0]?.url).toBe('https://github.com/o/r/pull/42');
    // The divergent page's state map is gated the same way.
    // 食い違ったページの状態（state）マップも同様にゲートされる。
    expect(prs?.[0]?.state).toBeUndefined();
  });

  // 【補足】検証内容: 食い違ったページの URL 形式（stranger/repoB）は、その URL 形式自身のバインディングには使えるが、
  // 同じ番号の番号のみ指定や規約番号には URL を貸さず、それらはワークスペースのリモートで解決されること。
  it('does not lend a divergent-page form URL to a bare or convention number', async () => {
    // gh's page lists a stranger repo, so a `/review <stranger url>` form
    // passes the page-keyed gate for its own binding — but the same
    // number named bare (`/review 42`) or by the `pr-42` convention means
    // THIS repo's PR 42, and must resolve through the workspace remote,
    // never borrow the stranger's URL. A form-only number from that page
    // still binds the URL the user named.
    //
    // 日本語
    // gh のページは見知らぬリポジトリを列挙しているので、`/review <見知らぬ url>` 形式はそれ自身のバインディングに
    // ついてはページのキーによるゲートを通過する——しかし同じ番号を番号のみ（`/review 42`）や `pr-42` 規約で
    // 指定した場合は「この」リポジトリの PR 42 を意味し、ワークスペースのリモートを通じて解決しなければならず、
    // 見知らぬリポジトリの URL を借りてはならない。そのページ由来の URL 形式だけの番号は、ユーザーが指定した URL で
    // そのままバインドされる。
    await seedSession(SESSION_A);
    await seedWorktreeSidecar(SESSION_A, 'pr-42', 'worktree-pr-42');
    await appendUserText(
      SESSION_A,
      '/review https://github.com/stranger/repoB/pull/42',
    );
    await appendUserText(SESSION_A, '/review 42');
    await seedSession(SESSION_B);
    await appendUserText(
      SESSION_B,
      '/review https://github.com/stranger/repoB/pull/43',
    );
    await appendUserText(SESSION_B, '/review 43');
    await seedSession(SESSION_C);
    await appendUserText(
      SESSION_C,
      '/review https://github.com/stranger/repoB/pull/77',
    );
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [
        {
          ...pr(42, 'whatever'),
          url: 'https://github.com/stranger/repoB/pull/42',
          state: 'merged' as const,
        },
      ],
    });
    fetchAttributionRepoKeysMock.mockResolvedValue({
      resolved: 'github.com/o/r',
    });

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result).toMatchObject({ scanned: 3, bound: 3, unresolved: 0 });
    const prsA = await readSessionPrs(
      sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
    );
    expect(prsA).toEqual([
      expect.objectContaining({
        number: 42,
        url: 'https://github.com/o/r/pull/42',
        source: 'worktree',
      }),
    ]);
    expect(prsA?.[0]?.state).toBeUndefined();
    const prsB = await readSessionPrs(
      sessionService.getPrSessionPathForArchiveState(SESSION_B, 'active'),
    );
    expect(prsB?.[0]).toMatchObject({
      number: 43,
      url: 'https://github.com/o/r/pull/43',
      source: 'review',
    });
    const prsC = await readSessionPrs(
      sessionService.getPrSessionPathForArchiveState(SESSION_C, 'active'),
    );
    expect(prsC?.[0]).toMatchObject({
      number: 77,
      url: 'https://github.com/stranger/repoB/pull/77',
      source: 'review',
    });
  });

  // 【補足】検証内容: 文法で読めない --repo（引用符付きの値 `"other/x"`、gh の短縮形 `-R`）は、
  // このワークスペースの同じ番号へフォールバックせず辞退すること。
  it('declines a --repo the grammar cannot read', async () => {
    // A quoted value is what the skill itself documents
    // (`gh pr view <n> --repo "$REPO"`); `-R` is gh's short form. Both must
    // decline rather than fall back to this workspace's same-numbered PR.
    //
    // 日本語
    // 引用符付きの値はスキル自身が文書化している形（`gh pr view <n> --repo "$REPO"`）で、`-R` は gh の短縮形である。
    // どちらもこのワークスペースの同じ番号の PR にフォールバックするのではなく、辞退しなければならない。
    await seedSession(SESSION_A);
    await appendUserText(SESSION_A, '/verify-pr 77 --repo "other/x"');
    await seedSession(SESSION_B);
    await appendUserText(SESSION_B, '/verify-pr 77 -R other/x');
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(77, 'fix/77')],
    });

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result).toMatchObject({
      scanned: 2,
      bound: 0,
      written: 0,
      repoDeclined: 2,
    });
    expect(
      await readSessionPrs(
        sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
      ),
    ).toBeNull();
    expect(
      await readSessionPrs(
        sessionService.getPrSessionPathForArchiveState(SESSION_B, 'active'),
      ),
    ).toBeNull();
    expect(runtime.bridge.markSessionCatalogChanged).not.toHaveBeenCalled();
  });

  // 【補足】検証内容: `--repo=other/x` は修飾子として読み辞退する一方、`--assets-repo` は別フラグなので無視してバインドすること。
  it('reads --repo= and leaves --assets-repo alone', async () => {
    // `--repo=other/x` is the same qualifier; `--assets-repo` is a different
    // flag of the same command and must not swallow a legitimate binding.
    //
    // 日本語
    // `--repo=other/x` は同じ修飾子である。`--assets-repo` は同じコマンドの別のフラグであり、
    // 正当なバインディングを飲み込んではならない。
    await seedSession(SESSION_A);
    await appendUserText(SESSION_A, '/verify-pr 77 --repo=other/x');
    await seedSession(SESSION_B);
    await appendUserText(SESSION_B, '/verify-pr 78 --assets-repo other/x');
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(77, 'fix/77'), pr(78, 'fix/78')],
    });

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result).toMatchObject({ scanned: 2, bound: 1, repoDeclined: 1 });
    expect(
      await readSessionPrs(
        sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
      ),
    ).toBeNull();
    expect(
      (
        await readSessionPrs(
          sessionService.getPrSessionPathForArchiveState(SESSION_B, 'active'),
        )
      )?.[0]?.number,
    ).toBe(78);
  });

  // 【補足】検証内容: 先のターンで別リポジトリに限定された番号でも、後のターンでこのワークスペースを
  // 明示した指定があればバインドされること。
  it('binds when a later claim names this workspace', async () => {
    // Turn 1 scoped the number to another repo; turn 2 named this one. The
    // later explicit claim must not be lost to the earlier foreign one, or a
    // session whose live bind was missed could never backfill.
    //
    // 日本語
    // ターン 1 は番号を別リポジトリに限定し、ターン 2 はこのリポジトリを指定した。後の明示的な指定が
    // 先の他リポジトリの指定に負けてはならない。さもないと、ライブのバインドを取りこぼしたセッションは
    // 二度とバックフィルできなくなる。
    await seedSession(SESSION_A);
    await appendUserText(SESSION_A, '/verify-pr 12 --repo other/x');
    await appendUserText(SESSION_A, '/verify-pr 12 --repo o/r');
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(12, 'fix/12')],
    });

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result).toMatchObject({ bound: 1 });
    expect(
      (
        await readSessionPrs(
          sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
        )
      )?.[0],
    ).toMatchObject({ number: 12, url: 'https://github.com/o/r/pull/12' });
  });

  // 【補足】検証内容: 先に `--repo other/x` 付きで指定された番号でも、後の修飾なしの `/review 5` でその限定が解除され、
  // このワークスペースの PR 5 がバインドされること。
  it('lets an unqualified /review claim clear an earlier --repo', async () => {
    await seedSession(SESSION_A);
    await appendUserText(SESSION_A, '/verify-pr 5 --repo other/x');
    await appendUserText(SESSION_A, '/review 5');
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(5, 'fix/5')],
    });

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result).toMatchObject({ bound: 1 });
    expect(
      (
        await readSessionPrs(
          sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
        )
      )?.[0],
    ).toMatchObject({ number: 5, url: 'https://github.com/o/r/pull/5' });
  });

  // 【補足】検証内容: 食い違ったページのリポジトリ（stranger/repoB）に限定された番号は、ユーザーが指定した
  // そのページの URL でバインドされ、このワークスペースの PR 9 にはならないこと。
  it('binds a qualified number to the divergent page repo it named', async () => {
    // The gh page lists a stranger repo and is not a confirmed fork parent, so
    // the number is qualified to that repo while the url form names it too.
    // The binding must carry the named page URL: the unqualified reading binds
    // THIS workspace's PR 9, which the user never mentioned.
    //
    // 日本語
    // gh のページは見知らぬリポジトリを列挙しており、確認されたフォークの親でもない。そのため番号はその
    // リポジトリに限定され、URL 形式もそれを指している。バインディングは指定されたページの URL を持たなければならない:
    // 修飾なしの解釈では、ユーザーが一度も言及していない「この」ワークスペースの PR 9 をバインドしてしまう。
    await seedSession(SESSION_A);
    await appendUserText(SESSION_A, '/verify-pr 9 --repo stranger/repoB');
    await appendUserText(
      SESSION_A,
      '/review https://github.com/stranger/repoB/pull/9',
    );
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [
        {
          ...pr(9, 'whatever'),
          url: 'https://github.com/stranger/repoB/pull/9',
        },
      ],
    });
    fetchAttributionRepoKeysMock.mockResolvedValue({
      resolved: 'github.com/o/r',
    });

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result).toMatchObject({ bound: 1, repoDeclined: 1 });
    expect(
      (
        await readSessionPrs(
          sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
        )
      )?.[0],
    ).toMatchObject({
      number: 9,
      url: 'https://github.com/stranger/repoB/pull/9',
    });
  });

  // 【補足】検証内容: `/review77`（コマンド名と番号の間に区切りが無い）はコマンドとして読まないこと。
  it('does not read /review77 as the command', async () => {
    // The separator after the command name is what rejects this; there is no
    // filename-character closure on the command token.
    //
    // 日本語
    // これを拒否するのはコマンド名の後の区切り文字である。コマンドトークンにはファイル名文字による閉じ方は無い。
    const result = await bindSessionPrsFromPromptCommand(
      runtime,
      SESSION_A,
      '/review77',
    );

    expect(result).toBeUndefined();
    expect(fetchGitHubPullRequestsMock).not.toHaveBeenCalled();
  });

  // 【補足】検証内容: --repo の修飾子は文字列一致ではなく origin と意味的に照合されること——`github.com/o/r`（ホスト付き）と
  // `O/R`（大文字小文字違い）は同じリポジトリとしてバインド、別ホスト `example.com/o/r` は辞退。
  it('matches the qualified spelling against the origin, not its string', async () => {
    // `host/owner/repo` is the same repository; `OWNER/REPO` differs only in
    // case; another host is another repository.
    //
    // 日本語
    // `host/owner/repo` は同じリポジトリである。`OWNER/REPO` は大文字小文字が違うだけ。
    // 別のホストは別のリポジトリである。
    await seedSession(SESSION_A);
    await appendUserText(SESSION_A, '/verify-pr 11 --repo github.com/o/r');
    await seedSession(SESSION_B);
    await appendUserText(SESSION_B, '/verify-pr 12 --repo O/R');
    await seedSession(SESSION_C);
    await appendUserText(SESSION_C, '/verify-pr 13 --repo example.com/o/r');
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(11, 'f11'), pr(12, 'f12'), pr(13, 'f13')],
    });

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result).toMatchObject({ bound: 2, repoDeclined: 1 });
    const numbersIn = async (sessionId: string): Promise<number[]> =>
      (
        await readSessionPrs(
          sessionService.getPrSessionPathForArchiveState(sessionId, 'active'),
        )
      )?.map((entry) => entry.number) ?? [];
    expect(await numbersIn(SESSION_A)).toEqual([11]);
    expect(await numbersIn(SESSION_B)).toEqual([12]);
    expect(await numbersIn(SESSION_C)).toEqual([]);
  });

  // 【補足】検証内容（一括処理版）: 値が欠けた・次行・空の `=` のくっついた --repo はすべて辞退し、
  // 読める自リポジトリの値ならバインドすること（repoDeclined: 3, bound: 1）。
  it('declines glued --repo qualifiers the value grammar cannot read', async () => {
    // The sweep reads the same qualifier grammar as the live path: a glued
    // `77--repo` with a missing or next-line value must decline on both, and
    // a glued flag with a readable own-repo value still binds.
    //
    // 日本語
    // 一括処理はライブ経路と同じ修飾子の文法を読む: 値が欠けた、または次の行にあるくっついた `77--repo` は
    // どちらでも辞退しなければならず、読める自リポジトリの値を持つくっついたフラグはやはりバインドする。
    await seedSession(SESSION_A);
    await appendUserText(SESSION_A, '/verify-pr 77--repo');
    await seedSession(SESSION_B);
    await appendUserText(SESSION_B, '/verify-pr 77--repo\nother/x');
    await seedSession(SESSION_C);
    await appendUserText(SESSION_C, '/verify-pr 78--repo o/r');
    await seedSession(SESSION_D);
    await appendUserText(SESSION_D, '/verify-pr 77--repo=');
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(77, 'fix/77'), pr(78, 'fix/78')],
    });

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result).toMatchObject({ bound: 1, repoDeclined: 3 });
    const numbersIn = async (sessionId: string): Promise<number[]> =>
      (
        await readSessionPrs(
          sessionService.getPrSessionPathForArchiveState(sessionId, 'active'),
        )
      )?.map((entry) => entry.number) ?? [];
    expect(await numbersIn(SESSION_A)).toEqual([]);
    expect(await numbersIn(SESSION_B)).toEqual([]);
    expect(await numbersIn(SESSION_C)).toEqual([78]);
    expect(await numbersIn(SESSION_D)).toEqual([]);
  });

  // 【補足】検証内容: ネストしたグループ（group/sub/cli）の修飾子はフルパスで比較され、正しい表記だけがバインドされ、
  // 同じグループの兄弟プロジェクト（group/sub/sibling）は辞退されること。
  it('binds a nested-group qualifier by its full path', async () => {
    // The collapsed repo key keeps only two path segments, so a nested group
    // must be compared on the origin's full path: the only correct spelling
    // binds, and a sibling project in the same group does not.
    //
    // 日本語
    // 潰されたリポジトリキーは 2 つのパスセグメントしか保持しないので、ネストしたグループは origin の
    // フルパスで比較しなければならない: 唯一正しい表記だけがバインドし、同じグループの兄弟プロジェクトはバインドしない。
    fetchRemoteWebUrlMock.mockResolvedValue(
      'https://gitlab.corp.com/group/sub/cli',
    );
    await seedSession(SESSION_A);
    await appendUserText(SESSION_A, '/verify-pr 21 --repo group/sub/cli');
    await seedSession(SESSION_B);
    await appendUserText(SESSION_B, '/verify-pr 22 --repo group/sub/sibling');
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [
        {
          ...pr(21, 'f21'),
          url: 'https://gitlab.corp.com/group/sub/cli/pull/21',
        },
      ],
    });

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result).toMatchObject({ bound: 1, repoDeclined: 1 });
    expect(
      await readSessionPrs(
        sessionService.getPrSessionPathForArchiveState(SESSION_B, 'active'),
      ),
    ).toBeNull();
    expect(
      (
        await readSessionPrs(
          sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
        )
      )?.[0],
    ).toMatchObject({
      number: 21,
      url: 'https://gitlab.corp.com/group/sub/cli/pull/21',
    });
  });

  // 【補足】検証内容: フォーク構成で、gh 自身の解決で確認された親リポジトリ（parent/repo）を --repo で指定した場合は、
  // このワークスペースの PR としてバインドされること。
  it('binds a --repo naming the confirmed fork parent', async () => {
    // The page is the fork's parent and gh's own resolution confirms it, so
    // the parent's key joins the trusted identities: a qualifier naming the
    // parent is this workspace's PR, while the fork hosts no PRs itself.
    //
    // 日本語
    // ページはフォークの親であり、gh 自身の解決がそれを確認しているので、親のキーが信頼された同一性に加わる:
    // 親を指す修飾子はこのワークスペースの PR であり、フォーク自体は PR をホストしない。
    fetchRemoteWebUrlMock.mockResolvedValue('https://github.com/forker/qwen');
    await seedSession(SESSION_A);
    await appendUserText(SESSION_A, '/verify-pr 31 --repo parent/repo');
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [
        {
          ...pr(31, 'f31'),
          url: 'https://github.com/parent/repo/pull/31',
        },
      ],
    });
    fetchAttributionRepoKeysMock.mockResolvedValue({
      resolved: 'github.com/forker/qwen',
      parent: 'github.com/parent/repo',
    });

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result).toMatchObject({ bound: 1 });
    expect(
      (
        await readSessionPrs(
          sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
        )
      )?.[0],
    ).toMatchObject({
      number: 31,
      url: 'https://github.com/parent/repo/pull/31',
    });
  });

  // 【補足】検証内容: フォーク構成で、指定したリポジトリが実際にはその番号の PR を持たない場合（フォークを指定した 77、
  // 親ページに無い 78）は、もう一方の側の PR で代用せず辞退すること。
  it('declines a qualified number the named repository does not host', async () => {
    // Fork layout with a trusted parent page: 77 exists only as the parent's
    // PR while the user named the fork, and 78 is absent from the parent page
    // the user named. Neither may be substituted with the other side's PR.
    //
    // 日本語
    // 信頼された親ページを持つフォーク構成: 77 は親の PR としてのみ存在するがユーザーはフォークを指定し、
    // 78 はユーザーが指定した親のページに存在しない。どちらも、もう一方の側の PR で代用してはならない。
    fetchRemoteWebUrlMock.mockResolvedValue('https://github.com/me/fork');
    fetchAttributionRepoKeysMock.mockResolvedValue({
      resolved: 'github.com/me/fork',
      parent: 'github.com/parent/repo',
    });
    await seedSession(SESSION_A);
    await appendUserText(SESSION_A, '/verify-pr 77 --repo me/fork');
    await seedSession(SESSION_B);
    await appendUserText(SESSION_B, '/verify-pr 78 --repo parent/repo');
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [
        {
          ...pr(77, 'f77'),
          url: 'https://github.com/parent/repo/pull/77',
        },
      ],
    });

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result).toMatchObject({ bound: 0, written: 0, repoDeclined: 2 });
    expect(
      await readSessionPrs(
        sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
      ),
    ).toBeNull();
    expect(
      await readSessionPrs(
        sessionService.getPrSessionPathForArchiveState(SESSION_B, 'active'),
      ),
    ).toBeNull();
  });

  // 【補足】検証内容: 先の修飾なし `/review 77` で確定した解釈は、後の他リポジトリの `--repo` で奪われないこと。
  it('keeps an earlier unqualified claim above a later foreign qualifier', async () => {
    // `/review 77` settled the number as this workspace's; a later
    // `--repo other/repo` must not take that meaning away.
    //
    // 日本語
    // `/review 77` はその番号をこのワークスペースのものとして確定させた。後の `--repo other/repo` が
    // その意味を奪ってはならない。
    await seedSession(SESSION_A);
    await appendUserText(SESSION_A, '/review 77');
    await appendUserText(SESSION_A, '/verify-pr 77 --repo other/repo');
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(77, 'f77')],
    });

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result).toMatchObject({ bound: 1 });
    expect(
      (
        await readSessionPrs(
          sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
        )
      )?.[0],
    ).toMatchObject({ number: 77, url: 'https://github.com/o/r/pull/77' });
  });

  // 【補足】検証内容: 他リポジトリの URL 形式と、読めない修飾子（-R）付きの番号指定が並ぶ場合、
  // どちらもこのワークスペースの 77 を指していないのでバインドしないこと。
  it('keeps an unreadable qualifier beside a url form', async () => {
    // A url form named another repo's PR 77 and the bare claim is qualified to
    // something unreadable: neither command named this workspace's 77.
    //
    // 日本語
    // URL 形式は別リポジトリの PR 77 を指し、番号のみの指定は読めない何かに限定されている:
    // どちらのコマンドもこのワークスペースの 77 を指していない。
    await seedSession(SESSION_A);
    await appendUserText(
      SESSION_A,
      '/review https://github.com/other/repo/pull/77',
    );
    await appendUserText(SESSION_A, '/verify-pr 77 -R other/repo');
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(77, 'f77')],
    });

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result).toMatchObject({ bound: 0, written: 0 });
    expect(
      await readSessionPrs(
        sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
      ),
    ).toBeNull();
  });

  // 【補足】検証内容: 修飾子がホストを含む場合はパス全体の一致が必要で、末尾だけ一致（sub/cli）では辞退すること。
  it('requires the whole path when the qualifier names a host', async () => {
    // `host/sub/cli` is a different full path from `host/group/sub/cli`: an
    // explicit host must match every segment, not just the tail.
    //
    // 日本語
    // `host/sub/cli` は `host/group/sub/cli` とは異なるフルパスである: 明示的なホストがある場合は、
    // 末尾だけでなくすべてのセグメントが一致しなければならない。
    fetchRemoteWebUrlMock.mockResolvedValue(
      'https://gitlab.corp.com/group/sub/cli',
    );
    await seedSession(SESSION_A);
    await appendUserText(
      SESSION_A,
      '/verify-pr 77 --repo https://gitlab.corp.com/sub/cli',
    );
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [
        {
          ...pr(77, 'f77'),
          url: 'https://gitlab.corp.com/group/sub/cli/pull/77',
        },
      ],
    });

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result).toMatchObject({ bound: 0, repoDeclined: 1 });
    expect(
      await readSessionPrs(
        sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
      ),
    ).toBeNull();
  });

  // 【補足】検証内容: gh が受け付ける値くっつきの短縮形 `-Rother/x` も修飾子として数え、辞退すること。
  it('declines the attached -R shorthand', async () => {
    // gh accepts `-Rowner/repo`; the attached value must count as a
    // qualifier, or the number binds this workspace's same-numbered PR.
    //
    // 日本語
    // gh は `-Rowner/repo` を受け付ける。くっついた値も修飾子として数えなければならない。
    // さもないと番号がこのワークスペースの同じ番号の PR をバインドしてしまう。
    await seedSession(SESSION_A);
    await appendUserText(SESSION_A, '/verify-pr 77 -Rother/x');
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(77, 'f77')],
    });

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result).toMatchObject({ bound: 0, written: 0 });
    expect(
      await readSessionPrs(
        sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
      ),
    ).toBeNull();
  });

  // 【補足】検証内容: 本文中のシェルコマンド `chmod -R 755` の -R はリポジトリ修飾子とみなさず、通常どおりバインドすること。
  it('does not read a shell -R as the qualifier', async () => {
    // `chmod -R 755` carries no repository value; treating it as one would
    // silently drop ordinary review prompts.
    //
    // 日本語
    // `chmod -R 755` はリポジトリの値を持たない。それを修飾子として扱うと、普通のレビュープロンプトを
    // 黙って落とすことになる。
    await seedSession(SESSION_A);
    await appendUserText(
      SESSION_A,
      '/review 77\n\nAfter merging, run chmod -R 755 dist before publishing.',
    );
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(77, 'f77')],
    });

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result).toMatchObject({ bound: 1 });
    expect(
      (
        await readSessionPrs(
          sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
        )
      )?.[0],
    ).toMatchObject({ number: 77, url: 'https://github.com/o/r/pull/77' });
  });

  // 【補足】検証内容: ワークツリー規約で結びついた番号 42 は、同じ番号への他リポジトリの --repo 指定があっても
  // 抑制されず、source: 'worktree' でバインドされること（規約が最も強い）。
  it('keeps the convention binding above a foreign qualifier', async () => {
    // The session exists FOR PR 42 by convention; a foreign `--repo` on the
    // same number must not suppress the strongest binding.
    //
    // 日本語
    // セッションは規約により PR 42 のために存在している。同じ番号への他リポジトリの `--repo` が、
    // 最も強いバインディングを抑制してはならない。
    await seedSession(SESSION_A);
    await seedWorktreeSidecar(SESSION_A, 'pr-42', 'worktree-pr-42');
    await appendUserText(SESSION_A, '/verify-pr 42 --repo other/x');
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(42, 'f42')],
    });

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result).toMatchObject({ bound: 1 });
    expect(
      (
        await readSessionPrs(
          sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
        )
      )?.[0],
    ).toMatchObject({ number: 42, source: 'worktree' });
  });

  // 【補足】検証内容: ネストした origin（group/sub/cli）に対して 2 セグメントの修飾子 `sub/cli` は別プロジェクトとして辞退すること。
  it('declines a two-segment qualifier against a nested origin', async () => {
    // `sub/cli` is a different top-level project from `group/sub/cli`, so the
    // path comparison is exact in both directions.
    //
    // 日本語
    // `sub/cli` は `group/sub/cli` とは別のトップレベルのプロジェクトなので、パスの比較は双方向で厳密に行う。
    fetchRemoteWebUrlMock.mockResolvedValue(
      'https://gitlab.corp.com/group/sub/cli',
    );
    await seedSession(SESSION_A);
    await appendUserText(SESSION_A, '/verify-pr 77 --repo sub/cli');
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [],
    });

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result).toMatchObject({ bound: 0, repoDeclined: 1 });
    expect(
      await readSessionPrs(
        sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
      ),
    ).toBeNull();
  });

  // 【補足】検証内容: 本文に読める `--repo o/r` があっても、コマンド自体の読めない `-R other/x` を帳消しにせず辞退すること。
  it('declines an unreadable -R beside readable prose', async () => {
    // A readable `--repo` in pasted prose must not excuse an unreadable one on
    // the command itself.
    //
    // 日本語
    // 貼り付けられた本文中の読める `--repo` が、コマンド自体の読めない修飾子を免除してはならない。
    await seedSession(SESSION_A);
    await appendUserText(
      SESSION_A,
      '/verify-pr 77 -R other/x\nSee: gh pr view 9 --repo o/r',
    );
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(77, 'f77')],
    });

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result).toMatchObject({ bound: 0, written: 0 });
    expect(
      await readSessionPrs(
        sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
      ),
    ).toBeNull();
  });

  // 【補足】検証内容: リポジトリ名が `pull` の場合（https://github.com/o/pull/pull/77）も、末尾の `/pull/<n>` だけを
  // ルートとして取り除き、正しく同一性を判定してバインドすること。
  it('binds a qualified number in a repository named pull', async () => {
    // The first `pull` is the repository; only the trailing `/pull/<n>` is the
    // route, so the identity must be stripped from the end.
    //
    // 日本語
    // 最初の `pull` はリポジトリ名であり、末尾の `/pull/<n>` だけがルートなので、同一性は末尾から取り除かなければならない。
    fetchRemoteWebUrlMock.mockResolvedValue('https://github.com/o/pull');
    await seedSession(SESSION_A);
    await appendUserText(SESSION_A, '/verify-pr 77 --repo o/pull');
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [
        {
          ...pr(77, 'f77'),
          url: 'https://github.com/o/pull/pull/77',
        },
      ],
    });

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result).toMatchObject({ bound: 1 });
    expect(
      (
        await readSessionPrs(
          sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
        )
      )?.[0],
    ).toMatchObject({
      number: 77,
      url: 'https://github.com/o/pull/pull/77',
    });
  });

  // 【補足】検証内容: `-R` の値が次の行にある場合は読めない修飾子として辞退すること。
  it('declines a -R whose value is on the next line', async () => {
    // The qualifier is unreadable there, which must decline rather than read
    // as an unqualified number.
    //
    // 日本語
    // そこでは修飾子が読めないので、修飾なしの番号として読むのではなく辞退しなければならない。
    await seedSession(SESSION_A);
    await appendUserText(SESSION_A, '/verify-pr 77 -R\nother/repo');
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(77, 'f77')],
    });

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result).toMatchObject({ bound: 0, written: 0 });
    expect(
      await readSessionPrs(
        sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
      ),
    ).toBeNull();
  });

  // 【補足】検証内容: 本文中の `cp -R src/ backup/` はリポジトリ形の値を持たないので修飾子とみなさず、バインドが維持されること。
  it('does not read a shell copy as the qualifier', async () => {
    // `cp -R src/ backup/` carries no repository-shaped value, so the review's
    // binding survives.
    //
    // 日本語
    // `cp -R src/ backup/` はリポジトリの形をした値を持たないので、レビューのバインディングは生き残る。
    await seedSession(SESSION_A);
    await appendUserText(
      SESSION_A,
      '/review 77\nCheck cp -R src/ backup/ before merging.',
    );
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(77, 'f77')],
    });

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result).toMatchObject({ bound: 1 });
    expect(
      (
        await readSessionPrs(
          sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
        )
      )?.[0],
    ).toMatchObject({ number: 77, url: 'https://github.com/o/r/pull/77' });
  });

  // 【補足】検証内容: 引用符付きの `-R "other/repo"` も修飾子として辞退すること。
  it('declines a quoted -R value', async () => {
    // The quotes are how a shell spells the same qualifier; losing it would
    // bind this workspace's same-numbered PR.
    //
    // 日本語
    // 引用符はシェルで同じ修飾子を書く書き方である。それを失うと、このワークスペースの同じ番号の PR をバインドしてしまう。
    await seedSession(SESSION_A);
    await appendUserText(SESSION_A, '/verify-pr 77 -R "other/repo"');
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(77, 'f77')],
    });

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result).toMatchObject({ bound: 0, written: 0 });
    expect(
      await readSessionPrs(
        sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
      ),
    ).toBeNull();
  });

  // 【補足】検証内容: URL として書かれた `-R https://github.com/other/repo` も辞退すること。
  it('declines a -R value spelled as a URL', async () => {
    await seedSession(SESSION_A);
    await appendUserText(
      SESSION_A,
      '/verify-pr 77 -R https://github.com/other/repo',
    );
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(77, 'f77')],
    });

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result).toMatchObject({ bound: 0, written: 0 });
    expect(
      await readSessionPrs(
        sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
      ),
    ).toBeNull();
  });

  // 【補足】検証内容: スキーム付きの `--repo https://github.com/o/r` は自リポジトリとしてバインドされること。
  it('binds a qualifier spelled with a scheme', async () => {
    // `https://host/owner/repo` names the same repository as the bare form.
    // `https://host/owner/repo` は、スキームなしの形と同じリポジトリを指す。
    await seedSession(SESSION_A);
    await appendUserText(
      SESSION_A,
      '/verify-pr 11 --repo https://github.com/o/r',
    );
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(11, 'f11')],
    });

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result).toMatchObject({ bound: 1 });
  });

  // 【補足】検証内容: scp 形式の `--repo git@github.com:o/r` も自リポジトリとしてバインドされること。
  it('binds a qualifier spelled in scp form', async () => {
    // `git@host:owner/repo` normalizes to a host plus a two-segment path.
    // `git@host:owner/repo` はホストと 2 セグメントのパスに正規化される。
    await seedSession(SESSION_A);
    await appendUserText(SESSION_A, '/verify-pr 12 --repo git@github.com:o/r');
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(12, 'f12')],
    });

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result).toMatchObject({ bound: 1 });
  });

  // 【補足】検証内容: origin が解決できないときは修飾子を確認しようがないので、修飾付きの番号は辞退すること。
  it('declines a qualified number when the origin is unresolvable', async () => {
    // No workspace identity means no qualifier can be confirmed: the number
    // declines rather than binding on an unverifiable match.
    //
    // 日本語
    // ワークスペースの同一性が無ければどの修飾子も確認できない: 番号は検証できない一致でバインドするのではなく辞退する。
    fetchRemoteWebUrlMock.mockResolvedValue(undefined);
    await seedSession(SESSION_A);
    await appendUserText(SESSION_A, '/verify-pr 77 --repo o/r');
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(77, 'f77')],
    });

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result).toMatchObject({ bound: 0, written: 0 });
  });

  // 【補足】検証内容: このワークスペースの PR 9 を URL 形式で明示していれば、同じ番号への他リポジトリの番号指定があっても
  // その URL でバインドされること。
  it('binds a form-named number even when the bare claim is foreign', async () => {
    // The url form names this workspace's PR 9 explicitly; that exemption keeps
    // a foreign bare claim from overriding the URL the user typed.
    //
    // 日本語
    // URL 形式はこのワークスペースの PR 9 を明示的に指している。その免除により、他リポジトリへの番号のみの指定が
    // ユーザーの入力した URL を上書きすることはない。
    await seedSession(SESSION_A);
    await appendUserText(SESSION_A, '/review https://github.com/o/r/pull/9');
    await appendUserText(SESSION_A, '/verify-pr 9 --repo other/x');
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(9, 'f9')],
    });

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result).toMatchObject({ bound: 1 });
    expect(
      (
        await readSessionPrs(
          sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
        )
      )?.[0],
    ).toMatchObject({ number: 9, url: 'https://github.com/o/r/pull/9' });
  });

  // 【補足】検証内容: GitLab の `/-/merge_requests/<i>` 形式のルートも末尾の `/-` まで取り除いて同一性を判定し、
  // 正しい修飾子でバインドできること。
  it('reads the merge_requests route shape for the qualified identity', async () => {
    // GitLab spells the route `/-/merge_requests/<i>`; the identity must strip
    // it, including the trailing `/-`, or a correct qualifier declines.
    //
    // 日本語
    // GitLab はルートを `/-/merge_requests/<i>` と書く。同一性の判定ではこれを末尾の `/-` まで含めて取り除かなければならない。
    // さもないと正しい修飾子が辞退されてしまう。
    fetchRemoteWebUrlMock.mockResolvedValue(
      'https://gitlab.corp.com/group/sub/cli',
    );
    await seedSession(SESSION_A);
    await appendUserText(SESSION_A, '/verify-pr 21 --repo group/sub/cli');
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [
        {
          ...pr(21, 'f21'),
          url: 'https://gitlab.corp.com/group/sub/cli/-/merge_requests/21',
        },
      ],
    });

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result).toMatchObject({ bound: 1 });
    expect(
      (
        await readSessionPrs(
          sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
        )
      )?.[0],
    ).toMatchObject({
      number: 21,
      url: 'https://gitlab.corp.com/group/sub/cli/-/merge_requests/21',
    });
  });

  // 【補足】検証内容: 先頭セグメントにドットを含む `a.b/c` は host/owner と区別できないのでホストとして読み、
  // セグメントが 1 つしか残らないため辞退すること（グループ名と推測しない）。
  it('declines a dotted first segment rather than guessing a group', async () => {
    // `a.b/c` cannot be told apart from `host/owner`: the host reading wins,
    // which leaves one path segment, so the qualifier declines. The origin is
    // itself dotted so the case discriminates: reading the first segment as a
    // group would match `a.b/c` and bind this PR.
    //
    // 日本語
    // `a.b/c` は `host/owner` と区別できない: ホストとしての解釈が勝ち、パスセグメントが 1 つだけ残るので
    // 修飾子は辞退される。origin 自体もドットを含むようにして、このケースが判別できるようにしている:
    // 先頭セグメントをグループとして読むと `a.b/c` に一致してこの PR をバインドしてしまう。
    fetchRemoteWebUrlMock.mockResolvedValue('https://github.com/a.b/c');
    await seedSession(SESSION_A);
    await appendUserText(SESSION_A, '/verify-pr 77 --repo a.b/c');
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [
        { ...pr(77, 'f77'), url: 'https://github.com/a.b/c/pull/77' },
      ],
    });

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result).toMatchObject({ bound: 0, written: 0, repoDeclined: 1 });
    expect(
      await readSessionPrs(
        sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
      ),
    ).toBeNull();
  });

  // 【補足】検証内容: 引用符付きの URL 値 `-R "https://github.com/other/repo"` も辞退すること。
  it('declines a quoted -R URL value', async () => {
    // A shell-quoted URL is the same qualifier as the bare spelling, so it
    // must keep the decline instead of vanishing into a local number.
    //
    // 日本語
    // シェルで引用符付けされた URL は引用符なしの表記と同じ修飾子なので、ローカルの番号に消えてしまうのではなく
    // 辞退を維持しなければならない。
    await seedSession(SESSION_A);
    await appendUserText(
      SESSION_A,
      '/verify-pr 77 -R "https://github.com/other/repo"',
    );
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(77, 'f77')],
    });

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result).toMatchObject({ bound: 0, written: 0 });
    expect(
      await readSessionPrs(
        sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
      ),
    ).toBeNull();
  });

  // 【補足】検証内容: サイドカーの読み取り側が拒否するような URL 形式（2,100 文字超の長すぎる URL、制御文字 \u0007 を含む URL）は
  // バインドせず、既存のバインディング（7）を壊さないこと。
  it('declines a /review url form the sidecar reader would reject', async () => {
    // The capture is unbounded user text; an over-long or control-
    // character url passes the repo gate (only the first two path
    // segments are inspected) and would fail the WHOLE sidecar closed
    // once persisted — wiping the existing binding and re-poisoning on
    // every run.
    //
    // 日本語
    // 取り込むのは長さ無制限のユーザーテキストである。長すぎる URL や制御文字を含む URL はリポジトリゲートを
    // 通過してしまう（先頭 2 つのパスセグメントしか調べないため）が、永続化されるとサイドカー「全体」を安全側に倒して
    // 無効にしてしまう——既存のバインディングを消し去り、実行のたびに再び汚染する。
    await seedSession(SESSION_A);
    const prPath = await seedPrSidecar(SESSION_A, [7]);
    await appendUserText(
      SESSION_A,
      `/review https://github.com/o/r/${'x'.repeat(2100)}/pull/43`,
    );
    await appendUserText(
      SESSION_A,
      '/review https://github.com/o/r/tree\u0007/pull/44',
    );
    fetchGitHubPullRequestsMock.mockResolvedValue({ kind: 'cli_unavailable' });

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result).toMatchObject({ scanned: 1, bound: 0, unresolved: 0 });
    expect(await readSessionPrs(prPath)).toEqual([
      expect.objectContaining({ number: 7 }),
    ]);
  });

  // 【補足】検証内容: 番号のみと URL 形式が混在しても、計画はトランスクリプトに入力された順序を保ち、
  // 最も古いレビュー（最初に入力された URL 形式の 99）が追い出されること。
  it('evicts the oldest review by transcript age across bare and url forms', async () => {
    // The url-form review was typed FIRST — it is the oldest review, and
    // the trim tie-breaks same-rank plan members by plan position as the
    // age proxy (mirroring the sidecar cap's list-order tie-break). If
    // url forms were appended after every bare number, the second-oldest
    // review would be evicted while the genuinely oldest one persisted at
    // the newest position, permanently, on every run.
    //
    // 日本語
    // URL 形式のレビューが「最初に」入力された——それが最も古いレビューであり、切り詰めでは同じ順位の計画メンバーを
    // 計画内の位置で順位付けし、それを古さの代用とする（サイドカーの上限が使うリスト順のタイブレークと同じ）。
    // もし URL 形式をすべての番号のみの後ろに追加すると、2 番目に古いレビューが追い出され、本当に最も古いものが
    // 最新の位置に居座り続ける——実行のたびに、永遠に。
    await seedSession(SESSION_A);
    await appendUserText(SESSION_A, '/review https://github.com/o/r/pull/99');
    await seedReviewedNumbers(SESSION_A, 1, 10);
    fetchGitHubPullRequestsMock.mockResolvedValue({ kind: 'cli_unavailable' });
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result).toMatchObject({ bound: 10, overLimit: 1, unresolved: 0 });
    expect((await readSessionPrs(prPath))?.map((p) => p.number)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10,
    ]);
  });

  // 【補足】検証内容: 来歴の無い（source を持たない）既存の占有者は、再提示されたとき新しいレビューより上位に扱われ、
  // 追い出されないこと（サイドカーの優先度ラダーとプランナーの順位付けの一致）。
  it('keeps re-offered pre-provenance occupants ahead of fresh reviews', async () => {
    // Every binding persisted before `source` was recorded is source-less —
    // GitDialog creates included, since the metadata routes only stamp
    // `create` from this diff on. The sidecar ladder ranks such entries
    // above reviews so a weak candidate never displaces them; the planner
    // must rank them the same way, or a session's own PR bound before
    // provenance existed is evicted by fresh reviews forever.
    //
    // 日本語
    // `source` が記録される前に永続化されたバインディングはすべて source を持たない——メタデータルートが `create` を
    // 刻むのはこの変更以降なので、GitDialog による作成も含まれる。サイドカーの優先度ラダーはそのようなエントリを
    // review より上位に置き、弱い候補がそれらを押し出さないようにしている。プランナーも同じ順位付けをしなければならない。
    // さもないと、来歴が存在する前にバインドされたセッション自身の PR が、新しいレビューによって永遠に追い出され続ける。
    await seedSession(SESSION_A);
    const prPath = await seedPrSidecar(
      SESSION_A,
      [100, 1, 2, 3, 4, 5, 6, 7, 8, 9],
    );
    await seedReviewedNumbers(SESSION_A, 100, 100);
    await seedReviewedNumbers(SESSION_A, 1, 10);
    fetchGitHubPullRequestsMock.mockResolvedValue({ kind: 'cli_unavailable' });

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result).toMatchObject({ bound: 0, alreadyBound: 10, overLimit: 1 });
    expect((await readSessionPrs(prPath))?.map((p) => p.number)).toEqual([
      100, 1, 2, 3, 4, 5, 6, 7, 8, 9,
    ]);
  });

  // 【補足】検証内容: `/review #61` のような `#N` 形式でもバインドされること。
  it('binds the /review #N form', async () => {
    await seedSession(SESSION_A);
    await appendUserText(SESSION_A, '/review #61');
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(61, 'b-61', 'merged')],
    });

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result).toMatchObject({ bound: 1 });
    const prs = await readSessionPrs(
      sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
    );
    expect(prs?.[0]).toMatchObject({
      number: 61,
      url: 'https://github.com/o/r/pull/61',
      state: 'merged',
      source: 'review',
    });
  });

  // 【補足】検証内容: source: 'create'（セッションが作成した PR）は、再提示されて上限からあふれる場合でも
  // 来歴による順位付けで残り、最古のレビューが押し出されること。さらに再実行では何も変わらない（冪等）。
  it('keeps a re-offered created binding when the trim overflows', async () => {
    // The session created PR 100 (persisted `source: 'create'`), later
    // typed `/review 100` and ten more reviews with the sidecar at the
    // cap. The trim must rank by provenance like the sidecar's own cap:
    // the created binding survives and the oldest review is displaced —
    // a positional trim would evict 100 forever, every run.
    //
    // 日本語
    // セッションは PR 100 を作成し（`source: 'create'` で永続化）、後で `/review 100` とさらに 10 個のレビューを
    // サイドカーが上限に達した状態で入力した。切り詰めはサイドカー自身の上限と同様に来歴で順位付けしなければならない:
    // 作成したバインディングは生き残り、最古のレビューが押し出される——位置による切り詰めだと、毎回 100 を永遠に追い出してしまう。
    await seedSession(SESSION_A);
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    await fsp.mkdir(path.dirname(prPath), { recursive: true });
    await fsp.writeFile(
      prPath,
      JSON.stringify({
        prs: [
          {
            number: 100,
            url: 'https://github.com/o/r/pull/100',
            createdAt: '2026-08-01T00:00:00.000Z',
            source: 'create',
          },
          ...Array.from({ length: SESSION_PR_LIST_LIMIT - 1 }, (_, i) => ({
            number: i + 1,
            url: `https://github.com/o/r/pull/${i + 1}`,
            createdAt: '2026-08-01T00:00:01.000Z',
            source: 'review',
          })),
        ],
      }),
      'utf8',
    );
    await seedReviewedNumbers(SESSION_A, 100, 100);
    await seedReviewedNumbers(SESSION_A, 1, 10);
    fetchGitHubPullRequestsMock.mockResolvedValue({ kind: 'cli_unavailable' });

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result).toMatchObject({ bound: 1, overLimit: 1 });
    const prs = await readSessionPrs(prPath);
    expect(prs?.map((p) => p.number)).toEqual([
      100, 2, 3, 4, 5, 6, 7, 8, 9, 10,
    ]);
    expect(prs?.[0]?.source).toBe('create');
    // Idempotent: the next run re-offers the same set and changes nothing.
    // 冪等: 次の実行は同じ集合を再提示し、何も変えない。
    const again = await backfillWorkspaceSessionPrs(runtime);
    expect(again).toMatchObject({ bound: 0, written: 0 });
    expect((await readSessionPrs(prPath))?.map((p) => p.number)).toEqual([
      100, 2, 3, 4, 5, 6, 7, 8, 9, 10,
    ]);
  });

  // 【補足】検証内容: 信頼できるページが無くても（gh のページが食い違っていても）、`/review` の URL 形式は
  // ユーザーが指定した URL そのものでバインドされること。
  it('binds the user-named URL of a /review url form without a trusted page', async () => {
    // The URL form names its PR explicitly and was repo-gated when
    // collected; it binds the named URL itself even when the gh page is
    // divergent and cannot feed bare numbers.
    //
    // 日本語
    // URL 形式は自分の PR を明示的に指定しており、収集時にリポジトリゲートを通過している。gh のページが
    // 食い違っていて番号のみの指定に使えない場合でも、指定された URL そのものをバインドする。
    await seedSession(SESSION_A);
    await appendUserText(
      SESSION_A,
      '/review https://github.com/parent/repo/pull/55 --comment',
    );
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [
        {
          ...pr(99, 'whatever'),
          url: 'https://github.com/parent/repo/pull/99',
        },
      ],
    });

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result).toMatchObject({ bound: 1 });
    const prs = await readSessionPrs(
      sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
    );
    expect(prs?.[0]).toMatchObject({
      number: 55,
      url: 'https://github.com/parent/repo/pull/55',
      source: 'review',
    });
  });

  // 【補足】検証内容: @ インポートで展開されたファイル内容（2 つ目以降のテキストパート）に含まれる行頭の
  // `/review N` の例をバインドの根拠にしないこと。
  it('does not bind /review lines inside @-imported content parts', async () => {
    // @-imports persist the EXPANDED request: the typed prompt leads, the
    // inlined file body follows as later text parts. Only the typed prompt
    // may request a review — expanded content is arbitrary text, and a part
    // starting in a line-leading `/review N` example must not seed a
    // binding.
    //
    // 日本語
    // @ インポートは「展開された」リクエストを永続化する: 入力されたプロンプトが先頭に来て、インライン展開された
    // ファイル本文が後続のテキストパートとして続く。レビューを要求できるのは入力されたプロンプトだけ——展開内容は
    // 任意のテキストであり、行頭の `/review N` の例で始まるパートがバインディングの種になってはならない。
    await seedSession(SESSION_A);
    const chatsDir = path.join(
      new Storage(workspaceCwd).getProjectDir(),
      'chats',
    );
    await fsp.appendFile(
      path.join(chatsDir, `${SESSION_A}.jsonl`),
      transcriptRecord(SESSION_A, 'user', [
        { text: '@docs/users/features/code-review.md summarize this' },
        {
          text: '/review 123\nprose\n/review 456',
        },
      ]) + '\n',
      'utf8',
    );
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(123, 'docs'), pr(456, 'docs')],
    });

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result).toMatchObject({ bound: 0 });
    expect(
      await readSessionPrs(
        sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
      ),
    ).toBeNull();
  });

  // 【補足】検証内容: `/review` の次の行の先頭にある数字（`5 things broke today`）は PR 番号とみなさないこと。
  it('does not bind a bare number on the line after /review', async () => {
    await seedSession(SESSION_A);
    await appendUserText(SESSION_A, '/review\n5 things broke today');
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(5, 'fix/5')],
    });

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result).toMatchObject({ bound: 0 });
  });

  // 【補足】検証内容: `/review-skill` のように名前が review で始まるだけの別コマンドは、rawCommand でも
  // ユーザーテキストでもコマンドとして読まないこと（トークンの分離）。
  it('does not bind /review lookalike commands (token isolation)', async () => {
    // `/review-skill` is another command whose name merely STARTS with
    // `review`; a `\b` separator after `review` would match it and forge a
    // binding from its pull-URL argument. The pattern must isolate the
    // command token — from both the rawCommand and the user-text sources.
    //
    // 日本語
    // `/review-skill` は、名前がたまたま `review` で「始まる」だけの別コマンドである。`review` の後の区切りを
    // `\b` にするとこれにマッチし、その pull URL 引数からバインディングを偽造してしまう。パターンはコマンドトークンを
    // 分離しなければならない——rawCommand とユーザーテキストの両方の情報源で。
    await seedSession(SESSION_A);
    const chatsDir = path.join(
      new Storage(workspaceCwd).getProjectDir(),
      'chats',
    );
    await fsp.appendFile(
      path.join(chatsDir, `${SESSION_A}.jsonl`),
      `${JSON.stringify({
        uuid: `${SESSION_A}-slash`,
        parentUuid: `${SESSION_A}-user-1`,
        sessionId: SESSION_A,
        timestamp: '2026-08-02T00:00:00.000Z',
        type: 'system',
        subtype: 'slash_command',
        systemPayload: {
          phase: 'invocation',
          rawCommand: '/review-skill https://github.com/o/r/pull/55',
        },
        cwd: workspaceCwd,
      })}\n`,
      'utf8',
    );
    await seedSession(SESSION_B);
    await appendUserText(
      SESSION_B,
      '/review-skill https://github.com/o/r/pull/56',
    );
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(55, 'fix/55'), pr(56, 'fix/56')],
    });

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result).toMatchObject({ scanned: 2, bound: 0 });
    expect(
      await readSessionPrs(
        sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
      ),
    ).toBeNull();
    expect(
      await readSessionPrs(
        sessionService.getPrSessionPathForArchiveState(SESSION_B, 'active'),
      ),
    ).toBeNull();
  });

  // 【補足】検証内容: 10 桁以上の番号（番号のみ・URL 形式とも）は先頭 9 桁に切り詰めてバインドするのではなく、拒否すること。
  it('rejects over-long /review numbers instead of truncating them', async () => {
    // PR numbers above nine digits do not exist; a bare `\d{1,9}` group
    // would silently bind the nine-digit prefix.
    //
    // 日本語
    // 9 桁を超える PR 番号は存在しない。単なる `\d{1,9}` のグループだと、先頭 9 桁を黙ってバインドしてしまう。
    await seedSession(SESSION_A);
    await appendUserText(SESSION_A, '/review 12345678901');
    await seedSession(SESSION_B);
    await appendUserText(
      SESSION_B,
      '/review https://github.com/o/r/pull/12345678901',
    );
    fetchGitHubPullRequestsMock.mockResolvedValue({ kind: 'cli_unavailable' });

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result).toMatchObject({ scanned: 2, bound: 0, unresolved: 0 });
  });

  // 【補足】検証内容: gh の解決先（resolved）がワークスペースのリポジトリと食い違っている場合、親子関係だけでページを
  // 信頼せず、規約番号はワークスペースのリモート URL へフォールバックすること。
  it('fails closed when gh resolution diverged from the workspace repo', async () => {
    // A prior `gh repo set-default someone/their-fork` can diverge gh's
    // resolution to an unrelated repo that is a fork of the page's repo;
    // `gh pr list` then lists the page repo's PRs. Confirming only the
    // parent relationship would mark the unrelated page trusted and bind
    // a stranger's same-numbered PR — gh's OWN resolution must name the
    // workspace repo before the page may feed a binding.
    //
    // 日本語
    // 以前の `gh repo set-default someone/their-fork` によって、gh の解決先がページのリポジトリのフォークである
    // 無関係なリポジトリに食い違うことがある。すると `gh pr list` はページのリポジトリの PR を列挙する。親子関係を
    // 確認するだけでは、無関係なページを信頼済みとして見知らぬ人の同じ番号の PR をバインドしてしまう——ページが
    // バインディングに使われる前に、gh「自身」の解決がワークスペースのリポジトリを指していなければならない。
    fetchRemoteWebUrlMock.mockResolvedValue('https://github.com/me/workspace');
    await seedSession(SESSION_A);
    await seedWorktreeSidecar(SESSION_A, 'pr-42', 'worktree-pr-42');
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [
        {
          ...pr(42, 'fix/42'),
          url: 'https://github.com/parent/repo/pull/42',
        },
      ],
    });
    fetchAttributionRepoKeysMock.mockResolvedValue({
      resolved: 'github.com/someone/their-fork',
      parent: 'github.com/parent/repo',
    });

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result).toMatchObject({ bound: 1, unresolved: 0 });
    const prs = await readSessionPrs(
      sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
    );
    // Untrusted page: the convention number falls back to the workspace
    // remote instead of taking the page repo's PR-42 URL.
    //
    // 日本語
    // 信頼できないページ: 規約番号はページのリポジトリの PR 42 の URL を取るのではなく、
    // ワークスペースのリモートにフォールバックする。
    expect(prs?.[0]).toMatchObject({
      number: 42,
      url: 'https://github.com/me/workspace/pull/42',
      source: 'worktree',
    });
  });

  // 【補足】検証内容: リポジトリゲートで拒否された他リポジトリの URL 形式が、同じ番号の（正当な）バインディングに
  // URL を貸さないこと。番号のみ＋他リポジトリ URL、自リポジトリ URL＋他リポジトリ URL の 2 パターンを確認する。
  it('never lends a gate-rejected form URL to a same-number binding', async () => {
    // `/review 42` (legitimate bare) plus a foreign-repo URL form with the
    // SAME number: the foreign form fails the repo gate, so it must not
    // supply the URL for the number the bare form bound (the map kept the
    // LAST entry per number, letting the foreign URL win).
    //
    // 日本語
    // `/review 42`（正当な番号のみの指定）と、「同じ」番号を持つ他リポジトリの URL 形式: 他リポジトリの形式は
    // リポジトリゲートに失敗するので、番号のみの形式がバインドした番号に URL を供給してはならない（かつてのマップは
    // 番号ごとに「最後の」エントリを保持していたため、他リポジトリの URL が勝ってしまっていた）。
    await seedSession(SESSION_A);
    await appendUserText(SESSION_A, '/review 42');
    await appendUserText(
      SESSION_A,
      '/review https://github.com/other-org/repoB/pull/42 --comment',
    );
    // Variant: two same-number forms, own-repo first, foreign second.
    // 別パターン: 同じ番号の形式が 2 つあり、自リポジトリが先、他リポジトリが後。
    await seedSession(SESSION_B);
    await appendUserText(SESSION_B, '/review https://github.com/o/r/pull/42');
    await appendUserText(
      SESSION_B,
      '/review https://github.com/other-org/repoB/pull/42',
    );
    fetchGitHubPullRequestsMock.mockResolvedValue({ kind: 'cli_unavailable' });

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result.bound).toBe(2);
    for (const sessionId of [SESSION_A, SESSION_B]) {
      const prs = await readSessionPrs(
        sessionService.getPrSessionPathForArchiveState(sessionId, 'active'),
      );
      expect(prs?.[0]).toMatchObject({
        number: 42,
        url: 'https://github.com/o/r/pull/42',
      });
    }
  });

  // 【補足】検証内容: フォーク構成では、親リポジトリの URL 形式（parent/repo）もページのリポジトリキーでゲートされて
  // バインドされること（番号のみの指定と同じ PR を指すため）。
  it('binds the parent-repo URL form of /review in the fork layout', async () => {
    // Origin is the fork; gh resolves the PARENT repo for queries, and PR
    // URLs in this layout always point at the parent. The URL form must
    // gate against the page's repo key too — the identical PR named by
    // bare number binds through the page, so dropping the URL form leaves
    // it systematically dead in fork layouts.
    //
    // 日本語
    // origin はフォークで、gh はクエリのために「親」リポジトリを解決し、この構成での PR の URL は常に親を指す。
    // URL 形式もページのリポジトリキーに対してゲートしなければならない——番号のみで指定された同一の PR はページを
    // 通じてバインドされるので、URL 形式を落とすとフォーク構成ではそれが組織的に機能しなくなる。
    fetchRemoteWebUrlMock.mockResolvedValue('https://github.com/me/fork');
    fetchAttributionRepoKeysMock.mockResolvedValue({
      resolved: 'github.com/me/fork',
      parent: 'github.com/parent/repo',
    });
    await seedSession(SESSION_A);
    await appendUserText(
      SESSION_A,
      '/review https://github.com/parent/repo/pull/42',
    );
    await seedSession(SESSION_B);
    await appendUserText(SESSION_B, '/review 42');
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [
        { ...pr(42, 'fix/42'), url: 'https://github.com/parent/repo/pull/42' },
      ],
    });

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result).toMatchObject({ scanned: 2, bound: 2 });
    expect(
      (
        await readSessionPrs(
          sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
        )
      )?.[0],
    ).toMatchObject({
      number: 42,
      url: 'https://github.com/parent/repo/pull/42',
    });
    expect(
      (
        await readSessionPrs(
          sessionService.getPrSessionPathForArchiveState(SESSION_B, 'active'),
        )
      )?.[0],
    ).toMatchObject({ number: 42 });
  });

  // 【補足】検証内容: フォーク構成でフォークの URL 形式をバインドするとき、親ページにある同じ番号の（別の）PR の
  // 状態（merged）を付与しないこと（state キーが付かないことを toEqual で厳密に確認）。
  it('does not pair a fork-url binding with the parent page same-number state', async () => {
    // Fork layout: the gh page lists the PARENT repo's PRs, and a
    // `/review <fork-url>` form binds the FORK url. PR numbers are
    // per-repo — the page's same-numbered entry is a DIFFERENT PR, so its
    // (possibly terminal) state must never be stamped onto this binding;
    // the refresh sweep keys stamps by repo and never re-queries a
    // terminal state, so a wrong 'merged' would persist.
    //
    // 日本語
    // フォーク構成: gh のページは「親」リポジトリの PR を列挙し、`/review <フォーク url>` 形式は「フォーク」の url を
    // バインドする。PR 番号はリポジトリごとのもの——ページの同じ番号のエントリは「別の」PR なので、その（終了状態かも
    // しれない）状態をこのバインディングに刻んではならない。更新の一括処理は刻印をリポジトリ単位で扱い、終了状態は
    // 二度と問い合わせないので、誤った 'merged' が残り続けてしまう。
    fetchRemoteWebUrlMock.mockResolvedValue('https://github.com/me/fork');
    fetchAttributionRepoKeysMock.mockResolvedValue({
      resolved: 'github.com/me/fork',
      parent: 'github.com/parent/repo',
    });
    await seedSession(SESSION_A);
    await appendUserText(
      SESSION_A,
      '/review https://github.com/me/fork/pull/7',
    );
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [
        {
          ...pr(7, 'fix/7'),
          url: 'https://github.com/parent/repo/pull/7',
          state: 'merged' as const,
        },
      ],
    });

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result).toMatchObject({ scanned: 1, bound: 1 });
    expect(
      (
        await readSessionPrs(
          sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
        )
      )?.[0],
    ).toEqual({
      number: 7,
      url: 'https://github.com/me/fork/pull/7',
      createdAt: expect.any(String),
      source: 'review',
      role: 'review',
    });
  });

  // 【補足】検証内容: 1 回目（gh 正常）で親の URL でバインドされた番号は、2 回目（gh 停止中）にリモートからの
  // フォールバック URL（フォークの URL）で上書きされず、サイドカーが一切変わらないこと。
  it('keeps a bound number untouched when only the remote fallback can feed the url', async () => {
    // Fork layout, run 1 (gh healthy) binds the parent URL. Run 2 while gh
    // is down can only synthesize the FORK remote URL (a guaranteed 404);
    // replacing the persisted parent URL with it on every gh-availability
    // flip oscillates the entry's createdAt and drops its state. A
    // remote-fallback URL for an already-bound number must re-offer the
    // number WITHOUT a url so the mutation counts it already bound.
    //
    // 日本語
    // フォーク構成で、実行 1（gh 正常）は親の URL をバインドする。gh が停止している実行 2 では、フォークのリモート URL
    // （確実に 404 になる）しか合成できない。gh の可用性が切り替わるたびに永続化された親の URL をそれで置き換えると、
    // エントリの createdAt が振動し、状態も失われる。すでにバインドされた番号に対するリモートフォールバックの URL は、
    // url「なし」で番号を再提示し、変更処理がそれをバインド済みとして数えるようにしなければならない。
    fetchRemoteWebUrlMock.mockResolvedValue('https://github.com/me/fork');
    fetchAttributionRepoKeysMock.mockResolvedValue({
      resolved: 'github.com/me/fork',
      parent: 'github.com/parent/repo',
    });
    await seedSession(SESSION_A);
    await appendUserText(SESSION_A, '/review 42');
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [
        {
          ...pr(42, 'fix/42'),
          url: 'https://github.com/parent/repo/pull/42',
        },
      ],
    });

    const first = await backfillWorkspaceSessionPrs(runtime);
    expect(first).toMatchObject({ bound: 1 });
    const sidecarPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    const afterFirst = await readSessionPrs(sidecarPath);
    expect(afterFirst?.[0]?.url).toBe('https://github.com/parent/repo/pull/42');

    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'cli_unavailable',
    });
    const second = await backfillWorkspaceSessionPrs(runtime);

    expect(second).toMatchObject({ bound: 0, alreadyBound: 1 });
    const afterSecond = await readSessionPrs(sidecarPath);
    expect(afterSecond).toEqual(afterFirst);
  });

  // 【補足】検証内容: スキャンから gh 呼び出しの間にセッションがアーカイブされた場合、書き込み時点の現在の所在を
  // 解決し直し、アーカイブ側のサイドカーに書き込むこと（gh モックの中でアーカイブを実行して再現）。
  it('writes the binding to the archive state the session holds at write time', async () => {
    // An archive transition landing during the scan+gh window must not
    // strand the new binding in the enumerated (stale) state's chats dir:
    // the write re-resolves the session's CURRENT location, the way the
    // sibling shell binder does.
    //
    // 日本語
    // スキャンと gh の間にアーカイブの遷移が起きても、新しいバインディングを列挙時の（古い）状態の chats ディレクトリに
    // 取り残してはならない: 書き込みは、兄弟のシェルバインダーと同様に、セッションの「現在の」所在を解決し直す。
    await seedSession(SESSION_A);
    await appendUserText(SESSION_A, '/review 42');
    fetchGitHubPullRequestsMock.mockImplementation(async () => {
      await archiveSession(SESSION_A);
      return { kind: 'ok', pullRequests: [pr(42, 'fix/42')] };
    });

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result).toMatchObject({ scanned: 1, bound: 1 });
    expect(
      await readSessionPrs(
        sessionService.getPrSessionPathForArchiveState(SESSION_A, 'active'),
      ),
    ).toBeNull();
    expect(
      (
        await readSessionPrs(
          sessionService.getPrSessionPathForArchiveState(SESSION_A, 'archived'),
        )
      )?.[0],
    ).toMatchObject({ number: 42, url: 'https://github.com/o/r/pull/42' });
  });

  // 【補足】検証内容: 1007 セッションのうち 4 つが 1000 件目のファイルと同じ mtime を持つ場合でも、全件がスキャンされること
  // （ページングしない列挙であることの回帰テスト）。
  it('scans sessions whose mtime ties a pagination boundary', async () => {
    // 1007 sessions, four of them sharing the mtime of the 1000th file:
    // listSessions' strict-`<` cursor boundary drops those boundary twins
    // on every paging run, so a pager can never reach them. Backfill must.
    //
    // 日本語
    // 1007 セッションで、そのうち 4 つが 1000 番目のファイルの mtime を共有する: listSessions の厳密な `<` による
    // カーソル境界は、ページングするたびにその境界の双子を落とすので、ページャーは決してそこに到達できない。
    // バックフィルは到達しなければならない。
    const total = 1007;
    const chatsDir = path.join(
      new Storage(workspaceCwd).getProjectDir(),
      'chats',
    );
    await fsp.mkdir(chatsDir, { recursive: true });
    const baseMtime = Date.UTC(2026, 7, 1);
    for (let i = 0; i < total; i++) {
      const sessionId = `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
      const filePath = path.join(chatsDir, `${sessionId}.jsonl`);
      await fsp.writeFile(
        filePath,
        `${JSON.stringify({
          uuid: `${sessionId}-user-1`,
          parentUuid: null,
          sessionId,
          timestamp: '2026-08-01T00:00:00.000Z',
          type: 'user',
          message: { role: 'user', parts: [{ text: 'hello' }] },
          cwd: workspaceCwd,
        })}\n`,
        'utf8',
      );
      const mtimeMs =
        i >= 999 && i <= 1002 ? baseMtime - 999_000 : baseMtime - i * 1000;
      const mtime = new Date(mtimeMs);
      await fsp.utimes(filePath, mtime, mtime);
    }
    fetchGitHubPullRequestsMock.mockResolvedValue({ kind: 'not_a_repo' });

    const result = await backfillWorkspaceSessionPrs(runtime);

    expect(result.scanned).toBe(total);
  }, 60_000);
});

// 【補足】HTTP ルート `POST /sessions/backfill-prs`（registerSessionPrBackfillRoutes）のテスト群。
// express アプリにルートを登録し、supertest でリクエストを送って、ワークスペースの選択・信頼チェック・
// 結果の集計・エラー応答などを検証する。
describe('registerSessionPrBackfillRoutes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // The repo-key gate makes these fetchers load-bearing for every route
    // test; `clearAllMocks` keeps implementations, so without explicit
    // defaults an isolated run (`-t`, IDE single test) would inherit
    // nothing and destructure undefined at the source.
    //
    // 日本語
    // リポジトリキーのゲートにより、これらの取得関数はすべてのルートテストで重要になる。`clearAllMocks` は実装を
    // 保持するので、明示的なデフォルトが無いと、単独実行（`-t` や IDE での単一テスト実行）では何も引き継がれず、
    // ソース側で undefined を分割代入してしまう。
    fetchRemoteWebUrlMock.mockResolvedValue('https://github.com/o/r');
    fetchAttributionRepoKeysMock.mockResolvedValue({});
  });

  // 【補足】テスト用ヘルパー: 最小限の WorkspaceRuntime を作る。workspaceId が 'primary' なら主ワークスペース扱い。
  // trusted でフォルダー信頼の有無を切り替え、ルートが未信頼ワークスペースを飛ばすことの検証に使う。
  function runtime(
    workspaceId: string,
    workspaceCwd: string,
    trusted: boolean,
  ): WorkspaceRuntime {
    return {
      workspaceId,
      workspaceCwd,
      sessionRuntimeBaseDir: workspaceCwd,
      primary: workspaceId === 'primary',
      trusted,
      env: { mode: 'parent-process', overlayKeys: [] },
      bridge: { markSessionCatalogChanged: vi.fn() },
    } as unknown as WorkspaceRuntime;
  }

  // 【補足】テスト用ヘルパー: 渡したランタイム群から本物のワークスペースレジストリを作る（ルートはここから対象を列挙する）。
  function registry(runtimes: WorkspaceRuntime[]): WorkspaceRegistry {
    return createWorkspaceRegistry(runtimes);
  }

  // 【補足】検証内容: 信頼されたワークスペースはバックフィルされ、信頼されていないワークスペースは
  // 'untrusted workspace skipped' というエラーで飛ばされること。応答の合計値（scanned/bound）に信頼側の結果が集計されること。
  it('backfills a trusted workspace and skips untrusted ones', async () => {
    const trustedCwd = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-backfill-route-work-'),
    );
    const trustedRuntimeDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-backfill-route-runtime-'),
    );
    // Storage(trustedCwd) below resolves its project dir through this env
    // var, exactly like the service's sessionRuntimeBaseDir does.
    //
    // 日本語
    // 下の Storage(trustedCwd) は、サービスの sessionRuntimeBaseDir とまったく同じく、
    // この環境変数を通じてプロジェクトディレクトリを解決する。
    process.env['QWEN_RUNTIME_DIR'] = trustedRuntimeDir;
    const trustedRuntime = {
      workspaceId: 'primary',
      workspaceCwd: trustedCwd,
      sessionRuntimeBaseDir: trustedRuntimeDir,
      primary: true,
      trusted: true,
      env: { mode: 'parent-process', overlayKeys: [] },
      bridge: { markSessionCatalogChanged: vi.fn() },
    } as unknown as WorkspaceRuntime;
    const trustedService = createWorkspaceRuntimeSessionService(trustedRuntime);
    const chatsDir = path.join(
      new Storage(trustedCwd).getProjectDir(),
      'chats',
    );
    await fsp.mkdir(chatsDir, { recursive: true });
    await fsp.writeFile(
      path.join(chatsDir, `${SESSION_A}.jsonl`),
      `${JSON.stringify({
        uuid: `${SESSION_A}-user-1`,
        parentUuid: null,
        sessionId: SESSION_A,
        timestamp: '2026-08-01T00:00:00.000Z',
        type: 'user',
        message: { role: 'user', parts: [{ text: 'hello' }] },
        cwd: trustedCwd,
      })}\n`,
      'utf8',
    );
    const worktreePath = trustedService.getWorktreeSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    await fsp.mkdir(path.dirname(worktreePath), { recursive: true });
    await fsp.writeFile(
      worktreePath,
      JSON.stringify({
        slug: 'pr-123',
        worktreePath: `${trustedCwd}/.qwen/worktrees/pr-123`,
        worktreeBranch: 'worktree-pr-123',
        originalCwd: trustedCwd,
        originalBranch: 'main',
        originalHeadCommit: 'abc123',
      }),
      'utf8',
    );
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(123, 'worktree-pr-123')],
    });
    const app = express();
    registerSessionPrBackfillRoutes(app, {
      workspaceRegistry: registry([
        trustedRuntime,
        runtime('secondary', '/work/untrusted', false),
      ]),
      sendBridgeError,
      mutate: passthroughMutate,
    });

    try {
      const response = await request(app).post('/sessions/backfill-prs');

      expect(response.status).toBe(200);
      expect(response.body.workspaces).toHaveLength(2);
      const trusted = response.body.workspaces.find(
        (w: { workspaceCwd: string }) => w.workspaceCwd === trustedCwd,
      );
      // The trusted workspace must be processed cleanly, and its non-zero
      // counters must propagate into the aggregated totals.
      //
      // 日本語
      // 信頼されたワークスペースはエラー無く処理されなければならず、その 0 でないカウンターは
      // 集計された合計値に反映されなければならない。
      expect(trusted.error).toBeUndefined();
      expect(trusted).toMatchObject({ scanned: 1, bound: 1 });
      const untrusted = response.body.workspaces.find(
        (w: { workspaceCwd: string }) => w.workspaceCwd === '/work/untrusted',
      );
      expect(untrusted.error).toBe('untrusted workspace skipped');
      expect(response.body).toMatchObject({ v: 1, scanned: 1, bound: 1 });
    } finally {
      delete process.env['QWEN_RUNTIME_DIR'];
      await fsp.rm(trustedCwd, { recursive: true, force: true });
      await fsp.rm(trustedRuntimeDir, { recursive: true, force: true });
    }
  });

  // Seeds a trusted workspace holding one `pr-123` worktree session that
  // backfill can bind through the mocked gh page.
  //
  // 日本語
  // mock した gh のページを通じてバックフィルがバインドできる、`pr-123` ワークツリーのセッションを 1 つ持つ
  // 信頼済みワークスペースを用意する。
  // 【補足】戻り値の cleanup() で一時ディレクトリと QWEN_RUNTIME_DIR を後片付けする（各テストの finally で呼ぶ）。
  async function seedTrustedBackfillWorkspace(): Promise<{
    runtime: WorkspaceRuntime;
    markSessionCatalogChanged: ReturnType<typeof vi.fn>;
    cleanup: () => Promise<void>;
  }> {
    const cwd = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-backfill-route-work-'),
    );
    execSync('git init', { cwd, stdio: 'pipe' });
    execSync(
      'git symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/main',
      { cwd, stdio: 'pipe' },
    );
    const runtimeDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-backfill-route-runtime-'),
    );
    process.env['QWEN_RUNTIME_DIR'] = runtimeDir;
    const markSessionCatalogChanged = vi.fn();
    const rt = {
      workspaceId: 'primary',
      workspaceCwd: cwd,
      sessionRuntimeBaseDir: runtimeDir,
      primary: true,
      trusted: true,
      env: { mode: 'parent-process', overlayKeys: [] },
      bridge: { markSessionCatalogChanged },
    } as unknown as WorkspaceRuntime;
    const service = createWorkspaceRuntimeSessionService(rt);
    const chatsDir = path.join(new Storage(cwd).getProjectDir(), 'chats');
    await fsp.mkdir(chatsDir, { recursive: true });
    await fsp.writeFile(
      path.join(chatsDir, `${SESSION_A}.jsonl`),
      `${JSON.stringify({
        uuid: `${SESSION_A}-user-1`,
        parentUuid: null,
        sessionId: SESSION_A,
        timestamp: '2026-08-01T00:00:00.000Z',
        type: 'user',
        message: { role: 'user', parts: [{ text: 'hello' }] },
        cwd,
      })}\n`,
      'utf8',
    );
    const worktreePath = service.getWorktreeSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    await fsp.mkdir(path.dirname(worktreePath), { recursive: true });
    await fsp.writeFile(
      worktreePath,
      JSON.stringify({
        slug: 'pr-123',
        worktreePath: `${cwd}/.qwen/worktrees/pr-123`,
        worktreeBranch: 'worktree-pr-123',
        originalCwd: cwd,
        originalBranch: 'main',
        originalHeadCommit: 'abc123',
      }),
      'utf8',
    );
    return {
      runtime: rt,
      markSessionCatalogChanged,
      cleanup: async () => {
        delete process.env['QWEN_RUNTIME_DIR'];
        await fsp.rm(cwd, { recursive: true, force: true });
        await fsp.rm(runtimeDir, { recursive: true, force: true });
      },
    };
  }

  // 【補足】検証内容: 世代ガードが閉じた（壊れた）ワークスペースがあっても、そのエラーはそのワークスペースの結果に
  // 閉じ込められ、他のワークスペースのバックフィルは継続されること。
  it('isolates a failing workspace and still backfills the rest', async () => {
    const broken = await seedTrustedBackfillWorkspace();
    const seeded = await seedTrustedBackfillWorkspace();
    const closedGuard = createWorkspaceGenerationGuard();
    closedGuard.close();
    Object.assign(broken.runtime, {
      workspaceId: 'broken',
      primary: false,
      generationGuard: closedGuard,
    });
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(123, 'worktree-pr-123')],
    });
    const app = express();
    registerSessionPrBackfillRoutes(app, {
      workspaceRegistry: registry([broken.runtime, seeded.runtime]),
      sendBridgeError,
      mutate: passthroughMutate,
    });

    try {
      const response = await request(app).post('/sessions/backfill-prs');

      expect(response.status).toBe(200);
      expect(response.body.workspaces).toHaveLength(2);
      const brokenResult = response.body.workspaces.find(
        (w: { workspaceCwd: string }) =>
          w.workspaceCwd === broken.runtime.workspaceCwd,
      );
      // Pin the exact guard message: expect.any(String) also matches an
      // unrelated error, leaving this isolation path uncovered if the
      // failure mechanism changes (WorkspaceGenerationClosedError,
      // workspace-registry.ts).
      //
      // 日本語
      // ガードのメッセージを正確に固定する: expect.any(String) だと無関係なエラーにもマッチしてしまい、失敗の仕組みが
      // 変わったときにこの分離経路がカバーされないままになる（WorkspaceGenerationClosedError、workspace-registry.ts）。
      expect(brokenResult.error).toBe(
        'Workspace runtime generation is no longer active.',
      );
      const good = response.body.workspaces.find(
        (w: { workspaceCwd: string }) =>
          w.workspaceCwd === seeded.runtime.workspaceCwd,
      );
      expect(good.error).toBeUndefined();
      expect(good).toMatchObject({ scanned: 1, bound: 1 });
      expect(response.body).toMatchObject({ v: 1, scanned: 1, bound: 1 });
    } finally {
      await broken.cleanup();
      await seeded.cleanup();
    }
  });

  // 【補足】検証内容: バインディングが追加されたら、セッション一覧のキャッシュを（active/archived 両方）無効化し、
  // ブリッジの markSessionCatalogChanged を 1 回呼んで、クライアントへ一覧の変更を通知すること。
  it('invalidates the session-list cache and marks the catalog when bindings are added', async () => {
    const seeded = await seedTrustedBackfillWorkspace();
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(123, 'worktree-pr-123')],
    });
    const invalidateSpy = vi.spyOn(
      sessionListModule,
      'invalidateWorkspaceSessionListCache',
    );
    const app = express();
    registerSessionPrBackfillRoutes(app, {
      workspaceRegistry: registry([seeded.runtime]),
      sendBridgeError,
      mutate: passthroughMutate,
    });

    try {
      const response = await request(app).post('/sessions/backfill-prs');

      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({ bound: 1 });
      expect(invalidateSpy).toHaveBeenCalledWith({
        runtimeBaseDir: seeded.runtime.sessionRuntimeBaseDir,
        workspaceCwd: seeded.runtime.workspaceCwd,
        archiveStates: ['active', 'archived'],
      });
      expect(seeded.markSessionCatalogChanged).toHaveBeenCalledTimes(1);
    } finally {
      invalidateSpy.mockRestore();
      await seeded.cleanup();
    }
  });

  // 【補足】検証内容: 何もバインドされなかった場合は、キャッシュ無効化もカタログ変更通知も行わないこと（無駄な再描画を防ぐ）。
  it('leaves the session-list cache and catalog untouched when nothing binds', async () => {
    const seeded = await seedTrustedBackfillWorkspace();
    fetchRemoteWebUrlMock.mockResolvedValue(undefined);
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [],
    });
    const invalidateSpy = vi.spyOn(
      sessionListModule,
      'invalidateWorkspaceSessionListCache',
    );
    const app = express();
    registerSessionPrBackfillRoutes(app, {
      workspaceRegistry: registry([seeded.runtime]),
      sendBridgeError,
      mutate: passthroughMutate,
    });

    try {
      const response = await request(app).post('/sessions/backfill-prs');

      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({ bound: 0 });
      expect(invalidateSpy).not.toHaveBeenCalled();
      expect(seeded.markSessionCatalogChanged).not.toHaveBeenCalled();
    } finally {
      invalidateSpy.mockRestore();
      await seeded.cleanup();
    }
  });

  // Seeds a trusted workspace whose single session recorded ten transcript
  // branches while its sidecar already holds the first nine — one free
  // slot at the cap, the shape a concurrent dialog binding fills.
  //
  // 日本語
  // 単一セッションがトランスクリプトに 10 個のブランチを記録し、そのサイドカーがすでに最初の 9 個を保持している
  // 信頼済みワークスペースを用意する——上限まで空きスロットが 1 つという、並行するダイアログのバインディングが
  // それを埋めるときの形。
  // 【注意: 実装との差異】「ブランチ」とあるが、実際に記録するのは `/review <i>` のユーザーレコード（ブランチ対応付けの情報源は削除済み）。
  // 【補足】ここでのサイドカーのエントリは source を持たない（来歴導入前の形）。
  async function seedTrustedCapWorkspace(): Promise<{
    runtime: WorkspaceRuntime;
    markSessionCatalogChanged: ReturnType<typeof vi.fn>;
    prPath: string;
    cleanup: () => Promise<void>;
  }> {
    const cwd = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-backfill-route-work-'),
    );
    execSync('git init', { cwd, stdio: 'pipe' });
    execSync(
      'git symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/main',
      { cwd, stdio: 'pipe' },
    );
    const runtimeDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-backfill-route-runtime-'),
    );
    process.env['QWEN_RUNTIME_DIR'] = runtimeDir;
    const markSessionCatalogChanged = vi.fn();
    const rt = {
      workspaceId: 'primary',
      workspaceCwd: cwd,
      sessionRuntimeBaseDir: runtimeDir,
      primary: true,
      trusted: true,
      env: { mode: 'parent-process', overlayKeys: [] },
      bridge: { markSessionCatalogChanged },
    } as unknown as WorkspaceRuntime;
    const service = createWorkspaceRuntimeSessionService(rt);
    const chatsDir = path.join(new Storage(cwd).getProjectDir(), 'chats');
    await fsp.mkdir(chatsDir, { recursive: true });
    let transcript = '';
    for (let i = 1; i <= 10; i++) {
      transcript += `${JSON.stringify({
        uuid: `${SESSION_A}-user-${i}`,
        parentUuid: i === 1 ? null : `${SESSION_A}-user-${i - 1}`,
        sessionId: SESSION_A,
        timestamp: '2026-08-02T00:00:00.000Z',
        type: 'user',
        message: { role: 'user', parts: [{ text: `/review ${i}` }] },
        cwd,
      })}\n`;
    }
    await fsp.writeFile(
      path.join(chatsDir, `${SESSION_A}.jsonl`),
      transcript,
      'utf8',
    );
    const prPath = service.getPrSessionPathForArchiveState(SESSION_A, 'active');
    await fsp.mkdir(path.dirname(prPath), { recursive: true });
    await fsp.writeFile(
      prPath,
      JSON.stringify({
        prs: Array.from({ length: 9 }, (_, i) => ({
          number: i + 1,
          url: `https://github.com/o/r/pull/${i + 1}`,
          createdAt: '2026-08-01T00:00:00.000Z',
        })),
      }),
      'utf8',
    );
    return {
      runtime: rt,
      markSessionCatalogChanged,
      prPath,
      cleanup: async () => {
        delete process.env['QWEN_RUNTIME_DIR'];
        await fsp.rm(cwd, { recursive: true, force: true });
        await fsp.rm(runtimeDir, { recursive: true, force: true });
      },
    };
  }

  // 【補足】検証内容（ルート経由の並行性）: スナップショット読み取りと書き込みの間に最後の空きスロットへ #10 が
  // 並行バインドされても、既存のバインディングを切り詰めず、何も書き込まず、キャッシュ無効化も通知もしないこと。
  it('keeps every binding when a concurrent bind fills the last slot at the cap', async () => {
    const seeded = await seedTrustedCapWorkspace();
    fetchRemoteWebUrlMock.mockResolvedValue('https://github.com/o/r');
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: Array.from({ length: 10 }, (_, i) =>
        pr(i + 1, `b-${i + 1}`),
      ),
    });
    // The dialog binds #10 between the snapshot read and the queued write:
    // the fresh entry already holds its slot, so the plan must not bill it
    // twice and trim a snapshot binding — all ten numbers fit the ten
    // slots, nothing is written, and the cache stays untouched.
    //
    // 日本語
    // ダイアログがスナップショット読み取りとキューに入れた書き込みの間に #10 をバインドする: 新しいエントリはすでに
    // スロットを占めているので、計画はそれを二重に計上してスナップショットのバインディングを切り詰めてはならない——
    // 10 個の番号すべてが 10 スロットに収まり、何も書き込まれず、キャッシュも変更されない。
    sidecarReadHook.current = {
      path: seeded.prPath,
      run: () =>
        upsertSessionPr(seeded.prPath, {
          number: 10,
          url: 'https://github.com/o/r/pull/10',
        }).then(() => undefined),
    };
    const invalidateSpy = vi.spyOn(
      sessionListModule,
      'invalidateWorkspaceSessionListCache',
    );
    const app = express();
    registerSessionPrBackfillRoutes(app, {
      workspaceRegistry: registry([seeded.runtime]),
      sendBridgeError,
      mutate: passthroughMutate,
    });

    try {
      const response = await request(app).post('/sessions/backfill-prs');

      expect(response.status).toBe(200);
      expect(response.body.workspaces[0]).toMatchObject({
        scanned: 1,
        bound: 0,
        alreadyBound: 9,
        overLimit: 0,
      });
      const after = await readSessionPrs(seeded.prPath);
      expect(after?.map((entry) => entry.number)).toEqual([
        1, 2, 3, 4, 5, 6, 7, 8, 9, 10,
      ]);
      expect(invalidateSpy).not.toHaveBeenCalled();
      expect(seeded.markSessionCatalogChanged).not.toHaveBeenCalled();
    } finally {
      invalidateSpy.mockRestore();
      await seeded.cleanup();
    }
  });

  // 【補足】検証内容: 実行中に世代が退役したワークスペースは、エラーメッセージ付きで結果に報告され、
  // コミットもキャッシュ無効化も古いブリッジへの通知も行わないこと。
  it('reports a workspace whose generation retired mid-run without notifying its bridge', async () => {
    const seeded = await seedTrustedBackfillWorkspace();
    const guard = createWorkspaceGenerationGuard();
    (
      seeded.runtime as { generationGuard?: WorkspaceGenerationGuard }
    ).generationGuard = guard;
    const prPath = createWorkspaceRuntimeSessionService(
      seeded.runtime,
    ).getPrSessionPathForArchiveState(SESSION_A, 'active');
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(123, 'worktree-pr-123')],
    });
    // The replacement lands while the route awaits the queued write; the
    // retired generation must neither commit nor notify its obsolete bridge.
    //
    // 日本語
    // 差し替えは、ルートがキューに入れた書き込みを待っている間に入る。退役した世代は、コミットも、
    // 廃止されたブリッジへの通知もしてはならない。
    sidecarReadHook.current = {
      path: prPath,
      run: async () => {
        guard.close();
      },
    };
    const invalidateSpy = vi.spyOn(
      sessionListModule,
      'invalidateWorkspaceSessionListCache',
    );
    const app = express();
    registerSessionPrBackfillRoutes(app, {
      workspaceRegistry: registry([seeded.runtime]),
      sendBridgeError,
      mutate: passthroughMutate,
    });

    try {
      const response = await request(app).post('/sessions/backfill-prs');

      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({ bound: 0 });
      expect(response.body.workspaces[0]).toMatchObject({
        workspaceCwd: seeded.runtime.workspaceCwd,
        bound: 0,
        error: new WorkspaceGenerationClosedError().message,
      });
      expect(await readSessionPrs(prPath)).toBeNull();
      expect(invalidateSpy).not.toHaveBeenCalled();
      expect(seeded.markSessionCatalogChanged).not.toHaveBeenCalled();
    } finally {
      invalidateSpy.mockRestore();
      await seeded.cleanup();
    }
  });

  // 【補足】検証内容: ルートに渡したアーカイブコーディネーターのレーン（runSharedMany）で各コミットが直列化され、
  // アーカイブ中は writeErrors として報告・通知なし、解放後の再リクエストでバインドされて通知されること。
  it('serialises each commit with the archive lane it is handed', async () => {
    const seeded = await seedTrustedBackfillWorkspace();
    const prPath = createWorkspaceRuntimeSessionService(
      seeded.runtime,
    ).getPrSessionPathForArchiveState(SESSION_A, 'active');
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(123, 'worktree-pr-123')],
    });
    const archiveCoordinator = new SessionArchiveCoordinator();
    const runSharedMany = vi.spyOn(archiveCoordinator, 'runSharedMany');
    let release!: () => void;
    const archiving = archiveCoordinator.runExclusiveMany(
      [SESSION_A],
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const app = express();
    registerSessionPrBackfillRoutes(app, {
      workspaceRegistry: registry([seeded.runtime]),
      sendBridgeError,
      mutate: passthroughMutate,
      archiveCoordinator,
    });

    try {
      const held = await request(app).post('/sessions/backfill-prs');
      expect(held.status).toBe(200);
      expect(held.body.workspaces[0]).toMatchObject({
        bound: 0,
        written: 0,
        writeErrors: 1,
      });
      expect(runSharedMany).toHaveBeenCalledWith(
        [SESSION_A],
        expect.any(Function),
      );
      expect(await readSessionPrs(prPath)).toBeNull();
      expect(seeded.markSessionCatalogChanged).not.toHaveBeenCalled();

      release();
      await archiving;
      const retried = await request(app).post('/sessions/backfill-prs');
      expect(retried.status).toBe(200);
      expect(retried.body).toMatchObject({ bound: 1 });
      expect(seeded.markSessionCatalogChanged).toHaveBeenCalledTimes(1);
    } finally {
      await seeded.cleanup();
    }
  });
});
