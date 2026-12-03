import { expect, test, type Page } from '@playwright/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
} from './utils/mockDaemon';
import { completeReplay, submitLocalCommand } from './visuals/harness';

// 【補足】このファイルの役割: 「Qwen Live」（リアルタイム音声会話機能）のナビゲーションの E2E テスト。
// ナビゲーションレールの「Live」から開く Live ページに、設定（有効化スイッチ・API キー等）・音声通話の開始ボタン・
// Live 会話の履歴（sourceType: 'qwen-live' のセッション）がまとまって表示されることを検証する。
// 重要な前提: ページを開いたり設定を眺めたりするだけでは通話や設定変更（GET 以外の /live/* 要求）を
// 一切起こさないこと（mutations が空）。
//
// 【補足】Live 用のモック環境を作る。
// - 設定 experimental.liveVoice.enabled を有効、capability 'realtime_voice' を追加。
// - 通常のプライマリワークスペースに加え、Live 専用ワークスペース（kind: 'live'）とその履歴セッション 2 件を用意。
// - /live/setup・/live/status をモック応答し、GET 以外の /live/* 要求のパスを mutations に記録する。
async function installLive(page: Page, baseURL: string) {
  const cwd = '/tmp/qwen-live-e2e';
  const scenario = createWebShellDaemonScenario({
    settings: {
      settings: [
        {
          key: 'experimental.liveVoice.enabled',
          type: 'boolean',
          label: 'Qwen Live',
          category: 'Experimental',
          default: false,
          requiresRestart: false,
          values: { effective: true },
        },
      ],
    },
    sessions: [
      {
        sessionId: 'live-history',
        workspaceCwd: cwd,
        displayName: 'Live conversation history',
        sourceType: 'qwen-live',
      },
      {
        sessionId: 'live-pinned',
        workspaceCwd: cwd,
        displayName: 'Pinned Live conversation',
        sourceType: 'qwen-live',
        isPinned: true,
      },
    ],
  });
  scenario.capabilities.features.push('realtime_voice');
  scenario.capabilities.workspaces = [
    { id: 'primary', cwd: scenario.workspaceCwd, primary: true, trusted: true },
    { id: 'live', cwd, primary: false, trusted: true, kind: 'live' },
  ];
  const daemon = await installMockDaemon(page, scenario, { baseURL });
  const mutations: string[] = [];
  const status = {
    v: 1,
    available: true,
    state: 'idle',
    shortcut: '',
    requirements: { host: 'ready', provider: 'ready' },
  };
  await page.route('**/live/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (route.request().method() !== 'GET') mutations.push(path);
    if (path === '/live/setup') {
      await route.fulfill({
        json: {
          v: 1,
          enabled: true,
          keyConfigured: true,
          model: 'qwen3.5-omni-plus-realtime',
          shortcut: '',
          nativeHost: false,
          install: { state: 'not-installed' },
          live: status,
        },
      });
    } else if (path === '/live/status') await route.fulfill({ json: status });
    else await route.fallback();
  });
  return { daemon, mutations };
}

// 【補足】Live ページの通しの検証。主な確認点:
// 1. 通常の会話一覧には Live の履歴が出ず、レールの「Live」で /live に遷移し、設定パネル（戻るボタン無し）が出る。
// 2. 保存ボタンは変更が無ければ無効、スイッチを切り替えると有効になり、その際ボタンの位置が動かない（アニメーション無し）。
// 3. 幅 300px の Live 列に「Open Live Voice」と履歴（ピン留め含む）が出て、ワークスペース関連の操作は隠れる。
// 4. 履歴をクリックするとそのセッションを開き、レールの Live は選択中（aria-current=page）のまま。
// 5. 列の折りたたみ（Collapse ボタン / Ctrl・Cmd+B）でも未保存の API キー入力が消えず、ヘッダーから通話ボタンに届く。
// 6. リロード後も Live の文脈（?context=live）が保たれ、通常の設定画面には Experimental の Live 設定が出ない。
test('Live combines existing settings, voice entry and history without starting a call @smoke', async ({
  page,
  baseURL,
}) => {
  const { daemon, mutations } = await installLive(page, baseURL!);
  await page.goto('/?language=en-US');
  const rail = page.locator('[data-web-shell-navigation-rail]');
  await expect(page.getByText('Live conversation history')).toHaveCount(0);
  await rail.getByRole('button', { name: 'Live', exact: true }).click();
  await expect(page).toHaveURL(/\/live$/);
  await expect(
    rail.getByRole('button', { name: 'Channels', exact: true }).locator('svg'),
  ).toHaveClass(/lucide-messages-square/);
  await expect(
    rail.getByRole('button', { name: 'Live', exact: true }).locator('svg'),
  ).toHaveClass(/lucide-audio-lines/);
  const panel = page.getByTestId('inline-panel');
  await expect(panel.getByRole('heading', { name: 'Settings' })).toBeVisible();
  await expect(
    panel.getByRole('switch', { name: 'Enable Qwen Live' }),
  ).toBeVisible();
  await expect(panel.getByRole('button', { name: /^back$/i })).toHaveCount(0);
  const save = panel.locator('[data-live-settings-save]');
  const toggle = panel.getByRole('switch', { name: 'Enable Qwen Live' });
  await expect(save).toBeDisabled();
  await expect(save).toHaveCSS('transition-property', 'none');
  const saveY = (await save.boundingBox())!.y;
  await toggle.click();
  await expect(save).toBeEnabled();
  expect((await save.boundingBox())!.y).toBe(saveY);
  await toggle.click();
  await expect(save).toBeDisabled();
  expect((await save.boundingBox())!.y).toBe(saveY);
  const column = page.locator('[data-web-shell-sidebar-section="live"]');
  await expect(column).toHaveCSS('width', '300px');
  await expect(
    column.getByRole('button', { name: 'Open Live Voice' }),
  ).toBeVisible();
  await expect(
    column.getByRole('button', { name: 'Workspaces', exact: true }),
  ).toBeHidden();
  await expect(
    column.getByRole('button', { name: 'Add workspace' }),
  ).toBeHidden();
  await expect(column.getByText('Live conversation history')).toBeVisible();
  await expect(column.getByText('Pinned Live conversation')).toBeVisible();
  await expect(
    column.getByRole('button', { name: 'Conversations' }),
  ).toHaveCount(0);
  expect(mutations).toEqual([]);
  await column.getByText('Live conversation history').click();
  await completeReplay(page, daemon, 'live-history');
  await expect(panel).toHaveCount(0);
  await expect(
    rail.getByRole('button', { name: 'Live', exact: true }),
  ).toHaveAttribute('aria-current', 'page');
  await rail.getByRole('button', { name: 'Live', exact: true }).click();
  await expect(panel.getByRole('heading', { name: 'Settings' })).toBeVisible();
  const keyDraft = panel.locator('#live-realtime-key');
  await keyDraft.fill('unsaved-fixture-key');
  await rail.getByRole('button', { name: 'Collapse', exact: true }).click();
  await expect(column).toBeHidden();
  // The sidebar's voice slot hides with the column; the trigger must stay
  // reachable from the Live page header.
  // サイドバーの音声ボタン枠は列と一緒に隠れるので、通話開始ボタンは Live ページのヘッダーから届くようになっていなければならない。
  await expect(
    panel.getByRole('button', { name: 'Open Live Voice' }),
  ).toBeVisible();
  await expect(panel.getByRole('heading', { name: 'Settings' })).toBeVisible();
  await expect(page).toHaveURL(/\/live$/);
  await expect(keyDraft).toHaveValue('unsaved-fixture-key');
  await rail.getByRole('button', { name: 'Expand', exact: true }).click();
  await expect(column).toBeVisible();
  await expect(keyDraft).toHaveValue('unsaved-fixture-key');
  await page.getByRole('heading', { name: 'Settings', exact: true }).click();
  await page.keyboard.press('ControlOrMeta+b');
  await expect(column).toBeHidden();
  await expect(panel.getByRole('heading', { name: 'Settings' })).toBeVisible();
  await expect(keyDraft).toHaveValue('unsaved-fixture-key');
  await page.keyboard.press('ControlOrMeta+b');
  await expect(column).toBeVisible();
  await keyDraft.fill('');
  await column.getByText('Live conversation history').click();
  await expect(page).toHaveURL(/\/session\/live-history\?context=live$/);
  await page.reload();
  await completeReplay(page, daemon, 'live-history');
  await expect(column).toBeVisible();
  await expect(column.getByText('Live conversation history')).toBeVisible();
  await expect(
    rail.getByRole('button', { name: 'Live', exact: true }),
  ).toHaveAttribute('aria-current', 'page');
  await rail.locator('[data-web-shell-home-trigger]').click();
  await expect(
    page.locator('[data-web-shell-sidebar-section="home"]'),
  ).toBeVisible();
  await rail.getByRole('button', { name: 'More', exact: true }).click();
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await expect(panel.getByRole('button', { name: /Experimental/ })).toHaveCount(
    0,
  );
  await expect(
    panel.getByRole('switch', { name: 'Enable Qwen Live' }),
  ).toHaveCount(0);
  expect(mutations).toEqual([]);
});

// 【補足】レールに Live の入口が無いホスト（navigation-rail-harness.html の各構成）では、従来どおり
// 設定画面の Experimental に「Enable Qwen Live」スイッチがあること、狭い画面のホストでは Live 設定に「戻る」ボタンがあり
// メニューに戻れることを検証する。single 構成では /settings コマンドで、それ以外は More メニューから設定を開く。
test('Live keeps legacy settings in hosts without its rail entry and Back in narrow hosts', async ({
  page,
  baseURL,
}) => {
  const { mutations } = await installLive(page, baseURL!);
  for (const query of ['single&live', '', 'custom&live']) {
    await page.goto(`/e2e/navigation-rail-harness.html?${query}`);
    await expect(
      page
        .locator('[data-web-shell-navigation-rail]')
        .getByRole('button', { name: 'Live', exact: true }),
    ).toHaveCount(0);
    if (query.includes('single')) {
      await submitLocalCommand(page, '/settings');
    } else {
      await page.getByRole('button', { name: 'More', exact: true }).click();
      await page.getByRole('button', { name: 'Settings', exact: true }).click();
    }
    await page.getByRole('button', { name: /Experimental/ }).click();
    await expect(
      page.getByRole('switch', { name: 'Enable Qwen Live' }),
    ).toBeVisible();
  }
  await page.goto('/e2e/navigation-rail-harness.html?live&narrow');
  await page.getByRole('button', { name: 'Toggle menu' }).click();
  await page
    .locator('[data-web-shell-navigation-rail]')
    .getByRole('button', { name: 'Live', exact: true })
    .click();
  await expect(page.getByRole('heading', { name: 'Settings' })).toBeVisible();
  await page.getByRole('button', { name: /^back$/i }).click();
  await expect(page.getByRole('button', { name: 'Toggle menu' })).toBeVisible();
  expect(mutations).toEqual([]);
});

// 【補足】Live が無効で Live 用ワークスペースも無い場合、Live 列は空状態（No sessions）を表示することを検証する。
test('disabled Live without a registered workspace has an empty state', async ({
  page,
  baseURL,
}) => {
  const scenario = createWebShellDaemonScenario();
  await installMockDaemon(page, scenario, { baseURL });
  await page.goto('/?language=en-US');
  await page
    .locator('[data-web-shell-navigation-rail]')
    .getByRole('button', { name: 'Live', exact: true })
    .click();
  const column = page.locator('[data-web-shell-sidebar-section="live"]');
  await expect(column.locator('[data-slot="empty"]')).toBeVisible();
  await expect(column).toContainText('No sessions');
});
