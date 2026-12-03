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

// 【補足】このファイルの役割: サイドバーから開く「Projects（ワークスペース一覧）」パネルの表を
// 検証する Playwright E2E テスト。各行にワークスペースの健全性（セッション数、MCP の接続状況、
// git ブランチと変更数）が出ること、削除可能な行だけに削除ボタンと共通の確認ダイアログがあることを確認する。
// 信頼（Trust）操作は ./web-shell.workspace-trust.spec.ts、サイドバーの詳細表示は
// ./web-shell.workspace-overview.spec.ts で扱う。

const PRIMARY_CWD = '/tmp/qwen-web-shell-e2e';
const SECONDARY_CWD = '/tmp/qwen-api-service';

// 【補足】プライマリ（MCP 2 台: 接続 1・失敗 1、git は staged 1 + unstaged 1）と、
// 削除可能なセカンダリ（MCP 1 台接続）の 2 ワークスペースを持つシナリオ。
function createScenario(): WebShellDaemonScenario {
  return createWebShellDaemonScenario({
    workspaceCwd: PRIMARY_CWD,
    displayName: 'Run auth migration',
    capabilities: {
      features: [
        'session_events',
        // Per-row session counts query by source type; without this feature
        // the SDK refuses the filter and the cells stay unknown, matching
        // the sidebar's own degradation on older daemons.
        //
        // 日本語
        // 行ごとのセッション数はソース種別で絞り込んで問い合わせる。この機能が無いと SDK が
        // その絞り込みを拒否してセルは「不明」のままになり、古いデーモンでのサイドバー自身の
        // 縮退動作（degradation）と同じになる。
        'session_source_metadata',
        'workspace_settings',
        'workspace_runtime_removal',
      ],
      workspaces: [
        { id: 'ws-primary', cwd: PRIMARY_CWD, primary: true, trusted: true },
        {
          id: 'ws-api',
          cwd: SECONDARY_CWD,
          primary: false,
          trusted: true,
          removable: true,
        },
      ],
    },
    gitStatus: {
      v: 2,
      workspaceCwd: PRIMARY_CWD,
      branch: 'main',
      staged: 1,
      unstaged: 1,
      untracked: 0,
      conflicted: 0,
    },
    // The secondary workspace answers its own MCP facet so a row showing
    // the primary's data would be caught. This witness covers the MCP
    // column only: the mock daemon serves one session list and one git
    // status for every cwd, so those columns are pinned per-row by the
    // unit suite instead.
    //
    // 日本語
    // セカンダリワークスペースは独自の MCP ファセットを返すので、行がプライマリのデータを
    // 表示してしまえば検出できる。ただしこの確認は MCP 列だけが対象である: モックデーモンは
    // どの cwd に対しても同じセッション一覧と同じ git 状態を返すので、それらの列の行ごとの
    // 正しさはユニットテストの側で固定的に検証している。
    workspaceOverviews: {
      [SECONDARY_CWD]: {
        mcp: {
          servers: [
            {
              kind: 'mcp_server',
              name: 'solo',
              status: 'ok',
              transport: 'stdio',
              disabled: false,
              mcpStatus: 'connected',
            },
          ],
        },
      },
    },
    mcp: {
      servers: [
        {
          kind: 'mcp_server',
          name: 'github',
          status: 'ok',
          transport: 'stdio',
          disabled: false,
          mcpStatus: 'connected',
        },
        {
          kind: 'mcp_server',
          name: 'jira',
          status: 'error',
          error: 'spawn failed',
          transport: 'stdio',
          disabled: false,
          mcpStatus: 'disconnected',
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

// 【補足】セッション画面を開いて履歴再生完了まで進め、サイドバーの「manage-workspaces」ボタンから
// Projects パネルを開く共通処理（./web-shell.workspace-trust.spec.ts にも同じものがある）。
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

// 【補足】2 ワークスペースが一覧され、プライマリ行にセッション数・MCP 状況・ブランチと変更数、
// セカンダリ行に自分の MCP 状況が出て、Back でチャット画面に戻れることを確認する。
test('lists every workspace with its health from the Projects entry', async ({
  page,
}, testInfo) => {
  const scenario = createScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  await openPanel(page, scenario, daemon);

  const panel = page.getByTestId('workspaces-overview-panel');
  await expect(panel.getByText('2 workspaces')).toBeVisible();

  const primaryRow = panel.locator('tbody tr', { hasText: PRIMARY_CWD });
  await expect(primaryRow.getByText('primary')).toBeVisible();
  // Both mock sessions live in the primary workspace.
  // モックの 2 セッションはどちらもプライマリワークスペースに属する。
  await expect(primaryRow.getByText('2', { exact: true })).toBeVisible();
  // MCP: one connected of two enabled, one failed.
  // MCP: 有効な 2 台中 1 台が接続済み、1 台が失敗。
  await expect(primaryRow.getByText('1/2')).toBeVisible();
  await expect(primaryRow.getByText('1 failed')).toBeVisible();
  // Branch plus the dirty counter from the enriched status.
  // 詳細化された git 状態から得たブランチ名と、未コミット変更の件数（staged 1 + unstaged 1 = 2）。
  await expect(primaryRow.getByText('main')).toBeVisible();
  await expect(primaryRow.getByText('2 changed')).toBeVisible();

  const secondaryRow = panel.locator('tbody tr', { hasText: SECONDARY_CWD });
  await expect(secondaryRow).toBeVisible();
  // The secondary row shows its own MCP facet, not the primary's.
  // セカンダリの行は、プライマリのものではなく自分自身の MCP ファセットを表示する。
  await expect(secondaryRow.getByText('1/1')).toBeVisible();
  await expect(
    secondaryRow.getByRole('button', { name: 'New session' }),
  ).toBeEnabled();

  // The back arrow returns to the chat view.
  // 戻る矢印でチャット画面に戻る。
  await page.getByRole('button', { name: 'Back' }).click();
  await expect(page.getByTestId('workspaces-overview-panel')).toBeHidden();
});

// 【補足】プライマリ行（削除不可）には削除ボタンが無く、削除可能（removable: true）なセカンダリ行の
// 削除ボタンでは対象パスを示す共通の確認ダイアログが開き、Cancel で閉じられることを確認する。
test('offers the shared removal dialog on removable rows only', async ({
  page,
}, testInfo) => {
  const scenario = createScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  await openPanel(page, scenario, daemon);

  const panel = page.getByTestId('workspaces-overview-panel');
  const primaryRow = panel.locator('tbody tr', { hasText: PRIMARY_CWD });
  const secondaryRow = panel.locator('tbody tr', { hasText: SECONDARY_CWD });
  await expect(
    primaryRow.getByRole('button', { name: 'Remove workspace' }),
  ).toHaveCount(0);

  await secondaryRow.getByRole('button', { name: 'Remove workspace' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByText(SECONDARY_CWD)).toBeVisible();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(page.getByRole('dialog')).toBeHidden();
});
