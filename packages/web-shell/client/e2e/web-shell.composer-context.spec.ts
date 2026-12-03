/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { test, expect } from '@playwright/test';
import { installMockDaemon } from './utils/mockDaemon';
import { createGitWorkspaceScenario } from './utils/gitScenario';

// 【補足】このファイルの役割: 入力欄（composer）の上にある「コンテキスト行」
// （[data-web-shell-composer-context-row]。ワークスペース選択ボタンや git ブランチのチップが並ぶ行）の
// 見た目と操作を Playwright で検証する E2E テスト。
// - utils/gitScenario.ts の createGitWorkspaceScenario() で git 状態を持つモックデーモンのシナリオを作り、
//   utils/mockDaemon.ts の installMockDaemon() でブラウザの通信をモックに向ける。
// - 検証内容: 行の背景色が透明でないこと、git チップは枠線・背景・アイコン無しであること、
//   長いブランチ名がツールチップで全文表示されること、ポップオーバー/ドロップダウンの開閉と向き、
//   モバイル幅（390px）でツールチップがはみ出さないこと。
// - スクリーンショットは testInfo.outputPath() に保存され、目視確認用の成果物になる。
test('connected composer context background', async ({ page }, testInfo) => {
  // 【補足】100 文字超の長いブランチ名で、チップ内の省略表示とツールチップの折り返しを試す。
  // 2 つ目のワークスペースを追加するのは、Workspace ボタン（ドロップダウン）を表示させるため【推測】。
  const branch = `feature/${'a'.repeat(100)}`;
  const scenario = createGitWorkspaceScenario({
    gitStatus: { v: 2, workspaceCwd: '/tmp/qwen-web-shell-e2e', branch },
  });
  scenario.capabilities.workspaces.push({
    id: 'secondary',
    cwd: '/tmp/another-project',
    trusted: true,
    primary: false,
  });
  await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await page.goto('/?theme=light');
  const row = page.locator('[data-web-shell-composer-context-row]');
  await expect(row).toBeVisible();
  await expect(row).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  const git = row.locator('[data-testid=git-mode-chip]');
  await expect(git).toHaveCSS('border-top-width', '0px');
  await expect(git).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await expect(git.locator(':scope > svg')).toBeHidden();
  await expect(git).toHaveCSS('padding-right', '12px');
  await git.hover();
  await expect(page.getByRole('tooltip')).toHaveText(branch);
  await page.screenshot({ path: testInfo.outputPath('composer-light.png') });
  // 【補足】チップをクリックするとポップオーバーが開き、その間はツールチップが消えること、
  // Workspace のドロップダウンは入力欄の上方向（data-side="top"）に開くことを確認する。
  await git.click();
  await expect(page.locator('[data-slot=popover-content]')).toBeVisible();
  await expect(page.getByRole('tooltip')).toBeHidden();
  await page.keyboard.press('Escape');
  await row.getByRole('button', { name: 'Workspace', exact: true }).click();
  await expect(
    page.locator('[data-slot=dropdown-menu-content]'),
  ).toHaveAttribute('data-side', 'top');
  await page.keyboard.press('Escape');
  // Escape restores focus to the Workspace button. At the narrow width its
  // focus-triggered tooltip can then open alongside the git tooltip below,
  // so start the mobile hover check from a neutral focus state.
  //
  // 日本語
  // Escape を押すとフォーカスが Workspace ボタンに戻る。狭い幅では、フォーカスで開く
  // そのボタンのツールチップが下の git ツールチップと同時に開いてしまうことがあるので、
  // フォーカスを外した中立状態からモバイルのホバー確認を始める。
  await row.getByRole('button', { name: 'Workspace', exact: true }).blur();
  await page.setViewportSize({ width: 390, height: 844 });
  await git.hover();
  await expect(page.getByRole('tooltip')).toHaveText(branch);
  // 【補足】scrollWidth <= clientWidth なら横方向にはみ出していない（長いブランチ名が折り返されている）。
  const tooltip = page.locator('[data-slot="tooltip-content"]');
  expect(
    await tooltip.evaluate(
      (element) => element.scrollWidth <= element.clientWidth,
    ),
  ).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('composer-mobile.png') });
});
