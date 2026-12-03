import {
  expect,
  test,
  type Locator,
  type Page,
  type TestInfo,
} from '@playwright/test';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  turnCompleteEvent,
  userTextEvent,
} from './utils/mockDaemon';

// 【補足】このファイルの役割: アシスタント応答内の Markdown 脚注（footnote, `[^id]` 記法）を
// 「引用プレビュー」として表示する機能の E2E テスト（Playwright）。
// - 本文中で隣り合う脚注参照（`[^1][^ticket]`）を 1 つのトリガーにまとめ（グループ化）、
//   ホバー/クリック/キーボードで開くカードで「前へ / 次へ」とページ送りできること。
// - 通常の脚注一覧（[data-footnotes]）は出さず、カード内にリンク・ドメイン・要約・サムネイル画像を出すこと。
// - ストリーミング途中で脚注定義が後から届いても正しくグループ化されること、狭い画面・タッチ・
//   中国語 UI・Shadow DOM 埋め込みでも動くこと、ホスト（組み込み先）がカード内容を差し替えられること。
// デーモンは ./utils/mockDaemon のモックで、会話イベントを SSE で流して画面を再現する。
//
// 【補足】テスト用の Markdown。段落と表の両方に脚注参照があり、
// 「隣接する参照（グループ化される）」「離れた参照（単独）」「中国語 ID の脚注」「リンク・画像なしの脚注」を含む。
const fixture = `## Citation preview acceptance

Adjacent sources[^1][^ticket] [^1][^说明]. Separated sources[^1], text[^ticket].

| Dimension | Conclusion |
| --- | --- |
| Official news | Current tour information[^1][^ticket][^说明] |
| Public appearances | Single source[^ticket] |

Ordinary explanation[^note].

[^1]: [Macao Government Tourism Office](https://tourism.example.test/event) Official concert details and final show dates. ![Concert poster](/e2e/footnote-concert.png)
[^ticket]: [Official ticket website](https://tickets.example.test/show) Tickets and venue information.
[^说明]: This is a plain note without a link or image.
[^note]: This ordinary footnote also has a preview.
`;

// 【補足】脚注トリガー（本文中の引用ボタン）とプレビューカードを特定する data 属性のセレクター。
const triggerSelector = '[data-web-shell-footnote-trigger]';
const cardSelector = '[data-web-shell-footnote-card]';

// 【補足】共通準備: モックデーモンを入れて fixture の会話を表示し、{ daemon, scenario, errors } を返す。
// options で本文・テーマ・言語・Shadow DOM ハーネス・2 件目のメッセージ・狭い画面・画像読み込み失敗を切り替える。
// errors にはページの例外とコンソールエラーを集め、各テストの最後に「空であること」を確認する
// （画像を意図的に壊す brokenImage 時の画像エラーだけは除外）。
async function openFixture(
  page: Page,
  testInfo: TestInfo,
  options: {
    text?: string;
    theme?: 'light' | 'dark';
    language?: 'en' | 'zh-CN';
    shadow?: boolean;
    secondMessage?: boolean;
    narrow?: boolean;
    brokenImage?: boolean;
  } = {},
) {
  // 【補足】モデル一覧 API は空配列で応答し、このテストに無関係なエラーが出ないようにする。
  await page.route('**/workspace/models', async (route) => {
    if (route.request().method() === 'GET')
      await route.fulfill({ json: { models: [] } });
    else await route.fallback();
  });
  await page.setViewportSize(
    options.narrow
      ? { width: 390, height: 844 }
      : { width: 1365, height: 1100 },
  );
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (
      message.type() === 'error' &&
      !(
        options.brokenImage &&
        message.location().url.includes('/e2e/footnote-concert.png')
      )
    ) {
      errors.push(message.text());
    }
  });
  // 【補足】脚注内のポスター画像は 1x1 の PNG（base64）で返す。brokenImage なら
  // route.abort() で通信失敗にし、サムネイルが消える（崩れない）ことを後のテストで確かめる。
  await page.route('**/e2e/footnote-concert.png', async (route) => {
    if (options.brokenImage) {
      await route.abort('failed');
      return;
    }
    await route.fulfill({
      contentType: 'image/png',
      body: Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6ZQAAAABJRU5ErkJggg==',
        'base64',
      ),
    });
  });
  const scenario = createWebShellDaemonScenario({
    events: [
      userTextEvent('Show citation preview acceptance.', { id: 1 }),
      assistantTextEvent(options.text ?? fixture, { id: 2 }),
      turnCompleteEvent('prompt-footnotes', { id: 3 }),
      // 【補足】secondMessage 指定時は、同じ脚注 ID `[^1]` を持つ 2 件目の応答を追加する。
      // メッセージをまたいで ID が衝突しても、カードの中身が混ざらないかを検証するため。
      ...(options.secondMessage
        ? [
            userTextEvent('Another message with the same note ID.', { id: 4 }),
            assistantTextEvent(
              'Second message source[^1].\n\n[^1]: **Second source** Second definition.',
              { id: 5 },
            ),
            turnCompleteEvent('prompt-footnotes-second', { id: 6 }),
          ]
        : []),
    ],
  });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  // 【補足】shadow 指定時は Shadow DOM 内に web-shell を埋め込むハーネスページを開き、
  // セッションの「More actions」から会話を開く。通常は /session/:id を直接開く。
  if (options.shadow) {
    await page.goto('/e2e/session-overview-shadow-dom.html');
    await page
      .getByRole('button', {
        name: `${scenario.displayName} More actions`,
        exact: true,
      })
      .click();
  } else {
    await page.goto(
      `/session/${encodeURIComponent(scenario.sessionId)}?theme=${options.theme ?? 'dark'}&lang=${options.language ?? 'en'}`,
    );
  }
  const connection = await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({
      sessionId: connection.sessionId,
      replayedCount: scenario.events.length,
    }),
  );
  await expect(page.getByText('Loading...', { exact: true })).toHaveCount(0);
  await expect(
    page.getByRole('heading', { name: 'Citation preview acceptance' }),
  ).toBeVisible();
  return { daemon, scenario, errors };
}

// 【補足】変更前（グループ化プレビュー導入前）の見た目を撮るためだけのテスト。
// 環境変数 FOOTNOTE_BASELINE=1 の時だけ動き、通常の脚注リンク 11 個と脚注一覧 4 件が出て、
// ホバーしてもダイアログが出ないことを確認する（before/after 比較用スクリーンショット）。
test('footnote baseline before grouped previews', async ({
  page,
}, testInfo) => {
  test.skip(
    process.env['FOOTNOTE_BASELINE'] !== '1',
    'Before-change capture only.',
  );
  const { errors } = await openFixture(page, testInfo);
  await expect(page.locator('sup a[href^="#user-content-fn-"]')).toHaveCount(
    11,
  );
  await expect(page.locator('[data-footnotes] li')).toHaveCount(4);
  await page.locator('sup a[href^="#user-content-fn-"]').first().hover();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.screenshot({
    path: testInfo.outputPath('footnotes-before-dark.png'),
    fullPage: true,
    animations: 'disabled',
  });
  expect(errors).toEqual([]);
});

// 【補足】ここからが変更後の機能の受け入れテスト。FOOTNOTE_BASELINE=1 の時はまとめてスキップする。
test.describe('footnote source previews', () => {
  test.skip(
    process.env['FOOTNOTE_BASELINE'] === '1',
    'After-change acceptance only.',
  );

  // 【補足】段落・表の参照がグループ化され、ホバーで開いたカードをページ送りできることを検証する。
  // 期待値の読み方: トリガーは 6 個で、グループの先頭は件数「3」、それ以外（単独参照）は数字なし。
  // 1 ページ目はリンク・ドメイン・要約・画像（naturalWidth > 0 で実際に読み込めたこと）を表示し「前へ」は無効。
  // カードにマウスを移しても閉じない、Escape・外側クリックで閉じる、表内のトリガーでも同じように動く。
  test('groups paragraph and table references and paginates on hover', async ({
    page,
  }, testInfo) => {
    const { errors } = await openFixture(page, testInfo);
    const triggers = page.locator(triggerSelector);
    await expect(triggers).toHaveCount(6);
    await expect(triggers).toHaveText(['3', '', '', '3', '', '']);
    await expect(page.locator('[data-footnotes] li')).toHaveCount(0);
    await expect(
      page.locator('[data-web-shell-turn-sources-trigger]'),
    ).toHaveCount(0);
    await triggers.first().hover();
    const card = page.locator(cardSelector);
    await expect(card).toBeVisible();
    await expect(
      card.getByRole('link', { name: 'Macao Government Tourism Office' }),
    ).toHaveAttribute('href', 'https://tourism.example.test/event');
    await expect(card).toContainText('tourism.example.test');
    await expect(card).toContainText(
      'Official concert details and final show dates.',
    );
    await expect(card.locator('img')).toBeVisible();
    await expect
      .poll(() =>
        card
          .locator('img')
          .evaluate((image) => (image as HTMLImageElement).naturalWidth),
      )
      .toBeGreaterThan(0);
    await expect(
      card.getByRole('button', { name: /Previous/i }),
    ).toBeDisabled();
    // 【補足】トリガーからカードへマウスを移動しても、閉じるまでの猶予時間内に消えないことを確認する。
    await card.hover();
    await page.waitForTimeout(300);
    await expect(card).toBeVisible();
    await page.screenshot({
      path: testInfo.outputPath('footnotes-after-dark.png'),
      fullPage: true,
      animations: 'disabled',
    });
    await card.getByRole('button', { name: /Next/i }).click();
    await expect(card).toContainText('Official ticket website');
    await expect(card).not.toContainText('Macao Government Tourism Office');
    await expect(card.locator('img')).toHaveCount(0);
    await card.getByRole('button', { name: /Next/i }).click();
    await expect(card).toContainText('Footnote 3');
    await expect(card).toContainText(
      'This is a plain note without a link or image.',
    );
    await expect(card.getByRole('button', { name: /Next/i })).toBeDisabled();
    await card.getByRole('button', { name: /Previous/i }).click();
    await expect(card).toContainText('Official ticket website');
    await page.keyboard.press('Escape');
    await expect(card).toHaveCount(0);
    await page.mouse.move(0, 0);
    await triggers.first().hover();
    await expect(card).toContainText('Macao Government Tourism Office');
    await page.mouse.move(0, 0);
    await page
      .getByRole('heading', { name: 'Citation preview acceptance' })
      .click();
    await expect(card).toHaveCount(0);
    const tableTrigger = page
      .getByRole('table')
      .locator(triggerSelector)
      .first();
    await tableTrigger.hover();
    await expect(card).toContainText('Macao Government Tourism Office');
    await card.getByRole('button', { name: /Next/i }).click();
    await expect(card).toContainText('Official ticket website');
    await page.screenshot({
      path: testInfo.outputPath('footnotes-table-page-two.png'),
      fullPage: true,
      animations: 'disabled',
    });
    expect(errors).toEqual([]);
  });

  // 【補足】フォーカスで開く（キーボード操作）こと、単独参照のカードにはページ送りボタンが無いこと、
  // トリガーの DOM id がページ内で重複しないこと、2 件目のメッセージの `[^1]` が
  // 1 件目の定義（Official concert details）と混ざらないことを検証する。
  test('keyboard opening and message citation lists stay isolated', async ({
    page,
  }, testInfo) => {
    const { errors } = await openFixture(page, testInfo, {
      secondMessage: true,
    });
    const triggers = page.locator(triggerSelector);
    await expect(triggers).toHaveCount(7);
    await triggers.first().focus();
    const card = page.locator(cardSelector);
    await expect(card).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(card).toHaveCount(0);
    await triggers.nth(1).click();
    await expect(card).toBeVisible();
    await expect(
      card.getByRole('button', { name: /Next|Previous/i }),
    ).toHaveCount(0);
    await page.keyboard.press('Escape');
    await page.locator('body').click({ position: { x: 1, y: 1 } });
    await expect(card).toHaveCount(0);

    const ids = await triggers.evaluateAll((elements) =>
      elements.map((element) => element.id),
    );
    expect(new Set(ids).size).toBe(ids.length);

    await expect(page.locator('[data-footnotes]')).toHaveCount(0);
    await triggers.last().click();
    await expect(card).toContainText('Second definition.');
    await expect(card).not.toContainText('Official concert details');
    expect(errors).toEqual([]);
  });

  // 【補足】Enter / ArrowDown / Space のどれでカードを開いても、Tab で「次へ」ボタンに到達して操作できること。
  for (const key of ['Enter', 'ArrowDown', 'Space']) {
    test(`keyboard reaches pagination after opening a reference with ${key}`, async ({
      page,
    }, testInfo) => {
      const { errors } = await openFixture(page, testInfo);
      await page.locator(triggerSelector).first().focus();
      const initialCard = page.locator(cardSelector);
      await expect(initialCard).toBeVisible();
      const cardId = await initialCard.getAttribute('id');
      const card = page.locator(`[id="${cardId}"]`);
      await page.keyboard.press(key);
      // The card pulls focus into its content on the next animation frame.
      // Wait for that focus to land before tabbing: a Tab dispatched first
      // moves focus to the adjacent reference trigger, and this card
      // dismisses before its pagination can be reached.
      // 日本語
      // カードは次のアニメーションフレームでフォーカスを自分の中身へ移す。Tab を押す前に
      // そのフォーカス移動を待つこと。先に Tab を送ると、フォーカスが隣の参照トリガーへ移ってしまい、
      // このカードはページ送りボタンに届く前に閉じてしまう。
      // 【補足】その後のループは、カード内のリンク等を Tab で最大 3 回たどって「次へ」ボタンにフォーカスを合わせる。
      await expect(
        card.locator('a[href], button:not(:disabled)').first(),
      ).toBeFocused();
      const next = card.getByRole('button', { name: /Next/i });
      for (
        let attempts = 0;
        attempts < 3 &&
        !(await next.evaluate((element) => element.matches(':focus')));
        attempts++
      ) {
        await page.keyboard.press('Tab');
      }
      await expect(next).toBeFocused();
      await page.keyboard.press('Enter');
      await expect(card).toContainText('Official ticket website');
      expect(errors).toEqual([]);
    });
  }

  // 【補足】ストリーミング中の挙動を検証する。手順:
  // 1. 入力欄から送信し、本文（参照 3 つ、定義はまだ無い）を流す → 定義が無い間は生の `[^...]` 文字列のまま表示。
  // 2. 定義 2 件を流す → 参照がトリガーになり件数「2」。カードを開いて 2 件目を選ぶ。
  // 3. 3 件目の定義を流す → 件数が「3」に増えても、選択中の 2 件目（Second source）が維持される。
  // daemon.sse.split() はイベントを分割送信し、ネットワーク上で細切れに届く状況を再現する【推測】。
  test('streaming definitions create a group and preserve a selected source', async ({
    page,
  }, testInfo) => {
    const { daemon, errors } = await openFixture(page, testInfo);
    const editor = page.locator('[data-web-shell-composer-editor] .cm-content');
    await editor.fill('Stream the next answer.');
    await page.locator('[data-web-shell-composer-submit]').click();
    await expect.poll(() => daemon.promptRequests().length).toBe(1);
    await daemon.sse.split(
      assistantTextEvent(
        'Streaming citations[^source-first][^source-second][^source-third].',
        {
          id: 4,
        },
      ),
    );
    const list = page.locator('[data-web-shell-message-list]');
    await expect(list).toContainText(
      'Streaming citations[^source-first][^source-second][^source-third].',
    );
    await daemon.sse.split(
      assistantTextEvent(
        '\n\n[^source-first]: [First source](https://first.example.test) First summary.\n[^source-second]: [Second source](https://second.example.test) Second summary.',
        { id: 5 },
      ),
    );
    const streamTrigger = page.locator(triggerSelector).last();
    await expect(streamTrigger).toHaveText('2');
    await streamTrigger.hover();
    const card = page.locator(cardSelector);
    await expect(card).toContainText('First source');
    await card.getByRole('button', { name: /Next/i }).click();
    await expect(card).toContainText('Second source');
    await daemon.sse.split(
      assistantTextEvent(
        '\n[^source-third]: [Third source](https://third.example.test) Third summary.',
        { id: 6 },
      ),
    );
    await expect(streamTrigger).toHaveText('3');
    await expect(card).toContainText('Second source');
    await card.getByRole('button', { name: /Next/i }).click();
    await expect(card).toContainText('Third source');
    await daemon.sse.split(turnCompleteEvent('prompt-e2e', { id: 7 }));
    expect(errors).toEqual([]);
  });

  // 【補足】ライトテーマ・幅 390px の画面でカードが画面内に収まること、
  // トリガーのアイコン（CSS mask-image で描く SVG）が実際に読み込める URL であることを検証する。
  // mask の値 `url("...")` から URL 部分を切り出して Image に読ませ、naturalWidth > 0 で確認している。
  test('light and narrow cards stay within the viewport and load the SVG', async ({
    page,
  }, testInfo) => {
    const { errors } = await openFixture(page, testInfo, {
      theme: 'light',
      narrow: true,
    });
    const trigger = page.locator(triggerSelector).first();
    await trigger.click();
    const card = page.locator(cardSelector);
    await expect(card).toBeVisible();
    await expectInsideViewport(page, card);
    const icon = await trigger
      .locator('[aria-hidden="true"]')
      .first()
      .evaluate(async (element) => {
        const mask = getComputedStyle(element).maskImage;
        const image = new Image();
        const width = await new Promise<number>((resolve) => {
          image.onload = () => resolve(image.naturalWidth);
          image.onerror = () => resolve(0);
          image.src = mask.slice(4, -1).replace(/^"|"$/g, '');
        });
        return { mask, width };
      });
    expect(icon.mask).toMatch(/svg|data:image/);
    expect(icon.width).toBeGreaterThan(0);
    await page.screenshot({
      path: testInfo.outputPath('footnotes-after-light-narrow.png'),
      fullPage: true,
      animations: 'disabled',
    });
    expect(errors).toEqual([]);
  });

  // 【補足】タッチ端末（hasTouch/isMobile）用のブラウザコンテキストを別に作り、
  // タップで開く・ページ送りできること、カード内タイトルのタップで出典 URL が新しいウィンドウ（popup）で開くことを検証する。
  // 外部サイト（tickets.example.test）は context.route() で偽ページを返し、実ネットワークには出ない。
  // try/finally で必ずコンテキストを閉じる（Java の try-finally と同じ）。
  test('touch taps open and paginate sources and the title opens its URL', async ({
    browser,
  }, testInfo) => {
    const context = await browser.newContext({
      baseURL: String(testInfo.project.use.baseURL),
      hasTouch: true,
      isMobile: true,
      viewport: { width: 390, height: 844 },
    });
    try {
      await context.route('https://tickets.example.test/**', async (route) => {
        await route.fulfill({
          contentType: 'text/html',
          body: '<h1>Opened official ticket source</h1>',
        });
      });
      const page = await context.newPage();
      const { errors } = await openFixture(page, testInfo, { narrow: true });
      await page.locator(triggerSelector).first().tap();
      const card = page.locator(cardSelector);
      await expect(card).toBeVisible();
      await card.getByRole('button', { name: /Next/i }).tap();
      await expect(card).toContainText('Official ticket website');
      await expectInsideViewport(page, card);
      await page.screenshot({
        path: testInfo.outputPath('footnotes-touch-page-two.png'),
        fullPage: true,
        animations: 'disabled',
      });
      const popupPromise = page.waitForEvent('popup');
      await card.getByRole('link', { name: 'Official ticket website' }).tap();
      const popup = await popupPromise;
      await expect(
        popup.getByRole('heading', { name: 'Opened official ticket source' }),
      ).toBeVisible();
      expect(popup.url()).toBe('https://tickets.example.test/show');
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  // 【補足】UI 言語を zh-CN にした時、トリガー・ダイアログ・前後ボタン・「脚注 N」の見出しが中国語のアクセシブル名になることを検証する。
  test('Chinese language labels cover the trigger, pagination and plain-note title', async ({
    page,
  }, testInfo) => {
    const { errors } = await openFixture(page, testInfo, { language: 'zh-CN' });
    await page
      .getByRole('button', { name: '查看 3 条引用', exact: true })
      .first()
      .hover();
    const card = page.getByRole('dialog', { name: '引用预览', exact: true });
    await expect(card).toBeVisible();
    await expect(
      card.getByRole('button', { name: '上一条引用', exact: true }),
    ).toBeDisabled();
    const next = card.getByRole('button', { name: '下一条引用', exact: true });
    await next.click();
    await expect(card).toContainText('Official ticket website');
    await next.click();
    await expect(card).toContainText('脚注 3');
    await expect(card).toContainText(
      'This is a plain note without a link or image.',
    );
    await expect(next).toBeDisabled();
    await page.screenshot({
      path: testInfo.outputPath('footnotes-chinese-page-three.png'),
      fullPage: true,
      animations: 'disabled',
    });
    expect(errors).toEqual([]);
  });

  // 【補足】リンクの無い長い複数段落の脚注が、途中で切られず全文表示され、
  // 要約エリアが縦スクロール可能（overflow-y: auto、End キーでスクロールする）であることを検証する。
  test('plain multiline notes preserve complete scrollable descriptions', async ({
    page,
  }, testInfo) => {
    const explanation =
      'A complete explanation with additional context. '.repeat(100);
    const { errors } = await openFixture(page, testInfo, {
      text: `## Citation preview acceptance\n\nDetails[^说明].\n\n[^说明]: First paragraph.\n\n    ${explanation}End of the explanation.`,
    });
    const trigger = page.locator(triggerSelector);
    await trigger.click();
    const card = page.locator(cardSelector);
    await expect(card).toContainText('Footnote 1');
    await expect(card.locator('a')).toHaveCount(0);
    const summary = card.locator('[data-web-shell-footnote-summary]');
    await expect(summary).toContainText('First paragraph.');
    await expect(summary).toContainText('End of the explanation.');
    await expect(summary).toHaveCSS('overflow-y', 'auto');
    expect(
      await summary.evaluate(
        (element) => element.scrollHeight > element.clientHeight,
      ),
    ).toBe(true);
    await summary.focus();
    await page.keyboard.press('End');
    await expect
      .poll(() => summary.evaluate((element) => element.scrollTop))
      .toBeGreaterThan(0);
    await expectInsideViewport(page, card);
    expect(errors).toEqual([]);
  });

  // 【補足】サムネイル画像の読み込みに失敗したら img を消して要約だけ表示すること、
  // またプレビュー表示のために出典サイト（tourism/tickets.example.test）へ一切アクセスしないこと
  // （OGP 等のメタデータ取得をしない = プライバシー・外部通信の抑制）を検証する。
  test('failed thumbnails collapse and previewing sources does not fetch website metadata', async ({
    page,
  }, testInfo) => {
    const sourceRequests: string[] = [];
    page.on('request', (request) => {
      if (/https:\/\/(tourism|tickets)\.example\.test/.test(request.url()))
        sourceRequests.push(request.url());
    });
    const { errors } = await openFixture(page, testInfo, { brokenImage: true });
    await page.locator(triggerSelector).first().hover();
    const card = page.locator(cardSelector);
    await expect(card).toBeVisible();
    await expect(card.locator('img')).toHaveCount(0);
    await expect(card).toContainText(
      'Official concert details and final show dates.',
    );
    await card.getByRole('button', { name: /Next/i }).click();
    await expect(card).toContainText('Official ticket website');
    expect(sourceRequests).toEqual([]);
    expect(errors).toEqual([]);
  });

  // 【補足】Shadow DOM に埋め込まれた web-shell でも、カードが Shadow ルート内の
  // ポータルルート（[data-web-shell-portal-root]）に描画されること（＝テーマ・スコープ付き CSS が効く）を検証する。
  // ビルド済み成果物の検証時（FOOTNOTE_BUILT=1）は、ソース専用のハーネスが無いのでスキップ。
  test('shadow DOM basic-table previews use the shell portal', async ({
    page,
  }, testInfo) => {
    test.skip(
      process.env['FOOTNOTE_BUILT'] === '1',
      'The source-only shadow harness is not a production entrypoint.',
    );
    const { errors } = await openFixture(page, testInfo, { shadow: true });
    await page.getByRole('table').locator(triggerSelector).first().hover();
    const card = page.locator(cardSelector);
    await expect(card).toBeVisible();
    expect(
      await card.evaluate(
        (element) => element.getRootNode() instanceof ShadowRoot,
      ),
    ).toBe(true);
    expect(
      await card.evaluate((element) =>
        Boolean(element.closest('[data-web-shell-portal-root]')),
      ),
    ).toBe(true);
    await card.getByRole('button', { name: /Next/i }).click();
    await expect(card).toContainText('Official ticket website');
    await page.keyboard.press('Escape');
    await expect(card).toHaveCount(0);
    expect(errors).toEqual([]);
  });
});

// 【補足】要素の外接矩形が画面内（左右 10px の余白を含む）に収まっているかを確認するヘルパー。`!` は TypeScript の非 null アサーション。
async function expectInsideViewport(page: Page, locator: Locator) {
  const bounds = await locator.boundingBox();
  const viewport = page.viewportSize();
  expect(bounds).not.toBeNull();
  expect(viewport).not.toBeNull();
  expect(bounds!.x).toBeGreaterThanOrEqual(10);
  expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(viewport!.width - 10);
  expect(bounds!.y).toBeGreaterThanOrEqual(0);
  expect(bounds!.y + bounds!.height).toBeLessThanOrEqual(viewport!.height);
}

// 【補足】組み込み先（ホスト）のデモページ footnote-citation-demo.html を使い、次を検証する:
// 1. 脚注トリガーとターン下部の「N 个来源」（出典一覧）ボタンが表示され、通常の脚注一覧は出ない。
// 2. フッターのアイコン寸法・縦位置が、隣の「コピー」アイコンとピクセル単位で揃っている
//    （SVG をキャンバスに描いて不透明ピクセルの範囲・重心を測る）。
// 3. カード内の出典リンクをクリックすると、ホスト側の処理（ロケーター）に委譲されてホストのパネルが開く。
// 4. 出典一覧にはこのターンの出典だけ（前のターンの資料は含まない）4 件が出る。
test('source locator demo delegates the card link to its host panel', async ({
  page,
}, testInfo) => {
  test.skip(
    process.env['FOOTNOTE_BUILT'] === '1',
    'The interactive host demo is a source-only development entrypoint.',
  );
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.goto('/e2e/footnote-citation-demo.html');

  await expect(
    page.getByRole('heading', { name: '订单主题分析' }),
  ).toBeVisible();
  const triggers = page.locator(triggerSelector);
  await expect(triggers).toHaveCount(2);
  await expect(triggers.first()).toHaveText('2');
  await expect(triggers.nth(1)).toHaveText('');
  const footerSelectorForDemo = '[data-web-shell-turn-sources-trigger]';
  const footerTrigger = page.locator(footerSelectorForDemo);
  await expect(footerTrigger).toHaveText('4 个来源');
  const assistantFooter = footerTrigger.locator('..');
  await expect(assistantFooter).toHaveCSS('opacity', '1');
  await expect(page.locator('[data-footnotes]')).toHaveCount(0);
  const footerMetrics = await footerTrigger.evaluate((element) => {
    const footer = element.parentElement!;
    const citationIcon = element.querySelector<HTMLElement>(
      '[aria-hidden="true"]',
    )!;
    const copyIcon = footer.querySelector<SVGElement>(
      'button[aria-label="复制内容"] svg',
    )!;
    const time = footer.querySelector<HTMLElement>(
      ':scope > span[aria-hidden="true"]',
    )!;
    const center = (target: Element) => {
      const rect = target.getBoundingClientRect();
      return rect.top + rect.height / 2;
    };
    return {
      citationFontSize: getComputedStyle(element).fontSize,
      citationIconWidth: citationIcon.getBoundingClientRect().width,
      copyIconWidth: copyIcon.getBoundingClientRect().width,
      iconCenterOffset: center(citationIcon) - center(copyIcon),
      textCenterDelta: Math.abs(center(element) - center(time)),
      timeFontSize: getComputedStyle(time).fontSize,
    };
  });
  expect(footerMetrics).toMatchObject({
    citationFontSize: '11px',
    citationIconWidth: 14,
    copyIconWidth: 16,
    timeFontSize: '11px',
  });
  expect(footerMetrics.iconCenterOffset).toBe(0);
  expect(footerMetrics.textCenterDelta).toBeLessThan(0.1);
  // 【補足】ブラウザ内で 2 つのアイコン（コピー: インライン SVG、引用: mask-image の SVG）を
  // 512x512 のキャンバスへラスタライズし、アルファ値 16 以上のピクセルの外接矩形と縦方向の重心を
  // 実寸に換算して返す。幅・高さ・中心・重心の差が 0.5px/0.4px 未満なら「見た目が揃っている」と判定する。
  const painted = await assistantFooter.evaluate(async (footer) => {
    const copy = footer.querySelector<SVGElement>(
      'button[aria-label="复制内容"] svg',
    )!;
    const citation = footer.querySelector<HTMLElement>(
      '[data-web-shell-turn-sources-trigger] > span',
    )!;
    const mask = getComputedStyle(citation).maskImage;
    const maskUrl = mask.slice(4, -1).replace(/^"|"$/g, '');
    const measure = async (markup: string, element: Element) => {
      const svg = new DOMParser().parseFromString(
        markup,
        'image/svg+xml',
      ).documentElement;
      const size = 512;
      svg.setAttribute('width', String(size));
      svg.setAttribute('height', String(size));
      const url = URL.createObjectURL(
        new Blob([new XMLSerializer().serializeToString(svg)], {
          type: 'image/svg+xml',
        }),
      );
      try {
        const image = new Image();
        await new Promise<void>((resolve, reject) => {
          image.onload = () => resolve();
          image.onerror = () =>
            reject(new Error('Cannot rasterize footer icon'));
          image.src = url;
        });
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = size;
        const context = canvas.getContext('2d')!;
        context.drawImage(image, 0, 0, size, size);
        const pixels = context.getImageData(0, 0, size, size).data;
        let minX = size,
          minY = size,
          maxX = -1,
          maxY = -1,
          alpha = 0,
          momentY = 0;
        for (let y = 0; y < size; y++) {
          for (let x = 0; x < size; x++) {
            const opacity = pixels[(y * size + x) * 4 + 3];
            if (opacity >= 16) {
              minX = Math.min(minX, x);
              minY = Math.min(minY, y);
              maxX = Math.max(maxX, x);
              maxY = Math.max(maxY, y);
            }
            alpha += opacity;
            momentY += (y + 0.5) * opacity;
          }
        }
        const rect = element.getBoundingClientRect();
        return {
          width: ((maxX - minX + 1) / size) * rect.width,
          height: ((maxY - minY + 1) / size) * rect.height,
          centerY: rect.y + ((minY + maxY + 1) / 2 / size) * rect.height,
          centroidY: rect.y + (momentY / alpha / size) * rect.height,
        };
      } finally {
        URL.revokeObjectURL(url);
      }
    };
    return {
      copy: await measure(new XMLSerializer().serializeToString(copy), copy),
      citation: await measure(await (await fetch(maskUrl)).text(), citation),
    };
  });
  expect(painted.copy.width).toBeGreaterThan(0);
  expect(painted.citation.width).toBeGreaterThan(0);
  expect(Math.abs(painted.citation.width - painted.copy.width)).toBeLessThan(
    0.5,
  );
  expect(Math.abs(painted.citation.height - painted.copy.height)).toBeLessThan(
    0.5,
  );
  expect(
    Math.abs(painted.citation.centerY - painted.copy.centerY),
  ).toBeLessThan(0.4);
  expect(
    Math.abs(painted.citation.centroidY - painted.copy.centroidY),
  ).toBeLessThan(0.4);

  // 【補足】本文中のトリガーのアイコンが縦中央揃え（vertical-align: middle）であることを確認する。
  const inlineMetrics = await triggers.nth(1).evaluate((element) => {
    const icon = element.querySelector<HTMLElement>('[aria-hidden="true"]')!;
    const triggerRect = element.getBoundingClientRect();
    const iconRect = icon.getBoundingClientRect();
    return {
      centerDelta: Math.abs(
        triggerRect.top +
          triggerRect.height / 2 -
          (iconRect.top + iconRect.height / 2),
      ),
      verticalAlign: getComputedStyle(element).verticalAlign,
    };
  });
  expect(inlineMetrics).toEqual({ centerDelta: 0, verticalAlign: 'middle' });
  // 【補足】3 種類のアイコンがそれぞれ別の SVG で、すべて読み込めることを確認する。
  const iconResources = await page
    .locator(`${triggerSelector} > span, ${footerSelectorForDemo} > span`)
    .evaluateAll(async (elements) =>
      Promise.all(
        elements.map(async (element) => {
          const mask = getComputedStyle(element).maskImage;
          const image = new Image();
          const width = await new Promise<number>((resolve) => {
            image.onload = () => resolve(image.naturalWidth);
            image.onerror = () => resolve(0);
            image.src = mask.slice(4, -1).replace(/^"|"$/g, '');
          });
          return { mask, width };
        }),
      ),
    );
  expect(iconResources).toHaveLength(3);
  expect(new Set(iconResources.map((icon) => icon.mask)).size).toBe(3);
  expect(iconResources.every((icon) => icon.width > 0)).toBe(true);
  await page.screenshot({
    path: testInfo.outputPath('source-footnote-host-demo-idle.png'),
    fullPage: true,
    animations: 'disabled',
  });

  await triggers.first().click();
  const card = page.locator(cardSelector);
  const sourceLink = card.getByRole('button', { name: '订单业务定义' });
  await expect(sourceLink).toHaveAttribute('href', '#');
  await sourceLink.click();
  const hostPanel = page.locator('[data-demo-source-panel]');
  await expect(hostPanel).toBeVisible();
  await expect(hostPanel).toContainText('OpenCode 已接管 locator');
  await expect(hostPanel).toContainText('semantic');
  await expect(hostPanel).toContainText('instance-a');
  await expect(hostPanel).toContainText('kb:order');
  await page.keyboard.press('Escape');
  await expect(card).toHaveCount(0);
  await footerTrigger.hover();
  await expect(assistantFooter).toHaveCSS('opacity', '1');
  const sources = page.locator('[data-web-shell-turn-sources]');
  await expect(sources).toBeVisible();
  await expect(sources).toContainText('订单样例.csv');
  await expect(sources).not.toContainText('上一轮背景资料.pdf');
  await expect(sources.locator('li')).toHaveCount(4);

  await page.screenshot({
    path: testInfo.outputPath('source-footnote-host-demo.png'),
    fullPage: true,
    animations: 'disabled',
  });
});

// 【補足】ホストがカードの中身を独自コンポーネントで差し替える「カスタムページスロット」（?preview=custom）の検証。
// - 差し替えたコンテンツが同じマウントのまま（data-mount-id 不変）ページ送りされ、data-index が変わる。
// - ホスト側のリンク（href="#"）がホストのパネルに委譲される。外部リンクは通常の href のまま。
// - 狭い画面でも Enter で開くとカード内にフォーカスが入り、画面内に収まりスクロール可能。
// - 「使用宿主卡片」を外すと既定のカード表示（要約エリア）に戻る。
test('source locator demo custom page slot keeps grouping, pagination and host links', async ({
  page,
}, testInfo) => {
  test.skip(
    process.env['FOOTNOTE_BUILT'] === '1',
    'Production app does not include the host demo; use the built-library demo fixture.',
  );
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.setViewportSize({ width: 1100, height: 760 });
  await page.goto('/e2e/footnote-citation-demo.html?preview=custom');
  const triggers = page.locator(triggerSelector);
  await expect(triggers).toHaveText(['2', '']);
  await expect(page.locator('[data-demo-preview-content]')).toHaveCount(0);
  await triggers.first().hover();
  const card = page.locator(cardSelector);
  const content = card.locator('[data-demo-preview-content]');
  await expect(content).toBeVisible();
  expect(
    Number(await content.getAttribute('data-mount-width')),
  ).toBeGreaterThan(0);
  await expect(content).toHaveAttribute('data-ids', 'a,b');
  await expect(content).toHaveAttribute('data-index', '0');
  const mountId = await content.getAttribute('data-mount-id');
  await content.getByRole('button', { name: '查看脚注原文' }).click();
  await expect(content.locator('pre')).toContainText('[^a]:');
  await card.getByRole('button', { name: '下一条引用' }).click();
  await expect(content).toHaveAttribute('data-mount-id', mountId!);
  await expect(content).toHaveAttribute('data-index', '1');
  await expect(content.locator('pre')).toContainText('[^b]:');
  await expect(card).toContainText('2 / 2');
  await page.mouse.move(0, 0);
  await page.waitForTimeout(300);
  await expect(card).toBeVisible();
  const source = content.getByRole('button', { name: '订单规范原文' });
  await expect(source).toHaveAttribute('href', '#');
  await source.click();
  await expect(page.locator('[data-demo-source-panel]')).toContainText(
    'file-order',
  );
  await expect(page.locator('[data-demo-source-panel]')).toContainText(
    'markdown:block:7',
  );
  await page.keyboard.press('Escape');
  await expect(content).toHaveCount(0);
  await page.getByRole('button', { name: '关闭面板' }).click();
  await triggers.nth(1).click();
  await expect(content).toHaveAttribute('data-ids', 'c');
  await expect(
    content.getByRole('link', { name: '资源组规格说明' }),
  ).toHaveAttribute('href', 'https://example.com/resource-groups');
  await page.keyboard.press('Escape');
  await expect(card).toHaveCount(0);
  await page.locator('[data-web-shell-turn-sources-trigger]').hover();
  const sourceList = page.locator('[data-web-shell-turn-sources]');
  await expect(sourceList).toBeVisible();
  await expect(sourceList.locator('li')).toHaveCount(4);
  await expect(page.locator('[data-demo-preview-content]')).toHaveCount(0);
  await page.screenshot({
    path: testInfo.outputPath('host-footnote-preview-content.png'),
    fullPage: true,
    animations: 'disabled',
  });
  await page.keyboard.press('Escape');
  await page.mouse.move(0, 0);
  await page.locator('body').click({ position: { x: 1, y: 1 } });
  await expect(sourceList).toHaveCount(0);
  await page.setViewportSize({ width: 390, height: 844 });
  await triggers.first().focus();
  await page.keyboard.press('Enter');
  await expect(
    content.getByRole('button', { name: '订单业务定义' }),
  ).toBeFocused();
  await expectInsideViewport(page, card);
  await expect(content.locator('..')).toHaveCSS('overflow-y', 'auto');
  await page.keyboard.press('Escape');
  await expect(card).toHaveCount(0);
  await page.getByRole('checkbox', { name: '使用宿主卡片' }).uncheck();
  await triggers.first().click();
  await expect(card.locator('[data-demo-preview-content]')).toHaveCount(0);
  await expect(card.locator('[data-web-shell-footnote-summary]')).toBeVisible();
  expect(errors).toEqual([]);
});
