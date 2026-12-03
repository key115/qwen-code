/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, test, type Page, type TestInfo } from '@playwright/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  type MockDaemonController,
  type WebShellDaemonScenario,
} from './utils/mockDaemon';

// 【補足】このファイルの役割: 「Projects（ワークスペース一覧）」パネルで、未信頼（untrusted）の
// ワークスペースを信頼（Trust）できることを検証する Playwright E2E テスト。
// フォルダ信頼（folder trust）は、信頼していないフォルダではエージェントの実行を制限する
// セキュリティ機能。未信頼のワークスペースでは新しいセッションを始められない。
// - デーモンが workspace_trust_grant を申告すれば「Trust」ボタンが出て、
//   POST /workspaces/<cwd>/trust/grant で信頼を付与できる。
// - 申告しない古いデーモンでは読み取り専用のまま（Trust ボタン無し、New session は無効）。

const PRIMARY_CWD = '/tmp/qwen-web-shell-e2e';
const SECONDARY_CWD = '/tmp/qwen-api-service';

// 【補足】プライマリ（信頼済み）とセカンダリ（未信頼）の 2 ワークスペース。
// advertiseGrant で workspace_trust_grant 機能を申告するかを切り替える。
function createScenario(advertiseGrant: boolean): WebShellDaemonScenario {
  return createWebShellDaemonScenario({
    workspaceCwd: PRIMARY_CWD,
    displayName: 'Run auth migration',
    capabilities: {
      features: [
        'session_events',
        'session_source_metadata',
        'workspace_settings',
        ...(advertiseGrant ? ['workspace_trust_grant'] : []),
      ],
      workspaces: [
        { id: 'ws-primary', cwd: PRIMARY_CWD, primary: true, trusted: true },
        {
          id: 'ws-api',
          cwd: SECONDARY_CWD,
          primary: false,
          trusted: false,
        },
      ],
    },
  });
}

async function installScenario(
  page: Page,
  scenario: WebShellDaemonScenario,
  testInfo: TestInfo,
): Promise<MockDaemonController> {
  return installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
}

// 【補足】セッション画面を開いて履歴再生完了まで進め、サイドバーの「manage-workspaces」ボタン
// （ホバーで表示される）から Projects パネルを開く共通処理。
async function openPanel(
  page: Page,
  scenario: WebShellDaemonScenario,
  daemon: MockDaemonController,
): Promise<void> {
  await page.goto(`/session/${encodeURIComponent(scenario.sessionId)}`);
  await expect(
    page.locator('[data-web-shell-root]:not([data-web-shell-gate])'),
  ).toBeVisible();
  const connection = await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({
      sessionId: connection.sessionId,
      replayedCount: scenario.events.length,
    }),
  );
  await page.getByTestId('manage-workspaces').locator('../..').hover();
  await page.getByTestId('manage-workspaces').click();
  await expect(page.getByTestId('workspaces-overview-panel')).toBeVisible();
}

// 【補足】未信頼行には「untrusted」表示と Trust ボタンがあり、New session は出ない。
// Trust を押すと正しい URL に grant 要求が送られ、次回の capabilities 取得で信頼済みと分かると
// Trust ボタンが消えて New session が押せるようになることを確認する。
test('trusts an untrusted workspace from the Projects panel', async ({
  page,
}, testInfo) => {
  const scenario = createScenario(true);
  const daemon = await installScenario(page, scenario, testInfo);

  // Registered after the mock daemon, so this handler wins the route.
  // モックデーモンより後に登録するので、このハンドラーがルートを優先的に処理する。
  const grants: string[] = [];
  await page.route('**/trust/grant', async (route) => {
    grants.push(route.request().url());
    // Stands in for the daemon's trust-file write, which the runtime
    // reconcile only reports on a later capabilities fetch.
    //
    // 日本語
    // デーモンによる信頼ファイル（trustedFolders.json）への書き込みの代役。実際のランタイムは
    // その変更を整合（reconcile）した結果を、後の capabilities 取得で初めて報告する。
    scenario.capabilities.workspaces = (
      scenario.capabilities.workspaces ?? []
    ).map((workspace) =>
      workspace.cwd === SECONDARY_CWD
        ? { ...workspace, trusted: true }
        : workspace,
    );
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        v: 1,
        workspaceCwd: SECONDARY_CWD,
        folderTrustEnabled: true,
        effective: { state: 'trusted', source: 'file' },
        explicitTrustLevel: 'TRUST_FOLDER',
        requiresDaemonRestartForChanges: false,
      }),
    });
  });

  await openPanel(page, scenario, daemon);
  const panel = page.getByTestId('workspaces-overview-panel');
  const row = panel.locator('tbody tr', { hasText: SECONDARY_CWD });
  await expect(row.getByText('untrusted')).toBeVisible();
  const trust = row.getByRole('button', { name: 'Trust', exact: true });
  await expect(trust).toBeVisible();
  await expect(row.getByRole('button', { name: 'New session' })).toHaveCount(0);

  await trust.click();
  await expect
    .poll(() => grants.length, { timeout: 10_000 })
    .toBeGreaterThan(0);
  const origin = new URL(String(testInfo.project.use.baseURL)).origin;
  expect(grants[0]).toBe(
    `${origin}/workspaces/${encodeURIComponent(SECONDARY_CWD)}/trust/grant`,
  );

  // The daemon agrees on the next fetch, so the row leaves its dead end.
  // 次回の取得でデーモンも信頼済みと認めるので、行は「何もできない」状態を抜け出す。
  const newTask = row.getByRole('button', { name: 'New session' });
  await expect(newTask).toBeEnabled({ timeout: 15_000 });
  await expect(trust).toHaveCount(0);
});

// 【補足】grant 機能の無いデーモンでは Trust ボタンを出さず（押しても失敗するため）、
// New session も無効のまま読み取り専用で表示することを確認する。
test('keeps an untrusted workspace read-only on a daemon without the grant', async ({
  page,
}, testInfo) => {
  const scenario = createScenario(false);
  const daemon = await installScenario(page, scenario, testInfo);
  await openPanel(page, scenario, daemon);

  const panel = page.getByTestId('workspaces-overview-panel');
  const row = panel.locator('tbody tr', { hasText: SECONDARY_CWD });
  await expect(row.getByText('untrusted')).toBeVisible();
  await expect(
    row.getByRole('button', { name: 'Trust', exact: true }),
  ).toHaveCount(0);
  await expect(row.getByRole('button', { name: 'New session' })).toBeDisabled();
});
