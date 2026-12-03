import { expect, test, type Page } from '@playwright/test';

// 【補足】このファイルの役割: タッチ端末（モバイル）での入力欄（composer）周辺 UI の E2E テスト。
// ファイル名が *.mobile.spec.ts なので、playwright.config.ts の mobile-webkit / mobile-chromium
// プロジェクト（タッチ操作をエミュレート）でのみ実行される。
// - デーモンには接続せず、e2e/touch-composer-fixture.tsx（ChatEditor 単体を固定データで描画する
//   フィクスチャページ）を ?scenario=... で開いて検証する。
// - 主な検証: 履歴検索とフォーカス、Git/Workspace メニューのレスポンシブ配置と入力保持、
//   入力欄外のボタンへのタップ判定、44px 以上のタップ領域、長いラベルの省略表示（ellipsis）とはみ出し防止。
// - mobile レイアウトは data-mobile-layout 属性（narrow / medium / wide）で幅に応じて切り替わる。

// 【補足】フィクスチャを指定シナリオで開き、入力欄（textarea）が表示されるまで待つ共通ヘルパー。
// scenario 引数は文字列リテラルのユニオン型で、Java の enum のように取りうる値を型で制限している。
async function go(
  page: Page,
  scenario:
    | 'no-add-history'
    | 'no-add-running'
    | 'wide-git'
    | 'interactive-git'
    | 'managed-worktree'
    | 'long-model'
    | 'long-mode',
) {
  await page.goto(`/e2e/touch-composer-fixture.html?scenario=${scenario}`);
  await expect(
    page.locator('textarea[data-web-shell-composer-editor]'),
  ).toBeVisible();
}

// 【補足】「追加（Add）」ボタンが無い構成で、履歴検索中に Shell モードボタンを押しても
// フォーカスが履歴検索欄に残り、下書き（textarea）が変化しないこと。
// 下書き textarea への focusin 回数を window 上のカウンタで数え、一瞬でもフォーカスが移っていない（0 回）ことまで確認する。
// モバイルでは一瞬のフォーカス移動でもソフトウェアキーボードが出入りしてしまうため、厳密に検証している【推測】。
// `window as unknown as {...}` は任意プロパティを付けるための型キャスト（Java のキャストより緩い）。
test('without Add, a Shell click keeps history search focused without changing the draft @smoke', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await go(page, 'no-add-history');
  const textarea = page.locator('textarea[data-web-shell-composer-editor]');
  await textarea.fill('retained draft');
  await page.getByRole('button', { name: 'Input history', exact: true }).tap();
  const search = page.locator('[data-web-shell-composer-history-search]');
  await expect(search).toBeFocused();
  await search.fill('abc');
  await page.evaluate(() => {
    const state = window as unknown as { draftFocusins: number };
    state.draftFocusins = 0;
    document
      .querySelector('textarea[data-web-shell-composer-editor]')!
      .addEventListener('focusin', () => {
        state.draftFocusins += 1;
      });
  });
  await page.getByRole('button', { name: 'Shell mode', exact: true }).click();
  await expect(search).toBeFocused();
  await page.keyboard.type('xyz');
  await expect(search).toHaveValue('abcxyz');
  await expect(textarea).toHaveValue('retained draft');
  expect(
    await page.evaluate(
      () => (window as unknown as { draftFocusins: number }).draftFocusins,
    ),
  ).toBe(0);
});

// 【補足】Git/Workspace メニューを開いたまま画面幅を narrow(390) ⇔ medium(528) に変えても、
// メニューや未確定の入力が失われないことのテスト:
// 1. medium 幅ではブランチ名ラベルが隠れ、ポップオーバー色の CSS 変数がダークテーマ値であること。
// 2. Git チップで 2 番目の選択肢を選び、ブランチ名を入力（未確定）→ 幅を変えても入力値が残る。
// 3. Escape で閉じると未確定入力は破棄され、再度開くと最初の選択肢に戻る。
// 4. Git から Workspace へ直接切り替えると Git が閉じて Workspace メニューだけが開く。
// 5. サブメニュー（New workspace > Start from scratch）も幅変更で閉じず、明示的に閉じると次回はリセットされる。
test('context menus and unconfirmed Git input survive responsive placement @smoke', async ({
  page,
}) => {
  await page.setViewportSize({ width: 528, height: 844 });
  await go(page, 'interactive-git');
  const actions = page.locator('[data-web-shell-mobile-editing-actions]');
  await expect(actions).toHaveAttribute('data-mobile-layout', 'medium');
  await expect(
    actions.locator('[data-web-shell-git-branch-label]'),
  ).toBeHidden();
  expect(
    await page
      .locator('[data-web-shell-root]')
      .evaluate((el) =>
        getComputedStyle(el).getPropertyValue('--popover').trim(),
      ),
  ).toBe('oklch(0.205 0 0)');
  const chip = page.getByTestId('git-mode-chip');
  await chip.tap();
  await page.getByRole('radio').nth(1).tap();
  const branchInput = page.getByTestId('git-mode-branch-input');
  await branchInput.fill('feature/unconfirmed');
  for (const width of [390, 528]) {
    await page.setViewportSize({ width, height: 844 });
    await expect(actions).toHaveAttribute(
      'data-mobile-layout',
      width === 390 ? 'narrow' : 'medium',
    );
    await expect(branchInput).toBeVisible();
    await expect(branchInput).toHaveValue('feature/unconfirmed');
  }
  await page.keyboard.press('Escape');
  await expect(branchInput).toHaveCount(0);
  await chip.tap();
  await expect(page.getByRole('radio').first()).toHaveAttribute(
    'aria-checked',
    'true',
  );
  await expect(branchInput).toHaveCount(0);
  const workspace = page.getByRole('button', {
    name: 'Workspace',
    exact: true,
  });
  await expect(workspace).toHaveAttribute('aria-expanded', 'false');
  // Switching directly from Git to Workspace without Escape must close Git
  // and open Workspace exclusively.
  //
  // 日本語
  // Escape を押さずに Git から Workspace へ直接切り替えた場合、Git を閉じて
  // Workspace だけを開かなければならない。
  await workspace.tap();
  await expect(page.getByRole('radio')).toHaveCount(0);
  await expect(page.getByRole('menu')).toBeVisible();
  for (const width of [390, 528]) {
    await page.setViewportSize({ width, height: 844 });
    await expect(actions).toHaveAttribute(
      'data-mobile-layout',
      width === 390 ? 'narrow' : 'medium',
    );
    await expect(page.getByRole('menu')).toBeVisible();
    await expect(page.getByRole('menuitemradio')).toHaveCount(2);
  }
  await page.getByRole('menuitem', { name: 'New workspace' }).tap();
  const scratchItem = page.getByRole('menuitem', {
    name: 'Start from scratch',
  });
  await expect(scratchItem).toBeVisible();
  for (const width of [390, 528]) {
    await page.setViewportSize({ width, height: 844 });
    await expect(actions).toHaveAttribute(
      'data-mobile-layout',
      width === 390 ? 'narrow' : 'medium',
    );
    await expect(scratchItem).toBeVisible();
  }
  // Explicitly closing Workspace resets the nested submenu on the next open.
  // （日本語）Workspace を明示的に閉じると、次に開いたときに入れ子のサブメニューがリセットされる。
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu')).toHaveCount(0);
  await workspace.tap();
  await expect(page.getByRole('menu')).toBeVisible();
  await expect(scratchItem).toHaveCount(0);
});

// 【補足】狭い幅で入力欄の下に並ぶ Workspace ボタンと Git チップを、上端ぎりぎり（y + 2px）をタップしても
// 1 回目のタップで反応し、入力欄（textarea）にフォーカスが奪われないこと。
// 入力欄の当たり判定がボタンの上端に重なっていると最初のタップを取られてしまう不具合の回帰テスト【推測】。
test('narrow below-composer context buttons receive their first top-edge tap @smoke', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await go(page, 'wide-git');
  const textarea = page.locator('textarea[data-web-shell-composer-editor]');
  await expect(
    page.locator('[data-web-shell-composer-context-row]'),
  ).toBeVisible();
  const surfaceBox = (await page
    .locator('[data-web-shell-composer-surface]')
    .boundingBox())!;
  const surfaceBottom = surfaceBox.y + surfaceBox.height;
  const workspace = page.getByRole('button', {
    name: 'Workspace',
    exact: true,
  });
  const workspaceBox = (await workspace.boundingBox())!;
  expect(workspaceBox.y).toBeGreaterThanOrEqual(surfaceBottom);
  await page.touchscreen.tap(
    workspaceBox.x + workspaceBox.width / 2,
    workspaceBox.y + 2,
  );
  await expect(page.getByRole('menu')).toBeVisible();
  await expect(textarea).not.toBeFocused();
  await page.keyboard.press('Escape');
  const chip = page.getByTestId('git-mode-chip');
  const branchBox = (await chip.boundingBox())!;
  expect(branchBox.y).toBeGreaterThanOrEqual(surfaceBottom);
  await page.touchscreen.tap(
    branchBox.x + branchBox.width / 2,
    branchBox.y + 2,
  );
  await expect(page.getByRole('radio')).toHaveCount(3);
  await expect(textarea).not.toBeFocused();
});

// 【補足】ホスト管理の worktree チップ（ManagedWorktreePopover）が medium 幅でも行内に収まり、
// その開閉用シェブロン（▼アイコン）が他要素に覆われず実際にタップできることを確認する。
// document.elementFromPoint() でシェブロン中心の最前面要素を取り、チップ内の要素か判定している。
test('medium host-managed worktree keeps its chevron inside and usable @smoke', async ({
  page,
}) => {
  await page.setViewportSize({ width: 528, height: 844 });
  await go(page, 'managed-worktree');
  const actions = page.locator('[data-web-shell-mobile-editing-actions]');
  await expect(actions).toHaveAttribute('data-mobile-layout', 'medium');
  const workspaceLabel = actions.locator(
    '[aria-label="Workspace"] [data-slot="select-value"]',
  );
  await expect(workspaceLabel).toContainText('long-workspace-name-');
  const row = actions.locator('[class*="mobileContextRow"]');
  const chip = page.getByTestId('managed-worktree-chip');
  const chevron = chip.locator('span[class*="chevron"]');
  const rowBox = (await row.boundingBox())!;
  const chevronBox = (await chevron.boundingBox())!;
  expect(chevronBox.x + chevronBox.width).toBeLessThanOrEqual(
    rowBox.x + rowBox.width,
  );
  expect(
    await chevron.evaluate((element) => {
      const bounds = element.getBoundingClientRect();
      const hit = document.elementFromPoint(
        bounds.x + bounds.width / 2,
        bounds.y + bounds.height / 2,
      );
      return (
        hit !== null &&
        hit.closest('[data-testid="managed-worktree-chip"]') !== null
      );
    }),
  ).toBe(true);
  await chevron.tap();
  await expect(page.getByRole('radio')).toHaveCount(2);
});

// 【補足】履歴パネルを一度閉じてから再度「Input history」をタップしても、下書き textarea へフォーカスが
// 移らず検索欄にフォーカスされ、前回の検索文字列はクリアされ、下書きは保持されること。
test('without Add, repeat history activation retains history focus and retained draft @smoke', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await go(page, 'no-add-history');
  const textarea = page.locator('textarea[data-web-shell-composer-editor]');
  await textarea.fill('retained draft');
  const history = page.getByRole('button', {
    name: 'Input history',
    exact: true,
  });
  const search = page.locator('[data-web-shell-composer-history-search]');
  await history.tap();
  await expect(search).toBeFocused();
  await search.fill('abc');
  // This fixture pins the composer to the top of the viewport, so the panel
  // has no room above and overlaps the editing row (measured shift 74px).
  // The entry is behind it while open; the panel's own close button is the
  // way out, and the second activation goes through it.
  //
  // 日本語
  // このフィクスチャは入力欄をビューポート上端に固定しているので、パネルは上側に
  // 開く余地がなく、編集行に重なる（実測で 74px ずれる）。開いている間は入口ボタンが
  // パネルの裏に隠れるため、パネル自身の閉じるボタンで抜け出し、2 回目の起動はそこから行う。
  await page
    .locator('[data-web-shell-composer-surface]')
    .getByRole('button', { name: 'close', exact: true })
    .tap();
  await expect(search).toHaveCount(0);
  await page.evaluate(() => {
    const state = window as unknown as { draftFocusins: number };
    state.draftFocusins = 0;
    document
      .querySelector('textarea[data-web-shell-composer-editor]')!
      .addEventListener('focusin', () => {
        state.draftFocusins += 1;
      });
  });
  await history.tap();
  expect(
    await page.evaluate(
      () => (window as unknown as { draftFocusins: number }).draftFocusins,
    ),
  ).toBe(0);
  await expect(search).toBeFocused();
  await page.keyboard.type('xyz');
  await expect(search).toHaveValue('xyz');
  await expect(textarea).toHaveValue('retained draft');
});

// 【補足】幅 240px という極端に狭い画面でも、実行中に表示される Stop と Send ボタンが入力欄の枠内に収まり、
// タップ領域が 44x44px 以上（タッチ UI の推奨最小サイズ）で、ページが横スクロールしないこと。
test('without Add, running stop and send stay inside a 240px composer @smoke', async ({
  page,
}) => {
  await page.setViewportSize({ width: 240, height: 740 });
  await go(page, 'no-add-running');
  const textarea = page.locator('textarea[data-web-shell-composer-editor]');
  await textarea.fill('a retained draft');
  const send = page.getByRole('button', { name: 'Send message', exact: true });
  const stop = page.getByRole('button', { name: 'Stop', exact: true });
  await expect(send).toBeVisible();
  await expect(stop).toBeVisible();
  await expect(stop).toBeEnabled();
  const sendBox = (await send.boundingBox())!;
  const stopBox = (await stop.boundingBox())!;
  const surfaceBox = (await page
    .locator('[data-web-shell-composer-surface]')
    .boundingBox())!;
  for (const box of [sendBox, stopBox]) {
    expect(box.x).toBeGreaterThanOrEqual(surfaceBox.x - 1);
    expect(box.x + box.width).toBeLessThanOrEqual(
      surfaceBox.x + surfaceBox.width + 1,
    );
    expect(box.width).toBeGreaterThanOrEqual(44);
    expect(box.height).toBeGreaterThanOrEqual(44);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(
    240,
  );
});

// 【補足】広い幅（wide レイアウト）では長いワークスペース名は省略表示（scrollWidth > clientWidth）されるが、
// Git ブランチラベルは押し出されずに表示され、Workspace/Git ボタンのタップ領域が 44px 以上あること。
test('wide long-workspace Git control stays visible with real 44px targets @smoke', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await go(page, 'wide-git');
  const actions = page.locator('[data-web-shell-mobile-editing-actions]');
  await expect(actions).toHaveAttribute('data-mobile-layout', 'wide');
  const workspaceLabel = actions.locator(
    '[aria-label="Workspace"] [data-slot="select-value"]',
  );
  await expect(workspaceLabel).toContainText('long-workspace-name-');
  const [clientWidth, scrollWidth] = await workspaceLabel.evaluate((label) => [
    label.clientWidth,
    label.scrollWidth,
  ]);
  expect(scrollWidth).toBeGreaterThan(clientWidth);
  const label = actions.locator('[data-web-shell-git-branch-label]');
  await expect(label).toBeVisible();
  expect((await label.boundingBox())!.width).toBeGreaterThan(0);
  for (const selector of [
    '[aria-label="Workspace"]',
    '[data-web-shell-git-branch]',
  ]) {
    const target = actions.locator(selector).first();
    const box = (await target.boundingBox())!;
    expect(box.width).toBeGreaterThanOrEqual(44);
    expect(box.height).toBeGreaterThanOrEqual(44);
  }
});

// 【補足】非常に長いモデル名/承認モード名のボタンが、折り返したりはみ出したりせず「…」で省略されること。
// 1. ボタンが縮める設定（min-width: 0, flex-shrink: 1）で、ラベルに text-overflow: ellipsis が掛かっている。
// 2. ラベル本来の幅（Range で測定）は 300px 超＝省略が必要な長さである。
// 3. ツールバー先頭部の最大幅を一時的に 180px に絞り、実際に省略されつつ 40px 以上の幅を保ち、
//    ボタン右端が先頭部の中に収まることを測る（測定後は元のスタイルに戻す）。
// 4. ボタンが入力欄の枠内にあり、Send ボタンと縦方向の中心が揃い（±2px）、ページが横スクロールしない。
for (const entry of [
  {
    scenario: 'long-model' as const,
    selector: '[data-web-shell-model-button]',
    expectedText: 'An unnecessarily long model label',
  },
  {
    scenario: 'long-mode' as const,
    selector: '[data-web-shell-mode-button]',
    expectedText: 'An unnecessarily long approval mode label',
  },
]) {
  test(`${entry.scenario} label shrinks with ellipsis without overflowing or wrapping @smoke`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 768, height: 844 });
    await go(page, entry.scenario);
    const button = page.locator(entry.selector);
    const label = button.locator('[class*="toolBtnText"]').first();
    await expect(label).toBeVisible();
    await expect(label).toContainText(entry.expectedText);
    await expect(button).toHaveCSS('min-width', '0px');
    await expect(button).toHaveCSS('flex-shrink', '1');
    await expect(label).toHaveCSS('text-overflow', 'ellipsis');
    const fullTextWidth = await label.evaluate((el) => {
      const range = document.createRange();
      range.selectNodeContents(el);
      return range.getBoundingClientRect().width;
    });
    expect(fullTextWidth).toBeGreaterThan(300);

    // Constrain the leading container inside the hysteresis window before the
    // compact icon fallback takes over, forcing actual label truncation.
    //
    // 日本語
    // コンパクトなアイコン表示への切り替え（fallback）が働く前のヒステリシス幅（hysteresis window）の
    // 範囲内に先頭コンテナを絞り、ラベルが実際に省略される状態を強制的に作る。
    const truncated = await button.evaluate((el) => {
      const leading = el.closest<HTMLElement>(
        '[data-web-shell-toolbar-leading]',
      )!;
      const previous = leading.style.maxWidth;
      leading.style.maxWidth = '180px';
      const span = el.querySelector<HTMLElement>('[class*="toolBtnText"]')!;
      const rect = el.getBoundingClientRect();
      const leadingRect = leading.getBoundingClientRect();
      const result = {
        clientWidth: span.clientWidth,
        scrollWidth: span.scrollWidth,
        buttonRight: rect.right,
        leadingRight: leadingRect.right,
      };
      leading.style.maxWidth = previous;
      return result;
    });
    expect(truncated.scrollWidth).toBeGreaterThan(truncated.clientWidth);
    expect(truncated.clientWidth).toBeGreaterThanOrEqual(40);
    expect(truncated.buttonRight).toBeLessThanOrEqual(
      truncated.leadingRight + 1,
    );

    const buttonBox = (await button.boundingBox())!;
    const sendBox = (await page
      .getByRole('button', { name: 'Send message', exact: true })
      .boundingBox())!;
    const surfaceBox = (await page
      .locator('[data-web-shell-composer-surface]')
      .boundingBox())!;
    expect(buttonBox.x).toBeGreaterThanOrEqual(surfaceBox.x);
    expect(buttonBox.x + buttonBox.width).toBeLessThanOrEqual(
      surfaceBox.x + surfaceBox.width + 1,
    );
    expect(
      Math.abs(
        buttonBox.y + buttonBox.height / 2 - (sendBox.y + sendBox.height / 2),
      ),
    ).toBeLessThanOrEqual(2);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBe(768);
  });
}
