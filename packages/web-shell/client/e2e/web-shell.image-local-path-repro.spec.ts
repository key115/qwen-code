/**
 * Reproduction for issue #17452: a markdown image whose src is a local
 * filesystem path renders as a broken <img> placeholder with no fallback,
 * and any image whose load fails stays broken (no onError degradation).
 *
 * Assertions encode the EXPECTED behavior from the issue, so these tests
 * FAIL on the unfixed code and should PASS once the fix lands.
 *
 * 日本語
 * issue #17452 の再現テスト: src がローカルファイルシステムのパスである Markdown 画像は、
 * 代替表示（fallback）の無い壊れた <img> のプレースホルダーとして描画され、さらに読み込みに
 * 失敗した画像はどれも壊れたままになる（onError による劣化表示が無い）。
 *
 * 検証内容は issue に書かれた「期待される」動作を表しているので、未修正のコードでは失敗し、
 * 修正が入れば成功するはず。
 */
// 【補足】このファイルの役割: アシスタント応答内の Markdown 画像 `![alt](src)` について、
// ブラウザから読めないローカルパス（/Users/...）や 404 の URL を壊れた画像アイコンで出さず、
// 読めるテキスト（パスや alt）に劣化表示（graceful degradation）することを検証する。
// 3 つ目のテストは対照実験（control）で、正常な画像は従来どおり <img> で表示されることを確かめる。
import { expect, test, type Page, type TestInfo } from '@playwright/test';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  turnCompleteEvent,
  userTextEvent,
} from './utils/mockDaemon';

// 【補足】1x1 ピクセルの PNG（base64）。正常系の画像応答に使う。
const PNG_1PX = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6ZQAAAABJRU5ErkJggg==',
  'base64',
);

// 【補足】ユーザー発話 → 指定 Markdown のアシスタント応答 → ターン完了、の会話を表示するまでの共通処理。
async function openAssistantMessage(
  page: Page,
  info: TestInfo,
  markdown: string,
): Promise<void> {
  const scenario = createWebShellDaemonScenario({
    events: [
      userTextEvent('Show the screenshot.', { id: 1 }),
      assistantTextEvent(markdown, { id: 2 }),
      turnCompleteEvent('image-repro', { id: 3 }),
    ],
  });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(info.project.use.baseURL),
  });
  await page.goto(`/session/${scenario.sessionId}?lang=en`);
  await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({
      sessionId: scenario.sessionId,
      replayedCount: scenario.events.length,
    }),
  );
  await expect(page.getByText('Show the screenshot.')).toBeVisible();
}

/** Broken = load settled (complete) with no decoded pixels (naturalWidth 0). （「壊れている」＝読み込みは完了（complete）したが、デコードされたピクセルが無い（naturalWidth が 0）状態） */
async function brokenImages(page: Page, alt: string): Promise<string[]> {
  return page
    .locator(`img[alt="${alt}"]`)
    .evaluateAll((imgs) =>
      imgs
        .filter(
          (el) =>
            (el as HTMLImageElement).complete &&
            (el as HTMLImageElement).naturalWidth === 0,
        )
        .map((el) => el.getAttribute('src') ?? '(no src attribute)'),
    );
}

// 【補足】ローカルパスの画像は壊れた <img> にならず、パスが選択可能なテキストとして表示されることを検証する。
// 証拠（ネットワーク応答・壊れた img・テキスト表示の有無）をログと annotations（レポートの注記）にも残す。
test('issue-17452: local filesystem path image degrades to readable text, not a broken img', async ({
  page,
}, info) => {
  const localPath = '/Users/foo/Projects/demo/shot.png';
  const responses: Array<{ url: string; status: number }> = [];
  page.on('response', (res) => {
    if (res.url().includes(localPath)) {
      responses.push({ url: res.url(), status: res.status() });
    }
  });

  await openAssistantMessage(page, info, `![screenshot](${localPath})`);

  // Wait until either the buggy <img> settled as broken, or a fixed build
  // shows the path as text.
  // バグのある <img> が「壊れた」状態で読み込みを終えるか、修正済みビルドがパスをテキストで表示するかの、どちらかになるまで待つ。
  await page.waitForFunction(
    (path) => {
      const img = document.querySelector<HTMLImageElement>(
        'img[alt="screenshot"]',
      );
      if (img) return img.complete;
      return document.body.textContent?.includes(path) ?? false;
    },
    localPath,
    { timeout: 20_000 },
  );

  const broken = await brokenImages(page, 'screenshot');
  const bodyHasPath = await page.evaluate(
    (path) => document.body.textContent?.includes(path) ?? false,
    localPath,
  );
  console.log(
    `[issue-17452 evidence] network responses for local path: ${JSON.stringify(responses)}; broken img srcs: ${JSON.stringify(broken)}; path visible as text: ${bodyHasPath}`,
  );
  info.annotations.push({
    type: 'evidence',
    description: `responses=${JSON.stringify(responses)} brokenImgs=${JSON.stringify(broken)} pathAsText=${bodyHasPath}`,
  });

  // Expected behavior per the issue: no broken placeholder; the path is
  // rendered as readable, selectable text.
  // issue による期待動作: 壊れたプレースホルダーは出さず、パスは読めて選択できるテキストとして描画される。
  expect(broken).toEqual([]);
  expect(bodyHasPath).toBe(true);
});

// 【補足】読み込みが失敗（404）した https 画像も、onError で代替のテキスト表示（チップ）に置き換わることを検証する。
test('issue-17452: image whose load fails degrades to readable text, not a broken img', async ({
  page,
}, info) => {
  const deadUrl = 'https://example.invalid/missing-chart.png';
  await page.route(deadUrl, async (route) => {
    await route.fulfill({ status: 404, body: 'not found' });
  });

  await openAssistantMessage(page, info, `![chart](${deadUrl})`);

  // The fallback chip shows the alt text OR the src (issue contract), and
  // replaces the img in the same render, so wait for either outcome.
  // 代替チップは alt テキストか src を表示し（issue の約束事）、同じ描画で img を置き換えるので、どちらの結果になるかを待つ。
  await page.waitForFunction(
    () => {
      const text = document.body.textContent ?? '';
      if (text.includes('missing-chart.png') || text.includes('chart')) {
        return true;
      }
      const img = document.querySelector<HTMLImageElement>('img[alt="chart"]');
      return img !== null && img.complete;
    },
    undefined,
    { timeout: 20_000 },
  );

  const broken = await brokenImages(page, 'chart');
  const fallbackText = await page.evaluate(() => {
    const text = document.body.textContent ?? '';
    return text.includes('missing-chart.png') || text.includes('chart');
  });
  console.log(
    `[issue-17452 evidence] dead https link: broken img srcs: ${JSON.stringify(broken)}; fallback text present: ${fallbackText}`,
  );
  info.annotations.push({
    type: 'evidence',
    description: `brokenImgs=${JSON.stringify(broken)} fallbackText=${fallbackText}`,
  });

  expect(broken).toEqual([]);
  expect(fallbackText).toBe(true);
});

// 【補足】対照テスト: 修正で正常な同一オリジン画像まで消えていないこと（naturalWidth が 1 ＝ 実際にデコードされた）を確認する。
test('issue-17452 control: a valid same-origin image still renders', async ({
  page,
}, info) => {
  await page.route('**/e2e/repro-image-ok.png', async (route) => {
    await route.fulfill({ contentType: 'image/png', body: PNG_1PX });
  });

  await openAssistantMessage(
    page,
    info,
    '![ok-image](/e2e/repro-image-ok.png)',
  );

  await expect
    .poll(() =>
      page
        .locator('img[alt="ok-image"]')
        .evaluate((el) => (el as HTMLImageElement).naturalWidth),
    )
    .toBe(1);
});
