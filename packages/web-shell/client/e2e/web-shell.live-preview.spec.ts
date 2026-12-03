import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type ViteDevServer } from 'vite';
import { expect, test, type Page } from '@playwright/test';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
  toolCallEvent,
  turnCompleteEvent,
  userTextEvent,
} from './utils/mockDaemon';

// 【補足】このファイルの役割: 右パネルの「Web プレビュー」（開発中の Web アプリを iframe で表示する機能）の E2E テスト。
// テスト専用に本物の Vite 開発サーバーを一時ディレクトリで起動し、それをプレビューして次を検証する:
// - ES モジュール・localStorage・HMR（Hot Module Replacement、保存時の差し替え）が動き、入力状態が保たれる。
// - リファラー（Referer）を漏らさない、ポップアップを開かせない、「外部で開く」は noopener noreferrer。
// - 危険な URL（javascript:・認証情報入り・Web Shell 自身）を拒否する。
// - リダイレクトやスクリプトでの遷移・入れ子 iframe で Web Shell 本体（ホスト）を読み込ませない（CSP で遮断）。
// - 履歴メッセージからのプレビュー再表示、記録されたリンクは新しいページで開くこと。
// プレビューは「Web preview frame」→「Application preview」の 2 段 iframe（サンドボックス用の外枠）になっている。
//
// 【補足】fixture: 起動した Vite サーバー、fixtureDir: その公開ディレクトリ、fixtureUrl: そのオリジン、
// fixtureReferrers: トップページへの要求に付いた Referer ヘッダーの記録（漏れていないかの確認用）。
let fixture: ViteDevServer;
let fixtureDir: string;
let fixtureUrl: string;
const fixtureReferrers: Array<string | undefined> = [];

// 【補足】全テストの前に 1 回だけ、テスト用アプリ（index.html / app.js / message.js）を書き出し、Vite サーバーを起動する。
// app.js は message.js の値・document.referrer・window.open の結果・localStorage の値を画面に出し、
// HMR で message.js の更新を受け取る。ポートは 0（空いているポートを自動選択）。
test.beforeAll(async () => {
  fixtureDir = await realpath(
    await mkdtemp(join(tmpdir(), 'qwen-preview-e2e-')),
  );
  await writeFile(
    join(fixtureDir, 'index.html'),
    '<!doctype html><input aria-label="App input"><p id="message"></p><p id="storage"></p><p id="referrer"></p><button id="popup">Probe popup</button><script type="module" src="/app.js"></script>',
  );
  await writeFile(
    join(fixtureDir, 'app.js'),
    `import { message } from './message.js';
document.querySelector('#message').textContent = message;
document.querySelector('#referrer').textContent = document.referrer || 'empty';
document.querySelector('#popup').onclick = () => document.querySelector('#popup').textContent = window.open('/popup') === null ? 'Blocked popup' : 'Opened popup';
localStorage.setItem('preview-module', 'working');
document.querySelector('#storage').textContent = localStorage.getItem('preview-module');
if (import.meta.hot) import.meta.hot.accept('./message.js', (module) => {
  document.querySelector('#message').textContent = module.message;
});`,
  );
  await writeFile(
    join(fixtureDir, 'message.js'),
    "export const message = 'Before update';",
  );
  fixture = await createServer({
    configFile: false,
    root: fixtureDir,
    logLevel: 'error',
    server: { host: '127.0.0.1', port: 0 },
    plugins: [
      {
        name: 'preview-navigation-fixture',
        configureServer(server) {
          server.middlewares.use((req, res, next) => {
            // 【補足】テスト用の特殊パスを処理するミドルウェア:
            // /redirect: 302 で target へリダイレクト、/navigate: スクリプトで target へ遷移、
            // /nested: target を子 iframe として読み込む、/unframeable: CSP の frame-ancestors 'none' で iframe 表示を拒否する。
            const url = new URL(req.url ?? '/', 'http://localhost');
            if (url.pathname === '/')
              fixtureReferrers.push(req.headers.referer);
            const target = url.searchParams.get('target') ?? '';
            if (url.pathname === '/redirect') {
              res.writeHead(302, { Location: target });
              res.end();
            } else if (url.pathname === '/navigate') {
              res.setHeader('Content-Type', 'text/html');
              res.end(
                `<script>location.href=${JSON.stringify(target)}</script>`,
              );
            } else if (url.pathname === '/nested') {
              res.setHeader('Content-Type', 'text/html');
              res.end(
                `<!doctype html><body><script>const child=document.createElement('iframe');child.src=${JSON.stringify(target)};document.body.append(child)</script>`,
              );
            } else if (url.pathname === '/unframeable') {
              res.setHeader(
                'Content-Security-Policy',
                "frame-ancestors 'none'",
              );
              res.end('This page requires external opening');
            } else {
              next();
            }
          });
        },
      },
    ],
  });
  await fixture.listen();
  const address = fixture.httpServer!.address();
  if (!address || typeof address === 'string')
    throw new Error('No fixture port');
  fixtureUrl = `http://127.0.0.1:${address.port}`;
});

// 【補足】Vite サーバーを止め、一時ディレクトリを削除する（後片付け）。
test.afterAll(async () => {
  await fixture?.close();
  if (fixtureDir) await rm(fixtureDir, { recursive: true, force: true });
});

test.beforeEach(async ({ page }, testInfo) => {
  // Fulfilled document responses lose their loopback address-space metadata.
  // route.fulfill() で返したドキュメント応答は、ループバック（127.0.0.1）のアドレス空間メタデータを失う。
  // 【補足】そのため Chrome の Local Network Access 制限に引っかからないよう、権限を明示的に付与している。
  // 以下では、Artifact ツールで作った Web ページと record_artifact で記録したリンクを含む会話を用意し、
  // セッション画面を開いて右パネルの Web プレビューを表示するところまでを各テストの共通準備とする。
  await page.context().grantPermissions(['local-network-access']);
  fixtureReferrers.length = 0;
  await page.setViewportSize({ width: 1440, height: 1000 });
  const scenario = createWebShellDaemonScenario({
    capabilities: { features: ['session_events', 'session_artifacts'] },
    events: [
      userTextEvent('Build a webpage.', { id: 1 }),
      toolCallEvent(
        'record-preview',
        'Artifact',
        { title: 'Historical webpage', url: fixtureUrl },
        { id: 2, rawOutput: { recorded: true } },
      ),
      assistantTextEvent('The webpage is ready.', { id: 3 }),
      turnCompleteEvent('build-webpage', { id: 4 }),
      userTextEvent('Change the heading.', { id: 5 }),
      toolCallEvent(
        'record-link',
        'record_artifact',
        { title: 'Recorded link', url: fixtureUrl },
        { id: 6, rawOutput: { recorded: true } },
      ),
      assistantTextEvent('The heading has changed.', { id: 7 }),
      turnCompleteEvent('update-webpage', { id: 8 }),
    ],
    artifacts: [
      {
        id: 'recorded-link',
        kind: 'link',
        storage: 'external_url',
        source: 'tool',
        status: 'available',
        title: 'Recorded link',
        url: fixtureUrl,
        retention: 'restorable',
        clientRetained: false,
        createdAt: '2026-09-07T00:00:00.000Z',
        updatedAt: '2026-09-07T00:00:00.000Z',
        toolCallId: 'record-link',
        toolName: 'record_artifact',
      },
      {
        id: 'historical-webpage',
        kind: 'html',
        storage: 'published',
        source: 'tool',
        status: 'available',
        title: 'Historical webpage',
        url: fixtureUrl,
        retention: 'restorable',
        clientRetained: false,
        createdAt: '2026-09-07T00:00:00.000Z',
        updatedAt: '2026-09-07T00:00:00.000Z',
        toolCallId: 'record-preview',
        toolName: 'Artifact',
      },
    ],
  });
  await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  // 【補足】セッション画面の HTML 応答にだけ referrer-policy: unsafe-url を付ける。
  // 最も Referer を漏らしやすい設定にしても、プレビュー側が Referer を送らないこと（fixtureReferrers が undefined）を確かめるため。
  await page.route(`**/session/${scenario.sessionId}?*`, async (route) => {
    if (route.request().resourceType() !== 'document') {
      await route.fallback();
      return;
    }
    const response = await route.fetch();
    await route.fulfill({
      response,
      headers: { ...response.headers(), 'referrer-policy': 'unsafe-url' },
    });
  });
  await page.goto(`/session/${scenario.sessionId}?language=en`);
  await expect(
    page
      .locator('[data-web-shell-message-list]')
      .getByText('Historical webpage', { exact: true }),
  ).toBeVisible();
  await page
    .getByRole('button', { name: 'Toggle right panel', exact: true })
    .click();
  await page.getByTestId('right-panel-open-web-preview').click();
});

// 【補足】プレビューの URL 欄にアドレスを入れて「Open」を押す。
async function openPreview(page: Page, url: string) {
  await page.getByRole('textbox', { name: 'Development URL' }).fill(url);
  await page
    .locator('[data-web-shell-web-preview]:visible')
    .getByRole('button', { name: 'Open', exact: true })
    .click();
}

// 【補足】2 段 iframe（外枠 Web preview frame → アプリ本体 Application preview）の内側のフレームを返す。
function appFrame(page: Page) {
  return page
    .frameLocator('iframe[title="Web preview frame"]')
    .frameLocator('iframe[title="Application preview"]');
}

// 【補足】プレビューの基本機能の通し検証:
// 1. モジュール・localStorage が動き、Referer は空、window.open はブロックされる。
// 2. message.js を書き換えると HMR で表示が更新され、入力欄の値は保たれる。
// 3. モバイル幅（390px）に切り替えても状態は保たれる。パネルを追加して元のタブに戻っても保たれ、
//    「Refresh preview」で初めてリセットされる。
// 4. 「Open externally」は noopener noreferrer 付きで、開いた先から window.opener が見えない。
// 5. リロード後も URL・幅の設定が復元され、タブを閉じると iframe が消える。
test('runs modules, storage and HMR, preserves tabs, and restores settings', async ({
  page,
}) => {
  await openPreview(page, fixtureUrl);
  const app = appFrame(page);
  await expect(app.locator('#message')).toHaveText('Before update');
  await expect(app.locator('#storage')).toHaveText('working');
  await expect(app.locator('#referrer')).toHaveText('empty');
  expect(fixtureReferrers.length).toBeGreaterThan(0);
  expect(fixtureReferrers.every((value) => value === undefined)).toBe(true);
  await app.getByRole('button', { name: 'Probe popup', exact: true }).click();
  await expect(
    app.getByRole('button', { name: 'Blocked popup', exact: true }),
  ).toBeVisible();
  await app.getByRole('textbox', { name: 'App input' }).fill('Keep this state');
  await writeFile(
    join(fixtureDir, 'message.js'),
    "export const message = 'After update';",
  );
  await expect(app.locator('#message')).toHaveText('After update');
  await expect(app.getByRole('textbox')).toHaveValue('Keep this state');

  await page
    .getByRole('button', { name: 'Mobile width (390 px)', exact: true })
    .click();
  expect(await app.locator('html').evaluate(() => window.innerWidth)).toBe(390);
  await expect(app.getByRole('textbox')).toHaveValue('Keep this state');

  await page.getByRole('button', { name: 'Add panel', exact: true }).click();
  await page
    .getByRole('menuitem', { name: 'Web preview', exact: true })
    .click();
  await page
    .getByRole('tab', { name: `${fixtureUrl}/`, exact: true })
    .first()
    .click();
  await expect(appFrame(page).getByRole('textbox')).toHaveValue(
    'Keep this state',
  );
  await page
    .getByRole('button', { name: 'Refresh preview', exact: true })
    .first()
    .click();
  await expect(appFrame(page).getByRole('textbox')).toHaveValue('');

  await expect(
    page.getByRole('link', { name: 'Open externally' }).first(),
  ).toHaveAttribute('href', `${fixtureUrl}/`);
  await expect(
    page.getByRole('link', { name: 'Open externally' }).first(),
  ).toHaveAttribute('rel', 'noopener noreferrer');
  const [external] = await Promise.all([
    page.waitForEvent('popup'),
    page.getByRole('link', { name: 'Open externally' }).first().click(),
  ]);
  await external.waitForLoadState();
  expect(external.url()).toBe(`${fixtureUrl}/`);
  expect(await external.evaluate(() => window.opener)).toBeNull();
  await external.close();
  await page.reload();
  await expect(
    page.getByRole('textbox', { name: 'Development URL' }).first(),
  ).toHaveValue(`${fixtureUrl}/`);
  await expect(appFrame(page).locator('#message')).toHaveText('After update');
  expect(
    await appFrame(page)
      .locator('html')
      .evaluate(() => window.innerWidth),
  ).toBe(390);
  await page
    .getByRole('button', { name: `Close ${fixtureUrl}/`, exact: true })
    .click();
  await expect(page.locator('iframe[title="Web preview frame"]')).toHaveCount(
    0,
  );
});

// 【補足】javascript: URL・ユーザー名/パスワード入り URL・Web Shell 自身の URL を拒否してエラーを出し、
// 表示中のプレビューはそのまま動き続けることを検証する（XSS・認証情報漏えい・自己埋め込みの防止）。
test('rejects unsafe URLs and preserves the working preview after invalid input', async ({
  page,
}) => {
  await openPreview(page, fixtureUrl);
  await expect(appFrame(page).locator('#storage')).toHaveText('working');
  for (const url of [
    'javascript:alert(1)',
    'https://user:secret@example.com',
    page.url(),
  ]) {
    await openPreview(page, url);
    await expect(page.getByRole('alert')).toContainText('development address');
    await expect(appFrame(page).locator('#storage')).toHaveText('working');
  }
});

// 【補足】プレビュー内のアプリが Web Shell 本体のオリジン（target）へ遷移しようとしても、
// - リダイレクト・スクリプト遷移は CSP の frame-src 違反で遮断され、target への要求自体が発生しない。
// - 入れ子 iframe で読み込もうとした場合、要求は出るが frame-ancestors 違反で表示されない（フレームとして存在しない）。
// ことを、コンソールに出る CSP 違反メッセージで確認する。プレビュー経由でホストの画面や権限を乗っ取らせないための防御。
test('@smoke blocks direct redirects and script navigation, and protects host descendants', async ({
  page,
}, testInfo) => {
  const violations: string[] = [];
  const target = `${String(testInfo.project.use.baseURL)}/e2e/composer-layout-harness.html?preview-probe=1`;
  const targetRequests: string[] = [];
  page.on('console', (message) => {
    if (message.text().includes('Content Security Policy'))
      violations.push(message.text());
  });
  page.on('request', (request) => {
    if (request.url() === target) targetRequests.push(request.url());
  });
  for (const path of ['redirect', 'navigate']) {
    violations.length = 0;
    await openPreview(
      page,
      `${fixtureUrl}/${path}?target=${encodeURIComponent(target)}`,
    );
    await expect
      .poll(() => violations.some((message) => message.includes('frame-src')))
      .toBe(true);
    expect(targetRequests).toHaveLength(0);
  }
  violations.length = 0;
  await openPreview(
    page,
    `${fixtureUrl}/nested?target=${encodeURIComponent(target)}`,
  );
  await expect
    .poll(() =>
      violations.some((message) => message.includes('frame-ancestors')),
    )
    .toBe(true);
  expect(targetRequests).toContain(target);
  expect(page.frames().some((frame) => frame.url() === target)).toBe(false);
});

// 【補足】iframe 表示を拒否するアプリでは「Blank page?」の案内と「Open externally」リンクを出し、外部ブラウザで開けることを検証する。
test('keeps the external fallback available for frame-blocked applications', async ({
  page,
}) => {
  const violations: string[] = [];
  page.on('console', (message) => violations.push(message.text()));
  await openPreview(page, `${fixtureUrl}/unframeable`);
  await expect
    .poll(() =>
      violations.some((message) => message.includes('frame-ancestors')),
    )
    .toBe(true);
  await expect(page.getByText('Blank page?', { exact: false })).toBeVisible();
  await expect(
    page.getByRole('link', { name: 'Open externally' }),
  ).toHaveAttribute('href', `${fixtureUrl}/unframeable`);
});

// 【補足】プレビュータブを閉じても、リロードしても、会話履歴内の Web ページカードから同じページを再び開ける（2 回繰り返して確認）ことを検証する。
test('reopens a live webpage from its historical message after closing the tab and reloading', async ({
  page,
}) => {
  await page
    .getByRole('button', { name: 'Close Web preview', exact: true })
    .click();
  const transcript = page.locator('[data-web-shell-message-list]');
  for (let attempt = 0; attempt < 2; attempt++) {
    await expect(
      page.getByText('The heading has changed.', { exact: true }),
    ).toBeVisible();
    await expect(
      transcript.getByText('Historical webpage', { exact: true }),
    ).toBeVisible();
    await transcript.locator('[title="Historical webpage"] > button').click();
    await expect(appFrame(page).locator('#storage')).toHaveText('working');
    await expect(page.getByText('Live page.', { exact: false })).toBeVisible();
    await page
      .getByRole('button', { name: 'Close Historical webpage', exact: true })
      .click();
    await expect(page.locator('iframe[title="Web preview frame"]')).toHaveCount(
      0,
    );
    await expect(
      transcript.getByText('Historical webpage', { exact: true }),
    ).toBeVisible();
    await page.reload();
  }
});

// 【補足】record_artifact で記録された「リンク」種別の成果物は、右パネルのタブではなく新しいページ（popup）で開き、タブ数が増えないことを検証する。
test('opens recorded links in a new page instead of a panel tab', async ({
  page,
}) => {
  const tabs = page.getByRole('tab');
  const tabsBefore = await tabs.count();
  expect(tabsBefore).toBeGreaterThan(0);
  const card = page.locator(
    '[data-web-shell-message-list] [title="Recorded link"]',
  );
  await expect(card.locator('a')).toHaveAttribute('href', fixtureUrl);
  const popupPromise = page.waitForEvent('popup');
  await card.locator('a').click();
  const popup = await popupPromise;
  await popup.waitForLoadState('domcontentloaded');
  expect(new URL(popup.url()).origin).toBe(fixtureUrl);
  await expect(tabs).toHaveCount(tabsBefore);
  await expect(
    page.getByRole('tab', { name: 'Recorded link', exact: true }),
  ).toHaveCount(0);
  await popup.close();
});
