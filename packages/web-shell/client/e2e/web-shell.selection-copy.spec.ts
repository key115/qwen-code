import { expect, test, type Locator, type Page } from '@playwright/test';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  turnCompleteEvent,
  userTextEvent,
} from './utils/mockDaemon';

// 【補足】このファイルの役割: アシスタントの返信の一部をマウスで選択したときに出る
// コピー用ポップオーバー（「Copy plain text」/「Copy Markdown」）と、返信全体の「Copy content」が
// 正しい文字列をクリップボードに書き込むことを検証する Playwright E2E テスト。
// 書式（太字・数式・画像）を含む返信を ./utils/mockDaemon.ts のモックデーモンから流し、
// 実際のマウス操作（mouse.down/move/up）で選択を作り、navigator.clipboard.readText() で結果を確認する。
// 2 本目のテストは Shadow DOM 内に埋め込まれた Web Shell と、Clipboard API が無い環境での
// フォールバック（document.execCommand('copy') 系）を検証する。

// 【補足】テスト用の返信本文（Markdown）。見出し・太字・インライン数式（$x^2 + 1$）・画像を含め、
// プレーンテキストと Markdown でコピー結果が変わるケースを網羅する。
const reply =
  '## Selection copying\n\nSelect **bold words** in this reply.\n\nThe result is $x^2 + 1$ units.\n\nBefore ![diagram](/e2e/selection-copy.png) after.';

// 【補足】段落全体をマウスドラッグで選択する。ブラウザー内で Range を作って先頭 1 文字と末尾 1 文字の
// 画面座標を求め、その間を実際のマウス操作でドラッグする（steps: 12 で途中の mousemove も発生させ、
// 人の操作に近づける）。既存の選択は最初に removeAllRanges() で消しておく。
async function dragParagraph(page: Page, paragraph: Locator) {
  await page.evaluate(() => window.getSelection()?.removeAllRanges());
  const start = await paragraph.evaluate((element) => {
    const range = document.createRange();
    range.setStart(element.firstChild!, 0);
    range.setEnd(element.firstChild!, 1);
    const rect = range.getBoundingClientRect();
    const last = element.lastChild!;
    range.setStart(last, last.textContent!.length - 1);
    range.setEnd(last, last.textContent!.length);
    const end = range.getBoundingClientRect();
    return {
      x: rect.left + 1,
      y: rect.top + rect.height / 2,
      endX: end.right - 1,
      endY: end.top + end.height / 2,
    };
  });
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(start.endX, start.endY, { steps: 12 });
  await page.mouse.up();
}

// 【補足】太字部分（<strong>bold words</strong>）の 0〜4 文字目、つまり "bold" だけをドラッグ選択する。
// releaseOutside=true のときは段落の右端より外でマウスを離す。ブラウザーの仕様上、選択範囲は
// 段落の行末まで伸びるため、選択結果は "bold words in this reply." になる（範囲外で離すケースの検証用）。
async function dragBoldSubstring(
  page: Page,
  paragraph: Locator,
  releaseOutside = false,
) {
  await page.evaluate(() => window.getSelection()?.removeAllRanges());
  const points = await paragraph.locator('strong').evaluate((element) => {
    const text = element.firstChild!;
    const first = document.createRange();
    first.setStart(text, 0);
    first.setEnd(text, 1);
    const last = document.createRange();
    last.setStart(text, 3);
    last.setEnd(text, 4);
    const start = first.getBoundingClientRect();
    const end = last.getBoundingClientRect();
    return {
      x1: start.left + 1,
      y1: start.top + start.height / 2,
      x2: end.right - 1,
      y2: end.top + end.height / 2,
    };
  });
  await page.mouse.move(points.x1, points.y1);
  await page.mouse.down();
  const paragraphBox = await paragraph.boundingBox();
  await page.mouse.move(
    releaseOutside ? paragraphBox!.x + paragraphBox!.width + 8 : points.x2,
    points.y2,
    { steps: 12 },
  );
  await page.mouse.up();
}

test('@smoke partial mouse selection offers plain text and Markdown copying and whole-reply content copying', async ({
  page,
  context,
}, testInfo) => {
  // 【補足】ヘッドレスブラウザーでクリップボードを読み書きするには権限付与が必要。
  // 画像は 1x1 の SVG を返す route で用意し、読み込み完了（naturalWidth=1）を待ってから選択操作をする。
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.route('**/e2e/selection-copy.png', (route) =>
    route.fulfill({
      contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>',
    }),
  );
  const scenario = createWebShellDaemonScenario({
    events: [
      userTextEvent('Show formatted text.', { id: 1 }),
      assistantTextEvent(reply, { id: 2 }),
      turnCompleteEvent('selection-copy', { id: 3 }),
    ],
  });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  // 【補足】SSE（Server-Sent Events）の接続が張られるのを待ってから replayCompleteEvent を送る。
  // これで「過去イベントの再生（replay）が終わった」とクライアントに伝わり、トランスクリプトが確定表示される。
  await page.goto(`/session/${scenario.sessionId}?theme=light&lang=en`);
  await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({
      sessionId: scenario.sessionId,
      replayedCount: scenario.events.length,
    }),
  );
  const heading = page.getByRole('heading', { name: 'Selection copying' });
  await expect(heading).toBeVisible();
  const row = page
    .locator('[data-web-shell-message-row]')
    .filter({ has: heading });
  await expect
    .poll(() =>
      row
        .locator('img')
        .evaluate((image) => (image as HTMLImageElement).naturalWidth),
    )
    .toBe(1);
  const paragraph = row.locator('p').filter({ hasText: 'Select' });
  const plain = page.getByRole('button', {
    name: 'Copy plain text',
    exact: true,
  });
  const markdown = page
    .locator('[data-slot="popover-content"]')
    .getByRole('button', {
      name: 'Copy Markdown',
      exact: true,
    });

  // 【補足】ケース 1: "bold" だけを選び、プレーンテキストなら 'bold'、Markdown なら '**bold**' がコピーされる。
  // ボタンの mousedown 時点で選択が消えていないこと（ボタン押下でブラウザーが選択を解除しないこと）も確認する。
  // ポップオーバーの表示アニメーションが終わってから押す（アニメーション中は座標がずれるため）。
  // `as const` によりタプル [Locator, string] として型推論され、分割代入で button/expected を取り出せる。
  for (const [button, expected] of [
    [plain, 'bold'],
    [markdown, '**bold**'],
  ] as const) {
    await dragBoldSubstring(page, paragraph);
    await expect(plain).toBeVisible();
    await expect(markdown).toBeVisible();
    expect(await page.evaluate(() => window.getSelection()?.toString())).toBe(
      'bold',
    );
    await button.evaluate(async (element) => {
      const menu = element.closest('[data-slot="popover-content"]')!;
      await Promise.all(
        menu
          .getAnimations({ subtree: true })
          .map((animation) => animation.finished),
      );
    });
    const buttonBox = await button.boundingBox();
    await page.mouse.move(
      buttonBox!.x + buttonBox!.width / 2,
      buttonBox!.y + buttonBox!.height / 2,
    );
    await page.mouse.down();
    expect(await page.evaluate(() => window.getSelection()?.toString())).toBe(
      'bold',
    );
    await page.mouse.up();
    await expect(plain).toHaveCount(0);
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
      expected,
    );
  }

  // 【補足】ケース 2: 段落の外でマウスを離した場合、選択は行末まで伸びる。Markdown では
  // 太字の途中から始まっても '**bold words**' のように太字記号が正しく閉じられることを確認する。
  for (const [button, expected] of [
    [plain, 'bold words in this reply.'],
    [markdown, '**bold words** in this reply.'],
  ] as const) {
    await dragBoldSubstring(page, paragraph, true);
    await expect(plain).toBeVisible();
    await expect(markdown).toBeVisible();
    await button.click();
    await expect(plain).toHaveCount(0);
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
      expected,
    );
  }

  // 【補足】ケース 3: メニュー表示中に別の段落を選択し直すと、メニューが新しい選択位置に
  // 追従して移動する（y 座標が 10px 以上変わる）ことを確認する。
  await dragBoldSubstring(page, paragraph);
  await expect(markdown).toBeVisible();
  const firstMenuBox = await markdown.boundingBox();
  await dragParagraph(
    page,
    row.locator('p').filter({ hasText: 'The result is' }),
  );
  await expect(markdown).toBeVisible();
  await expect
    .poll(async () =>
      Math.abs((await markdown.boundingBox())!.y - firstMenuBox!.y),
    )
    .toBeGreaterThan(10);
  await page.keyboard.press('Escape');

  // 【補足】ケース 4: Escape で閉じたメニューは、キーボードで選択を変えても再表示されないこと、
  // および選択がプログラムから解除されたらメニューが消えることを確認する。
  await dragBoldSubstring(page, paragraph);
  await expect(plain).toBeVisible();
  await page.keyboard.press('Escape');
  await page.keyboard.press('Shift+ArrowRight');
  await expect(plain).toHaveCount(0);
  await dragBoldSubstring(page, paragraph);
  await expect(plain).toBeVisible();
  await page.evaluate(() => window.getSelection()?.removeAllRanges());
  await expect(plain).toHaveCount(0);

  // 【補足】ケース 5: 数式と画像を含む段落。プレーンテキストでは数式は中身（x^2 + 1）、画像は代替テキスト
  // （diagram）になり、Markdown では元の記法（$...$、![...](...)）に復元されることを確認する。
  for (const [label, text, formatted] of [
    [
      'The result is',
      'The result is x^2 + 1 units.',
      'The result is $x^2 + 1$ units.',
    ],
    [
      'Before',
      'Before diagram after.',
      'Before ![diagram](/e2e/selection-copy.png) after.',
    ],
  ]) {
    for (const [button, expected] of [
      [plain, text],
      [markdown, formatted],
    ] as const) {
      await dragParagraph(page, row.locator('p').filter({ hasText: label }));
      await expect(button).toBeVisible();
      await button.click();
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
        expected,
      );
    }
  }

  // 【補足】ケース 6: コピー失敗時の挙動。navigator.clipboard.writeText を例外にし、
  // フォールバックの document.execCommand も false を返すよう差し替えると、メニューは閉じず
  // 選択も維持される（ユーザーが再試行できる）ことを確認する。evaluateHandle で元の関数を保持し、
  // finally で必ず元に戻してから、正常にコピーできることを確かめる。
  await dragBoldSubstring(page, paragraph);
  await expect(plain).toBeVisible();
  const clipboardState = await page.evaluateHandle(() => ({
    write: navigator.clipboard.writeText,
    exec: document.execCommand,
  }));
  try {
    await page.evaluate(() => {
      navigator.clipboard.writeText = async () => {
        throw new Error('denied');
      };
      document.execCommand = () => false;
    });
    await plain.click();
    await expect(plain).toBeVisible();
    expect(await page.evaluate(() => window.getSelection()?.toString())).toBe(
      'bold',
    );
  } finally {
    await clipboardState.evaluate((state) => {
      navigator.clipboard.writeText = state.write;
      document.execCommand = state.exec;
    });
    await clipboardState.dispose();
  }
  await plain.click();
  await expect(plain).toHaveCount(0);
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
    'bold',
  );

  // 【補足】ケース 7: 行をホバーすると出る「Copy content」は返信全体を書式なしテキストでコピーする。
  await row.hover();
  await row.getByRole('button', { name: 'Copy content', exact: true }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
    'Selection copying\nSelect bold words in this reply.\nThe result is x^2 + 1 units.\nBefore diagram after.',
  );
});

// 【補足】Web Shell を Shadow DOM（ShadowRoot）内に埋め込んだホストページ（table-fullscreen-shadow.html）で、
// navigator.clipboard を undefined にして Clipboard API が無い環境を再現し、ブラウザー本来の
// フォールバック経路（execCommand('copy')）で実際にクリップボードへ書けることを検証する。
// 手順: 元の clipboard オブジェクトを保持 → 'SENTINEL' を書いておく → clipboard を消す →
// コピー → 保持しておいた clipboard で読んで '**bold**' に変わっていれば成功。finally で clipboard を戻す。
test('@smoke copies through the real clipboard fallback from a ShadowRoot menu', async ({
  page,
  context,
}, testInfo) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const scenario = createWebShellDaemonScenario({
    events: [
      userTextEvent('Check fallback copying.', { id: 1 }),
      assistantTextEvent('## Shadow copy\n\nSelect **bold words** here.', {
        id: 2,
      }),
      turnCompleteEvent('shadow-selection-copy', { id: 3 }),
    ],
  });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await page.goto(
    `/e2e/table-fullscreen-shadow.html?sessionId=${scenario.sessionId}`,
  );
  await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({
      sessionId: scenario.sessionId,
      replayedCount: scenario.events.length,
    }),
  );
  const row = page.locator('[data-web-shell-message-row]').filter({
    has: page.getByRole('heading', { name: 'Shadow copy' }),
  });
  await expect(row).toBeVisible();
  await dragBoldSubstring(page, row.locator('p'));
  const button = page
    .locator('[data-slot="popover-content"]')
    .getByRole('button', {
      name: 'Copy Markdown',
      exact: true,
    });
  await expect(button).toBeVisible();
  const clipboard = await page.evaluateHandle(() => navigator.clipboard);
  try {
    await clipboard.evaluate((value) => value.writeText('SENTINEL'));
    await page.evaluate(() =>
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: undefined,
      }),
    );
    await button.click();
    await expect(button).toHaveCount(0);
    expect(await clipboard.evaluate((value) => value.readText())).toBe(
      '**bold**',
    );
  } finally {
    await clipboard.evaluate((value) =>
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value,
      }),
    );
    await clipboard.dispose();
  }
});
