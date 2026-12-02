/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./goals.ts の Goal 一覧 API のテスト。
// - registerGoalsRoutes(): プライマリワークスペース用の GET /goals
// - registerWorkspaceQualifiedGoalsRoutes(): ワークスペース指定の GET /workspaces/:workspace/goals
// Goal は各セッション（`qwen --acp` 子プロセス）が保持しているので、ルートはセッションごとに
// getSessionGoal() を並列（上限 10）で問い合わせて集約する。ここではブリッジ（GoalsSessionBridge）を
// スタブに置き換え、一覧の射影・並び順・除外規則・失敗時の droppedCount とログ・並列数制限・
// 信頼ゲート・世代（generation）ガード・Conversations ランタイムのアクティビティゲートを検証する。
// 本番では packages/cli/src/serve/server.ts から両方の登録関数が呼ばれる。
import express from 'express';
import { describe, expect, it, vi } from 'vitest';
import request from 'supertest';

// 【補足】除外したセッションの診断ログ（stderr 出力）を検証するため writeStderrLine をモック化する。
// vi.mock() はファイル先頭へ巻き上げられるため、下の import で取り込まれる writeStderrLine はモック版になる。
vi.mock('../../utils/stdioHelpers.js', () => ({
  writeStderrLine: vi.fn(),
}));

import type {
  BridgeSessionGoal,
  BridgeSessionSummary,
} from '@qwen-code/acp-bridge';
import { writeStderrLine } from '../../utils/stdioHelpers.js';
import {
  createWorkspaceGenerationGuard,
  type WorkspaceRegistry,
} from '../workspace-registry.js';
import { ConversationRuntimeActivityGate } from '../conversations/conversation-runtime-activity.js';
import {
  registerGoalsRoutes,
  registerWorkspaceQualifiedGoalsRoutes,
  type GoalsSessionBridge,
  type RegisterGoalsRoutesDeps,
} from './goals.js';

// 【補足】以下はテストデータのファクトリ:
// - summary(): セッション一覧の 1 件（BridgeSessionSummary）。overrides で一部だけ上書きできる
//   （Partial<T> は T の全プロパティを省略可能にした型）
// - activeGoal(): status 'active' の Goal（snapshot は v2 形式、active は旧来の要約形式）
// - goalWithStatus(): activeGoal を元に status だけ差し替えた Goal（paused/blocked/usage_limited/complete）
// - noGoal: Goal が設定されていないセッションの応答
const WORKSPACE = '/w';

const summary = (
  sessionId: string,
  overrides: Partial<BridgeSessionSummary> = {},
): BridgeSessionSummary => ({
  sessionId,
  workspaceCwd: WORKSPACE,
  createdAt: new Date(0).toISOString(),
  clientCount: 1,
  hasActivePrompt: false,
  ...overrides,
});

const activeGoal = (
  condition: string,
  overrides: Partial<NonNullable<BridgeSessionGoal['active']>> = {},
): BridgeSessionGoal => {
  const active = { condition, iterations: 0, setAt: 1000, ...overrides };
  return {
    snapshot: {
      v: 2,
      activity: 'idle',
      goal: {
        goalId: 'goal-1',
        revision: 1,
        objective: active.condition,
        status: 'active',
        evidenceCursor: { recordId: 'cursor-1' },
        turnCount: active.iterations,
        activeTimeMs: 0,
        tokensUsed: 0,
        createdAt: active.setAt,
        updatedAt: active.setAt,
        ...(active.lastReason ? { lastReason: active.lastReason } : {}),
      },
    },
    active,
  };
};

const goalWithStatus = (
  condition: string,
  status: 'paused' | 'blocked' | 'usage_limited' | 'complete',
): BridgeSessionGoal => {
  const base = activeGoal(condition);
  return {
    ...base,
    snapshot: {
      ...base.snapshot,
      goal: { ...base.snapshot.goal!, status },
    },
  };
};

const noGoal: BridgeSessionGoal = {
  snapshot: { v: 2, activity: 'idle', goal: null },
  active: null,
};

// 【補足】プライマリ用 GET /goals だけを登録したアプリを作る。boundWorkspace は '/w' 固定で、
// overrides で isWorkspaceTrusted や captureGenerationAssertion などの依存を差し込める。
function makeApp(
  bridge: GoalsSessionBridge,
  overrides: Partial<RegisterGoalsRoutesDeps> = {},
) {
  const app = express();
  registerGoalsRoutes(app, { boundWorkspace: WORKSPACE, bridge, ...overrides });
  return app;
}

describe('GET /goals', () => {
  // 【補足】どのセッションにも Goal が無ければ、空配列と droppedCount: 0 を返すこと。
  it('returns an empty list when no session has a goal', async () => {
    const app = makeApp({
      listWorkspaceSessions: () => [summary('s1'), summary('s2')],
      getSessionGoal: async () => noGoal,
    });

    const res = await request(app).get('/goals');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ v: 1, goals: [], droppedCount: 0 });
  });

  // 【補足】sourceType: 'agent-host' のセッション（内部用の隠しセッション）は問い合わせ対象から外され、
  // getSessionGoal が可視セッションに対してだけ 1 回呼ばれることを検証する。
  it('does not probe or expose the hidden agent host', async () => {
    const getSessionGoal = vi.fn(async () => noGoal);
    const app = makeApp({
      listWorkspaceSessions: () => [
        summary('visible'),
        summary('agent-host', { sourceType: 'agent-host' }),
      ],
      getSessionGoal,
    });

    const res = await request(app).get('/goals');

    expect(res.status).toBe(200);
    expect(getSessionGoal).toHaveBeenCalledOnce();
    expect(getSessionGoal).toHaveBeenCalledWith('visible');
    expect(res.body).toEqual({ v: 1, goals: [], droppedCount: 0 });
  });

  // 【補足】プライマリワークスペースが未信頼（isWorkspaceTrusted が false）なら 403 untrusted_workspace を返し、
  // セッション列挙すら行わないこと（未信頼ワークスペースの情報を読ませないためのゲート）。
  it('rejects reads when the live primary workspace is untrusted', async () => {
    const listWorkspaceSessions = vi.fn(() => []);
    const app = makeApp(
      {
        listWorkspaceSessions,
        getSessionGoal: async () => noGoal,
      },
      { isWorkspaceTrusted: () => false },
    );

    const res = await request(app).get('/goals');

    expect(res.status).toBe(403);
    expect(res.body.code).toBe('untrusted_workspace');
    expect(listWorkspaceSessions).not.toHaveBeenCalled();
  });

  // 【補足】世代ガードの検証。getSessionGoal を未解決の Promise で止めておき、その間に
  // generationGuard.close() でランタイムの世代を閉じてから Goal を返させる。応答前の再確認で
  // 世代が閉じていることが分かるため、古い世代のデータではなく 503 workspace_runtime_unavailable になること。
  // `let releaseGoal!:` の `!` は「後で必ず代入される」と型チェッカーに伝える確定代入アサーション。
  it('does not return goals after the captured generation closes', async () => {
    let releaseGoal!: (goal: BridgeSessionGoal) => void;
    const pendingGoal = new Promise<BridgeSessionGoal>((resolve) => {
      releaseGoal = resolve;
    });
    const generationGuard = createWorkspaceGenerationGuard();
    const getSessionGoal = vi.fn(() => pendingGoal);
    const app = makeApp(
      {
        listWorkspaceSessions: () => [summary('s1')],
        getSessionGoal,
      },
      {
        captureGenerationAssertion: () => () => generationGuard.assertOpen(),
      },
    );

    const response = request(app)
      .get('/goals')
      .then((result) => result);
    await vi.waitFor(() => expect(getSessionGoal).toHaveBeenCalledOnce());
    generationGuard.close();
    releaseGoal(activeGoal('stale goal'));
    const res = await response;

    expect(res.status).toBe(503);
    expect(res.body.code).toBe('workspace_runtime_unavailable');
  });

  // 【補足】各 Goal がセッション情報（displayName、hasActivePrompt）と組み合わされて GoalView に射影され、
  // setAt の新しい順（s2 → s1）に並ぶこと。displayName が無いと null、lastReason は有るときだけ含まれる。
  it('projects each active goal onto its session, newest first', async () => {
    const goals: Record<string, BridgeSessionGoal> = {
      s1: activeGoal('fix flaky tests', {
        iterations: 3,
        setAt: 1000,
        lastReason: 'two tests still fail',
      }),
      s2: activeGoal('raise coverage', { setAt: 2000 }),
    };
    const app = makeApp({
      listWorkspaceSessions: () => [
        summary('s1', { displayName: 'fix-ci' }),
        summary('s2', { hasActivePrompt: true }),
      ],
      getSessionGoal: async (id) => goals[id],
    });

    const res = await request(app).get('/goals');

    expect(res.status).toBe(200);
    expect(res.body.goals).toEqual([
      {
        sessionId: 's2',
        displayName: null,
        condition: 'raise coverage',
        iterations: 0,
        setAt: 2000,
        hasActivePrompt: true,
        snapshot: goals['s2'].snapshot,
      },
      {
        sessionId: 's1',
        displayName: 'fix-ci',
        condition: 'fix flaky tests',
        iterations: 3,
        setAt: 1000,
        lastReason: 'two tests still fail',
        hasActivePrompt: false,
        snapshot: goals['s1'].snapshot,
      },
    ]);
  });

  // 【補足】paused / blocked / usage_limited の Goal も一覧に含まれること（再開操作に辿り着けるように）。
  // `as const` で配列要素をリテラル型に固定し、goalWithStatus() の引数型に合わせている。
  it.each(['paused', 'blocked', 'usage_limited'] as const)(
    'lists a %s goal so its controls stay reachable',
    async (status) => {
      // A stopped goal is exactly the one the user needs to find in order to
      // resume it; listing only active goals hides it from the Goals page.
      // 停止中の Goal こそ、ユーザーが再開するために見つける必要があるものだ。active の Goal だけを
      // 一覧にすると、Goals ページからそれが見えなくなってしまう。
      const goals: Record<string, BridgeSessionGoal> = {
        s1: goalWithStatus('resume me', status),
      };
      const app = makeApp({
        listWorkspaceSessions: () => [summary('s1')],
        getSessionGoal: async (id) => goals[id],
      });

      const res = await request(app).get('/goals');

      expect(res.status).toBe(200);
      expect(res.body.goals).toHaveLength(1);
      expect(res.body.goals[0]).toMatchObject({
        sessionId: 's1',
        condition: 'resume me',
      });
    },
  );

  // 【補足】status 'complete' の Goal は一覧から除外されること。
  it('filters out a completed goal', async () => {
    // Without the exclusion a finished goal is listed forever.
    // この除外が無いと、完了した Goal がいつまでも一覧に残ってしまう。
    const goals: Record<string, BridgeSessionGoal> = {
      s1: goalWithStatus('already done', 'complete'),
      s2: activeGoal('still running'),
    };
    const app = makeApp({
      listWorkspaceSessions: () => [summary('s1'), summary('s2')],
      getSessionGoal: async (id) => goals[id],
    });

    const res = await request(app).get('/goals');

    expect(res.status).toBe(200);
    expect(
      res.body.goals.map((goal: { sessionId: string }) => goal.sessionId),
    ).toEqual(['s2']);
  });

  // 【補足】1 つのセッションの問い合わせが失敗（reject）しても一覧全体は 200 で返り、失敗分は
  // droppedCount に数えられ、stderr に「何件中何件失敗したか」と失敗したセッション id・理由が記録されること。
  it('drops a session whose probe rejects rather than failing the whole list', async () => {
    vi.mocked(writeStderrLine).mockClear();
    const app = makeApp({
      listWorkspaceSessions: () => [summary('dead'), summary('alive')],
      getSessionGoal: async (id) => {
        if (id === 'dead') throw new Error('Session not found: dead');
        return activeGoal('keep going');
      },
    });

    const res = await request(app).get('/goals');

    expect(res.status).toBe(200);
    expect(res.body.goals).toEqual([
      {
        sessionId: 'alive',
        displayName: null,
        condition: 'keep going',
        iterations: 0,
        setAt: 1000,
        hasActivePrompt: false,
        snapshot: activeGoal('keep going').snapshot,
      },
    ]);

    // An empty page and a page whose probes all failed look identical to the
    // client, so the drop must not be silent.
    // クライアントからは空のページと全問い合わせが失敗したページが同じに見えるので、除外を黙って行ってはならない。
    expect(res.body.droppedCount).toBe(1);
    const logged = vi.mocked(writeStderrLine).mock.calls.map((c) => c[0]);
    expect(logged.join('\n')).toContain('could not probe 1 of 2 session(s)');
    expect(logged.join('\n')).toContain('dead: Session not found: dead');
  });

  // 【補足】全セッションの問い合わせが失敗した場合（全面的な部分障害 brownout）も、goals は空だが
  // droppedCount: 2 として報告されること。
  it('reports a total brownout as dropped rather than as an empty workspace', async () => {
    // Without droppedCount the client cannot tell "no goals" from "we could not
    // ask", and users re-create goals that are already running.
    // droppedCount が無いとクライアントは「Goal が無い」と「問い合わせられなかった」を区別できず、
    // ユーザーが既に動いている Goal を作り直してしまう。
    const app = makeApp({
      listWorkspaceSessions: () => [summary('a'), summary('b')],
      getSessionGoal: async () => {
        throw new Error('agent channel closed');
      },
    });

    const res = await request(app).get('/goals');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ v: 1, goals: [], droppedCount: 2 });
  });

  // 【補足】全問い合わせが成功したときは診断ログを出さないこと（ノイズ防止）。
  it('does not log when every probe succeeds', async () => {
    vi.mocked(writeStderrLine).mockClear();
    const app = makeApp({
      listWorkspaceSessions: () => [summary('s1')],
      getSessionGoal: async () => noGoal,
    });

    await request(app).get('/goals');

    expect(writeStderrLine).not.toHaveBeenCalled();
  });

  // 【補足】各セッションに対して getSessionGoal がちょうど 1 回ずつ、一覧の順に呼び出されること。
  it('probes the live sessions concurrently, one call each', async () => {
    const getSessionGoal = vi.fn(async (_sessionId: string) => noGoal);
    const app = makeApp({
      listWorkspaceSessions: () => [
        summary('s1'),
        summary('s2'),
        summary('s3'),
      ],
      getSessionGoal,
    });

    await request(app).get('/goals');

    expect(getSessionGoal).toHaveBeenCalledTimes(3);
    expect(getSessionGoal.mock.calls.map((c) => c[0])).toEqual([
      's1',
      's2',
      's3',
    ]);
  });

  // 【補足】セッション列挙が boundWorkspace（'/w'）を引数にして行われること（他ワークスペースを混ぜない）。
  it('scopes the listing to the bound workspace', async () => {
    const listWorkspaceSessions = vi.fn(() => []);
    const app = makeApp({
      listWorkspaceSessions,
      getSessionGoal: async () => noGoal,
    });

    await request(app).get('/goals');

    expect(listWorkspaceSessions).toHaveBeenCalledWith(WORKSPACE);
  });

  // 【補足】セッション列挙そのものが例外を投げた場合は、部分結果ではなく 500 goals_read_failed を返すこと。
  it('returns 500 when enumerating sessions throws', async () => {
    const app = makeApp({
      listWorkspaceSessions: () => {
        throw new Error('bridge is shutting down');
      },
      getSessionGoal: async () => noGoal,
    });

    const res = await request(app).get('/goals');

    expect(res.status).toBe(500);
    expect(res.body.code).toBe('goals_read_failed');
  });

  // 【補足】25 セッションあっても同時に問い合わせるのは最大 10 件であること。
  it('caps how many sessions it probes at once', async () => {
    // Every probe is an IPC round-trip to a separate child process. A
    // workspace with many live sessions would otherwise open one per session
    // on every 10s poll from the Goals page.
    // 問い合わせはそれぞれ別の子プロセスへの IPC 往復である。制限しないと、多数のライブセッションを持つ
    // ワークスペースでは、Goals ページの 10 秒ごとのポーリングのたびにセッション数分の問い合わせを開いてしまう。
    // 【補足】inFlight で同時実行数を数え、その最大値 peak が goals.ts の PROBE_CONCURRENCY（10）に
    // 一致することを確認する。
    const sessions = Array.from({ length: 25 }, (_, i) => summary(`s${i}`));
    let inFlight = 0;
    let peak = 0;

    const app = makeApp({
      listWorkspaceSessions: () => sessions,
      getSessionGoal: async (id) => {
        inFlight++;
        peak = Math.max(peak, inFlight);
        // Yield so every probe the pool started is counted as concurrent.
        // ここで制御を譲り、プールが開始したすべての問い合わせが同時実行として数えられるようにする。
        await new Promise((resolve) => setTimeout(resolve, 1));
        inFlight--;
        return activeGoal(`goal ${id}`);
      },
    });

    const res = await request(app).get('/goals');

    expect(res.status).toBe(200);
    // All 25 are still probed — the cap bounds the burst, not the coverage.
    // 25 件すべてが問い合わせられる。上限が抑えるのは一度の同時実行数であって、対象の網羅性ではない。
    expect(res.body.goals).toHaveLength(25);
    expect(peak).toBe(10);
  });

  // 【補足】並列実行でも失敗が原因のセッション（'bad'）に正しく紐づき、成功した 2 件だけが一覧に残ること。
  it('keeps a rejection attributed to the session that caused it', async () => {
    // Index alignment is what lets the drop log name the bad session. A
    // concurrency-limited fan-out that collects results out of order would
    // silently misattribute them.
    // 結果のインデックスが入力と揃っているからこそ、除外ログで不調なセッション名を挙げられる。
    // 並列数制限付きのファンアウトが結果を順不同で集めると、気付かないうちに別のセッションの失敗として
    // 誤って記録してしまう。
    const sessions = [summary('good-1'), summary('bad'), summary('good-2')];
    const app = makeApp({
      listWorkspaceSessions: () => sessions,
      getSessionGoal: async (id) => {
        if (id === 'bad') throw new Error('child is wedged');
        return activeGoal(`goal ${id}`);
      },
    });

    const res = await request(app).get('/goals');

    expect(res.status).toBe(200);
    expect(res.body.droppedCount).toBe(1);
    expect(
      res.body.goals.map((g: { sessionId: string }) => g.sessionId),
    ).toEqual(expect.arrayContaining(['good-1', 'good-2']));
    expect(res.body.goals).toHaveLength(2);
  });
});

// 【補足】ワークスペース指定ルートのテスト用ランタイム定義。
// - trusted: 信頼済みか（false なら 403）
// - provenance: 'live-conversation' なら Conversations（Live 会話）用の内部ランタイム
// - generationGuard: 世代ガード（閉じると 503）
// - state: 'draining'（停止処理中）なら利用不可
interface QualifiedGoalsRuntime {
  workspaceId: string;
  workspaceCwd: string;
  trusted: boolean;
  bridge: GoalsSessionBridge;
  provenance?: 'live-conversation';
  generationGuard?: ReturnType<typeof createWorkspaceGenerationGuard>;
  state?: 'active' | 'draining';
}

/** Both surfaces on one app, as in the real server: the primary behind
 * `/goals`, every registered workspace behind the qualified route.
 * （本番サーバーと同様に 2 つの窓口を 1 つのアプリに載せる: プライマリは `/goals` の背後に、
 * 登録済みの全ワークスペースはワークスペース指定ルートの背後に置く）
 * 【補足】WorkspaceRegistry は必要なメソッドだけを持つ偽物で、配列の先頭がプライマリになる。
 * entries の `internal` は getter（アクセスのたびに provenance から計算されるプロパティ）。 */
function makeQualifiedApp(
  runtimes: QualifiedGoalsRuntime[],
  options?: { conversationRuntimeActivity?: ConversationRuntimeActivityGate },
) {
  const entries = runtimes.map((runtime, index) => ({
    workspaceId: runtime.workspaceId,
    workspaceCwd: runtime.workspaceCwd,
    primary: index === 0,
    get internal() {
      return runtime.provenance === 'live-conversation';
    },
    state: runtime.state ?? ('active' as const),
    current: { runtime },
  }));
  const workspaceRegistry = {
    listEntries: () => entries.filter((entry) => !entry.internal),
    // The real registry hides internal entries from the plain accessors;
    // only the managed pair sees them (workspace-registry.ts).
    // 本物のレジストリは通常のアクセサーからは内部エントリを隠し、managed 系の 2 つだけがそれを
    // 参照できる（workspace-registry.ts）。
    getEntryByWorkspaceId: (id: string) =>
      entries.find((entry) => entry.workspaceId === id && !entry.internal),
    getEntryByWorkspaceCwd: (cwd: string) =>
      entries.find((entry) => entry.workspaceCwd === cwd && !entry.internal),
    getManagedEntryByWorkspaceId: (id: string) =>
      entries.find((entry) => entry.workspaceId === id),
    getManagedEntryByWorkspaceCwd: (cwd: string) =>
      entries.find((entry) => entry.workspaceCwd === cwd),
  } as unknown as WorkspaceRegistry;
  const app = express();
  registerGoalsRoutes(app, {
    boundWorkspace: runtimes[0]!.workspaceCwd,
    bridge: runtimes[0]!.bridge,
  });
  registerWorkspaceQualifiedGoalsRoutes(app, {
    workspaceRegistry,
    ...(options?.conversationRuntimeActivity
      ? { conversationRuntimeActivity: options.conversationRuntimeActivity }
      : {}),
  });
  return app;
}

// 【補足】ワークスペース指定ルートの URL を組み立てるヘルパー。
const qualified = (id: string) => `/workspaces/${id}/goals`;

describe('GET /workspaces/:workspace/goals', () => {
  // 【補足】プライマリ（'primary goal' を返す）とセカンダリ（'secondary goal' を返す）のブリッジスタブ。
  // どちらのブリッジが使われたかを Goal の condition で判別できるようにしている。
  const primaryBridge = (): GoalsSessionBridge => ({
    listWorkspaceSessions: vi.fn(() => [summary('p1')]),
    getSessionGoal: async () => activeGoal('primary goal'),
  });
  const secondaryBridge = (): GoalsSessionBridge => ({
    listWorkspaceSessions: vi.fn(() => [
      summary('s1', { workspaceCwd: '/w-secondary' }),
    ]),
    getSessionGoal: async () => activeGoal('secondary goal'),
  });

  // 【補足】ワークスペース id で指定したセカンダリの Goal だけが返り、プライマリの Goal が混ざらないこと。
  it('lists the targeted workspace goals, not the primary ones', async () => {
    const secondary = secondaryBridge();
    const app = makeQualifiedApp([
      {
        workspaceId: 'id-primary',
        workspaceCwd: WORKSPACE,
        trusted: true,
        bridge: primaryBridge(),
      },
      {
        workspaceId: 'id-secondary',
        workspaceCwd: '/w-secondary',
        trusted: true,
        bridge: secondary,
      },
    ]);

    const res = await request(app).get(qualified('id-secondary'));

    expect(res.status).toBe(200);
    expect(res.body.goals).toHaveLength(1);
    expect(res.body.goals[0]).toMatchObject({
      sessionId: 's1',
      condition: 'secondary goal',
    });
    expect(res.body.droppedCount).toBe(0);
    // The real bridge returns [] for any cwd but its own, so a wrong cwd
    // would silently list nothing — pin the cwd the route hands over.
    // 本物のブリッジは自分以外の cwd に対しては [] を返すので、cwd を間違えると黙って何も
    // 一覧されなくなる。ルートが渡す cwd を固定して検証する。
    expect(secondary.listWorkspaceSessions).toHaveBeenCalledWith(
      '/w-secondary',
    );
  });

  // 【補足】両窓口を同じアプリに登録しても、GET /goals はプライマリワークスペースだけを対象にすること。
  it('keeps the primary surface scoped to the primary workspace', async () => {
    const primary = primaryBridge();
    const app = makeQualifiedApp([
      {
        workspaceId: 'id-primary',
        workspaceCwd: WORKSPACE,
        trusted: true,
        bridge: primary,
      },
      {
        workspaceId: 'id-secondary',
        workspaceCwd: '/w-secondary',
        trusted: true,
        bridge: secondaryBridge(),
      },
    ]);

    const res = await request(app).get('/goals');

    expect(res.status).toBe(200);
    expect(res.body.goals).toHaveLength(1);
    expect(res.body.goals[0].condition).toBe('primary goal');
    // Pin the scoping decision itself: the primary route must enumerate the
    // primary cwd, not the secondary's (the real bridge returns [] otherwise).
    // スコープの判断そのものを固定する: プライマリ用ルートはセカンダリではなくプライマリの cwd を
    // 列挙しなければならない（そうでないと本物のブリッジは [] を返す）。
    expect(primary.listWorkspaceSessions).toHaveBeenCalledWith(WORKSPACE);
  });

  // 【補足】プライマリワークスペースもワークスペース指定ルートから id で参照できること。
  it('resolves the primary workspace by id too', async () => {
    const app = makeQualifiedApp([
      {
        workspaceId: 'id-primary',
        workspaceCwd: WORKSPACE,
        trusted: true,
        bridge: primaryBridge(),
      },
    ]);

    const res = await request(app).get(qualified('id-primary'));

    expect(res.status).toBe(200);
    expect(res.body.goals[0].condition).toBe('primary goal');
  });

  // 【補足】:workspace には id だけでなく URL エンコードした絶対パスも指定でき、その cwd のランタイムに解決されること。
  it('resolves a workspace by absolute path selector', async () => {
    const secondary = secondaryBridge();
    const app = makeQualifiedApp([
      {
        workspaceId: 'id-primary',
        workspaceCwd: WORKSPACE,
        trusted: true,
        bridge: primaryBridge(),
      },
      {
        workspaceId: 'id-secondary',
        workspaceCwd: '/w-secondary',
        trusted: true,
        bridge: secondary,
      },
    ]);

    const res = await request(app).get(
      `/workspaces/${encodeURIComponent('/w-secondary')}/goals`,
    );

    expect(res.status).toBe(200);
    expect(res.body.goals[0].condition).toBe('secondary goal');
    expect(secondary.listWorkspaceSessions).toHaveBeenCalledWith(
      '/w-secondary',
    );
  });

  // 【補足】登録されていない id は 400 workspace_mismatch になること（プライマリへフォールバックしない）。
  it('rejects an unregistered selector with workspace_mismatch', async () => {
    const app = makeQualifiedApp([
      {
        workspaceId: 'id-primary',
        workspaceCwd: WORKSPACE,
        trusted: true,
        bridge: primaryBridge(),
      },
    ]);

    const res = await request(app).get(qualified('not-registered'));

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('workspace_mismatch');
  });

  // 【補足】未信頼ワークスペースは 403 untrusted_workspace で拒否し、セッション列挙も行わないこと。
  it('rejects an untrusted workspace without probing its sessions', async () => {
    const listWorkspaceSessions = vi.fn(() => []);
    const app = makeQualifiedApp([
      {
        workspaceId: 'id-primary',
        workspaceCwd: WORKSPACE,
        trusted: true,
        bridge: primaryBridge(),
      },
      {
        workspaceId: 'id-untrusted',
        workspaceCwd: '/w-untrusted',
        trusted: false,
        bridge: {
          listWorkspaceSessions,
          getSessionGoal: async () => noGoal,
        },
      },
    ]);

    const res = await request(app).get(qualified('id-untrusted'));

    expect(res.status).toBe(403);
    expect(res.body.code).toBe('untrusted_workspace');
    expect(listWorkspaceSessions).not.toHaveBeenCalled();
  });

  // 【補足】対象ランタイムが draining（停止処理中）なら 503 workspace_runtime_unavailable を返すこと。
  it('answers 503 when the targeted runtime is not active', async () => {
    const app = makeQualifiedApp([
      {
        workspaceId: 'id-primary',
        workspaceCwd: WORKSPACE,
        trusted: true,
        bridge: primaryBridge(),
      },
      {
        workspaceId: 'id-draining',
        workspaceCwd: '/w-draining',
        trusted: true,
        state: 'draining',
        bridge: secondaryBridge(),
      },
    ]);

    const res = await request(app).get(qualified('id-draining'));

    expect(res.status).toBe(503);
    expect(res.body.code).toBe('workspace_runtime_unavailable');
  });

  // 【補足】プライマリ用と同じ世代ガードの検証をワークスペース指定ルートでも行う。問い合わせ中に
  // セカンダリの世代を閉じると、古い結果を返さず 503 になること。
  it('does not return goals after the runtime generation closes', async () => {
    let releaseGoal!: (goal: BridgeSessionGoal) => void;
    const pendingGoal = new Promise<BridgeSessionGoal>((resolve) => {
      releaseGoal = resolve;
    });
    const generationGuard = createWorkspaceGenerationGuard();
    const getSessionGoal = vi.fn(() => pendingGoal);
    const app = makeQualifiedApp([
      {
        workspaceId: 'id-primary',
        workspaceCwd: WORKSPACE,
        trusted: true,
        bridge: primaryBridge(),
      },
      {
        workspaceId: 'id-secondary',
        workspaceCwd: '/w-secondary',
        trusted: true,
        generationGuard,
        bridge: {
          listWorkspaceSessions: () => [
            summary('s1', { workspaceCwd: '/w-secondary' }),
          ],
          getSessionGoal,
        },
      },
    ]);

    const response = request(app)
      .get(qualified('id-secondary'))
      .then((result) => result);
    await vi.waitFor(() => expect(getSessionGoal).toHaveBeenCalledOnce());
    generationGuard.close();
    releaseGoal(activeGoal('stale goal'));
    const res = await response;

    expect(res.status).toBe(503);
    expect(res.body.code).toBe('workspace_runtime_unavailable');
  });

  // 【補足】ワークスペース指定ルートでも agent-host セッションは問い合わせ対象外になること。
  it('filters the hidden agent host on the qualified surface too', async () => {
    const getSessionGoal = vi.fn(async () => noGoal);
    const app = makeQualifiedApp([
      {
        workspaceId: 'id-primary',
        workspaceCwd: WORKSPACE,
        trusted: true,
        bridge: primaryBridge(),
      },
      {
        workspaceId: 'id-secondary',
        workspaceCwd: '/w-secondary',
        trusted: true,
        bridge: {
          listWorkspaceSessions: () => [
            summary('visible', { workspaceCwd: '/w-secondary' }),
            summary('agent-host', {
              workspaceCwd: '/w-secondary',
              sourceType: 'agent-host',
            }),
          ],
          getSessionGoal,
        },
      },
    ]);

    const res = await request(app).get(qualified('id-secondary'));

    expect(res.status).toBe(200);
    expect(getSessionGoal).toHaveBeenCalledOnce();
    expect(getSessionGoal).toHaveBeenCalledWith('visible');
  });

  // 【補足】ワークスペース指定ルートで問い合わせが失敗した場合、除外ログのラベルに解決済みの
  // ワークスペース id を含むルート名が入ること（どのプロジェクトで失敗したか運用者が分かるように）。
  it('drops failed probes and attributes the log to the qualified route', async () => {
    vi.mocked(writeStderrLine).mockClear();
    const app = makeQualifiedApp([
      {
        workspaceId: 'id-primary',
        workspaceCwd: WORKSPACE,
        trusted: true,
        bridge: primaryBridge(),
      },
      {
        workspaceId: 'id-secondary',
        workspaceCwd: '/w-secondary',
        trusted: true,
        bridge: {
          listWorkspaceSessions: () => [
            summary('dead', { workspaceCwd: '/w-secondary' }),
            summary('alive', { workspaceCwd: '/w-secondary' }),
          ],
          getSessionGoal: async (id) => {
            if (id === 'dead') throw new Error('Session not found: dead');
            return activeGoal('keep going');
          },
        },
      },
    ]);

    const res = await request(app).get(qualified('id-secondary'));

    expect(res.status).toBe(200);
    expect(res.body.droppedCount).toBe(1);
    expect(res.body.goals).toHaveLength(1);
    const logged = vi.mocked(writeStderrLine).mock.calls.map((c) => c[0]);
    // The label carries the resolved workspace id so an operator can tell
    // which project's listing dropped probes.
    // ラベルには解決済みのワークスペース id が入るので、運用者はどのプロジェクトの一覧で問い合わせが
    // 除外されたかを判別できる。
    expect(logged.join('\n')).toContain(
      'GET /workspaces/id-secondary/goals could not probe 1 of 2 session(s)',
    );
  });

  // 【補足】live-conversation（Conversations 用内部ランタイム）でも、アクティビティゲートが提供されていれば
  // 読み取り専用で一覧できること。内部エントリは managed 系アクセサーで解決される。
  it('lists a live-conversation workspace read-only', async () => {
    const app = makeQualifiedApp(
      [
        {
          workspaceId: 'id-primary',
          workspaceCwd: WORKSPACE,
          trusted: true,
          bridge: primaryBridge(),
        },
        {
          workspaceId: 'id-conversations',
          workspaceCwd: '/w-conversations',
          trusted: true,
          provenance: 'live-conversation',
          bridge: {
            listWorkspaceSessions: () => [
              summary('live-1', { workspaceCwd: '/w-conversations' }),
            ],
            getSessionGoal: async () => activeGoal('conversation goal'),
          },
        },
      ],
      { conversationRuntimeActivity: new ConversationRuntimeActivityGate() },
    );

    const res = await request(app).get(qualified('id-conversations'));

    expect(res.status).toBe(200);
    expect(res.body.goals[0].condition).toBe('conversation goal');
  });

  it('answers 503 daemon_draining for a live-conversation listing once the gate is sealed', async () => {
    // The listing must run INSIDE the gate: a drain that seals the gate
    // refuses new work with the declared 503 instead of shutting the bridge
    // down under an in-flight probe fan-out (a partial 200 page). Removing
    // the gate.run() wrap reds this case.
    // 一覧処理はゲートの「内側」で実行されなければならない。ゲートを封印するドレイン処理は、
    // 実行中の問い合わせファンアウトの最中にブリッジを停止させる（部分的な 200 ページになる）のではなく、
    // 宣言どおりの 503 で新しい処理を拒否する。gate.run() による包み込みを外すとこのケースは失敗する。
    // 【補足】先に gate.sealAndWait() で封印してからリクエストし、503 daemon_draining を確認する。
    const gate = new ConversationRuntimeActivityGate();
    const app = makeQualifiedApp(
      [
        {
          workspaceId: 'id-primary',
          workspaceCwd: WORKSPACE,
          trusted: true,
          bridge: primaryBridge(),
        },
        {
          workspaceId: 'id-conversations',
          workspaceCwd: '/w-conversations',
          trusted: true,
          provenance: 'live-conversation',
          bridge: {
            listWorkspaceSessions: () => [
              summary('live-1', { workspaceCwd: '/w-conversations' }),
            ],
            getSessionGoal: async () => activeGoal('conversation goal'),
          },
        },
      ],
      { conversationRuntimeActivity: gate },
    );
    await gate.sealAndWait();

    const res = await request(app).get(qualified('id-conversations'));

    expect(res.status).toBe(503);
    expect(res.body.code).toBe('daemon_draining');
  });

  it('makes a drain wait for an in-flight live-conversation listing', async () => {
    // The sealed-before case proves refusal; this one proves the drain
    // actually COUNTS the listing: sealAndWait() must stay pending while a
    // probe is in flight, then the listing completes with a full page.
    // Without the gate.run() wrap the seal resolves immediately (active 0)
    // and this case reds.
    // 先に封印するケースは拒否を証明する。このケースはドレインが一覧処理を実際に「数えている」ことを証明する:
    // 問い合わせ実行中は sealAndWait() が保留のままでなければならず、その後一覧は完全なページで完了する。
    // gate.run() による包み込みが無いと、封印は即座に解決して（実行中 0 件）このケースは失敗する。
    // 【補足】手順: (1) getSessionGoal を blocked Promise で止める → (2) 実行中になるまで待つ →
    // (3) sealAndWait() を開始し、10ms 待っても sealed が false のままであることを確認 →
    // (4) release() で問い合わせを完了させ、一覧が 200・1 件で返り、ドレインも完了することを確認。
    const gate = new ConversationRuntimeActivityGate();
    let inFlight = false;
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const app = makeQualifiedApp(
      [
        {
          workspaceId: 'id-primary',
          workspaceCwd: WORKSPACE,
          trusted: true,
          bridge: primaryBridge(),
        },
        {
          workspaceId: 'id-conversations',
          workspaceCwd: '/w-conversations',
          trusted: true,
          provenance: 'live-conversation',
          bridge: {
            listWorkspaceSessions: () => [
              summary('live-1', { workspaceCwd: '/w-conversations' }),
            ],
            getSessionGoal: async () => {
              inFlight = true;
              await blocked;
              return activeGoal('conversation goal');
            },
          },
        },
      ],
      { conversationRuntimeActivity: gate },
    );

    // supertest is a thenable: attach immediately so the request fires.
    // supertest は thenable（then を持つオブジェクト）なので、すぐに then を付けてリクエストを発火させる。
    // 【補足】supertest は then() が呼ばれた時点で初めてリクエストを送信する遅延実行のため、
    // await せずに並行で進めたい場合はこうして明示的に then を付ける。
    const listing = request(app)
      .get(qualified('id-conversations'))
      .then((res) => res);
    await vi.waitFor(() => expect(inFlight).toBe(true));

    let sealed = false;
    const drain = gate.sealAndWait().then(() => {
      sealed = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(sealed).toBe(false);

    release();
    const res = await listing;
    await drain;

    expect(res.status).toBe(200);
    expect(res.body.goals).toHaveLength(1);
    expect(res.body.goals[0].condition).toBe('conversation goal');
    expect(res.body.droppedCount).toBe(0);
  });

  it('answers 503 conversation_runtime_unavailable for a live-conversation listing without a gate', async () => {
    // Mirrors the qualified scheduled-tasks surface: an active Conversations
    // runtime cannot be listed when the daemon wired no activity gate.
    // ワークスペース指定の scheduled-tasks 窓口と同じ扱い: デーモンがアクティビティゲートを接続していない
    // 場合、稼働中の Conversations ランタイムは一覧できない。
    const app = makeQualifiedApp([
      {
        workspaceId: 'id-primary',
        workspaceCwd: WORKSPACE,
        trusted: true,
        bridge: primaryBridge(),
      },
      {
        workspaceId: 'id-conversations',
        workspaceCwd: '/w-conversations',
        trusted: true,
        provenance: 'live-conversation',
        bridge: {
          listWorkspaceSessions: () => [],
          getSessionGoal: async () => noGoal,
        },
      },
    ]);

    const res = await request(app).get(qualified('id-conversations'));

    expect(res.status).toBe(503);
    expect(res.body.code).toBe('conversation_runtime_unavailable');
  });

  // 【補足】Conversations ランタイムが draining 状態なら、ランタイム解決の段階
  // （workspace-route-runtime.ts の resolveWorkspaceRuntimeWithLiveCompatibilityFromParam()）で
  // 503 conversation_runtime_unavailable を返すこと。
  it('answers 503 conversation_runtime_unavailable when the Conversations runtime is not active', async () => {
    const app = makeQualifiedApp([
      {
        workspaceId: 'id-primary',
        workspaceCwd: WORKSPACE,
        trusted: true,
        bridge: primaryBridge(),
      },
      {
        workspaceId: 'id-conversations',
        workspaceCwd: '/w-conversations',
        trusted: true,
        provenance: 'live-conversation',
        state: 'draining',
        bridge: {
          listWorkspaceSessions: () => [],
          getSessionGoal: async () => noGoal,
        },
      },
    ]);

    const res = await request(app).get(qualified('id-conversations'));

    expect(res.status).toBe(503);
    expect(res.body.code).toBe('conversation_runtime_unavailable');
  });
});
