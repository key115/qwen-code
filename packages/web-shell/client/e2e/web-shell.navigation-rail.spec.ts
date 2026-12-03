import { expect, test } from '@playwright/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
} from './utils/mockDaemon';

import { submitLocalCommand } from './visuals/harness';

// 【補足】このファイルの役割: Web Shell 左側のナビゲーションの Playwright E2E テスト。構成要素は次の 2 つ:
// - ナビゲーションレール（navigation rail）: 幅 56px の縦アイコン列（Home / Plugins / More / Collapse 等）
// - Home 列（home column）: レールの右にある幅 300px の列（セッション一覧・New session・ワークスペース）
// 折りたたみ（Collapse、Ctrl/Cmd+B）、折りたたみ中の Home ホバープレビュー、機能ページ（Plugins / Settings）への遷移、
// 狭いホストコンテナでのドロワー化、ホストによるカスタム構成（navigation-rail-harness.html のクエリ）を検証する。
// どの操作でも未送信の下書きが失われないこと、折りたたみ状態が適切に永続化されることも共通の確認点。
// デーモンは utils/mockDaemon.ts のモック。
const homeColumn = '[data-web-shell-home-column]';
const railSelector = '[data-web-shell-navigation-rail]';

// 【補足】レールの基本動作を一連の操作で検証する長いシナリオ:
// 1. 初期表示: Home 列 300px・レール 56px、アイコン幅 17px、バージョン表記は出さない
// 2. Ctrl/Cmd+B で折りたたむと Home 列が隠れ、フォーカスは Expand ボタンへ移る
// 3. 折りたたみ中に Home にホバーすると、レールの 8px 右にプレビュー（ポップオーバー）が出る。
//    プレビュー上にポインターを移しても消えない（ホバーの橋渡し）
// 4. Home クリックで展開、Plugins クリックで機能ページへ（Home 列は隠れ、レールの Plugins が aria-current=page）
// 5. More → Settings を開き、Ctrl/Cmd+B が永続化された折りたたみ状態を正しくトグルすること
// 6. 最後にリロードして Home 列が表示されること、途中でセッション作成（POST /session）が一度も起きないこと
// ControlOrMeta は Playwright の修飾キー指定で、macOS では Cmd、それ以外では Ctrl になる。
test('click opens Home and functional pages while collapse retains the draft @smoke', async ({
  page,
  baseURL,
}, info) => {
  const daemon = await installMockDaemon(page, createWebShellDaemonScenario(), {
    baseURL,
  });
  await page.goto('/?language=en-US');
  const rail = page.locator(railSelector);
  const home = rail.locator('[data-web-shell-home-trigger]');
  await expect(home.locator('svg')).toHaveCSS('width', '17px');
  await expect(page.locator(homeColumn)).toBeVisible();
  expect((await page.locator(homeColumn).boundingBox())!.width).toBe(300);
  expect((await rail.boundingBox())!.width).toBe(56);
  await expect(
    page.locator(homeColumn).getByText('v0.0.0-e2e', { exact: true }),
  ).toHaveCount(0);
  const editor = page.locator('[data-web-shell-composer-editor] .cm-content');
  await editor.fill('Keep this unsent draft');
  await page.screenshot({ path: info.outputPath('expanded-dark.png') });
  await page
    .locator(homeColumn)
    .getByRole('button', { name: 'New session', exact: true })
    .focus();
  await page.keyboard.press('ControlOrMeta+b');
  await expect(
    rail.getByRole('button', { name: 'Expand', exact: true }),
  ).toBeFocused();
  await expect(page.locator(homeColumn)).toBeHidden();
  await home.hover();
  const preview = page.locator('[data-web-shell-home-popover]');
  await expect(preview).toBeVisible();
  await expect(preview.getByText('Qwen Code', { exact: true })).toBeVisible();
  await expect(
    preview.getByRole('button', { name: 'New session', exact: true }),
  ).toBeVisible();
  await expect(
    rail.getByRole('button', { name: 'Expand', exact: true }),
  ).toBeFocused();
  const homeBounds = (await home.boundingBox())!;
  const previewBounds = (await preview.boundingBox())!;
  expect(previewBounds.x).toBeGreaterThan(homeBounds.x + homeBounds.width);
  await expect
    .poll(async () => {
      const bounds = (await preview.boundingBox())!;
      const railBounds = (await rail.boundingBox())!;
      return bounds.x - railBounds.x - railBounds.width;
    })
    .toBeCloseTo(8);
  await expect(preview).toHaveCSS('border-left-width', '0px');
  await preview.hover();
  // 【補足】ホバー解除の遅延処理が走り終わるまで少し待ってから、プレビューがまだ表示されていることを確認する。
  await page.waitForTimeout(200);
  await expect(preview).toBeVisible();
  await expect(
    rail.getByRole('button', { name: 'Expand', exact: true }),
  ).toBeVisible();
  await expect(
    page.locator('[data-web-shell-collapsed-session-switcher]'),
  ).toHaveCount(0);
  await page.screenshot({ path: info.outputPath('collapsed-dark.png') });
  await home.click();
  await expect(page.locator(homeColumn)).toBeVisible();
  await expect(preview).toHaveCount(0);
  await page.mouse.move(1000, 500);
  await home.hover();
  await expect(page.getByRole('tooltip')).toHaveText('Home');
  await expect(editor).toHaveText('Keep this unsent draft');
  await rail.getByRole('button', { name: 'Plugins', exact: true }).click();
  await expect(page.locator(homeColumn)).toBeHidden();
  await expect(page.getByTestId('inline-panel')).toHaveAttribute(
    'aria-label',
    'Plugins',
  );
  await expect(
    page.getByTestId('inline-panel').getByRole('button', {
      name: 'Back to conversation',
      exact: true,
    }),
  ).toHaveCount(0);
  await expect(
    rail.getByRole('button', { name: 'Plugins', exact: true }),
  ).toHaveAttribute('aria-current', 'page');
  await page.screenshot({ path: info.outputPath('plugins-dark.png') });
  await rail.getByRole('button', { name: 'Collapse', exact: true }).click();
  await expect(page.getByTestId('inline-panel')).toBeVisible();
  await expect(
    rail.getByRole('button', { name: 'Expand', exact: true }),
  ).toBeVisible();
  await expect(page.locator(homeColumn)).toBeHidden();
  await expect(editor).toHaveText('Keep this unsent draft');
  await home.click();
  await page.keyboard.press('ControlOrMeta+b');
  await expect(page.locator(homeColumn)).toBeHidden();
  await rail.getByRole('button', { name: 'More', exact: true }).click();
  await page
    .locator('[data-web-shell-sidebar-more]')
    .getByRole('button', { name: 'Settings', exact: true })
    .click();
  await expect(page.getByTestId('inline-panel')).toHaveAttribute(
    'aria-label',
    'Settings',
  );
  // Opening Settings must not have rewritten the persisted collapse, so this
  // toggles it off; the column stays hidden because a page is open.
  // 日本語訳: Settings を開いても、永続化された折りたたみ状態が書き換えられていてはならない。だからこのキー操作は
  // 折りたたみを「解除」する方向に働く。ただし機能ページが開いているので、Home 列は隠れたままになる。
  await page.keyboard.press('ControlOrMeta+b');
  await expect(page.getByTestId('inline-panel')).toBeVisible();
  await expect(
    rail.getByRole('button', { name: 'Collapse', exact: true }),
  ).toBeVisible();
  await expect(page.locator(homeColumn)).toBeHidden();
  await home.click();
  await page.reload();
  await expect(page.locator(homeColumn)).toBeVisible();
  expect(
    daemon.requests.filter((r) => r.method === 'POST' && r.path === '/session'),
  ).toHaveLength(0);
});

// 【補足】折りたたみ中の Home ホバープレビューから「Search sessions」ダイアログを開いた場合の振る舞いを検証する。
// - ダイアログ操作中はポインターが離れてもプレビューを閉じない（入力中に消えると困る）
// - Escape でダイアログだけ閉じ、フォーカスは呼び出し元のボタンへ戻る
// - エディタをクリックするとプレビューが閉じる
// - プレビューを開いたことは「展開」として永続化されず、リロード後も折りたたみのまま
test('Home hover supports search and dismissal without persisting expansion', async ({
  page,
  baseURL,
}) => {
  const scenario = createWebShellDaemonScenario();
  await installMockDaemon(page, scenario, { baseURL });
  await page.goto('/?language=en-US');
  const rail = page.locator(railSelector);
  const home = rail.locator('[data-web-shell-home-trigger]');
  const preview = page.locator('[data-web-shell-home-popover]');
  await rail.getByRole('button', { name: 'Collapse', exact: true }).click();
  await home.hover();
  await expect(preview).toBeVisible();
  await page.mouse.move(1000, 500);
  await expect(preview).toHaveCount(0);
  await home.hover();
  await expect(preview).toBeVisible();
  await preview.getByText('Workspaces', { exact: true }).hover();
  await preview
    .getByRole('button', { name: 'Search sessions', exact: true })
    .click();
  const searchDialog = page.getByRole('dialog', {
    name: 'Search sessions',
    exact: true,
  });
  const search = searchDialog.getByRole('textbox', {
    name: 'Search sessions',
    exact: true,
  });
  await search.fill('e2e');
  await page.mouse.move(1000, 500);
  await page.waitForTimeout(200);
  await expect(preview).toBeVisible();
  await expect(search).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(searchDialog).toHaveCount(0);
  await expect(
    preview.getByRole('button', { name: 'Search sessions', exact: true }),
  ).toBeFocused();
  await expect(preview).toBeVisible();
  await expect(
    preview.getByRole('textbox', { name: 'Search sessions', exact: true }),
  ).toHaveCount(0);
  const editor = page.locator('[data-web-shell-composer-editor] .cm-content');
  await editor.click();
  await expect(preview).toHaveCount(0);
  await expect(editor).toBeFocused();
  await page.reload();
  await expect(page.locator(homeColumn)).toBeHidden();
  await expect(
    rail.getByRole('button', { name: 'Expand', exact: true }),
  ).toBeVisible();
});

// 【補足】ホストが独自のブランド・ナビ・フッターを差し込む構成（?custom）で、折りたたみ中の Home ホバープレビューに
// それらが表示されることを検証する。機能ページ（Plugins）表示中で展開状態のときは、ホバーしても tooltip だけで
// プレビューは出ない。プレビュー表示中も選択状態（Plugins が aria-current）は変わらない。
for (const theme of ['dark', 'light']) {
  test(`collapsed Home shows custom content in ${theme} and leaves functional pages selected`, async ({
    page,
    baseURL,
  }, info) => {
    await page.setViewportSize({ width: 1400, height: 900 });
    await installMockDaemon(page, createWebShellDaemonScenario(), { baseURL });
    await page.goto(`/e2e/navigation-rail-harness.html?custom&${theme}`);
    const rail = page.locator(railSelector);
    const home = rail.locator('[data-web-shell-home-trigger]');
    await rail.getByRole('button', { name: 'Plugins', exact: true }).click();
    await home.hover();
    await expect(page.getByRole('tooltip')).toHaveText('Home');
    await expect(page.locator('[data-web-shell-home-popover]')).toHaveCount(0);
    await rail.getByRole('button', { name: 'Collapse', exact: true }).click();
    await home.hover();
    const preview = page.locator('[data-web-shell-home-popover]');
    await expect(
      preview.getByText('Host brand', { exact: true }),
    ).toBeVisible();
    await expect(
      preview.getByRole('button', { name: 'Host navigation' }),
    ).toBeVisible();
    await expect(
      preview.getByRole('button', { name: 'Host footer' }),
    ).toBeVisible();
    await expect(
      rail.getByRole('button', { name: 'Plugins', exact: true }),
    ).toHaveAttribute('aria-current', 'page');
    await expect
      .poll(async () => (await preview.boundingBox())?.width)
      .toBe(300);
    await page.screenshot({ path: info.outputPath(`home-hover-${theme}.png`) });
  });
}

// 【補足】ブラウザのビューポートは広くても、ホストのコンテナ（host-shell）が狭ければ（?narrow、560px）
// サイドバーはドロワーになり、そのドロワーがコンテナの内側に収まることを検証する（ビューポート基準で判定すると
// ホスト画面の外にはみ出す）。さらに:
// - コンテナを 100% に広げると、開いていたドロワーは閉じて通常の Home 列表示に戻る
// - hide-branding / hide-compact-branding 指定でドロワー内のブランド表示を消せる
test('narrow embedded container uses a contained drawer on a wide viewport @smoke', async ({
  page,
  baseURL,
}, info) => {
  await page.setViewportSize({ width: 1400, height: 900 });
  await installMockDaemon(page, createWebShellDaemonScenario(), { baseURL });
  await page.goto('/e2e/navigation-rail-harness.html?narrow');
  await expect(page.locator(homeColumn)).toBeHidden();
  await page.getByRole('button', { name: 'Toggle menu' }).click();
  const drawer = page.getByRole('dialog', { name: 'Workspace sidebar' });
  await expect(drawer).toBeVisible();
  await expect(page.locator(homeColumn)).toBeVisible();
  const brand = page
    .locator(homeColumn)
    .getByText('Qwen Code', { exact: true });
  await expect(brand).toBeVisible();
  await expect(
    brand.locator('..').locator('span[aria-hidden="true"] svg'),
  ).toBeVisible();
  const host = await page.getByTestId('host-shell').boundingBox();
  const bounds = await drawer.boundingBox();
  expect(bounds!.x).toBeGreaterThanOrEqual(host!.x);
  expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(host!.x + host!.width);
  await page.screenshot({
    path: info.outputPath('embedded-narrow-drawer.png'),
  });
  await page.keyboard.press('Escape');
  await expect(drawer).toHaveCount(0);
  await page.keyboard.press('ControlOrMeta+b');
  await expect(page.locator(homeColumn)).toBeVisible();
  await page
    .locator(railSelector)
    .getByRole('button', { name: 'Collapse', exact: true })
    .click();
  await expect(page.locator(homeColumn)).toBeHidden();
  await page.getByRole('button', { name: 'Toggle menu' }).click();
  await expect(
    page.getByRole('dialog', { name: 'Workspace sidebar' }),
  ).toBeVisible();
  await page.getByTestId('host-shell').evaluate((element) => {
    element.style.width = '100%';
  });
  await expect(
    page.getByRole('dialog', { name: 'Workspace sidebar' }),
  ).toHaveCount(0);
  await expect(page.locator(homeColumn)).toBeVisible();
  await page
    .locator(railSelector)
    .getByRole('button', { name: 'Collapse', exact: true })
    .click();
  await page.getByTestId('host-shell').evaluate((element) => {
    element.style.width = '560px';
  });
  await page.getByRole('button', { name: 'Toggle menu' }).click();
  await expect(brand).toBeVisible();
  for (const option of ['hide-branding', 'hide-compact-branding']) {
    await page.goto(`/e2e/navigation-rail-harness.html?narrow&${option}`);
    await page.getByRole('button', { name: 'Toggle menu' }).click();
    await expect(brand).toHaveCount(0);
  }
});

// 【補足】ホストの構成ごとにレールの有無を検証する。
// - single（Home だけ）: レールは出さず、サイドバー内の Collapse で 56px に折りたためる。折りたたみ時はセッション切り替えを
//   ホバーで出せる
// - default: レール無し / plugin-only（Home + Plugins）: レールを出し、Collapse はレールのフッターにだけ置く
// - disabled: サイドバー自体を出さない / split-only: 幅を変えてもレールは出ない
test('Home-only hosts retain secondary collapse and hosts with another item show the rail @smoke', async ({
  page,
  baseURL,
}, info) => {
  await installMockDaemon(page, createWebShellDaemonScenario(), { baseURL });
  await page.goto(
    '/e2e/navigation-rail-harness.html?single&custom&locked&light',
  );
  const sidebar = page.getByRole('complementary', {
    name: 'Workspace sidebar',
  });
  await expect(sidebar).toBeVisible();
  await expect(page.locator(railSelector)).toHaveCount(0);
  await expect(page.getByText('Host brand', { exact: true })).toBeVisible();
  await expect(
    sidebar.getByRole('button', { name: 'Plugins', exact: true }),
  ).toHaveCount(0);
  await expect(
    sidebar.getByRole('button', { name: 'Host navigation' }),
  ).toBeVisible();
  await expect(
    sidebar.getByRole('button', { name: 'Host footer' }),
  ).toBeVisible();
  expect((await sidebar.boundingBox())!.width).toBe(300);
  await page.screenshot({
    path: info.outputPath('embedded-single-custom-light.png'),
  });
  await sidebar.getByRole('button', { name: 'Collapse', exact: true }).click();
  await expect.poll(async () => (await sidebar.boundingBox())!.width).toBe(56);
  await sidebar.locator('[data-web-shell-collapsed-session-trigger]').hover();
  await expect(
    page.locator('[data-web-shell-collapsed-session-switcher]'),
  ).toBeVisible();
  await sidebar.getByRole('button', { name: 'Expand', exact: true }).click();
  await page.goto('/e2e/navigation-rail-harness.html?default');
  await expect(page.locator(railSelector)).toHaveCount(0);
  await expect(
    page.getByRole('button', { name: 'New session', exact: true }),
  ).toBeVisible();
  await expect.poll(async () => (await sidebar.boundingBox())!.width).toBe(300);
  await page.goto('/e2e/navigation-rail-harness.html?plugin-only');
  const rail = page.locator(railSelector);
  await expect(
    rail.getByRole('button', { name: 'Home', exact: true }),
  ).toBeVisible();
  await expect(
    rail.getByRole('button', { name: 'Plugins', exact: true }),
  ).toBeVisible();
  await expect(
    rail.getByRole('button', { name: 'Channels', exact: true }),
  ).toHaveCount(0);
  await expect(page.locator(homeColumn)).toHaveCSS('width', '300px');
  await expect(
    page
      .locator('[data-web-shell-rail-footer]')
      .getByRole('button', { name: 'Collapse', exact: true }),
  ).toHaveCount(1);
  await expect(
    page.locator(homeColumn).locator('[data-web-shell-sidebar-collapse]'),
  ).toHaveCount(0);
  await rail.getByRole('button', { name: 'Collapse', exact: true }).click();
  await expect(page.locator(homeColumn)).toBeHidden();
  await expect(sidebar).toHaveCSS('width', '56px');
  await expect(rail).toBeVisible();
  await expect(
    page.locator('[data-web-shell-collapsed-session-trigger]'),
  ).toHaveCount(0);
  await rail.getByRole('button', { name: 'Expand', exact: true }).click();
  await expect(page.locator(homeColumn)).toHaveCSS('width', '300px');
  await page.goto('/e2e/navigation-rail-harness.html?disabled');
  await expect(
    page.locator('[data-web-shell-composer-editor] .cm-content'),
  ).toBeVisible();
  await expect(sidebar).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Toggle menu' })).toHaveCount(
    0,
  );
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.goto('/e2e/navigation-rail-harness.html?split-only');
  await expect(
    sidebar.getByRole('button', { name: 'New session', exact: true }),
  ).toBeVisible();
  await expect(page.locator(railSelector)).toHaveCount(0);
  await page.setViewportSize({ width: 1000, height: 900 });
  await expect(page.locator(railSelector)).toHaveCount(0);
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.getByTestId('host-shell').evaluate((element) => {
    element.style.width = '1100px';
  });
  await expect(page.locator(railSelector)).toHaveCount(0);
  await expect(
    sidebar.getByRole('button', { name: 'Split View', exact: true }),
  ).toBeVisible();
});

// 【補足】More メニューから Split View（複数セッションの分割表示）ページを開いても、Home 列と折りたたみ操作が維持されることを検証する。
test('split view keeps the home column and a working collapse control', async ({
  page,
  baseURL,
}) => {
  await page.setViewportSize({ width: 1400, height: 900 });
  await installMockDaemon(page, createWebShellDaemonScenario(), { baseURL });
  await page.goto('/?language=en-US');
  const rail = page.locator(railSelector);
  await expect(page.locator(homeColumn)).toBeVisible();
  await rail.getByRole('button', { name: 'More', exact: true }).click();
  await page
    .locator('[data-web-shell-sidebar-more]')
    .getByRole('button', { name: 'Split View', exact: true })
    .click();
  await expect(page.getByTestId('split-view-page')).toBeVisible();
  // A wide split keeps the full sidebar: the home column stays visible and
  // the rail collapse control keeps working.
  // 日本語訳: 十分な幅のある分割表示（split view）ではサイドバー全体を保つ。Home 列は表示されたままで、
  // レールの Collapse も引き続き機能する。
  await expect(page.locator(homeColumn)).toBeVisible();
  await rail.getByRole('button', { name: 'Collapse', exact: true }).click();
  await expect(page.locator(homeColumn)).toBeHidden();
  await rail.getByRole('button', { name: 'Expand', exact: true }).click();
  await expect(page.locator(homeColumn)).toBeVisible();
});

// 【補足】狭いホストではドロワーから Plugins ページを開くと会話が隠れるため、「Back to conversation」ボタンが表示され、
// 押すと Plugins パネルが閉じて会話へ戻れることを検証する（広い画面ではこのボタンは出さない。最初のテスト参照）。
test('narrow Plugins page keeps a visible back control to the conversation', async ({
  page,
  baseURL,
}) => {
  await page.setViewportSize({ width: 1400, height: 900 });
  await installMockDaemon(page, createWebShellDaemonScenario(), { baseURL });
  await page.goto('/e2e/navigation-rail-harness.html?narrow');
  await expect(page.locator(homeColumn)).toBeHidden();
  await page.getByRole('button', { name: 'Toggle menu' }).click();
  await page
    .getByRole('dialog', { name: 'Workspace sidebar' })
    .getByRole('button', { name: 'Plugins', exact: true })
    .click();

  const panel = page.getByTestId('inline-panel');
  await expect(panel).toHaveAttribute('aria-label', 'Plugins');
  const back = panel.getByRole('button', {
    name: 'Back to conversation',
    exact: true,
  });
  await expect(back).toBeVisible();
  await back.click();
  await expect(panel).toHaveCount(0);
});

// 【補足】ワークスペースが 2 つあると Plugins の MCP タブのヘッダーにワークスペース選択（combobox）が出る。
// ホスト幅を 500px / 390px に狭めても、選択欄がタブと重ならず（矩形の交差判定）、ホストの右端からはみ出さないことを検証する。
// waitForTimeout(50) はスタイル変更後のレイアウト反映を少し待つため。
test('narrow Plugins header keeps the workspace picker clear of the tabs', async ({
  page,
  baseURL,
}) => {
  await page.setViewportSize({ width: 1400, height: 900 });
  const scenario = createWebShellDaemonScenario();
  scenario.capabilities.workspaces = [
    {
      id: 'primary',
      cwd: scenario.workspaceCwd,
      displayName: 'Primary',
      primary: true,
      trusted: true,
    },
    {
      id: 'secondary',
      cwd: '/tmp/qwen-web-shell-e2e-secondary',
      displayName: 'Secondary',
      primary: false,
      trusted: true,
    },
  ];
  await installMockDaemon(page, scenario, { baseURL });
  await page.goto('/e2e/navigation-rail-harness.html?narrow');
  await page.getByRole('button', { name: 'Toggle menu' }).click();
  await page
    .getByRole('dialog', { name: 'Workspace sidebar' })
    .getByRole('button', { name: 'Plugins', exact: true })
    .click();

  const panel = page.getByTestId('inline-panel');
  await panel.getByRole('tab', { name: 'MCP', exact: true }).click();
  const select = panel.getByRole('combobox', {
    name: 'Workspace',
    exact: true,
  });
  await expect(select).toBeVisible();
  const host = page.getByTestId('host-shell');
  const lastTab = panel.getByRole('tab').last();

  for (const width of [500, 390]) {
    await host.evaluate((element, next) => {
      element.style.width = `${next}px`;
    }, width);
    await page.waitForTimeout(50);
    const tabBox = (await lastTab.boundingBox())!;
    const selectBox = (await select.boundingBox())!;
    const hostBox = (await host.boundingBox())!;
    expect(selectBox.width).toBeGreaterThan(0);
    const overlaps =
      tabBox.x < selectBox.x + selectBox.width &&
      selectBox.x < tabBox.x + tabBox.width &&
      tabBox.y < selectBox.y + selectBox.height &&
      selectBox.y < tabBox.y + tabBox.height;
    expect(overlaps).toBe(false);
    // Wrapping the header must not push the picker out of the host: a build
    // that only shrinks the tab group keeps the tabs off the picker but leaves
    // it clipped at the host's right edge.
    // 日本語訳: ヘッダーを折り返しても、選択欄をホストの外へ押し出してはならない。タブのグループを縮めるだけの実装だと、
    // タブと選択欄の重なりは避けられても、選択欄がホストの右端で切れてしまう。
    expect(selectBox.x).toBeGreaterThanOrEqual(hostBox.x);
    expect(selectBox.x + selectBox.width).toBeLessThanOrEqual(
      hostBox.x + hostBox.width + 1,
    );
  }
});

// 【補足】ホスト幅 250px という極端に狭い場合でも、ドロワーがホストの内側に収まることを検証する。
test('a very narrow host still contains the compact drawer', async ({
  page,
  baseURL,
}) => {
  await page.setViewportSize({ width: 1400, height: 900 });
  await installMockDaemon(page, createWebShellDaemonScenario(), { baseURL });
  await page.goto('/e2e/navigation-rail-harness.html?narrow');
  await page.getByTestId('host-shell').evaluate((element) => {
    element.style.width = '250px';
  });
  await page.getByRole('button', { name: 'Toggle menu' }).click();
  const drawer = page.getByRole('dialog', { name: 'Workspace sidebar' });
  await expect(drawer).toBeVisible();
  const host = await page.getByTestId('host-shell').boundingBox();
  const bounds = await drawer.boundingBox();
  expect(bounds!.x).toBeGreaterThanOrEqual(host!.x);
  expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(host!.x + host!.width);
});

// 【補足】/mcp・/skills・/agents・/extensions といったローカル管理コマンドで管理パネルを開いても、
// Home 列は表示されたままで、レールの選択状態も Home のままであることを検証する（Plugins ページへ切り替わらない）。
test('local management commands keep Home visible and selected', async ({
  page,
  baseURL,
}) => {
  const scenario = createWebShellDaemonScenario();
  await installMockDaemon(page, scenario, { baseURL });
  await page.route('**/workspaces/*/runtime/mcp', (route) =>
    route.fulfill({ json: scenario.mcp }),
  );
  for (const command of ['mcp', 'skills', 'agents', 'extensions']) {
    await page.goto('/?language=en-US');
    await submitLocalCommand(page, `/${command}`);
    await expect(page.getByTestId('inline-panel')).toBeVisible();
    await expect(page.locator(homeColumn)).toBeVisible();
    await expect(
      page
        .locator(railSelector)
        .getByRole('button', { name: 'Home', exact: true }),
    ).toHaveAttribute('aria-current', 'page');
  }
});
