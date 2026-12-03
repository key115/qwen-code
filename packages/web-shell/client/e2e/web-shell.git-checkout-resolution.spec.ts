/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, test, type Page } from '@playwright/test';
import {
  installMockDaemon,
  type MockDaemonController,
  type WebShellDaemonScenario,
} from './utils/mockDaemon';
import { createGitWorkspaceScenario } from './utils/gitScenario';

// 【補足】このファイルの役割: 未コミットの変更があるワークスペースでブランチ切り替え（git checkout）が
// 拒否された時の「解決 UI」を検証する E2E テスト。拒否後に
// 「変更を stash して切り替え」「変更を破棄して切り替え（確認付き）」「キャンセル」を選べること、
// それぞれでデーモンへ送る POST /git/checkout の body（stash: true / force: true / 送信なし）が正しいことを確かめる。
// モックデーモンは scenario.gitCheckoutDirty=true の時、オプション無しの checkout を本物の git と同様に拒否する
// （./utils/mockDaemon.ts の checkout ハンドラー）。シナリオは ./utils/gitScenario.ts で作る。
//
// 【補足】セッション画面を開き、入力欄（コンポーザー）が表示されるまで待つ。
async function gotoSession(page: Page, scenario: WebShellDaemonScenario) {
  await page.goto(`/session/${encodeURIComponent(scenario.sessionId)}`);
  await expect(page.locator('[data-web-shell-composer]')).toBeVisible({
    timeout: 10_000,
  });
}

// Same trigger route as the remotes spec: the environment panel's branch
// row opens the picker. Reusable without a reload — the kept-stash warning
// lives in component state, and the toggle must not close an open panel.
// 日本語
// remotes の spec と同じ起動経路: 環境パネルのブランチ行からピッカーを開く。リロードなしで再利用できる。
// 「stash に残した」警告はコンポーネントの状態（state）に保持されており、トグルを押すと
// 開いているパネルを閉じてしまうので、パネルが開いていない時だけトグルを押す。
async function openBranchPicker(page: Page, scenario: WebShellDaemonScenario) {
  const environment = page.getByTestId('environment-panel');
  if (!(await environment.isVisible())) {
    await page.locator('[data-web-shell-environment-toggle]').click();
  }
  await expect(environment).toBeVisible();
  const branchRow = environment.getByRole('button', {
    name: scenario.gitStatus?.branch ?? 'main',
    exact: true,
  });
  await expect(branchRow).toBeVisible({ timeout: 10_000 });
  await branchRow.click();
  const popover = page.locator('[data-slot="popover-content"]');
  await expect(popover).toBeVisible({ timeout: 5_000 });
  return popover;
}

// 【補足】モックデーモンが記録した要求から POST /git/checkout だけを取り出す。
function checkoutRequests(daemon: MockDaemonController) {
  return daemon.requests.filter(
    (r) => r.method === 'POST' && /\/git\/checkout\/?$/.test(r.path),
  );
}

async function refuseCheckout(popover: ReturnType<Page['locator']>) {
  // 'main' appears in both the Recent and Local sections; either row
  // checks out the same ref.
  // 'main' は「最近（Recent）」と「ローカル（Local）」の両セクションに出るが、どちらの行でも同じ ref に切り替わる。
  // 【補足】未コミット変更があるので最初の checkout は拒否され、「Switch blocked by uncommitted changes」が出る。
  await popover
    .getByRole('button', { name: 'main', exact: true })
    .first()
    .click();
  await expect(
    popover.getByText('Switch blocked by uncommitted changes'),
  ).toBeVisible();
}

// 【補足】「stash して切り替え」を選ぶと stash: true 付きで再送され、
// 作成された stash エントリ名（a1b2c3d4e5f6）を含む警告が出て、ピッカーを閉じて開き直しても残ることを検証する。
// @smoke はスモークテスト（重要な基本動作の最小セット）として選別するためのタグ。
test('dirty checkout offers stash and switch, keeping the entry named @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createGitWorkspaceScenario({ gitCheckoutDirty: true });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await gotoSession(page, scenario);
  const popover = await openBranchPicker(page, scenario);
  await refuseCheckout(popover);

  // The plain refusal sent no resolution options.
  // 最初の（拒否された）要求には解決オプションが付いていない。
  expect(checkoutRequests(daemon)).toHaveLength(1);
  expect(checkoutRequests(daemon)[0]!.body).toEqual({ ref: 'main' });

  await popover
    .getByRole('button', { name: 'Stash Changes and Switch' })
    .click();
  await expect.poll(() => checkoutRequests(daemon).length).toBe(2);
  expect(checkoutRequests(daemon)[1]!.body).toEqual({
    ref: 'main',
    stash: true,
  });

  // A stash success keeps the picker open so the kept-entry warning — the
  // only record of where the changes went — is painted immediately.
  // stash に成功してもピッカーは開いたままにし、「変更を保存した stash エントリ」の警告
  // （変更の行き先を示す唯一の記録）がすぐに表示されるようにする。
  await expect(popover).toBeVisible();
  await expect(
    popover.getByText(/kept in stash entry a1b2c3d4e5f6/),
  ).toBeVisible();

  // The warning is sticky: it survives a close/reopen too.
  // この警告は消えずに残る: 閉じて開き直しても表示される。
  await page.keyboard.press('Escape');
  await expect(popover).not.toBeVisible();
  await openBranchPicker(page, scenario);
  await expect(
    page
      .locator('[data-slot="popover-content"]')
      .getByText(/kept in stash entry a1b2c3d4e5f6/),
  ).toBeVisible();
});

// 【補足】「破棄して切り替え」は誤操作でデータを失わないよう 2 段階確認になっていることを検証する。
// 1 回目のクリックでは確認文言が出るだけで要求は送らず、「Discard and Switch」で force: true 付きの要求を送り、ピッカーを閉じる。
test('dirty checkout offers discard and switch behind a confirm @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createGitWorkspaceScenario({ gitCheckoutDirty: true });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await gotoSession(page, scenario);
  const popover = await openBranchPicker(page, scenario);
  await refuseCheckout(popover);

  // First click only arms the confirmation — no request yet.
  // 最初のクリックは確認状態にするだけで、まだ要求は送らない。
  await popover
    .getByRole('button', { name: 'Discard Changes and Switch…' })
    .click();
  await expect(
    popover.getByText(
      'Discard ALL uncommitted changes (including untracked files)? This cannot be undone.',
    ),
  ).toBeVisible();
  expect(checkoutRequests(daemon)).toHaveLength(1);

  await popover.getByRole('button', { name: 'Discard and Switch' }).click();
  await expect.poll(() => checkoutRequests(daemon).length).toBe(2);
  expect(checkoutRequests(daemon)[1]!.body).toEqual({
    ref: 'main',
    force: true,
  });
  await expect(popover).not.toBeVisible();
});

// 【補足】解決 UI でキャンセルすると、ブロック表示が消え、追加の checkout 要求が一切送られないことを検証する。
test('cancelling the checkout resolution sends nothing @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createGitWorkspaceScenario({ gitCheckoutDirty: true });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await gotoSession(page, scenario);
  const popover = await openBranchPicker(page, scenario);
  await refuseCheckout(popover);

  await popover.getByRole('button', { name: 'Cancel' }).click();
  await expect(
    popover.getByText('Switch blocked by uncommitted changes'),
  ).not.toBeVisible();
  expect(checkoutRequests(daemon)).toHaveLength(1);
});
