import { expect, test } from '@playwright/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
} from './utils/mockDaemon';
import { completeReplay, submitLocalCommand } from './visuals/harness';

// 【補足】このファイルの役割: Web Shell のモデル選択ダイアログ（/model）とプロバイダー接続ウィザード（/auth）が、
// CLI（ターミナル版 qwen）と同等の情報・キーボード操作を提供すること（＝CLI とのパリティ）を確かめる
// Playwright E2E テスト。settings-harness.html 上でモックデーモン（utils/mockDaemon.ts）に接続し、
// visuals/harness.ts の completeReplay() で再生完了を通知、submitLocalCommand() でスラッシュコマンドを送る。

// 【補足】モデル一覧の _meta（デーモンが解決済みのモデル情報）に入った modalities（対応入力種別）・
// contextLimit・baseUrl・envKey が、詳細表示に CLI と同じ表現で出ることを検証する。
// 例: modalities が image/video 対応なら「text · image · video」、空なら「text-only」。
// 1_000_000 は数値リテラルの桁区切り（Java の 1_000_000 と同じ）で、表示は「1,000,000」になる。
test('session model details match resolved CLI modalities @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  scenario.state.models = {
    currentModelId: 'qwen3.8-max(qwen-subscription)',
    availableModels: [
      {
        modelId: 'qwen3.8-max(qwen-subscription)',
        name: 'Qwen Max',
        _meta: {
          authType: 'qwen-subscription',
          baseModelId: 'qwen3.8-max',
          contextLimit: 1_000_000,
          modalities: { image: true, video: true },
        },
      },
      {
        modelId: 'text-model(openai)',
        name: 'Text Model',
        _meta: {
          authType: 'openai',
          modalities: {},
          baseUrl: 'https://models.example/v1',
          envKey: 'MODEL_API_KEY',
        },
      },
    ],
  };
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await page.goto(`/e2e/settings-harness.html?sessionId=${scenario.sessionId}`);
  await completeReplay(page, daemon, scenario.sessionId);
  await submitLocalCommand(page, '/model');
  const dialog = page.getByRole('dialog', {
    name: 'Select Model',
    exact: false,
  });
  await expect(dialog).toContainText('text · image · video');
  await expect(dialog).toContainText('1,000,000');
  // 【補足】矢印キーで選択を 2 つ目（Text Model）に移すと、詳細欄がそのモデルの内容に切り替わることを確認する。
  await page.keyboard.press('ArrowDown');
  await expect(dialog).toContainText('text-only');
  await expect(dialog).toContainText('https://models.example/v1');
  await expect(dialog).toContainText('MODEL_API_KEY');
  await page.keyboard.press('ArrowUp');
  await expect(dialog).toContainText('text · image · video');
  await page.screenshot({
    path: testInfo.outputPath('session-model-details.png'),
  });
});

// 【補足】/auth のプロバイダー接続ウィザードを、マウスを使わず矢印キーと Enter だけで最後まで進められることを検証する。
// 1. サブスクリプション項目（Qwen Account with Subscription）に初期フォーカス → ↓↑ で移動
// 2. Third-party providers → Test Provider → プロトコル（OpenAI/Anthropic）→ wire API（Responses）
//    → エンドポイント（Endpoint B）の順に選ぶ
// 3. API キー入力欄（password）にフォーカスが移り、空であること → Shift+Tab で Close に移って閉じる
// page.route() で /auth/subscription（サブスク有効）と /workspace/auth/providers（プロバイダー定義）を差し替えている。
test('provider wizard supports arrows and Enter with the subscription entry @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await page.route('**/auth/subscription', (route) =>
    route.fulfill({ json: { enabled: true } }),
  );
  await page.route('**/workspace/auth/providers', (route) =>
    route.fulfill({
      json: {
        v: 1,
        workspaceCwd: scenario.workspaceCwd,
        groups: [
          {
            id: 'third-party',
            label: 'Third-party providers',
            description: '',
            providerIds: ['custom'],
          },
        ],
        providers: [
          {
            id: 'custom',
            label: 'Test Provider',
            protocol: 'openai',
            protocolOptions: ['openai', 'anthropic'],
            steps: ['protocol', 'wireApi', 'baseUrl', 'apiKey'],
            baseUrl: [
              { label: 'Endpoint A', url: 'https://a.example/v1' },
              { label: 'Endpoint B', url: 'https://b.example/v1' },
            ],
          },
        ],
      },
    }),
  );
  await page.goto(
    `/e2e/settings-harness.html?sessionId=${scenario.sessionId}&theme=light`,
  );
  await completeReplay(page, daemon, scenario.sessionId);
  await submitLocalCommand(page, '/auth');
  const dialog = page.getByRole('dialog', { name: 'Connect a Provider' });
  await expect(
    dialog.getByRole('button', { name: 'Qwen Account with Subscription' }),
  ).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(
    dialog.getByRole('button', { name: 'Third-party providers' }),
  ).toBeFocused();
  await page.keyboard.press('ArrowUp');
  await expect(
    dialog.getByRole('button', { name: 'Qwen Account with Subscription' }),
  ).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect(
    dialog.getByRole('button', { name: 'Test Provider' }),
  ).toBeFocused();
  await page.keyboard.press('Enter');
  await page.keyboard.press('ArrowDown');
  await expect(dialog.getByRole('button', { name: /Anthropic/ })).toBeFocused();
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('Enter');
  await page.keyboard.press('ArrowDown');
  await expect(dialog.getByRole('button', { name: 'Responses' })).toBeFocused();
  await page.keyboard.press('Enter');
  await page.keyboard.press('ArrowDown');
  await expect(
    dialog.getByRole('button', { name: /Endpoint B/ }),
  ).toBeFocused();
  await page.screenshot({
    path: testInfo.outputPath('auth-keyboard-selection.png'),
  });
  await page.keyboard.press('Enter');
  await expect(dialog.locator('input[type="password"]')).toBeFocused();
  await expect(dialog.locator('input[type="password"]')).toBeEmpty();
  await page.keyboard.press('Shift+Tab');
  await expect(dialog.getByRole('button', { name: 'Close' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(dialog).toHaveCount(0);
});
