/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, test, type Page } from '@playwright/test';

// 【補足】このファイルの役割: タッチ端末（iPad などのタブレット）で入力欄の文字サイズが
// 16px 以上になることを検証する Playwright の E2E テスト（`.mobile.spec.ts` はタッチ端末
// エミュレーションのプロジェクトで実行される）。
// 背景: iOS Safari は font-size が 16px 未満の入力欄にフォーカスすると画面を自動ズームする。
// それを防ぐため、Web Shell の CSS は「Safari かつ粗いポインター（指）」の条件で入力欄を
// 16px にする。この規則がダイアログ（ポータル内）・shadow DOM 内・CodeMirror エディタにも
// 届き、一方でホストページ自身の入力欄（Host input、14px のまま）には漏れないことを確認する。
// ハーネスは e2e/touch-input-font-harness.html と e2e/fixtures/touch-input-font.tsx。

// 【補足】横向きタブレット相当のビューポート。幅 1024px なので「スマホ幅」ではなく
// `(min-width: 768px)` を満たすサイズで、タブレットでも規則が効くことを確かめる。
const landscapeTablet = { width: 1024, height: 768 };

// Playwright's Linux WebKit and Chromium may not expose the iOS Safari
// feature gate. Open only that gate when missing to test the actual selectors,
// stylesheet adoption and pointer condition in those engines. This does not
// test native iOS feature detection or focus zoom.
//
// 日本語
// Playwright の Linux 版 WebKit や Chromium は、iOS Safari 判定に使う機能条件
// （feature gate）を満たさない場合がある。その条件が無いときだけ条件を開放し、これらのエンジンで
// 実際のセレクター、スタイルシートの適用（adoption）、ポインター条件をテストできるようにする。
// ネイティブ iOS での機能検出やフォーカス時ズームそのものはテストしない。
// 【補足】具体的な処理:
// 1. document と shadow DOM（ポータル用 shadow host）の全スタイルシート
//    （通常の styleSheets と、JS から登録する adoptedStyleSheets）を集める。
// 2. `@supports (-webkit-touch-callout: none)`（iOS Safari だけが真になる条件）の規則を探す。
// 3. その規則を削除し、中身はそのまま、どのブラウザでも真になる
//    `@supports (display: block)` で包み直して同じ位置に挿入する。
// これで「Safari 判定」だけを無効化し、残りの条件（ポインター種別・幅・セレクター）は本物のまま検証できる。
async function enableSafariRuleForTest(page: Page) {
  await page.evaluate(() => {
    const shadow = document.querySelector(
      '[data-web-shell-shadow-host="portals"]',
    )?.shadowRoot;
    const sheets = [
      ...document.styleSheets,
      ...document.adoptedStyleSheets,
      ...(shadow?.styleSheets ?? []),
      ...(shadow?.adoptedStyleSheets ?? []),
    ];
    for (const sheet of new Set(sheets)) {
      Array.from(sheet.cssRules).forEach((rule, index) => {
        if (
          rule instanceof CSSSupportsRule &&
          /^\(-webkit-touch-callout:\s*none\)$/.test(rule.conditionText)
        ) {
          const body = Array.from(rule.cssRules, (child) => child.cssText).join(
            '\n',
          );
          sheet.deleteRule(index);
          sheet.insertRule(`@supports (display: block) { ${body} }`, index);
        }
      });
    }
  });
}

// 【補足】ハーネス URL を組み立てる。
// - entry: 'standalone'（スタンドアロン用 CSS も読み込む）/ 'embedded'（組み込み用）
// - dialog: 開くダイアログの種類（'skill' = スキルインストール、'runtime' = ランタイム追加）
// - shadow: true ならポータル（ダイアログの描画先）を shadow DOM 内に置く
function harnessUrl(entry: string, dialog: string, shadow: boolean) {
  return `/e2e/touch-input-font-harness.html?entry=${entry}&dialog=${dialog}${
    shadow ? '&shadow' : ''
  }`;
}

// 【補足】入口 2 種 × ダイアログ 2 種 × ポータル配置 2 種 = 8 通りのテストを for ループで生成する
// （JUnit のパラメータ化テストに相当）。`as const` は配列要素をリテラル型
// （'standalone' | 'embedded'）として扱わせる TypeScript の指定。
// 各テストの検証内容:
// 1. 実行環境が「粗いポインター（タッチ）」かつ横幅 768px 以上であること（前提条件の確認）。
// 2. Safari 判定が無いエンジンなら enableSafariRuleForTest() で開放し、その旨をテスト結果に注記する。
// 3. ダイアログ内の入力欄・アプリ内の検索欄/テキストエリア/エディタ・CodeMirror の行が 16px。
// 4. ホストページ側の入力欄は 14px のまま（Web Shell の CSS がホストへ漏れていない）。
for (const entry of ['standalone', 'embedded'] as const) {
  for (const dialog of ['skill', 'runtime'] as const) {
    for (const shadow of [false, true]) {
      const destination = shadow ? 'shadow portal' : 'document portal';
      test(`${entry} ${dialog} inputs reach 16px in the ${destination} @smoke`, async ({
        page,
      }, testInfo) => {
        await page.setViewportSize(landscapeTablet);
        await page.goto(harnessUrl(entry, dialog, shadow));

        const portal = page.locator('[data-web-shell-portal-root]');
        const input = portal.locator('input[data-slot="input"]:not([type])');
        await expect(input).toHaveCount(1);
        const media = await page.evaluate(() => ({
          coarse: matchMedia('(hover: none) and (pointer: coarse)').matches,
          landscape: matchMedia('(min-width: 768px)').matches,
          safari: CSS.supports('-webkit-touch-callout', 'none'),
        }));
        expect(media.coarse).toBe(true);
        expect(media.landscape).toBe(true);
        if (!media.safari) {
          testInfo.annotations.push({
            type: 'emulated Safari feature gate',
            description: 'This browser does not support -webkit-touch-callout.',
          });
          await enableSafariRuleForTest(page);
        }
        await expect(input).toHaveCSS('font-size', '16px');
        for (const field of ['App search', 'App textarea', 'App editor']) {
          await expect(page.getByLabel(field, { exact: true })).toHaveCSS(
            'font-size',
            '16px',
          );
        }
        await expect(page.locator('.cm-line')).toHaveCSS('font-size', '16px');
        await expect(page.getByLabel('Host input')).toHaveCSS(
          'font-size',
          '14px',
        );
      });
    }
  }
}

// 【補足】逆方向の検証: マウス（精細なポインター）環境では、同じ幅でも入力欄はコンパクトな
// 14px のままであること。test.use() でこの describe 内だけタッチ/モバイル指定を外す。
test.describe('desktop pointer', () => {
  test.use({ hasTouch: false, isMobile: false, viewport: landscapeTablet });

  test('keeps desktop portal fields at the compact size @smoke', async ({
    page,
  }) => {
    await page.goto(harnessUrl('embedded', 'skill', true));
    const input = page.locator(
      '[data-web-shell-portal-root] input[data-slot="input"]:not([type])',
    );
    await expect(input).toHaveCount(1);
    const media = await page.evaluate(() => ({
      coarse: matchMedia('(pointer: coarse)').matches,
      safari: CSS.supports('-webkit-touch-callout', 'none'),
    }));
    expect(media.coarse).toBe(false);
    // Isolate the pointer check from the vendor feature check.
    // ポインター条件の検証を、ブラウザ固有の機能判定（Safari 判定）から切り離す。
    // 【補足】Safari 判定を開放しても 14px のままなら、「ポインター条件だけで」正しく除外されていると言える。
    if (!media.safari) await enableSafariRuleForTest(page);
    await expect(input).toHaveCSS('font-size', '14px');
  });
});
