import { expect, test } from '@playwright/test';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
} from './utils/mockDaemon';
import { completeReplay } from './visuals/harness';

// 【補足】このファイルの役割: ストリーミング中のステータス行（「12s · ↑ 1.2k tokens · esc to cancel」）に、
// 旧機能の「ローテーションするローディングフレーズ（loading phrases）」が一切出ないことを検証する。
// 非推奨の設定 ui.accessibility.enableLoadingPhrases が true で届いても表示しないこと、
// ステータス文字の装飾（::before/::after の擬似要素や色の差）が無いことを、ライト/ダーク両テーマで確かめる。
// 画面は e2e/settings-harness.html（設定画面のテスト用ハーネス）経由で開く。

for (const theme of ['light', 'dark'] as const) {
  test(`streaming status omits rotating loading phrases (${theme}) @smoke`, async ({
    page,
  }, testInfo) => {
    const phrase = 'Host loading phrase';
    const scenario = createWebShellDaemonScenario();
    // Even if an older daemon or settings file still sends the deprecated key
    // set to true, rotating loading phrases must never render.
    // 古いデーモンや設定ファイルが非推奨キーを true のまま送ってきても、
    // ローテーションするローディングフレーズは決して描画してはならない。
    scenario.settings.settings.push({
      key: 'ui.accessibility.enableLoadingPhrases',
      type: 'boolean',
      label: 'Enable Loading Phrases (deprecated)',
      category: 'UI',
      requiresRestart: false,
      default: false,
      values: { effective: true },
    });
    const daemon = await installMockDaemon(page, scenario, {
      baseURL: String(testInfo.project.use.baseURL),
    });
    // 【補足】loadingPhrase はハーネスに渡す「ホストが指定したフレーズ」。これが画面に出ないことを後で確認する。
    const params = new URLSearchParams({
      sessionId: scenario.sessionId,
      loadingPhrase: phrase,
      theme,
      sidebar: 'false',
    });
    await page.clock.install();
    await page.goto(`/e2e/settings-harness.html?${params}`);
    await completeReplay(
      page,
      daemon,
      scenario.sessionId,
      scenario.events.length,
    );
    // 【補足】アシスタントの途中テキストを 1 件流し、「応答ストリーミング中」の状態にする。
    const stream = () =>
      daemon.sendEvent(
        assistantTextEvent('Response in progress', {
          sessionId: scenario.sessionId,
        }),
      );
    await stream();
    const meta = page
      .locator('span')
      .filter({ hasText: /^\d+s.*esc to cancel$/ });
    await expect(meta).toBeVisible();
    const status = meta.locator('..');
    // 【補足】「装飾のない素の表示」の判定:
    // - テキストが「秒数 · ↑/↓ トークン数 · esc to cancel」の形式だけである。
    // - ::before/::after の擬似要素に content が無い（CSS でフレーズを差し込んでいない）。
    // - 文字色が同じステータス行の先頭 span と同じ（強調色・シマー効果などが無い）。
    // expect.poll は条件を満たすまで評価を繰り返す（CSS 適用待ちのため）。
    const expectCleanPresentation = async () => {
      await expect(meta).toHaveText(
        /^\d+s · [↑↓] [\d.]+k? tokens · esc to cancel$/,
      );
      await expect
        .poll(() =>
          meta.evaluate((element) => ({
            before: getComputedStyle(element, '::before').content,
            after: getComputedStyle(element, '::after').content,
            color: getComputedStyle(element).color,
          })),
        )
        .toEqual({
          before: 'none',
          after: 'none',
          color: await status
            .locator('span')
            .first()
            .evaluate((element) => getComputedStyle(element).color),
        });
    };
    await expectCleanPresentation();
    await expect(status.locator('span').first()).not.toBeEmpty();
    await expect(status).toContainText('tokens');
    await expect(page.getByText(phrase, { exact: true })).toHaveCount(0);
    await page.screenshot({
      path: testInfo.outputPath(`streaming-status-removed-${theme}.png`),
    });

    // 【補足】時間を 16 秒進める。旧実装ではここでフレーズが切り替わっていたため、
    // 時間経過後もフレーズが出ず表示が素のままであることを確認する。続けて狭い画面幅でも確認する。
    await page.clock.fastForward(16_000);
    await stream();
    await expect(meta).toBeVisible();
    await expect(page.getByText(phrase, { exact: true })).toHaveCount(0);
    await expectCleanPresentation();

    await page.setViewportSize({ width: 600, height: 900 });
    await expectCleanPresentation();
    await page.screenshot({
      path: testInfo.outputPath(`streaming-status-removed-narrow-${theme}.png`),
    });
  });
}
