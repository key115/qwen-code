import { expect, test, type Page } from '@playwright/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  type WebShellDaemonScenario,
} from './utils/mockDaemon';

// 【補足】このファイルの役割: サイドバーでワークスペースごとに表示されるセッションのプレビュー一覧が、
// 最初は 5 件、「Show N more」で 10 件ずつ追加表示され、ワークスペースを折りたたんで再展開すると
// 5 件表示に戻ることを検証する Playwright E2E テスト。中国語 UI でのボタン文言も確認する。
// モックデーモン（./utils/mockDaemon.ts）で 3 つのワークスペースを用意し、primary には 16 セッション、
// 他は 2 セッションずつ置く（16 = 5 + 10 + 1 で、10 件ずつの増分と端数の両方を検証できる）。

// 【補足】3 つのワークスペース定義。先頭（index 0）だけを primary にする。
const workspaces = ['primary', 'second', 'third'].map((name, index) => ({
  id: `expansion-${name}`,
  cwd: `/tmp/expansion-${name}`,
  primary: index === 0,
  trusted: true,
}));
// 【補足】beforeEach で作ったシナリオを各テストから参照するためのモジュール変数（中国語テストで sessionId を使う）。
let scenario: WebShellDaemonScenario;

// 【補足】以下 3 つはロケーター取得のヘルパー: ワークスペースの行全体、その開閉ボタン（aria-expanded を持つ
// 最初のボタン）、その中のセッションタイトル一覧。
function workspaceRow(page: Page, index: number) {
  return page.locator(`[data-sidebar-workspace="${workspaces[index]!.cwd}"]`);
}

function header(page: Page, index: number) {
  return workspaceRow(page, index).locator('button[aria-expanded]').first();
}

function sessionTitles(page: Page, index: number) {
  return workspaceRow(page, index).locator('[data-web-shell-session-title]');
}

// 【補足】共通準備: シナリオを作ってセッション画面を開き、SSE 接続後に replayCompleteEvent を送って
// 読み込み完了状態にする。primary ワークスペースが折りたたまれていれば展開しておく
// （展開状態は保存されている可能性があるので、aria-expanded を見てから必要なときだけクリックする）。
test.beforeEach(async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 1200 });
  scenario = createWebShellDaemonScenario({
    workspaceCwd: workspaces[0]!.cwd,
    sessionId: 'expansion-primary-0',
    capabilities: {
      features: [
        'multi_workspace_sessions',
        'workspace_qualified_rest_core',
        'workspace_order',
      ],
      workspaces,
    },
    sessions: workspaces.flatMap((workspace, workspaceIndex) =>
      Array.from({ length: workspaceIndex === 0 ? 16 : 2 }, (_, index) => ({
        sessionId: `${workspace.id}-${index}`,
        workspaceCwd: workspace.cwd,
        displayName: `${workspace.id} session ${index + 1}`,
        createdAt: new Date(2026, 0, 1, 0, index).toISOString(),
        updatedAt: new Date(2026, 0, 1, 0, index).toISOString(),
        clientCount: 0,
        hasActivePrompt: false,
      })),
    ),
  });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await page.goto(`/session/${scenario.sessionId}?language=en`);
  await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({ sessionId: scenario.sessionId, replayedCount: 0 }),
  );
  await expect(header(page, 0)).toBeVisible();
  if ((await header(page, 0).getAttribute('aria-expanded')) !== 'true') {
    await header(page, 0).click();
  }
  await expect(header(page, 0)).toHaveAttribute('aria-expanded', 'true');
});

// 【補足】5 件 →「Show 10 more」で 15 件 → 残り 1 件なので「Show 1 more」で 16 件（ボタン消滅）→
// 折りたたんで再展開すると 5 件に戻る、という流れを検証する。
test('expands the session preview ten at a time and resets on collapse', async ({
  page,
}) => {
  await expect(sessionTitles(page, 0)).toHaveCount(5);
  const showTen = workspaceRow(page, 0).getByRole('button', {
    name: 'Show 10 more',
    exact: true,
  });
  await expect(showTen).toBeVisible();
  await showTen.click();
  await expect(sessionTitles(page, 0)).toHaveCount(15);
  await expect(
    workspaceRow(page, 0).getByRole('button', {
      name: 'Show 10 more',
      exact: true,
    }),
  ).toHaveCount(0);
  const showOne = workspaceRow(page, 0).getByRole('button', {
    name: 'Show 1 more',
    exact: true,
  });
  await expect(showOne).toBeVisible();
  await showOne.click();
  await expect(sessionTitles(page, 0)).toHaveCount(16);
  await expect(
    workspaceRow(page, 0).getByRole('button', { name: /Show \d+ more/ }),
  ).toHaveCount(0);

  await header(page, 0).click();
  await expect(header(page, 0)).toHaveAttribute('aria-expanded', 'false');
  await header(page, 0).click();
  await expect(header(page, 0)).toHaveAttribute('aria-expanded', 'true');
  await expect(sessionTitles(page, 0)).toHaveCount(5);
  await expect(
    workspaceRow(page, 0).getByRole('button', {
      name: 'Show 10 more',
      exact: true,
    }),
  ).toBeVisible();
});

// 【補足】?language=zh-CN で開き直し、展開ボタンの文言が中国語（「再显示 10 个」等）で、件数の差し込みも
// 正しいことを検証する。確認用にスクリーンショットをテスト出力に保存する。
test('labels the expansion step in Chinese', async ({ page }, testInfo) => {
  await page.goto(`/session/${scenario.sessionId}?language=zh-CN`);
  await expect(header(page, 0)).toBeVisible();
  if ((await header(page, 0).getAttribute('aria-expanded')) !== 'true') {
    await header(page, 0).click();
  }
  await expect(sessionTitles(page, 0)).toHaveCount(5);
  const showTen = workspaceRow(page, 0).getByRole('button', {
    name: '再显示 10 个',
    exact: true,
  });
  await expect(showTen).toBeVisible();
  await showTen.click();
  await expect(sessionTitles(page, 0)).toHaveCount(15);
  await expect(
    workspaceRow(page, 0).getByRole('button', {
      name: '再显示 1 个',
      exact: true,
    }),
  ).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('zh-cn-expanded.png') });
});
