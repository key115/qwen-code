/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// The model sheet also stands in for the popover in narrow desktop windows:
// MODEL_SHEET_QUERY's second disjunct is (max-width: 639px), with no pointer
// condition. A mouse-driven window that narrow must get the sheet but none of
// the touch sizing. Runs under the desktop `chromium` project (no touch).
//
// 日本語
// モデルシート（model sheet、画面下からせり上がるモデル選択パネル）は、狭いデスクトップウィンドウでは
// ポップオーバーの代わりにも使われる。MODEL_SHEET_QUERY の 2 つ目の条件は (max-width: 639px) で、
// ポインター種別の条件を含まないためだ。マウス操作のウィンドウがそれだけ狭い場合は、シートは表示するが
// タッチ向けのサイズ調整は一切適用してはならない。このテストはデスクトップ用の `chromium` プロジェクト
// （タッチ無し）で実行される。

// 【補足】このファイルの役割: 上記の「狭い × マウス」の組み合わせで、シート内の各要素が
// タッチ用の最小タップサイズ（44px）に拡大されていないことを確かめる回帰テスト。
// タッチ用サイズは CSS の (hover: none) and (pointer: coarse) メディアクエリのブロックに閉じ込められている前提。

import { expect, test, type Page, type TestInfo } from '@playwright/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  type MockDaemonController,
  type WebShellDaemonScenario,
} from './utils/mockDaemon';

// 【補足】installMockDaemon に Playwright 設定の baseURL を渡す薄いラッパー。
async function installScenario(
  page: Page,
  scenario: WebShellDaemonScenario,
  testInfo: TestInfo,
): Promise<MockDaemonController> {
  return installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
}

// Tagged @smoke on purpose: the pull-request lane runs --grep @smoke, so an
// untagged negative control would only ever run after merge.
// 日本語訳: 意図的に @smoke タグを付けている。プルリクエスト用の CI レーンは --grep @smoke で実行するため、
// タグなしの否定対照（negative control）テストはマージ後にしか実行されなくなってしまう。
test('a narrow mouse-driven window gets the sheet without touch sizing @smoke', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 600, height: 800 });
  const scenario = createWebShellDaemonScenario();
  // 【補足】workspace_model_reload を有効にするとシートに「Refresh models」ボタンが出る。
  // configOptions の reasoning_effort は推論強度（思考量）セレクタで、シート内の effort 行・thinking 行を描画させる。
  scenario.capabilities.features.push('workspace_model_reload');
  scenario.state.configOptions = [
    {
      id: 'reasoning_effort',
      name: 'Reasoning effort',
      type: 'select',
      currentValue: 'high',
      options: [
        { value: 'none', name: 'Thinking off' },
        { value: 'low', name: 'Low' },
        { value: 'high', name: 'High' },
      ],
      _meta: { 'qwenCode/reasoning': { defaultEffort: 'high' } },
    },
  ];
  const daemon = await installScenario(page, scenario, testInfo);
  await page.goto(`/session/${encodeURIComponent(scenario.sessionId)}`);
  await expect(
    page.locator('[data-web-shell-root]:not([data-web-shell-gate])'),
  ).toBeVisible();
  // 【補足】ページが SSE（Server-Sent Events）でセッションに接続するのを待ち、replay_complete イベントを送って
  // 「過去イベントの再生完了」を知らせる。これで Loading... 表示が消え、操作可能な状態になる。
  const connection = await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({
      sessionId: connection.sessionId,
      replayedCount: 0,
    }),
  );
  await expect(page.getByText('Loading...')).toHaveCount(0);

  // The window is narrow, but it is not a touch device.
  // 日本語訳: ウィンドウは狭いが、タッチデバイスではない（前提条件の確認）。
  expect(
    await page.evaluate(
      () => matchMedia('(hover: none) and (pointer: coarse)').matches,
    ),
  ).toBe(false);

  await page.locator('[data-web-shell-model-button]').click();
  const sheet = page.locator('[data-web-shell-model-sheet]');
  await expect(sheet).toBeVisible();

  // 【補足】以下、effort 選択・Done ボタン・モデル行・検索欄・thinking 行・更新ボタンの高さが
  // すべて 44px 未満（＝タッチ用に拡大されていない）ことを 1 つずつ確認する。
  const effort = sheet.locator('[data-web-shell-effort]').first();
  await expect(effort).toBeVisible();
  expect((await effort.boundingBox())!.height).toBeLessThan(44);

  const done = sheet.locator('[data-web-shell-model-sheet-done]');
  await expect(done).toBeVisible();
  expect((await done.boundingBox())!.height).toBeLessThan(44);

  await sheet.locator('[data-web-shell-model-submenu-trigger]').click();
  const row = sheet.locator('[data-model-id]').first();
  await expect(row).toBeVisible();
  expect((await row.boundingBox())!.height).toBeLessThan(44);

  const search = sheet.locator('input[type="search"]');
  await expect(search).toBeVisible();
  expect((await search.boundingBox())!.height).toBeLessThan(44);
  // Spell-check stays on for a mouse-driven field.
  // 日本語訳: マウス操作のフィールドではスペルチェックは有効のまま（タッチ用の spellcheck / enterkeyhint 属性が付かない）。
  expect(await search.getAttribute('spellcheck')).toBeNull();
  expect(await search.getAttribute('enterkeyhint')).toBeNull();

  const thinkingRow = sheet.locator('[data-web-shell-thinking-row]');
  await expect(thinkingRow).toBeVisible();
  expect((await thinkingRow.boundingBox())!.height).toBeLessThan(44);

  // The refresh icon and the switch's hit pad are gated by the same block;
  // without these reads, hoisting either rule out of it stays green here.
  // 日本語訳: 更新アイコンとスイッチのヒット領域（hit pad）は同じ CSS ブロックで制御されている。
  // これらを読み取って検証しないと、どちらかのルールをそのブロックの外に出しても、ここではテストが通ってしまう。
  const refresh = sheet.getByRole('button', {
    name: 'Refresh models',
    exact: true,
  });
  await expect(refresh).toBeVisible();
  expect((await refresh.boundingBox())!.height).toBeLessThan(44);

  const pad = await sheet
    .locator('[data-web-shell-thinking-toggle]')
    .evaluate((node) =>
      parseFloat(getComputedStyle(node, '::after').insetBlockStart),
    );
  // The primitive's own pad, not a threshold: a threshold would also pass a
  // mutation that zeroes it.
  // 日本語訳: しきい値ではなく、プリミティブ本来のパッド値（8px）そのものを検証する。しきい値だと、
  // パッドを 0 にしてしまう変更でも通ってしまうため。
  // 【補足】::after 疑似要素の inset-block-start（上方向のはみ出し量）を getComputedStyle で読み、
  // タッチ用の拡大パッドではなく通常の 8px であることを確認している。
  expect(Math.abs(pad)).toBe(8);
});
