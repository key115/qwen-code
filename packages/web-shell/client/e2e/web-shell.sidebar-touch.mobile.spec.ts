import { expect, test } from '@playwright/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
} from './utils/mockDaemon';

// 【補足】このファイルの役割: タッチ端末（スマートフォン）でのサイドバー操作の Playwright E2E テスト。
// ファイル名が *.mobile.spec.ts なので、playwright.config.ts の mobile-webkit（iPhone 13）と
// mobile-chromium（Pixel 7）プロジェクトで実行される（デスクトップ用 chromium では除外）。
// タッチ環境ではホバーが無いため、行ごとのボタンを「More actions」1 つに集約し、
// 下からせり上がるアクションシート（Action Sheet）で詳細・グループ設定・名前変更などを行う。
// 1 つの長いテストで、アクションシート → グループ割当 → 名前変更ダイアログ → 長押し →
// ワークスペースメニュー、の順に通しで検証する。
// デーモン API は ./utils/mockDaemon.ts でモックし、グループ・組織化・メタデータの API は
// このファイル内の page.route() で横取りして送信内容を記録する。

const workspaceCwd = '/tmp/touch-sidebar-workspace';

test('supports touch single-trigger Action Sheet, details, group subpage, dialog rename, long press, and workspace menu @smoke', async ({
  page,
}, testInfo) => {
  // 【補足】横取りした API 要求の記録。後で「正しいセッション ID と内容で送られたか」を確認する。
  const renamedRequests: Array<{ sessionId: string; displayName: string }> = [];
  const organizationRequests: Array<{
    sessionId: string;
    body: Record<string, unknown>;
  }> = [];

  const scenario = createWebShellDaemonScenario({
    workspaceCwd,
    sessionId: 'sess-current',
    capabilities: {
      features: [
        'session_events',
        'session_organization',
        'session_archive',
        'session_export',
        'workspace_session_metadata',
        'workspace_qualified_rest_core',
      ],
      workspaces: [
        { id: 'ws-primary', cwd: workspaceCwd, primary: true, trusted: true },
        {
          id: 'ws-secondary',
          cwd: '/tmp/touch-sidebar-secondary',
          primary: false,
          trusted: true,
        },
      ],
    },
    sessions: [
      {
        sessionId: 'sess-current',
        workspaceCwd,
        displayName: 'Current conversation',
        updatedAt: '2026-11-28T09:00:00Z',
        clientCount: 1,
      },
      {
        sessionId: 'sess-target',
        workspaceCwd,
        displayName: 'Long title for touch sidebar actions testing',
        updatedAt: '2026-11-28T10:00:00Z',
        branch: { name: 'feat/touch-actions' },
        clientCount: 0,
      },
    ],
  });

  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });

  // 【補足】以下 3 つの page.route() はモックデーモンの既定応答を上書きする:
  // - GET /session-groups: 「Mobile」グループ 1 件と色候補を返す（グループ割当のサブページ用）。
  // - /sessions/<id>/organization: グループ割当の要求。URL の末尾から 2 番目の要素がセッション ID。
  // - /sessions/<id>/metadata: 名前変更（displayName）の要求。
  // 正規表現の `sessions?` は単数形 session/ と複数形 sessions/ の両方の API パスに対応するため。
  await page.route(/\/session-groups(?:\?|$)/, async (route) => {
    await route.fulfill({
      json: {
        groups: [{ id: 'grp-mobile', name: 'Mobile', color: 'blue' }],
        colorOptions: ['red', 'orange', 'yellow', 'green', 'blue', 'purple'],
      },
    });
  });

  await page.route(
    /\/sessions?\/[^/]+\/organization(?:\?|$)/,
    async (route) => {
      const url = new URL(route.request().url());
      const parts = url.pathname.split('/');
      const sessionId = decodeURIComponent(parts[parts.length - 2]!);
      const body = (route.request().postDataJSON() ?? {}) as Record<
        string,
        unknown
      >;
      organizationRequests.push({ sessionId, body });
      await route.fulfill({ json: { ok: true } });
    },
  );

  await page.route(/\/sessions?\/[^/]+\/metadata(?:\?|$)/, async (route) => {
    const url = new URL(route.request().url());
    const parts = url.pathname.split('/');
    const sessionId = decodeURIComponent(parts[parts.length - 2]!);
    const body = (route.request().postDataJSON() ?? {}) as {
      displayName?: string;
    };
    const displayName = body.displayName ?? '';
    renamedRequests.push({ sessionId, displayName });
    await route.fulfill({ json: { sessionId, displayName } });
  });

  // 【補足】現在のセッション（sess-current）を開き、SSE 接続後に replay_complete を送って操作可能にする。
  await page.goto(`/session/${scenario.sessionId}?lang=en`);
  await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({
      sessionId: scenario.sessionId,
      replayedCount: scenario.events.length,
    }),
  );

  // Open the mobile sidebar drawer.
  // モバイル用のサイドバー（ドロワー）を開く。tap() はタッチイベントでのタップ操作。
  const openSidebar = page.getByRole('button', {
    name: 'Toggle menu',
    exact: true,
  });
  await openSidebar.tap();

  const sidebar = page.locator('[data-sidebar-shell]');
  await expect(sidebar).toBeVisible();

  const targetRow = sidebar
    .getByLabel('Ungrouped')
    .locator('[class*="sessionRow"]')
    .filter({ hasText: 'Long title for touch sidebar actions testing' });
  await expect(targetRow).toBeVisible();

  // Recent sessions row also converges to a single More button on touch.
  // 「最近のセッション」欄の行も、タッチ環境では More ボタン 1 つに集約される（Archive ボタンは出ない）。
  const recentRow = sidebar
    .getByTestId('recent-sessions')
    .locator('[class*="sessionRow"]')
    .filter({ hasText: 'Long title for touch sidebar actions testing' });
  await expect(
    recentRow.getByRole('button', { name: 'More actions', exact: true }),
  ).toHaveCount(1);
  await expect(
    recentRow.getByRole('button', { name: 'Archive', exact: true }),
  ).toHaveCount(0);

  // Single More button only (no inline Pin) with enlarged touch dimensions.
  // More ボタン 1 つだけ（行内の Pin ボタンは無し）で、タッチしやすい大きさに拡大されていること。
  // 【補足】行の高さ 40px 以上、ボタン 36x36px 以上は指で押しやすいタップ領域の目安。
  await expect(
    targetRow.getByRole('button', { name: 'Pin', exact: true }),
  ).toHaveCount(0);
  const moreButton = targetRow.getByRole('button', {
    name: 'More actions',
    exact: true,
  });
  await expect(moreButton).toHaveCount(1);
  const rowBox = await targetRow.boundingBox();
  const moreBox = await moreButton.boundingBox();
  expect(rowBox).not.toBeNull();
  expect(moreBox).not.toBeNull();
  expect(rowBox!.height).toBeGreaterThanOrEqual(40);
  expect(moreBox!.width).toBeGreaterThanOrEqual(36);
  expect(moreBox!.height).toBeGreaterThanOrEqual(36);

  // Tapping More actions opens the bottom Action Sheet with embedded details.
  // More actions をタップすると、詳細情報（タイトル・作業ディレクトリ・ブランチ・セッション ID）を
  // 含んだ画面下部のアクションシートが開く。
  await moreButton.tap();
  const sheet = page.locator('[data-web-shell-session-action-sheet]');
  await expect(sheet).toBeVisible();
  await expect(sheet).toContainText(
    'Long title for touch sidebar actions testing',
  );
  await expect(sheet).toContainText(workspaceCwd);
  await expect(sheet).toContainText('feat/touch-actions');
  await expect(sheet).toContainText('sess-target');
  await expect(sheet.locator('[data-web-shell-session-id-copy]')).toBeVisible();
  // Active session must not have switched.
  // 表示中のセッションは切り替わっていないこと（シートを開くだけで遷移してはいけない）。
  expect(page.url()).toContain('/session/sess-current');

  // Navigate to the in-sheet Group subpage and assign a group.
  // シート内の Group サブページへ移動し、グループを割り当てる。
  // 【補足】expect.poll() は条件が満たされるまで関数を繰り返し評価する（非同期の要求送信を待つため）。
  // 割り当て後はシートが閉じる（件数 0）。
  await sheet.getByRole('button', { name: 'Group' }).tap();
  const mobileGroup = sheet.getByRole('menuitemradio', { name: 'Mobile' });
  await expect(mobileGroup).toBeVisible();
  await mobileGroup.tap();
  await expect.poll(() => organizationRequests.length).toBe(1);
  expect(organizationRequests[0]).toEqual({
    sessionId: 'sess-target',
    body: { groupId: 'grp-mobile', color: null },
  });
  await expect(sheet).toHaveCount(0);

  // Rename via Action Sheet opens SessionRenameDialog instead of inline edit.
  // アクションシートからの名前変更は、行内編集ではなく SessionRenameDialog（ダイアログ）を開く。
  // 【補足】タッチ端末の狭い行内で入力欄を出すと操作しづらいため、ダイアログ方式にしている【推測】。
  await moreButton.tap();
  await expect(sheet).toBeVisible();
  await sheet.getByRole('button', { name: 'Rename', exact: true }).tap();
  const dialog = page.locator('[data-web-shell-dialog]');
  await expect(dialog).toBeVisible();
  const input = dialog.locator('input');
  await input.fill('Renamed on touch phone');
  await dialog.getByRole('button', { name: /^save$/i }).tap();
  await expect.poll(() => renamedRequests.length).toBe(1);
  expect(renamedRequests[0]).toEqual({
    sessionId: 'sess-target',
    displayName: 'Renamed on touch phone',
  });

  // Long press on the session row opens the Action Sheet without switching.
  // セッション行の長押しでも、セッションを切り替えずにアクションシートが開く。
  // 【補足】Playwright に長押し API は無いので、ブラウザ内で pointerType: 'touch' の pointerdown を
  // 直接発火し、pointerup を送らずに 520ms 待つ。長押し判定のしきい値
  // （components/sidebar/use-long-press.ts の LONG_PRESS_DELAY_MS = 450ms）を確実に超えさせるため。
  await targetRow.locator('[data-web-shell-session-title]').evaluate((el) => {
    const down = new PointerEvent('pointerdown', {
      bubbles: true,
      cancelable: true,
      pointerType: 'touch',
      pointerId: 7,
      isPrimary: true,
      clientX: 40,
      clientY: 40,
    });
    el.dispatchEvent(down);
  });
  await page.waitForTimeout(520);
  await expect(sheet).toBeVisible();
  expect(page.url()).toContain('/session/sess-current');
  await sheet.getByRole('button', { name: /^close$/i }).tap();
  await expect(sheet).toHaveCount(0);

  // Workspace header actions are visible without hover and expose WorkspaceMenu.
  // ワークスペース見出しのアクションはホバーなしで表示され、WorkspaceMenu を開ける。
  // 【補足】デスクトップではホバー時のみ出るボタンだが、タッチ端末ではホバーが無いので常時表示が必要。
  const wsActions = sidebar.locator('[data-workspace-actions]').first();
  await expect(wsActions).toBeVisible();
  const wsTrigger = wsActions.getByRole('button', {
    name: 'Workspace actions',
    exact: true,
  });
  await expect(wsTrigger).toBeVisible();
  await wsTrigger.tap();
  const wsSummary = page.locator('[data-web-shell-workspace-menu-summary]');
  await expect(wsSummary).toBeVisible();
  await expect(wsSummary).toContainText(workspaceCwd);
});
