/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: session-pr-refresh.ts（セッションにバインドされた PR / Aone MR の状態と
// 「PR が閉じる Issue」のスナップショットを定期更新するデーモン巡回）のユニットテスト。
// - resolveSessionPrRefreshIntervalMs(): 環境変数 QWEN_SESSION_PR_REFRESH_MINUTES の解釈。
// - refreshWorkspaceSessionPrStates(): 1 ワークスペース分の 1 回の巡回（GitHub 経路と Aone 経路）。
// - startSessionPrRefreshTimer(): 定期タイマー本体と、PR 状態ウォッチ（pr-watch-*.ts）の観測／配信ドレイン。
// GitHub への問い合わせ（fetchGitHubPullRequests / fetchGitHubPullRequestIssues）はモックし、
// サイドカーファイル（セッションごとの PR バインド JSON）やトランスクリプトは一時ディレクトリに実ファイルで作る。
// 本体は serve/run-qwen-serve.ts から動的 import で起動される。
import { execSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  Storage,
  fetchGitHubPullRequestIssues,
  fetchGitHubPullRequests,
  readSessionPrs,
  updateSessionPrStates,
  upsertSessionPr,
  type SessionService,
} from '@qwen-code/qwen-code-core';
import {
  AONE_MAX_MR_VIEW_CALLS_PER_RUN,
  AoneCommandError,
  type AoneMrBackend,
} from './aone-mrs.js';
import { createWorkspaceRuntimeSessionService } from '../workspace-runtime-storage.js';
import {
  WorkspaceGenerationClosedError,
  createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
  type WorkspaceGenerationGuard,
  type WorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  DaemonDrainingError,
  SessionArchiveCoordinator,
} from './session-archive.js';
import * as sessionListModule from './session-list.js';
import { PathMutexRegistry } from '../fs/path-mutex-registry.js';
import {
  prWatchOwnerPath,
  buildPrWatchOwnerRecord,
  prWatchFilePath,
  readPrWatchStateSync,
  writePrWatchStateSync,
  PR_WATCH_PENDING_CAP,
} from './pr-watch-store.js';
import {
  refreshWorkspaceSessionPrStates,
  resolveSessionPrRefreshIntervalMs,
  startSessionPrRefreshTimer,
} from './session-pr-refresh.js';
import { arePermissionBitsEnforced } from '../../test-utils/permission-bits.js';
import {
  isSlowTestHost,
  slowHostBudgetMs,
} from '../../test-utils/slow-test-host.js';

// The timer ceiling above is derived, so the waits under it have to be too:
// a 15s fast ceiling cannot contain a hardcoded 10s + 10s + 30s chain, or
// vitest truncates the case before the last wait reports its own assertion.
// An idle host keeps vi.waitFor's 1s default; a saturated one gets the
// contended budget.
//
// 日本語
// 上記のタイマー上限は（ホスト負荷から）導出された値なので、その中で行う待機も導出値にしなければならない:
// 高速ホスト用の 15 秒の上限に、ハードコードした 10 秒 + 10 秒 + 30 秒の待機連鎖は収まらず、最後の待機が
// 自身のアサーション結果を報告する前に vitest がテストケースを打ち切ってしまう。アイドルなホストでは
// vi.waitFor の既定 1 秒のまま、高負荷のホストでは競合時の予算を与える。
// 【補足】slowHostBudgetMs(通常値, 高負荷時の値) は test-utils/slow-test-host.ts の関数で、
// CI などの遅いホストかどうかで待機時間を切り替える。
const OBSERVE_WAIT_MS = slowHostBudgetMs(1_000, 10_000);
const SETTLE_WAIT_MS = slowHostBudgetMs(1_000, 30_000);

// Captured at module load, before any case installs fake timers: the
// rotation loop has to give the refresh tail REAL wall time, and inside a
// fake-timer case `setTimeout` is the faked one. Vitest fakes `setImmediate`
// as well (it excludes only nextTick/queueMicrotask), so the setImmediate
// settle idiom used by the real-timer cases below cannot serve here.
//
// 日本語
// フェイクタイマーを導入するケースより前、モジュール読み込み時に取得しておく: 回転ループは更新処理の
// 後半（tail）に「実際の」経過時間を与える必要があるが、フェイクタイマーのケース内では `setTimeout`
// はフェイク化されたものになっている。Vitest は `setImmediate` もフェイク化する（除外されるのは
// nextTick と queueMicrotask だけ）ため、下の実タイマーのケースで使う setImmediate による待ち合わせの
// 慣用句はここでは使えない。
const realSetTimeout = globalThis.setTimeout;

// dispose() stops the next tick but does not await the sweep already in
// flight, so a sweep can still be writing under the temp tree while teardown
// walks it — recursive rm then fails with ENOTEMPTY when a file lands between
// its readdir and rmdir. Retry so cleanup waits the writer out instead of
// failing a test that already passed.
//
// 日本語
// dispose() は次の tick を止めるが、すでに実行中の巡回を await しない。そのため後片付けが一時ディレクトリを
// 走査している間も巡回がその下に書き込んでいる可能性があり、readdir と rmdir の間にファイルが作られると
// 再帰的な rm が ENOTEMPTY で失敗する。リトライさせて、後片付けが書き込み側の完了を待つようにし、
// すでに合格したテストを失敗させないようにする。
const removeTempTree = (dir: string) =>
  fsp.rm(dir, {
    recursive: true,
    force: true,
    maxRetries: 10,
    retryDelay: 50,
  });

// Delegating spy: the Aone tests seed a real repository, so resolution must
// really run — the spy only makes its per-sweep cost observable. The probe
// budget is test-generous: on a saturated host the production spawn can time
// out and degrade resolution to undefined, trading the case's value
// assertion for a host artifact. A single attempt with headroom keeps the
// assertion reading "resolution succeeded" instead of "the second attempt
// succeeded".
//
// 日本語
// 委譲型のスパイ: Aone のテストは実際のリポジトリを用意するので、リポジトリ解決は本当に実行されなければ
// ならない — スパイは巡回ごとのコスト（呼び出し回数）を観測できるようにするだけ。プローブの予算はテスト向けに
// 余裕を持たせる: 高負荷ホストでは本番の子プロセス起動がタイムアウトし、解決結果が undefined に劣化して、
// テストケースの値のアサーションがホスト起因の現象と入れ替わってしまう。余裕を持った 1 回の試行にすることで、
// アサーションが「2 回目の試行で成功した」ではなく「解決が成功した」ことを意味するようにする。
// 【補足】vi.hoisted() は vi.mock() のファクトリ（モジュール読み込み時に巻き上げて実行される）から参照できる
// 値を作るための仕組み。通常の const はファクトリ実行時点ではまだ初期化されていない。
const aoneMocks = vi.hoisted(() => ({
  resolveAoneWorkspaceRepo: vi.fn(),
}));
vi.mock('./aone-mrs.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./aone-mrs.js')>();
  aoneMocks.resolveAoneWorkspaceRepo.mockImplementation(
    (cwd: string, env?: Readonly<Record<string, string | undefined>>) =>
      // Derived, not copied: a hand-written literal would drop below the
      // production budget if GIT_ORIGIN_TIMEOUT_MS ever rose, and resolution
      // would degrade to undefined again on a saturated host.
      // 日本語
      // コピーではなく導出値にする: 手書きの数値リテラルだと、GIT_ORIGIN_TIMEOUT_MS が将来上がったときに
      // 本番の予算を下回り、高負荷ホストで解決結果がまた undefined に劣化してしまうため。
      actual.resolveAoneWorkspaceRepo(
        cwd,
        env,
        actual.GIT_ORIGIN_TIMEOUT_MS * 3,
      ),
  );
  return {
    ...actual,
    resolveAoneWorkspaceRepo: aoneMocks.resolveAoneWorkspaceRepo,
  };
});

// 【補足】core の実装はそのまま使い、`gh` CLI を呼ぶ 2 つの関数だけをモックに差し替える
// （PR 一覧の取得と、PR が閉じる Issue の取得）。各テストが mockResolvedValue で応答を指定する。
vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@qwen-code/qwen-code-core')>()),
  fetchGitHubPullRequests: vi.fn(),
  fetchGitHubPullRequestIssues: vi.fn(),
}));

// 【補足】node:fs/promises の readFile を「既定では本物に委譲する」モックに差し替える。
// 特定のテストだけ mockImplementation で割り込み、サイドカーの N 回目の読み込み直後に削除や
// 世代クローズなどの競合を起こすために使う。afterEach で本物の実装に戻す。
const fsMocks = vi.hoisted(() => ({
  readFile: vi.fn<typeof import('node:fs/promises').readFile>(),
  realReadFile: undefined as
    | undefined
    | typeof import('node:fs/promises').readFile,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  fsMocks.realReadFile = actual.readFile;
  fsMocks.readFile.mockImplementation(actual.readFile);
  return { ...actual, readFile: fsMocks.readFile };
});

const fetchGitHubPullRequestsMock = vi.mocked(fetchGitHubPullRequests);
const fetchGitHubPullRequestIssuesMock = vi.mocked(
  fetchGitHubPullRequestIssues,
);

// 【補足】テスト用ファクトリ群: closingIssue() は PR が閉じる Issue 1 件、prIssues() は
// fetchGitHubPullRequestIssues の成功応答（PR 番号 → Issue 一覧の Map）、pr() は PR 一覧の 1 件を作る。
function closingIssue(number: number, state: 'open' | 'completed' = 'open') {
  return { number, url: `https://github.com/o/r/issues/${number}`, state };
}

function prIssues(
  entries: Array<[number, Array<ReturnType<typeof closingIssue>>]>,
): Awaited<ReturnType<typeof fetchGitHubPullRequestIssues>> {
  return {
    kind: 'ok',
    pullRequests: new Map(
      entries.map(([number, issues]) => [
        number,
        { url: `https://github.com/o/r/pull/${number}`, issues },
      ]),
    ),
  };
}

const SESSION_A = '00000000-0000-4000-8000-000000000001';
const SESSION_B = '00000000-0000-4000-8000-000000000002';
const SESSION_C = '00000000-0000-4000-8000-000000000003';

function pr(number: number, state: string) {
  return {
    number,
    title: `PR ${number}`,
    url: `https://github.com/o/r/pull/${number}`,
    author: 'octocat',
    headRefName: `fix/${number}`,
    state: state as 'open' | 'merged' | 'closed',
    reviewDecision: null,
    checks: 'passing' as const,
    updatedAt: 1_800_000_000,
  };
}

// 【補足】環境変数 QWEN_SESSION_PR_REFRESH_MINUTES → 更新間隔（ms）の変換を検証する。
// 既定 5 分、0 で無効化（undefined）、空白・不正値・1 分未満・32 ビットタイマー上限超えは既定値に戻る。
describe('resolveSessionPrRefreshIntervalMs', () => {
  it('defaults to five minutes', () => {
    expect(resolveSessionPrRefreshIntervalMs({})).toBe(300_000);
  });

  it('disables on 0 and honors a custom interval', () => {
    expect(
      resolveSessionPrRefreshIntervalMs({
        QWEN_SESSION_PR_REFRESH_MINUTES: '0',
      }),
    ).toBeUndefined();
    expect(
      resolveSessionPrRefreshIntervalMs({
        QWEN_SESSION_PR_REFRESH_MINUTES: '2',
      }),
    ).toBe(120_000);
  });

  it('falls back to the default on garbage', () => {
    expect(
      resolveSessionPrRefreshIntervalMs({
        QWEN_SESSION_PR_REFRESH_MINUTES: 'later',
      }),
    ).toBe(300_000);
  });

  it('treats a blank value as unset, not as a disable', () => {
    expect(
      resolveSessionPrRefreshIntervalMs({
        QWEN_SESSION_PR_REFRESH_MINUTES: '',
      }),
    ).toBe(300_000);
    expect(
      resolveSessionPrRefreshIntervalMs({
        QWEN_SESSION_PR_REFRESH_MINUTES: '   ',
      }),
    ).toBe(300_000);
  });

  it('falls back to the default below one minute', () => {
    expect(
      resolveSessionPrRefreshIntervalMs({
        QWEN_SESSION_PR_REFRESH_MINUTES: '0.0001',
      }),
    ).toBe(300_000);
    expect(
      resolveSessionPrRefreshIntervalMs({
        QWEN_SESSION_PR_REFRESH_MINUTES: '1',
      }),
    ).toBe(60_000);
  });

  it('falls back to the default when the converted ms overflows the 32-bit timer max', () => {
    // setInterval clamps out-of-range delays to 1 ms; without the fallback a
    // "monthly" interval would become a continuous sweep hot loop.
    // 日本語
    // setInterval は範囲外の遅延を 1 ms に切り詰める。このフォールバックがないと「月 1 回」のつもりの間隔が
    // 連続した巡回の高速ループになってしまう。
    // 【補足】2^31-1 ms ≒ 35791.39 分。35791 分は上限内、35792 分は上限超えの境界値テスト。
    expect(
      resolveSessionPrRefreshIntervalMs({
        QWEN_SESSION_PR_REFRESH_MINUTES: '43200',
      }),
    ).toBe(300_000);
    expect(
      resolveSessionPrRefreshIntervalMs({
        QWEN_SESSION_PR_REFRESH_MINUTES: '1e308',
      }),
    ).toBe(300_000);
    expect(
      resolveSessionPrRefreshIntervalMs({
        QWEN_SESSION_PR_REFRESH_MINUTES: '35792',
      }),
    ).toBe(300_000);
    expect(
      resolveSessionPrRefreshIntervalMs({
        QWEN_SESSION_PR_REFRESH_MINUTES: '35791',
      }),
    ).toBe(2_147_460_000);
  });
});

// 【補足】1 回分の巡回（refreshWorkspaceSessionPrStates）を直接呼んで検証する。
// beforeEach で一時ディレクトリにランタイム／ワークスペースを作り、WorkspaceRuntime を最小限の
// 偽オブジェクト（`as unknown as` で型を強制）として組み立てる。bridge.markSessionCatalogChanged は
// 「セッションカタログが変わった」通知で、サイドバー再取得のトリガーになるためスパイで呼び出しを確認する。
describe('refreshWorkspaceSessionPrStates', () => {
  let runtimeDir: string;
  let workspaceCwd: string;
  let runtime: WorkspaceRuntime;
  let sessionService: SessionService;
  let markSessionCatalogChanged: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    vi.clearAllMocks();
    runtimeDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-refresh-runtime-'),
    );
    workspaceCwd = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-refresh-work-'),
    );
    process.env['QWEN_RUNTIME_DIR'] = runtimeDir;
    fetchGitHubPullRequestIssuesMock.mockResolvedValue(prIssues([]));
    markSessionCatalogChanged = vi.fn();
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
      bridge: { markSessionCatalogChanged },
    } as unknown as WorkspaceRuntime;
    sessionService = createWorkspaceRuntimeSessionService(runtime);
  });

  afterEach(async () => {
    delete process.env['QWEN_RUNTIME_DIR'];
    fsMocks.readFile.mockImplementation(fsMocks.realReadFile!);
    await fsp.rm(runtimeDir, { recursive: true, force: true });
    await fsp.rm(workspaceCwd, { recursive: true, force: true });
  });

  // 【補足】セッションのトランスクリプト（chats/<id>.jsonl）を 1 行だけ書いて「存在するセッション」を作る。
  // 先頭行の cwd は、巡回がそのセッションをこのワークスペースの所属と判定する根拠になる
  // （トランスクリプトが無い場合の扱いは 'refreshes a sidecar written before ...' のケースを参照）。
  async function seedSession(sessionId: string): Promise<void> {
    const chatsDir = path.join(
      new Storage(workspaceCwd).getProjectDir(),
      'chats',
    );
    await fsp.mkdir(chatsDir, { recursive: true });
    await fsp.writeFile(
      path.join(chatsDir, `${sessionId}.jsonl`),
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
  }

  // 【補足】基本ケース: open のバインドが gh 一覧で merged と分かれば書き換えられ、createdAt は保持される。
  // また gh 一覧が state=all / limit=500 / slim で呼ばれることも固定する。
  it('rewrites open bindings to merged, preserving createdAt', async () => {
    await seedSession(SESSION_A);
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    const seeded = await upsertSessionPr(prPath, {
      number: 42,
      url: 'https://github.com/o/r/pull/42',
      state: 'open',
    });
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(42, 'merged')],
    });

    const result = await refreshWorkspaceSessionPrStates(runtime);

    expect(result).toEqual({ scanned: 1, updated: 1 });
    const persisted = await readSessionPrs(prPath);
    expect(persisted?.[0]?.state).toBe('merged');
    expect(persisted?.[0]?.createdAt).toBe(seeded[0]?.createdAt);
    expect(fetchGitHubPullRequestsMock).toHaveBeenCalledWith(
      workspaceCwd,
      { GH_TOKEN: 'x' },
      { state: 'all', limit: 500, slim: true },
    );
  });

  // The real-git origin probe runs under the test-generous budget above
  // (GIT_ORIGIN_TIMEOUT_MS * 3 = 15s); the ceiling keeps probe + seeded git +
  // refresh tail inside the lane budget on contended hosts. The arm is raised
  // to a flat 60s — never below the probe budget on an idle host, and never
  // below the 60s the autofix verification gate grants via --testTimeout
  // (a lower per-file ceiling would outrank that flag; see R4-1).
  //
  // 日本語
  // 実際の git による origin プローブは上記のテスト向けの余裕ある予算（GIT_ORIGIN_TIMEOUT_MS * 3 = 15 秒）
  // で動く。この上限は、プローブ + 用意した git 操作 + 更新処理の後半を、高負荷ホストでもレーンの予算内に
  // 収めるためのもの。値は一律 60 秒に引き上げている — アイドルなホストでもプローブ予算を下回らず、
  // 自動修正の検証ゲートが --testTimeout で与える 60 秒も下回らない（ファイル単位の上限の方が低いと、
  // そのフラグより優先されてしまう。R4-1 参照）。
  const AONE_CEILING_MS = 60_000;
  describe('on an Aone workspace', { timeout: AONE_CEILING_MS }, () => {
    const AONE_URL =
      'https://code.alibaba-inc.com/jspt/agentic_coding/codereview/26430560';

    // 【補足】Aone（Alibaba 社内のコードホスティング）ワークスペースとして判定させるため、実際に git init し
    // origin を gitlab.alibaba-inc.com に向ける。Aone 経路では gh ではなく a1 CLI の `mr view` で状態を取る。
    beforeEach(() => {
      execSync('git init', { cwd: workspaceCwd, stdio: 'pipe' });
      execSync(
        'git remote add origin git@gitlab.alibaba-inc.com:jspt/agentic_coding.git',
        { cwd: workspaceCwd, stdio: 'pipe' },
      );
    });

    // 【補足】a1 バックエンドの偽物。既定では view() が常に merged を返す。overrides で差し替え可能。
    // `Partial<T>` は T の全プロパティを省略可能にした型（Java の Builder 的な部分上書きに相当）。
    function fakeAoneBackend(
      overrides: Partial<AoneMrBackend> = {},
    ): AoneMrBackend {
      return {
        view: vi.fn(async (_repoPath: string, id: number) => ({
          number: id,
          url: AONE_URL,
          state: 'merged' as const,
        })),
        ...overrides,
      };
    }

    // 【補足】Aone 経路の基本: gh 一覧は呼ばれず、`mr view`（リポジトリパス, MR 番号）で状態を取得して書き換える。
    it('refreshes a binding state through mr view', async () => {
      await seedSession(SESSION_A);
      const prPath = sessionService.getPrSessionPathForArchiveState(
        SESSION_A,
        'active',
      );
      const seeded = await upsertSessionPr(prPath, {
        number: 26430560,
        url: AONE_URL,
      });
      const backend = fakeAoneBackend();

      const result = await refreshWorkspaceSessionPrStates(runtime, undefined, {
        aoneBackend: backend,
      });

      expect(result).toEqual({ scanned: 1, updated: 1, aoneConsumed: 1 });
      expect(fetchGitHubPullRequestsMock).not.toHaveBeenCalled();
      expect(backend.view).toHaveBeenCalledWith(
        'jspt/agentic_coding',
        26430560,
      );
      const persisted = await readSessionPrs(prPath);
      expect(persisted?.[0]?.state).toBe('merged');
      expect(persisted?.[0]?.createdAt).toBe(seeded[0]?.createdAt);
    });

    it('converges merged bindings without a snapshot and then costs nothing', async () => {
      // Closing references are GitHub-only, so a merged Aone binding
      // would otherwise keep the workspace pending forever — one origin
      // resolution per sweep for nothing.
      // 日本語
      // Issue のクローズ参照は GitHub 専用なので、何もしなければ merged の Aone バインドはワークスペースを
      // 永遠に「未確定」のままにし、巡回ごとに無意味な origin 解決を 1 回ずつ行うことになる。
      // 【補足】そのため 1 回目に空の Issue スナップショット（[]）で収束させ、2 回目以降はコスト 0 になることを確認する。
      await seedSession(SESSION_A);
      const prPath = sessionService.getPrSessionPathForArchiveState(
        SESSION_A,
        'active',
      );
      await upsertSessionPr(prPath, {
        number: 26430560,
        url: AONE_URL,
        state: 'merged',
      });
      const backend = fakeAoneBackend();

      const first = await refreshWorkspaceSessionPrStates(runtime, undefined, {
        aoneBackend: backend,
      });

      expect(first).toEqual({ scanned: 1, updated: 1, aoneConsumed: 0 });
      expect(backend.view).not.toHaveBeenCalled();
      expect(fetchGitHubPullRequestIssuesMock).not.toHaveBeenCalled();
      expect((await readSessionPrs(prPath))?.[0]?.issues).toEqual([]);
      expect(aoneMocks.resolveAoneWorkspaceRepo).toHaveBeenCalledTimes(1);

      const second = await refreshWorkspaceSessionPrStates(runtime, undefined, {
        aoneBackend: backend,
      });

      // No pending target at all: the sweep returns before it even
      // resolves the workspace repository (no `aoneConsumed`, no origin
      // spawn).
      // 日本語
      // 未確定の対象が 1 つもない: 巡回はワークスペースのリポジトリ解決よりも前に return する
      // （`aoneConsumed` なし、origin 用の子プロセス起動なし）。
      expect(second).toEqual({ scanned: 1, updated: 0 });
      expect(backend.view).not.toHaveBeenCalled();
      expect(fetchGitHubPullRequestIssuesMock).not.toHaveBeenCalled();
      expect(aoneMocks.resolveAoneWorkspaceRepo).toHaveBeenCalledTimes(1);
    });

    // 【補足】複数セッションが同じ MR をバインドしていても `mr view` は 1 回だけ（重複排除）で、結果は両方に反映される。
    it('dedupes one mr view across sessions binding the same MR', async () => {
      await seedSession(SESSION_A);
      await seedSession(SESSION_B);
      const prPathA = sessionService.getPrSessionPathForArchiveState(
        SESSION_A,
        'active',
      );
      const prPathB = sessionService.getPrSessionPathForArchiveState(
        SESSION_B,
        'active',
      );
      await upsertSessionPr(prPathA, { number: 26430560, url: AONE_URL });
      await upsertSessionPr(prPathB, { number: 26430560, url: AONE_URL });
      const backend = fakeAoneBackend();

      const result = await refreshWorkspaceSessionPrStates(runtime, undefined, {
        aoneBackend: backend,
      });

      expect(result).toEqual({ scanned: 2, updated: 2, aoneConsumed: 1 });
      expect(backend.view).toHaveBeenCalledTimes(1);
      expect((await readSessionPrs(prPathA))?.[0]?.state).toBe('merged');
      expect((await readSessionPrs(prPathB))?.[0]?.state).toBe('merged');
    });

    it('applies a non-terminal view state (open beats stale closed)', async () => {
      await seedSession(SESSION_A);
      const prPath = sessionService.getPrSessionPathForArchiveState(
        SESSION_A,
        'active',
      );
      // 'closed' stays in the pending set (only merged is terminal), so a
      // reopened MR's fresh 'open' must reach the sidecar — pinning the
      // view.state passthrough against a hardcoded-state mutation.
      // 日本語
      // 'closed' は未確定集合に残る（終端状態は merged だけ）ので、再オープンされた MR の新しい 'open' は
      // サイドカーまで届かなければならない — view.state をそのまま反映していることを固定し、状態を
      // ハードコードするような変更（ミューテーション）を検出する。
      await upsertSessionPr(prPath, {
        number: 26430560,
        url: AONE_URL,
        state: 'closed',
      });
      const backend = fakeAoneBackend({
        view: vi.fn(async (_repoPath: string, id: number) => ({
          number: id,
          url: AONE_URL,
          state: 'open' as const,
        })),
      });

      const result = await refreshWorkspaceSessionPrStates(runtime, undefined, {
        aoneBackend: backend,
      });

      expect(result).toEqual({ scanned: 1, updated: 1, aoneConsumed: 1 });
      expect((await readSessionPrs(prPath))?.[0]?.state).toBe('open');
    });

    it('leaves the binding untouched when mr view fails', async () => {
      await seedSession(SESSION_A);
      const prPath = sessionService.getPrSessionPathForArchiveState(
        SESSION_A,
        'active',
      );
      await upsertSessionPr(prPath, { number: 26430560, url: AONE_URL });
      const backend = fakeAoneBackend({
        view: vi.fn(async () => {
          throw new AoneCommandError('403 Forbidden');
        }),
      });

      const result = await refreshWorkspaceSessionPrStates(runtime, undefined, {
        aoneBackend: backend,
      });

      // consumed counts views STARTED (one was, and failed), not updates.
      // 日本語
      // consumed は更新数ではなく「開始した」view の数を数える（1 回開始して失敗した）。
      // 【補足】a1 が 403 などで失敗してもバインドは書き換えず、そのまま次の巡回で再試行される。
      expect(result).toEqual({ scanned: 1, updated: 0, aoneConsumed: 1 });
      expect((await readSessionPrs(prPath))?.[0]?.state).toBeUndefined();
    });

    it('caps mr view calls per sweep', async () => {
      // Spread AONE_MAX_MR_VIEW_CALLS_PER_RUN + 2 unique numbers over
      // several sessions (one sidecar caps at 10 entries) so the sweep
      // collects more pending numbers than the per-sweep view budget.
      // 日本語
      // AONE_MAX_MR_VIEW_CALLS_PER_RUN + 2 個の異なる番号を複数のセッションに分散させ（1 つのサイドカーは
      // 最大 10 件）、巡回が 1 回あたりの view 予算より多い未確定番号を集めるようにする。
      // 【補足】3 セッション × 9 件 = 27 件、上限 25 件。25 回で打ち切られることを検証する。
      const sessionIds = [SESSION_A, SESSION_B, SESSION_C];
      let number = 1;
      for (const sessionId of sessionIds) {
        await seedSession(sessionId);
        const prPath = sessionService.getPrSessionPathForArchiveState(
          sessionId,
          'active',
        );
        for (let i = 0; i < 9; i++, number++) {
          await upsertSessionPr(prPath, {
            number,
            url: `https://code.alibaba-inc.com/jspt/agentic_coding/codereview/${number}`,
          });
        }
      }
      const view = vi.fn(async (_repoPath: string, id: number) => ({
        number: id,
        url: `https://code.alibaba-inc.com/jspt/agentic_coding/codereview/${id}`,
        state: 'merged' as const,
      }));
      const backend = fakeAoneBackend({ view });

      const result = await refreshWorkspaceSessionPrStates(runtime, undefined, {
        aoneBackend: backend,
      });

      expect(view).toHaveBeenCalledTimes(AONE_MAX_MR_VIEW_CALLS_PER_RUN);
      expect(result).toEqual({
        scanned: 3,
        updated: AONE_MAX_MR_VIEW_CALLS_PER_RUN,
        aoneConsumed: AONE_MAX_MR_VIEW_CALLS_PER_RUN,
      });
    });

    it('never views numbers whose only binding is off the detailUrl shape', async () => {
      // Manual binding is platform-neutral: a foreign URL can never match
      // an attested detailUrl, so viewing its number (a global id — one
      // usually exists) would only burn a capped slot every sweep.
      // 日本語
      // 手動バインドはプラットフォームを問わない: 他所の URL は検証済み detailUrl とは決して一致しないので、
      // その番号（グローバル ID なので大抵は何かが存在する）を view しても、巡回ごとに上限枠を 1 つ無駄に
      // 消費するだけになる。
      await seedSession(SESSION_A);
      const prPath = sessionService.getPrSessionPathForArchiveState(
        SESSION_A,
        'active',
      );
      await upsertSessionPr(prPath, { number: 26430560, url: AONE_URL });
      await upsertSessionPr(prPath, {
        number: 12345,
        url: 'https://github.com/elsewhere/other/pull/12345',
      });
      const view = vi.fn(async (_repoPath: string, id: number) => ({
        number: id,
        url: AONE_URL,
        state: 'merged' as const,
      }));
      const backend = fakeAoneBackend({ view });

      const result = await refreshWorkspaceSessionPrStates(runtime, undefined, {
        aoneBackend: backend,
      });

      expect(view).toHaveBeenCalledTimes(1);
      expect(view).toHaveBeenCalledWith('jspt/agentic_coding', 26430560);
      expect(result).toEqual({ scanned: 1, updated: 1, aoneConsumed: 1 });
    });

    it('never views a number whose only binding is git-host spelled', async () => {
      // The identity check must agree with the write path's exact canonical
      // equality: a detailUrl spelled with the GIT host can never match the
      // web-host detailUrl a1 attests, so viewing it would spend a capped
      // slot (and part of the sweep budget) on a state that can never land.
      // The filter excludes it entirely — no view, no wasted slot.
      // 日本語
      // 同一性チェックは書き込み経路の厳密な正規化後の一致と同じ判定でなければならない: GIT 側のホスト名で
      // 書かれた detailUrl は、a1 が保証する Web 側ホストの detailUrl とは決して一致しないので、それを view
      // すると反映されることのない状態のために上限枠（と巡回予算の一部）を浪費する。フィルタはこれを完全に
      // 除外する — view もせず、枠も浪費しない。
      await seedSession(SESSION_A);
      const prPath = sessionService.getPrSessionPathForArchiveState(
        SESSION_A,
        'active',
      );
      await upsertSessionPr(prPath, {
        number: 26430560,
        url: 'https://gitlab.alibaba-inc.com/jspt/agentic_coding/codereview/26430560',
      });
      const view = vi.fn(async (_repoPath: string, id: number) => ({
        number: id,
        url: AONE_URL,
        state: 'merged' as const,
      }));
      const backend = fakeAoneBackend({ view });

      const result = await refreshWorkspaceSessionPrStates(runtime, undefined, {
        aoneBackend: backend,
      });

      expect(view).not.toHaveBeenCalled();
      expect(result).toEqual({ scanned: 1, updated: 0, aoneConsumed: 0 });
      expect((await readSessionPrs(prPath))?.[0]?.state).toBeUndefined();
    });

    it('rotates the capped window across sweeps', async () => {
      // With more permanently pending numbers than the cap, a fixed prefix
      // would starve the tail; the timer rotates sweepStart per sweep.
      // View returns a NON-terminal state so nothing leaves the pending
      // set between the two sweeps.
      // 日本語
      // 恒常的に未確定な番号が上限より多いとき、固定の先頭部分だけを処理すると末尾が放置される（starvation）。
      // タイマーは巡回ごとに sweepStart を回転させる。view は終端でない状態（open）を返すので、2 回の巡回の
      // 間に未確定集合から抜けるものはない。
      const sessionIds = [SESSION_A, SESSION_B, SESSION_C];
      let number = 1;
      for (const sessionId of sessionIds) {
        await seedSession(sessionId);
        const prPath = sessionService.getPrSessionPathForArchiveState(
          sessionId,
          'active',
        );
        for (let i = 0; i < 9; i++, number++) {
          await upsertSessionPr(prPath, {
            number,
            url: `https://code.alibaba-inc.com/jspt/agentic_coding/codereview/${number}`,
          });
        }
      }
      const seen = new Set<number>();
      const view = vi.fn(async (_repoPath: string, id: number) => {
        seen.add(id);
        return {
          number: id,
          url: `https://code.alibaba-inc.com/jspt/agentic_coding/codereview/${id}`,
          state: 'open' as const,
        };
      });
      const backend = fakeAoneBackend({ view });

      await refreshWorkspaceSessionPrStates(runtime, undefined, {
        aoneBackend: backend,
        sweepStart: 0,
      });
      expect(view).toHaveBeenCalledTimes(AONE_MAX_MR_VIEW_CALLS_PER_RUN);
      await refreshWorkspaceSessionPrStates(runtime, undefined, {
        aoneBackend: backend,
        sweepStart: AONE_MAX_MR_VIEW_CALLS_PER_RUN,
      });
      expect(view).toHaveBeenCalledTimes(2 * AONE_MAX_MR_VIEW_CALLS_PER_RUN);
      // Two rotated windows cover all 27 numbers; a fixed prefix repeats
      // the first 25 and never reaches 26/27.
      // 日本語
      // 回転した 2 つのウィンドウで 27 個すべてを網羅する。固定の先頭部分だと最初の 25 個を繰り返し、
      // 26/27 には決して届かない。
      expect(seen.size).toBe(27);
    });

    it('stops starting views once the aggregate sweep budget is spent', async () => {
      // Per-call timeouts bound one view; the aggregate budget bounds the
      // loop, or a hung a1 could stall the whole timer past its interval.
      // 日本語
      // 呼び出しごとのタイムアウトは 1 回の view を制限し、合計予算はループ全体を制限する。そうしないと、
      // 応答しない a1 がタイマー全体を間隔を超えて停滞させかねない。
      await seedSession(SESSION_A);
      const prPath = sessionService.getPrSessionPathForArchiveState(
        SESSION_A,
        'active',
      );
      for (let i = 1; i <= 5; i++) {
        await upsertSessionPr(prPath, {
          number: i,
          url: `https://code.alibaba-inc.com/jspt/agentic_coding/codereview/${i}`,
        });
      }
      // Each view "hangs" for the full per-call timeout; the 60s budget
      // admits four of five before the loop stops starting new views.
      // 日本語
      // 各 view は呼び出しごとのタイムアウト分まるごと「ハング」したことにする。60 秒の予算では 5 個中 4 個が
      // 許可され、その後ループは新しい view を開始しなくなる。
      // 【補足】now オプションに偽の時計を渡し、view 1 回ごとに 20 秒進めることで実時間を使わずに予算超過を再現する。
      let clock = 0;
      const view = vi.fn(async (_repoPath: string, id: number) => {
        clock += 20_000;
        return {
          number: id,
          url: `https://code.alibaba-inc.com/jspt/agentic_coding/codereview/${id}`,
          state: 'merged' as const,
        };
      });
      const backend = fakeAoneBackend({ view });

      const result = await refreshWorkspaceSessionPrStates(runtime, undefined, {
        aoneBackend: backend,
        now: () => clock,
      });

      expect(view).toHaveBeenCalledTimes(4);
      expect(result).toEqual({ scanned: 1, updated: 4, aoneConsumed: 4 });
    });

    it('reports consumed so a truncated window tiles contiguously', async () => {
      // Under the aggregate budget the timer must advance the rotation by
      // how far the window actually GOT (aoneConsumed), not the fixed cap —
      // else the truncated tail falls in the gap between windows. Five
      // pending numbers, a clock advancing a full per-call timeout per view,
      // admit four; consumed must report 4, not the cap of 25.
      // 日本語
      // 合計予算の下では、タイマーは回転を固定の上限ではなく、ウィンドウが実際に「到達した」位置
      // （aoneConsumed）だけ進めなければならない — さもないと打ち切られた末尾がウィンドウ間の隙間に落ちる。
      // 未確定番号 5 個、view ごとに呼び出しタイムアウト分進む時計で 4 個が許可される。consumed は上限の 25
      // ではなく 4 を報告しなければならない。
      await seedSession(SESSION_A);
      const prPath = sessionService.getPrSessionPathForArchiveState(
        SESSION_A,
        'active',
      );
      for (let i = 1; i <= 5; i++) {
        await upsertSessionPr(prPath, {
          number: i,
          url: `https://code.alibaba-inc.com/jspt/agentic_coding/codereview/${i}`,
        });
      }
      let clock = 0;
      const view = vi.fn(async (_repoPath: string, id: number) => {
        clock += 20_000;
        return {
          number: id,
          url: `https://code.alibaba-inc.com/jspt/agentic_coding/codereview/${id}`,
          state: 'merged' as const,
        };
      });
      const backend = fakeAoneBackend({ view });

      const result = await refreshWorkspaceSessionPrStates(runtime, undefined, {
        aoneBackend: backend,
        now: () => clock,
      });

      expect(result.aoneConsumed).toBe(4);
      expect(result.aoneConsumed).toBeLessThan(AONE_MAX_MR_VIEW_CALLS_PER_RUN);
    });
  });

  it("never applies this workspace's state to a binding pointing at another repository", async () => {
    // The metadata route accepts any http(s) pr.url, so a client can bind a
    // foreign-repo PR whose number collides with this workspace's own; the
    // workspace's same-numbered PR state must not leak onto it (a wrong
    // 'merged' would also be permanent — merged entries leave the sweep).
    // 日本語
    // メタデータ route は任意の http(s) の pr.url を受け付けるので、クライアントはこのワークスペース自身の
    // PR と番号が衝突する他リポジトリの PR をバインドできる。ワークスペース側の同じ番号の PR の状態がそこに
    // 漏れてはならない（誤った 'merged' は永続的にもなる — merged のエントリは巡回対象から外れるため）。
    await seedSession(SESSION_A);
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    await upsertSessionPr(prPath, {
      number: 42,
      url: 'https://github.com/other-org/other-repo/pull/42',
      state: 'open',
    });
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(42, 'merged')],
    });

    const result = await refreshWorkspaceSessionPrStates(runtime);

    expect(result).toEqual({ scanned: 1, updated: 0 });
    expect((await readSessionPrs(prPath))?.[0]?.state).toBe('open');
  });

  it('does not resurrect a sidecar whose session is deleted mid-sweep', async () => {
    // Session deletion unlinks the transcript and sidecar outside the
    // mutation queue. Land the deletion the moment the queued refresh read
    // resolves; without the commit-step guard the write recreates the
    // sidecar at the stale path and it haunts every future sweep.
    // 日本語
    // セッション削除はトランスクリプトとサイドカーを変更キューの外で unlink する。キューに入った更新処理の
    // 読み込みが完了した瞬間に削除を割り込ませる。コミット段階のガードがないと、書き込みが古いパスに
    // サイドカーを再作成し、以後のすべての巡回に亡霊のように現れ続ける。
    await seedSession(SESSION_A);
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    await upsertSessionPr(prPath, {
      number: 42,
      url: 'https://github.com/o/r/pull/42',
      state: 'open',
    });
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(42, 'merged')],
    });
    const chatsDir = path.join(
      new Storage(workspaceCwd).getProjectDir(),
      'chats',
    );
    const transcriptPath = path.join(chatsDir, `${SESSION_A}.jsonl`);
    let prPathReads = 0;
    fsMocks.readFile.mockImplementation(async (...args) => {
      const content = await fsMocks.realReadFile!(...args);
      if (args[0] === prPath) {
        prPathReads += 1;
        // Second read is the queued refresh write's own read — the
        // deletion lands right after it captured the contents.
        // 日本語
        // 2 回目の読み込みは、キューに入った更新書き込み自身の読み込み — 内容を取得した直後に削除が起きる。
        if (prPathReads === 2) {
          await fsp.unlink(transcriptPath);
          await fsp.unlink(prPath);
        }
      }
      return content;
    });

    const result = await refreshWorkspaceSessionPrStates(runtime);

    expect(result).toEqual({ scanned: 1, updated: 0 });
    expect(existsSync(prPath)).toBe(false);
    expect(markSessionCatalogChanged).not.toHaveBeenCalled();
  });

  // 【補足】ランタイムに「世代ガード」を後付けする。ワークスペースの信頼設定や環境変数の入れ替えで
  // ランタイムが差し替わると古い世代のガードが close され、以後その世代での副作用（gh 実行・書き込み）を禁じる。
  function attachGuard(target: WorkspaceRuntime): WorkspaceGenerationGuard {
    const guard = createWorkspaceGenerationGuard();
    (target as { generationGuard?: WorkspaceGenerationGuard }).generationGuard =
      guard;
    return guard;
  }

  async function seedOpenBinding(sessionId: string): Promise<string> {
    await seedSession(sessionId);
    const prPath = sessionService.getPrSessionPathForArchiveState(
      sessionId,
      'active',
    );
    await upsertSessionPr(prPath, {
      number: 42,
      url: 'https://github.com/o/r/pull/42',
      state: 'open',
    });
    return prPath;
  }

  it('never runs gh for a retired runtime generation', async () => {
    const prPath = await seedOpenBinding(SESSION_A);
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(42, 'merged')],
    });
    // The timer snapshots the runtime from the registry; a trust/env
    // replacement that lands while the sidecar scan awaits closes its guard,
    // and `gh` must not run with the retired generation's env.
    // 日本語
    // タイマーはレジストリからランタイムのスナップショットを取る。サイドカー走査を await している間に
    // 信頼／環境変数の入れ替えが起きるとそのガードが閉じられ、退役した世代の環境変数で `gh` を実行しては
    // ならない。
    attachGuard(runtime).close();

    await expect(
      refreshWorkspaceSessionPrStates(runtime),
    ).rejects.toBeInstanceOf(WorkspaceGenerationClosedError);

    expect(fetchGitHubPullRequestsMock).not.toHaveBeenCalled();
    expect(fetchGitHubPullRequestIssuesMock).not.toHaveBeenCalled();
    expect((await readSessionPrs(prPath))?.[0]?.state).toBe('open');
    expect(markSessionCatalogChanged).not.toHaveBeenCalled();
  });

  it('commits nothing and notifies nobody once the generation closes mid-sweep', async () => {
    const prPath = await seedOpenBinding(SESSION_A);
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(42, 'merged')],
    });
    const guard = attachGuard(runtime);
    let prPathReads = 0;
    fsMocks.readFile.mockImplementation(async (...args) => {
      const content = await fsMocks.realReadFile!(...args);
      if (args[0] === prPath) {
        prPathReads += 1;
        // Second read is the queued write's own read: the replacement lands
        // after the sweep already fetched from gh and planned the rewrite.
        // 日本語
        // 2 回目の読み込みはキューに入った書き込み自身の読み込み: 巡回が gh から取得し書き換えを計画した
        // 後に入れ替えが起きる。
        if (prPathReads === 2) guard.close();
      }
      return content;
    });

    const result = await refreshWorkspaceSessionPrStates(runtime);

    expect(result).toEqual({ scanned: 1, updated: 0 });
    expect((await readSessionPrs(prPath))?.[0]?.state).toBe('open');
    expect(markSessionCatalogChanged).not.toHaveBeenCalled();
  });

  it('defers a sidecar held by an archive lane to the next sweep', async () => {
    const prPath = await seedOpenBinding(SESSION_A);
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(42, 'merged')],
    });
    const archiveCoordinator = new SessionArchiveCoordinator();
    let release!: () => void;
    // An archive/delete in flight holds the session's exclusive lane across
    // its renames; the commit must not race it.
    // 日本語
    // 実行中のアーカイブ／削除は、リネームの間ずっとセッションの排他レーンを保持する。コミットはそれと
    // 競合してはならない。
    // 【補足】レーンが塞がっている間の巡回は書き込みを見送り（updated: 0）、解放後の次の巡回で反映されることを検証する。
    const archiving = archiveCoordinator.runExclusiveMany(
      [SESSION_A],
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );

    const held = await refreshWorkspaceSessionPrStates(runtime, undefined, {
      archiveCoordinator,
    });
    expect(held).toEqual({ scanned: 1, updated: 0 });
    expect((await readSessionPrs(prPath))?.[0]?.state).toBe('open');
    expect(markSessionCatalogChanged).not.toHaveBeenCalled();

    release();
    await archiving;
    const retried = await refreshWorkspaceSessionPrStates(runtime, undefined, {
      archiveCoordinator,
    });
    expect(retried).toEqual({ scanned: 1, updated: 1 });
    expect((await readSessionPrs(prPath))?.[0]?.state).toBe('merged');
    expect(markSessionCatalogChanged).toHaveBeenCalledTimes(1);
  });

  // 【補足】デーモン停止（drain）中にセッション保守が封印されると、巡回は DaemonDrainingError で中断し何も書かない。
  it('stops the sweep once the daemon seals session maintenance', async () => {
    const prPath = await seedOpenBinding(SESSION_A);
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(42, 'merged')],
    });
    const archiveCoordinator = new SessionArchiveCoordinator();
    await archiveCoordinator.sealMaintenanceAndWait();

    await expect(
      refreshWorkspaceSessionPrStates(runtime, undefined, {
        archiveCoordinator,
      }),
    ).rejects.toBeInstanceOf(DaemonDrainingError);

    expect((await readSessionPrs(prPath))?.[0]?.state).toBe('open');
    expect(markSessionCatalogChanged).not.toHaveBeenCalled();
  });

  it('counts only the bindings whose state was rewritten', async () => {
    await seedSession(SESSION_A);
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    // 42 changes, 43 stays open: counting every pending binding present in
    // the gh page would report two rewrites for one actual change.
    // 日本語
    // 42 は変化し、43 は open のまま: gh の一覧ページにある未確定バインドをすべて数えてしまうと、実際の
    // 変更 1 件に対して書き換え 2 件と報告されてしまう。
    await upsertSessionPr(prPath, {
      number: 42,
      url: 'https://github.com/o/r/pull/42',
      state: 'open',
    });
    await upsertSessionPr(prPath, {
      number: 43,
      url: 'https://github.com/o/r/pull/43',
      state: 'open',
    });
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(42, 'merged'), pr(43, 'open')],
    });

    const result = await refreshWorkspaceSessionPrStates(runtime);

    expect(result).toEqual({ scanned: 1, updated: 1 });
    expect(
      (await readSessionPrs(prPath))?.map((p) => [p.number, p.state]),
    ).toEqual([
      [42, 'merged'],
      [43, 'open'],
    ]);
  });

  it('invalidates the session-list cache and marks the catalog when a binding changed', async () => {
    // The sidebar refetch is catalog-version-gated and the live-state
    // payload carries no `prs`; a rewrite without this pairing leaves the
    // stale badge on an otherwise-idle workspace indefinitely.
    // 日本語
    // サイドバーの再取得はカタログのバージョンで制御されており、ライブ状態のペイロードは `prs` を含まない。
    // 書き換え時にこの組（キャッシュ無効化 + カタログ変更通知）がないと、他に動きのないワークスペースでは
    // 古いバッジがいつまでも残る。
    await seedSession(SESSION_A);
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    await upsertSessionPr(prPath, {
      number: 42,
      url: 'https://github.com/o/r/pull/42',
      state: 'open',
    });
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(42, 'merged')],
    });
    const invalidateSpy = vi.spyOn(
      sessionListModule,
      'invalidateWorkspaceSessionListCache',
    );

    try {
      const result = await refreshWorkspaceSessionPrStates(runtime);

      expect(result).toEqual({ scanned: 1, updated: 1 });
      expect(invalidateSpy).toHaveBeenCalledWith({
        runtimeBaseDir: runtimeDir,
        workspaceCwd,
        archiveStates: ['active', 'archived'],
      });
      expect(markSessionCatalogChanged).toHaveBeenCalledTimes(1);
    } finally {
      invalidateSpy.mockRestore();
    }
  });

  // 【補足】上の裏返し: 状態が変わらなければキャッシュ無効化もカタログ通知も行わない（無駄な再取得を防ぐ）。
  it('leaves the cache and catalog untouched when no binding changed', async () => {
    await seedSession(SESSION_A);
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    await upsertSessionPr(prPath, {
      number: 42,
      url: 'https://github.com/o/r/pull/42',
      state: 'open',
    });
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(42, 'open')],
    });
    const invalidateSpy = vi.spyOn(
      sessionListModule,
      'invalidateWorkspaceSessionListCache',
    );

    try {
      const result = await refreshWorkspaceSessionPrStates(runtime);

      expect(result).toEqual({ scanned: 1, updated: 0 });
      expect(invalidateSpy).not.toHaveBeenCalled();
      expect(markSessionCatalogChanged).not.toHaveBeenCalled();
    } finally {
      invalidateSpy.mockRestore();
    }
  });

  it('skips the list query when every binding is merged, and every query once their issues are snapshotted', async () => {
    await seedSession(SESSION_A);
    const prPathA = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    await upsertSessionPr(prPathA, {
      number: 42,
      url: 'https://github.com/o/r/pull/42',
      state: 'merged',
    });
    await seedSession(SESSION_B);
    const prPathB = sessionService.getPrSessionPathForArchiveState(
      SESSION_B,
      'active',
    );
    await upsertSessionPr(prPathB, {
      number: 43,
      url: 'https://github.com/o/r/pull/43',
      state: 'merged',
    });
    fetchGitHubPullRequestIssuesMock.mockResolvedValue(
      prIssues([
        [42, [closingIssue(7, 'completed')]],
        [43, []],
      ]),
    );

    // Merged bindings that predate the issue snapshot get one by-number
    // lookup (legacy sidecars), never the list query.
    // 日本語
    // Issue スナップショット導入以前からある merged バインド（旧形式のサイドカー）は、番号指定の問い合わせを
    // 1 回だけ受け、一覧クエリは決して受けない。
    const first = await refreshWorkspaceSessionPrStates(runtime);

    expect(first).toEqual({ scanned: 2, updated: 2 });
    expect(fetchGitHubPullRequestsMock).not.toHaveBeenCalled();
    expect(fetchGitHubPullRequestIssuesMock).toHaveBeenCalledWith(
      workspaceCwd,
      { GH_TOKEN: 'x' },
      [42, 43],
    );
    expect((await readSessionPrs(prPathA))?.[0]?.issues).toEqual([
      closingIssue(7, 'completed'),
    ]);
    expect((await readSessionPrs(prPathB))?.[0]?.issues).toEqual([]);

    fetchGitHubPullRequestIssuesMock.mockClear();
    const second = await refreshWorkspaceSessionPrStates(runtime);

    expect(second).toEqual({ scanned: 2, updated: 0 });
    expect(fetchGitHubPullRequestsMock).not.toHaveBeenCalled();
    expect(fetchGitHubPullRequestIssuesMock).not.toHaveBeenCalled();
  });

  it('snapshots the closing issues of an open binding alongside its state', async () => {
    await seedSession(SESSION_A);
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    const seeded = await upsertSessionPr(prPath, {
      number: 42,
      url: 'https://github.com/o/r/pull/42',
      state: 'open',
    });
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(42, 'merged')],
    });
    fetchGitHubPullRequestIssuesMock.mockResolvedValue(
      prIssues([[42, [closingIssue(7)]]]),
    );

    const result = await refreshWorkspaceSessionPrStates(runtime);

    expect(result).toEqual({ scanned: 1, updated: 1 });
    const persisted = await readSessionPrs(prPath);
    expect(persisted?.[0]).toMatchObject({
      state: 'merged',
      issues: [closingIssue(7)],
      createdAt: seeded[0]?.createdAt,
    });
    expect(markSessionCatalogChanged).toHaveBeenCalledTimes(1);

    // Closing references change while a PR is open: the next sweep tracks
    // an issue added to the body, and a closed issue's state.
    // 日本語
    // クローズ参照は PR が open の間に変化する: 次の巡回では本文に追加された Issue や、クローズされた Issue の
    // 状態を追跡する。
    await updateSessionPrStates(
      prPath,
      new Map([[42, { state: 'open' as const, url: persisted![0]!.url }]]),
    );
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(42, 'open')],
    });
    fetchGitHubPullRequestIssuesMock.mockResolvedValue(
      prIssues([[42, [closingIssue(7, 'completed'), closingIssue(8)]]]),
    );

    expect(await refreshWorkspaceSessionPrStates(runtime)).toEqual({
      scanned: 1,
      updated: 1,
    });
    expect((await readSessionPrs(prPath))?.[0]?.issues).toEqual([
      closingIssue(7, 'completed'),
      closingIssue(8),
    ]);
  });

  it("never applies issues from this workspace's same-numbered PR to a foreign binding", async () => {
    await seedSession(SESSION_A);
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    await upsertSessionPr(prPath, {
      number: 42,
      url: 'https://github.com/other-org/other-repo/pull/42',
      state: 'merged',
    });
    fetchGitHubPullRequestIssuesMock.mockResolvedValue(
      prIssues([[42, [closingIssue(7)]]]),
    );

    // The repository cannot resolve a foreign binding, so the lookup
    // converges it with an empty snapshot instead of re-querying it every
    // sweep forever.
    // 日本語
    // このリポジトリでは他所のバインドを解決できないので、問い合わせは毎回の巡回で永遠に再問い合わせする
    // 代わりに、空のスナップショットで収束させる。
    expect(await refreshWorkspaceSessionPrStates(runtime)).toEqual({
      scanned: 1,
      updated: 1,
    });
    expect((await readSessionPrs(prPath))?.[0]?.issues).toEqual([]);

    fetchGitHubPullRequestIssuesMock.mockClear();
    expect(await refreshWorkspaceSessionPrStates(runtime)).toEqual({
      scanned: 1,
      updated: 0,
    });
    expect(fetchGitHubPullRequestIssuesMock).not.toHaveBeenCalled();
    expect(fetchGitHubPullRequestsMock).not.toHaveBeenCalled();
  });

  it('converges a merged binding the lookup resolves to nothing', async () => {
    // Another repository's merged PR whose number this repository does not
    // have at all: the lookup succeeds with an empty result, and the
    // binding must leave the sweep on that success instead of being
    // re-queried every five minutes.
    // 日本語
    // このリポジトリにはその番号自体が存在しない、他リポジトリの merged PR: 問い合わせは空の結果で成功し、
    // バインドは 5 分ごとに再問い合わせされるのではなく、その成功をもって巡回対象から外れなければならない。
    await seedSession(SESSION_A);
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    await upsertSessionPr(prPath, {
      number: 424242,
      url: 'https://github.com/other-org/other-repo/pull/424242',
      state: 'merged',
    });

    expect(await refreshWorkspaceSessionPrStates(runtime)).toEqual({
      scanned: 1,
      updated: 1,
    });
    expect((await readSessionPrs(prPath))?.[0]?.issues).toEqual([]);
    expect(fetchGitHubPullRequestsMock).not.toHaveBeenCalled();
    expect(fetchGitHubPullRequestIssuesMock).toHaveBeenCalledTimes(1);

    fetchGitHubPullRequestIssuesMock.mockClear();
    expect(await refreshWorkspaceSessionPrStates(runtime)).toEqual({
      scanned: 1,
      updated: 0,
    });
    expect(fetchGitHubPullRequestIssuesMock).not.toHaveBeenCalled();
  });

  it('keeps a foreign open binding out of the issue lookup', async () => {
    // The list query names this workspace's repository; an open binding to
    // another repository can never resolve here and must not cost the
    // lookup every sweep (the Aone branch filters the same way).
    // 日本語
    // 一覧クエリはこのワークスペースのリポジトリを指す。他リポジトリへの open バインドはここでは決して
    // 解決できないので、巡回ごとに問い合わせのコストを払わせてはならない（Aone 側の分岐も同じように除外する）。
    await seedSession(SESSION_A);
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    await upsertSessionPr(prPath, {
      number: 42,
      url: 'https://github.com/other-org/other-repo/pull/42',
      state: 'open',
    });
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(42, 'open')],
    });

    for (const round of [1, 2]) {
      expect(await refreshWorkspaceSessionPrStates(runtime)).toEqual({
        scanned: 1,
        updated: 0,
      });
      expect(fetchGitHubPullRequestsMock).toHaveBeenCalledTimes(round);
      expect(fetchGitHubPullRequestIssuesMock).not.toHaveBeenCalled();
    }
    expect((await readSessionPrs(prPath))?.[0]).toMatchObject({
      state: 'open',
    });
    expect((await readSessionPrs(prPath))?.[0]?.issues).toBeUndefined();
  });

  // 【補足】gh CLI 自体が使えない（cli_unavailable）など「構造的に問い合わせ不可能」な応答なら、
  // merged バインドは空スナップショットでローカルに収束し、以後は問い合わせしない。
  it('converges merged bindings locally when the lookup is structurally impossible', async () => {
    await seedSession(SESSION_A);
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    await upsertSessionPr(prPath, {
      number: 42,
      url: 'https://github.com/o/r/pull/42',
      state: 'merged',
    });
    fetchGitHubPullRequestIssuesMock.mockResolvedValue({
      kind: 'cli_unavailable',
    });

    expect(await refreshWorkspaceSessionPrStates(runtime)).toEqual({
      scanned: 1,
      updated: 1,
    });
    expect((await readSessionPrs(prPath))?.[0]?.issues).toEqual([]);

    fetchGitHubPullRequestIssuesMock.mockClear();
    expect(await refreshWorkspaceSessionPrStates(runtime)).toEqual({
      scanned: 1,
      updated: 0,
    });
    expect(fetchGitHubPullRequestIssuesMock).not.toHaveBeenCalled();
  });

  // 【補足】not_a_repo / repo_unresolved も同様に恒久的な失敗として扱い、収束させることを 2 パターンで確認する。
  it('converges merged bindings when the cwd is not a git repository or gh has no usable remote', async () => {
    for (const kind of ['not_a_repo', 'repo_unresolved'] as const) {
      const sessionId = kind === 'not_a_repo' ? SESSION_A : SESSION_B;
      await seedSession(sessionId);
      const prPath = sessionService.getPrSessionPathForArchiveState(
        sessionId,
        'active',
      );
      await upsertSessionPr(prPath, {
        number: kind === 'not_a_repo' ? 42 : 43,
        url: `https://github.com/o/r/pull/${kind === 'not_a_repo' ? 42 : 43}`,
        state: 'merged',
      });
      fetchGitHubPullRequestIssuesMock.mockClear();
      fetchGitHubPullRequestIssuesMock.mockResolvedValue({ kind });

      expect(await refreshWorkspaceSessionPrStates(runtime)).toEqual({
        scanned: kind === 'not_a_repo' ? 1 : 2,
        updated: 1,
      });
      expect((await readSessionPrs(prPath))?.[0]?.issues).toEqual([]);

      fetchGitHubPullRequestIssuesMock.mockClear();
      expect(await refreshWorkspaceSessionPrStates(runtime)).toEqual({
        scanned: kind === 'not_a_repo' ? 1 : 2,
        updated: 0,
      });
      expect(fetchGitHubPullRequestIssuesMock).not.toHaveBeenCalled();
    }
  });

  it('applies fetched issues to bindings spelled with non-canonical urls', async () => {
    // The bind path accepts any http(s) url: `/files`, `www.`, `http:`,
    // `.diff`, `.patch` all name the same PR and must receive its issues,
    // not a false empty snapshot (which would be permanent for a merged
    // binding).
    // 日本語
    // バインド経路は任意の http(s) URL を受け付ける: `/files`、`www.`、`http:`、`.diff`、`.patch` はいずれも
    // 同じ PR を指すので、その Issue を受け取らなければならず、誤った空スナップショットになってはならない
    // （merged バインドではそれが永続化してしまう）。
    await seedSession(SESSION_A);
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    const spellings: Array<[number, string]> = [
      [42, 'http://www.github.com/O/R/pull/42/files'],
      [43, 'https://github.com/o/r/pull/43.diff'],
      [44, 'https://github.com/o/r/pull/44.patch'],
    ];
    for (const [number, url] of spellings) {
      await upsertSessionPr(prPath, { number, url, state: 'merged' });
    }
    fetchGitHubPullRequestIssuesMock.mockResolvedValue(
      prIssues(spellings.map(([number]) => [number, [closingIssue(number)]])),
    );

    expect(await refreshWorkspaceSessionPrStates(runtime)).toEqual({
      scanned: 1,
      updated: 3,
    });
    const persisted = await readSessionPrs(prPath);
    for (const [number, url] of spellings) {
      expect(persisted?.find((entry) => entry.number === number)).toMatchObject(
        { url, issues: [closingIssue(number)] },
      );
    }
  });

  it('refreshes the state of a non-canonically spelled binding during a lookup outage', async () => {
    // The list query reports the canonical url; the write must still ride
    // the entry's own spelling or the sidecar's canonical gate drops it and
    // the badge stays open for as long as the lookup keeps failing.
    // 日本語
    // 一覧クエリは正規化された URL を報告する。書き込みはエントリ自身の表記に沿って行わなければならない。
    // さもないとサイドカーの正規化ゲートがそれを捨て、問い合わせが失敗し続ける限りバッジは open のままになる。
    await seedSession(SESSION_A);
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    const url = 'http://www.github.com/O/R/pull/42/files';
    await upsertSessionPr(prPath, { number: 42, url, state: 'open' });
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(42, 'merged')],
    });
    fetchGitHubPullRequestIssuesMock.mockResolvedValue({
      kind: 'failed',
      message: 'HTTP 502',
      gitRoot: workspaceCwd,
    });

    expect(await refreshWorkspaceSessionPrStates(runtime)).toEqual({
      scanned: 1,
      updated: 1,
    });
    expect((await readSessionPrs(prPath))?.[0]).toMatchObject({
      url,
      state: 'merged',
    });
    expect((await readSessionPrs(prPath))?.[0]?.issues).toBeUndefined();
  });

  it('converges a merged foreign binding during a lookup outage', async () => {
    // The list query (run for the open local binding) names the
    // repository; the merged foreign binding can never resolve here, so it
    // converges even while the lookup itself is failing.
    // 日本語
    // （ローカルの open バインドのために実行される）一覧クエリがリポジトリを特定する。merged の他所バインドは
    // ここでは決して解決できないので、問い合わせ自体が失敗している間でも収束する。
    await seedSession(SESSION_A);
    const prPathA = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    await upsertSessionPr(prPathA, {
      number: 42,
      url: 'https://github.com/other-org/other-repo/pull/42',
      state: 'merged',
    });
    await seedSession(SESSION_B);
    const prPathB = sessionService.getPrSessionPathForArchiveState(
      SESSION_B,
      'active',
    );
    await upsertSessionPr(prPathB, {
      number: 43,
      url: 'https://github.com/o/r/pull/43',
      state: 'open',
    });
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(43, 'open')],
    });
    fetchGitHubPullRequestIssuesMock.mockResolvedValue({
      kind: 'failed',
      message: 'HTTP 502',
      gitRoot: workspaceCwd,
    });

    expect(await refreshWorkspaceSessionPrStates(runtime)).toEqual({
      scanned: 2,
      updated: 1,
    });
    expect(fetchGitHubPullRequestIssuesMock).toHaveBeenCalledWith(
      workspaceCwd,
      { GH_TOKEN: 'x' },
      [43],
    );
    expect((await readSessionPrs(prPathA))?.[0]?.issues).toEqual([]);
    expect((await readSessionPrs(prPathB))?.[0]?.issues).toBeUndefined();
  });

  it('keeps retrying a merged binding after a transient lookup failure', async () => {
    // A 5xx or rate limit says nothing about the PR's references; an
    // empty snapshot here would permanently record "fetched, none".
    // 日本語
    // 5xx やレート制限は PR の参照について何も語らない。ここで空のスナップショットを書くと「取得済み・該当なし」
    // と永続的に記録してしまう。
    // 【補足】一時的失敗（failed）では issues を未設定（undefined）のまま残し、次回も再試行することを 2 回の巡回で確認する。
    await seedSession(SESSION_A);
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    await upsertSessionPr(prPath, {
      number: 42,
      url: 'https://github.com/o/r/pull/42',
      state: 'merged',
    });
    fetchGitHubPullRequestIssuesMock.mockResolvedValue({
      kind: 'failed',
      message: 'HTTP 502',
      gitRoot: workspaceCwd,
    });

    for (const round of [1, 2]) {
      expect(await refreshWorkspaceSessionPrStates(runtime)).toEqual({
        scanned: 1,
        updated: 0,
      });
      expect(fetchGitHubPullRequestIssuesMock).toHaveBeenCalledTimes(round);
    }
    expect((await readSessionPrs(prPath))?.[0]?.issues).toBeUndefined();
  });

  it('runs the list query for a mixed workspace', async () => {
    // One legacy merged binding (issue catch-up only) next to one open
    // binding: the open one still needs its state refreshed.
    // 日本語
    // 旧形式の merged バインド 1 件（Issue の追いつき更新のみ必要）と open バインド 1 件が並ぶ場合:
    // open の方は依然として状態の更新が必要なので、一覧クエリを実行する。
    await seedSession(SESSION_A);
    const prPathA = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    await upsertSessionPr(prPathA, {
      number: 42,
      url: 'https://github.com/o/r/pull/42',
      state: 'merged',
    });
    await seedSession(SESSION_B);
    const prPathB = sessionService.getPrSessionPathForArchiveState(
      SESSION_B,
      'active',
    );
    await upsertSessionPr(prPathB, {
      number: 43,
      url: 'https://github.com/o/r/pull/43',
      state: 'open',
    });
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(43, 'merged')],
    });

    expect(await refreshWorkspaceSessionPrStates(runtime)).toEqual({
      scanned: 2,
      updated: 2,
    });
    expect(fetchGitHubPullRequestsMock).toHaveBeenCalledTimes(1);
    expect((await readSessionPrs(prPathB))?.[0]?.state).toBe('merged');
    expect((await readSessionPrs(prPathA))?.[0]?.issues).toEqual([]);
  });

  it('never runs the issue lookup once the generation closes between the two queries', async () => {
    const prPath = await seedOpenBinding(SESSION_A);
    const guard = attachGuard(runtime);
    fetchGitHubPullRequestsMock.mockImplementation(async () => {
      // A trust/env replacement lands while the list query is in flight.
      // 一覧クエリの実行中に信頼／環境変数の入れ替えが起きる（以後の Issue 問い合わせは実行されてはならない）。
      guard.close();
      return { kind: 'ok', pullRequests: [pr(42, 'merged')] };
    });

    await expect(
      refreshWorkspaceSessionPrStates(runtime),
    ).rejects.toBeInstanceOf(WorkspaceGenerationClosedError);

    expect(fetchGitHubPullRequestIssuesMock).not.toHaveBeenCalled();
    expect((await readSessionPrs(prPath))?.[0]?.state).toBe('open');
    expect(markSessionCatalogChanged).not.toHaveBeenCalled();
  });

  // 【補足】次の 2 ケースは「一覧クエリ」と「Issue 問い合わせ」が互いに独立して失敗できることを確認する
  // （片方が失敗しても、もう片方の結果は反映される）。
  it('still snapshots issues when the list query fails', async () => {
    const prPath = await seedOpenBinding(SESSION_A);
    fetchGitHubPullRequestsMock.mockResolvedValue({ kind: 'cli_unavailable' });
    fetchGitHubPullRequestIssuesMock.mockResolvedValue(
      prIssues([[42, [closingIssue(7)]]]),
    );

    expect(await refreshWorkspaceSessionPrStates(runtime)).toEqual({
      scanned: 1,
      updated: 1,
    });
    expect((await readSessionPrs(prPath))?.[0]).toMatchObject({
      state: 'open',
      issues: [closingIssue(7)],
    });
  });

  it('still refreshes states when the issue lookup fails', async () => {
    const prPath = await seedOpenBinding(SESSION_A);
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(42, 'merged')],
    });
    fetchGitHubPullRequestIssuesMock.mockResolvedValue({
      kind: 'failed',
      message: 'HTTP 502',
      gitRoot: workspaceCwd,
    });

    expect(await refreshWorkspaceSessionPrStates(runtime)).toEqual({
      scanned: 1,
      updated: 1,
    });
    expect((await readSessionPrs(prPath))?.[0]).toMatchObject({
      state: 'merged',
    });
    expect((await readSessionPrs(prPath))?.[0]?.issues).toBeUndefined();
  });

  // 【補足】closed は終端ではない（再オープンされ得る）ので、gh が open と返せば open に戻す。
  it('tracks a reopened closed PR back to open', async () => {
    await seedSession(SESSION_A);
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    await upsertSessionPr(prPath, {
      number: 42,
      url: 'https://github.com/o/r/pull/42',
      state: 'closed',
    });
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(42, 'open')],
    });

    const result = await refreshWorkspaceSessionPrStates(runtime);

    expect(result).toEqual({ scanned: 1, updated: 1 });
    expect((await readSessionPrs(prPath))?.[0]?.state).toBe('open');
  });

  // 【補足】gh が使えない場合も例外を投げずに（巡回タイマーを止めずに）何も更新しないことを確認する。
  it('swallows gh failures and updates nothing', async () => {
    await seedSession(SESSION_A);
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    await upsertSessionPr(prPath, {
      number: 42,
      url: 'https://github.com/o/r/pull/42',
      state: 'open',
    });
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'cli_unavailable',
    });

    const result = await refreshWorkspaceSessionPrStates(runtime);

    expect(result).toEqual({ scanned: 1, updated: 0 });
    expect((await readSessionPrs(prPath))?.[0]?.state).toBe('open');
  });

  // 【補足】セッションを作ってからトランスクリプトを chats/archive/ へ移し、アーカイブ済みセッションを再現する。
  async function seedArchivedSession(sessionId: string): Promise<void> {
    await seedSession(sessionId);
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

  it('refreshes a sidecar written before the session flushed a transcript', async () => {
    // No transcript: the bind route persists the sidecar before the first
    // flush, and the sweep must still discover it.
    // 日本語
    // トランスクリプトなし: バインド route は最初のフラッシュ（トランスクリプトの書き出し）より前にサイドカーを
    // 永続化するので、巡回はそれでも見つけ出さなければならない。
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    await upsertSessionPr(prPath, {
      number: 42,
      url: 'https://github.com/o/r/pull/42',
      state: 'open',
    });
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(42, 'merged')],
    });

    const result = await refreshWorkspaceSessionPrStates(runtime);

    expect(result).toEqual({ scanned: 1, updated: 1 });
    expect((await readSessionPrs(prPath))?.[0]?.state).toBe('merged');
  });

  // 【補足】未確定のセッションが複数あっても gh 一覧はワークスペースごとに 1 回だけ（API コスト削減）。
  it('updates every pending session with one gh call per workspace', async () => {
    await seedSession(SESSION_A);
    const prPathA = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    await upsertSessionPr(prPathA, {
      number: 42,
      url: 'https://github.com/o/r/pull/42',
      state: 'open',
    });
    await seedSession(SESSION_B);
    const prPathB = sessionService.getPrSessionPathForArchiveState(
      SESSION_B,
      'active',
    );
    await upsertSessionPr(prPathB, {
      number: 43,
      url: 'https://github.com/o/r/pull/43',
      state: 'closed',
    });
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(42, 'merged'), pr(43, 'merged')],
    });

    const result = await refreshWorkspaceSessionPrStates(runtime);

    expect(result).toEqual({ scanned: 2, updated: 2 });
    expect(fetchGitHubPullRequestsMock).toHaveBeenCalledTimes(1);
    expect(fetchGitHubPullRequestsMock).toHaveBeenCalledWith(
      workspaceCwd,
      { GH_TOKEN: 'x' },
      { state: 'all', limit: 500, slim: true },
    );
    expect((await readSessionPrs(prPathA))?.[0]?.state).toBe('merged');
    expect((await readSessionPrs(prPathB))?.[0]?.state).toBe('merged');
  });

  // 【補足】chats ディレクトリを読み取り専用（0o555）にしてアクティブ側のサイドカー書き込みを失敗させても、
  // アーカイブ側（chats/archive/）のセッションの更新は続行されることを確認する。パーミッションビットが
  // 効かない環境（Windows や root 実行）ではスキップする。
  it.skipIf(!arePermissionBitsEnforced())(
    'keeps sweeping archived sessions when a sidecar write fails',
    async () => {
      await seedSession(SESSION_A);
      const prPathA = sessionService.getPrSessionPathForArchiveState(
        SESSION_A,
        'active',
      );
      await upsertSessionPr(prPathA, {
        number: 42,
        url: 'https://github.com/o/r/pull/42',
        state: 'open',
      });
      await seedArchivedSession(SESSION_B);
      const prPathB = sessionService.getPrSessionPathForArchiveState(
        SESSION_B,
        'archived',
      );
      await upsertSessionPr(prPathB, {
        number: 43,
        url: 'https://github.com/o/r/pull/43',
        state: 'open',
      });
      fetchGitHubPullRequestsMock.mockResolvedValue({
        kind: 'ok',
        pullRequests: [pr(42, 'merged'), pr(43, 'merged')],
      });

      const chatsDir = path.join(
        new Storage(workspaceCwd).getProjectDir(),
        'chats',
      );
      await fsp.chmod(chatsDir, 0o555);
      try {
        const result = await refreshWorkspaceSessionPrStates(runtime);

        expect(result).toEqual({ scanned: 2, updated: 1 });
        expect((await readSessionPrs(prPathA))?.[0]?.state).toBe('open');
        expect((await readSessionPrs(prPathB))?.[0]?.state).toBe('merged');
      } finally {
        await fsp.chmod(chatsDir, 0o755);
      }
    },
  );

  // 【補足】gh 一覧（最大 500 件）に載っていない番号は「不明」として扱い、何も書き換えない。
  it('does not write back open for bindings missing from the gh page', async () => {
    await seedSession(SESSION_A);
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    await upsertSessionPr(prPath, {
      number: 999,
      url: 'https://github.com/o/r/pull/999',
      state: 'open',
    });
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(42, 'merged')],
    });

    const result = await refreshWorkspaceSessionPrStates(runtime);

    expect(result).toEqual({ scanned: 1, updated: 0 });
    expect((await readSessionPrs(prPath))?.[0]?.state).toBe('open');
  });

  it('keeps a closed binding closed when its number is missing from the gh page', async () => {
    // The sibling case seeds 'open', so a regression defaulting gh-absent
    // numbers to 'open' would rewrite nothing and survive it; a 'closed'
    // seed turns red under the same mutation.
    // 日本語
    // 兄弟ケースは 'open' で用意するので、gh に無い番号を既定で 'open' にしてしまう退行があっても何も
    // 書き換わらず見逃される。'closed' で用意すれば、同じ変更（ミューテーション）で失敗する。
    await seedSession(SESSION_A);
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    await upsertSessionPr(prPath, {
      number: 999,
      url: 'https://github.com/o/r/pull/999',
      state: 'closed',
    });
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(42, 'merged')],
    });

    const result = await refreshWorkspaceSessionPrStates(runtime);

    expect(result).toEqual({ scanned: 1, updated: 0 });
    expect((await readSessionPrs(prPath))?.[0]?.state).toBe('closed');
  });

  it('treats a draft PR as open for the state snapshot', async () => {
    // The sidecar snapshot has no 'draft' variant, and isValidSessionPr
    // rejects it — a persisted 'draft' would hide the session's bindings.
    // Seeded 'closed' so the normalization is an observable rewrite.
    // 日本語
    // サイドカーのスナップショットには 'draft' という値がなく、isValidSessionPr はそれを不正として弾く —
    // 'draft' が永続化されるとセッションのバインドが見えなくなってしまう。正規化が観測可能な書き換えになるよう
    // 'closed' で用意しておく。
    await seedSession(SESSION_A);
    const prPath = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    await upsertSessionPr(prPath, {
      number: 44,
      url: 'https://github.com/o/r/pull/44',
      state: 'closed',
    });
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(44, 'draft')],
    });

    const result = await refreshWorkspaceSessionPrStates(runtime);

    expect(result).toEqual({ scanned: 1, updated: 1 });
    expect((await readSessionPrs(prPath))?.[0]?.state).toBe('open');
  });

  it('keeps sweeping when a sidecar is corrupt or unreadable', async () => {
    await seedSession(SESSION_A);
    const prPathA = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    await upsertSessionPr(prPathA, {
      number: 42,
      url: 'https://github.com/o/r/pull/42',
      state: 'open',
    });
    // Invalid JSON makes readSessionPrs return null...
    // 不正な JSON だと readSessionPrs は null を返す…
    await seedSession(SESSION_B);
    const prPathB = sessionService.getPrSessionPathForArchiveState(
      SESSION_B,
      'active',
    );
    await fsp.writeFile(prPathB, '{invalid', 'utf8');
    // ...and a directory at the path makes it throw (EISDIR). Neither may
    // abort the sweep for the healthy sessions that follow.
    // 日本語
    // …そしてパスにディレクトリがあると例外（EISDIR）を投げる。どちらも、後に続く正常なセッションの巡回を
    // 中断させてはならない。
    await seedSession(SESSION_C);
    const prPathC = sessionService.getPrSessionPathForArchiveState(
      SESSION_C,
      'active',
    );
    await fsp.mkdir(prPathC, { recursive: true });
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(42, 'merged')],
    });

    const result = await refreshWorkspaceSessionPrStates(runtime);

    expect(result).toEqual({ scanned: 1, updated: 1 });
    expect((await readSessionPrs(prPathA))?.[0]?.state).toBe('merged');
    expect(await fsp.readFile(prPathB, 'utf8')).toBe('{invalid');
  });

  it('keeps sweeping when a transcript head has no string cwd', async () => {
    await seedSession(SESSION_A);
    const prPathA = sessionService.getPrSessionPathForArchiveState(
      SESSION_A,
      'active',
    );
    await upsertSessionPr(prPathA, {
      number: 42,
      url: 'https://github.com/o/r/pull/42',
      state: 'open',
    });
    // A head that parses as an object but carries no string cwd is
    // inconclusive; it must not abort the whole workspace's sweep.
    // 日本語
    // オブジェクトとしてはパースできるが文字列の cwd を持たない先頭行は判定不能であり、ワークスペース全体の
    // 巡回を中断させてはならない。
    const chatsDir = path.join(
      new Storage(workspaceCwd).getProjectDir(),
      'chats',
    );
    await fsp.writeFile(
      path.join(chatsDir, `${SESSION_B}.jsonl`),
      `${JSON.stringify({})}\n`,
      'utf8',
    );
    const prPathB = sessionService.getPrSessionPathForArchiveState(
      SESSION_B,
      'active',
    );
    await upsertSessionPr(prPathB, {
      number: 43,
      url: 'https://github.com/o/r/pull/43',
      state: 'open',
    });
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(42, 'merged'), pr(43, 'merged')],
    });

    const result = await refreshWorkspaceSessionPrStates(runtime);

    expect(result).toEqual({ scanned: 2, updated: 2 });
    expect((await readSessionPrs(prPathA))?.[0]?.state).toBe('merged');
    expect((await readSessionPrs(prPathB))?.[0]?.state).toBe('merged');
  });

  it('does not rewrite sidecars owned by a colliding project', async () => {
    // sanitizeCwd maps every non-alphanumeric to '-', so `my-app` and
    // `my.app` share one chats dir; the sweep must stay on its own side of
    // the collision.
    // 日本語
    // sanitizeCwd は英数字以外をすべて '-' に置き換えるので、`my-app` と `my.app` は 1 つの chats
    // ディレクトリを共有してしまう。巡回は衝突の自分側だけにとどまらなければならない。
    // 【補足】所属判定はトランスクリプト先頭行の cwd で行うため、他プロジェクト（cwdA）のセッションは
    // runtimeB の巡回で走査対象にならない（scanned: 0）。
    const parent = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-collide-'),
    );
    try {
      const cwdA = path.join(parent, 'my-app');
      const cwdB = path.join(parent, 'my.app');
      await fsp.mkdir(cwdA, { recursive: true });
      await fsp.mkdir(cwdB, { recursive: true });
      const runtimeA = {
        workspaceId: 'collide-a',
        workspaceCwd: cwdA,
        sessionRuntimeBaseDir: runtimeDir,
        primary: true,
        trusted: true,
        env: { mode: 'parent-process', overlayKeys: [] },
      } as unknown as WorkspaceRuntime;
      const runtimeB = {
        ...runtimeA,
        workspaceId: 'collide-b',
        workspaceCwd: cwdB,
      } as unknown as WorkspaceRuntime;
      const serviceA = createWorkspaceRuntimeSessionService(runtimeA);
      const chatsDir = path.join(new Storage(cwdA).getProjectDir(), 'chats');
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
          cwd: cwdA,
        })}\n`,
        'utf8',
      );
      const prPathA = serviceA.getPrSessionPathForArchiveState(
        SESSION_A,
        'active',
      );
      await upsertSessionPr(prPathA, {
        number: 42,
        url: 'https://github.com/o/r/pull/42',
        state: 'open',
      });
      fetchGitHubPullRequestsMock.mockResolvedValue({
        kind: 'ok',
        pullRequests: [pr(42, 'merged')],
      });

      const result = await refreshWorkspaceSessionPrStates(runtimeB);

      expect(result).toEqual({ scanned: 0, updated: 0 });
      expect(fetchGitHubPullRequestsMock).not.toHaveBeenCalled();
      expect((await readSessionPrs(prPathA))?.[0]?.state).toBe('open');
    } finally {
      await fsp.rm(parent, { recursive: true, force: true });
    }
  });

  it('refreshes a pre-flush sidecar despite a cwd collision (accepted fail-open)', async () => {
    // Same collision as above, but the foreign session has no transcript
    // yet: the belongs-check is inconclusive and deliberately fails open so
    // pre-flush bindings stay refreshable. Harm is bounded — only `state`
    // is rewritten, and the owner's flush reasserts its own project.
    // 日本語
    // 上と同じ衝突だが、他所のセッションにはまだトランスクリプトがない: 所属判定は決着がつかず、フラッシュ前の
    // バインドを更新可能に保つため意図的にフェイルオープン（判定不能時は許可）にしている。影響は限定的 —
    // 書き換えるのは `state` だけで、所有者側のフラッシュが自分のプロジェクトを改めて確定させる。
    const parent = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-collide-open-'),
    );
    try {
      const cwdA = path.join(parent, 'my-app');
      const cwdB = path.join(parent, 'my.app');
      await fsp.mkdir(cwdA, { recursive: true });
      await fsp.mkdir(cwdB, { recursive: true });
      const runtimeB = {
        workspaceId: 'collide-b',
        workspaceCwd: cwdB,
        sessionRuntimeBaseDir: runtimeDir,
        primary: true,
        trusted: true,
        env: { mode: 'parent-process', overlayKeys: [] },
        bridge: { markSessionCatalogChanged: vi.fn() },
      } as unknown as WorkspaceRuntime;
      const serviceA = createWorkspaceRuntimeSessionService({
        ...runtimeB,
        workspaceId: 'collide-a',
        workspaceCwd: cwdA,
      } as unknown as WorkspaceRuntime);
      const prPathA = serviceA.getPrSessionPathForArchiveState(
        SESSION_A,
        'active',
      );
      await upsertSessionPr(prPathA, {
        number: 42,
        url: 'https://github.com/o/r/pull/42',
        state: 'open',
      });
      fetchGitHubPullRequestsMock.mockResolvedValue({
        kind: 'ok',
        pullRequests: [pr(42, 'merged')],
      });

      const result = await refreshWorkspaceSessionPrStates(runtimeB);

      expect(result).toEqual({ scanned: 1, updated: 1 });
      expect((await readSessionPrs(prPathA))?.[0]?.state).toBe('merged');
    } finally {
      await fsp.rm(parent, { recursive: true, force: true });
    }
  });

  // 【補足】PR ウォッチ有効時（prWatch オプションあり）、gh 一覧で得た各 PR の状態をウォッチファイル
  // （pr-watch-store.ts が管理する PR ごとの JSON）に記録する「一覧由来の書き込み」を検証する。
  // 戻り値の listedKeys（'host/repo#number' 形式）はタイマーが次の tick の観測に引き継ぐ。
  describe('PR watch listing write', () => {
    const identity42 = {
      host: 'github.com',
      repo: 'o/r',
      number: 42,
    } as const;

    const allowedHosts = new Set(['github.com']);

    // 【補足】session_source=agent-host のシステムレコードを追記し、カタログ（セッション一覧）には表示されない
    // 隠しセッションを作る。withWatchDir() は一時ウォッチディレクトリを作って後片付けまで行うヘルパー、
    // seedBinding() は SESSION_A に指定番号（既定 42）の open バインドを作るヘルパー。
    async function seedHiddenCatalogSession(sessionId: string): Promise<void> {
      await seedSession(sessionId);
      const chatsDir = path.join(
        new Storage(workspaceCwd).getProjectDir(),
        'chats',
      );
      await fsp.appendFile(
        path.join(chatsDir, `${sessionId}.jsonl`),
        `${JSON.stringify({
          uuid: `${sessionId}-source`,
          parentUuid: `${sessionId}-user-1`,
          sessionId,
          timestamp: '2026-08-01T00:00:01.000Z',
          type: 'system',
          subtype: 'session_source',
          systemPayload: { sourceType: 'agent-host' },
          cwd: workspaceCwd,
        })}\n`,
        'utf8',
      );
    }

    async function withWatchDir(
      run: (watchDir: string) => Promise<void>,
    ): Promise<void> {
      const watchDir = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'pr-watch-listing-'),
      );
      try {
        await run(watchDir);
      } finally {
        await removeTempTree(watchDir);
      }
    }

    async function seedBinding(...numbers: number[]): Promise<void> {
      await seedSession(SESSION_A);
      const prPath = sessionService.getPrSessionPathForArchiveState(
        SESSION_A,
        'active',
      );
      for (const number of numbers.length > 0 ? numbers : [42]) {
        await upsertSessionPr(prPath, {
          number,
          url: `https://github.com/o/r/pull/${number}`,
          state: 'open',
        });
      }
    }

    it('records each listed state and returns the keys it covered', async () => {
      await seedBinding(42, 43, 44);
      const watchDir = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'pr-watch-listing-'),
      );
      fetchGitHubPullRequestsMock.mockResolvedValue({
        kind: 'ok',
        pullRequests: [
          pr(42, 'closed'),
          { ...pr(43, 'open'), state: 'draft' },
          pr(44, 'merged'),
        ],
      });
      try {
        const result = await refreshWorkspaceSessionPrStates(
          runtime,
          undefined,
          {
            prWatch: { watchDir, locks: new PathMutexRegistry(), allowedHosts },
            now: () => Date.parse('2026-11-10T00:00:00.000Z'),
          },
        );

        expect(result.listedKeys).toEqual(
          new Set([
            'github.com/o/r#42',
            'github.com/o/r#43',
            'github.com/o/r#44',
          ]),
        );
        const closed = readPrWatchStateSync(watchDir, identity42);
        expect(closed.kind).toBe('state');
        if (closed.kind !== 'state') throw new Error('unreachable');
        expect(closed.state.state).toBe('closed');
        expect(closed.state.observedAt).toBe('2026-11-10T00:00:00.000Z');
        // A draft is still open in the watch snapshot.
        // ドラフトもウォッチのスナップショットでは open として扱う。
        const draft = readPrWatchStateSync(watchDir, {
          ...identity42,
          number: 43,
        });
        expect(draft.kind === 'state' && draft.state.state).toBe('open');
        const merged = readPrWatchStateSync(watchDir, {
          ...identity42,
          number: 44,
        });
        expect(merged.kind === 'state' && merged.state.state).toBe('merged');
      } finally {
        await removeTempTree(watchDir);
      }
    });

    it('preserves an existing watch file rather than replacing it', async () => {
      await seedBinding();
      const watchDir = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'pr-watch-listing-'),
      );
      writePrWatchStateSync(watchDir, identity42, {
        pr: identity42,
        state: 'open',
        headSha: 'b'.repeat(40),
        delivered: ['ci_failure@old'],
        pending: [
          {
            type: 'ci_failure',
            key: 'ci_failure@queued',
            summary: 'CI failed',
            detectedAt: '2026-11-09T00:00:00.000Z',
          },
        ],
      });
      fetchGitHubPullRequestsMock.mockResolvedValue({
        kind: 'ok',
        pullRequests: [pr(42, 'closed')],
      });
      try {
        await refreshWorkspaceSessionPrStates(runtime, undefined, {
          prWatch: { watchDir, locks: new PathMutexRegistry(), allowedHosts },
        });
        const after = readPrWatchStateSync(watchDir, identity42);
        expect(after.kind).toBe('state');
        if (after.kind !== 'state') throw new Error('unreachable');
        expect(after.state.state).toBe('closed');
        // The listing observes state only; the view's own fields survive.
        // 一覧は状態だけを観測する。view が書いた独自フィールド（headSha、delivered）は残る。
        expect(after.state.headSha).toBe('b'.repeat(40));
        expect(after.state.delivered).toEqual(['ci_failure@old']);
        // The undelivered queue survives, and the closure the listing just
        // observed is appended to it — the listing is an observer, so it must
        // fire the state_change the now-skipped view would have fired.
        // 日本語
        // 未配信のキューは残り、一覧が今観測したクローズがそこに追加される — 一覧も観測者なので、
        // （一覧で済んだため）省略された view が本来発火していたはずの state_change を発火しなければならない。
        expect(after.state.pending).toEqual([
          {
            type: 'ci_failure',
            key: 'ci_failure@queued',
            summary: 'CI failed',
            detectedAt: '2026-11-09T00:00:00.000Z',
          },
          expect.objectContaining({
            type: 'state_change',
            summary: 'PR closed',
          }),
        ]);
      } finally {
        await removeTempTree(watchDir);
      }
    });

    it('writes nothing while another daemon holds the owner record', async () => {
      await seedBinding();
      const watchDir = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'pr-watch-listing-'),
      );
      // A record this machine cannot verify — a foreign PID namespace — blocks
      // the claim outright. A foreign pid alone would not: the claim only
      // treats a record as live when its process token matches, so a stale
      // pid with our own token is swept rather than honoured.
      // 日本語
      // このマシンでは検証できない記録 — 別の PID 名前空間のもの — は所有権の取得を即座に阻む。他所の pid
      // だけでは阻まない: 取得処理はプロセストークンが一致する場合にのみ記録を生存中とみなすので、自分の
      // トークンを持つ古い pid は尊重されず掃除される。
      // 【補足】ウォッチディレクトリは複数のデーモンで共有され得るため、所有者記録（owner record）を持つ
      // デーモンだけが書き込める。
      const record = buildPrWatchOwnerRecord();
      await fsp.writeFile(
        prWatchOwnerPath(watchDir),
        JSON.stringify({ ...record, pidNs: (record.pidNs ?? 0) + 1 }),
        'utf8',
      );
      fetchGitHubPullRequestsMock.mockResolvedValue({
        kind: 'ok',
        pullRequests: [pr(42, 'closed')],
      });
      try {
        const result = await refreshWorkspaceSessionPrStates(
          runtime,
          undefined,
          {
            prWatch: { watchDir, locks: new PathMutexRegistry(), allowedHosts },
          },
        );
        // The keys are still reported: they describe what the listing saw,
        // not what this daemon was allowed to write.
        // 日本語
        // キーはそれでも報告される: キーは一覧が何を見たかを表すもので、このデーモンが何を書けたかではない。
        expect(result.listedKeys).toEqual(new Set(['github.com/o/r#42']));
        expect(readPrWatchStateSync(watchDir, identity42).kind).toBe('absent');
      } finally {
        await removeTempTree(watchDir);
      }
    });

    it('takes the per-PR lock before writing', async () => {
      await seedBinding();
      const watchDir = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'pr-watch-listing-lock-'),
      );
      const locks = new PathMutexRegistry();
      let openGate: () => void = () => {};
      const gate = new Promise<void>((resolve) => {
        openGate = resolve;
      });
      let holding = false;
      // Hold the lock the observation takes — the watch file path, not the
      // logical key. Holding the key would let a write that locks the key
      // proceed and this case would pass while serializing with nothing.
      // 日本語
      // 観測処理が取るロック — 論理キーではなくウォッチファイルのパス — を保持する。キーの方を保持すると、
      // キーでロックする書き込みは先に進めてしまい、何とも直列化されていないのにこのケースが合格してしまう。
      // 【補足】PathMutexRegistry はパス単位の非同期ミューテックス。gate（手動で resolve する Promise）を
      // 開くまでロックを握り続け、その間は一覧由来の書き込みが待たされることを確認する。
      const held = locks.runExclusive(
        prWatchFilePath(watchDir, identity42),
        async () => {
          holding = true;
          await gate;
        },
      );
      // Wait on the condition, not on a turn budget: the refresh does real
      // filesystem work before it reaches the lock, so any fixed number of
      // event-loop turns is a machine-speed verdict. A bare promise wait would
      // hang instead of reddening when the lock is never taken at all.
      // 日本語
      // イベントループの回数ではなく条件で待つ: 更新処理はロックに到達する前に実際のファイルシステム操作を
      // 行うので、固定回数のイベントループ待ちはマシン速度に依存した判定になる。素の Promise 待ちだと、
      // ロックが一度も取られない場合に失敗せずハングしてしまう。
      await vi.waitFor(() => expect(holding).toBe(true), { timeout: 15_000 });
      fetchGitHubPullRequestsMock.mockResolvedValue({
        kind: 'ok',
        pullRequests: [pr(42, 'closed')],
      });
      let pending: Promise<unknown> | undefined;
      try {
        // Record the lock attempt itself, so the assertion is about a lock that
        // was actually taken rather than one that has not been reached yet.
        // 日本語
        // ロックの取得試行そのものを記録し、アサーションが「まだ到達していないロック」ではなく
        // 「実際に取りに行ったロック」についてのものになるようにする。
        const attempts: string[] = [];
        const real = locks.runExclusive.bind(locks);
        locks.runExclusive = <T>(
          key: string,
          fn: () => Promise<T>,
          signal?: AbortSignal,
        ): Promise<T> => {
          attempts.push(key);
          return real(key, fn, signal);
        };
        pending = refreshWorkspaceSessionPrStates(runtime, undefined, {
          prWatch: { watchDir, locks, allowedHosts },
        });
        await vi.waitFor(() => expect(attempts).toHaveLength(1), {
          timeout: 15_000,
        });
        // The identity is the watch file path, not the logical key.
        // ロックの識別子は論理キーではなくウォッチファイルのパス。
        expect(attempts).toEqual([prWatchFilePath(watchDir, identity42)]);
        // The lock is held by someone else, so the write must still be waiting.
        // ロックは他者が保持しているので、書き込みはまだ待機中でなければならない。
        expect(readPrWatchStateSync(watchDir, identity42).kind).toBe('absent');
        openGate();
        await held;
        await pending;
        expect(readPrWatchStateSync(watchDir, identity42).kind).toBe('state');
      } finally {
        openGate();
        await held;
        // Settle the refresh before removing the tree: otherwise it writes into
        // a fixture that is already being torn down and removeTempTree throws
        // ENOTEMPTY, masking whatever the case actually asserted.
        // 日本語
        // ツリーを削除する前に更新処理を完了させる: さもないと後片付け中のフィクスチャに書き込み、
        // removeTempTree が ENOTEMPTY を投げて、このケースが本来検証した内容を覆い隠してしまう。
        await pending?.catch(() => {});
        await removeTempTree(watchDir);
      }
    });

    it('logs and re-initialises an invalid watch file', async () => {
      await seedBinding();
      const watchDir = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'pr-watch-listing-invalid-'),
      );
      await fsp.writeFile(
        prWatchFilePath(watchDir, identity42),
        'not json at all',
        'utf8',
      );
      const logged: string[] = [];
      fetchGitHubPullRequestsMock.mockResolvedValue({
        kind: 'ok',
        pullRequests: [pr(42, 'closed')],
      });
      try {
        await refreshWorkspaceSessionPrStates(runtime, undefined, {
          prWatch: {
            watchDir,
            locks: new PathMutexRegistry(),
            allowedHosts,
            log: (m) => logged.push(m),
          },
        });
        const after = readPrWatchStateSync(watchDir, identity42);
        expect(after.kind).toBe('state');
        if (after.kind !== 'state') throw new Error('unreachable');
        expect(after.state.state).toBe('closed');
        // A lost baseline must not be silent on this path either.
        // 基準状態の喪失は、この経路でも黙って起きてはならない（ログに残す）。
        expect(logged.some((m) => m.includes('invalid watch file'))).toBe(true);
      } finally {
        await removeTempTree(watchDir);
      }
    });

    it('does not create a watch file for a listed PR with no binding', async () => {
      await seedBinding(42);
      const watchDir = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'pr-watch-listing-unbound-'),
      );
      fetchGitHubPullRequestsMock.mockResolvedValue({
        kind: 'ok',
        pullRequests: [pr(42, 'closed'), pr(43, 'closed')],
      });
      try {
        const result = await refreshWorkspaceSessionPrStates(
          runtime,
          undefined,
          {
            prWatch: { watchDir, locks: new PathMutexRegistry(), allowedHosts },
          },
        );
        // The key is still reported — it describes what the listing covered.
        // キーはそれでも報告される — 一覧が何を対象にしたかを表すため。
        expect(result.listedKeys).toEqual(
          new Set(['github.com/o/r#42', 'github.com/o/r#43']),
        );
        expect(readPrWatchStateSync(watchDir, identity42).kind).toBe('state');
        // But the unbound one gets no file: the drain deletes unbound files on
        // a complete scan, so writing it would churn every tick.
        // 日本語
        // ただしバインドのない方にはファイルを作らない: ドレインは完全な走査の際にバインドのないファイルを
        // 削除するので、書いてしまうと tick ごとに作成と削除を繰り返すことになる。
        expect(
          readPrWatchStateSync(watchDir, { ...identity42, number: 43 }).kind,
        ).toBe('absent');
      } finally {
        await removeTempTree(watchDir);
      }
    });

    it('does not create a watch file for a PR bound only to an archived session', async () => {
      await seedBinding(42);
      await seedArchivedSession(SESSION_B);
      await upsertSessionPr(
        sessionService.getPrSessionPathForArchiveState(SESSION_B, 'archived'),
        {
          number: 43,
          url: 'https://github.com/o/r/pull/43',
          state: 'open',
        },
      );
      const watchDir = await fsp.mkdtemp(
        path.join(os.tmpdir(), 'pr-watch-listing-archived-'),
      );
      fetchGitHubPullRequestsMock.mockResolvedValue({
        kind: 'ok',
        pullRequests: [pr(42, 'closed'), pr(43, 'closed')],
      });
      try {
        const result = await refreshWorkspaceSessionPrStates(
          runtime,
          undefined,
          {
            prWatch: { watchDir, locks: new PathMutexRegistry(), allowedHosts },
          },
        );
        expect(result.listedKeys).toEqual(
          new Set(['github.com/o/r#42', 'github.com/o/r#43']),
        );
        expect(readPrWatchStateSync(watchDir, identity42).kind).toBe('state');
        // The binder scan the observation and drain share excludes archived
        // sessions, so this PR is unbound to them despite having a sidecar.
        // 日本語
        // 観測とドレインが共有するバインド走査はアーカイブ済みセッションを除外するので、この PR はサイドカーが
        // あってもバインドなし扱いになる（よってウォッチファイルは作らない）。
        expect(
          readPrWatchStateSync(watchDir, { ...identity42, number: 43 }).kind,
        ).toBe('absent');
      } finally {
        await removeTempTree(watchDir);
      }
    });

    it('fires the state_change the skipped view would have fired', async () => {
      await seedBinding();
      await withWatchDir(async (watchDir) => {
        writePrWatchStateSync(watchDir, identity42, {
          pr: identity42,
          state: 'open',
          headSha: 'c'.repeat(40),
          checks: 'passing',
        });
        fetchGitHubPullRequestsMock.mockResolvedValue({
          kind: 'ok',
          pullRequests: [pr(42, 'merged')],
        });
        await refreshWorkspaceSessionPrStates(runtime, undefined, {
          prWatch: {
            watchDir,
            locks: new PathMutexRegistry(),
            allowedHosts,
          },
          now: () => Date.parse('2026-11-10T00:00:00.000Z'),
        });
        const after = readPrWatchStateSync(watchDir, identity42);
        expect(after.kind).toBe('state');
        if (after.kind !== 'state') throw new Error('unreachable');
        expect(after.state.state).toBe('merged');
        // The view is the only other producer of transitions and the write
        // above makes the observation skip it, so without this entry the merge
        // would never be delivered.
        // 日本語
        // 状態遷移を生成するもう一方は view だけであり、上の書き込みによって観測はその view を省略する。
        // したがってこのエントリがなければ、マージは決して配信されない。
        expect(after.state.pending).toEqual([
          {
            type: 'state_change',
            key: expect.stringContaining('state_change'),
            summary: 'PR merged',
            detectedAt: '2026-11-10T00:00:00.000Z',
          },
        ]);
      });
    });

    it('records no state_change the operator did not subscribe', async () => {
      // The mirror of the case above, and the only witness that the filter
      // reaches the SECOND producer. The listing write is a producer in its
      // own right: a filter applied at the view path alone would still queue
      // this state_change and deliver it to an operator who subscribed only
      // head_change. The state write itself is not filtered — only the
      // transition it implies.
      // 日本語
      // 上のケースの裏返しで、フィルタが「2 つ目の」生成元にまで届いていることの唯一の証拠。一覧由来の書き込みは
      // それ自体が生成元である: フィルタを view 経路だけにかけると、この state_change はキューに入り、
      // head_change しか購読していない運用者に配信されてしまう。状態の書き込み自体はフィルタされない —
      // フィルタされるのは、それが意味する状態遷移だけ。
      await seedBinding();
      await withWatchDir(async (watchDir) => {
        writePrWatchStateSync(watchDir, identity42, {
          pr: identity42,
          state: 'open',
          headSha: 'c'.repeat(40),
          checks: 'passing',
        });
        fetchGitHubPullRequestsMock.mockResolvedValue({
          kind: 'ok',
          pullRequests: [pr(42, 'merged')],
        });
        await refreshWorkspaceSessionPrStates(runtime, undefined, {
          prWatch: {
            watchDir,
            locks: new PathMutexRegistry(),
            allowedHosts,
            events: new Set(['head_change']),
          },
          now: () => Date.parse('2026-11-10T00:00:00.000Z'),
        });
        const after = readPrWatchStateSync(watchDir, identity42);
        expect(after.kind).toBe('state');
        if (after.kind !== 'state') throw new Error('unreachable');
        expect(after.state.state).toBe('merged');
        expect(after.state.pending).toBeUndefined();
      });
    });

    it('prefers the per-host subscription over the global set', async () => {
      // The alias path passes no global set; the listing must use the same
      // per-host one as the observation, or the second producer would queue a
      // transition the first one filtered.
      // 日本語
      // エイリアス経路はグローバルな集合を渡さない。一覧は観測と同じホスト別の集合を使わなければならない。
      // さもないと、1 つ目の生成元がフィルタした遷移を 2 つ目の生成元がキューに入れてしまう。
      await seedBinding();
      await withWatchDir(async (watchDir) => {
        writePrWatchStateSync(watchDir, identity42, {
          pr: identity42,
          state: 'open',
          headSha: 'c'.repeat(40),
          checks: 'passing',
        });
        fetchGitHubPullRequestsMock.mockResolvedValue({
          kind: 'ok',
          pullRequests: [pr(42, 'merged')],
        });
        await refreshWorkspaceSessionPrStates(runtime, undefined, {
          prWatch: {
            watchDir,
            locks: new PathMutexRegistry(),
            allowedHosts,
            events: new Set(['state_change']),
            eventsForHost: () => new Set(['head_change']),
          },
          now: () => Date.parse('2026-11-10T00:00:00.000Z'),
        });
        const after = readPrWatchStateSync(watchDir, identity42);
        expect(after.kind).toBe('state');
        if (after.kind !== 'state') throw new Error('unreachable');
        expect(after.state.state).toBe('merged');
        expect(after.state.pending).toBeUndefined();
      });
    });

    it('writes no baseline for a host the per-host subscription does not cover', async () => {
      // Advancing a baseline for an unwatched PR would hide the first
      // transition after the operator subscribes that host.
      // 日本語
      // ウォッチ対象外の PR の基準状態（baseline）を進めてしまうと、運用者がそのホストを購読した後の最初の
      // 状態遷移が見えなくなってしまう。
      await seedBinding();
      await withWatchDir(async (watchDir) => {
        fetchGitHubPullRequestsMock.mockResolvedValue({
          kind: 'ok',
          pullRequests: [pr(42, 'merged')],
        });
        await refreshWorkspaceSessionPrStates(runtime, undefined, {
          prWatch: {
            watchDir,
            locks: new PathMutexRegistry(),
            allowedHosts,
            eventsForHost: () => new Set(),
          },
          now: () => Date.parse('2026-11-10T00:00:00.000Z'),
        });
        expect(readPrWatchStateSync(watchDir, identity42).kind).toBe('absent');
      });
    });

    it('initialises silently when the watch file has no head baseline', async () => {
      await seedBinding();
      await withWatchDir(async (watchDir) => {
        // A slim file: state and observedAt only, exactly what a previous
        // listing write leaves. The view path initialises silently on it too.
        // 日本語
        // 最小限のファイル: state と observedAt だけで、以前の一覧由来の書き込みが残すものと全く同じ。
        // view 経路もこれに対しては黙って（通知を出さずに）初期化する。
        writePrWatchStateSync(watchDir, identity42, {
          pr: identity42,
          state: 'open',
          observedAt: '2026-11-09T00:00:00.000Z',
        });
        fetchGitHubPullRequestsMock.mockResolvedValue({
          kind: 'ok',
          pullRequests: [pr(42, 'closed')],
        });
        await refreshWorkspaceSessionPrStates(runtime, undefined, {
          prWatch: {
            watchDir,
            locks: new PathMutexRegistry(),
            allowedHosts,
          },
        });
        const after = readPrWatchStateSync(watchDir, identity42);
        expect(after.kind).toBe('state');
        if (after.kind !== 'state') throw new Error('unreachable');
        expect(after.state.state).toBe('closed');
        expect(after.state.pending).toBeUndefined();
      });
    });

    // 【補足】記録済みの状態と同じ（closed → closed）なら遷移ではないので pending に何も積まない（重複通知の防止）。
    it('does not fire again for a PR already recorded as closed', async () => {
      await seedBinding();
      await withWatchDir(async (watchDir) => {
        writePrWatchStateSync(watchDir, identity42, {
          pr: identity42,
          state: 'closed',
          headSha: 'c'.repeat(40),
          checks: 'passing',
        });
        fetchGitHubPullRequestsMock.mockResolvedValue({
          kind: 'ok',
          pullRequests: [pr(42, 'closed')],
        });
        await refreshWorkspaceSessionPrStates(runtime, undefined, {
          prWatch: {
            watchDir,
            locks: new PathMutexRegistry(),
            allowedHosts,
          },
        });
        const after = readPrWatchStateSync(watchDir, identity42);
        expect(after.kind).toBe('state');
        if (after.kind !== 'state') throw new Error('unreachable');
        expect(after.state.pending).toBeUndefined();
      });
    });

    it('does not write for a PR bound only to a hidden-catalog session', async () => {
      await seedHiddenCatalogSession(SESSION_B);
      await upsertSessionPr(
        sessionService.getPrSessionPathForArchiveState(SESSION_B, 'active'),
        {
          number: 47,
          url: 'https://github.com/o/r/pull/47',
          state: 'open',
        },
      );
      await withWatchDir(async (watchDir) => {
        fetchGitHubPullRequestsMock.mockResolvedValue({
          kind: 'ok',
          pullRequests: [pr(47, 'closed')],
        });
        const result = await refreshWorkspaceSessionPrStates(
          runtime,
          undefined,
          {
            prWatch: {
              watchDir,
              locks: new PathMutexRegistry(),
              allowedHosts,
            },
          },
        );
        expect(result.listedKeys).toEqual(new Set(['github.com/o/r#47']));
        // The shared scan drops hidden-catalog sessions, so the drain would
        // delete this file on every complete scan.
        // 日本語
        // 共有の走査は隠しカタログのセッションを除外するので、書いてしまうとドレインが完全な走査のたびに
        // このファイルを削除することになる。
        expect(
          readPrWatchStateSync(watchDir, { ...identity42, number: 47 }).kind,
        ).toBe('absent');
      });
    });

    it('does not write for a host outside the allowed set', async () => {
      await seedBinding();
      await withWatchDir(async (watchDir) => {
        fetchGitHubPullRequestsMock.mockResolvedValue({
          kind: 'ok',
          pullRequests: [pr(42, 'closed')],
        });
        const result = await refreshWorkspaceSessionPrStates(
          runtime,
          undefined,
          {
            prWatch: {
              watchDir,
              locks: new PathMutexRegistry(),
              allowedHosts: new Set(['github.example.com']),
            },
          },
        );
        // The key is still reported; only the write is gated. The drain
        // delivers pending with no host check, so writing here would deliver
        // an event for a host the observation refuses to view.
        // 日本語
        // キーはそれでも報告され、ゲートされるのは書き込みだけ。ドレインはホスト検査なしで pending を配信する
        // ので、ここで書いてしまうと、観測が view を拒否するホストのイベントを配信してしまう。
        expect(result.listedKeys).toEqual(new Set(['github.com/o/r#42']));
        expect(readPrWatchStateSync(watchDir, identity42).kind).toBe('absent');
      });
    });

    it.skipIf(!arePermissionBitsEnforced())(
      'does not overwrite a watch file it could not read',
      async () => {
        await seedBinding();
        await withWatchDir(async (watchDir) => {
          const filePath = prWatchFilePath(watchDir, identity42);
          await fsp.writeFile(filePath, '{"pr":{}}', 'utf8');
          await fsp.chmod(filePath, 0o000);
          fetchGitHubPullRequestsMock.mockResolvedValue({
            kind: 'ok',
            pullRequests: [pr(42, 'closed')],
          });
          try {
            await refreshWorkspaceSessionPrStates(runtime, undefined, {
              prWatch: {
                watchDir,
                locks: new PathMutexRegistry(),
                allowedHosts,
              },
            });
            // Still unreadable: the write goes through temp-file-and-rename,
            // which succeeds over an unreadable target, so without the
            // fail-closed return this file would have been replaced.
            // 日本語
            // 依然として読めないまま: 書き込みは「一時ファイルに書いてリネーム」方式で、読めない対象の上にも
            // 成功してしまうので、フェイルクローズ（読めなければ書かずに戻る）の return がなければこのファイルは
            // 置き換えられていた。
            expect(readPrWatchStateSync(watchDir, identity42).kind).toBe(
              'error',
            );
          } finally {
            await fsp.chmod(filePath, 0o600);
          }
        });
      },
    );

    it('logs when the listing write evicts an undelivered transition', async () => {
      await seedBinding();
      await withWatchDir(async (watchDir) => {
        const full = Array.from({ length: PR_WATCH_PENDING_CAP }, (_, i) => ({
          type: 'ci_failure' as const,
          key: `ci_failure@queued-${i}`,
          summary: 'CI failed',
          detectedAt: '2026-11-09T00:00:00.000Z',
        }));
        writePrWatchStateSync(watchDir, identity42, {
          pr: identity42,
          state: 'open',
          headSha: 'c'.repeat(40),
          checks: 'passing',
          pending: full,
        });
        const logged: string[] = [];
        fetchGitHubPullRequestsMock.mockResolvedValue({
          kind: 'ok',
          pullRequests: [pr(42, 'closed')],
        });
        await refreshWorkspaceSessionPrStates(runtime, undefined, {
          prWatch: {
            watchDir,
            locks: new PathMutexRegistry(),
            allowedHosts,
            log: (m) => logged.push(m),
          },
        });
        const after = readPrWatchStateSync(watchDir, identity42);
        expect(after.kind).toBe('state');
        if (after.kind !== 'state') throw new Error('unreachable');
        expect(after.state.pending).toHaveLength(PR_WATCH_PENDING_CAP);
        // The oldest entry was evicted, so the diagnostic must say so — the
        // view path logs the same overflow.
        // 日本語
        // 最も古いエントリが追い出されたので、診断ログはそれを伝えなければならない — view 経路も同じ
        // あふれをログに出す。
        // 【補足】pending は上限 PR_WATCH_PENDING_CAP の FIFO キュー。満杯で 1 件追加すると先頭（queued-0）が消える。
        expect(after.state.pending?.[0]?.key).toBe('ci_failure@queued-1');
        expect(logged.some((m) => m.includes('pending overflow'))).toBe(true);
      });
    });

    // 【補足】prWatch オプションを渡さない（ウォッチ無効）場合、戻り値に listedKeys が一切含まれないことを確認する。
    it('leaves the result shape untouched without the watch seam', async () => {
      await seedBinding();
      fetchGitHubPullRequestsMock.mockResolvedValue({
        kind: 'ok',
        pullRequests: [pr(42, 'closed')],
      });
      const result = await refreshWorkspaceSessionPrStates(runtime);
      expect(result).toEqual({ scanned: 1, updated: 1 });
      expect('listedKeys' in result).toBe(false);
    });
  });
});

// The timer cases chain real-clock vi.waitFor budgets (the rotation case
// declares waits plus up to 40 interval advances interleaved with real
// timer pauses for the refresh tail's real fs) and the Aone ones spawn the
// real-git origin probe; the 15s off-ECS default would let the runner decide
// the outcome before those waits on a contended host. vi.waitFor measures
// real time even under vi.useFakeTimers(), so the fake clock does not renew
// it. The waits are derived; the ceiling's fast arm is left undefined so it
// inherits whatever the lane grants (15s off-ECS, or the autofix gate's
// --testTimeout=60000) instead of outranking it with a lower per-file figure
// (R4-1); a saturated host gets 120s of headroom for the nightly load.
//
// 日本語
// タイマーのケースは実時間の vi.waitFor の予算を連鎖させ（回転のケースは、待機に加えて最大 40 回の間隔進行を、
// 更新処理後半の実ファイル操作のための実タイマーの一時停止と交互に行う）、Aone のケースは実際の git による
// origin プローブを起動する。ECS 外の既定 15 秒では、高負荷ホストでそれらの待機が終わる前にランナーが
// 結果を決めてしまう。vi.waitFor は vi.useFakeTimers() 下でも実時間を測るので、フェイクの時計で延長されることは
// ない。待機時間は導出値。上限の高速側は undefined のままにして、レーンが与える値（ECS 外なら 15 秒、自動修正
// ゲートなら --testTimeout=60000）をそのまま継承させ、ファイル単位の低い値で上書きしないようにする（R4-1）。
// 高負荷ホストには夜間の負荷に備えて 120 秒の余裕を与える。
const TIMER_CEILING_MS = isSlowTestHost() ? 120_000 : undefined;
// 【補足】定期タイマー startSessionPrRefreshTimer() の検証。WorkspaceRegistry（複数ワークスペースの登録簿）に
// 信頼済み／未信頼のランタイムを登録し、vi.useFakeTimers() で時間を進めて tick を発火させる。
// 戻り値のハンドル（dispose / stopWatch / drainNow）と、PR ウォッチの観測・配信ドレインの連携も扱う。
describe('startSessionPrRefreshTimer', { timeout: TIMER_CEILING_MS }, () => {
  let baseDir: string;
  let trustedCwd: string;
  let untrustedCwd: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    baseDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'qwen-pr-timer-base-'));
    trustedCwd = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-timer-trusted-'),
    );
    untrustedCwd = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-timer-untrusted-'),
    );
    process.env['QWEN_RUNTIME_DIR'] = baseDir;
  });

  afterEach(async () => {
    vi.useRealTimers();
    delete process.env['QWEN_RUNTIME_DIR'];
    for (const dir of [baseDir, trustedCwd, untrustedCwd]) {
      await removeTempTree(dir);
    }
  });

  // 【補足】タイマー用の最小限の WorkspaceRuntime を作る。primary は既定で trusted と同じ値になる
  // （TypeScript のデフォルト引数は前の引数を参照できる）。seedPendingBinding() はトランスクリプトと
  // open の PR バインドを作り、サイドカーのパスを返す。
  function timerRuntime(
    workspaceId: string,
    workspaceCwd: string,
    trusted: boolean,
    primary: boolean = trusted,
  ): WorkspaceRuntime {
    return {
      workspaceId,
      workspaceCwd,
      sessionRuntimeBaseDir: baseDir,
      primary,
      trusted,
      env: { mode: 'parent-process', overlayKeys: [] },
      bridge: { markSessionCatalogChanged: vi.fn() },
    } as unknown as WorkspaceRuntime;
  }

  async function seedPendingBinding(
    runtime: WorkspaceRuntime,
    sessionId: string,
    prNumber = 42,
  ): Promise<string> {
    const service = createWorkspaceRuntimeSessionService(runtime);
    const chatsDir = path.join(
      new Storage(runtime.workspaceCwd).getProjectDir(),
      'chats',
    );
    await fsp.mkdir(chatsDir, { recursive: true });
    await fsp.writeFile(
      path.join(chatsDir, `${sessionId}.jsonl`),
      `${JSON.stringify({
        uuid: `${sessionId}-user-1`,
        parentUuid: null,
        sessionId,
        timestamp: '2026-08-01T00:00:00.000Z',
        type: 'user',
        message: { role: 'user', parts: [{ text: 'hello' }] },
        cwd: runtime.workspaceCwd,
      })}\n`,
      'utf8',
    );
    const prPath = service.getPrSessionPathForArchiveState(sessionId, 'active');
    await upsertSessionPr(prPath, {
      number: prNumber,
      url: `https://github.com/o/r/pull/${prNumber}`,
      state: 'open',
    });
    return prPath;
  }

  it('returns undefined when disabled via QWEN_SESSION_PR_REFRESH_MINUTES=0', () => {
    const registry = createWorkspaceRegistry([
      timerRuntime('trusted', trustedCwd, true),
    ]);

    expect(
      startSessionPrRefreshTimer({
        workspaceRegistry: registry,
        env: { QWEN_SESSION_PR_REFRESH_MINUTES: '0' },
      }),
    ).toBeUndefined();
  });

  it('drainNow keeps watch files the single-workspace scan cannot see', async () => {
    const trustedRuntime = timerRuntime('trusted', trustedCwd, true);
    const registry = createWorkspaceRegistry([trustedRuntime]);
    await seedPendingBinding(trustedRuntime, SESSION_A, 42);
    const watchDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-watch-drain-now-'),
    );
    // A watch file with no binder in this scan. A targeted drain scans one
    // workspace, so every other workspace's bindings are absent from the rows:
    // declaring the coverage complete would delete this file as unbound.
    // 日本語
    // この走査ではバインド元のないウォッチファイル。対象を絞ったドレインは 1 つのワークスペースしか走査しない
    // ので、他のワークスペースのバインドはすべて行（rows）から欠けている: 網羅が完全だと宣言してしまうと、この
    // ファイルをバインドなしとして削除してしまう。
    // 【補足】drainNow() はセッション復元直後に呼ばれる即時ドレイン。getPrDrainDeps はドレインの依存一式
    // （走査、セッション起床、プロンプト受け入れなど）で、ここでは全て偽物を返す。
    const orphan = { host: 'github.com', repo: 'other/repo', number: 99 };
    writePrWatchStateSync(watchDir, orphan, {
      pr: orphan,
      state: 'open',
      headSha: 'a'.repeat(40),
      checks: 'passing',
    });
    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: {},
      observationEnabled: true,
      getPrDrainDeps: () => ({
        watchDir,
        locks: new PathMutexRegistry(),
        scanBindings: async () => ({
          bindings: [
            {
              sessionId: SESSION_A,
              workspaceCwd: trustedCwd,
              prs: [{ number: 42, url: 'https://github.com/o/r/pull/42' }],
            },
          ],
          partial: false,
        }),
        resolveRuntime: () => trustedRuntime,
        isSessionLive: () => false,
        wakeSession: async () => ({ kind: 'unavailable' as const }),
        admitPrompt: async () => ({ deduplicated: false }),
        readPushedHeads: async () => undefined,
      }),
    });
    try {
      await handle?.drainNow(trustedCwd);
      expect(readPrWatchStateSync(watchDir, orphan).kind).toBe('state');
    } finally {
      handle?.dispose();
      await removeTempTree(watchDir);
    }
  });

  it('drainNow delivers nothing when no drain deps are provisioned', async () => {
    const trustedRuntime = timerRuntime('trusted', trustedCwd, true);
    const registry = createWorkspaceRegistry([trustedRuntime]);
    await seedPendingBinding(trustedRuntime, SESSION_A, 42);
    // The drain's watch directory has exactly one source — drainDeps.watchDir,
    // reached only after the deps gate — so a fixture cannot place a file where
    // a deps-less drain would look. Pin the effects instead, the way the tick's
    // sibling case does: no owner claim and no watch-file write. A drainNow
    // that fell back to a default directory and delivered a previous owner's
    // entry would have to claim and write, and this would redden.
    // 日本語
    // ドレインのウォッチディレクトリの出どころはただ 1 つ — deps ゲートを通過した後にだけ到達する
    // drainDeps.watchDir — なので、deps なしのドレインが見に行く場所にフィクスチャでファイルを置くことは
    // できない。代わりに、tick 側の兄弟ケースと同じく副作用を固定する: 所有権の取得なし、ウォッチファイルの
    // 書き込みなし。既定のディレクトリにフォールバックして前の所有者のエントリを配信するような drainNow は、
    // 所有権を取得し書き込まねばならないので、このテストが失敗する。
    const getPrDrainDeps = vi.fn(() => undefined);
    const store = await import('./pr-watch-store.js');
    const claim = vi.spyOn(store, 'claimPrWatchOwnershipSync');
    const write = vi.spyOn(store, 'writePrWatchStateSync');
    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: {},
      getPrDrainDeps,
    });
    try {
      await handle?.drainNow(trustedCwd);
      expect(getPrDrainDeps).toHaveBeenCalled();
      expect(claim).not.toHaveBeenCalled();
      expect(write).not.toHaveBeenCalled();
    } finally {
      handle?.dispose();
      claim.mockRestore();
      write.mockRestore();
    }
  });

  it('drainNow skips an untrusted non-primary workspace', async () => {
    // The tick only watches trusted-or-primary workspaces. An on-demand drain
    // must apply the same filter: the ledger runs git in the checkout, and an
    // untrusted non-primary is never observed in the first place.
    // 日本語
    // tick は信頼済みまたはプライマリのワークスペースしかウォッチしない。オンデマンドのドレインも同じフィルタを
    // 適用しなければならない: 台帳（ledger）はチェックアウト内で git を実行するし、未信頼の非プライマリは
    // そもそも観測されない。
    // 【補足】未信頼のリポジトリで git を実行すると、悪意ある git 設定（hooks など）が動き得るためのセキュリティ境界。
    const untrusted = timerRuntime('un', untrustedCwd, false, false);
    const primary = timerRuntime('trusted', trustedCwd, true);
    const registry = createWorkspaceRegistry([primary, untrusted]);
    const scanBindings = vi.fn(async () => ({
      bindings: [],
      partial: false,
    }));
    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: {},
      observationEnabled: true,
      getPrDrainDeps: () => ({
        watchDir: untrustedCwd,
        locks: new PathMutexRegistry(),
        scanBindings,
        resolveRuntime: () => untrusted,
        isSessionLive: () => false,
        wakeSession: async () => ({ kind: 'unavailable' as const }),
        admitPrompt: async () => ({ deduplicated: false }),
        readPushedHeads: async () => undefined,
      }),
    });
    try {
      await handle?.drainNow(untrustedCwd);
      expect(scanBindings).not.toHaveBeenCalled();
    } finally {
      handle?.dispose();
    }
  });

  // 【補足】drain deps が無い場合と、レジストリに登録されていない cwd を指定した場合の両方で、drainNow は何もしない。
  it('drainNow is inert without drain deps or a registered workspace', async () => {
    const trustedRuntime = timerRuntime('trusted', trustedCwd, true);
    const registry = createWorkspaceRegistry([trustedRuntime]);
    const scanBindings = vi.fn(async () => ({
      bindings: [],
      partial: false,
    }));
    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: {},
      observationEnabled: true,
      getPrDrainDeps: () => undefined,
    });
    try {
      await handle?.drainNow(trustedCwd);
      expect(scanBindings).not.toHaveBeenCalled();
      const withDeps = startSessionPrRefreshTimer({
        workspaceRegistry: registry,
        env: {},
        observationEnabled: true,
        getPrDrainDeps: () => ({
          watchDir: trustedCwd,
          locks: new PathMutexRegistry(),
          scanBindings,
          resolveRuntime: () => trustedRuntime,
          isSessionLive: () => false,
          wakeSession: async () => ({ kind: 'unavailable' as const }),
          admitPrompt: async () => ({ deduplicated: false }),
          readPushedHeads: async () => undefined,
        }),
      });
      try {
        await withDeps?.drainNow('/not-registered');
        expect(scanBindings).not.toHaveBeenCalled();
      } finally {
        withDeps?.dispose();
      }
    } finally {
      handle?.dispose();
    }
  });

  it('stopWatch hands back the owner record an on-demand drain claimed', async () => {
    // The first tick is a minute away, so no observation has run and the
    // timer's active watch directory is still unset. The drain claims the
    // owner record regardless, so shutdown must learn about the claim from
    // drainNow: a leaked record reads as "held by a live pid" to a successor,
    // whose entire watch then stays inert until this process dies.
    // 日本語
    // 最初の tick は 1 分先なので、まだ観測は走っておらず、タイマーの有効なウォッチディレクトリも未設定のまま。
    // それでもドレインは所有者記録を取得するので、シャットダウン処理は drainNow からその取得を知らなければ
    // ならない: 漏れた記録は後継のデーモンには「生存中の pid が保持している」と読め、このプロセスが終了するまで
    // 後継のウォッチ全体が動かなくなってしまう。
    const trustedRuntime = timerRuntime('trusted', trustedCwd, true);
    const registry = createWorkspaceRegistry([trustedRuntime]);
    const watchDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-watch-drain-now-stop-'),
    );
    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: {},
      observationEnabled: true,
      getPrDrainDeps: () => ({
        watchDir,
        locks: new PathMutexRegistry(),
        scanBindings: async () => ({ bindings: [], partial: false }),
        resolveRuntime: () => trustedRuntime,
        isSessionLive: () => false,
        wakeSession: async () => ({ kind: 'unavailable' as const }),
        admitPrompt: async () => ({ deduplicated: false }),
        readPushedHeads: async () => undefined,
      }),
    });
    try {
      // No timer advance: the claim has to come from drainNow alone. Proving
      // it exists first keeps the release assertion below from passing just
      // because nothing ever claimed.
      // 日本語
      // タイマーは進めない: 取得は drainNow だけから来なければならない。先に記録が存在することを証明しておけば、
      // 下の解放のアサーションが「そもそも誰も取得しなかった」ために合格してしまうことを防げる。
      await handle?.drainNow(trustedCwd);
      await expect(
        fsp.access(prWatchOwnerPath(watchDir)),
      ).resolves.toBeUndefined();
      await handle?.stopWatch();
      await expect(fsp.access(prWatchOwnerPath(watchDir))).rejects.toThrow();
      // A resume arriving after shutdown must not claim it back — nothing
      // would release that record again.
      // 日本語
      // シャットダウン後に届いた復元（resume）が記録を再取得してはならない — それを再び解放するものが何もない。
      await handle?.drainNow(trustedCwd);
      await expect(fsp.access(prWatchOwnerPath(watchDir))).rejects.toThrow();
    } finally {
      handle?.dispose();
      await removeTempTree(watchDir);
    }
  });

  it('drainNow serves a trusted non-primary workspace', async () => {
    // Every other positive case lets primary default to trusted, so the trusted
    // half of the filter was never exercised on its own. The scan call is the
    // positive evidence that the drain tick actually ran.
    // 日本語
    // 他の肯定ケースはすべて primary を既定で trusted と同じ値にしているので、フィルタの「信頼済み」側だけが
    // 単独で試されたことはなかった。走査の呼び出しが、ドレインの tick が実際に走ったことの肯定的な証拠になる。
    const secondaryCwd = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-watch-secondary-'),
    );
    const primary = timerRuntime('primary', trustedCwd, true);
    const secondary = timerRuntime('secondary', secondaryCwd, true, false);
    const registry = createWorkspaceRegistry([primary, secondary]);
    const watchDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-watch-drain-now-secondary-'),
    );
    const scanBindings = vi.fn(async (_runtime: WorkspaceRuntime) => ({
      bindings: [],
      partial: false,
    }));
    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: {},
      observationEnabled: true,
      getPrDrainDeps: () => ({
        watchDir,
        locks: new PathMutexRegistry(),
        scanBindings,
        resolveRuntime: () => secondary,
        isSessionLive: () => false,
        wakeSession: async () => ({ kind: 'unavailable' as const }),
        admitPrompt: async () => ({ deduplicated: false }),
        readPushedHeads: async () => undefined,
      }),
    });
    try {
      await handle?.drainNow(secondaryCwd);
      // The trusted non-primary workspace is scanned. The drain now scans every
      // watched workspace, so assert this one was reached rather than a count.
      // 日本語
      // 信頼済みの非プライマリのワークスペースが走査される。ドレインは現在ウォッチ対象の全ワークスペースを
      // 走査するので、回数ではなく、このワークスペースに到達したことをアサートする。
      expect(
        scanBindings.mock.calls.some(
          ([runtime]) => runtime.workspaceCwd === secondaryCwd,
        ),
      ).toBe(true);
      await expect(
        fsp.access(prWatchOwnerPath(watchDir)),
      ).resolves.toBeUndefined();
    } finally {
      handle?.dispose();
      await removeTempTree(watchDir);
      await removeTempTree(secondaryCwd);
    }
  });

  it('drainNow clears the resumed session Gone mark only when given its id', async () => {
    // The reset this seam exists for. Without the clear, a session excluded by
    // an earlier archive or worktree loss stays filtered out for the whole
    // rejoin horizon even after the user resumes it.
    // 日本語
    // この差し込み口が存在する理由であるリセット。クリアがなければ、以前のアーカイブやワークツリー消失で
    // 除外されたセッションは、ユーザーが復元した後でも再参加の猶予期間（rejoin horizon）の間ずっと
    // フィルタで除外されたままになる。
    // 【補足】Gone マーク = wakeSession が 'gone'（セッションが存在しない）を返した受信者に付ける印。
    // drainNow(cwd, sessionId) とセッション ID を渡したときだけ、その印が消える。
    const trustedRuntime = timerRuntime('trusted', trustedCwd, true);
    const registry = createWorkspaceRegistry([trustedRuntime]);
    await seedPendingBinding(trustedRuntime, SESSION_A, 42);
    const watchDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-watch-drain-now-gone-'),
    );
    const clock = Date.parse('2026-11-08T00:00:00.000Z');
    const identity = { host: 'github.com', repo: 'o/r', number: 42 };
    writePrWatchStateSync(watchDir, identity, {
      pr: identity,
      observedAt: new Date(clock).toISOString(),
      state: 'open',
      headSha: 'a'.repeat(40),
      checks: 'passing',
      pending: [
        {
          type: 'ci_failure',
          key: 'k-drain-now-gone',
          summary: 'CI failing',
          detectedAt: new Date(clock).toISOString(),
        },
      ],
    });
    let live = false;
    const wakeSession = vi.fn(async () => ({ kind: 'gone' as const }));
    const admitPrompt = vi.fn(async () => ({ deduplicated: false }));
    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: {},
      now: () => clock,
      observationEnabled: true,
      getPrDrainDeps: () => ({
        watchDir,
        locks: new PathMutexRegistry(),
        scanBindings: async () => ({
          bindings: [
            {
              sessionId: SESSION_A,
              workspaceCwd: trustedCwd,
              prs: [{ number: 42, url: 'https://github.com/o/r/pull/42' }],
            },
          ],
          partial: false,
        }),
        resolveRuntime: () => trustedRuntime,
        isSessionLive: () => live,
        wakeSession,
        admitPrompt,
        readPushedHeads: async () => undefined,
        // The drain reads its own `now ?? Date.now`. Without this the fixture's
        // literal detectedAt ages against the real wall clock and the case
        // starts failing seven days after that date.
        // 日本語
        // ドレインは自前の `now ?? Date.now` を読む。これがないとフィクスチャの固定の detectedAt が実際の
        // 壁時計に対して古くなり、その日付の 7 日後からこのケースが失敗し始める。
        now: () => clock,
      }),
    });
    // 【補足】setImmediate を 20 回待って、非同期処理の連鎖（Promise の後続処理）を落ち着かせる簡易な待機。
    const settle = async (): Promise<void> => {
      for (let i = 0; i < 20; i++) {
        await new Promise((resolve) => setImmediate(resolve));
      }
    };
    try {
      // Dormant and the wake reports Gone: the recipient is marked, not admitted.
      // 休止中で、起床処理が Gone を報告する: 受信者には印が付き、プロンプトは受け入れられない。
      await handle?.drainNow(trustedCwd);
      await vi.waitFor(() => expect(wakeSession).toHaveBeenCalledTimes(1));
      await settle();
      expect(admitPrompt).not.toHaveBeenCalled();

      // The session is live again, but a drain that does not name it must still
      // respect the mark. If the mark had never been set this arm would admit,
      // so the pair below is self-proving rather than vacuous.
      // 日本語
      // セッションは再び生存しているが、それを名指ししないドレインは依然として印を尊重しなければならない。
      // 印が一度も付いていなければこの分岐は受け入れてしまうので、下の 2 つの組は空虚ではなく自己証明的になる。
      live = true;
      await handle?.drainNow(trustedCwd);
      await settle();
      expect(admitPrompt).not.toHaveBeenCalled();

      // Naming the restored session clears the mark and delivers.
      // 復元されたセッションを名指しすると印が消え、配信される。
      await handle?.drainNow(trustedCwd, SESSION_A);
      await settle();
      expect(admitPrompt).toHaveBeenCalledTimes(1);
    } finally {
      handle?.dispose();
      await removeTempTree(watchDir);
    }
  });

  it('drainNow keeps a leader in another workspace ahead of a live local binder', async () => {
    // Recipient choice and the persisted delivered ring are global, while
    // coveragePartial gates only delete/drop. Scanning just the resumed
    // workspace would hide the more recent binder, deliver to the local one,
    // and record the key — consuming the transition the leader is owed.
    // 日本語
    // 受信者の選択と永続化される配信済みリング（delivered）はグローバルだが、coveragePartial がゲートするのは
    // 削除／破棄だけ。復元したワークスペースだけを走査すると、より新しいバインド元（リーダー）が隠れ、
    // ローカル側に配信してキーを記録してしまう — リーダーが受け取るべき遷移を消費してしまう。
    // 【補足】リーダー = 同じ PR をバインドするセッションのうち updatedAt が最も新しいもの。
    const cwdA = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-watch-leader-a-'),
    );
    const cwdB = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-watch-leader-b-'),
    );
    const runtimeA = timerRuntime('ws-a', cwdA, true);
    const runtimeB = timerRuntime('ws-b', cwdB, true, false);
    const registry = createWorkspaceRegistry([runtimeA, runtimeB]);
    const watchDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-watch-leader-dir-'),
    );
    const clock = Date.parse('2026-11-08T00:00:00.000Z');
    const identity = { host: 'github.com', repo: 'o/r', number: 42 };
    const key = 'k-leader-other-workspace';
    writePrWatchStateSync(watchDir, identity, {
      pr: identity,
      observedAt: new Date(clock).toISOString(),
      state: 'open',
      headSha: 'a'.repeat(40),
      checks: 'passing',
      pending: [
        {
          type: 'ci_failure',
          key,
          summary: 'CI failing',
          detectedAt: new Date(clock).toISOString(),
        },
      ],
    });
    const prs = [{ number: 42, url: 'https://github.com/o/r/pull/42' }];
    const wakeSession = vi.fn(async () => ({
      kind: 'restored' as const,
      release: async () => {},
    }));
    const admitPrompt = vi.fn(
      async (
        _runtime: WorkspaceRuntime,
        _sessionId: string,
        _text: string,
        _key: string,
      ) => ({ deduplicated: false }),
    );
    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: {},
      now: () => clock,
      observationEnabled: true,
      getPrDrainDeps: () => ({
        watchDir,
        locks: new PathMutexRegistry(),
        scanBindings: async (runtime: WorkspaceRuntime) => ({
          bindings:
            runtime.workspaceCwd === cwdA
              ? [
                  {
                    sessionId: 'S_alt',
                    workspaceCwd: cwdA,
                    updatedAt: new Date(clock - 60_000).toISOString(),
                    prs,
                  },
                ]
              : [
                  {
                    sessionId: 'S_leader',
                    workspaceCwd: cwdB,
                    updatedAt: new Date(clock).toISOString(),
                    prs,
                  },
                ],
          partial: false,
        }),
        resolveRuntime: (cwd: string) => (cwd === cwdA ? runtimeA : runtimeB),
        // The leader is dormant, the local binder is live: only the complete
        // row set keeps the drain from preferring the live one.
        // 日本語
        // リーダーは休止中で、ローカルのバインド元は生存中: 完全な行集合があって初めて、ドレインが生存中の方を
        // 優先しないで済む。
        isSessionLive: (_runtime: WorkspaceRuntime, sessionId: string) =>
          sessionId === 'S_alt',
        wakeSession,
        admitPrompt,
        readPushedHeads: async () => undefined,
        now: () => clock,
      }),
    });
    try {
      await handle?.drainNow(cwdA);
      for (let i = 0; i < 20; i++) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      // The transition goes to the leader, not to the live local binder. With
      // a one-workspace row set the leader is invisible and this admission
      // would name S_alt instead, consuming what the leader is owed.
      // 日本語
      // 遷移は生存中のローカルのバインド元ではなくリーダーへ届く。1 ワークスペース分の行集合だとリーダーが
      // 見えず、この受け入れは代わりに S_alt を指名し、リーダーが受け取るべきものを消費してしまう。
      expect(wakeSession).toHaveBeenCalledWith('S_leader', cwdB);
      expect(admitPrompt).toHaveBeenCalledTimes(1);
      expect(admitPrompt.mock.calls[0]?.[1]).toBe('S_leader');
      const after = readPrWatchStateSync(watchDir, identity);
      expect(after.kind).toBe('state');
      if (after.kind !== 'state') throw new Error('unreachable');
      expect(after.state.delivered ?? []).toContain(key);
    } finally {
      handle?.dispose();
      await removeTempTree(watchDir);
      await removeTempTree(cwdA);
      await removeTempTree(cwdB);
    }
  });

  it('threads the language into the listing write producer', async () => {
    // The listing write is the second summary producer. Pin the hop directly:
    // the timer's watchSeam must carry watchDeps.language into prWatch.language
    // and from there into the detector. A lost hop persists an English
    // state_change while the view producer persists zh, and the drain passes
    // the persisted summary through verbatim.
    // 日本語
    // 一覧由来の書き込みは 2 つ目の要約文の生成元。受け渡しを直接固定する: タイマーの watchSeam は
    // watchDeps.language を prWatch.language へ、そこから検出器（detectPrTransitions）へ運ばなければならない。
    // 受け渡しが途切れると、view 側の生成元が zh（中国語）で保存する一方で英語の state_change が保存され、
    // ドレインは保存された要約をそのまま配信してしまう。
    // 【補足】detectPrTransitions をスパイし、第 6 引数（call[5]）が 'zh' であることを確認する。
    const trustedRuntime = timerRuntime('trusted', trustedCwd, true);
    const registry = createWorkspaceRegistry([trustedRuntime]);
    await seedPendingBinding(trustedRuntime, SESSION_A, 42);
    const watchDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-watch-listing-lang-'),
    );
    const identity = { host: 'github.com', repo: 'o/r', number: 42 };
    const now = () => Date.parse('2026-11-08T00:00:00.000Z');
    writePrWatchStateSync(watchDir, identity, {
      pr: identity,
      state: 'open',
      headSha: 'a'.repeat(40),
      checks: 'passing',
      observedAt: '2026-11-07T00:00:00.000Z',
    });
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(42, 'closed')],
    });
    const observation = await import('./pr-watch-observation.js');
    const detect = vi.spyOn(observation, 'detectPrTransitions');
    vi.useFakeTimers();
    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: {},
      now,
      observationEnabled: true,
      getPrWatchDeps: () => ({
        watchDir,
        locks: new PathMutexRegistry(),
        allowedHosts: new Set(['github.com']),
        language: 'zh' as const,
        viewPullRequest: async (url: string) => ({
          kind: 'ok' as const,
          view: {
            url,
            title: 'PR 42',
            headSha: 'a'.repeat(40),
            state: 'open' as const,
            checks: 'passing' as const,
            failingChecks: [] as string[],
          },
        }),
        now,
      }),
    });
    try {
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(() => {
        expect(detect).toHaveBeenCalled();
      });
      // Each listing-write call carries the language. The filter keeps only
      // the closed-PR observations, which this fixture produces from the
      // listing alone; the view producer is pinned by
      // pr-watch-drain.scenario.test.ts.
      // 日本語
      // 一覧由来の書き込みの各呼び出しは言語を運ぶ。フィルタは closed-PR の観測だけを残す（このフィクスチャでは
      // 一覧のみから生成される）。view 側の生成元は pr-watch-drain.scenario.test.ts で固定している。
      const listingCalls = detect.mock.calls.filter(
        (c) =>
          c[2] !== undefined && (c[2] as { state: string }).state === 'closed',
      );
      expect(listingCalls.length).toBeGreaterThan(0);
      for (const call of listingCalls) {
        expect(call[5]).toBe('zh');
      }
    } finally {
      handle?.dispose();
      detect.mockRestore();
      await removeTempTree(watchDir);
    }
  });

  it('threads the watch log into the listing write seam', async () => {
    const trustedRuntime = timerRuntime('trusted', trustedCwd, true);
    const registry = createWorkspaceRegistry([trustedRuntime]);
    await seedPendingBinding(trustedRuntime, SESSION_A, 42);
    const watchDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-watch-log-seam-'),
    );
    // A directory where the watch file belongs makes every read fail. The
    // observation logs its own wording and skips; only the listing write says
    // "listing write skipped", so asserting that substring cannot be satisfied
    // by the observation's log alone.
    // 日本語
    // ウォッチファイルの場所にディレクトリを置くと、すべての読み込みが失敗する。観測は独自の文言でログを出して
    // スキップする。"listing write skipped" と言うのは一覧由来の書き込みだけなので、その部分文字列の
    // アサーションは観測のログだけでは満たされない（＝ log が一覧側まで受け渡されていることの証拠になる）。
    const identity = { host: 'github.com', repo: 'o/r', number: 42 };
    await fsp.mkdir(prWatchFilePath(watchDir, identity));
    const logged: string[] = [];
    const now = () => Date.parse('2026-11-08T00:00:00.000Z');
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(42, 'closed')],
    });
    vi.useFakeTimers();
    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: {},
      now,
      observationEnabled: true,
      getPrWatchDeps: () => ({
        watchDir,
        locks: new PathMutexRegistry(),
        allowedHosts: new Set(['github.com']),
        viewPullRequest: async (url: string) => ({
          kind: 'ok' as const,
          view: {
            url,
            title: 'PR 42',
            headSha: 'a'.repeat(40),
            state: 'open' as const,
            checks: 'passing' as const,
            failingChecks: [] as string[],
          },
        }),
        now,
        log: (m: string) => logged.push(m),
      }),
    });
    try {
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(() => {
        expect(logged.some((m) => m.includes('listing write skipped'))).toBe(
          true,
        );
      });
    } finally {
      handle?.dispose();
      await removeTempTree(watchDir);
    }
  });

  it('never watches when no PR-watch deps are provisioned', async () => {
    const trustedRuntime = timerRuntime('trusted', trustedCwd, true);
    const registry = createWorkspaceRegistry([trustedRuntime]);
    await seedPendingBinding(trustedRuntime, SESSION_A);
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(42, 'open')],
    });
    const getPrWatchDeps = vi.fn(() => undefined);
    const store = await import('./pr-watch-store.js');
    const claim = vi.spyOn(store, 'claimPrWatchOwnershipSync');
    const write = vi.spyOn(store, 'writePrWatchStateSync');
    vi.useFakeTimers();

    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: {},
      getPrWatchDeps,
    });
    try {
      await vi.advanceTimersByTimeAsync(60_000); // crosses the first-run delay （初回実行の遅延を越える）
      await vi.waitFor(() => {
        expect(fetchGitHubPullRequestsMock).toHaveBeenCalled();
      });
      // Enablement is deps presence: the tick consults the seam, finds it
      // unprovisioned, and does nothing further. Pin each named effect, not
      // just the seam read — a claim or a write would otherwise pass silently.
      // 日本語
      // 有効化は deps の有無で決まる: tick は差し込み口を参照し、未設定と分かればそれ以上何もしない。
      // 差し込み口の読み取りだけでなく、名前の付いた副作用それぞれを固定する — さもないと所有権の取得や
      // 書き込みが黙って通ってしまう。
      expect(getPrWatchDeps).toHaveBeenCalled();
      expect(claim).not.toHaveBeenCalled();
      expect(write).not.toHaveBeenCalled();
    } finally {
      handle?.dispose();
      claim.mockRestore();
      write.mockRestore();
    }
  });

  it('stopWatch reads no watch seam while no watch deps are provisioned', async () => {
    const trustedRuntime = timerRuntime('trusted', trustedCwd, true);
    const registry = createWorkspaceRegistry([trustedRuntime]);
    const getPrWatchDeps = vi.fn(() => undefined);
    const getPrDrainDeps = vi.fn(() => undefined);
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [],
    });
    vi.useFakeTimers();
    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: {},
      getPrWatchDeps,
      getPrDrainDeps,
    });
    try {
      await vi.advanceTimersByTimeAsync(60_000);
      getPrWatchDeps.mockClear();
      getPrDrainDeps.mockClear();
      const store = await import('./pr-watch-store.js');
      const release = vi.spyOn(store, 'releaseOwnedPrWatchSync');
      await handle?.stopWatch();
      // Shutdown must not read a seam the off state never reads, nor even
      // attempt to release an owner record this daemon never claimed.
      // 日本語
      // シャットダウンは、無効状態では決して読まない差し込み口を読んではならず、このデーモンが一度も取得して
      // いない所有者記録の解放を試みることすらしてはならない。
      expect(getPrWatchDeps).not.toHaveBeenCalled();
      expect(getPrDrainDeps).not.toHaveBeenCalled();
      expect(release).not.toHaveBeenCalled();
      release.mockRestore();
    } finally {
      handle?.dispose();
    }
  });

  it('stopWatch stops the refresh timer while no watch deps are provisioned', async () => {
    // The off path's early return calls the same dispose(); pin it by effect.
    // Stop before any tick runs, like 'stops ticking after dispose' — once a
    // sweep is in flight its `running` guard skips later ticks under fake
    // timers, so a post-sweep count would not distinguish armed from stopped.
    // 日本語
    // 無効経路の早期 return は同じ dispose() を呼ぶので、効果で固定する。'stops ticking after dispose' と
    // 同様に、tick が走る前に停止する — 巡回が実行中になると、フェイクタイマー下ではその `running` ガードが
    // 後続の tick をスキップするので、巡回後の回数では「動作中」と「停止済み」を区別できない。
    const trustedRuntime = timerRuntime('trusted', trustedCwd, true);
    const registry = createWorkspaceRegistry([trustedRuntime]);
    await seedPendingBinding(trustedRuntime, SESSION_A);
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(42, 'merged')],
    });
    vi.useFakeTimers();
    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: {},
      getPrWatchDeps: () => undefined,
      getPrDrainDeps: () => undefined,
    });
    try {
      await handle?.stopWatch();
      // Far past the first-run delay and many default intervals: a still-armed
      // timer would have swept long before this point.
      // 日本語
      // 初回実行の遅延も既定の間隔も何回分も大きく越える: タイマーがまだ動いていれば、ずっと前に巡回している。
      await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000);
      expect(fetchGitHubPullRequestsMock).not.toHaveBeenCalled();
    } finally {
      handle?.dispose();
    }
  });

  it('stopWatch releases the owner record after the watch has run', async () => {
    const trustedRuntime = timerRuntime('trusted', trustedCwd, true);
    const registry = createWorkspaceRegistry([trustedRuntime]);
    await seedPendingBinding(trustedRuntime, SESSION_A, 42);
    const watchDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-watch-stop-'),
    );
    const now = () => Date.parse('2026-11-08T00:00:00.000Z');
    const view = vi.fn(async (url: string) => ({
      kind: 'ok' as const,
      view: {
        url,
        title: 'PR 42',
        headSha: 'a'.repeat(40),
        state: 'open' as const,
        checks: 'passing' as const,
        failingChecks: [] as string[],
      },
    }));
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [],
    });
    vi.useFakeTimers();
    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: { QWEN_SESSION_PR_REFRESH_MINUTES: '1' },
      now,
      observationEnabled: true,
      getPrWatchDeps: () => ({
        watchDir,
        locks: new PathMutexRegistry(),
        allowedHosts: new Set(['github.com']),
        viewPullRequest: view,
        now,
      }),
    });
    try {
      await vi.advanceTimersByTimeAsync(60_000);
      // The observation claimed the watch; shutdown must hand it back.
      // 観測がウォッチの所有権を取得した。シャットダウンはそれを返却しなければならない。
      await vi.waitFor(() => {
        expect(
          readPrWatchStateSync(watchDir, {
            host: 'github.com',
            repo: 'o/r',
            number: 42,
          }).kind,
        ).toBe('state');
      });
      await handle?.stopWatch();
      await expect(fsp.access(prWatchOwnerPath(watchDir))).rejects.toThrow();
      // Pin the stop-timer arm by its effect, not its mechanism: three more
      // intervals must produce no further view or listing, and must not
      // re-claim the record this daemon just handed back.
      // 日本語
      // タイマー停止の分岐を仕組みではなく効果で固定する: さらに 3 間隔分進めても view も一覧も増えてはならず、
      // このデーモンが今返却した記録を再取得してもならない。
      const viewsAtStop = view.mock.calls.length;
      const listingsAtStop = fetchGitHubPullRequestsMock.mock.calls.length;
      expect(viewsAtStop).toBeGreaterThan(0);
      await vi.advanceTimersByTimeAsync(3 * 60_000);
      expect(view.mock.calls.length).toBe(viewsAtStop);
      expect(fetchGitHubPullRequestsMock.mock.calls.length).toBe(
        listingsAtStop,
      );
      await expect(fsp.access(prWatchOwnerPath(watchDir))).rejects.toThrow();
    } finally {
      handle?.dispose();
      await removeTempTree(watchDir);
    }
  });

  it('stopWatch keeps the owner record while an observation is in flight', async () => {
    // The observation holds the claim for the whole tick, but it is not drain
    // work: the drain state cannot see it. Releasing on drain-idle alone would
    // let a successor claim and deliver while this daemon is still viewing.
    // 日本語
    // 観測は tick の間ずっと所有権を保持するが、それはドレインの仕事ではないので、ドレインの状態からは見えない。
    // ドレインがアイドルかどうかだけで解放すると、このデーモンがまだ view している最中に後継が所有権を取得して
    // 配信できてしまう。
    // 【補足】viewGate（手動で開く Promise）で view を途中で止め、その間 stopWatch() が完了しないことを確認する。
    const trustedRuntime = timerRuntime('trusted', trustedCwd, true);
    const registry = createWorkspaceRegistry([trustedRuntime]);
    await seedPendingBinding(trustedRuntime, SESSION_A, 42);
    const watchDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-watch-stop-inflight-'),
    );
    const now = () => Date.parse('2026-11-08T00:00:00.000Z');
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [],
    });
    let openView: () => void = () => {};
    const viewGate = new Promise<void>((resolve) => {
      openView = resolve;
    });
    let viewStarted: () => void = () => {};
    const started = new Promise<void>((resolve) => {
      viewStarted = resolve;
    });
    vi.useFakeTimers();
    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: { QWEN_SESSION_PR_REFRESH_MINUTES: '1' },
      now,
      observationEnabled: true,
      getPrWatchDeps: () => ({
        watchDir,
        locks: new PathMutexRegistry(),
        allowedHosts: new Set(['github.com']),
        viewPullRequest: async (url: string) => {
          viewStarted();
          await viewGate;
          return {
            kind: 'ok' as const,
            view: {
              url,
              title: 'PR 42',
              headSha: 'a'.repeat(40),
              state: 'open' as const,
              checks: 'passing' as const,
              failingChecks: [] as string[],
            },
          };
        },
        now,
      }),
    });
    try {
      await vi.advanceTimersByTimeAsync(60_000);
      // Parked mid-view: the claim is held, no drain tick has started.
      // view の途中で停止中: 所有権は保持され、ドレインの tick はまだ始まっていない。
      await started;
      let stopped = false;
      const stopping = handle?.stopWatch().then(() => {
        stopped = true;
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(stopped).toBe(false);
      await expect(
        fsp.access(prWatchOwnerPath(watchDir)),
      ).resolves.toBeUndefined();
      openView();
      await vi.advanceTimersByTimeAsync(1_000);
      await stopping;
      await expect(fsp.access(prWatchOwnerPath(watchDir))).rejects.toThrow();
    } finally {
      handle?.dispose();
      await removeTempTree(watchDir);
    }
  });

  it('stopWatch waits for a restore the tick dispatches after shutdown began', async () => {
    // The full combination: shutdown lands mid-observation, the tick then
    // enters the drain and dispatches a dormant restore that outlives it.
    // Drain-idle sampled alongside the tick is already true, so the record
    // would be released while that restore is still admitting.
    // 日本語
    // すべての組み合わせ: 観測の最中にシャットダウンが入り、その後 tick はドレインに入り、tick より長生きする
    // 休止セッションの復元を発行する。tick と同時に採取したドレインのアイドル状態はすでに true なので、
    // その復元がまだ受け入れ中なのに記録が解放されてしまう。
    const trustedRuntime = timerRuntime('trusted', trustedCwd, true);
    const registry = createWorkspaceRegistry([trustedRuntime]);
    await seedPendingBinding(trustedRuntime, SESSION_A, 42);
    const watchDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-watch-stop-restore-'),
    );
    const clock = Date.parse('2026-11-08T00:00:00.000Z');
    const now = () => clock;
    const identity = { host: 'github.com', repo: 'o/r', number: 42 };
    writePrWatchStateSync(watchDir, identity, {
      pr: identity,
      observedAt: new Date(clock).toISOString(),
      state: 'open',
      headSha: 'a'.repeat(40),
      checks: 'passing',
      pending: [
        {
          type: 'ci_failure',
          key: 'k-stop-restore',
          summary: 'CI failing',
          detectedAt: new Date(clock).toISOString(),
        },
      ],
    });
    let openView: () => void = () => {};
    const viewGate = new Promise<void>((resolve) => {
      openView = resolve;
    });
    let viewStarted: () => void = () => {};
    const started = new Promise<void>((resolve) => {
      viewStarted = resolve;
    });
    let openWake: () => void = () => {};
    const wakeGate = new Promise<void>((resolve) => {
      openWake = resolve;
    });
    const wakeSession = vi.fn(() =>
      wakeGate.then(() => ({
        kind: 'restored' as const,
        release: async () => {},
      })),
    );
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [],
    });
    vi.useFakeTimers();
    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: { QWEN_SESSION_PR_REFRESH_MINUTES: '1' },
      now,
      observationEnabled: true,
      getPrWatchDeps: () => ({
        watchDir,
        locks: new PathMutexRegistry(),
        allowedHosts: new Set(['github.com']),
        viewPullRequest: async (url: string) => {
          viewStarted();
          await viewGate;
          return {
            kind: 'ok' as const,
            view: {
              url,
              title: 'PR 42',
              headSha: 'a'.repeat(40),
              state: 'open' as const,
              checks: 'passing' as const,
              failingChecks: [] as string[],
            },
          };
        },
        now,
      }),
      getPrDrainDeps: () => ({
        watchDir,
        locks: new PathMutexRegistry(),
        scanBindings: async () => ({
          bindings: [
            {
              sessionId: SESSION_A,
              workspaceCwd: trustedCwd,
              prs: [{ number: 42, url: 'https://github.com/o/r/pull/42' }],
            },
          ],
          partial: false,
        }),
        resolveRuntime: () => trustedRuntime,
        isSessionLive: () => false,
        wakeSession,
        admitPrompt: async () => ({ deduplicated: false }),
        readPushedHeads: async () => undefined,
        now,
      }),
    });
    try {
      await vi.advanceTimersByTimeAsync(60_000);
      await started;
      let stopped = false;
      const stopping = handle?.stopWatch().then(() => {
        stopped = true;
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(stopped).toBe(false);
      // Let the observation finish and the tick run on into the drain. The
      // state sweep below is only reached once the drain tick has returned.
      // 日本語
      // 観測を終わらせ、tick をドレインまで進める。下の状態の巡回は、ドレインの tick が return した後にのみ到達する。
      openView();
      await vi.waitFor(() => {
        expect(fetchGitHubPullRequestsMock).toHaveBeenCalled();
      });
      await vi.waitFor(() => expect(wakeSession).toHaveBeenCalledTimes(1));
      await vi.advanceTimersByTimeAsync(0);
      // The tick is over, its restore is not: the record must still be held.
      // tick は終わったが、その復元は終わっていない: 記録はまだ保持されていなければならない。
      expect(stopped).toBe(false);
      await expect(
        fsp.access(prWatchOwnerPath(watchDir)),
      ).resolves.toBeUndefined();
      openWake();
      await vi.advanceTimersByTimeAsync(1_000);
      await stopping;
      await expect(fsp.access(prWatchOwnerPath(watchDir))).rejects.toThrow();
    } finally {
      handle?.dispose();
      await removeTempTree(watchDir);
    }
  });

  it('never reads the PR-drain deps while no watch deps are provisioned', async () => {
    const trustedRuntime = timerRuntime('trusted', trustedCwd, true);
    const registry = createWorkspaceRegistry([trustedRuntime]);
    await seedPendingBinding(trustedRuntime, SESSION_A);
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(42, 'open')],
    });
    const getPrDrainDeps = vi.fn(() => undefined);
    vi.useFakeTimers();

    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: {},
      getPrDrainDeps,
    });
    await vi.advanceTimersByTimeAsync(60_000); // crosses the first-run delay （初回実行の遅延を越える）
    await vi.waitFor(() => {
      expect(fetchGitHubPullRequestsMock).toHaveBeenCalled();
    });
    // No deps are provisioned: the drain seam is never read (no drain, no
    // admission, no restore, no deletion), exactly like the observation seam.
    // 日本語
    // deps が用意されていない: 観測の差し込み口と全く同じく、ドレインの差し込み口も決して読まれない
    // （ドレインなし、受け入れなし、復元なし、削除なし）。
    expect(getPrDrainDeps).not.toHaveBeenCalled();
    handle?.dispose();
  });

  // 【補足】未信頼プライマリ／信頼済み非プライマリ／未信頼非プライマリの 3 ワークスペースを登録し、
  // 観測と同じゲート（信頼済みまたはプライマリ）を通ったワークスペースだけがドレイン対象になることを検証する。
  it('drains the tick transitions behind the same gate, only for covered workspaces', async () => {
    const untrustedPrimary = timerRuntime('up', untrustedCwd, false, true);
    const trustedNonPrimary = timerRuntime('tn', trustedCwd, true, false);
    const unCwd = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-timer-un-'),
    );
    const untrustedNonPrimary = timerRuntime('un', unCwd, false, false);
    const registry = createWorkspaceRegistry([
      untrustedPrimary,
      trustedNonPrimary,
      untrustedNonPrimary,
    ]);
    await seedPendingBinding(trustedNonPrimary, SESSION_A, 42);
    const watchDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-watch-drain-timer-'),
    );
    const clock = Date.parse('2026-11-08T00:00:00.000Z');
    const now = () => clock;
    const identity = { host: 'github.com', repo: 'o/r', number: 42 };
    // The transition the observation queues; the view below reports the same
    // head, so the observation preserves it and the drain delivers it.
    // 日本語
    // 観測がキューに入れる遷移。下の view は同じ head を報告するので、観測はそれを保持し、ドレインが配信する。
    writePrWatchStateSync(watchDir, identity, {
      pr: identity,
      observedAt: new Date(clock).toISOString(),
      state: 'open',
      headSha: 'a'.repeat(40),
      checks: 'passing',
      pending: [
        {
          type: 'ci_failure',
          key: 'k-timer-drain',
          summary: 'CI failing',
          detectedAt: new Date(clock).toISOString(),
        },
      ],
    });
    const locks = new PathMutexRegistry();
    const view = vi.fn(async (url: string) => ({
      kind: 'ok' as const,
      view: {
        url,
        title: 'PR 42',
        headSha: 'a'.repeat(40),
        state: 'open' as const,
        checks: 'passing' as const,
        failingChecks: [] as string[],
      },
    }));
    const scanBindings = vi.fn(async (runtime: WorkspaceRuntime) => ({
      bindings: runtime.trusted
        ? [
            {
              sessionId: SESSION_A,
              workspaceCwd: runtime.workspaceCwd,
              prs: [{ number: 42, url: 'https://github.com/o/r/pull/42' }],
            },
          ]
        : [],
      partial: false,
    }));
    const admitPrompt = vi.fn(
      async (
        _runtime: WorkspaceRuntime,
        _sessionId: string,
        _promptText: string,
        _idempotencyKey: string,
      ) => ({ deduplicated: false }),
    );
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [],
    });
    vi.useFakeTimers();

    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: { QWEN_SESSION_PR_REFRESH_MINUTES: '1' },
      now,
      observationEnabled: true,
      getPrWatchDeps: () => ({
        watchDir,
        locks,
        allowedHosts: new Set(['github.com']),
        viewPullRequest: view,
        now,
      }),
      getPrDrainDeps: () => ({
        watchDir,
        locks,
        scanBindings,
        resolveRuntime: (cwd: string) =>
          [untrustedPrimary, trustedNonPrimary].find(
            (r) => r.workspaceCwd === cwd,
          ),
        isSessionLive: () => true,
        wakeSession: async () => ({ kind: 'unavailable' as const }),
        admitPrompt,
        readPushedHeads: async () => undefined,
        now,
      }),
    });
    try {
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(() => {
        expect(admitPrompt).toHaveBeenCalledTimes(1);
      });
      expect(admitPrompt.mock.calls[0][3]).toBe('k-timer-drain');
      // The drain sees the covered list (trusted plus primary), never the
      // untrusted non-primary workspace the timer filters out.
      // 日本語
      // ドレインが見るのは対象リスト（信頼済み + プライマリ）であり、タイマーが除外する未信頼の非プライマリの
      // ワークスペースは決して見ない。
      const scannedCwds = scanBindings.mock.calls.map((c) => c[0].workspaceCwd);
      expect(scannedCwds).toContain(trustedCwd);
      expect(scannedCwds).toContain(untrustedCwd);
      expect(scannedCwds).not.toContain(unCwd);
      const stored = readPrWatchStateSync(watchDir, identity);
      expect(stored.kind).toBe('state');
      if (stored.kind === 'state') {
        expect(stored.state.pending).toBeUndefined();
        expect(stored.state.delivered).toContain('k-timer-drain');
      }
    } finally {
      handle?.dispose();
      await removeTempTree(watchDir);
      await removeTempTree(unCwd);
    }
  });

  it('observes before a slow refresh consumes the tick deadline', async () => {
    const trustedRuntime = timerRuntime('trusted', trustedCwd, true);
    const registry = createWorkspaceRegistry([trustedRuntime]);
    await seedPendingBinding(trustedRuntime, SESSION_A);
    const watchDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-watch-timer-'),
    );
    let clock = 0;
    const now = () => clock;
    const view = vi.fn(async (url: string) => ({
      kind: 'ok' as const,
      view: {
        url,
        title: 'PR 42',
        headSha: 'a'.repeat(40),
        state: 'open' as const,
        checks: 'passing' as const,
        failingChecks: [] as string[],
      },
    }));
    // The old refresh's slim listing burns 40s, past the 30s observation
    // deadline (1-minute interval). Observation must run first to get views.
    // 日本語
    // 旧来の更新処理の最小一覧取得は 40 秒かかり、30 秒の観測期限（1 分間隔の半分）を超える。view を実行できる
    // ように、観測が先に走らなければならない。
    fetchGitHubPullRequestsMock.mockImplementation(async () => {
      clock += 40_000;
      return { kind: 'ok', pullRequests: [] };
    });
    vi.useFakeTimers();

    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: { QWEN_SESSION_PR_REFRESH_MINUTES: '1' },
      now,
      observationEnabled: true,
      getPrWatchDeps: () => ({
        watchDir,
        locks: new PathMutexRegistry(),
        allowedHosts: new Set(['github.com']),
        viewPullRequest: view,
        now,
      }),
    });
    try {
      await vi.advanceTimersByTimeAsync(60_000); // crosses the first-run delay （初回実行の遅延を越える）
      // Wait for BOTH: the refresh runs after the observation in the same tick,
      // so asserting it outside the wait races the awaits in between on a
      // saturated runner. The ordering is still pinned by the clock — were the
      // refresh first, its 40s would pass the 30s deadline and `view` would
      // never be called. The explicit timeout replaces waitFor's 1s default,
      // which also expired under load.
      // 日本語
      // 「両方」を待つ: 更新処理は同じ tick 内で観測の後に走るので、待機の外でアサートすると、高負荷の
      // ランナーではその間の await と競合する。順序は時計によって依然として固定されている — もし更新処理が先なら、
      // その 40 秒が 30 秒の期限を超え、`view` は決して呼ばれない。明示的なタイムアウトは waitFor の既定 1 秒
      // （これも負荷下で期限切れになった）を置き換える。
      await vi.waitFor(
        () => {
          expect(view).toHaveBeenCalled();
          expect(fetchGitHubPullRequestsMock).toHaveBeenCalled();
        },
        { timeout: OBSERVE_WAIT_MS },
      );
    } finally {
      handle?.dispose();
      await removeTempTree(watchDir);
    }
  });

  it('sweeps trusted workspaces and the untrusted primary, never the untrusted non-primary, and rotates the order each tick', async () => {
    // One primary (untrusted), a trusted non-primary, and an untrusted
    // non-primary. The filter `trusted || primary` must admit the first two
    // and exclude the third; each disjunct is load-bearing.
    // 日本語
    // プライマリ（未信頼）1 つ、信頼済みの非プライマリ 1 つ、未信頼の非プライマリ 1 つ。フィルタ
    // `trusted || primary` は最初の 2 つを許可し 3 つ目を除外しなければならない。OR の各項がそれぞれ意味を持つ。
    const untrustedPrimary = timerRuntime('up', untrustedCwd, false, true);
    const trustedNonPrimary = timerRuntime('tn', trustedCwd, true, false);
    const unCwd = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-timer-un-'),
    );
    const untrustedNonPrimary = timerRuntime('un', unCwd, false, false);
    const registry = createWorkspaceRegistry([
      untrustedPrimary,
      trustedNonPrimary,
      untrustedNonPrimary,
    ]);
    // Distinct PRs so the per-tick dedup does not collapse the workspaces.
    // tick ごとの重複排除でワークスペースがまとめられないよう、PR はそれぞれ別にする。
    await seedPendingBinding(untrustedPrimary, SESSION_A, 42);
    await seedPendingBinding(trustedNonPrimary, SESSION_B, 43);
    await seedPendingBinding(untrustedNonPrimary, SESSION_A, 44);
    const watchDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), 'qwen-pr-watch-rotate-'),
    );
    let clock = 0;
    const now = () => clock;
    // Each view burns 40s, past the 30s half-interval deadline, so only the
    // FIRST workspace in the rotated order is viewed per tick. Rotation then
    // decides which workspace that is.
    // 日本語
    // 各 view は 40 秒かかり、30 秒（間隔の半分）の期限を超えるので、tick ごとに view されるのは回転後の順序で
    // 「最初の」ワークスペースだけになる。どのワークスペースがそれになるかは回転が決める。
    const view = vi.fn(async (url: string) => {
      clock += 40_000;
      return {
        kind: 'ok' as const,
        view: {
          url,
          title: 'PR',
          headSha: 'a'.repeat(40),
          state: 'open' as const,
          checks: 'passing' as const,
          failingChecks: [] as string[],
        },
      };
    });
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [],
    });
    vi.useFakeTimers();

    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: { QWEN_SESSION_PR_REFRESH_MINUTES: '1' },
      now,
      observationEnabled: true,
      getPrWatchDeps: () => ({
        watchDir,
        locks: new PathMutexRegistry(),
        allowedHosts: new Set(['github.com']),
        viewPullRequest: view,
        now,
      }),
    });
    try {
      // Tick 1: rotation 0 → untrusted primary first, views PR 42.
      // tick 1: 回転 0 → 未信頼プライマリが先頭で、PR 42 を view する。
      await vi.advanceTimersByTimeAsync(60_000);
      // The explicit timeout replaces waitFor's 1s default, which expires
      // under load on the contended macOS nightly hosts (same shape as the
      // sibling observation-order case above).
      // 日本語
      // 明示的なタイムアウトは waitFor の既定 1 秒を置き換える。既定値は競合する macOS の夜間ホストで負荷下に
      // 期限切れになる（上の兄弟ケース、観測順序のケースと同じ形）。
      await vi.waitFor(
        () => {
          expect(view).toHaveBeenCalledTimes(1);
        },
        { timeout: OBSERVE_WAIT_MS },
      );
      // Tick 1's refresh tail runs after the view and awaits real fs; the
      // re-entrancy guard silently skips the next interval while it is still
      // in flight (the race `sweepDone` documents). This tick commits no
      // sidecar, so the issue lookup that ends the tail is the signal.
      // 日本語
      // tick 1 の更新処理の後半は view の後に走り、実ファイル操作を await する。それがまだ実行中の間は、再入防止
      // ガードが次の間隔を黙ってスキップする（`sweepDone` が説明している競合）。この tick はサイドカーを
      // 何もコミットしないので、後半の最後に行う Issue 問い合わせを完了の合図とする。
      await vi.waitFor(
        () => {
          expect(fetchGitHubPullRequestIssuesMock).toHaveBeenCalledTimes(1);
        },
        { timeout: OBSERVE_WAIT_MS },
      );
      await vi.advanceTimersByTimeAsync(0);
      // Tick 2: rotation 1 → trusted non-primary first, views PR 43.
      // The re-entrancy guard skips an interval whose predecessor's refresh
      // tail is still in flight (real fs under load), and a skipped tick
      // does not advance the rotation counter — so keep advancing intervals
      // until the second view lands instead of assuming the very next one
      // runs; the executed tick's rotation is 1 either way, and the order
      // stays [42, 43]. advanceTimersByTimeAsync drains fake timers and
      // microtasks, so on its own every advance can run while tick()'s
      // `if (running) return` is still set and none of them advances the
      // rotation — dispatch 43599265724 (cli 1/3) ended at one view after
      // the full 30s. Yielding real macrotasks instead (MessageChannel, 10
      // per advance) is not enough either: measured on a host at load 14
      // and again at load 22, that variant still failed at ~30s, because
      // the tail's fs work needs wall time to finish, not just event-loop
      // turns. So pause on a real timer. The pause cannot itself start a
      // third tick: the fake clock is frozen while it runs, so no further
      // interval fires, and the guard skips the next advance's tick while
      // this one is still in flight. The loop reads the call count only
      // after the tick it just triggered has had real time to finish, and
      // exits on the second view.
      // 日本語
      // tick 2: 回転 1 → 信頼済みの非プライマリが先頭で、PR 43 を view する。
      // 再入防止ガードは、前の更新処理の後半（負荷下の実ファイル操作）がまだ実行中の間隔をスキップし、
      // スキップされた tick は回転カウンターを進めない — そのため「すぐ次の間隔が走る」と仮定せず、2 回目の
      // view が来るまで間隔を進め続ける。実行された tick の回転はどちらにしても 1 で、順序は [42, 43] のまま。
      // advanceTimersByTimeAsync はフェイクタイマーとマイクロタスクを消化するので、それだけだと各進行が
      // tick() の `if (running) return` がまだ立っている間に走り得て、どれも回転を進めない — dispatch
      // 43599265724（cli 1/3）は 30 秒経っても view 1 回で終わった。代わりに実のマクロタスクを譲る方式
      // （MessageChannel、進行ごとに 10 回）でも足りない: 負荷 14 と 22 のホストで測定したところ、その方式でも
      // 約 30 秒で失敗した。後半のファイル操作にはイベントループの回数ではなく実時間が必要だからである。そこで
      // 実タイマーで一時停止する。この一時停止自体が 3 回目の tick を開始することはない: 停止中はフェイクの
      // 時計が凍結されているので次の間隔は発火せず、この tick が実行中の間はガードが次の進行の tick をスキップする。
      // ループは、直前に発火させた tick に実時間で完了する猶予を与えた後にだけ呼び出し回数を読み、2 回目の
      // view で抜ける。
      for (let i = 0; i < 40 && view.mock.calls.length < 2; i++) {
        await vi.advanceTimersByTimeAsync(60_000);
        await new Promise((resolve) => realSetTimeout(resolve, 200));
      }
      await vi.waitFor(
        () => {
          expect(view).toHaveBeenCalledTimes(2);
        },
        { timeout: SETTLE_WAIT_MS },
      );
      expect(view.mock.calls.map((call) => call[0])).toEqual([
        'https://github.com/o/r/pull/42',
        'https://github.com/o/r/pull/43',
      ]);
      // The untrusted non-primary's PR 44 is never viewed.
      // 未信頼の非プライマリの PR 44 は決して view されない（上の toEqual が 42 と 43 だけであることで確認済み）。
    } finally {
      handle?.dispose();
      await removeTempTree(watchDir);
      await removeTempTree(unCwd);
    }
  });

  it('sweeps only trusted workspaces after the first-run delay', async () => {
    const trustedRuntime = timerRuntime('trusted', trustedCwd, true);
    const untrustedRuntime = timerRuntime('untrusted', untrustedCwd, false);
    const registry = createWorkspaceRegistry([
      trustedRuntime,
      untrustedRuntime,
    ]);
    const trustedPrPath = await seedPendingBinding(trustedRuntime, SESSION_A);
    const untrustedPrPath = await seedPendingBinding(
      untrustedRuntime,
      SESSION_B,
    );
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(42, 'merged')],
    });
    vi.useFakeTimers();

    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: {},
    });
    expect(handle).toBeDefined();
    // The first sweep is delayed to stay out of boot's way.
    // 最初の巡回は起動処理の邪魔をしないよう遅延される（30 秒時点ではまだ実行されない）。
    await vi.advanceTimersByTimeAsync(30_000);
    expect(fetchGitHubPullRequestsMock).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(30_000); // crosses the first-run delay （初回実行の遅延を越える）
    await vi.waitFor(() => {
      expect(fetchGitHubPullRequestsMock).toHaveBeenCalledTimes(1);
    });
    expect(fetchGitHubPullRequestsMock).toHaveBeenCalledWith(
      trustedCwd,
      undefined,
      { state: 'all', limit: 500, slim: true },
    );
    await vi.waitFor(async () => {
      expect((await readSessionPrs(trustedPrPath))?.[0]?.state).toBe('merged');
    });
    // The untrusted workspace's sidecar must never be read or rewritten.
    // 未信頼ワークスペースのサイドカーは決して読まれも書き換えられもしてはならない。
    expect((await readSessionPrs(untrustedPrPath))?.[0]?.state).toBe('open');

    handle?.dispose();
  });

  it('skips an overlapping tick while a sweep is still running', async () => {
    const trustedRuntime = timerRuntime('trusted', trustedCwd, true);
    const registry = createWorkspaceRegistry([trustedRuntime]);
    const prPath = await seedPendingBinding(trustedRuntime, SESSION_A);
    let releaseFetch!: () => void;
    fetchGitHubPullRequestsMock.mockReturnValue(
      new Promise((resolve) => {
        releaseFetch = () =>
          resolve({ kind: 'ok', pullRequests: [pr(42, 'merged')] });
      }),
    );
    vi.useFakeTimers();

    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: { QWEN_SESSION_PR_REFRESH_MINUTES: '1' },
    });
    expect(handle).toBeDefined();

    // The first tick reaches the (hung) gh fetch and holds `running`; every
    // tick that lands while it is in flight must be skipped, not start a
    // second sweep.
    // 日本語
    // 最初の tick は（ハングさせた）gh 取得に到達して `running` を保持する。それが実行中の間に来たすべての tick は
    // スキップされねばならず、2 つ目の巡回を開始してはならない。
    // 【補足】mockReturnValue に未解決の Promise を渡し、releaseFetch() を呼ぶまで gh 取得を止めておく。
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => {
      expect(fetchGitHubPullRequestsMock).toHaveBeenCalledTimes(1);
    });
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    expect(fetchGitHubPullRequestsMock).toHaveBeenCalledTimes(1);

    releaseFetch();
    await vi.waitFor(async () => {
      expect((await readSessionPrs(prPath))?.[0]?.state).toBe('merged');
    });
    handle?.dispose();
  });

  it('stops ticking after dispose', async () => {
    const trustedRuntime = timerRuntime('trusted', trustedCwd, true);
    const registry = createWorkspaceRegistry([trustedRuntime]);
    await seedPendingBinding(trustedRuntime, SESSION_A);
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(42, 'merged')],
    });
    vi.useFakeTimers();

    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: {},
    });
    expect(handle).toBeDefined();
    handle?.dispose();

    // Far past the first-run delay and several default intervals: a
    // still-armed timer would have swept long before this point.
    // 日本語
    // 初回実行の遅延も既定の間隔の数回分も大きく越える: タイマーがまだ動いていれば、ずっと前に巡回している。
    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000);
    expect(fetchGitHubPullRequestsMock).not.toHaveBeenCalled();
  });

  it('commits every sweep under the archive lane resolved at tick time', async () => {
    const trustedRuntime = timerRuntime('trusted', trustedCwd, true);
    const registry = createWorkspaceRegistry([trustedRuntime]);
    const prPath = await seedPendingBinding(trustedRuntime, SESSION_A);
    fetchGitHubPullRequestsMock.mockResolvedValue({
      kind: 'ok',
      pullRequests: [pr(42, 'merged')],
    });
    // The daemon parks the coordinator on the serve app, which exists only
    // after the timer starts — so it is looked up per tick, not captured.
    // 日本語
    // デーモンはコーディネーターを serve アプリに置くが、そのアプリはタイマー開始後にしか存在しない — そのため
    // 開始時に取り込むのではなく tick ごとに参照する。
    const app: { archiveCoordinator?: SessionArchiveCoordinator } = {};
    const getArchiveCoordinator = vi.fn(() => app.archiveCoordinator);
    vi.useFakeTimers();

    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: {},
      getArchiveCoordinator,
    });
    app.archiveCoordinator = new SessionArchiveCoordinator();
    const runSharedMany = vi.spyOn(app.archiveCoordinator, 'runSharedMany');

    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(async () => {
      expect((await readSessionPrs(prPath))?.[0]?.state).toBe('merged');
    });
    expect(getArchiveCoordinator).toHaveBeenCalled();
    expect(runSharedMany).toHaveBeenCalledWith(
      [SESSION_A],
      expect.any(Function),
    );

    handle?.dispose();
  });

  // Seeds `total` detailUrl-shaped pending bindings (all non-merged, so they
  // stay pending across sweeps) across ceil(total/10) sessions — one sidecar
  // caps at SESSION_PR_LIST_LIMIT — in a git repo whose origin is Aone, so
  // the sweep's platform detection keys on the a1 path.
  //
  // 日本語
  // detailUrl 形式の未確定バインドを `total` 件、ceil(total/10) 個のセッションに分けて用意する（すべて merged
  // 以外なので巡回をまたいでも未確定のまま。1 つのサイドカーは SESSION_PR_LIST_LIMIT で上限がある）。origin が
  // Aone の git リポジトリ内に作るので、巡回のプラットフォーム判定は a1 経路になる。
  async function seedAoneTimerWorkspace(
    runtime: WorkspaceRuntime,
    total: number,
  ): Promise<void> {
    execSync('git init', { cwd: runtime.workspaceCwd, stdio: 'pipe' });
    execSync(
      'git remote add origin git@gitlab.alibaba-inc.com:jspt/agentic_coding.git',
      { cwd: runtime.workspaceCwd, stdio: 'pipe' },
    );
    const service = createWorkspaceRuntimeSessionService(runtime);
    const chatsDir = path.join(
      new Storage(runtime.workspaceCwd).getProjectDir(),
      'chats',
    );
    await fsp.mkdir(chatsDir, { recursive: true });
    let number = 1;
    let sessionIdx = 0;
    while (number <= total) {
      const sessionId = `00000000-0000-4000-8000-${String(300 + sessionIdx).padStart(12, '0')}`;
      sessionIdx += 1;
      await fsp.writeFile(
        path.join(chatsDir, `${sessionId}.jsonl`),
        `${JSON.stringify({
          uuid: `${sessionId}-user-1`,
          parentUuid: null,
          sessionId,
          timestamp: '2026-08-01T00:00:00.000Z',
          type: 'user',
          message: { role: 'user', parts: [{ text: 'hello' }] },
          cwd: runtime.workspaceCwd,
        })}\n`,
        'utf8',
      );
      const prPath = service.getPrSessionPathForArchiveState(
        sessionId,
        'active',
      );
      for (let i = 0; i < 10 && number <= total; i++, number++) {
        await upsertSessionPr(prPath, {
          number,
          url: `https://code.alibaba-inc.com/jspt/agentic_coding/codereview/${number}`,
        });
      }
    }
  }

  // 【補足】上の describe の attachGuard() と同じく、ランタイムに世代ガードを後付けするヘルパー。
  function attachTimerGuard(
    target: WorkspaceRuntime,
  ): WorkspaceGenerationGuard {
    const guard = createWorkspaceGenerationGuard();
    (target as { generationGuard?: WorkspaceGenerationGuard }).generationGuard =
      guard;
    return guard;
  }

  // The sweep's observable completion signal: the bridge notification fires
  // only after the LAST sidecar commit of the tick. Waiting on it before
  // crossing the next interval is what keeps these timer tests deterministic
  // under full-suite load — advancing the fake clock the instant the VIEW
  // count lands races the tick's real-fs commit tail, and the re-entrancy
  // guard then silently skips the next tick (intermittent red).
  //
  // 日本語
  // 巡回の完了を観測できる合図: bridge 通知（markSessionCatalogChanged）は tick の「最後の」サイドカー
  // コミットの後にだけ発火する。次の間隔を越える前にそれを待つことが、スイート全体の負荷下でもこれらの
  // タイマーテストを決定的に保つ — VIEW 回数がそろった瞬間にフェイクの時計を進めると tick の実ファイル
  // コミットの後半と競合し、再入防止ガードが次の tick を黙ってスキップする（たまに失敗する）。
  const sweepDone = (runtime: WorkspaceRuntime, times: number): Promise<void> =>
    vi.waitFor(
      () => {
        expect(
          runtime.bridge.markSessionCatalogChanged as ReturnType<typeof vi.fn>,
        ).toHaveBeenCalledTimes(times);
      },
      { timeout: SETTLE_WAIT_MS },
    );

  it('rotates the Aone view window across timer ticks', async () => {
    // 30 pending (> the 25 cap): tick 1 must view the first window, tick 2
    // a DIFFERENT window — the timer advances sweepStart, so the union of
    // the two windows covers all 30. A dropped sweepStart passthrough (a
    // fixed prefix) would re-view the same first 25 both ticks.
    // 日本語
    // 未確定 30 件（上限 25 を超える）: tick 1 は最初のウィンドウを、tick 2 は「別の」ウィンドウを view
    // しなければならない — タイマーが sweepStart を進めるので、2 つのウィンドウの和集合が 30 件すべてを
    // 網羅する。sweepStart の受け渡しが欠落すると（固定の先頭部分）、両方の tick で同じ最初の 25 件を
    // 再 view してしまう。
    const total = 30;
    const runtime = timerRuntime('aone', trustedCwd, true);
    await seedAoneTimerWorkspace(runtime, total);
    const perTickViews: number[][] = [];
    let current: number[] = [];
    const view = vi.fn(async (_repoPath: string, id: number) => {
      current.push(id);
      return {
        number: id,
        url: `https://code.alibaba-inc.com/jspt/agentic_coding/codereview/${id}`,
        // Non-terminal: nothing leaves the pending set between ticks.
        // 終端でない状態: tick の間に未確定集合から抜けるものはない。
        state: 'open' as const,
      };
    });
    const backend: AoneMrBackend = { view };
    // 【補足】レジストリは listAll() だけを持つ偽物で十分（タイマーは tick ごとに listAll() で対象を列挙する）。
    const registry = {
      listAll: () => [runtime],
    } as unknown as WorkspaceRegistry;
    vi.useFakeTimers();

    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: {},
      aoneBackend: backend,
    });

    await vi.advanceTimersByTimeAsync(60_000); // crosses the first-run delay （初回実行の遅延を越える）
    await vi.waitFor(() => {
      expect(view).toHaveBeenCalledTimes(AONE_MAX_MR_VIEW_CALLS_PER_RUN);
    });
    await sweepDone(runtime, 1); // tick 1 fully committed before next tick （次の tick の前に tick 1 のコミットを完了させる）
    perTickViews.push(current);
    current = [];

    await vi.advanceTimersByTimeAsync(5 * 60_000); // next interval （次の間隔）
    await vi.waitFor(() => {
      expect(view).toHaveBeenCalledTimes(2 * AONE_MAX_MR_VIEW_CALLS_PER_RUN);
    });
    await sweepDone(runtime, 2);
    perTickViews.push(current);

    const union = new Set(perTickViews.flat());
    // Both windows together cover every pending number; a fixed prefix would
    // cap the union at the window size.
    // 日本語
    // 2 つのウィンドウを合わせると未確定の番号をすべて網羅する。固定の先頭部分だと和集合はウィンドウサイズで
    // 頭打ちになる。
    expect(union.size).toBe(total);
    handle?.dispose();
  });

  it('prunes the sweep offset of a workspace removed from the registry', async () => {
    // If the offset survived removal, re-adding the workspace would resume the
    // stale window; pruning resets it to 0, so the re-added workspace's first
    // sweep re-views the first window (ids 21..25 included, which a stale
    // offset-25 window would skip).
    // 日本語
    // オフセットが削除後も残っていると、ワークスペースを再追加したときに古いウィンドウから再開してしまう。
    // 刈り取り（prune）によって 0 にリセットされるので、再追加されたワークスペースの最初の巡回は最初の
    // ウィンドウを再 view する（id 21..25 を含む。古いオフセット 25 のウィンドウではこれらを飛ばしてしまう）。
    const total = 30;
    const runtime = timerRuntime('aone', trustedCwd, true);
    await seedAoneTimerWorkspace(runtime, total);
    const perTickViews: number[][] = [];
    let current: number[] = [];
    const view = vi.fn(async (_repoPath: string, id: number) => {
      current.push(id);
      return {
        number: id,
        url: `https://code.alibaba-inc.com/jspt/agentic_coding/codereview/${id}`,
        state: 'open' as const,
      };
    });
    const backend: AoneMrBackend = { view };
    const runtimes: WorkspaceRuntime[] = [runtime];
    const registry = {
      listAll: () => runtimes,
    } as unknown as WorkspaceRegistry;
    vi.useFakeTimers();

    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: {},
      aoneBackend: backend,
    });

    // Tick 1: workspace swept, offset advances past 0.
    // tick 1: ワークスペースが巡回され、オフセットが 0 より先に進む。
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => {
      expect(view).toHaveBeenCalledTimes(AONE_MAX_MR_VIEW_CALLS_PER_RUN);
    });
    await sweepDone(runtime, 1); // tick 1 fully committed before removal （削除の前に tick 1 のコミットを完了させる）
    perTickViews.push(current);
    current = [];

    // Tick 2: workspace removed → not swept, its offset must be pruned.
    // tick 2: ワークスペースを削除 → 巡回されず、そのオフセットは刈り取られなければならない。
    runtimes.length = 0;
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    await vi.advanceTimersByTimeAsync(10);

    // Tick 3: workspace re-added → a pruned offset restarts at the first
    // window (ids 21..25 present); a stale offset would start mid-set.
    // 日本語
    // tick 3: ワークスペースを再追加 → 刈り取られたオフセットは最初のウィンドウから再開する（id 21..25 を含む）。
    // 古いオフセットだと集合の途中から始まってしまう。
    runtimes.push(runtime);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    await vi.waitFor(() => {
      expect(view).toHaveBeenCalledTimes(2 * AONE_MAX_MR_VIEW_CALLS_PER_RUN);
    });
    // Tick 3 re-views the first window, already 'open' from tick 1, so it
    // commits nothing and the catalog notification does not refire — wait on
    // the view count and let the tick's synchronous tail settle instead of
    // sweepDone.
    // 日本語
    // tick 3 は tick 1 ですでに 'open' になった最初のウィンドウを再 view するので、何もコミットせず、カタログ通知も
    // 再発火しない — sweepDone の代わりに view 回数を待ち、tick の同期的な後半を落ち着かせる。
    await vi.advanceTimersByTimeAsync(10);
    perTickViews.push(current);

    const readded = new Set(perTickViews[1]);
    expect(readded.size).toBe(AONE_MAX_MR_VIEW_CALLS_PER_RUN);
    for (const id of [21, 22, 23, 24, 25]) {
      expect(readded.has(id)).toBe(true);
    }
    handle?.dispose();
  });

  it('advances the rotation by the consumed count when the budget truncates', async () => {
    // R1-4 witness: the timer must advance the offset by however many views
    // the sweep actually STARTED (aoneConsumed), not the fixed cap. Each
    // fake view hangs for the full per-call timeout against the injected
    // clock, so the 60s budget truncates the window well below the cap; the
    // next sweep must then begin at the truncation point. Mutant
    // `sweepStart + AONE_MAX_MR_VIEW_CALLS_PER_RUN` would start the second
    // window cap positions ahead and leave the truncated tail unviewed.
    // 日本語
    // R1-4 の証拠: タイマーはオフセットを固定の上限ではなく、巡回が実際に「開始した」view の数（aoneConsumed）
    // だけ進めなければならない。偽の view は注入した時計に対して呼び出しタイムアウト分まるごとハングするので、
    // 60 秒の予算でウィンドウは上限よりずっと手前で打ち切られる。次の巡回はその打ち切り地点から始まらねば
    // ならない。`sweepStart + AONE_MAX_MR_VIEW_CALLS_PER_RUN` というミュータント（誤った変更）だと、
    // 2 つ目のウィンドウが上限分先から始まり、打ち切られた末尾が view されないまま残る。
    const total = 30;
    const runtime = timerRuntime('aone', trustedCwd, true);
    await seedAoneTimerWorkspace(runtime, total);
    const perTickViews: number[][] = [];
    let current: number[] = [];
    let clock = 0;
    const view = vi.fn(async (_repoPath: string, id: number) => {
      current.push(id);
      clock += 20_000; // each view burns the per-call timeout （各 view が呼び出しタイムアウト分を消費する）
      return {
        number: id,
        url: `https://code.alibaba-inc.com/jspt/agentic_coding/codereview/${id}`,
        state: 'open' as const,
      };
    });
    const backend: AoneMrBackend = { view };
    const registry = {
      listAll: () => [runtime],
    } as unknown as WorkspaceRegistry;
    vi.useFakeTimers();

    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: {},
      aoneBackend: backend,
      now: () => clock,
    });

    // Tick 1: budget admits far fewer views than the cap.
    // tick 1: 予算が許可する view 数は上限よりずっと少ない。
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => {
      expect(view.mock.calls.length).toBeGreaterThan(0);
      expect(view.mock.calls.length).toBeLessThan(
        AONE_MAX_MR_VIEW_CALLS_PER_RUN,
      );
    });
    await sweepDone(runtime, 1);
    const consumed = current.length;
    expect(consumed).toBeLessThan(AONE_MAX_MR_VIEW_CALLS_PER_RUN);
    perTickViews.push(current);
    current = [];

    // Tick 2: must begin at the truncation point, not cap positions ahead.
    // tick 2: 上限分先ではなく、打ち切り地点から始まらなければならない。
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    await vi.waitFor(() => {
      expect(view.mock.calls.length).toBeGreaterThan(consumed);
    });
    await sweepDone(runtime, 2);
    perTickViews.push(current);

    // Pending numbers are the consecutive 1..30, so the window that begins
    // at the truncation offset picks up exactly where tick 1's window left
    // off. A cap-advance mutant would start the second window cap positions
    // ahead and leave a gap.
    // 日本語
    // 未確定の番号は連続する 1..30 なので、打ち切りオフセットから始まるウィンドウは tick 1 のウィンドウが
    // 終わったところからちょうど再開する。上限分進めるミュータントだと 2 つ目のウィンドウが上限分先から
    // 始まり、隙間が残る。
    expect(perTickViews[1][0]).toBe(
      perTickViews[0][perTickViews[0].length - 1] + 1,
    );
    handle?.dispose();
  });

  it('keeps the offset unmoved when a sweep throws, retrying the window', async () => {
    // R4-4 witness: a workspace whose sweep throws (non-draining) must keep
    // its offset so the next tick retries the same window. Mutant "advance
    // the offset in the catch / move the write into finally" would skip the
    // failed window. Tick 1 views window 1; tick 2 throws (generation guard
    // closed); tick 3 must start where tick 1 left off (offset 25), not cap
    // positions further ahead.
    // 日本語
    // R4-4 の証拠: 巡回が（drain 以外の理由で）例外を投げたワークスペースは、次の tick が同じウィンドウを再試行
    // できるようオフセットを保たなければならない。「catch 内でオフセットを進める／書き込みを finally に移す」
    // というミュータントは、失敗したウィンドウを飛ばしてしまう。tick 1 はウィンドウ 1 を view し、tick 2 は
    // 例外を投げる（世代ガードが閉じている）。tick 3 は上限分さらに先ではなく、tick 1 が終わった位置
    // （オフセット 25）から始まらなければならない。
    const total = 30;
    const runtime = timerRuntime('aone', trustedCwd, true);
    await seedAoneTimerWorkspace(runtime, total);
    const perTickViews: number[][] = [];
    let current: number[] = [];
    const view = vi.fn(async (_repoPath: string, id: number) => {
      current.push(id);
      return {
        number: id,
        url: `https://code.alibaba-inc.com/jspt/agentic_coding/codereview/${id}`,
        state: 'open' as const,
      };
    });
    const backend: AoneMrBackend = { view };
    const registry = {
      listAll: () => [runtime],
    } as unknown as WorkspaceRegistry;
    vi.useFakeTimers();

    const handle = startSessionPrRefreshTimer({
      workspaceRegistry: registry,
      env: {},
      aoneBackend: backend,
    });

    // Tick 1: window 1 viewed, offset advances to 25.
    // tick 1: ウィンドウ 1 を view し、オフセットは 25 に進む。
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => {
      expect(view).toHaveBeenCalledTimes(AONE_MAX_MR_VIEW_CALLS_PER_RUN);
    });
    await sweepDone(runtime, 1);
    perTickViews.push(current);
    current = [];

    // Tick 2: guard closed → sweep throws non-draining → offset must NOT
    // advance. No new views fire. The guard assert sits AFTER the sweep's
    // real-fs sidecar scan, so wait on the assert itself — a spy on the
    // test-owned closed guard — before concluding the tick threw: asserting
    // the view count alone races the scan, and the guard can be re-opened
    // before the sweep reaches the assert, so no throw ever happens.
    // 日本語
    // tick 2: ガードが閉じている → 巡回は drain 以外の例外を投げる → オフセットは進んではならない。新しい view も
    // 発火しない。ガードの検査（assertOpen）は巡回の実ファイルによるサイドカー走査の「後」にあるので、tick が
    // 例外を投げたと結論づける前に、検査そのもの — テスト側が持つ閉じたガードへのスパイ — を待つ: view 回数だけを
    // アサートすると走査と競合し、巡回が検査に到達する前にガードが再び開かれて、例外が一度も起きない可能性がある。
    const closedGuard = attachTimerGuard(runtime);
    closedGuard.close();
    const assertOpen = vi.spyOn(closedGuard, 'assertOpen');
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    await vi.waitFor(
      () => {
        expect(assertOpen).toHaveBeenCalled();
      },
      { timeout: SETTLE_WAIT_MS },
    );
    expect(view).toHaveBeenCalledTimes(AONE_MAX_MR_VIEW_CALLS_PER_RUN);

    // Tick 3: guard re-opened → sweep retries the window tick 1 left off at
    // (offset 25), not the window a cap-advance would have jumped to.
    // 日本語
    // tick 3: ガードを再び開く（新しいガードを付け直す）→ 巡回は、上限分進める実装なら飛んでいたはずの
    // ウィンドウではなく、tick 1 が終わった位置（オフセット 25）のウィンドウを再試行する。
    attachTimerGuard(runtime);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    await vi.waitFor(() => {
      expect(view).toHaveBeenCalledTimes(2 * AONE_MAX_MR_VIEW_CALLS_PER_RUN);
    });
    await sweepDone(runtime, 2);
    perTickViews.push(current);

    // Offset stayed put across the thrown tick: tick 3's window picks up
    // exactly where tick 1's left off (pending numbers are the consecutive
    // 1..30). A cap-advance mutant would have jumped the window cap
    // positions ahead on the thrown tick.
    // 日本語
    // 例外を投げた tick をまたいでもオフセットは動かなかった: tick 3 のウィンドウは tick 1 が終わった位置から
    // ちょうど再開する（未確定の番号は連続する 1..30）。上限分進めるミュータントだと、例外を投げた tick で
    // ウィンドウが上限分先へ飛んでいたはず。
    expect(perTickViews[1][0]).toBe(
      perTickViews[0][perTickViews[0].length - 1] + 1,
    );
    handle?.dispose();
  });
});
