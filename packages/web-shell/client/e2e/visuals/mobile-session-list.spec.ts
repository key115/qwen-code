/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: サイドバーのセッション一覧の「密度」（長いタイトルを優先して見せ、
// PR バッジやピン留めボタンを詰めて配置する）を、iPhone 幅とデスクトップ幅で検証・撮影する visuals テスト。
// - データは ../utils/sessionListDensityFixture.ts の長いタイトル付きシナリオを使う。
// - CI（.github/workflows/web-shell-visuals.yml）は変更前（base）と変更後（head）の 2 回このスイートを実行し、
//   スクリーンショットを比較する。変更前の実行では環境変数 WEB_SHELL_VISUALS_ARM='before' が設定される。
//   変更前のコードには新しいレイアウトが無いため、IS_BASE_CAPTURE で期待値を切り替えている
//   （base: 行にピン留めボタンがある旧レイアウト / head: ボタンをメニューに移した新レイアウト）。
import { devices, expect, test } from '@playwright/test';
import {
  captureScreenshot,
  gotoSession,
  installScenario,
  resolveBaseURL,
  type VisualTheme,
} from './harness';
import {
  createSessionListDensityScenario,
  LONG_SESSION_TITLE,
} from '../utils/sessionListDensityFixture';

const LONG_TITLE = LONG_SESSION_TITLE;
const THEMES: readonly VisualTheme[] = ['dark', 'light'];
const IS_BASE_CAPTURE = process.env.WEB_SHELL_VISUALS_ARM === 'before';

// 【補足】フィクスチャ生成関数の薄い別名。テストごとに新しいシナリオ（可変オブジェクト）を作るために毎回呼ぶ。
function createSessionListScenario() {
  return createSessionListDensityScenario();
}

for (const theme of THEMES) {
  // 【補足】iPhone 13 相当（タッチ操作・390x844）の専用ブラウザコンテキストで、ドロワー型サイドバーを検証する。
  // 手順: (1) メニューボタンでドロワーを開く (2) 長いタイトルの行と PR バッジを確認
  // (3) サイドバー幅・タイトル幅・余白などの計測値をテスト結果に添付（後で差分を調べやすくするため）
  // (4) 幅やスタイルを assert して撮影 (5) 「More actions」メニューの Pin を押し、
  //     組織化（organization）API に { isPinned: true } が送られ、次は Unpin が出ることを確認（head のみ）
  // reducedMotion: 'reduce' でアニメーションを抑え、撮影結果を安定させる。
  test(`iPhone session list prioritizes the title (${theme})`, async ({
    browser,
  }, testInfo) => {
    const baseURL = resolveBaseURL(testInfo);
    const context = await browser.newContext({
      ...devices['iPhone 13'],
      viewport: { width: 390, height: 844 },
      baseURL,
      reducedMotion: 'reduce',
    });
    try {
      const page = await context.newPage();
      const scenario = createSessionListScenario();
      const daemon = await installScenario(page, scenario, baseURL);
      const organizationWrites: unknown[] = [];
      // 【補足】ピン留め API のモック。正規表現は Workspace 付き/無しの両方の URL 形式に一致する。
      // リクエスト本文を記録し、シナリオ側のセッション一覧も「ピン留め済み」に書き換え、
      // カタログの revision を上げて一覧の再取得で変更が反映されるようにする。
      if (!IS_BASE_CAPTURE) {
        await page.route(
          /\/(?:workspaces\/[^/]+\/)?session\/density-long-title\/organization$/,
          async (route) => {
            organizationWrites.push(route.request().postDataJSON());
            const pinnedAt = '2026-07-03T00:00:00.000Z';
            scenario.sessions = scenario.sessions.map((session) =>
              session.sessionId === 'density-long-title'
                ? { ...session, isPinned: true, pinnedAt }
                : session,
            );
            scenario.sessionCatalogVersion = {
              ...scenario.sessionCatalogVersion,
              revision: scenario.sessionCatalogVersion.revision + 1,
            };
            await route.fulfill({
              json: {
                sessionId: 'density-long-title',
                isPinned: true,
                pinnedAt: '2026-07-03T00:00:00.000Z',
                groupId: null,
                color: null,
              },
            });
          },
        );
      }
      await gotoSession(page, scenario, daemon, theme);
      await page.getByRole('button', { name: 'Toggle menu' }).tap();
      const drawer = page.getByRole('dialog', { name: 'Workspace sidebar' });
      const sidebar = drawer.getByRole('complementary', {
        name: 'Workspace sidebar',
      });
      await expect(sidebar).toBeVisible();
      const title = sidebar
        .locator('[data-web-shell-session-title]')
        .filter({ hasText: LONG_TITLE });
      await expect(title).toHaveCount(1);
      // 【補足】`locator('..')` は親要素（タイトルを含む行）を指す XPath 的な指定。
      const row = title.locator('..');
      const prBadge = row.getByRole('link', {
        name: 'Pull Request #52484',
        exact: true,
      });
      await expect(prBadge).toBeVisible();
      await expect(prBadge).toContainText('#52484');

      const titleBox = await title.boundingBox();
      const sidebarBox = await sidebar.boundingBox();
      if (!titleBox || !sidebarBox)
        throw new Error('The iPhone sidebar or session title is not laid out.');
      const metrics = {
        viewport: page.viewportSize(),
        sidebarWidth: sidebarBox.width,
        titleWidth: titleBox.width,
        pinButtons: await row
          .getByRole('button', { name: 'Pin', exact: true })
          .count(),
        prMarginLeft: await prBadge.evaluate(
          (element) => getComputedStyle(element).marginLeft,
        ),
        prPaddingLeft: await prBadge.evaluate(
          (element) => getComputedStyle(element).paddingLeft,
        ),
      };
      await testInfo.attach('iphone-session-list-metrics', {
        body: JSON.stringify(metrics, null, 2),
        contentType: 'application/json',
      });

      // 【補足】ドロワー幅: base では「画面幅の 70%、ただし 276〜420px に制限」、head では「画面幅の 85%」。
      // toBeCloseTo の第 2 引数 1 は小数第 1 位までの一致を求める精度指定。
      expect(sidebarBox.width).toBeCloseTo(
        IS_BASE_CAPTURE ? Math.min(Math.max(390 * 0.7, 276), 420) : 390 * 0.85,
        1,
      );
      if (!IS_BASE_CAPTURE) {
        // Leave room for DejaVu's wider PR-number metrics on the visual runner.
        // visuals 実行環境の DejaVu フォントは PR 番号の文字幅が広いので、その分の余裕を見ておく。
        expect(titleBox.width).toBeGreaterThan(110);
      }
      if (IS_BASE_CAPTURE) {
        await expect(
          row.getByRole('button', { name: 'Pin', exact: true }),
        ).toBeVisible();
      } else {
        await expect(
          row.getByRole('button', { name: 'Pin', exact: true }),
        ).toHaveCount(0);
        await expect(prBadge).toHaveCSS('margin-left', '2px');
        await expect(prBadge).toHaveCSS('padding-left', '2px');
        await expect(prBadge).toHaveCSS('padding-right', '2px');
        await expect(prBadge).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      }
      await captureScreenshot(page, `iphone-session-list-${theme}`);
      await expect(
        prBadge.locator('svg.lucide-git-pull-request'),
      ).toBeVisible();

      await row
        .getByRole('button', { name: 'More actions', exact: true })
        .tap();
      const menu = page.getByRole('menu');
      const pin = menu.getByRole('menuitem', { name: 'Pin', exact: true });
      if (IS_BASE_CAPTURE) await expect(pin).toHaveCount(0);
      else await expect(pin).toBeVisible();
      await captureScreenshot(page, `iphone-session-list-menu-${theme}`);
      if (!IS_BASE_CAPTURE) {
        await pin.tap();
        await expect.poll(() => organizationWrites.length).toBe(1);
        expect(organizationWrites[0]).toEqual({ isPinned: true });
        await expect(menu).toHaveCount(0);
        await row
          .getByRole('button', { name: 'More actions', exact: true })
          .tap();
        await expect(
          menu.getByRole('menuitem', { name: 'Unpin', exact: true }),
        ).toBeVisible();
      }
    } finally {
      await context.close();
    }
  });

  // 【補足】デスクトップ幅でも同じ密度のレイアウトになることを確認する。
  // 行にホバーすると「More actions」ボタンが完全に表示（opacity 1）され、head ではピン留めボタンが行から消え
  // メニュー内に Pin が出ることを確認して撮影する。
  test(`Desktop session list uses the same density (${theme})`, async ({
    page,
  }, testInfo) => {
    const scenario = createSessionListScenario();
    const daemon = await installScenario(
      page,
      scenario,
      resolveBaseURL(testInfo),
    );
    await gotoSession(page, scenario, daemon, theme);
    const sidebar = page.getByRole('complementary', {
      name: 'Workspace sidebar',
    });
    const title = sidebar
      .locator('[data-web-shell-session-title]')
      .filter({ hasText: LONG_TITLE });
    await expect(title).toHaveCount(1);
    const row = title.locator('..');
    await row.hover();
    const prBadge = row.getByRole('link', {
      name: 'Pull Request #52484',
      exact: true,
    });
    const more = row.getByRole('button', { name: 'More actions', exact: true });
    await expect(prBadge).toBeVisible();
    await expect(prBadge).toContainText('#52484');
    await expect(more).toBeVisible();
    await expect(more).toHaveCSS('opacity', '1');
    if (IS_BASE_CAPTURE) {
      await expect(
        row.getByRole('button', { name: 'Pin', exact: true }),
      ).toBeVisible();
    } else {
      await expect(
        row.getByRole('button', { name: 'Pin', exact: true }),
      ).toHaveCount(0);
      await expect(prBadge).toHaveCSS('margin-left', '2px');
      await expect(prBadge).toHaveCSS('padding-left', '2px');
      await expect(prBadge).toHaveCSS('padding-right', '2px');
      await expect(prBadge).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      const titleBox = await title.boundingBox();
      if (!titleBox)
        throw new Error('The desktop session title is not laid out.');
      expect(titleBox.width).toBeGreaterThan(120);
    }
    await captureScreenshot(page, `desktop-session-list-${theme}`);
    await expect(prBadge.locator('svg.lucide-git-pull-request')).toBeVisible();

    await more.click();
    const menu = page.getByRole('menu');
    const pin = menu.getByRole('menuitem', { name: 'Pin', exact: true });
    if (IS_BASE_CAPTURE) await expect(pin).toHaveCount(0);
    else await expect(pin).toBeVisible();
    await captureScreenshot(page, `desktop-session-list-menu-${theme}`);
  });
}
