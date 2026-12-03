/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Git 操作 UI（ブランチ選択ポップオーバー → コミットダイアログ → PR 作成フォーム）を
// 順に開いてスクリーンショットを撮る visuals テスト。UI の見た目を CI の before/after 比較で確認するためのもの。
// - モックデーモンのシナリオに gitStatus（ブランチ名・ステージ済み件数など）を与え、Git 情報が表示される状態を作る。
// - 'workspace_github_prs' 機能を有効にしているので、PR 作成ボタンが表示される。
import { expect, test } from '@playwright/test';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  turnCompleteEvent,
  userTextEvent,
} from '../utils/mockDaemon';
import {
  captureScreenshot,
  FIXED_CAPTURE_TIME,
  gotoSession,
  installScenario,
  resolveBaseURL,
  VISUAL_VIEWPORT,
} from './harness';

// 【補足】撮影用の固定ビューポートを全テストに適用する。
test.use({ viewport: { ...VISUAL_VIEWPORT } });

test('branch picker, commit dialog, create PR form', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario({
    capabilities: {
      features: [
        'session_events',
        'permission_vote',
        'session_permission_vote',
        'session_scope_override',
        'session_source_metadata',
        'workspace_settings',
        'workspace_voice',
        'workspace_github_prs',
      ],
    },
    gitStatus: {
      v: 2,
      workspaceCwd: '/mock/workspace',
      branch: 'feat/demo',
      detached: false,
      staged: 2,
      unstaged: 1,
      untracked: 1,
      conflicted: 0,
      hasUpstream: true,
      ahead: 3,
      behind: 0,
      stashCount: 0,
      operation: null,
      // Derived from the frozen capture instant per the harness rule: a value
      // meant to be "now" must not come from Node's real clock. No behaviour
      // rides on it either way -- BranchPickerPopover stamps
      // `listingFetchedAt` from the frozen clock and returns early on
      // `at <= listingFetchedAt`, which a real-clock value (months BELOW the
      // future-dated constant) and this value (exact equality) both satisfy.
      // Exercising the reconcile path would need an explicit
      // `FIXED_CAPTURE_TIME.getTime() + 1`.
      // ハーネスのルールに従い、固定した撮影時刻から算出する: 「現在」を意味する値は Node の実時計から取ってはならない。
      // とはいえ、どちらの値でも挙動は変わらない。BranchPickerPopover は固定時計から `listingFetchedAt` を記録し、
      // `at <= listingFetchedAt` なら早期 return する。実時計の値（未来日付の定数より数か月「前」）も、
      // この値（ちょうど等しい）も、どちらもこの条件を満たす。
      // 突き合わせ（reconcile）の経路を通したいなら、明示的に `FIXED_CAPTURE_TIME.getTime() + 1` が必要。
      computedAt: FIXED_CAPTURE_TIME.getTime(),
    },
    events: [
      userTextEvent('Add a branch picker to the web shell', { id: 1 }),
      assistantTextEvent(
        'Done! I added the branch picker with search, checkout, and commit support.',
        { id: 2 },
      ),
      turnCompleteEvent('prompt-1', { id: 3 }),
    ],
  });

  const daemon = await installScenario(
    page,
    scenario,
    resolveBaseURL(testInfo),
  );
  await gotoSession(page, scenario, daemon, 'dark');

  // Wait for the composer to be ready
  // 入力欄（Composer）の準備ができるまで待つ
  await expect(page.locator('[data-web-shell-composer]')).toBeVisible({
    timeout: 10000,
  });
  await page.waitForTimeout(1000);

  // 【補足】環境パネルを開き、現在のブランチ名 'feat/demo' の行をクリックしてブランチ選択ポップオーバーを出す。
  // waitForTimeout は表示アニメーション等が落ち着くまでの固定待ち。
  await page.locator('[data-web-shell-environment-toggle]').click();
  const environment = page.getByTestId('environment-panel');
  await expect(environment).toBeVisible();
  const branchRow = environment.getByRole('button', {
    name: 'feat/demo',
    exact: true,
  });
  await expect(branchRow).toBeVisible();
  await branchRow.click();
  await page.waitForTimeout(1500);

  // Screenshot 1: Branch picker popover
  // スクリーンショット 1: ブランチ選択ポップオーバー
  await captureScreenshot(page, '01-branch-picker');

  // Click "Commit" action in the picker
  // ピッカー内の「Commit」操作をクリックする
  const commitAction = page.locator('button:has-text("Commit")').first();
  await expect(commitAction).toBeVisible({ timeout: 3000 });
  await commitAction.click();
  await page.waitForTimeout(2000);

  // Screenshot 2: Commit dialog
  // スクリーンショット 2: コミットダイアログ
  await captureScreenshot(page, '02-commit-dialog');

  // Click "Create Pull Request" button
  // 「Create Pull Request」ボタンをクリックする
  // 【補足】ボタン文言は表示幅等で 'Create PR' に短縮されうるため、どちらにも一致するセレクタにしている。
  const createPrBtn = page
    .locator(
      'button:has-text("Create Pull Request"), button:has-text("Create PR")',
    )
    .first();
  await expect(createPrBtn).toBeVisible({ timeout: 3000 });
  await createPrBtn.click();
  await page.waitForTimeout(2000);

  // Screenshot 3: Create PR form
  // スクリーンショット 3: PR 作成フォーム
  await captureScreenshot(page, '03-create-pr-form');
});
