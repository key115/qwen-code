import { expect, test, type Page, type TestInfo } from '@playwright/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  type MockDaemonController,
  type WebShellDaemonScenario,
} from './utils/mockDaemon';

// 【補足】このファイルの役割: Git ダイアログの「Pull requests」タブ（ワークスペースの GitHub PR 一覧）の E2E テスト。
// `/prs` ローカルコマンドでタブが開き PR 一覧（番号・タイトル・レビュー状態）が出ること、
// Changes / History タブとの切り替え、リポジトリでない場合の表示、デーモンが機能（capability）
// 'workspace_github_prs' を持たない場合はタブ自体を隠すことを検証する。
//
// 【補足】デーモンが「PR 一覧 API に対応している」ことを示す capability の名前。古いデーモンでは送られない。
const PRS_FEATURE = 'workspace_github_prs';

// 【補足】モックが返す PR 2 件（承認済み・CI 成功 / ドラフト・変更要求・CI 失敗）。
// `as const` は文字列をリテラル型（'open' 等）として扱わせ、PR 型のユニオン型に代入できるようにするため。
const OPEN_PRS = [
  {
    number: 42,
    title: 'Fix the flaky integration test',
    url: 'https://github.com/o/r/pull/42',
    author: 'octocat',
    headRefName: 'fix/flaky-test',
    state: 'open' as const,
    reviewDecision: 'approved' as const,
    checks: 'passing' as const,
    updatedAt: 1_800_000_000,
  },
  {
    number: 7,
    title: 'WIP: rewrite the parser',
    url: 'https://github.com/o/r/pull/7',
    author: 'hubot',
    headRefName: 'wip/parser',
    state: 'draft' as const,
    reviewDecision: 'changes_requested' as const,
    checks: 'failing' as const,
    updatedAt: 1_800_000_100,
  },
];

// 【補足】PR 機能付きの capabilities と PR 一覧（gitHubPrs）を持つシナリオを作る。overrides で上書き可能（スプレッドで後勝ち）。
function prsScenario(
  overrides: Parameters<typeof createWebShellDaemonScenario>[0] = {},
) {
  return createWebShellDaemonScenario({
    capabilities: {
      features: [
        'session_events',
        'permission_vote',
        'session_permission_vote',
        'session_scope_override',
        'session_source_metadata',
        'workspace_settings',
        PRS_FEATURE,
      ],
    },
    gitHubPrs: {
      v: 1,
      workspaceCwd: '/workspace',
      available: true,
      pullRequests: OPEN_PRS,
    },
    ...overrides,
  });
}

// 【補足】/prs でダイアログの PR タブが選択状態（aria-selected=true）で開き、2 件の PR とレビュー状態が表示されることを検証する。
test('opens the Pull requests tab via /prs and renders the list @smoke', async ({
  page,
}, testInfo) => {
  const scenario = prsScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoSession(page, scenario, daemon);

  await submitLocalCommand(page, '/prs');

  const dialog = page.locator('[data-web-shell-dialog]');
  await expect(dialog).toBeVisible();
  await expect(page.locator('#git-dialog-tab-prs')).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await expect(dialog).toContainText('Fix the flaky integration test');
  await expect(dialog).toContainText('#42');
  await expect(dialog).toContainText('WIP: rewrite the parser');
  await expect(dialog).toContainText('Approved');
  await expect(dialog).toContainText('Changes requested');
});

// 【補足】差分（diff）タブと PR タブを行き来しても、選択状態と PR 一覧の表示が正しく切り替わることを検証する。
test('switches between the Changes, History, and Pull requests tabs @smoke', async ({
  page,
}, testInfo) => {
  const scenario = prsScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoSession(page, scenario, daemon);

  await submitLocalCommand(page, '/prs');
  await expect(page.locator('#git-dialog-tab-prs')).toHaveAttribute(
    'aria-selected',
    'true',
  );

  await page.locator('#git-dialog-tab-diff').click();
  await expect(page.locator('#git-dialog-tab-diff')).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await expect(page.locator('#git-dialog-tab-prs')).toHaveAttribute(
    'aria-selected',
    'false',
  );

  await page.locator('#git-dialog-tab-prs').click();
  await expect(page.locator('#git-dialog-tab-prs')).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await expect(page.locator('[data-web-shell-dialog]')).toContainText(
    'Fix the flaky integration test',
  );
});

// 【補足】デーモンが available: false（Git リポジトリでない）を返した時、その旨のメッセージを出すことを検証する。
test('shows the not-a-repository state when the daemon reports unavailable @smoke', async ({
  page,
}, testInfo) => {
  const scenario = prsScenario({
    gitHubPrs: {
      v: 1,
      workspaceCwd: '/workspace',
      available: false,
      pullRequests: [],
    },
  });
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoSession(page, scenario, daemon);

  await submitLocalCommand(page, '/prs');

  await expect(page.locator('[data-web-shell-dialog]')).toContainText(
    'This workspace is not a git repository',
  );
});

// 【補足】capability に 'workspace_github_prs' が無い（古いデーモン）時は PR タブを出さないことを検証する。
// 対応していない API を叩いてエラーにしないための後方互換（backward compatibility）。
test('hides the Pull requests tab when the daemon lacks the capability @smoke', async ({
  page,
}, testInfo) => {
  const scenario = prsScenario({
    capabilities: {
      features: [
        'session_events',
        'permission_vote',
        'session_permission_vote',
        'session_scope_override',
        'session_source_metadata',
        'workspace_settings',
      ],
    },
  });
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoSession(page, scenario, daemon);

  // /diff still opens the dialog, but the PR tab must not be offered.
  // /diff ならダイアログ自体は開くが、PR タブは提示してはならない。
  await submitLocalCommand(page, '/diff');
  await expect(page.locator('[data-web-shell-dialog]')).toBeVisible();
  await expect(page.locator('#git-dialog-tab-prs')).toHaveCount(0);
});

// 【補足】以下は共通ヘルパー。function 宣言は巻き上げ（hoisting）されるので、ファイル末尾に置いても上のテストから呼べる。
async function installScenario(
  page: Page,
  scenario: WebShellDaemonScenario,
  testInfo: TestInfo,
): Promise<MockDaemonController> {
  return installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
}

// 【補足】セッション画面を開き、ゲート（起動待ち画面）が消えるのを待ってから、SSE 接続を待って
// replay 完了イベントを送り、「Loading...」が消えるまで待つ。
async function gotoSession(
  page: Page,
  scenario: WebShellDaemonScenario,
  daemon: MockDaemonController,
): Promise<void> {
  await page.goto(`/session/${encodeURIComponent(scenario.sessionId)}`);
  await expect(
    page.locator('[data-web-shell-root]:not([data-web-shell-gate])'),
  ).toBeVisible();
  const connection = await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({
      sessionId: connection.sessionId,
      replayedCount: scenario.events.length,
    }),
  );
  await expect(page.getByText('Loading...')).toHaveCount(0);
}

// 【補足】入力欄にテキスト（/prs などのスラッシュコマンド）を打ち込んで送信ボタンを押す。
async function submitLocalCommand(page: Page, text: string): Promise<void> {
  const editor = page.locator('[data-web-shell-composer-editor] .cm-content');
  await editor.click();
  await page.keyboard.press(
    process.platform === 'darwin' ? 'Meta+A' : 'Control+A',
  );
  await page.keyboard.type(text);
  await page.locator('[data-web-shell-composer-submit]').click();
}
