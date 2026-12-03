import { expect, test, type Page } from '@playwright/test';

// 【補足】このファイルの役割: モデル選択ピッカーへ「ホストアプリ独自のコンテンツ」（ヘッダー、各行のバッジや
// 説明オーバーレイ）を差し込む拡張機能（WebShellModelPickerOptions）の Playwright E2E テスト。
// model-picker-content-demo.html（model-picker-content-demo.tsx）を開き、左右 2 つのコンポーザーで
// ピッカーを操作する。デモは差し込みコンテンツのマウント/破棄/操作回数を #demo-stats に JSON で書き出すので、
// テストはそれを読んで「開いたら mount、閉じたら dispose が同数呼ばれる（メモリリークしない）」などを検証する。
// デーモンには接続しない（ハーネス単体で完結する）。

// 【補足】デモ側と同じ架空モデル ID。gamma は「利用不可モデル」として扱われる。
const alpha = 'model-alpha(openai)';
const beta = 'model-beta(anthropic)';
const gamma = 'model-gamma(openai)';

// 【補足】デモページを開き、左コンポーザーが表示されるまで待つ。query でデモの構成（reasoning, shadow, touch 等）を切り替える。
async function openDemo(page: Page, query = '') {
  await page.goto(`/e2e/model-picker-content-demo.html${query}`);
  await expect(page.locator('[data-demo-composer="left"]')).toBeVisible();
}

// 【補足】指定ペインのモデルボタンを押してピッカーを開き、ホストのヘッダーが表示されるまで待つ。
// 表示形態で分岐する:
// - 狭い画面ではシート（model sheet）になる → サブメニュー（モデル一覧）があれば開く
// - reasoning=true のポップオーバーでは、トップ階層は推論強度の選択でヘッダーが無い → サブメニューを開くとヘッダーが出る
async function openPicker(page: Page, pane = 'left', reasoning = false) {
  await page
    .locator(`[data-demo-composer="${pane}"] [data-web-shell-model-button]`)
    .click();
  if (await page.locator('[data-web-shell-model-sheet]').isVisible()) {
    const submenuTrigger = page.locator(
      '[data-web-shell-model-submenu-trigger]',
    );
    if (await submenuTrigger.count()) await submenuTrigger.click();
  } else if (reasoning) {
    await expect(page.locator('[data-demo-header]')).toHaveCount(0);
    await page.locator('[data-web-shell-model-submenu-trigger]').click();
    await expect(
      page.locator('[data-web-shell-model-submenu] [data-demo-header]'),
    ).toBeVisible();
  }
  await expect(page.locator(`[data-demo-header="${pane}"]`)).toBeVisible();
}

// 【補足】開いているポップオーバーまたはシート内の、指定モデル ID の行を探すロケーター（カンマ区切りで両方を OR 指定）。
function row(page: Page, id: string) {
  return page.locator(
    `[data-web-shell-toolbar-popover][data-state="open"] [data-model-id="${id}"], [data-web-shell-model-sheet] [data-model-id="${id}"]`,
  );
}

// 【補足】デモが #demo-stats に書き出す集計（マウント数・破棄数・オーバーレイ操作数・左右の選択回数）を読む。
// `as { ... }` は型アサーション（キャスト）で、JSON.parse の戻り値（any）に型を与えている。
async function stats(page: Page) {
  return JSON.parse(
    (await page.locator('#demo-stats').textContent()) || '{}',
  ) as {
    mounts: number;
    disposes: number;
    actions: number;
    leftSelections: number;
    rightSelections: number;
  };
}

// 【補足】ホストのヘッダー・行コンテンツが描画され、各コンポーザーの「現在のモデル」・ワークスペース・composerId が
// 正しくヘッダーに渡ることを検証する。さらに:
// 1. 現在モデルが外部から変わったとき（CustomEvent で通知）、再マウントせず（mounts 数不変）属性だけ更新される
// 2. 行のホバーでは現在モデルは変わらない
// 3. 右ペインで開くと別の composerId・別ワークスペースになり、そこでの選択は右だけに数えられる
test('mounts host content and follows each composer current model', async ({
  page,
}) => {
  await openDemo(page);
  await openPicker(page);
  const leftHeader = page.locator('[data-demo-header="left"]');
  await expect(leftHeader).toHaveAttribute('data-current-model', alpha);
  await expect(leftHeader).toHaveAttribute(
    'data-workspace-cwd',
    '/example/left',
  );
  const leftComposerId = await leftHeader.getAttribute('data-composer-id');
  await expect(row(page, alpha)).toContainText('Example Alpha');
  await expect(row(page, alpha)).toContainText('Special rate');
  await expect(row(page, alpha)).toContainText('0.5×');
  await expect(row(page, gamma)).toHaveAttribute('aria-disabled', 'true');
  const mounted = (await stats(page)).mounts;

  await page.evaluate((modelId) => {
    window.dispatchEvent(
      new CustomEvent('model-picker-current-model', {
        detail: { pane: 'left', modelId },
      }),
    );
  }, beta);
  await expect(leftHeader).toHaveAttribute('data-current-model', beta);
  expect((await stats(page)).mounts).toBe(mounted);
  await row(page, alpha).hover();
  await expect(leftHeader).toHaveAttribute('data-current-model', beta);
  await page.getByTestId('outside').click();
  await openPicker(page, 'right');
  const rightHeader = page.locator('[data-demo-header="right"]');
  await expect(rightHeader).toHaveAttribute('data-current-model', beta);
  await expect(rightHeader).toHaveAttribute(
    'data-workspace-cwd',
    '/example/right',
  );
  expect(await rightHeader.getAttribute('data-composer-id')).not.toBe(
    leftComposerId,
  );
  await row(page, alpha).click();
  expect((await stats(page)).rightSelections).toBe(1);
  expect((await stats(page)).leftSelections).toBe(0);
});

// 【補足】行にフォーカスすると出るホスト製オーバーレイ（説明カード）内のボタンを押しても、ピッカーが閉じたり
// モデルが選択されたりしないこと、Escape でオーバーレイだけ閉じること、外側クリックで全コンテンツが破棄され
// mounts と disposes が一致することを、通常 / reasoning あり / Shadow DOM + light テーマの 3 構成で検証する。
// shadow=1 では、オーバーレイが Shadow DOM 内に描画されること（getRootNode() が ShadowRoot）も確認する。
for (const query of ['', '?reasoning=1', '?reasoning=1&shadow=1&theme=light']) {
  test(`keeps host overlay actions inside the picker ${query}`, async ({
    page,
  }, testInfo) => {
    await openDemo(page, query);
    await openPicker(page, 'left', query.includes('reasoning=1'));
    await row(page, alpha).focus();
    const overlay = page.locator(
      `[data-demo-overlay="${alpha}"][data-demo-pane="left"]`,
    );
    await expect(overlay).toBeVisible();
    await overlay.getByRole('button', { name: 'Read model details' }).click();
    await expect(page.locator('[data-demo-header="left"]')).toBeVisible();
    expect((await stats(page)).actions).toBe(1);
    expect((await stats(page)).leftSelections).toBe(0);
    await page.screenshot({ path: testInfo.outputPath('host-overlay.png') });
    if (query.includes('shadow=1')) {
      expect(
        await overlay.evaluate(
          (element) => element.getRootNode() instanceof ShadowRoot,
        ),
      ).toBe(true);
      await expect(page.locator('[data-demo-header="left"]')).toHaveAttribute(
        'data-theme',
        'light',
      );
    }
    await overlay
      .getByRole('button', { name: 'Read model details' })
      .press('Escape');
    await expect(overlay).toBeHidden();
    await expect(page.locator('[data-demo-header="left"]')).toBeVisible();
    await page.getByTestId('outside').click();
    await expect(overlay).toHaveCount(0);
    await expect(page.locator('[data-demo-header="left"]')).toHaveCount(0);
    const final = await stats(page);
    expect(final.disposes).toBe(final.mounts);
  });
}

// 【補足】検索で行が絞り込まれて非表示になった行のコンテンツは破棄され、検索解除で再マウントされること、
// ピッカーを閉じると全て破棄され、開き直すと新しくマウントされることを検証する（使い回してリークしない）。
test('disposes filtered rows and mounts fresh content on reopening', async ({
  page,
}) => {
  await openDemo(page);
  await openPicker(page);
  const before = await stats(page);
  await page.getByRole('searchbox').fill('Beta');
  await expect(row(page, alpha)).toHaveCount(0);
  await expect(row(page, beta)).toContainText('Example Beta');
  await expect(page.locator(`[data-demo-overlay="${alpha}"]`)).toHaveCount(0);
  expect((await stats(page)).disposes).toBeGreaterThan(before.disposes);
  await page.getByRole('searchbox').fill('');
  await expect(row(page, alpha)).toContainText('Example Alpha');
  expect((await stats(page)).mounts).toBeGreaterThan(before.mounts);
  await page.getByTestId('outside').click();
  await expect(page.locator('[data-demo-header]')).toHaveCount(0);
  const closed = await stats(page);
  expect(closed.disposes).toBe(closed.mounts);
  await openPicker(page);
  expect((await stats(page)).mounts).toBeGreaterThan(closed.mounts);
});

// 【補足】ホストのマウント関数が「辞退（undefined を返す）」または「例外を投げる」場合でも、利用不可モデルの
// 既定表示（モデル名と理由のツールチップ）に戻ること、無理にクリックしても選択されないことを検証する。
// click({ force: true }) は Playwright の操作可能性チェックを飛ばして強制クリックするオプション。
for (const failure of ['decline', 'throw']) {
  test(`restores unavailable-model content and explanation after ${failure}`, async ({
    page,
  }) => {
    await openDemo(page, `?failure=${failure}`);
    await openPicker(page);
    const disabled = row(page, gamma);
    await expect(disabled).toContainText('Example Gamma');
    await expect(disabled.locator('[data-demo-model]')).toHaveCount(0);
    await disabled.focus();
    await expect(
      page.locator('[data-web-shell-unavailable-model-tooltip]'),
    ).toContainText('This model is unavailable in the current demo plan.');
    await disabled.click({ force: true });
    expect((await stats(page)).leftSelections).toBe(0);
    await expect(page.locator('[data-demo-header="left"]')).toBeVisible();
  });
}

// 【補足】幅 506px の小さなウィンドウで、モデル一覧がパネル内でスクロールできることを 4 条件で検証する。
// direct=true は reasoning 無し（シートに直接一覧が出る）、false はサブメニュー経由のシート内リスト。
// tallHeader は背の高いホストヘッダー。panel 自体はスクロール量 0（外側コンテナがスクロールする）で、
// 最後の行（gamma）までスクロールすれば完全に見え、検索欄は見えたまま、ヘッダーは画面外に流れることを確認する。
for (const { height, tallHeader, direct } of [
  { height: 813 },
  { height: 420 },
  { height: 420, tallHeader: true },
  { height: 420, tallHeader: true, direct: true },
]) {
  test(`scrolls inside the 506 × ${height} model ${direct ? 'sheet' : 'card'}${tallHeader ? ' with a tall host header' : ''}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 506, height });
    await openDemo(
      page,
      `?reasoning=${direct ? '0' : '1'}&manyModels=1${tallHeader ? '&tallHeader=1' : ''}`,
    );
    await openPicker(page);

    const panel = page.locator(
      direct
        ? '[data-web-shell-model-sheet] > [data-vaul-no-drag]'
        : '[data-web-shell-model-sheet-list]',
    );
    const last = row(page, gamma);
    await expect(row(page, beta)).toHaveAccessibleDescription(
      'Special rate of 0.5×.',
    );
    expect(
      await panel.evaluate(
        (element) => element.scrollHeight - element.clientHeight,
      ),
    ).toBe(0);
    await expect(last).not.toBeInViewport();
    await last.scrollIntoViewIfNeeded();
    await expect(last).toBeInViewport({ ratio: 1 });
    await expect(panel.getByRole('searchbox')).toBeInViewport({ ratio: 1 });
    await expect(panel.locator('[data-demo-header]')).not.toBeInViewport();
  });
}

// 【補足】test.use() でこの describe 内のテストだけタッチ端末（hasTouch / isMobile）の設定にする。
// 背の低い画面でもモデル検索欄が最小タップサイズ 44px 以上を保つことを検証する。
test.describe('short touch viewport', () => {
  test.use({
    hasTouch: true,
    isMobile: true,
    viewport: { width: 506, height: 420 },
  });

  test('keeps the model search touch target at least 44 px', async ({
    page,
  }) => {
    await openDemo(page, '?reasoning=1&manyModels=1');
    await openPicker(page);

    expect(
      (await page.getByRole('searchbox').boundingBox())!.height,
    ).toBeGreaterThanOrEqual(44);
  });
});

// 【補足】touch=1 のデモでは、ホストが行のタップを横取りして（選択させずに）説明オーバーレイを開く。
// タップでモデルが選択されず、オーバーレイのボタン操作が actions として数えられることを検証する。
// browser.newContext() でタッチ端末用の独立したブラウザコンテキストを作り、最後に close() で片付ける。
test('lets a touch host consume a row click before selection', async ({
  browser,
  baseURL,
}) => {
  const context = await browser.newContext({
    baseURL,
    hasTouch: true,
    isMobile: true,
    viewport: { width: 390, height: 844 },
  });
  const page = await context.newPage();
  await openDemo(page, '?touch=1');
  await openPicker(page);
  await row(page, alpha).tap();
  const overlay = page.locator(`[data-demo-overlay="${alpha}"]`);
  await expect(overlay).toBeVisible();
  await expect(page.locator('[data-demo-header="left"]')).toBeVisible();
  expect((await stats(page)).leftSelections).toBe(0);
  // The modal sheet hides host overlays from the accessibility tree; this
  // touch case intentionally verifies their pointer interaction only.
  // 日本語訳: モーダルのシートはホストのオーバーレイをアクセシビリティツリーから隠す。このタッチのケースでは、
  // 意図的にポインター操作（タップ）だけを検証している（そのため getByRole ではなく locator('button') を使う）。
  await overlay.locator('button').tap();
  await expect.poll(async () => (await stats(page)).actions).toBe(1);
  expect((await stats(page)).leftSelections).toBe(0);
  await expect(page.locator('[data-demo-header="left"]')).toBeVisible();
  await context.close();
});
