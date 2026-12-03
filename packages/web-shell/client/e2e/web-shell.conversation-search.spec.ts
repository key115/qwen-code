import { expect, test, type Page } from '@playwright/test';
import { setupConversationSearch as setup } from './utils/conversationSearchScenario';

// 【補足】このファイルの役割: 会話内検索（conversation search）ダイアログの E2E テスト。
// - 検索ボタンの表示条件（メッセージ 11 件以上）、画面に未読み込みの古い履歴の検索とジャンプ、
//   テーマ/言語/画面幅ごとのレイアウト、キーボード操作とアクセシビリティ属性（ARIA）を検証する。
// - テスト用セッションの準備は utils/conversationSearchScenario.ts の setupConversationSearch() が行う
//   （メッセージ番号 3 に 'Archived UNIQUE-NEEDLE answer.'、最後に中国語とコードブロックを含むメッセージを置く）。
// - 英語/中国語どちらの UI でも見つかるよう、ボタン名は正規表現で両言語を受け付ける。

const searchButton = (page: Page) =>
  page.getByRole('button', {
    name: /Search this conversation|搜索当前会话/,
    exact: true,
  });

// 【補足】検索ボタンは「メッセージが 10 件を厳密に超える」ときだけ表示される仕様の境界値テスト。
// 10 件ならボタン 0 個、11 件なら 1 個。先に `Synthetic message ${count - 2}` が見えるのを待ち、
// メッセージ一覧の描画完了を確認してからボタンの有無を判定する（描画前に 0 個と誤判定しないため）。
for (const count of [10, 11]) {
  test(`conversation search defaults to strictly more than ten messages: ${count} @smoke`, async ({
    page,
    baseURL,
  }) => {
    await setup(page, baseURL, { count });
    await expect(
      page.getByText(`Synthetic message ${count - 2}`, { exact: true }),
    ).toBeVisible();
    await expect(searchButton(page)).toHaveCount(count > 10 ? 1 : 0);
  });
}

test('search locates persisted history outside the live window without changing a draft @smoke', async ({
  page,
  baseURL,
}) => {
  // 【補足】history: true では最新 12 件だけが読み込まれ、'UNIQUE-NEEDLE'（record-3）は画面外の古い履歴にある。
  // 検証内容:
  // 1. 入力欄に未送信の下書きを入れた状態で検索ダイアログを開く（入力欄にフォーカスが移る）。
  // 2. 小文字の 'unique-needle' で検索しても大文字小文字を区別せずにヒットする。
  // 3. ヒットをクリックすると、過去履歴ビュー（data-history-viewport="historical"）に該当メッセージが表示され、
  //    ハイライト（flash）される。anchors に 'record-3' ではなく 'record-2' が記録されるのは、
  //    【推測】ジャンプ時はメッセージを含むターンの先頭（ユーザー発言 record-2）を起点に履歴を取得するため。
  // 4. 下書きが消えずに残っている（検索操作で入力欄の内容を壊さない）。
  // page.screenshot() は目視確認用の画像を /tmp に保存するだけで、合否には関係しない。
  await page.setViewportSize({ width: 1440, height: 900 });
  const { anchors } = await setup(page, baseURL, { history: true });
  const prompt = page.locator('[data-web-shell-composer-editor] .cm-content');
  await prompt.click();
  await page.keyboard.type('Unsaved synthetic draft');
  await searchButton(page).click();
  const dialog = page.locator('[data-conversation-search]');
  const input = dialog.locator('input');
  await expect(input).toBeFocused();
  await input.fill('unique-needle');
  const hit = dialog
    .getByRole('option')
    .filter({ hasText: 'Archived UNIQUE-NEEDLE answer.' });
  await expect(hit).toBeVisible();
  await page.screenshot({ path: '/tmp/qwen-12231-search-history-dialog.png' });
  await hit.click();
  await expect(dialog).toHaveCount(0);
  const historical = page.locator('[data-history-viewport="historical"]');
  await expect(historical).toContainText('Archived UNIQUE-NEEDLE answer.');
  await expect(historical.locator('[class*="flash"]')).toBeVisible();
  await page.screenshot({ path: '/tmp/qwen-12231-search-history-located.png' });
  expect(anchors).toContain('record-2');
  await expect(prompt).toHaveText('Unsaved synthetic draft');
});

// 【補足】テーマ（light/dark）× 言語（英/中）× 幅（1600/1440/390px）の全 12 通りでレイアウトを検証する。
// - 390px（モバイル）では検索ボタンを出さない。
// - 上にスクロールして「最下部へ戻る」ボタンが出た状態でも検索ボタンが表示され、幅 20px 以下・高さ 24px。
// - 1440px 以上ではセッションタイムライン（会話の目次ナビゲーション）内に検索ボタンがあり、
//   タイムラインの目盛り（tick）と水平方向の中心が 1px 未満のずれで揃う。それより狭いとタイムラインは非表示。
// - ダイアログ表示後、検索語を変えて結果件数が変わってもダイアログの高さと位置が変わらない（ガタつき防止）。
//   比較前に getAnimations() の完了を待つのは、開くアニメーション中の座標で比較しないため。
// - ヒット箇所は <mark> 要素で強調され、ダイアログが画面幅からはみ出さない。
// - 該当なしでは「No matching messages」などのステータスを表示し、Escape で閉じると検索ボタンにフォーカスが戻る。
for (const theme of ['light', 'dark']) {
  for (const language of ['en', 'zh-CN']) {
    for (const width of [1600, 1440, 390]) {
      test(`conversation search content and layout ${theme} ${language} ${width} @smoke`, async ({
        page,
        baseURL,
      }) => {
        await page.setViewportSize({
          width,
          height: width === 390 ? 844 : 900,
        });
        await setup(page, baseURL, { theme, language });
        const button = searchButton(page);
        if (width === 390) {
          await expect(button).toBeHidden();
          return;
        }
        const scroll = page.locator('[data-web-shell-message-list]');
        await scroll.hover();
        await page.mouse.wheel(0, -100000);
        const bottom = page.getByRole('button', {
          name: /Scroll to bottom|回到底部/,
          exact: true,
        });
        await expect(bottom).toBeVisible();
        await expect(button).toBeVisible();
        const searchBox = await button.boundingBox();
        const timeline = page.getByRole('navigation', {
          name: /Session timeline|会话时间线/,
        });
        expect(searchBox!.width).toBeLessThanOrEqual(20);
        expect(searchBox!.height).toBe(24);
        if (width >= 1440) {
          await expect(
            timeline.getByRole('button', {
              name: /Search this conversation|搜索当前会话/,
              exact: true,
            }),
          ).toBeVisible();
          const tick = await timeline
            .locator('li button span')
            .first()
            .boundingBox();
          expect(
            Math.abs(
              searchBox!.x + searchBox!.width / 2 - (tick!.x + tick!.width / 2),
            ),
          ).toBeLessThan(1);
        } else {
          await expect(timeline).toBeHidden();
        }
        await page.screenshot({
          path: `/tmp/qwen-12231-entry-${theme}-${language}-${width}.png`,
        });
        await button.click();
        const dialog = page.locator('[data-conversation-search]');
        const input = dialog.locator('input');
        const shell = page.getByRole('dialog', {
          name: /Search this conversation|搜索当前会话/,
          exact: true,
        });
        await shell.evaluate(async (element) => {
          await Promise.all(
            element.getAnimations().map((animation) => animation.finished),
          );
        });
        const initialBox = await shell.boundingBox();
        await input.fill('中文检索');
        await expect(dialog.locator('mark')).toHaveText('中文检索');
        expect((await shell.boundingBox())!.height).toBe(initialBox!.height);
        expect((await shell.boundingBox())!.y).toBe(initialBox!.y);
        await input.fill('sampleNeedle');
        await expect(dialog.locator('mark')).toHaveText('sampleNeedle');
        expect((await shell.boundingBox())!.height).toBe(initialBox!.height);
        await input.fill('NO-SUCH-KEYWORD');
        await expect(dialog.locator('mark')).toHaveCount(0);
        expect((await shell.boundingBox())!.height).toBe(initialBox!.height);
        expect((await shell.boundingBox())!.y).toBe(initialBox!.y);
        await input.fill('sampleNeedle');
        await expect(dialog.locator('mark')).toHaveText('sampleNeedle');
        const box = await dialog.boundingBox();
        expect(box).not.toBeNull();
        expect(box!.x).toBeGreaterThanOrEqual(0);
        expect(box!.x + box!.width).toBeLessThanOrEqual(width);
        await page.screenshot({
          path: `/tmp/qwen-12231-search-${theme}-${language}-${width}.png`,
        });
        await input.fill('nonexistent-synthetic-keyword');
        await expect(dialog.locator('ol > li')).toHaveCount(0);
        await expect(dialog.getByRole('status')).toContainText(
          /No matching messages|没有|未找到/,
        );
        await input.press('Escape');
        await expect(dialog).toHaveCount(0);
        await expect(button).toBeFocused();
      });
    }
  }
}

test('search keyboard and previous/next controls wrap and Enter locates the selected result @smoke', async ({
  page,
  baseURL,
}) => {
  // 【補足】メッセージ 12 件のうち 'Synthetic message' を含むのは 0〜10 番から 3 番（UNIQUE-NEEDLE）を除いた 10 件。
  // 検証内容:
  // - 入力欄は combobox ロールで、aria-expanded / aria-controls（結果リストの id）/ aria-activedescendant
  //   （選択中の結果の id）が正しく設定される。スクリーンリーダーが選択中の結果を読み上げるために必要。
  // - 矢印キーや「前/次の結果」ボタンで選択が先頭⇔末尾を循環（wrap）する。操作中もフォーカスは入力欄に残る。
  // - Enter で選択中の結果へジャンプし、ダイアログが閉じて該当メッセージがハイライトされる。
  // 正規表現 /Synthetic message 1$/ の `$` は、'Synthetic message 10' を誤って一致させないための末尾指定。
  await setup(page, baseURL, { count: 12 });
  await searchButton(page).click();
  const dialog = page.locator('[data-conversation-search]');
  const input = dialog.getByRole('combobox');
  const listbox = dialog.getByRole('listbox');
  await expect(input).toHaveAttribute('aria-expanded', 'true');
  await expect(input).toHaveAttribute(
    'aria-controls',
    (await listbox.getAttribute('id'))!,
  );
  await input.fill('Synthetic message');
  const results = dialog.locator('ol button');
  await expect(results).toHaveCount(10);
  const active = dialog.locator('ol button[aria-current="true"]');
  await expect(active).toContainText('Synthetic message 0');
  await expect(input).toHaveAttribute(
    'aria-activedescendant',
    (await active.getAttribute('id'))!,
  );
  await input.press('ArrowUp');
  await expect(active).toContainText('Synthetic message 10');
  await input.press('ArrowDown');
  await expect(active).toContainText('Synthetic message 0');
  await input.press('ArrowDown');
  await expect(input).toBeFocused();
  await expect(active).toContainText(/Synthetic message 1$/);
  await dialog
    .getByRole('button', { name: 'Previous result', exact: true })
    .click();
  await expect(active).toContainText('Synthetic message 0');
  await dialog
    .getByRole('button', { name: 'Previous result', exact: true })
    .click();
  await expect(active).toContainText('Synthetic message 10');
  await dialog
    .getByRole('button', { name: 'Next result', exact: true })
    .click();
  await expect(active).toContainText('Synthetic message 0');
  await input.press('ArrowDown');
  await expect(input).toBeFocused();
  await expect(active).toContainText(/Synthetic message 1$/);
  const selectedOption = listbox.getByRole('option', { selected: true });
  await expect(selectedOption).toHaveCount(1);
  await expect(selectedOption).toContainText(/Synthetic message 1$/);
  await expect(input).toHaveAttribute(
    'aria-activedescendant',
    (await selectedOption.getAttribute('id'))!,
  );
  await input.press('Enter');
  await expect(dialog).toHaveCount(0);
  await expect(
    page.locator('[data-web-shell-message-list] [class*="flash"]'),
  ).toContainText(/Synthetic message 1$/);
});

test('search stays reachable with the expanded rail and visible timeline', async ({
  page,
  baseURL,
}) => {
  // 【補足】サイドのナビゲーションレール（rail）が展開され、タイムラインも表示される 1280px 幅で、
  // 検索ボタンが他の要素に押し出されずに表示・クリックでき、開いた検索欄にフォーカスが入ることを確認する。
  await page.setViewportSize({ width: 1280, height: 800 });
  await setup(page, baseURL);
  const button = searchButton(page);
  await expect(button).toBeVisible();
  await expect(
    page.getByRole('navigation', { name: /Session timeline/ }),
  ).toBeVisible();
  await button.click();
  await expect(page.locator('[data-conversation-search] input')).toBeFocused();
});
