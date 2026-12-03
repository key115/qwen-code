import { expect, test } from '@playwright/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
} from './utils/mockDaemon';

// 【補足】このファイルの役割: セッション検索ダイアログ（「Search sessions」）を検証する Playwright E2E テスト。
// 検索は 2 段構え: (1) 手元にあるセッション一覧のタイトル等をブラウザー内で即時に絞り込む「ローカル一致」と、
// (2) デーモンの /sessions/search?q=... で会話本文まで探す「内容検索（content search）」。
// キーボード操作・フォーカス復帰・空状態・狭い画面、同じ ID を持つ別ワークスペースのセッションの区別、
// 独立セッション（standalone）への遷移、検索要求が遅延・失敗したときの古い結果の破棄を確認する。
// デーモンは ./utils/mockDaemon.ts のモック。スクリーンショットは .qwen/e2e-tests/ 以下に証跡として保存する。

// 【補足】`declare global` で、テスト用にブラウザーの window へ追加するプロパティの型を宣言する
// （TypeScript の宣言マージ。既存の Window インターフェースに項目を足す仕組みで、Java には無い）。
// 最後のテストで、遅延させた検索応答の状態をテストコード側から観測・操作するのに使う。
declare global {
  interface Window {
    __sessionSearchOldStarted?: boolean;
    __sessionSearchOldServed?: boolean;
    __releaseSessionSearchOld?: () => void;
  }
}

const cwd = '/tmp/qwen-web-shell-e2e';
const secondCwd = '/tmp/search-second';
const now = new Date().toISOString();
const output = '../../.qwen/e2e-tests/session-search-evidence';
// 【補足】セッション一覧の 1 件（DaemonSessionSummary 相当）を作る簡易ファクトリー。workspaceCwd は省略時 cwd。
const summary = (
  sessionId: string,
  displayName: string,
  workspaceCwd = cwd,
) => ({
  sessionId,
  displayName,
  workspaceCwd,
  createdAt: now,
  updatedAt: now,
  clientCount: 0,
  hasActivePrompt: false,
});

// 【補足】ライト/ダーク両テーマで同じ流れを検証する:
// 1. ダイアログを開くと入力欄にフォーカスがあり、最近のセッション 2 件が候補として出る。
// 2. ↓キーで選択が移り（aria-selected）、Escape で閉じると開いたボタンにフォーカスが戻る。
// 3. 'indexing' で内容検索がヒットし、本文の抜粋（snippet）が表示される。
// 4. 一致なしでは「No sessions found」の空状態になる。
// 5. 幅 390px でもダイアログが画面内に収まり、外側クリックで閉じる。ページの JS エラーが無いことも確認する。
// 内容検索 API は page.route で、'indexing' のときだけ 1 件返すよう差し替えている。
for (const theme of ['light', 'dark']) {
  test(`${theme}: modal, keyboard, focus, content search, empty state, narrow layout`, async ({
    page,
    baseURL,
  }) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await installMockDaemon(
      page,
      createWebShellDaemonScenario({
        sessions: [
          summary('alpha', 'Authentication architecture'),
          summary('beta', 'Build the onboarding flow'),
        ],
      }),
      { baseURL },
    );
    await page.route('**/sessions/search?*', async (route) => {
      const query = new URL(route.request().url()).searchParams.get('q');
      await route.fulfill({
        json: {
          results:
            query === 'indexing'
              ? [
                  {
                    session: summary(
                      'content-hit',
                      'Database performance review',
                    ),
                    snippet:
                      'The indexing pipeline batches updates every 500ms.',
                  },
                ]
              : [],
        },
      });
    });
    await page.goto(`/?theme=${theme}&language=en-US`, {
      waitUntil: 'domcontentloaded',
    });
    const trigger = page
      .getByRole('button', { name: 'Search sessions', exact: true })
      .first();
    await trigger.click();
    const dialog = page.getByRole('dialog', { name: 'Search sessions' });
    const input = dialog.getByRole('textbox', {
      name: 'Search sessions',
      exact: true,
    });
    await expect(dialog).toBeVisible();
    await expect(input).toBeFocused();
    await expect(dialog.getByRole('option')).toHaveCount(2);
    await page.screenshot({ path: `${output}/after-${theme}-recent.png` });
    await input.press('ArrowDown');
    await expect(dialog.getByRole('option').nth(1)).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await input.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(trigger).toBeFocused();
    await trigger.click();
    await input.fill('indexing');
    await expect(dialog.getByRole('option')).toHaveCount(1);
    await expect(
      dialog.getByText('The indexing pipeline batches updates every 500ms.'),
    ).toBeVisible();
    await page.screenshot({ path: `${output}/after-${theme}-content.png` });
    await input.fill('nothing-matches-here');
    await expect(dialog.getByRole('option')).toHaveCount(0);
    await expect(
      dialog.getByText('No sessions found', { exact: false }),
    ).toBeVisible();
    await page.screenshot({ path: `${output}/after-${theme}-empty.png` });
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(dialog).toBeVisible();
    const bounds = await dialog.boundingBox();
    expect(bounds!.x).toBeGreaterThanOrEqual(0);
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(390);
    await page.screenshot({ path: `${output}/after-${theme}-narrow.png` });
    await page.mouse.click(3, 3);
    await expect(dialog).toHaveCount(0);
    expect(errors).toEqual([]);
  });
}

// 【補足】セッション ID は全体で一意とは限らず「ワークスペース＋ID」で識別される（workspace-qualified）。
// 2 つのワークスペースに同じ 'same-id' があるとき、検索結果から Secondary 側を選ぶと、
// セッション読み込み要求（POST /session/same-id/load）のボディに secondary の cwd が入ることを検証する
// （cwd が無いと primary 側の同名セッションを開いてしまう）。
// また、ワークスペースに属さない独立セッション（standalone）を選ぶと ?context=standalone 付きで遷移することも確認する。
test('workspace-qualified identity and standalone search navigate correctly', async ({
  page,
  baseURL,
}) => {
  const scenario = createWebShellDaemonScenario({
    capabilities: {
      features: [
        'session_events',
        'permission_vote',
        'session_permission_vote',
        'session_scope_override',
        'session_source_metadata',
        'workspace_qualified_rest_core',
        'standalone_sessions_v1',
      ],
      workspaces: [
        { id: 'primary', cwd, primary: true, trusted: true },
        { id: 'secondary', cwd: secondCwd, primary: false, trusted: true },
      ],
    },
    sessions: [
      summary('same-id', 'Primary shared session'),
      summary('same-id', 'Secondary shared session', secondCwd),
    ],
    standaloneSessions: [
      {
        ...summary(
          'standalone-chat',
          'Independent planning',
          '/tmp/standalone/standalone-chat',
        ),
        sourceType: 'standalone',
        context: { kind: 'standalone' },
      },
    ],
  });
  const daemon = await installMockDaemon(page, scenario, { baseURL });
  await page.goto('/?language=en-US', { waitUntil: 'domcontentloaded' });
  const trigger = page
    .getByRole('button', { name: 'Search sessions', exact: true })
    .first();
  await trigger.click();
  const dialog = page.getByRole('dialog', { name: 'Search sessions' });
  await expect(dialog.getByText('Primary shared session')).toBeVisible();
  await expect(dialog.getByText('Secondary shared session')).toBeVisible();
  await expect(dialog.getByText('Independent planning')).toBeVisible();
  await dialog.getByRole('textbox').fill('Secondary');
  await expect(dialog.getByRole('option')).toHaveCount(1);
  await dialog.getByRole('textbox').press('Enter');
  await expect(dialog).toHaveCount(0);
  await expect
    .poll(
      () =>
        daemon.requests.find(
          (request) =>
            request.path === '/session/same-id/load' &&
            request.method === 'POST',
        )?.body,
    )
    .toMatchObject({ cwd: secondCwd });
  await expect(page).toHaveURL(/session\/same-id/);
  await page.goto('/?language=en-US', { waitUntil: 'domcontentloaded' });
  await trigger.click();
  await dialog.getByRole('textbox').fill('Independent');
  await dialog.getByRole('option').click();
  await expect(page).toHaveURL(/session\/standalone-chat\?context=standalone/);
});

// 【補足】ナビゲーションレールを折りたたんだ状態で、Home のホバープレビュー（ポップオーバー）から
// 検索ダイアログを開いた場合の検証。マウスがプレビューから離れてプレビューが閉じても、ダイアログは開いたまま
// 入力欄のフォーカスも保たれること、Escape 後のフォーカスが消えずに使える要素（検索ボタンか Home）に戻ること、
// リロード後もレールの折りたたみ状態が維持される（Home 列が非表示）ことを確認する。
test('collapsed preview keeps the search dialog open and restores usable focus', async ({
  page,
  baseURL,
}) => {
  await installMockDaemon(page, createWebShellDaemonScenario(), { baseURL });
  await page.goto('/?language=en-US', { waitUntil: 'domcontentloaded' });
  const rail = page.locator('[data-web-shell-navigation-rail]');
  const home = rail.locator('[data-web-shell-home-trigger]');
  await rail.getByRole('button', { name: 'Collapse', exact: true }).click();
  await home.hover();
  const preview = page.locator('[data-web-shell-home-popover]');
  const trigger = preview.getByRole('button', {
    name: 'Search sessions',
    exact: true,
  });
  await trigger.click();
  const dialog = page.getByRole('dialog', { name: 'Search sessions' });
  const input = dialog.getByRole('textbox');
  await expect(input).toBeFocused();
  await input.fill('e2e');
  await page.mouse.move(1200, 700);
  await expect(dialog.getByRole('option')).toHaveCount(1);
  await expect(input).toBeFocused();
  await input.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect
    .poll(() =>
      page.evaluate(() => document.activeElement?.getAttribute('aria-label')),
    )
    .toMatch(/Search sessions|Home/);
  await page.reload();
  await expect(page.locator('[data-web-shell-home-column]')).toBeHidden();
});

// 【補足】競合状態（race condition）の検証。手順:
// 1. 'old-query' の内容検索を保留させ（リストは aria-busy=true）、その間に 'Authentication' へ入力を変える。
// 2. 'Authentication' の内容検索は 503 で失敗するが、ローカル一致の 2 件は表示され、
//    「一部のセッションを検索できなかった」旨の注意が出る。
// 3. 保留していた 'old-query' の応答を後から返しても、その古い結果（Old stale match）は表示に混ざらない。
test('pending and failed content requests keep local matches and discard stale results', async ({
  page,
  baseURL,
}) => {
  await installMockDaemon(
    page,
    createWebShellDaemonScenario({
      sessions: [
        summary('alpha', 'Authentication architecture'),
        summary('beta', 'Authentication flow'),
      ],
    }),
    { baseURL },
  );
  // A real fetch is cancelled with the query change, so its route.fulfill can
  // never deliver the old body. Answer content search in page code and ignore
  // the abort signal so the old response actually reaches the hook; that is
  // the only way its stale-result guards can be observed.
  //
  // 日本語
  // 本物の fetch はクエリ変更とともにキャンセル（abort）されるので、route.fulfill では古い応答の本文を
  // 決して届けられない。そこで内容検索の応答をページ内のコードで返し、中断シグナル（AbortSignal）を無視して、
  // 古い応答が実際にフック（hook）まで届くようにする。古い結果を弾くガード処理を観測できるのはこの方法だけ。
  //
  // 【補足】addInitScript で window.fetch を差し替える。'old-query' の要求は Promise で止めておき、
  // window.__releaseSessionSearchOld() を呼ぶと解放して古い結果を返す。開始・応答済みのフラグを window に立て、
  // テスト側は page.evaluate でそれを読んで進行を同期する。
  await page.addInitScript(
    ({ staleSession }) => {
      const originalFetch = window.fetch.bind(window);
      const releases: Array<() => void> = [];
      window.__releaseSessionSearchOld = () => {
        for (const release of releases.splice(0)) release();
      };
      window.fetch = async (input, init) => {
        const request = new Request(input, init);
        const url = new URL(request.url);
        if (!url.pathname.endsWith('/sessions/search')) {
          return originalFetch(input, init);
        }
        const query = url.searchParams.get('q');
        if (query === 'old-query') {
          window.__sessionSearchOldStarted = true;
          await new Promise<void>((resolve) => releases.push(resolve));
          window.__sessionSearchOldServed = true;
          return new Response(
            JSON.stringify({
              results: [{ session: staleSession, snippet: 'old-query' }],
            }),
            { headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (query === 'Authentication') {
          return new Response(JSON.stringify({ error: 'Unavailable' }), {
            status: 503,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ results: [] }), {
          headers: { 'Content-Type': 'application/json' },
        });
      };
    },
    { staleSession: summary('stale-hit', 'Old stale match') },
  );
  await page.goto('/?language=en-US', { waitUntil: 'domcontentloaded' });
  await page
    .getByRole('button', { name: 'Search sessions', exact: true })
    .first()
    .click();
  const dialog = page.getByRole('dialog', { name: 'Search sessions' });
  const input = dialog.getByRole('textbox');
  await input.fill('old-query');
  await expect
    .poll(() => page.evaluate(() => window.__sessionSearchOldStarted === true))
    .toBe(true);
  await expect(dialog.getByRole('listbox')).toHaveAttribute(
    'aria-busy',
    'true',
  );
  await input.fill('Authentication');
  await expect(dialog.getByRole('option')).toHaveCount(2);
  await expect(dialog.getByRole('option').first()).toHaveText(
    /Authentication architecture/,
  );
  await expect(
    dialog.getByText('Some sessions could not be searched.'),
  ).toBeVisible();
  await page.evaluate(() => window.__releaseSessionSearchOld?.());
  await expect
    .poll(() => page.evaluate(() => window.__sessionSearchOldServed === true))
    .toBe(true);
  // ArrowDown re-renders the list only after the released response settled, so
  // a stale row that leaked into state has to surface here.
  // （↓キーで一覧が再描画されるのは、解放した応答の処理が落ち着いた後になる。古い行が状態に紛れ込んでいたら
  // ここで必ず表に出るので、件数が 2 件のままで Old stale match が無いことを確認する）
  await input.press('ArrowDown');
  await expect(dialog.getByRole('option').nth(1)).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await expect(dialog.getByRole('option')).toHaveCount(2);
  await expect(dialog.getByText('Old stale match')).toHaveCount(0);
  await expect(dialog.getByRole('listbox')).toHaveAttribute(
    'aria-busy',
    'false',
  );
});
