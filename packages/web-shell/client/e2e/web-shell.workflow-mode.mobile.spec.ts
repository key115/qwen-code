/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, test } from '@playwright/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
} from './utils/mockDaemon';

// 【補足】このファイルの役割: スマホ幅（390px）のタッチ操作で、入力欄の「+」メニュー内にある
// Workflow モードのトグルを検証する Playwright E2E テスト（デスクトップ版は
// ./web-shell.workflow-mode.spec.ts、実行時の挙動は ./web-shell.workflow-mode.runtime.spec.ts）。
// 想定状況: セッション設定（configOptions）の workflow_mode は 'on' だが、_meta の
// 'qwen.workflowMode' で available: false（現在は利用不可）と申告されている。
// 検証点:
// 1. トグルは押下状態（aria-pressed=true）のまま操作可能で、「オンだが利用不可」の説明が出る
//    （利用不可でもオフに戻せる＝ reversible であることが重要）。
// 2. 詳細ダイアログが画面幅内に収まり、行の高さが隣の Plan 項目より高くならない。
// 3. タップでオフにすると config-option 要求が 1 回だけ送られ、オフ後は（利用不可なので）
//    再度オンにできないよう無効化される。プロンプト送信は発生しない。
// 英語/ライトテーマと中国語/ダークテーマの 2 通りで実行する。

for (const { language, theme } of [
  { language: 'en', theme: 'light' },
  { language: 'zh-CN', theme: 'dark' },
]) {
  test(`touch Workflow control keeps unavailable-on reversible at 390px ${language} ${theme} @smoke`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.addInitScript(
      ({ language, theme }) => {
        localStorage.setItem('qwen-code-web-shell-language', language);
        localStorage.setItem('qwen-code-web-shell-theme', theme);
      },
      { language, theme },
    );
    const scenario = createWebShellDaemonScenario({
      state: {
        configOptions: [
          {
            id: 'workflow_mode',
            name: 'Workflow mode',
            type: 'select',
            currentValue: 'on',
            options: [
              { value: 'off', name: 'Off' },
              { value: 'on', name: 'On' },
            ],
            _meta: {
              'qwen.workflowMode': {
                available: false,
                effective: false,
                reason: 'workflow_unavailable',
              },
            },
          },
        ],
      },
    });
    const daemon = await installMockDaemon(page, scenario, {
      baseURL: String(testInfo.project.use.baseURL),
    });
    await page.goto(`/session/${scenario.sessionId}`);
    await daemon.sse.waitForConnection(scenario.sessionId);
    await daemon.sendEvent(
      replayCompleteEvent({ sessionId: scenario.sessionId }),
    );
    const trigger = page.getByTestId('composer-add-menu-trigger');
    const toggle = page.getByTestId('composer-add-menu-workflow');
    await expect(toggle).toHaveCount(0);
    await trigger.tap();
    await expect(toggle).toHaveAttribute('aria-pressed', 'true');
    await expect(toggle).toBeEnabled();
    await expect(toggle).toContainText(
      language === 'en'
        ? 'Workflow mode is on, but currently unavailable.'
        : 'Workflow 模式已开启，但当前不可用。',
    );
    const details = page.getByRole('dialog');
    await expect(details).toBeVisible();
    // 【補足】ダイアログの表示アニメーション（Web Animations API）がすべて終わるまで待ってから
    // 位置とサイズを測る。途中のフレームで測ると拡大縮小中の値になってしまうため。
    await details.evaluate(async (element) => {
      await Promise.all(
        element.getAnimations().map((animation) => animation.finished),
      );
    });
    await toggle.scrollIntoViewIfNeeded();
    const rowBounds = await toggle.boundingBox();
    const planBounds = await page
      .getByTestId('composer-add-menu-plan')
      .boundingBox();
    expect(rowBounds).not.toBeNull();
    expect(planBounds).not.toBeNull();
    expect(rowBounds!.height).toBeLessThanOrEqual(planBounds!.height + 1);
    const detailsBounds = await details.boundingBox();
    expect(detailsBounds).not.toBeNull();
    expect(detailsBounds!.x).toBeGreaterThanOrEqual(0);
    expect(detailsBounds!.x + detailsBounds!.width).toBeLessThanOrEqual(390);
    await testInfo.attach('workflow-details-bounds', {
      body: JSON.stringify({
        viewport: page.viewportSize(),
        rect: detailsBounds,
      }),
      contentType: 'application/json',
    });
    await page.screenshot({
      path: testInfo.outputPath(`workflow-${language}-${theme}-details.png`),
      animations: 'disabled',
    });
    // 【補足】testInfo.attach() は測定値をテストレポートに添付する（失敗時の調査用）。
    // 以下、トグルをタップしてオフにし、メニューを開き直して状態を確認する。
    await toggle.tap();
    await expect(details).toBeHidden();
    await trigger.tap();
    await expect(toggle).toHaveAttribute('aria-pressed', 'false');
    await expect(toggle).toBeDisabled();
    expect(
      daemon.configOptionRequests().map((request) => request.body),
    ).toEqual([{ configId: 'workflow_mode', value: 'off' }]);
    expect(daemon.promptRequests()).toHaveLength(0);
    const bounds = await toggle.boundingBox();
    expect(bounds).not.toBeNull();
    expect(bounds!.x).toBeGreaterThanOrEqual(0);
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(390);
    await page.screenshot({
      path: testInfo.outputPath(`workflow-${language}-${theme}-off.png`),
    });
    await page.keyboard.press('Escape');
    await expect(
      page.locator('[data-web-shell-composer-submit]'),
    ).toBeVisible();
  });
}
