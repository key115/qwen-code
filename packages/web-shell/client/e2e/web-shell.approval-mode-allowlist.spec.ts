// 【補足】このファイルの役割: 承認モード（approval mode）の「許可リスト（allowlist）」機能の E2E テスト。
// 承認モードはツール実行時にどこまでユーザー確認を求めるかの設定で、
// default（毎回確認）/ auto-edit（ファイル編集は自動承認）/ auto / yolo（すべて自動承認）がある。
// 選択可能なモードは次の 2 つの経路で制限できる:
// - ワークスペース設定 `ui.allowedApprovalModes`（デーモンの settings API から取得）
// - ホスト（Web Shell を埋め込む側）から渡す prop `allowedApprovalModes`。設定より優先される。
// テストは e2e/approval-mode-harness.tsx（ハーネスページ）を開き、URL クエリ ?allowed=... でホスト側の
// 許可リストを指定し、モード選択ドロップダウン・/approval-mode ダイアログ・Shift+Tab による巡回切替の
// 3 つの UI がすべて同じ許可リストに従うことを検証する。
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { expect, test, type Page, type TestInfo } from '@playwright/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  type MockDaemonController,
} from './utils/mockDaemon';
import { completeReplay, submitLocalCommand } from './visuals/harness';

// 【補足】よく使うセレクター: モード切替ボタン、そのドロップダウンの選択肢、/approval-mode ダイアログの選択肢。
const modeButton = '[data-web-shell-mode-button]';
const menuOptions = '[data-web-shell-toolbar-popover] button[title]';
const dialogOptions = '[data-web-shell-approval-mode-option]';

// 【補足】ハーネスページを開いてセッションを表示するまでの共通準備。
// options.host: ホスト側の許可リスト（undefined なら指定なし、[] なら「何も許可しない」）
// options.setting: ワークスペース設定 ui.allowedApprovalModes の値
// options.currentMode: 開始時のモード（'plan' なら Plan モードのチップも表示）
// options.sideTask: /btw のサイドタスク API を有効化し、モック応答を返す
// 戻り値はモックデーモン（送信されたリクエストの検証に使う）。
async function openShell(
  page: Page,
  info: TestInfo,
  options: {
    host?: string[];
    setting?: unknown;
    currentMode?: string;
    sideTask?: boolean;
  } = {},
) {
  const scenario = createWebShellDaemonScenario({
    currentMode: options.currentMode ?? 'default',
  });
  scenario.capabilities.features.push('workspace_qualified_rest_core');
  if (options.setting !== undefined) {
    scenario.settings.settings.push({
      key: 'ui.allowedApprovalModes',
      type: 'array',
      label: 'Allowed Approval Modes',
      category: 'UI',
      requiresRestart: false,
      default: undefined,
      values: { effective: options.setting },
    });
  }
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(info.project.use.baseURL),
  });
  if (options.sideTask) {
    scenario.capabilities.features.push('session_side_task');
    await page.route(`**/session/${scenario.sessionId}/side-task`, (route) =>
      route.fulfill({
        json: {
          sessionId: 'previous-session',
          workspaceCwd: scenario.workspaceCwd,
          attached: false,
          clientId: 'side-task-fixture-client',
          createdAt: '2026-07-03T00:00:00.000Z',
          hasActivePrompt: false,
          displayName: 'Side task',
          parentSessionId: scenario.sessionId,
          state: scenario.state,
        },
      }),
    );
  }
  const params = new URLSearchParams({
    sessionId: scenario.sessionId,
    workspaceCwd: scenario.workspaceCwd,
  });
  if (options.host !== undefined) params.set('allowed', options.host.join(','));
  if (options.currentMode === 'plan') params.set('plan', 'true');
  await page.goto(`/e2e/approval-mode-harness.html?${params}`);
  await page.getByRole('button', { name: /^E2E Harness Session/ }).click();
  await completeReplay(page, daemon, scenario.sessionId);
  await expect(page.locator(modeButton)).toBeVisible();
  return daemon;
}

// 【補足】ドロップダウンと /approval-mode ダイアログの両方で、選択肢がちょうど modes の順に並ぶことを確認する。
async function expectChoices(page: Page, modes: string[]) {
  await page.locator(modeButton).click();
  await expect(page.locator(menuOptions)).toHaveCount(modes.length);
  for (const [index, mode] of modes.entries()) {
    await expect(page.locator(menuOptions).nth(index)).toContainText(
      `(${mode})`,
    );
  }
  await page.keyboard.press('Escape');
  await submitLocalCommand(page, '/approval-mode');
  await expect(page.locator(dialogOptions)).toHaveCount(modes.length);
  expect(
    await page
      .locator(dialogOptions)
      .evaluateAll((elements) =>
        elements.map((element) => element.getAttribute('data-mode-id')),
      ),
  ).toEqual(modes);
  await page.keyboard.press('Escape');
}

// 【補足】モックデーモンが受け取ったリクエストのうち、モード変更 API（.../approval-mode）だけを取り出す。
function modeRequests(daemon: MockDaemonController) {
  return daemon.requests.filter((request) =>
    request.path.endsWith('/approval-mode'),
  );
}

// 【補足】入力欄で Shift+Tab を押すたびに次のモードへ切り替わる（巡回）ことを確認する。
// 1 回押すごとにモード変更リクエストが 1 件増え、その body の mode が期待値と一致することを見る。
// .at(-1) は配列の最後の要素（Java の list.get(list.size()-1) に相当）。
async function expectCycle(
  page: Page,
  daemon: MockDaemonController,
  modes: string[],
) {
  for (const mode of modes) {
    const previousCount = modeRequests(daemon).length;
    await page.locator('[data-web-shell-composer-editor] .cm-content').focus();
    await page.keyboard.press('Shift+Tab');
    await expect
      .poll(() => modeRequests(daemon).length)
      .toBe(previousCount + 1);
    expect(modeRequests(daemon).at(-1)?.body).toMatchObject({ mode });
    await expect(page.locator(modeButton)).toBeEnabled();
  }
}

test('default keeps all four choices and existing cycle @smoke', async ({
  page,
}, info) => {
  // 【補足】制限なしの既定状態では 4 モードすべてが選べ、従来どおりの順で巡回する（後方互換の確認）。
  const daemon = await openShell(page, info);
  await expectChoices(page, ['default', 'auto-edit', 'auto', 'yolo']);
  await expectCycle(page, daemon, ['auto-edit', 'auto', 'yolo', 'default']);
});

test('workspace settings filter the dropdown, dialog, and cycle @smoke', async ({
  page,
}, info) => {
  // 【補足】ワークスペース設定で絞り込むと 3 つの UI すべてに反映される。設定値の順序（auto, default）ではなく
  // 本来のモード順（default, auto）で表示される点にも注目。
  const daemon = await openShell(page, info, { setting: ['auto', 'default'] });
  await expectChoices(page, ['default', 'auto']);
  await expectCycle(page, daemon, ['auto', 'default']);
});

test('host overrides settings and preserves an excluded current mode @smoke', async ({
  page,
}, info) => {
  // 【補足】ホスト指定は設定より優先され（重複 'yolo' は 1 つにまとめられる）、
  // 現在のモード auto-edit が許可リスト外でも勝手に変更リクエストを送らず表示を保つこと。
  // 巡回すると許可リスト内のモードだけを回る。
  const daemon = await openShell(page, info, {
    setting: ['auto'],
    host: ['yolo', 'default', 'yolo'],
    currentMode: 'auto-edit',
  });
  await expect(page.locator(modeButton)).toContainText('Auto Edit');
  await expectChoices(page, ['default', 'yolo']);
  expect(modeRequests(daemon)).toHaveLength(0);
  await expectCycle(page, daemon, ['default', 'yolo', 'default']);
});

test('empty host override disables selection and cycling @smoke', async ({
  page,
}, info) => {
  // 【補足】ホストが空配列を渡したら「モード変更を一切許可しない」意味になり、ボタンは無効、
  // Shift+Tab も効かず、ダイアログは開くが選択肢が 0 件になる。
  const daemon = await openShell(page, info, {
    setting: ['default', 'auto'],
    host: [],
  });
  await expect(page.locator(modeButton)).toBeDisabled();
  await page.locator('[data-web-shell-composer-editor] .cm-content').focus();
  await page.keyboard.press('Shift+Tab');
  await submitLocalCommand(page, '/approval-mode');
  await expect(
    page.locator('[data-web-shell-approval-mode-dialog]'),
  ).toBeVisible();
  await expect(page.locator(dialogOptions)).toHaveCount(0);
  expect(modeRequests(daemon)).toHaveLength(0);
});

test('singleton current mode does not submit a redundant request @smoke', async ({
  page,
}, info) => {
  // 【補足】許可が現在のモード 1 つだけなら、Shift+Tab を押しても同じモードへの無駄な変更リクエストを送らない。
  const daemon = await openShell(page, info, { host: ['default'] });
  await expectChoices(page, ['default']);
  await page.locator('[data-web-shell-composer-editor] .cm-content').focus();
  await page.keyboard.press('Shift+Tab');
  await expect(page.locator(modeButton)).toBeEnabled();
  expect(modeRequests(daemon)).toHaveLength(0);
});

test('empty allowlist keeps Plan independently dismissible @smoke', async ({
  page,
}, info) => {
  // 【補足】Plan モード（計画のみ立てて実行しないモード）は承認モードとは別扱いで、許可リストが空でも
  // Plan チップを押して解除できる（mode: default, planMode: false が送られる）。抜け出せなくなるのを防ぐ。
  const daemon = await openShell(page, info, { host: [], currentMode: 'plan' });
  await expect(page.locator(modeButton)).toBeDisabled();
  await page.locator('[data-web-shell-plan-chip]').click();
  await expect.poll(() => modeRequests(daemon).length).toBe(1);
  expect(modeRequests(daemon)[0].body).toMatchObject({
    mode: 'default',
    planMode: false,
  });
  await expect(page.locator('[data-web-shell-plan-chip]')).toHaveCount(0);
});

test('Plan menu keeps its checked state visible in forced colors @smoke', async ({
  page,
}, info) => {
  // 【補足】Windows のハイコントラスト等の「強制カラー（forced colors）」モードでも、
  // ＋メニュー内の Plan トグルのオン/オフが見分けられることを確認する。
  // トラックとつまみ（thumb）の色が異なり、枠線が実線で、オン時はつまみが右側にあること（位置で判定）。
  await page.emulateMedia({ forcedColors: 'active' });
  const daemon = await openShell(page, info, { currentMode: 'plan' });
  const trigger = page.getByTestId('composer-add-menu-trigger');
  const plan = page.getByTestId('composer-add-menu-plan');
  const indicator = plan.locator('[data-checked]');
  const thumb = indicator.locator(':scope > span');
  const visibleIndicator = async () => {
    const colors = await indicator.evaluate((element) => ({
      track: getComputedStyle(element).backgroundColor,
      thumb: getComputedStyle(element.firstElementChild!).backgroundColor,
      outline: getComputedStyle(element).outlineStyle,
    }));
    expect(colors.thumb).not.toBe(colors.track);
    expect(colors.outline).toBe('solid');
    return (await thumb.boundingBox())!.x - (await indicator.boundingBox())!.x;
  };

  await trigger.click();
  await expect(plan).toHaveAttribute('aria-checked', 'true');
  const checkedPosition = await visibleIndicator();
  await plan.screenshot({ path: info.outputPath('plan-forced-checked.png') });
  await plan.click();
  await expect.poll(() => modeRequests(daemon).length).toBe(1);
  await expect(trigger).toBeEnabled();
  await trigger.click();
  await expect(plan).toHaveAttribute('aria-checked', 'false');
  const uncheckedPosition = await visibleIndicator();
  expect(checkedPosition).toBeGreaterThan(uncheckedPosition);
  await plan.screenshot({ path: info.outputPath('plan-forced-unchecked.png') });
});

test('dynamic host changes update an open picker @smoke', async ({
  page,
}, info) => {
  // 【補足】ホストが実行中に許可リストを変えた場合（ハーネスへの 'approval-modes-change' イベントで模倣）、
  // 開いたままのドロップダウンやダイアログの選択肢が即座に更新され、更新後の選択肢で確定できること。
  // 証跡用スクリーンショットは .qwen/e2e-tests/approval-mode-evidence/ に保存される。
  const daemon = await openShell(page, info);
  await page.locator(modeButton).click();
  await expect(page.locator(menuOptions)).toHaveCount(4);
  await page.evaluate(() =>
    window.dispatchEvent(
      new CustomEvent('approval-modes-change', { detail: ['default', 'auto'] }),
    ),
  );
  await expect(page.locator(menuOptions)).toHaveCount(2);
  const directory = resolve('../../.qwen/e2e-tests/approval-mode-evidence');
  await mkdir(directory, { recursive: true });
  await page.screenshot({
    path: resolve(directory, 'allowed-default-auto-menu.png'),
    fullPage: true,
    animations: 'disabled',
  });
  await page.keyboard.press('Escape');
  await submitLocalCommand(page, '/approval-mode');
  await expect(page.locator(dialogOptions)).toHaveCount(2);
  await page.screenshot({
    path: resolve(directory, 'allowed-default-auto-dialog.png'),
    fullPage: true,
    animations: 'disabled',
  });
  await page.keyboard.press('ArrowDown');
  await page.evaluate(() =>
    window.dispatchEvent(
      new CustomEvent('approval-modes-change', { detail: ['yolo'] }),
    ),
  );
  await expect(page.locator(dialogOptions)).toHaveCount(1);
  await page.keyboard.press('Enter');
  await expect.poll(() => modeRequests(daemon).length).toBe(1);
  expect(modeRequests(daemon)[0].body).toMatchObject({ mode: 'yolo' });
});

test('emptying the allowlist under an open picker hands focus to the composer @smoke', async ({
  page,
}, info) => {
  await openShell(page, info);
  await page.locator(modeButton).click();
  await expect(page.locator(menuOptions)).toHaveCount(4);
  // The trigger becomes disabled and the open menu closes in the same commit;
  // the browser drops their focus to the body and the handoff must catch it.
  // （訳）ボタンの無効化と開いているメニューのクローズが同じ描画更新（commit）で起こるため、
  // ブラウザはフォーカスを body に落としてしまう。フォーカスの引き継ぎ処理がそれを拾って
  // 入力欄（composer）へ戻さなければならない。
  // 【補足】フォーカスが body に落ちるとキーボード操作の起点が失われ、アクセシビリティ上の問題になる。
  await page.evaluate(() =>
    window.dispatchEvent(
      new CustomEvent('approval-modes-change', { detail: [] }),
    ),
  );
  await expect(page.locator(menuOptions)).toHaveCount(0);
  await expect(page.locator(modeButton)).toBeDisabled();
  await expect(
    page.locator('[data-web-shell-composer-editor] .cm-content'),
  ).toBeFocused();
});

test('host allowlist applies to both split pane dropdowns @smoke', async ({
  page,
}, info) => {
  // 【補足】画面分割（split）で 2 つのチャットペインを並べたとき、両方のドロップダウンに許可リストが効くこと。
  await page.setViewportSize({ width: 1440, height: 900 });
  const scenario = createWebShellDaemonScenario();
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(info.project.use.baseURL),
  });
  const params = new URLSearchParams({
    sessionId: scenario.sessionId,
    workspaceCwd: scenario.workspaceCwd,
    allowed: 'default,auto',
    split: `${scenario.sessionId},previous-session`,
  });
  await page.goto(`/e2e/approval-mode-harness.html?${params}`);
  await completeReplay(page, daemon, scenario.sessionId);
  await completeReplay(page, daemon, 'previous-session');
  const panes = page.getByTestId('chat-pane');
  await expect(panes).toHaveCount(2);
  for (const pane of await panes.all()) {
    await pane.locator(modeButton).click();
    await expect(page.locator(menuOptions)).toHaveCount(2);
    await expect(page.locator(menuOptions).nth(0)).toContainText('(default)');
    await expect(page.locator(menuOptions).nth(1)).toContainText('(auto)');
    await page.keyboard.press('Escape');
  }
});

test('host allowlist applies to an actual side-task panel @smoke', async ({
  page,
}, info) => {
  // 【補足】/btw side で開くサイドタスク用パネル（別セッション）にも許可リストが適用されること。
  const daemon = await openShell(page, info, {
    host: ['default', 'auto'],
    sideTask: true,
  });
  await submitLocalCommand(page, '/btw side Check fixture behavior');
  await completeReplay(page, daemon, 'previous-session');
  const sideTask = page.getByTestId('chat-pane');
  await expect(sideTask).toHaveCount(1);
  await sideTask.locator(modeButton).click();
  await expect(page.locator(menuOptions)).toHaveCount(2);
  await expect(page.locator(menuOptions).nth(0)).toContainText('(default)');
  await expect(page.locator(menuOptions).nth(1)).toContainText('(auto)');
});

// 【補足】セッションが主ワークスペース以外（secondary）に属する場合、設定はワークスペース修飾付きの
// /workspaces/<cwd>/settings から読まなければならない。旧来の /workspace/settings（主ワークスペース）を
// 誤って使うと別ワークスペースの設定が適用されてしまうため、通常表示と分割表示の両方で検証する。
for (const split of [false, true]) {
  test(`secondary workspace reads its scoped settings route in ${split ? 'split' : 'main'} view @smoke`, async ({
    page,
  }, info) => {
    const primary = '/tmp/approval-primary';
    const secondary = '/tmp/approval-secondary';
    const scenario = createWebShellDaemonScenario({
      workspaceCwd: secondary,
      capabilities: {
        workspaceCwd: primary,
        workspaces: [
          { id: 'primary', cwd: primary, primary: true, trusted: true },
          { id: 'secondary', cwd: secondary, primary: false, trusted: true },
        ],
      },
    });
    scenario.capabilities.features.push('workspace_qualified_rest_core');
    const daemon = await installMockDaemon(page, scenario, {
      baseURL: String(info.project.use.baseURL),
    });
    const scopedPath = `/workspaces/${encodeURIComponent(secondary)}/settings`;
    let scopedReads = 0;
    await page.route('**/*', async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path === '/workspace/settings' || path === scopedPath) {
        if (path === scopedPath) scopedReads++;
        // The routes answer differently on purpose: any code path applying
        // the wrong workspace's read renders (default)/(yolo) and fails.
        // （訳）2 つのルートはわざと異なる値を返す。誤ったワークスペースの読み取り結果を適用するコード経路があれば、
        // (default)/(yolo) が表示されてテストが失敗する。
        const effective = path === scopedPath ? ['auto'] : ['default', 'yolo'];
        await route.fulfill({
          json: {
            v: 1,
            settings: [
              {
                key: 'ui.allowedApprovalModes',
                type: 'array',
                label: 'Modes',
                category: 'UI',
                requiresRestart: false,
                values: { effective },
              },
            ],
          },
        });
      } else await route.fallback();
    });
    const params = new URLSearchParams({
      sessionId: scenario.sessionId,
      workspaceCwd: secondary,
    });
    if (split) params.set('split', `${scenario.sessionId},previous-session`);
    await page.goto(`/e2e/approval-mode-harness.html?${params}`);
    if (!split)
      await page.getByRole('button', { name: /^E2E Harness Session/ }).click();
    await completeReplay(page, daemon, scenario.sessionId);
    if (split) await completeReplay(page, daemon, 'previous-session');
    await expect.poll(() => scopedReads).toBeGreaterThan(0);
    if (split) {
      const pane = page.getByTestId('chat-pane').first();
      await pane.locator(modeButton).click();
      await expect(page.locator(menuOptions)).toHaveCount(1);
      await expect(page.locator(menuOptions)).toContainText('(auto)');
    } else {
      await expectChoices(page, ['auto']);
      await expectCycle(page, daemon, ['auto']);
    }
  });
}
