import { expect, test } from '@playwright/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
} from './utils/mockDaemon';

// 【補足】このファイルの役割: ホストアプリが web-shell を「Home だけ」の最小ナビゲーション構成
// （navigation-rail-harness.html の ?minimal）で埋め込んだときのサイドバーの振る舞いを確かめる
// Playwright E2E テスト。ナビゲーションレール（画面左端の縦アイコン列）を出さずに、
// 折りたたみ・設定・テーマ切り替えなどのユーティリティが使えること、ワークスペース UI を隠せることを検証する。
// デーモンは utils/mockDaemon.ts の installMockDaemon() によるモック。
// ハーネスのクエリ（minimal / narrow / plugin-only / hide-workspace-ui 等）の意味は
// navigation-rail-harness.tsx 冒頭のコメントを参照。

// 【補足】ナビゲーションレール本体を示す data 属性。「レールが無い」ことの確認に繰り返し使う。
const railSelector = '[data-web-shell-navigation-rail]';

// 【補足】dark / light の両テーマで同じシナリオを実行する（テーマごとに 1 テストを登録）。
for (const theme of ['dark', 'light']) {
  test(`Home-only embedding keeps utilities and collapse without a rail in ${theme} @smoke`, async ({
    page,
    baseURL,
  }, info) => {
    await page.setViewportSize({ width: 1400, height: 900 });
    await installMockDaemon(page, createWebShellDaemonScenario(), { baseURL });
    await page.goto(`/e2e/navigation-rail-harness.html?minimal&${theme}`);
    const sidebar = page.getByRole('complementary', {
      name: 'Workspace sidebar',
    });
    const editor = page.locator('[data-web-shell-composer-editor] .cm-content');
    await expect(editor).toBeVisible();
    await expect(sidebar).toBeVisible();
    await page.screenshot({ path: info.outputPath('minimal-expanded.png') });
    await expect(page.locator(railSelector)).toHaveCount(0);
    await expect(
      sidebar.getByRole('button', { name: 'More', exact: true }),
    ).toHaveCount(0);
    const collapse = sidebar.getByRole('button', {
      name: 'Collapse',
      exact: true,
    });
    await expect(collapse).toBeVisible();
    const sidebarBounds = (await sidebar.boundingBox())!;
    // 【補足】boundingBox() は要素が非表示だと null を返すため、末尾の `!`（非 null アサーション）で
    // 型から null を外している。Collapse ボタンがサイドバーの右下付近に配置されていることを座標で確認する。
    const collapseBounds = (await collapse.boundingBox())!;
    expect(collapseBounds.x).toBeGreaterThan(
      sidebarBounds.x + sidebarBounds.width / 2,
    );
    expect(collapseBounds.y).toBeGreaterThan(
      sidebarBounds.y + sidebarBounds.height - 60,
    );
    // 【補足】下書きを入れてから折りたたみ→展開・設定パネル往復を行い、どの操作でも下書きが消えないことを確認する。
    // 折りたたみ時の幅 56px / 展開時 300px は CSS の値をそのまま検証している。
    await editor.fill('Keep the minimal host draft');
    await collapse.click();
    await expect(sidebar).toHaveCSS('width', '56px');
    await expect(page.locator(railSelector)).toHaveCount(0);
    await sidebar.getByRole('button', { name: 'Expand', exact: true }).click();
    await expect(sidebar).toHaveCSS('width', '300px');
    await expect(editor).toHaveText('Keep the minimal host draft');
    await sidebar
      .getByRole('button', { name: 'Settings', exact: true })
      .click();
    await expect(page.getByTestId('inline-panel')).toHaveAttribute(
      'aria-label',
      'Settings',
    );
    await page.getByTestId('panel-back').click();
    await expect(editor).toHaveText('Keep the minimal host draft');
    await sidebar
      .getByRole('button', {
        name:
          theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme',
        exact: true,
      })
      .click();
    await expect(
      sidebar.getByRole('button', {
        name:
          theme === 'dark' ? 'Switch to dark theme' : 'Switch to light theme',
        exact: true,
      }),
    ).toBeVisible();
    // 【補足】折りたたんだ状態でリロードしても 56px のまま＝折りたたみ状態が永続化されていることの確認。
    await collapse.click();
    await page.reload();
    await expect(sidebar).toHaveCSS('width', '56px');
    await expect(
      sidebar.getByRole('button', { name: 'Expand', exact: true }),
    ).toBeVisible();
    await page.screenshot({ path: info.outputPath('minimal-collapsed.png') });
  });
}

// 【補足】対照実験: Home 以外の主要ページ（Plugins）を持つ構成ではレールが残り、そこから
// Plugins パネルを開けることを確認する。「minimal ではレール無し」が全構成に波及していないことを担保する。
test('another primary page retains the navigation rail', async ({
  page,
  baseURL,
}) => {
  await installMockDaemon(page, createWebShellDaemonScenario(), { baseURL });
  await page.goto('/e2e/navigation-rail-harness.html?plugin-only');
  const rail = page.locator(railSelector);
  await expect(rail).toBeVisible();
  await rail.getByRole('button', { name: 'Plugins', exact: true }).click();
  await expect(page.getByTestId('inline-panel')).toHaveAttribute(
    'aria-label',
    'Plugins',
  );
});

// 【補足】ワークスペースが 1 つも登録されていないデーモン（standalone セッションのみ）で、
// 1. 既定ではワークスペース関連の見出し・ボタンが出ること
// 2. ホストが hide-workspace-ui / hide-source-switch を指定すると、それらが全部消えること
// 3. その間に POST リクエストや /hooks 取得が一切発生しないこと（ワークスペース前提の API を叩かない）
// を検証する。delete は JavaScript の演算子で、オブジェクトからプロパティ自体を取り除く。
test('hosts can hide workspace chrome when no workspaces are registered', async ({
  page,
  baseURL,
}, info) => {
  const scenario = createWebShellDaemonScenario();
  scenario.capabilities.workspaces = [];
  delete scenario.capabilities.workspaceCwd;
  scenario.capabilities.features.push('standalone_sessions_v1');
  const daemon = await installMockDaemon(page, scenario, { baseURL });
  await page.goto('/e2e/navigation-rail-harness.html?minimal');
  const sidebar = page.getByRole('complementary', {
    name: 'Workspace sidebar',
  });
  await expect(page.getByText('Workspaces', { exact: true })).toBeVisible();
  await expect(
    page
      .getByTestId('chat-pane-container')
      .getByRole('button', { name: 'Workspace', exact: true }),
  ).toBeVisible();
  await expect(sidebar.locator('[data-sidebar-workspace]')).toHaveCount(0);
  await expect(
    sidebar.getByRole('button', { name: 'Workspace', exact: true }),
  ).toHaveCount(0);
  await page.goto(
    '/e2e/navigation-rail-harness.html?minimal&hide-workspace-ui&hide-source-switch',
  );
  await expect(
    page.locator('[data-web-shell-composer-editor] .cm-content'),
  ).toBeVisible();
  await expect(page.getByText('Workspaces', { exact: true })).toHaveCount(0);
  await expect(
    page.getByRole('tablist', { name: 'Session source', exact: true }),
  ).toHaveCount(0);
  await expect(sidebar.locator('[data-sidebar-workspace]')).toHaveCount(0);
  await expect(
    page
      .getByTestId('chat-pane-container')
      .getByRole('button', { name: 'Workspace', exact: true }),
  ).toHaveCount(0);
  await expect(
    sidebar.getByRole('button', { name: 'New session', exact: true }).first(),
  ).toBeVisible();
  expect(
    daemon.requests.filter((request) => request.method === 'POST'),
  ).toHaveLength(0);
  expect(
    daemon.requests.filter((request) => request.path.endsWith('/hooks')),
  ).toHaveLength(0);
  await page.screenshot({ path: info.outputPath('no-workspace-ui.png') });
});

// 【補足】対照実験: ワークスペースがある通常構成では、プロジェクトの hooks 設定確認（/hooks への GET）が
// 行われることを確認する。上のテストの「/hooks を呼ばない」が過剰な抑止になっていないことを担保する。
test('workspace-backed hosts retain project hooks checks', async ({
  page,
  baseURL,
}) => {
  const daemon = await installMockDaemon(page, createWebShellDaemonScenario(), {
    baseURL,
  });
  await page.goto('/e2e/navigation-rail-harness.html?minimal');
  await expect(
    page.locator('[data-web-shell-composer-editor] .cm-content'),
  ).toBeVisible();
  await expect
    .poll(
      () =>
        daemon.requests.filter((request) => request.path.endsWith('/hooks'))
          .length,
    )
    .toBeGreaterThan(0);
});

// 【補足】ホストコンテナが狭い（?narrow、560px）とサイドバーはドロワー（dialog）として開閉する。
// minimal 構成でもドロワー内に New session / Settings があり、Collapse で閉じて再度開けることを検証する。
test('minimal navigation keeps the narrow drawer usable @smoke', async ({
  page,
  baseURL,
}) => {
  await installMockDaemon(page, createWebShellDaemonScenario(), { baseURL });
  await page.goto('/e2e/navigation-rail-harness.html?minimal&narrow');
  await page.getByRole('button', { name: 'Toggle menu' }).click();
  const drawer = page.getByRole('dialog', { name: 'Workspace sidebar' });
  await expect(drawer).toBeVisible();
  await expect(page.locator(railSelector)).toHaveCount(0);
  await expect(
    drawer.getByRole('button', { name: 'New session', exact: true }),
  ).toBeVisible();
  await expect(
    drawer.getByRole('button', { name: 'Settings', exact: true }),
  ).toBeVisible();
  await drawer.getByRole('button', { name: 'Collapse', exact: true }).click();
  await expect(drawer).toHaveCount(0);
  await expect(
    page.locator('[data-web-shell-composer-editor] .cm-content'),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Toggle menu' }).click();
  await expect(drawer).toBeVisible();
});
