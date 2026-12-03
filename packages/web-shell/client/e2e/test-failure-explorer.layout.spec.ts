/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: integrations/test-failure-explorer（テスト失敗を一覧・分析する UI）の
// レイアウトを、狭い幅（320px）と中程度の幅（900px）で検証する Playwright テスト。
// - Web Shell の開発サーバーは使わず、beforeAll で esbuild（高速バンドラ）を使って
//   integrations/test-failure-explorer/src/app/fixtures/LayoutHarness.tsx をその場でバンドルし、
//   生成した JS/CSS を空の HTML に直接注入して描画する。
// - 主眼は「サマリーを展開しても、一覧・ページ送り・詳細表示などの操作部品が画面外や他要素の下に
//   隠れずクリックできること」と「画面全体の高さが固定で、ページ全体がスクロールしないこと」。
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { expect, test, type Locator, type Page } from '@playwright/test';

// 【補足】beforeAll で 1 回だけバンドルし、各テストで再利用する JS と CSS の本文。
let script: string;
let styles: string;

// 【補足】esbuild の設定: bundle で依存も含めて 1 ファイル化、format: 'iife'（即時実行関数）で
// <script> にそのまま埋め込めるようにする。write: false でディスクに書かずメモリ上の outputFiles に結果を得る。
// NODE_ENV を production に置換して React を本番モードで動かす。
// new URL(相対パス, import.meta.url) は「このファイルからの相対パス」を解決する ESM の定番パターン
// （CommonJS の __dirname の代わり）。
test.beforeAll(async () => {
  const result = await build({
    entryPoints: [
      fileURLToPath(
        new URL(
          '../../../../integrations/test-failure-explorer/src/app/fixtures/LayoutHarness.tsx',
          import.meta.url,
        ),
      ),
    ],
    bundle: true,
    platform: 'browser',
    format: 'iife',
    outfile: 'layout.js',
    write: false,
    define: { 'process.env.NODE_ENV': '"production"' },
  });
  script = result.outputFiles.find((file) => file.path.endsWith('.js'))!.text;
  styles = result.outputFiles.find((file) => file.path.endsWith('.css'))!.text;
});

// 【補足】指定幅で空ページを作り、バンドル済み CSS/JS を注入してハーネスを描画する。
// 最後に最初のエントリ（f0:a0）を選択状態にして、選択時のツールバー等も表示された状態から検証を始める。
async function openReport(page: Page, width: number) {
  await page.setViewportSize({ width, height: 640 });
  await page.setContent(
    '<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><div id="root"></div></body></html>',
  );
  await page.addStyleTag({ content: styles });
  await page.addScriptTag({ content: script });
  await page
    .getByRole('checkbox', { name: 'Select f0:a0', exact: true })
    .check();
}

// 【補足】<details> 要素の <summary> をクリックして、件数サマリーと警告欄を展開する。
// 展開で縦方向の領域が増えても、下の一覧や操作部品が押し出されないかを見るための前準備。
async function expandSummary(page: Page) {
  await page.locator('.reported-counts > summary').click();
  await page.locator('.warnings > summary').click();
}

// 【補足】要素が「実際にクリックできる位置にあるか」を確認するヘルパー。
// 1. 必要ならスクロールして要素を表示領域に入れる
// 2. 要素の中心座標で document.elementFromPoint() を呼び、その位置で最前面にある要素を取得する
// 3. それが対象要素自身かその子孫なら OK（他の要素に覆われていない）
// Playwright の toBeVisible() だけでは「重なって隠れている」ケースを検出できないため、このような確認をしている。
async function expectReachable(control: Locator) {
  await control.scrollIntoViewIfNeeded();
  expect(
    await control.evaluate((element) => {
      const box = element.getBoundingClientRect();
      const hit = document.elementFromPoint(
        box.x + box.width / 2,
        box.y + box.height / 2,
      );
      return hit === element || (hit !== null && element.contains(hit));
    }),
  ).toBe(true);
}

// 【補足】外枠（.explorer）の高さがビューポートと同じ 640px で、ページ全体の scrollHeight も 640
// （＝ページ全体はスクロールせず、内部の領域だけがスクロールする）ことを確認する。
// さらに下部の分析リクエスト入力欄に到達でき、クリックでフォーカスできることも確認する。
async function expectFixedFrame(page: Page) {
  expect(
    await page
      .locator('.explorer')
      .evaluate((element) => element.getBoundingClientRect().height),
  ).toBe(640);
  expect(await page.evaluate(() => document.documentElement.scrollHeight)).toBe(
    640,
  );
  const request = page.getByRole('textbox', { name: 'Analysis request' });
  await expectReachable(request);
  await request.click();
  await expect(request).toBeFocused();
}

// 【補足】320px（狭いスマホ幅）と 900px で同じテストを生成する。
// 620px 未満では一覧と詳細が 1 画面ずつ切り替わる表示になるため、「Back to entries」で一覧に戻る操作が入る。
for (const width of [320, 900]) {
  test(`expanded report keeps entries, pagination and copy reachable at ${width}px @smoke`, async ({
    page,
  }) => {
    // 【補足】一覧のスクロール領域が最低 96px は確保され、2 件目の選択・エントリを開く・
    // 次ページ（1 件）/前ページ（25 件）へのページ送りがすべて操作可能であることを確認する。
    await openReport(page, width);
    await expandSummary(page);
    expect(
      await page
        .locator('.entries-scroll')
        .evaluate((element) => element.clientHeight),
    ).toBeGreaterThanOrEqual(96);
    const second = page.getByRole('checkbox', {
      name: 'Select f0:a1',
      exact: true,
    });
    await expectReachable(second);
    await second.check();
    await expect(second).toBeChecked();
    const entry = page.locator('.entry-button').first();
    await expectReachable(entry);
    await entry.click();
    if (width < 620)
      await page.getByRole('button', { name: 'Back to entries' }).click();
    const next = page.getByRole('button', {
      name: 'Next entries',
      exact: true,
    });
    await expectReachable(next);
    await next.click();
    await expect(page.locator('.entry-button')).toHaveCount(1);
    const previous = page.getByRole('button', {
      name: 'Previous entries',
      exact: true,
    });
    await expectReachable(previous);
    await previous.click();
    await expect(page.locator('.entry-button')).toHaveCount(25);
    await expectFixedFrame(page);
  });

  test(`expanded report keeps diagnostics and fragment pagination reachable at ${width}px @smoke`, async ({
    page,
  }) => {
    // 【補足】エントリの詳細（診断出力）を開いた状態でサマリーを展開し、詳細のスクロール領域が
    // 最低 96px あり、長い診断出力の断片（fragment）単位のページ送りが前後とも操作できることを確認する。
    await openReport(page, width);
    await page.locator('.entry-button').first().click();
    await expandSummary(page);
    await expect(page.locator('.detail-scroll pre')).toContainText(
      'Diagnostic line 0',
    );
    expect(
      await page
        .locator('.detail-scroll')
        .evaluate((element) => element.clientHeight),
    ).toBeGreaterThanOrEqual(96);
    const next = page.getByRole('button', { name: 'Next detail fragment' });
    await expectReachable(next);
    await next.click();
    await expect(page.locator('.detail-scroll pre')).not.toContainText(
      'Diagnostic line 0:',
    );
    const previous = page.getByRole('button', {
      name: 'Previous detail fragment',
    });
    await expectReachable(previous);
    await previous.click();
    await expect(page.locator('.detail-scroll pre')).toContainText(
      'Diagnostic line 0',
    );
    await expectFixedFrame(page);
  });
}
