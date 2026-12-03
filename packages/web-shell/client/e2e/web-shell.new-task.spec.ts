import { expect, test } from '@playwright/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
} from './utils/mockDaemon';

// 【補足】このファイルの役割: 新規タスク画面（セッション未作成）でも右パネルのワークスペースツール
// （Files / Terminal / Change overview / Web preview）が使え、最初のプロンプトを送ってセッションが
// 作られた後も、開いていたパネル（Files）がそのまま維持されることを確かめる Playwright E2E テスト。
// デーモンは utils/mockDaemon.ts の installMockDaemon() によるモックで、ブラウザ内の fetch/SSE を横取りする。
//
// Simulated daemon: this covers browser state, not real filesystem or Git operations.
// 日本語訳: 模擬デーモン（simulated daemon）を使うため、ここで検証するのはブラウザ側の状態だけで、
// 実際のファイルシステムや Git 操作は対象外。
test('keeps workspace tools available before and after the first prompt @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario({
    sessions: [],
    capabilities: {
      workspaces: [
        {
          id: 'project',
          cwd: '/tmp/qwen-web-shell-e2e',
          primary: true,
          trusted: true,
        },
      ],
    },
  });
  // 【補足】デーモンの capabilities.features は「デーモンが何をサポートするか」の宣言。
  // web_terminal を足すことで Terminal ボタンが表示される条件を満たす。
  scenario.capabilities.features.push('web_terminal');
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  // 【補足】page.route() で全リクエストを横取りし、ファイル一覧 API（/list または
  // /workspaces/<id>/list）にだけ README.md 1 件の固定レスポンスを返す。それ以外は
  // route.fallback() で次のハンドラ（installMockDaemon が登録したモック）に委ねる。
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (/^(?:\/workspaces\/[^/]+)?\/list$/.test(url.pathname)) {
      await route.fulfill({
        json: {
          kind: 'list',
          path: url.searchParams.get('path') ?? '.',
          entries: [{ name: 'README.md', kind: 'file', ignored: false }],
          truncated: false,
        },
      });
      return;
    }
    await route.fallback();
  });
  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.goto('/?language=en');
  const header = page.getByTestId('chat-context-header');
  await expect(header).toBeVisible();
  await expect(header.getByTestId('chat-header-workspace')).toBeVisible();
  await expect(
    header.getByRole('button', { name: 'Toggle environment information' }),
  ).toHaveCount(0);
  await expect(
    header.getByRole('button', { name: 'Session token usage' }),
  ).toHaveCount(0);
  await header
    .getByRole('button', { name: 'Toggle right panel', exact: true })
    .click();
  const panel = page.getByRole('complementary', { name: 'Right panel' });
  const actions = panel.getByTestId('right-panel-empty-actions');
  // 【補足】右パネルが空のときに出る「起動ボタン」群がちょうど 4 つ（Files / Terminal /
  // Change overview / Web preview）であることを確認する。
  await expect(actions.getByRole('button')).toHaveCount(4);
  await expect(actions.getByRole('button', { name: /Files/ })).toBeVisible();
  await expect(actions.getByRole('button', { name: /Terminal/ })).toBeVisible();
  await expect(
    actions.getByRole('button', { name: /Change overview/ }),
  ).toBeVisible();
  await expect(
    actions.getByTestId('right-panel-open-web-preview'),
  ).toBeVisible();
  // 【補足】環境変数 PR_SCREENSHOT_DIR が設定されたときだけ、PR 添付用のスクリーンショットを撮る。
  if (process.env['PR_SCREENSHOT_DIR']) {
    await page.screenshot({
      path: `${process.env['PR_SCREENSHOT_DIR']}/new-task-tools.png`,
      fullPage: true,
      animations: 'disabled',
    });
  }
  await actions.getByRole('button', { name: /Files/ }).click();
  await expect(
    panel.getByRole('button', { name: 'Close Files', exact: true }),
  ).toBeVisible();
  // 【補足】リロード後も Files パネルが開いたまま＝パネル状態が永続化（URL や localStorage）されていることの確認。
  await page.reload();
  await expect(
    panel.getByRole('button', { name: 'Close Files', exact: true }),
  ).toBeVisible();
  await page.locator('[data-web-shell-composer-editor] .cm-content').click();
  // 【補足】最初のプロンプトを送信すると新しいセッションが作られ URL が /session/... に変わる。
  // その画面遷移でも右パネルの状態が失われないことが、このテストの本題。
  // expect.poll() は条件を満たすまで関数を繰り返し評価する（非同期の到着待ち）。
  await page.keyboard.type('Keep my workspace panel');
  await page.locator('[data-web-shell-composer-submit]').click();
  await expect.poll(() => daemon.promptRequests().length).toBe(1);
  await expect(page).toHaveURL(/\/session\//);
  await expect(
    panel.getByRole('button', { name: 'Close Files', exact: true }),
  ).toBeVisible();
  if (process.env['PR_SCREENSHOT_DIR']) {
    await page.screenshot({
      path: `${process.env['PR_SCREENSHOT_DIR']}/first-prompt-files.png`,
      fullPage: true,
      animations: 'disabled',
    });
  }
});
