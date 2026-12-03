/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, test, type Page } from '@playwright/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
} from './utils/mockDaemon';

/**
 * QwenLM/qwen-code#12874: once the docked right panel is open, the header
 * toggle unmounts by design and the panel's own toolbar button (same label)
 * takes over the close action. On the macOS Desktop shell the fixed 38px
 * overlay-titlebar drag region used to cover that button, so the second
 * "toggle" click never reached it and the panel could not be closed.
 *
 * 日本語
 * QwenLM/qwen-code#12874 の回帰テスト: ドッキングされた右パネルを開くと、ヘッダーのトグルは
 * 設計上アンマウントされ、パネル自身のツールバーボタン（同じラベル）が「閉じる」操作を引き継ぐ。
 * macOS のデスクトップ版シェルでは、固定 38px のオーバーレイ・タイトルバーのドラッグ領域が
 * そのボタンを覆っていたため、2 回目の「トグル」クリックが届かず、パネルを閉じられなかった。
 */

// 【補足】このファイルの役割: 右パネル（Right panel）の開閉トグルが、通常時と macOS デスクトップ版
// （タイトルバーのドラッグ領域が重なる環境）の両方で正しくクリックできることを検証する Playwright E2E テスト。
// デーモンは ./utils/mockDaemon.ts のモック（page.route で HTTP を横取り）を使い、実サーバーは起動しない。

const RIGHT_PANEL = 'aside[aria-label="Right panel"]';
const TOGGLE_NAME = 'Toggle right panel';

// 【補足】既定シナリオのモックデーモンを仕込んでセッション画面を開き、ヘッダー側の
// 右パネルトグルが表示されるまで待ってからそのロケーターを返す共通準備処理。
async function openSessionWithMockDaemon(page: Page, baseURL: string) {
  const scenario = createWebShellDaemonScenario();
  await installMockDaemon(page, scenario, { baseURL });
  await page.goto(`/session/${encodeURIComponent(scenario.sessionId)}`);
  const headerToggle = page.getByRole('button', { name: TOGGLE_NAME });
  await expect(headerToggle).toBeVisible();
  return headerToggle;
}

// 【補足】通常環境（macOS タイトルバー無し）での基本動作: ヘッダーのトグルで開き、
// パネル内のトグルに役割が引き継がれ（同名ボタンが 1 つだけになる）、それで閉じられることを確認する。
test('docked right panel closes from its own toolbar toggle', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const baseURL = String(testInfo.project.use.baseURL);
  const headerToggle = await openSessionWithMockDaemon(page, baseURL);

  await headerToggle.click();
  const panel = page.locator(RIGHT_PANEL);
  await expect(panel).toBeVisible();

  // Hand-over: the header toggle unmounts once the panel is open, and the
  // panel's toolbar button (same label, pressed) becomes the only toggle.
  // （引き継ぎ: パネルが開くとヘッダーのトグルはアンマウントされ、パネルのツールバーボタン
  // （同じラベルで aria-pressed=true）が唯一のトグルになる）
  const panelToggle = panel.getByRole('button', { name: TOGGLE_NAME });
  await expect(panelToggle).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByRole('button', { name: TOGGLE_NAME })).toHaveCount(1);

  await panelToggle.click();
  await expect(panel).toBeHidden();
});

// 【補足】#12874 の本体。window.__QWEN_CODE_MACOS_TITLEBAR__ = true をページ読み込み前に
// 仕込むことで、デスクトップアプリ（macOS）環境を擬似的に再現し、タイトルバーのドラッグ領域
// （.qwen-code-macos-titlebar-drag-region）が描画された状態でパネルのトグルが押せるかを検証する。
test('macOS desktop titlebar drag region does not occlude the panel toggle', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  // 【補足】`window as unknown as {...}` は二段キャストで、window 型に無いプロパティを
  // 型エラー無しで代入するための TypeScript の書き方（Java のキャストより緩い、型検査だけの変換）。
  await page.addInitScript(() => {
    (
      window as unknown as { __QWEN_CODE_MACOS_TITLEBAR__?: boolean }
    ).__QWEN_CODE_MACOS_TITLEBAR__ = true;
  });
  const baseURL = String(testInfo.project.use.baseURL);
  const headerToggle = await openSessionWithMockDaemon(page, baseURL);

  const dragRegion = page.locator('.qwen-code-macos-titlebar-drag-region');
  await expect(dragRegion).toBeAttached();

  await headerToggle.click();
  const panel = page.locator(RIGHT_PANEL);
  await expect(panel).toBeVisible();

  const panelToggle = panel.getByRole('button', { name: TOGGLE_NAME });
  await expect(panelToggle).toBeVisible();

  // The button's click point must resolve to the button itself (or its
  // contents), not to the fixed drag region painted above the dock.
  // （ボタンの中心座標で elementFromPoint() を呼び、最前面にある要素がボタン自身（またはその子孫）で
  // あることを確認する。ドックの上に固定描画されたドラッグ領域が返ってきたら「覆われている」）
  const occluded = await panelToggle.evaluate((button) => {
    const rect = button.getBoundingClientRect();
    const hit = document.elementFromPoint(
      rect.x + rect.width / 2,
      rect.y + rect.height / 2,
    );
    return hit !== null && hit !== button && !button.contains(hit);
  });
  expect(occluded).toBe(false);

  // Playwright's hit-target check would keep retrying while the drag region
  // intercepts pointer events, so this click alone catches the occlusion.
  // （Playwright のクリックは「対象がポインターイベントを受け取れるか」を確認し、ドラッグ領域が
  // イベントを横取りしている間は再試行し続ける。よってこのクリックだけで覆い隠しを検出でき、
  // 覆われていれば 10 秒でタイムアウトして失敗する）
  await panelToggle.click({ timeout: 10_000 });
  await expect(panel).toBeHidden();
});
