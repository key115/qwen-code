import { expect, test } from '@playwright/test';
import type { DaemonUpdateStatus } from '@qwen-code/sdk/daemon';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
} from './utils/mockDaemon';

// 【補足】このファイルの役割: Web Shell のサイドバー「More（更多）」メニューに出る
// デーモン（qwen serve）のアップデート操作を検証するデスクトップ向け Playwright E2E テスト。
// - デーモンが capability 'daemon_update' を申告したときだけ、UI は /daemon/update を問い合わせる。
// - 状態遷移: available（新版あり）→ POST /prepare で installing（裏でダウンロード）→ ready
//   →「更新」クリックで POST（再起動）→ restarting → 再起動後 up-to-date、ページ再読み込み。
// - canInstall: false の場合はワンクリック更新ではなく手動手順（npm コマンド）を表示する。
// - 多くのテストは中国語 UI（'更多'=More, '设置'=Settings, '更新'=Update, '收起'=折りたたむ）で動かす。
// モバイル版は ./web-shell.update.mobile.spec.ts。

// 【補足】自動インストール可能（canInstall: true）なら、UI はユーザー操作なしに POST /prepare で
// 新版をダウンロードし（ここでは「更新」ボタンはまだ出ない）、ready になって初めて More 内に
// 「更新」ボタンを Settings より上に表示する。クリックすると再起動 POST を 1 回だけ送り、
// 「重启中…（再起動中）」で無効化される。最後に再読み込み後も元の URL（#turn-2 付き）に戻ることを確認する。
test('downloads silently, shows an update action in More and restarts in place @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  scenario.capabilities.features.push('daemon_update');
  scenario.capabilities.qwenCodeVersion = '0.24.4';
  await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  let status: DaemonUpdateStatus = {
    state: 'available',
    currentVersion: '0.24.4',
    latestVersion: '0.24.6',
    canInstall: true,
  };
  let preparations = 0;
  let restarts = 0;
  // 【補足】状態を持つ /daemon/update モック。POST /prepare で installing、それ以外の POST
  // （再起動）で restarting に変える。POST には 202 Accepted（受け付けたが非同期で処理中）を返す。
  await page.route('**/daemon/update**', async (route) => {
    if (route.request().method() === 'POST') {
      if (route.request().url().endsWith('/prepare')) {
        preparations++;
        status = { ...status, state: 'installing', canInstall: false };
      } else {
        restarts++;
        status = { ...status, state: 'restarting' };
      }
    }
    await route.fulfill({
      status: route.request().method() === 'POST' ? 202 : 200,
      json: status,
    });
  });
  // 【補足】addInitScript() はページの読み込みのたび（再読み込み含む）にアプリより先に実行される
  // スクリプトを登録する。ここでは UI 言語を中国語に固定する。
  await page.addInitScript(() => {
    localStorage.setItem('qwen-code-web-shell-language', 'zh-CN');
  });
  const url = `/session/${scenario.sessionId}?language=zh-CN#turn-2`;
  await page.goto(url);
  const entry = page.locator('[data-web-shell-update]');
  await expect.poll(() => preparations).toBe(1);
  await expect(entry).toHaveCount(0);
  expect(restarts).toBe(0);
  // 【補足】ダウンロード完了を模して ready に変える。以降、More を開くと「更新」ボタンが出る。
  status = { ...status, state: 'ready' };
  await page.getByRole('button', { name: '更多', exact: true }).click();
  await expect(entry).toHaveAccessibleName('更新');
  await expect(entry).toBeVisible();
  const buttonBox = (await entry.boundingBox())!;
  const settingsBox = (await page
    .getByRole('button', { name: '设置', exact: true })
    .boundingBox())!;
  expect(buttonBox.width).toBeGreaterThan(100);
  expect(buttonBox.y + buttonBox.height).toBeLessThan(settingsBox.y);
  // 【補足】サイドバーを折りたたんで（收起）レール表示にしても、More から同じボタンに届き、
  // 余計な prepare / 再起動が発生しないことを確認する。
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: '收起', exact: true }).click();
  await page.getByRole('button', { name: '更多', exact: true }).click();
  await expect(entry).toBeVisible();
  expect(preparations).toBe(1);
  expect(restarts).toBe(0);
  const beforeRestartUrl = page.url();
  await entry.click();
  await expect(entry).toHaveAccessibleName('重启中…');
  await expect(entry).toBeDisabled();
  expect(restarts).toBe(1);
  await page.keyboard.press('Escape');
  await expect(entry).toHaveCount(0);
  // 【補足】再起動完了（up-to-date）を模すと、UI はそれを検知してページを再読み込みする。
  // load イベントを待ち、再起動前と同じ URL に戻っていることを確認する。
  status = { state: 'up-to-date', currentVersion: '0.24.6', canInstall: false };
  const reloaded = page.waitForEvent('load');
  await reloaded;
  await expect(page).toHaveURL(beforeRestartUrl);
  await expect(entry).toHaveCount(0);
  expect(preparations).toBe(1);
  expect(restarts).toBe(1);
});

// 【補足】サイドバー幅（localStorage に保存される値）を 220 / 343 / 360px と変えても、
// 「更新」ボタンが十分な幅（100px 超）を保ち、Settings より上に並ぶことを確認する。
// 220 は最小幅 276px に切り上げられる（expected: 276）。状態は ready で固定し、POST が
// 一度も送られない（勝手に再起動しない）ことも確認する。
test('keeps the update action above Settings across sidebar widths @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  scenario.capabilities.features.push('daemon_update');
  scenario.capabilities.qwenCodeVersion = '0.24.4';
  await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  let updatePosts = 0;
  await page.route('**/daemon/update**', async (route) => {
    if (route.request().method() === 'POST') {
      updatePosts++;
    }
    await route.fulfill({
      status: 200,
      json: {
        state: 'ready',
        currentVersion: '0.24.4',
        latestVersion: '0.24.6',
        canInstall: false,
      } satisfies DaemonUpdateStatus,
    });
  });
  await page.addInitScript(() => {
    localStorage.setItem('qwen-code-web-shell-language', 'zh-CN');
    if (!localStorage.getItem('qwen-code-web-shell-sidebar-width')) {
      localStorage.setItem('qwen-code-web-shell-sidebar-width', '220');
    }
  });
  await page.goto(`/session/${scenario.sessionId}?language=zh-CN#turn-2`);
  const sidebar = page.getByRole('complementary', { name: '工作区侧边栏' });
  const entry = page.locator('[data-web-shell-update]');
  const widths = [
    { stored: 220, expected: 276 },
    { stored: 343, expected: 343 },
    { stored: 360, expected: 360 },
  ];
  for (const [index, { stored, expected }] of widths.entries()) {
    if (index > 0) {
      await page.evaluate((sidebarWidth) => {
        localStorage.setItem(
          'qwen-code-web-shell-sidebar-width',
          String(sidebarWidth),
        );
      }, stored);
      await page.reload();
    }
    await expect(sidebar).toHaveCSS('width', `${expected}px`);
    await page.getByRole('button', { name: '更多', exact: true }).click();
    await expect(entry).toBeVisible();
    const buttonBox = (await entry.boundingBox())!;
    const settingsBox = (await page
      .getByRole('button', { name: '设置', exact: true })
      .boundingBox())!;
    expect(buttonBox.width).toBeGreaterThan(100);
    expect(buttonBox.y + buttonBox.height).toBeLessThan(settingsBox.y);
  }
  expect(updatePosts).toBe(0);
  await page.screenshot({ path: testInfo.outputPath('update-sidebar.png') });
});

// 【補足】daemon_update を申告しない古いデーモンでは、UI が /daemon/update を一度も呼ばず、
// 更新ボタンも出さないことを確認する（存在しない API を叩いてエラーを出さないための後方互換）。
test('older daemons do not expose update controls @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  let requests = 0;
  await page.route('**/daemon/update**', (route) => {
    requests++;
    return route.abort();
  });
  await page.goto(`/session/${scenario.sessionId}?language=en`);
  await page.getByRole('button', { name: 'More', exact: true }).click();
  await expect(
    page.getByRole('button', { name: 'Settings', exact: true }),
  ).toBeVisible();
  await expect(page.locator('[data-web-shell-update]')).toHaveCount(0);
  expect(requests).toBe(0);
});

// 【補足】再起動中はデーモンがセッションをまだ読み込んでおらず、イベント購読（/events）が
// 404 になりうる。その場合 UI はいったんトップ（/）へ退避するが、再起動完了後に
// 元のセッション URL へ戻ることを検証する。
// 手順:
// 1. fetch を差し替え、sessionStorage のフラグが立っている間だけ /events に 404 を返す。
// 2. 「Update」クリックで再起動 → フラグを立てて SSE をエラーにし、再接続で 404 を発生させる。
// 3. URL が / になり、更新ボタンが無効のままであることを確認。
// 4. フラグを外して up-to-date にすると再読み込みされ、元の URL に戻ることを確認。
test('returns to the original task after a restart-time session 404 @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  scenario.capabilities.features.push('daemon_update');
  scenario.capabilities.qwenCodeVersion = '0.24.4';
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  // Install before the SDK captures fetch; the mock SSE transport otherwise
  // answers every connection with 200, including while the daemon restarts.
  //
  // 日本語
  // SDK が fetch を取り込む前にこの差し替えを入れておく。そうしないとモックの SSE
  // トランスポートは、デーモン再起動中を含めてすべての接続に 200 を返してしまう。
  // 【補足】window.fetch をラップし、条件に合う要求だけ偽の 404 Response を返す。
  // sessionStorage を使うのは、テスト（Node 側）からページ内のフラグを切り替えるため。
  await page.addInitScript(() => {
    const originalFetch = window.fetch.bind(window);
    window.fetch = (input, init) => {
      const request = new Request(input, init);
      if (
        sessionStorage.getItem('restart-session-unavailable') === 'true' &&
        /^\/session\/[^/]+\/events$/.test(new URL(request.url).pathname)
      ) {
        sessionStorage.setItem('restart-session-404-observed', 'true');
        return Promise.resolve(
          new Response(JSON.stringify({ error: 'Session not found' }), {
            status: 404,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
      }
      return originalFetch(input, init);
    };
  });
  let status: DaemonUpdateStatus = {
    state: 'ready',
    currentVersion: '0.24.4',
    latestVersion: '0.24.6',
    canInstall: false,
  };
  let restarts = 0;
  await page.route('**/daemon/update**', async (route) => {
    if (route.request().method() === 'POST') {
      restarts++;
      status = { ...status, state: 'restarting' };
    }
    await route.fulfill({
      status: route.request().method() === 'POST' ? 202 : 200,
      json: status,
    });
  });
  await page.goto(`/session/${scenario.sessionId}?language=en`);
  await daemon.sse.waitForConnection(scenario.sessionId);
  const originalUrl = page.url();
  const entry = page.locator('[data-web-shell-update]');
  await page.getByRole('button', { name: 'More', exact: true }).click();
  await expect(entry).toHaveAccessibleName('Update');
  await entry.click();
  await expect(entry).toHaveAccessibleName('Restarting…');
  expect(restarts).toBe(1);

  await page.evaluate(() => {
    sessionStorage.setItem('restart-session-unavailable', 'true');
  });
  await daemon.sse.error('Daemon restarting');
  await expect
    .poll(() =>
      page.evaluate(() =>
        sessionStorage.getItem('restart-session-404-observed'),
      ),
    )
    .toBe('true');
  await expect.poll(() => new URL(page.url()).pathname).toBe('/');
  await expect(entry).toBeDisabled();
  await page.evaluate(() =>
    sessionStorage.removeItem('restart-session-unavailable'),
  );
  status = { state: 'up-to-date', currentVersion: '0.24.6', canInstall: false };
  await page.waitForEvent('load');
  await expect(page).toHaveURL(originalUrl);
  await expect(entry).toHaveCount(0);
  expect(restarts).toBe(1);
});

// 【補足】canInstall: false（例: グローバル npm でインストールされ書き込み権限が無い等）のとき、
// 「Update」は手動手順パネルを開くだけで、prepare / 再起動を呼ばないことを確認する。
// パネルが開いた直後や、コマンド文字列を選択したときに More メニューごと閉じてしまわないことも検証する。
test('shows manual update instructions when one-click is unavailable @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  scenario.capabilities.features.push('daemon_update');
  scenario.capabilities.qwenCodeVersion = '0.24.4';
  await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  let preparations = 0;
  let restarts = 0;
  await page.route('**/daemon/update**', async (route) => {
    if (route.request().method() === 'POST') {
      if (route.request().url().endsWith('/prepare')) preparations++;
      else restarts++;
    }
    await route.fulfill({
      json: {
        state: 'available',
        currentVersion: '0.24.4',
        latestVersion: '0.24.6',
        canInstall: false,
        instructions: [
          'Run the following to update:',
          '  npm install -g @qwen-code/qwen-code@0.24.6',
        ],
      } satisfies DaemonUpdateStatus,
    });
  });
  await page.goto(`/session/${scenario.sessionId}?language=en`);
  await page.getByRole('button', { name: 'More', exact: true }).click();
  const entry = page.locator('[data-web-shell-update]');
  await expect(entry).toHaveAccessibleName('Update');
  await expect(entry).toHaveAttribute('title', 'Update to v0.24.6 (manual)');
  await entry.click();
  const panel = page.locator('[data-web-shell-update-manual]');
  const more = page.locator('[data-web-shell-sidebar-more]');
  await expect(panel).toBeVisible();
  await expect(panel).toContainText(
    'npm install -g @qwen-code/qwen-code@0.24.6',
  );
  await expect(panel).toContainText('cannot be updated from the Web Shell');
  // The panel takes focus when it opens; an immediate visibility assertion
  // can observe the exit animation while the rail More menu dismisses both
  // layers. Wait past that window and require both to stay open.
  //
  // 日本語
  // パネルは開いた時点でフォーカスを取る。開いた直後に表示を確認すると、レールの More メニューが
  // 両方の層を閉じる退場アニメーション中の状態を見てしまうことがある。その時間帯を過ぎるまで待ち、
  // 両方が開いたままであることを要求する。
  await page.waitForTimeout(500);
  await expect(panel).toBeVisible();
  await expect(more).toBeVisible();
  // Selecting the command text is an outside interaction for More too.
  // コマンド文字列の選択は More メニューにとっても「外側の操作」になる（それでも閉じてはならない）。
  await panel.locator('pre').selectText();
  await page.waitForTimeout(200);
  await expect(panel).toBeVisible();
  await expect(more).toBeVisible();
  expect(preparations).toBe(0);
  expect(restarts).toBe(0);
  await page.screenshot({ path: testInfo.outputPath('update-manual.png') });
});

// 【補足】nightly 版のような長いバージョン文字列でも、狭いサイドバー（220px）の More メニューが
// 横にはみ出さず、バージョン表示は省略記号（text-overflow: ellipsis）で切られ、
// 「Update」ボタンは十分な幅を保つことを確認するレイアウトの回帰テスト。
test('nightly versions and update remain readable in More with a narrow sidebar', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const version = '0.24.6-nightly.20260926.a1b2c3d';
  scenario.capabilities.features.push('daemon_update');
  scenario.capabilities.qwenCodeVersion = version;
  await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await page.addInitScript(() =>
    localStorage.setItem('qwen-code-web-shell-sidebar-width', '220'),
  );
  await page.route('**/daemon/update**', (route) =>
    route.fulfill({
      json: {
        state: 'ready',
        currentVersion: version,
        latestVersion: '0.24.7',
        canInstall: false,
      },
    }),
  );
  await page.goto(`/session/${scenario.sessionId}?language=en`);
  await page.getByRole('button', { name: 'More', exact: true }).click();
  const button = page.getByRole('button', { name: 'Update', exact: true });
  await expect(button).toBeVisible();
  const buttonBox = (await button.boundingBox())!;
  expect(buttonBox.width).toBeGreaterThan(100);
  const badge = page.getByTitle(`Qwen Code v${version}`, { exact: true });
  await expect(badge).toHaveCSS('text-overflow', 'ellipsis');
  await expect(badge).toBeVisible();
  const menu = page.locator('[data-web-shell-sidebar-more]');
  expect(
    await menu.evaluate(
      (element) => element.scrollWidth <= element.clientWidth,
    ),
  ).toBe(true);
});
