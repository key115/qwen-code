import { expect, test } from '@playwright/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
} from './utils/mockDaemon';
import { submitLocalCommand } from './visuals/harness';

// 【補足】このファイルの役割: モデル選択ピッカーに表示されるモデル一覧が、認証やモデル設定の変更後に
// 最新化されることを確かめる Playwright E2E テスト。モックデーモン（utils/mockDaemon.ts）の
// scenario.state.models を、page.route() で横取りした API 呼び出しの中で書き換えることで
// 「サーバー側でモデル一覧が変わった」状況を再現する。
// workspace_model_reload 機能（/workspaces/<id>/models/reload）を持つデーモンでは、ピッカーを開いたときと
// 「Refresh models」ボタンでモデル設定の再読み込みが行われる。古いデーモンにはこのボタンを出さない。

// 【補足】既存の会話の途中で /auth から Qwen サブスクリプションにサインインすると、
// 1. サブスクリプション用モデル（Qwen Max / Qwen Flash）がピッカーに追加され、既存の Token Plan モデルも残る
// 2. 現在のモデルが Qwen Max に切り替わる（ボタン表示とモックデーモン側の currentModel の両方で確認）
// ことを検証する。/workspaces/*/auth/subscription の応答前に scenario.state.models を書き換えることで、
// 認証の適用（runtimeSync: applied）に伴ってデーモン側のモデル一覧が増えた状態を作っている。
test('shows Qwen models after authentication in an existing conversation @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const tokenPlanModel = {
    modelId: scenario.currentModel,
    name: '[ModelStudio Token Plan] qwen3.8-max',
  };
  const subscriptionModelId = 'qwen3.8-max(qwen-subscription)';
  scenario.state.models = {
    currentModelId: scenario.currentModel,
    availableModels: [tokenPlanModel],
  };
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await page.route('**/workspace/models', (route) =>
    route.fulfill({ json: { models: [] } }),
  );
  await page.route('**/workspace/auth/providers', (route) =>
    route.fulfill({
      json: {
        v: 1,
        workspaceCwd: scenario.workspaceCwd,
        providers: [],
        groups: [],
      },
    }),
  );
  await page.route('**/auth/subscription', (route) =>
    route.fulfill({
      json: { enabled: true, plansUrl: 'https://plans.example' },
    }),
  );
  await page.route('**/auth/subscription/flows', (route) =>
    route.fulfill({
      json: {
        id: 'signed-in',
        status: 'ready',
        userInfo: {
          sub: 'test-user',
          email: 'user@example.test',
          member_type: 'pro',
        },
      },
    }),
  );
  await page.route('**/workspaces/*/auth/subscription', async (route) => {
    scenario.state.models = {
      currentModelId: scenario.currentModel,
      availableModels: [
        tokenPlanModel,
        { modelId: subscriptionModelId, name: 'Qwen Max' },
        { modelId: 'qwen3.8-flash(qwen-subscription)', name: 'Qwen Flash' },
      ],
    };
    await route.fulfill({
      json: {
        authType: 'qwen-subscription',
        modelId: 'qwen3.8-max',
        runtimeSync: { status: 'applied' },
      },
    });
  });
  await page.goto(`/e2e/settings-harness.html?sessionId=${scenario.sessionId}`);
  await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({ sessionId: scenario.sessionId }),
  );
  await page.locator('[data-web-shell-model-button]').click();
  await expect(
    page.getByRole('button', { name: tokenPlanModel.name, exact: true }),
  ).toBeVisible();
  await page.keyboard.press('Escape');
  await submitLocalCommand(page, '/auth');
  await page
    .getByRole('button', {
      name: 'Qwen Account with Subscription',
      exact: true,
    })
    .click();
  await expect(
    page.getByText('Current plan: Qwen Pro. Qwen Code is ready.', {
      exact: false,
    }),
  ).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.locator('[data-web-shell-model-button]').click();
  await expect(
    page.getByRole('button', { name: 'Qwen Max', exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Qwen Flash', exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: tokenPlanModel.name, exact: true }),
  ).toBeVisible();
  await expect(page.locator('[data-web-shell-model-button]')).toContainText(
    'Qwen Max',
  );
  expect(scenario.currentModel).toBe(subscriptionModelId);
  await page.screenshot({ path: testInfo.outputPath('qwen-auth-models.png') });
});

// 【補足】ピッカーを開いた時点で reload が 1 回だけ呼ばれ、設定ファイル等で新たに追加された Gemini モデルが
// 一覧に現れることを検証する。開いただけでは現在のモデルは変わらない（qwen-test のまま）ことも確認する。
test('reloads on open and shows a newly configured Gemini model @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  scenario.capabilities.features.push('workspace_model_reload');
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await page.route('**/workspace/models', (route) =>
    route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({ models: [] }),
    }),
  );
  let reloads = 0;
  await page.route('**/workspaces/*/models/reload', async (route) => {
    reloads += 1;
    scenario.state.models = {
      currentModelId: scenario.currentModel,
      availableModels: [
        { modelId: scenario.currentModel, name: 'Qwen Test' },
        { modelId: 'gemini-4-neon(gemini)', name: 'gemini-4-neon' },
      ],
    };
    await route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({ status: 'applied' }),
    });
  });
  await page.goto(`/session/${encodeURIComponent(scenario.sessionId)}`);
  await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({ sessionId: scenario.sessionId }),
  );
  const selector = page.locator('[data-web-shell-model-button]');
  await selector.click();

  await expect(
    page.getByRole('button', { name: 'gemini-4-neon', exact: true }),
  ).toBeVisible();
  await expect(selector).toContainText('Qwen Test');
  expect(scenario.currentModel).toBe('qwen-test');
  expect(reloads).toBe(1);
});

// 【補足】「Refresh models」ボタンの手動更新を検証する。
// 1. 最初の更新は 500 エラー（Catalog offline）→ エラー表示（role=alert）が出るが、既存の一覧と現在のモデルは保たれる
// 2. fail=false にして再度更新 → 新モデルが表示され、エラー表示は消える
// 3. reload 回数は 3（開いたとき 1 + 失敗 1 + 成功 1）。更新ではモデルを選択せず、セッションの再生（replay）もしない
// 4. 最後に新モデルを選ぶと、デーモン側の現在のモデルが切り替わる
test('refreshes the model picker without selecting or replaying a session @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  scenario.capabilities.features.push('workspace_model_reload');
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await page.route('**/workspace/models', (route) =>
    route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({ models: [] }),
    }),
  );
  let reloads = 0;
  let fail = true;
  await page.route('**/workspaces/*/models/reload', async (route) => {
    reloads += 1;
    if (fail) {
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Catalog offline' }),
      });
      return;
    }
    scenario.state.models = {
      currentModelId: scenario.currentModel,
      availableModels: [
        { modelId: scenario.currentModel, name: 'Qwen Test' },
        { modelId: 'new-platform-model', name: 'New Platform Model' },
      ],
    };
    await route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({ status: 'applied' }),
    });
  });
  await page.goto(`/session/${encodeURIComponent(scenario.sessionId)}`);
  await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({ sessionId: scenario.sessionId }),
  );
  const selector = page.locator('[data-web-shell-model-button]');
  await selector.click();
  await expect(
    page.getByRole('button', { name: 'Refresh models', exact: true }),
  ).toBeVisible();
  await page.screenshot({
    path: testInfo.outputPath('model-refresh-before.png'),
  });
  await page
    .getByRole('button', { name: 'Refresh models', exact: true })
    .click();
  await expect(
    page.getByRole('alert').filter({ hasText: 'Unable to refresh models' }),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Qwen Test Alt', exact: true }),
  ).toBeVisible();
  expect(scenario.currentModel).toBe('qwen-test');
  fail = false;
  await page
    .getByRole('button', { name: 'Refresh models', exact: true })
    .click();
  await expect(
    page.getByRole('button', { name: 'New Platform Model', exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('alert').filter({ hasText: 'Unable to refresh models' }),
  ).toHaveCount(0);
  await expect(selector).toContainText('Qwen Test');
  expect(scenario.currentModel).toBe('qwen-test');
  expect(reloads).toBe(3);
  await page.screenshot({
    path: testInfo.outputPath('model-refresh-after.png'),
  });
  await page
    .getByRole('button', { name: 'New Platform Model', exact: true })
    .click();
  await expect.poll(() => scenario.currentModel).toBe('new-platform-model');
});

// 【補足】workspace_model_reload 機能を宣言しない古いデーモンでは「Refresh models」ボタンを出さないことを検証する
// （存在しない API を呼んでエラーにしないための後方互換）。
test('does not offer model refresh for an older daemon', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await page.route('**/workspace/models', (route) =>
    route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({ models: [] }),
    }),
  );
  await page.goto(`/session/${encodeURIComponent(scenario.sessionId)}`);
  await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({ sessionId: scenario.sessionId }),
  );
  await page.locator('[data-web-shell-model-button]').click();
  await expect(
    page.getByRole('button', { name: 'Refresh models', exact: true }),
  ).toHaveCount(0);
});
