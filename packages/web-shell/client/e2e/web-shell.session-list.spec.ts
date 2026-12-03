import { expect, test } from '@playwright/test';
import { TOUCH_COMPOSER_QUERY } from '../hooks/useIsTouchComposer';
import {
  createSessionListDensityScenario,
  LONG_SESSION_TITLE,
} from './utils/sessionListDensityFixture';
import {
  gotoSession,
  installScenario,
  resolveBaseURL,
} from './visuals/harness';

// 【補足】このファイルの役割: デスクトップ（マウス操作）環境でのサイドバーのセッション一覧の基本挙動を
// 検証する Playwright E2E テスト。タッチ端末向けの詳細な検証は web-shell.session-list.mobile.spec.ts にある。
// シナリオは ./utils/sessionListDensityFixture.ts、起動は ./visuals/harness.ts の共通ヘルパーを使う。

// 【補足】デスクトップでは、行のアクション（Pin/Archive 等）はホバーするまで透明かつクリック不可
// （opacity 0 / pointer-events none）で、ホバーで現れること、そしてリンク等を含まない普通のタイトルを
// ダブルクリックすると名前変更（Rename）入力欄が現在のタイトル入りで開くことを検証する。
test('Desktop double-click on a plain session title starts Rename @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createSessionListDensityScenario();
  const daemon = await installScenario(
    page,
    scenario,
    resolveBaseURL(testInfo),
  );
  await gotoSession(page, scenario, daemon, 'dark');
  const sidebar = page.getByRole('complementary', {
    name: 'Workspace sidebar',
  });
  const title = sidebar
    .locator('[data-web-shell-session-title]')
    .filter({ hasText: LONG_SESSION_TITLE });
  await expect(title).toHaveCount(1);
  await expect(title).toHaveCSS('flex-shrink', '1');
  const titleBox = await title.boundingBox();
  if (!titleBox) throw new Error('The desktop session title is not laid out.');
  expect(titleBox.width).toBeGreaterThan(120);
  const actionLayer = title
    .locator('..')
    .locator('div[class*="sessionActions"]');
  await expect(actionLayer).toHaveCSS('opacity', '0');
  await expect(actionLayer).toHaveCSS('pointer-events', 'none');
  await title.hover();
  await expect(actionLayer).toHaveCSS('opacity', '1');
  await expect(actionLayer).toHaveCSS('pointer-events', 'auto');
  const rename = sidebar.getByRole('textbox', { name: /^Rename:/ });
  await expect(rename).toHaveCount(0);
  await title.dblclick();
  await expect(rename).toBeVisible();
  await expect(rename).toHaveValue(LONG_SESSION_TITLE);
});

// 【補足】幅 400px の狭い画面ではサイドバーがドロワーになる。その幅が入力デバイスによって変わることを検証する:
// - fine pointer（マウス）: ドロワー幅の 70% を 220〜420px に収めた値（clamp）。
// - coarse pointer（タッチ）: 画面の 85%（400 × 0.85 = 340px）。
// CDP の Emulation.setTouchEmulationEnabled でタッチ端末かどうかをテスト中に切り替え、
// ../hooks/useIsTouchComposer.ts の TOUCH_COMPOSER_QUERY（メディアクエリ）が実際に切り替わるのを待ってから測る。
// 最後にマウスに戻すと元の幅に戻ることも確認する。
test('Narrow drawers preserve fine-pointer width and use 85 percent only for touch @smoke', async ({
  page,
  context,
}, testInfo) => {
  const scenario = createSessionListDensityScenario();
  const daemon = await installScenario(
    page,
    scenario,
    resolveBaseURL(testInfo),
  );
  await page.setViewportSize({ width: 400, height: 700 });
  await gotoSession(page, scenario, daemon, 'dark');
  const client = await context.newCDPSession(page);
  const media = async (coarse: boolean) => {
    await client.send('Emulation.setTouchEmulationEnabled', {
      enabled: coarse,
      ...(coarse ? { maxTouchPoints: 1 } : {}),
    });
    await expect
      .poll(() =>
        page.evaluate(
          (query) => matchMedia(query).matches,
          TOUCH_COMPOSER_QUERY,
        ),
      )
      .toBe(coarse);
  };
  await media(false);
  await page.getByRole('button', { name: 'Toggle menu' }).click();
  const sidebar = page.getByRole('complementary', {
    name: 'Workspace sidebar',
  });
  await expect(sidebar).toBeVisible();
  const measure = () =>
    sidebar.evaluate((element) => ({
      sidebar: element.getBoundingClientRect().width,
      drawer: element.parentElement!.getBoundingClientRect().width,
    }));
  const fine = await measure();
  expect(fine.sidebar).toBeCloseTo(
    Math.min(Math.max(fine.drawer * 0.7, 220), 420),
    0,
  );
  await media(true);
  await expect
    .poll(async () => Math.round((await measure()).sidebar))
    .toBe(340);
  await media(false);
  await expect.poll(async () => (await measure()).sidebar).toBe(fine.sidebar);
});
