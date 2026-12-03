import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import {
  expect,
  test,
  type Locator,
  type Page,
  type TestInfo,
} from '@playwright/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
} from './utils/mockDaemon';
import { completeReplay } from './visuals/harness';

// 【補足】このファイルの役割: モデル選択ピッカー（入力欄ツールバーのモデルボタン）で、
// ホストアプリが注入した「利用できないモデル（unavailable models）」が選択不可の行として表示され、
// その理由のツールチップや「Authorize（認可）」ボタンを出せることを検証する Playwright E2E テスト。
// - ./settings-harness.tsx（テスト専用の検証ページ）を URL パラメータで構成して開く。
//   unavailableModels=1 で qwen-max / gpt-5 などを利用不可モデルとして注入する。
// - 各テストはスクリーンショットを .qwen/e2e-tests/unavailable-models-evidence/ に「証跡」として保存する。

// 【補足】モックデーモンを入れてハーネスページを開き、履歴再生完了まで待つ共通処理。
// extras で追加の URL パラメータ（例: unavailableMount=1）を渡せる。
async function openHarness(
  page: Page,
  testInfo: TestInfo,
  extras: Record<string, string> = {},
) {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  const params = new URLSearchParams({
    sessionId: scenario.sessionId,
    theme: 'dark',
    sidebar: 'false',
    unavailableModels: '1',
    ...extras,
  });
  await page.goto(`/e2e/settings-harness.html?${params}`);
  await completeReplay(page, daemon, scenario.sessionId);
  return daemon;
}

// 【補足】モデルピッカーを開き、qwen-max が aria-disabled="true"（支援技術にも「無効」と伝わる）
// の行として表示されていることを確認して、その行の Locator を返す。
async function openPicker(page: Page) {
  await page.locator('[data-web-shell-model-button]').click();
  const disabled = page.locator(
    '[data-web-shell-unavailable-model][data-model-id="qwen-max"]',
  );
  await expect(disabled).toBeVisible();
  await expect(disabled).toHaveAttribute('aria-disabled', 'true');
  await expect(disabled).toContainText('Qwen Max');
  return disabled;
}

// 【補足】複数要素の外接矩形（bounding box）をまとめて囲む切り抜き範囲を計算する（余白 16px）。
// `(box): box is NonNullable<...>` は型ガード（type guard）で、filter 後の配列から null を
// 除いた型として扱わせる TypeScript の書き方。
async function clipAround(page: Page, locators: readonly Locator[]) {
  const boxes = await Promise.all(
    locators.map((locator) => locator.boundingBox()),
  );
  const visible = boxes.filter(
    (box): box is NonNullable<(typeof boxes)[number]> => box != null,
  );
  expect(visible.length).toBeGreaterThan(0);
  const left = Math.min(...visible.map((box) => box.x));
  const top = Math.min(...visible.map((box) => box.y));
  const right = Math.max(...visible.map((box) => box.x + box.width));
  const bottom = Math.max(...visible.map((box) => box.y + box.height));
  const padding = 16;
  return {
    x: Math.max(0, left - padding),
    y: Math.max(0, top - padding),
    width: right - left + padding * 2,
    height: bottom - top + padding * 2,
  };
}

// 【補足】指定要素の周辺だけを切り抜いたスクリーンショットを証跡ディレクトリに保存する。
// パスは Playwright の実行ディレクトリ（packages/web-shell）基準で解決される【推測】。
async function evidence(
  page: Page,
  name: string,
  locators: readonly Locator[],
) {
  const directory = resolve(
    '../../.qwen/e2e-tests/unavailable-models-evidence',
  );
  await mkdir(directory, { recursive: true });
  await page.screenshot({
    path: resolve(directory, `${name}.png`),
    clip: await clipAround(page, locators),
  });
}

// 【補足】注入された利用不可モデル（Qwen Max, GPT-5）が無効行として、通常モデル（Qwen Test）と
// 同じピッカー内に並んで表示されることを確認する。
test('shows injected models as disabled rows in the composer picker', async ({
  page,
}, testInfo) => {
  await openHarness(page, testInfo);
  const disabled = await openPicker(page);
  await expect(
    page.locator('[data-web-shell-toolbar-popover]').filter({
      has: page.locator('[data-model-id="qwen-test"]'),
    }),
  ).toContainText('Qwen Test');
  await expect(
    page.locator('[data-web-shell-unavailable-model][data-model-id="gpt-5"]'),
  ).toContainText('GPT-5');
  await evidence(page, 'picker', [
    page.locator('[data-web-shell-model-button]'),
    page.locator('[data-web-shell-toolbar-popover]').first(),
    disabled,
  ]);
});

// 【補足】無効行にフォーカスすると、ホストが渡した文字列（例: 'Available on the Pro plan.'）が
// ツールチップに出ることを確認する。マウスだけでなくキーボード操作でも理由が分かるようにするため。
test('shows a host string tooltip on a disabled model', async ({
  page,
}, testInfo) => {
  await openHarness(page, testInfo);
  const disabled = await openPicker(page);
  await disabled.focus();
  const hint = page.locator('[data-web-shell-unavailable-model-tooltip]');
  await expect(
    hint.locator('[data-web-shell-unavailable-model-title]'),
  ).toHaveText('Qwen Max');
  await expect(hint).toContainText('Available on the Pro plan.');
  await evidence(page, 'tooltip', [
    page.locator('[data-web-shell-model-button]'),
    page.locator('[data-web-shell-toolbar-popover]').first(),
    hint,
  ]);
});

// 【補足】unavailableMount=1 の場合、ホストが文字列ではなく独自の UI（ここでは Authorize ボタン）を
// ヒント内にマウント（描画）できることを確認する。認可フローへの導線をホストが提供する想定。
test('mounts an authorize action in the disabled-model hint', async ({
  page,
}, testInfo) => {
  await openHarness(page, testInfo, { unavailableMount: '1' });
  const disabled = await openPicker(page);
  await disabled.focus();
  const hint = page.locator('[data-web-shell-unavailable-model-tooltip]');
  await expect(
    hint.locator('[data-web-shell-unavailable-model-title]'),
  ).toHaveText('Qwen Max');
  await expect(hint.getByRole('button', { name: 'Authorize' })).toBeVisible();
  await expect(hint).toContainText('Not authorized for the current account.');
  await evidence(page, 'authorize', [
    page.locator('[data-web-shell-model-button]'),
    page.locator('[data-web-shell-toolbar-popover]').first(),
    hint,
  ]);
});
