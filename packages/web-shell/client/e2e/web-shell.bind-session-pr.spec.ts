// 【補足】このファイルの役割: セッションに GitHub の Pull Request（PR）を紐づける「Bind PR」機能の E2E テスト。
// Session Overview パネル（セッション一覧表）の各行の「Bind PR」から URL または PR 番号を入力すると、
// PATCH /session/<id>/metadata（または /workspaces/<cwd>/session/<id>/metadata）に { pr: {...} } が送られ、
// 行に #番号 のバッジが表示される。
// 前半は UI 操作の検証、後半は fetch で直接 PATCH を送り、モックデーモン（./utils/mockDaemon.ts）が
// 本番のルート（ワークスペース所有者チェック・入力検証・マージ方式の更新）を忠実に再現していることを確かめる。
// モックの忠実度が低いと、他のテストが本番と違う前提で書かれてしまうため。
import { expect, test, type Page } from '@playwright/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  type MockDaemonController,
} from './utils/mockDaemon';

const workspaceCwd = '/tmp/bind-session-pr-e2e/project';
const prUrl = 'https://github.com/example/repo/pull/16865';
const sessions = ['bind-current', 'bind-other'].map((sessionId) => ({
  sessionId,
  displayName:
    sessionId === 'bind-current' ? 'Current fixture' : 'Other fixture',
  workspaceCwd,
  clientCount: 1,
  hasActivePrompt: false,
  updatedAt: '2026-11-11T00:00:00.000Z',
  prs: [],
}));

// 【補足】beforeEach で生成し、各テストから送信リクエストやシナリオ状態を参照するためのモックデーモン。
let daemon: MockDaemonController;

// 【補足】各テストの前に、2 セッション（現在 / その他）とオープン PR #16865 を持つシナリオを用意し、
// ホームの「More」→「Session Overview」でセッション一覧パネルを開いておく。
test.beforeEach(async ({ page }, testInfo) => {
  const scenario = createWebShellDaemonScenario({
    workspaceCwd,
    sessionId: 'bind-current',
    displayName: 'Current fixture',
    // The scenario keeps the array by reference and the metadata PATCH
    // handler replaces entries, so give each test its own copy.
    // （訳）シナリオは配列を参照のまま保持し、メタデータ PATCH のハンドラーが要素を置き換えるので、
    // テストごとに独立したコピーを渡す（前のテストの紐づけ結果が次のテストに漏れないようにする）。
    sessions: sessions.map((session) => ({ ...session, prs: [] })),
    capabilities: {
      features: [
        'session_events',
        'session_source_metadata',
        'workspace_session_live_state',
        'workspace_session_metadata',
        'workspace_qualified_rest_core',
      ],
    },
    gitHubPrs: {
      v: 1,
      workspaceCwd,
      available: true,
      pullRequests: [
        {
          number: 16865,
          title: 'feat: bindable PR',
          url: prUrl,
          author: 'octocat',
          headRefName: 'feat/bindable',
          state: 'open',
          reviewDecision: 'approved',
          checks: 'passing',
          updatedAt: 1_800_000_000,
        },
      ],
    },
  });
  daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'More', exact: true }).click();
  await page
    .getByRole('button', { name: 'Session Overview', exact: true })
    .click();
  await expect(
    page
      .locator('[data-web-shell-session-panel]')
      .getByRole('button', { name: 'Current fixture', exact: true }),
  ).toBeVisible();
});

// 【補足】モックが受け取ったリクエストのうち、メタデータ更新の PATCH だけを抽出する。
function metadataPatches() {
  return daemon.requests.filter(
    (request) =>
      request.method === 'PATCH' && /\/metadata\/?$/.test(request.path),
  );
}

// 【補足】指定した行の「Bind PR」ボタンを押し、入力欄が表示されたらそのロケーターを返す。
async function openBindDialog(page: Page, rowName: string) {
  const row = page
    .locator('[data-web-shell-session-panel] tbody tr')
    .filter({ hasText: rowName });
  await row.getByRole('button', { name: 'Bind PR', exact: true }).click();
  const input = page.locator('input[aria-label="Bind PR"]');
  await expect(input).toBeVisible();
  return input;
}

test('binds a URL to the current session and refreshes the badge @smoke', async ({
  page,
}) => {
  // 【補足】現在のセッションに URL で紐づけると PATCH が 1 回送られ、ダイアログが閉じて行に #16865 が出る。
  const input = await openBindDialog(page, 'Current fixture');
  await input.fill(prUrl);
  await page.getByRole('button', { name: 'Bind', exact: true }).click();
  await expect(input).toHaveCount(0);
  const patches = metadataPatches();
  expect(patches).toHaveLength(1);
  // The panel binds the current session through its own session route when
  // the connection identifies it, and through the workspace route otherwise;
  // the daemon accepts both. The exact three-branch routing is pinned by the
  // SessionOverviewPanel unit tests with a controlled connection.
  // （訳）接続から現在のセッションが特定できる場合、パネルはそのセッション自身のルートで紐づけ、
  // そうでなければワークスペースのルートを使う。デーモンはどちらも受け付ける。
  // 3 通りの分岐の厳密な検証は、接続を制御できる SessionOverviewPanel のユニットテストで行っている。
  // 【補足】そのためここではパス先頭の /workspaces/<cwd> を省略可能（`(...)?`）とした正規表現で確認している。
  expect(patches[0].path).toMatch(
    /^(\/workspaces\/[^/]+)?\/session\/bind-current\/metadata$/,
  );
  expect(patches[0].body).toMatchObject({ pr: { number: 16865, url: prUrl } });
  const row = page
    .locator('[data-web-shell-session-panel] tbody tr')
    .filter({ hasText: 'Current fixture' });
  await expect(row.getByText('#16865')).toBeVisible();
});

test('resolves a typed number through the workspace PR list @smoke', async ({
  page,
}) => {
  // 【補足】番号だけを入力した場合は、ワークスペースのオープン PR 一覧から URL と状態（open）を補完して送る。
  const input = await openBindDialog(page, 'Current fixture');
  await input.fill('16865');
  await page.getByRole('button', { name: 'Bind', exact: true }).click();
  await expect(input).toHaveCount(0);
  const patches = metadataPatches();
  expect(patches).toHaveLength(1);
  expect(patches[0].body).toMatchObject({
    pr: { number: 16865, url: prUrl, state: 'open' },
  });
});

test('asks for the URL when the number is not in the open list @smoke', async ({
  page,
}) => {
  // 【補足】一覧に無い番号は URL を特定できないので、送信せずにエラー（alert）で URL の入力を求める。
  const input = await openBindDialog(page, 'Current fixture');
  await input.fill('42');
  await page.getByRole('button', { name: 'Bind', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('#42');
  await expect(input).toBeVisible();
  expect(metadataPatches()).toHaveLength(0);
});

// 【補足】PR の URL でも番号でもない入力はエラー表示のみで、PATCH を送らない。
test('rejects invalid input without a PATCH @smoke', async ({ page }) => {
  const input = await openBindDialog(page, 'Current fixture');
  await input.fill('not-a-pr');
  await page.getByRole('button', { name: 'Bind', exact: true }).click();
  await expect(page.getByRole('alert')).toBeVisible();
  expect(metadataPatches()).toHaveLength(0);
});

test('binds another session through the workspace-scoped route @smoke', async ({
  page,
}) => {
  // 【補足】現在以外のセッションは、必ずワークスペース修飾付きのルートで紐づける（どのワークスペースの
  // セッションかを明示しないと、別ワークスペースの同名セッションを誤更新しかねないため）。
  const input = await openBindDialog(page, 'Other fixture');
  await input.fill(prUrl);
  await page.getByRole('button', { name: 'Bind', exact: true }).click();
  await expect(input).toHaveCount(0);
  const patches = metadataPatches();
  expect(patches).toHaveLength(1);
  expect(patches[0].path).toBe(
    `/workspaces/${encodeURIComponent(workspaceCwd)}/session/bind-other/metadata`,
  );
  expect(patches[0].body).toMatchObject({ pr: { number: 16865, url: prUrl } });
});

// The mock's workspace-ownership guard must reject a bind addressed through
// a workspace the session does not belong to, mirroring production's
// workspace_mismatch. Driven with a raw PATCH because the UI always addresses
// a session through its own workspace.
//
// 日本語
// モックのワークスペース所有者チェックは、セッションが属していないワークスペース経由の紐づけを拒否しなければならない
// （本番の workspace_mismatch と同じ挙動）。UI は常にセッション自身のワークスペース経由で送るため、
// ここでは生の PATCH（fetch）で直接送って確認する。
test('rejects a bind routed through the wrong workspace @smoke', async ({
  page,
}) => {
  const result = await page.evaluate(async () => {
    const res = await fetch(
      `/workspaces/${encodeURIComponent('/tmp/not-the-session-workspace')}/session/bind-current/metadata`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          pr: {
            number: 16865,
            url: 'https://github.com/example/repo/pull/16865',
          },
        }),
      },
    );
    return { status: res.status, body: await res.json() };
  });
  expect(result.status).toBe(400);
  expect(result.body.code).toBe('workspace_mismatch');
  const session = daemon.scenario.sessions.find(
    (s) => s.sessionId === 'bind-current',
  );
  expect(session?.prs ?? []).toHaveLength(0);
});

// The mock mirrors the real route's parseSessionPrBody: an invalid pr must be
// rejected with 400 invalid_metadata and leave the bindings untouched. Driven
// with a raw PATCH because the UI's own validation never sends an invalid pr.
// Pins the rejection branch (a 400→200 flip reds this) and the route-shaped
// { error, code, field } body the SDK reads.
//
// 日本語
// モックは本物のルートの parseSessionPrBody を再現している: 不正な pr は 400 invalid_metadata で拒否し、
// 紐づけは変更しない。UI 側の検証は不正な pr を送らないので、生の PATCH で直接送る。
// 拒否の分岐（400 が 200 に変わればこのテストが失敗する）と、SDK が読むルート形式の
// { error, code, field } という応答本文を固定する。
test('rejects an invalid pr payload with invalid_metadata @smoke', async ({
  page,
}) => {
  const result = await page.evaluate(async (cwd: string) => {
    const res = await fetch(
      `/workspaces/${encodeURIComponent(cwd)}/session/bind-current/metadata`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          pr: { number: 0, url: 'https://github.com/example/repo/pull/1' },
        }),
      },
    );
    return { status: res.status, body: await res.json() };
  }, workspaceCwd);
  expect(result.status).toBe(400);
  expect(result.body.code).toBe('invalid_metadata');
  expect(result.body.field).toBe('pr');
  // Verbatim route text (parseSessionPrBody), not a fixture paraphrase.
  // （訳）フィクスチャ独自の言い換えではなく、本物のルート（parseSessionPrBody）のエラー文と一字一句同じであること。
  expect(result.body.error).toBe(
    '`pr` must be an object with a positive integer `number` and an http(s) `url` of at most 2048 characters, without control characters, an optional `state` that is one of `open`, `merged`, or `closed`, and an optional `role` that is one of `review`, `verify`, `fix`, or null to clear',
  );
  const session = daemon.scenario.sessions.find(
    (s) => s.sessionId === 'bind-current',
  );
  expect(session?.prs ?? []).toHaveLength(0);
});

// The mock mirrors upsertSessionPr's merge, not a wholesale replace: a re-bind
// that omits state/role preserves the known entry's values (matched by number
// AND url), and role:null clears the role. Pins the fixture fidelity the real
// route guarantees, so a future test asserting production merge behavior is
// written against the route's semantics.
//
// 日本語
// モックは丸ごと置き換えではなく upsertSessionPr のマージ処理を再現している: state/role を省略した再紐づけは
// 既存エントリ（number と url の両方で一致するもの）の値を保持し、role:null は role を消去する。
// 本物のルートが保証するこの忠実さを固定しておくことで、将来本番のマージ挙動を前提にしたテストを
// ルートの意味どおりに書けるようにする。
test('preserves omitted state/role on re-bind and clears role:null @smoke', async ({
  page,
}) => {
  const url = 'https://github.com/example/repo/pull/123';
  // 【補足】patch(): ブラウザ内から fetch で PATCH を送るヘルパー。page.evaluate の第 2 引数で
  // cwd と pr をブラウザ側へ渡す（関数の外の変数はブラウザ内から直接参照できないため）。
  // readPrs(): モックが保持している bind-current の PR 紐づけ一覧を読む。
  const patch = (pr: Record<string, unknown>) =>
    page.evaluate(
      async ({ cwd, pr: payload }) => {
        const res = await fetch(
          `/workspaces/${encodeURIComponent(cwd)}/session/bind-current/metadata`,
          {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ pr: payload }),
          },
        );
        return { status: res.status, body: await res.json() };
      },
      { cwd: workspaceCwd, pr },
    );
  const readPrs = () =>
    daemon.scenario.sessions.find((s) => s.sessionId === 'bind-current')?.prs ??
    [];

  // A: explicit state + role are stored.
  // （訳）A: 明示した state と role が保存される。
  await patch({ number: 123, url, state: 'open', role: 'review' });
  expect(readPrs()).toMatchObject([
    { number: 123, url, state: 'open', role: 'review' },
  ]);

  // B: omitting state/role preserves the known values.
  // （訳）B: state/role を省略すると既存の値が保持される。
  await patch({ number: 123, url });
  expect(readPrs()).toMatchObject([
    { number: 123, url, state: 'open', role: 'review' },
  ]);

  // C: role:null clears the role; the omitted state is still preserved.
  // （訳）C: role:null で role が消え、省略した state はそのまま保持される。
  await patch({ number: 123, url, role: null });
  const after = readPrs();
  expect(after).toHaveLength(1);
  expect(after[0]).toMatchObject({ number: 123, url, state: 'open' });
  expect(after[0].role).toBeUndefined();
});

test('rejects a bind whose workspace segment cannot be decoded @smoke', async ({
  page,
}) => {
  // %E0%A4%A is an invalid UTF-8 percent-sequence: decodeURIComponent throws,
  // and the guard must fail closed rather than treat it as an unscoped route.
  // （訳）%E0%A4%A は不正な UTF-8 のパーセントエンコーディングで、decodeURIComponent が例外を投げる。
  // このときガードは「ワークスペース指定なしのルート」とみなして通すのではなく、安全側に倒して拒否（fail closed）しなければならない。
  const result = await page.evaluate(async () => {
    const res = await fetch(
      '/workspaces/%E0%A4%A/session/bind-current/metadata',
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          pr: {
            number: 16865,
            url: 'https://github.com/example/repo/pull/16865',
          },
        }),
      },
    );
    return { status: res.status, body: await res.json() };
  });
  expect(result.status).toBe(400);
  expect(result.body.code).toBe('workspace_mismatch');
  const session = daemon.scenario.sessions.find(
    (s) => s.sessionId === 'bind-current',
  );
  expect(session?.prs ?? []).toHaveLength(0);
});
