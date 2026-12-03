import { expect, test } from '@playwright/test';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
} from './utils/mockDaemon';

// 【補足】このファイルの役割: セッション一覧の更新方式に関する Playwright E2E テスト。
// デーモンが 'workspace_session_live_state' 機能を持つ場合、Web Shell は重い「全セッション一覧」
// （/workspaces/:cwd/sessions）を定期ポーリングせず、軽量な /sessions/live-state（実行中かどうか等の
// 変化しやすい状態だけ）をポーリングすることを確認する。
// 後半の 4 テストは UI ではなく、./utils/mockDaemon.ts のモックデーモン自体が本物のデーモンと同じく
// ワークスペース単位でセッションを絞り込み、不正なクエリやパスを正しく扱うかを、ブラウザー内の fetch で直接検証する
// （モックの挙動がずれると他の E2E テストの信頼性が落ちるため）。

// 【補足】1. 初回表示で全一覧は 1 回だけ取得し、その後は live-state だけが繰り返し要求される。
// 2. 「Channels」タブ（セッションの出所 source の切り替え）を押すと、条件が変わるので全一覧を 1 回だけ再取得し、
//    その後はまた live-state だけがポーリングされる。
test('uses live-state instead of polling the full session catalog @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario({
    capabilities: {
      features: [
        'session_events',
        'session_source_metadata',
        'workspace_session_live_state',
      ],
    },
  });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  // 【補足】モックデーモンが記録した要求から、全一覧（旧形式 /workspace/... と新形式 /workspaces/... の両方）と
  // live-state の GET 回数を数える関数。expect.poll に渡して「回数が条件を満たすまで待つ」のに使う。
  const fullCatalogRequests = () =>
    daemon.requests.filter(
      (request) =>
        request.method === 'GET' &&
        (/^\/workspace\/.+\/sessions\/?$/.test(request.path) ||
          /^\/workspaces\/[^/]+\/sessions\/?$/.test(request.path)),
    ).length;
  const liveStateRequests = () =>
    daemon.requests.filter(
      (request) =>
        request.method === 'GET' &&
        /^\/workspaces\/[^/]+\/sessions\/live-state\/?$/.test(request.path),
    ).length;

  await page.goto(`/session/${encodeURIComponent(scenario.sessionId)}`);
  await expect(
    page.locator('[data-web-shell-root]:not([data-web-shell-gate])'),
  ).toBeVisible();
  await expect.poll(liveStateRequests).toBeGreaterThanOrEqual(2);
  // StrictMode can start both live-state requests before catalog staging.
  // （React の StrictMode は開発時にエフェクトを 2 回実行するため、全一覧の準備より前に live-state 要求が
  // 2 回飛ぶことがある。そのため live-state の回数だけでは順序を仮定せず、全一覧の要求が出るのも別に待つ）
  await expect.poll(fullCatalogRequests).toBeGreaterThan(0);
  const settledCatalogRequests = fullCatalogRequests();
  const settledLiveStateRequests = liveStateRequests();
  expect(settledCatalogRequests).toBe(1);

  await expect
    .poll(liveStateRequests)
    .toBeGreaterThan(settledLiveStateRequests);
  expect(fullCatalogRequests()).toBe(settledCatalogRequests);

  await page.getByRole('button', { name: 'Channels', exact: true }).click();
  await expect.poll(fullCatalogRequests).toBe(settledCatalogRequests + 1);
  const requestsAfterSourceChange = fullCatalogRequests();
  const liveRequestsAfterSourceChange = liveStateRequests();

  await expect
    .poll(liveStateRequests)
    .toBeGreaterThan(liveRequestsAfterSourceChange);
  expect(fullCatalogRequests()).toBe(requestsAfterSourceChange);
});

// 【補足】2 つのワークスペースにそれぞれセッションがあるとき、live-state API が要求された
// ワークスペースのセッションだけを返すことを検証する（モックデーモンの契約確認）。
test('scopes live-state sessions to the requested workspace', async ({
  page,
}, testInfo) => {
  const primaryCwd = '/tmp/qwen-live-primary';
  const secondaryCwd = '/tmp/qwen-live-secondary';
  const sessions = [
    {
      sessionId: 'primary-live',
      workspaceCwd: primaryCwd,
      createdAt: '2026-07-03T00:00:00.000Z',
      updatedAt: '2026-07-03T00:00:00.000Z',
      displayName: 'Primary live',
      clientCount: 1,
      hasActivePrompt: false,
    },
    {
      sessionId: 'secondary-live',
      workspaceCwd: secondaryCwd,
      createdAt: '2026-07-03T00:00:00.000Z',
      updatedAt: '2026-07-03T00:00:00.000Z',
      displayName: 'Secondary live',
      clientCount: 1,
      hasActivePrompt: false,
    },
  ] satisfies DaemonSessionSummary[];
  // 【補足】`satisfies` は「この値が型に適合するか検査するが、変数の型自体はリテラルから推論されたまま
  // にする」TypeScript の演算子。型注釈（: T）と違い、より具体的な型情報を失わない。
  const scenario = createWebShellDaemonScenario({
    workspaceCwd: primaryCwd,
    sessionId: 'primary-live',
    displayName: 'Primary live',
    sessions,
    capabilities: {
      features: [
        'session_events',
        'session_source_metadata',
        'workspace_session_live_state',
      ],
      workspaces: [
        {
          id: 'primary',
          cwd: primaryCwd,
          primary: true,
          trusted: true,
        },
        {
          id: 'secondary',
          cwd: secondaryCwd,
          primary: false,
          trusted: true,
        },
      ],
    },
  });
  await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  const baseURL = String(testInfo.project.use.baseURL);

  // 【補足】page.evaluate 内（ブラウザー側）で fetch するので、要求は page.route のモックに横取りされる。
  // Node 側から直接 fetch するとモックを通らない点に注意。
  const primaryState = await page.evaluate(
    async ({ baseURL, cwd }) => {
      const response = await fetch(
        `${baseURL}/workspaces/${encodeURIComponent(cwd)}/sessions/live-state`,
      );
      return response.json();
    },
    { baseURL, cwd: primaryCwd },
  );
  const secondaryState = await page.evaluate(
    async ({ baseURL, cwd }) => {
      const response = await fetch(
        `${baseURL}/workspaces/${encodeURIComponent(cwd)}/sessions/live-state`,
      );
      return response.json();
    },
    { baseURL, cwd: secondaryCwd },
  );

  expect(primaryState.sessions.map((session) => session.sessionId)).toEqual([
    'primary-live',
  ]);
  expect(secondaryState.sessions.map((session) => session.sessionId)).toEqual([
    'secondary-live',
  ]);
});

// 【補足】全一覧 API の 3 種類の問い合わせがワークスペース単位で絞り込まれることを検証する:
// - クエリなし: そのワークスペースの全セッション
// - ?sourceType=scheduled_task: スケジュールタスク由来のセッションだけ
// - ?view=organized&group=pinned: ピン留めされたセッションだけ
// 6 つの要求は Promise.all で並行に投げ、分割代入で結果を受け取る。
test('scopes full and pinned sessions to the requested workspace', async ({
  page,
}, testInfo) => {
  const primaryCwd = '/tmp/qwen-catalog-primary';
  const secondaryCwd = '/tmp/qwen-catalog-secondary';
  const sessions = [
    {
      sessionId: 'primary-regular',
      workspaceCwd: primaryCwd,
      createdAt: '2026-07-03T00:00:00.000Z',
      updatedAt: '2026-07-03T00:00:00.000Z',
      displayName: 'Primary regular',
      clientCount: 0,
      sourceType: 'scheduled_task',
    },
    {
      sessionId: 'primary-pinned',
      workspaceCwd: primaryCwd,
      createdAt: '2026-07-03T00:00:00.000Z',
      updatedAt: '2026-07-03T00:00:00.000Z',
      displayName: 'Primary pinned',
      clientCount: 0,
      isPinned: true,
      sourceType: 'scheduled_task',
    },
    {
      sessionId: 'primary-default',
      workspaceCwd: primaryCwd,
      createdAt: '2026-07-03T00:00:00.000Z',
      updatedAt: '2026-07-03T00:00:00.000Z',
      displayName: 'Primary default',
      clientCount: 0,
    },
    {
      sessionId: 'secondary-regular',
      workspaceCwd: secondaryCwd,
      createdAt: '2026-07-03T00:00:00.000Z',
      updatedAt: '2026-07-03T00:00:00.000Z',
      displayName: 'Secondary regular',
      clientCount: 0,
      sourceType: 'scheduled_task',
    },
    {
      sessionId: 'secondary-pinned',
      workspaceCwd: secondaryCwd,
      createdAt: '2026-07-03T00:00:00.000Z',
      updatedAt: '2026-07-03T00:00:00.000Z',
      displayName: 'Secondary pinned',
      clientCount: 0,
      isPinned: true,
      sourceType: 'scheduled_task',
    },
    {
      sessionId: 'secondary-default',
      workspaceCwd: secondaryCwd,
      createdAt: '2026-07-03T00:00:00.000Z',
      updatedAt: '2026-07-03T00:00:00.000Z',
      displayName: 'Secondary default',
      clientCount: 0,
    },
  ] satisfies DaemonSessionSummary[];
  const scenario = createWebShellDaemonScenario({
    workspaceCwd: primaryCwd,
    sessionId: 'primary-regular',
    displayName: 'Primary regular',
    sessions,
    capabilities: {
      features: ['session_events', 'session_source_metadata'],
      workspaces: [
        {
          id: 'primary',
          cwd: primaryCwd,
          primary: true,
          trusted: true,
        },
        {
          id: 'secondary',
          cwd: secondaryCwd,
          primary: false,
          trusted: true,
        },
      ],
    },
  });
  await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  const baseURL = String(testInfo.project.use.baseURL);

  const fetchSessions = (cwd: string, query: string) =>
    page.evaluate(
      async ({ baseURL, cwd, query }) => {
        const response = await fetch(
          `${baseURL}/workspaces/${encodeURIComponent(cwd)}/sessions${query}`,
        );
        return response.json();
      },
      { baseURL, cwd, query },
    ) as Promise<{ sessions: DaemonSessionSummary[] }>;

  const [
    primaryCatalog,
    secondaryCatalog,
    primaryScheduled,
    secondaryScheduled,
    primaryPinned,
    secondaryPinned,
  ] = await Promise.all([
    fetchSessions(primaryCwd, ''),
    fetchSessions(secondaryCwd, ''),
    fetchSessions(primaryCwd, '?sourceType=scheduled_task'),
    fetchSessions(secondaryCwd, '?sourceType=scheduled_task'),
    fetchSessions(primaryCwd, '?view=organized&group=pinned'),
    fetchSessions(secondaryCwd, '?view=organized&group=pinned'),
  ]);

  expect(primaryCatalog.sessions.map((session) => session.sessionId)).toEqual([
    'primary-regular',
    'primary-pinned',
    'primary-default',
  ]);
  expect(secondaryCatalog.sessions.map((session) => session.sessionId)).toEqual(
    ['secondary-regular', 'secondary-pinned', 'secondary-default'],
  );
  expect(primaryScheduled.sessions.map((session) => session.sessionId)).toEqual(
    ['primary-regular', 'primary-pinned'],
  );
  expect(
    secondaryScheduled.sessions.map((session) => session.sessionId),
  ).toEqual(['secondary-regular', 'secondary-pinned']);
  expect(primaryPinned.sessions.map((session) => session.sessionId)).toEqual([
    'primary-pinned',
  ]);
  expect(secondaryPinned.sessions.map((session) => session.sessionId)).toEqual([
    'secondary-pinned',
  ]);
});

// 【補足】group=pinned は view=organized と組み合わせる必要があり、単独で指定すると
// 本物のデーモンと同じ 400 エラー（code: invalid_session_group_filter）を返すことを検証する。
test('rejects pinned session requests without the organized view', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  const baseURL = String(testInfo.project.use.baseURL);

  const result = await page.evaluate(
    async ({ baseURL, cwd }) => {
      const response = await fetch(
        `${baseURL}/workspaces/${encodeURIComponent(cwd)}/sessions?group=pinned`,
      );
      return {
        status: response.status,
        body: await response.json(),
      };
    },
    { baseURL, cwd: scenario.workspaceCwd },
  );

  expect(result).toEqual({
    status: 400,
    body: {
      error: '`group` requires `view=organized`',
      code: 'invalid_session_group_filter',
    },
  });
});

// 【補足】不正なパーセントエンコーディング（%E0%A4%A は UTF-8 として壊れている）を含むパスでも
// モックデーモンが例外で落ちず、セッション一覧の要求として記録もしない（＝処理対象外として扱う）ことを検証する。
// fetch の失敗は .catch(() => {}) で握りつぶし、テストを止めないようにしている。
test('ignores malformed workspace session route encodings', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  const baseURL = String(testInfo.project.use.baseURL);

  await page.evaluate(async (baseURL) => {
    await fetch(`${baseURL}/workspaces/%E0%A4%A/sessions`).catch(() => {});
  }, baseURL);

  expect(daemon.requests).not.toContainEqual(
    expect.objectContaining({
      method: 'GET',
      path: '/workspaces/%E0%A4%A/sessions',
    }),
  );
});
