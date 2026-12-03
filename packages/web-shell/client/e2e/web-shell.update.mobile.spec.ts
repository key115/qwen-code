import { expect, test, devices } from '@playwright/test';
import type { DaemonUpdateStatus } from '@qwen-code/sdk/daemon';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
} from './utils/mockDaemon';

// 【補足】このファイルの役割: スマートフォン表示（Pixel 7 をエミュレート）で、サイドバーの
// ドロワー（引き出しメニュー）から開く「手動アップデート案内パネル」を検証する Playwright E2E テスト。
// デスクトップ版の同機能は ./web-shell.update.spec.ts で検証している。
// canInstall: false（自動インストール不可）なので、パネルには npm コマンドの手順が表示される。

// 【補足】test.use() でこのファイル内の全テストに端末設定（画面サイズ・タッチ対応・UA）を適用する。
test.use({ ...devices['Pixel 7'] });

// 【補足】検証内容:
// 1. ドロワーからアップデート項目を開くと手動手順パネルが出る。
// 2. パネル上の touchmove はスクロールロックで止められない（手順をタッチでスクロールできる）。
// 3. 背後のページ（body）の touchmove は止められる（背景がスクロールしない）。
// 4. Escape でドロワー全体が閉じない。
// 5. 自動更新 API（prepare / restart）は一度も呼ばれない。
test('manual update panel survives drawer Escape and touch scrolling @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  scenario.capabilities.features.push('daemon_update');
  scenario.capabilities.qwenCodeVersion = '0.24.4';
  await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  let preparations = 0;
  let restarts = 0;
  // 【補足】アップデート状態 API を常に「新版あり・自動インストール不可」で返すモック。
  // POST が来たら prepare（更新準備）か restart（再起動）かを数え、呼ばれていないことを後で確認する。
  // `satisfies DaemonUpdateStatus` は「型に適合するか検査するが、値の型推論は変えない」構文。
  await page.route('**/daemon/update**', async (route) => {
    if (route.request().method() === 'POST') {
      if (route.request().url().endsWith('/prepare')) preparations++;
      else restarts++;
    }
    await route.fulfill({
      json: {
        state: 'available',
        currentVersion: '0.24.4',
        latestVersion: '0.24.6',
        canInstall: false,
        instructions: [
          'Run the following to update:',
          '  npm install -g @qwen-code/qwen-code@0.24.6',
        ],
      } satisfies DaemonUpdateStatus,
    });
  });
  await page.goto(`/session/${scenario.sessionId}?language=en`);
  await page.getByRole('button', { name: 'Toggle menu' }).tap();
  const drawer = page.getByRole('dialog', { name: 'Workspace sidebar' });
  await expect(drawer).toBeVisible();

  let entry = page.locator('[data-web-shell-update]');
  if (!(await entry.isVisible().catch(() => false))) {
    // Rail layout keeps the update button inside the More popover.
    // レール型レイアウトでは、アップデートボタンは「More」ポップオーバーの中にある。
    await drawer.getByRole('button', { name: 'More', exact: true }).tap();
    entry = page.locator('[data-web-shell-update]');
  }
  await expect(entry).toBeVisible();
  await entry.tap();
  const panel = page.locator('[data-web-shell-update-manual]');
  await expect(panel).toBeVisible();
  // The panel portals outside the drawer subtree, so the drawer's touchmove
  // scroll lock must exempt it or the guidance cannot be scrolled by touch.
  //
  // 日本語
  // パネルはポータル（portal: DOM ツリー上の別の場所に描画する仕組み）でドロワーの外に置かれる。
  // そのため、ドロワーの touchmove スクロールロックがパネルを例外扱いしないと、
  // 案内文をタッチでスクロールできなくなる。
  // 【補足】defaultPrevented が false なら「ロック処理が preventDefault() しなかった」＝スクロール可能。
  const panelPrevented = await panel.evaluate((element) => {
    const event = new Event('touchmove', { bubbles: true, cancelable: true });
    (element.querySelector('pre') ?? element).dispatchEvent(event);
    return event.defaultPrevented;
  });
  expect(panelPrevented).toBe(false);
  // The page behind the drawer must stay locked.
  // ドロワーの背後のページはロックされたままでなければならない。
  const bodyPrevented = await page.evaluate(() => {
    const event = new Event('touchmove', { bubbles: true, cancelable: true });
    document.body.dispatchEvent(event);
    return event.defaultPrevented;
  });
  expect(bodyPrevented).toBe(true);

  // Escape may close the popover itself, but never the whole drawer.
  // Escape でポップオーバー自体は閉じてもよいが、ドロワー全体を閉じてはならない。
  await page.keyboard.press('Escape');
  await expect(drawer).toBeVisible();
  expect(preparations).toBe(0);
  expect(restarts).toBe(0);
  await page.screenshot({
    path: testInfo.outputPath('update-manual-drawer.png'),
  });
});
