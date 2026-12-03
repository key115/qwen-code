import { expect, test, type Page } from '@playwright/test';
import { completeReplay } from './visuals/harness';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
} from './utils/mockDaemon';

// 【補足】このファイルの役割: Web Shell の画面（Plugins / Settings / Goals など）と URL パスの
// 同期（URL ナビゲーション）を検証する Playwright E2E テスト。
// 主な観点:
// - クリックで URL が /plugins などに変わり、再読み込み・新しいタブ・戻る/進むで同じ画面が復元される。
// - ホストが付けたクエリパラメータ（instanceId 等）が保持される。
// - 画面を移動するだけで新しいセッション（POST /session）を作ってしまわない（"without allocation"）。
// - 埋め込み時の basePath（/agentic-code）配下でも動く（./url-navigation-harness.tsx を利用）。

// 【補足】[URL パス, ボタンのラベル] の組。`as const` で各要素を読み取り専用のタプル型にしている
// （Java の配列と違い、TypeScript は要素ごとの文字列リテラル型を保持できる）。
const pages = [
  ['plugins', 'Plugins'],
  ['channels', 'Channels'],
  ['live', 'Live'],
  ['scheduled-tasks', 'Scheduled Tasks'],
  ['goals', 'Goals'],
  ['settings', 'Settings'],
] as const;
// 【補足】指定パスの画面が表示されていることを確認する。goals / scheduled-tasks は独立ページ、
// それ以外はインラインパネル（aria-label で判別。channels / live は設定パネル内の一部なので 'settings'）。
async function expectPage(page: Page, path: string) {
  if (path === 'goals' || path === 'scheduled-tasks') {
    await expect(
      page.getByTestId(
        path === 'goals' ? 'goals-page' : 'scheduled-tasks-page',
      ),
    ).toBeVisible();
  } else {
    await expect(page.getByTestId('inline-panel')).toBeVisible();
    await expect(page.getByTestId('inline-panel')).toHaveAttribute(
      'aria-label',
      new RegExp(
        path === 'channels' || path === 'live' ? 'settings' : path,
        'i',
      ),
    );
  }
}
// 【補足】モックデーモンを入れる共通処理。加えて全要求を見るルートを登録し、
// ページ遷移（ナビゲーション要求）は route.continue() で Vite 開発サーバーへそのまま通し
// （SPA なのでどのパスでも index.html が返る）、/scheduled-tasks API だけ空一覧で応答する。
async function install(page: Page, baseURL: string) {
  const daemon = await installMockDaemon(page, createWebShellDaemonScenario(), {
    baseURL,
  });
  await page.route('**/*', async (route) => {
    if (route.request().isNavigationRequest()) await route.continue();
    else if (new URL(route.request().url()).pathname === '/scheduled-tasks') {
      await route.fulfill({ json: { tasks: [] } });
    } else await route.fallback();
  });
  return daemon;
}
// 【補足】各画面について同じシナリオをパラメータ化して実行する（for ループで test を複数登録）。
// 1. ホームからボタンで画面を開き、URL が /<path>?instanceId=host&instanceType=dsw になる。
// 2. 同じボタンを再クリックしても履歴（history.length）が増えない。
// 3. 再読み込みしても同じ画面。新しいタブで同じ URL を開いても同じ画面で、Home/Back/Escape で
//    ホームへ戻れる（その間 POST /session は発生しない）。
// 4. 元のタブでブラウザの「戻る」でホーム、「進む」で画面が復元される。
for (const [path, label] of pages) {
  test(`${path} click, reload, fresh tab, and return without allocation @smoke`, async ({
    page,
    context,
    baseURL,
  }, info) => {
    const daemon = await install(page, baseURL!);
    await page.goto('/?language=en-US&instanceId=host&instanceType=dsw');
    if (path === 'settings')
      await page.getByRole('button', { name: 'More', exact: true }).click();
    await page.getByRole('button', { name: label, exact: true }).click();
    await expect(page).toHaveURL(
      new RegExp(`/${path}\\?instanceId=host&instanceType=dsw$`),
    );
    await expectPage(page, path);
    const historyLength = await page.evaluate(() => history.length);
    if (path === 'settings')
      await page.getByRole('button', { name: 'More', exact: true }).click();
    await page
      .getByRole('button', {
        name: label,
        exact: true,
      })
      .click();
    expect(await page.evaluate(() => history.length)).toBe(historyLength);
    await page.reload();
    await expectPage(page, path);
    await page.screenshot({ path: info.outputPath(`${path}.png`) });
    const fresh = await context.newPage();
    const freshDaemon = await install(fresh, baseURL!);
    await fresh.goto(page.url());
    await expectPage(fresh, path);
    if (path === 'plugins') await fresh.keyboard.press('Escape');
    else if (['channels', 'live', 'scheduled-tasks', 'goals'].includes(path))
      await fresh.getByRole('button', { name: 'Home', exact: true }).click();
    else
      await fresh
        .getByRole('button', { name: /^back$/i })
        .first()
        .click();
    await expect(fresh).toHaveURL(/\/\?instanceId=host&instanceType=dsw$/);
    expect(
      freshDaemon.requests.filter(
        (r) => r.method === 'POST' && r.path === '/session',
      ),
    ).toHaveLength(0);
    await fresh.close();
    await page.goBack();
    await expect(page).toHaveURL(/\/\?instanceId=host&instanceType=dsw$/);
    await expect(page.getByTestId('inline-panel')).toHaveCount(0);
    await expect(
      page
        .locator('[data-web-shell-navigation-rail]')
        .getByRole('button', { name: 'Home', exact: true }),
    ).toHaveAttribute('aria-current', 'page');
    await expect(page.locator('[data-web-shell-home-column]')).toBeVisible();
    await page.goForward();
    await expectPage(page, path);
    expect(
      daemon.requests.filter(
        (r) => r.method === 'POST' && r.path === '/session',
      ),
    ).toHaveLength(0);
  });
}

// 【補足】ホストアプリに埋め込まれ、basePath が /agentic-code の場合のテスト。
// /agentic-code/plugins を直接開いて画面が復元され、Settings へ移動・再読み込み・戻るを行っても
// ホストのクエリ（instanceId=abc 等）が保たれること、埋め込み時は Split View ボタンが出ないことを確認する。
test('embedded base restores a page, retains host parameters and keeps split hidden @smoke', async ({
  page,
  baseURL,
}) => {
  const daemon = await install(page, baseURL!);
  // The host owns its SPA fallback. Serve its actual library entry at deep URLs.
  // SPA のフォールバック（どの深い URL でもアプリの入口 HTML を返す処理）はホスト側の責務。
  // ここでは深い URL へのアクセスに対して、実際のライブラリ入口（ハーネス HTML）を返す。
  await page.route('**/agentic-code**', async (route) => {
    if (!route.request().isNavigationRequest()) return route.fallback();
    const response = await route.fetch({
      url: `${baseURL}/e2e/url-navigation-harness.html`,
    });
    await route.fulfill({ response });
  });
  await page.goto('/agentic-code/plugins?instanceId=abc&instanceType=dsw');
  await expectPage(page, 'plugins');
  await expect(
    page.getByRole('button', { name: 'Split View', exact: true }),
  ).toHaveCount(0);
  await page.getByRole('button', { name: 'More', exact: true }).click();
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await expect(page).toHaveURL(
    /\/agentic-code\/settings\?instanceId=abc&instanceType=dsw$/,
  );
  await page.reload();
  await expectPage(page, 'settings');
  await page.getByTestId('panel-back').click();
  await expect(page).toHaveURL(
    /\/agentic-code\?instanceId=abc&instanceType=dsw$/,
  );
  expect(
    daemon.requests.filter((r) => r.method === 'POST' && r.path === '/session'),
  ).toHaveLength(0);
});

// 【補足】セッション画面から Settings を開いて戻ると元のセッション URL に戻り、ブラウザ履歴の
// 戻る/進むでも Settings とセッションを行き来できること（新規セッションを作らないこと）を確認する。
test('session survives page navigation and browser history restores sessions @smoke', async ({
  page,
  baseURL,
}) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installMockDaemon(page, scenario, { baseURL });
  await page.goto(`/session/${scenario.sessionId}?instanceId=kept`);
  await completeReplay(
    page,
    daemon,
    scenario.sessionId,
    scenario.events.length,
  );
  await page.getByRole('button', { name: 'More', exact: true }).click();
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await expectPage(page, 'settings');
  await page.getByTestId('panel-back').click();
  await expect(page).toHaveURL(
    new RegExp(`/session/${scenario.sessionId}\\?instanceId=kept$`),
  );
  await page.goBack();
  await expectPage(page, 'settings');
  await page.goForward();
  await expect(page.getByTestId('inline-panel')).toHaveCount(0);
  expect(
    daemon.requests.filter((r) => r.method === 'POST' && r.path === '/session'),
  ).toHaveLength(0);
});

test('explicit page path wins over cockpit and slow capabilities do not erase it @smoke', async ({
  page,
  baseURL,
}) => {
  // 【補足】URL のパス（/goals）が ?view=cockpit より優先され、capabilities 応答が遅れて
  // 届いても上書きされないことを確認する。gate は手動で解決（resolve）する Promise で、
  // release() を呼ぶまで /capabilities の応答を保留して「遅い応答」を再現する。
  // `let release!:` の `!` は「後で必ず代入される」とコンパイラに伝える明確な代入アサーション。
  const daemon = await install(page, baseURL!);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/capabilities', async (route) => {
    await gate;
    await route.fallback();
  });
  await page.goto('/goals?view=cockpit&instanceId=kept');
  expect(new URL(page.url()).pathname).toBe('/goals');
  release();
  await expectPage(page, 'goals');
  await expect(page).toHaveURL(/\/goals\?instanceId=kept$/);
  expect(
    daemon.requests.filter((r) => r.method === 'POST' && r.path === '/session'),
  ).toHaveLength(0);
});

// 【補足】直接開いた Plugins 画面から Home → 「New session」を押すとホーム（/）へ戻るが、
// この時点ではまだセッションを作らない（最初の送信時に作る）ことを確認する。
test('Home then new task leaves a directly opened page without creating a session @smoke', async ({
  page,
  baseURL,
}) => {
  const daemon = await install(page, baseURL!);
  await page.goto('/plugins?instanceId=kept');
  await expectPage(page, 'plugins');
  await page.locator('[data-web-shell-home-trigger]').click();
  await page
    .locator('[data-sidebar-shell]')
    .getByRole('button', { name: 'New session', exact: true })
    .click();
  await expect(page).toHaveURL(/\/\?instanceId=kept$/);
  await expect(page.getByTestId('inline-panel')).toHaveCount(0);
  expect(
    daemon.requests.filter((r) => r.method === 'POST' && r.path === '/session'),
  ).toHaveLength(0);
});

// 【補足】実験設定 sessionWorkflow が有効なときの旧来の「コックピット（cockpit）」表示
// （?view=cockpit）から Plugins を開き、ブラウザの「戻る」でコックピットに戻れることを確認する。
test('browser Back restores the legacy cockpit after a page @smoke', async ({
  page,
  baseURL,
}) => {
  const scenario = createWebShellDaemonScenario({
    settings: {
      settings: [
        {
          key: 'experimental.sessionWorkflow',
          type: 'boolean',
          label: 'Session Workflow',
          category: 'Experimental',
          requiresRestart: false,
          default: false,
          values: { effective: true },
        },
      ],
    },
  });
  await installMockDaemon(page, scenario, { baseURL });
  await page.goto('/?view=cockpit&language=en-US');
  await expect(page.getByTestId('cockpit-empty')).toBeVisible();
  await page
    .locator('[data-sidebar-shell]')
    .getByRole('button', { name: 'Plugins', exact: true })
    .click();
  await expectPage(page, 'plugins');
  await page.goBack();
  await expect(page).toHaveURL(/\/\?view=cockpit$/);
  await expect(page.getByTestId('cockpit-empty')).toBeVisible();
});

// 【補足】サイドバーから別セッション（previous-session）を開いたとき、読み込み API が 503 で
// 失敗しても URL はそのセッションのまま保たれ、もう一度クリックすると同じセッションの読み込みを
// 再試行して成功することを確認する（失敗時に元のセッションへ戻ったり新規作成したりしない）。
test('failed sidebar session keeps its URL and retry targets that session @smoke', async ({
  page,
  baseURL,
}) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installMockDaemon(page, scenario, { baseURL });
  let failLoad = true;
  const attempts: string[] = [];
  await page.route('**/session/previous-session/load', async (route) => {
    attempts.push(route.request().url());
    if (failLoad) {
      await route.fulfill({
        status: 503,
        json: { error: 'Target session temporarily unavailable' },
      });
    } else {
      await route.fallback();
    }
  });
  await page.goto(
    `/session/${scenario.sessionId}?language=en-US&instanceId=kept`,
  );
  await completeReplay(
    page,
    daemon,
    scenario.sessionId,
    scenario.events.length,
  );
  const target = page
    .locator('[data-sidebar-shell]')
    .getByText('Previous Session', { exact: true });
  await target.click();
  await expect(page).toHaveURL(/\/session\/previous-session\?instanceId=kept$/);
  await expect(
    page.getByText(/Target session temporarily unavailable/).first(),
  ).toBeVisible();
  expect(attempts).toHaveLength(1);
  failLoad = false;
  await target.click();
  await completeReplay(
    page,
    daemon,
    'previous-session',
    scenario.events.length,
  );
  expect(attempts).toHaveLength(2);
  await expect(page).toHaveURL(/\/session\/previous-session\?instanceId=kept$/);
  expect(
    daemon.requests.filter((r) => r.method === 'POST' && r.path === '/session'),
  ).toHaveLength(0);
});

test('host defaults keep existing page URLs while explicit lists still restrict routes', async ({
  page,
  baseURL,
}) => {
  // Thirteen full app boots against the dev server (one per mode/path pair,
  // plus the sidebar rewrites) need more than the default 60s on a loaded CI
  // host even when every assertion passes.
  //
  // 日本語
  // 開発サーバーに対してアプリを 13 回フル起動する（モードとパスの組ごとに 1 回、加えて
  // サイドバーによる URL 書き換え分）ため、すべてのアサーションが通っても、負荷の高い CI ホストでは
  // 既定の 60 秒では足りない。
  // 【補足】このテストの目的: ハーネスの sidebar モード（hidden / omitted / default）では
  // 既存の画面 URL（settings / plugins / goals）がそのまま有効であること、一方で live のように
  // 表示対象に含まれない画面は /agentic-code へ書き換えられ、項目を明示列挙した構成（explicit）
  // でも同様にルートが制限されることを確認する。
  test.setTimeout(120_000);
  await install(page, baseURL!);
  await page.route('**/agentic-code**', async (route) => {
    if (!route.request().isNavigationRequest()) return route.fallback();
    const response = await route.fetch({
      url: `${baseURL}/e2e/url-navigation-harness.html`,
    });
    await route.fulfill({ response });
  });
  for (const mode of ['hidden', 'omitted', 'default']) {
    for (const path of ['settings', 'plugins', 'goals']) {
      await page.goto(`/agentic-code/${path}?sidebar=${mode}`);
      await expectPage(page, path);
      await expect(page).toHaveURL(
        new RegExp(`/agentic-code/${path}\\?sidebar=${mode}$`),
      );
    }
    await page.goto(`/agentic-code/live?sidebar=${mode}`);
    await expect(page).toHaveURL(
      new RegExp(`/agentic-code\\?sidebar=${mode}$`),
    );
    await expect(page.getByTestId('inline-panel')).toHaveCount(0);
  }
  await page.goto('/agentic-code/live?sidebar=explicit');
  await expect(page).toHaveURL(/\/agentic-code\?sidebar=explicit$/);
  await expect(page.getByTestId('inline-panel')).toHaveCount(0);
});
