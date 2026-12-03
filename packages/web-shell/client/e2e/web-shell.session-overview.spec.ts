import { expect, test } from '@playwright/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
} from './utils/mockDaemon';

// 【補足】このファイルの役割: 「Session Overview」パネル（全セッションを表形式で一覧し、状態の表示・
// 絞り込み・検索・名前変更・アーカイブ/削除・詳細ポップオーバーを行う画面）を検証する Playwright E2E テスト。
// 共通の beforeEach で、状態の異なる 4 セッション（承認待ち・質問待ち・実行中・アイドル）を持つ
// モックデーモン（./utils/mockDaemon.ts）を仕込み、More メニューからパネルを開いた状態で各テストを始める。
// フォーカス管理（キーボード操作・Escape でのフォーカス復帰）、名前変更中の操作の安定性、
// Shadow DOM や埋め込み時のポップオーバー配置など、アクセシビリティとレイアウトの回帰防止が中心。

const workspaceCwd = '/tmp/session-overview-e2e/project';
// 【補足】4 つの状態のセッションを定義し、.map で共通項目（ブランチ・PR・Issue 等）を付け足す。
// question-session だけ PR を 8 件持たせ、PR が多い行の表示も確認できるようにしている。
// PR 番号は 4567 + 行番号 + PR 番号×10 なので、例えば idle-session（index 3）の PR は #4570 になる（検索テストで使用）。
const sessions = [
  {
    sessionId: 'approval-session',
    displayName: 'Approve fixture',
    isWaitingForPermission: true,
    hasActivePrompt: true,
  },
  {
    sessionId: 'question-session',
    displayName: 'Question fixture',
    isWaitingForUserQuestion: true,
    hasActivePrompt: true,
  },
  {
    sessionId: 'running-session',
    displayName: 'Running fixture',
    hasActivePrompt: true,
  },
  {
    sessionId: 'idle-session',
    displayName: 'Idle fixture',
    hasActivePrompt: false,
  },
].map((session, index) => ({
  ...session,
  workspaceCwd,
  clientCount: 1,
  updatedAt: '2026-09-07T00:00:00.000Z',
  branch: {
    name:
      session.sessionId === 'idle-session'
        ? 'feature/idle-search'
        : 'feature/overview-preview',
    baseBranch: 'main',
  },
  prs: Array.from(
    { length: session.sessionId === 'question-session' ? 8 : 1 },
    (_, prIndex) => ({
      number: 4567 + index + prIndex * 10,
      url: `https://github.com/example/repo/pull/${4567 + index + prIndex * 10}`,
      state: 'open' as const,
      issues: [
        {
          number: 1234 + prIndex,
          url: `https://github.com/example/repo/issues/${1234 + prIndex}`,
          state: 'open' as const,
        },
      ],
    }),
  ),
}));

// 【補足】各テストの前に毎回実行される準備（JUnit の @BeforeEach 相当）。トップページを開き、
// More → Session Overview でパネルを開いて、承認待ちセッションの行が表示されるまで待つ。
test.beforeEach(async ({ page }, testInfo) => {
  const scenario = createWebShellDaemonScenario({
    workspaceCwd,
    sessionId: 'idle-session',
    displayName: 'Idle fixture',
    sessions,
    capabilities: {
      features: [
        'session_events',
        'session_source_metadata',
        'workspace_session_live_state',
        'session_archive',
        'workspace_session_metadata',
      ],
    },
  });
  await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'More', exact: true }).click();
  await page
    .getByRole('button', { name: 'Session Overview', exact: true })
    .click();
  await expect(
    page
      .locator('[data-web-shell-session-panel]')
      .getByRole('button', { name: 'Approve fixture', exact: true }),
  ).toBeVisible();
});

// 【補足】コンパクト表示の基本検証:
// - Session ID 列は出さず、4 つの状態がそれぞれ正しいラベル（と title 属性）で表示される。
// - 実行中や対応待ちのセッションはアーカイブ・削除できない（ボタンが disabled）。
// - チェックボックスで選択するとフッターに一括操作（Open in new tab）が出る。
// - 「Needs attention」で絞り込むと、表示外になった行の選択は解除される（見えない行を誤操作しないため）。
// - 検索はブランチ名・PR 番号・セッション ID・タイトルのいずれでもヒットする。
test('compact overview distinguishes states and filters checkbox selection @smoke', async ({
  page,
}) => {
  const panel = page.locator('[data-web-shell-session-panel]');
  await expect(
    panel.getByRole('columnheader', { name: 'Session ID' }),
  ).toHaveCount(0);
  for (const [status, label] of [
    ['needsApproval', 'Needs approval'],
    ['askUserQuestion', 'User input needed'],
    ['running', 'Running'],
    ['idle', 'Idle'],
  ] as const) {
    await expect(
      panel.locator(`[data-web-shell-session-status="${status}"]`),
    ).toHaveText(label);
    await expect(
      panel.locator(`[data-web-shell-session-status="${status}"]`),
    ).toHaveAttribute('title', label);
  }
  for (const name of [
    'Approve fixture',
    'Question fixture',
    'Running fixture',
  ]) {
    const row = panel.getByRole('row').filter({ hasText: name });
    await expect(
      row.getByRole('button', { name: 'Archive', exact: true }),
    ).toBeDisabled();
    await expect(
      row.getByRole('button', { name: 'Delete', exact: true }),
    ).toBeDisabled();
  }
  await expect(
    panel
      .locator('[data-web-shell-session-footer]')
      .getByRole('button', { name: 'Open in new tab', exact: true }),
  ).toHaveCount(0);
  await panel
    .getByRole('checkbox', { name: 'Select Idle fixture', exact: true })
    .check();
  await expect(
    panel
      .locator('[data-web-shell-session-footer]')
      .getByRole('button', { name: 'Open in new tab', exact: true }),
  ).toBeVisible();
  await expect(panel).toBeVisible();
  const filters = panel.getByRole('group', {
    name: 'Filter by session status',
  });
  await filters.getByRole('button', { name: /Needs attention/ }).click();
  await expect(panel.locator('[data-web-shell-session-title]')).toHaveCount(2);
  await expect(panel.getByRole('checkbox', { checked: true })).toHaveCount(0);
  await filters.getByRole('button', { name: /All/ }).click();
  const search = panel.getByRole('textbox', {
    name: 'Search title, branch, PR or ID…',
  });
  for (const query of [
    'feature/idle-search',
    '#4570',
    'idle-session',
    'Idle fixture',
  ]) {
    await search.fill(query);
    await expect(panel.locator('[data-web-shell-session-title]')).toHaveText([
      'Idle fixture',
    ]);
  }
  await search.fill('');
  await expect(panel.locator('[data-web-shell-session-title]')).toHaveCount(4);
});

// 【補足】タイトルにホバーすると詳細ポップオーバー（role="dialog"）が出て、作業ディレクトリ・ブランチ・状態・
// セッション ID を表示し、ID をクリップボードにコピーできること、PR/Issue リンクは新しいタブ（popup）で
// 開いてパネルは開いたままであることを検証する。外部の GitHub URL は context.route で偽の応答を返し、
// 実際のネットワークに出ないようにしている。
test('title hover exposes full metadata, permits copy, and links keep overview open @smoke', async ({
  page,
  context,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await context.route('https://github.com/example/repo/**', (route) =>
    route.fulfill({ body: 'Synthetic external destination' }),
  );
  const panel = page.locator('[data-web-shell-session-panel]');
  const title = panel.getByRole('button', {
    name: 'Approve fixture',
    exact: true,
  });
  await title.hover();
  const dialog = page.getByRole('dialog', {
    name: 'Approve fixture',
    exact: true,
  });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText(workspaceCwd);
  await expect(dialog).toContainText('feature/overview-preview');
  await expect(dialog).toContainText('Needs approval');
  await expect(dialog.locator('[data-web-shell-session-id]')).toHaveText(
    'approval-session',
  );
  await dialog.locator('[data-web-shell-session-id-copy]').click();
  await expect(dialog).toContainText('Session ID copied');
  await expect
    .poll(() => page.evaluate(() => navigator.clipboard.readText()))
    .toBe('approval-session');
  await expect(panel).toBeVisible();
  await expect(panel.getByRole('checkbox', { checked: true })).toHaveCount(0);
  const popupPromise = page.waitForEvent('popup');
  await dialog.getByRole('link', { name: /Pull Request #4567/ }).click();
  const popup = await popupPromise;
  await expect(popup).toHaveURL('https://github.com/example/repo/pull/4567');
  await popup.close();
  await expect(panel).toBeVisible();
  await title.hover();
  await expect(
    dialog.getByRole('link', { name: /Issue #1234/ }),
  ).toHaveAttribute('href', 'https://github.com/example/repo/issues/1234');
});

// 【補足】キーボード操作のアクセシビリティ: 「Details for ...」ボタンを Enter で開くと、詳細内の
// コピーボタンにフォーカスが移り（低い画面でも表示範囲内）、Escape で閉じると元のボタンにフォーカスが戻り、
// セッションへの遷移は起きないことを検証する。
test('details button supports keyboard and Escape restores focus without navigating @smoke', async ({
  page,
}) => {
  const panel = page.locator('[data-web-shell-session-panel]');
  await page.setViewportSize({ width: 900, height: 420 });
  const button = panel.getByRole('button', {
    name: 'Details for Question fixture',
  });
  await button.press('Enter');
  const dialog = page.getByRole('dialog', {
    name: 'Question fixture',
    exact: true,
  });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText('User input needed');
  await expect(
    dialog.locator('[data-web-shell-session-id-copy]'),
  ).toBeFocused();
  await expect(
    dialog.locator('[data-web-shell-session-id-copy]'),
  ).toBeInViewport();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(button).toBeFocused();
  await expect(panel).toBeVisible();
  await button.click();
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
});

// 【補足】行（チェックボックス以外の部分）をクリックすると、選択ではなくそのセッションを開き、パネルが閉じる。
test('row opens a session without selecting it @smoke', async ({ page }) => {
  const panel = page.locator('[data-web-shell-session-panel]');
  const idle = panel.getByRole('row').filter({ hasText: 'Idle fixture' });
  await idle.locator('[data-web-shell-session-status]').click();
  await expect(panel).toHaveCount(0);
  await expect(page).toHaveURL(/\/session\/idle-session/);
});

// 【補足】行内のテキストをドラッグ選択しても行クリック扱い（セッションを開く）にならずパネルが残ること、
// 名前変更の入力中に同じ行の別のセルをクリックしても下書きが消えずフォーカスも保たれること、
// さらに他の行のチェックボックスはクリックが正しく効くことを検証する。
test('keeps text selection and rename drafts in the overview @smoke', async ({
  page,
}) => {
  const panel = page.locator('[data-web-shell-session-panel]');
  const idle = panel.getByRole('row').filter({
    has: page.getByRole('checkbox', {
      name: 'Select Idle fixture',
      exact: true,
    }),
  });
  const workspace = await idle
    .locator('[data-web-shell-session-workspace]')
    .boundingBox();
  const branch = await idle
    .locator('[data-web-shell-session-git]')
    .boundingBox();
  expect(workspace).not.toBeNull();
  expect(branch).not.toBeNull();
  await page.mouse.move(workspace!.x + 2, workspace!.y + workspace!.height / 2);
  await page.mouse.down();
  await page.mouse.move(
    branch!.x + branch!.width / 2,
    branch!.y + branch!.height / 2,
    { steps: 10 },
  );
  await page.mouse.up();
  await expect(panel).toBeVisible();
  expect(await page.evaluate(() => window.getSelection()?.isCollapsed)).toBe(
    false,
  );
  await page.evaluate(() => window.getSelection()?.removeAllRanges());
  await idle.getByRole('button', { name: 'Rename', exact: true }).click();
  const editor = idle.getByRole('textbox', { name: 'Rename: Idle fixture' });
  await editor.fill('Unsaved rename');
  await idle
    .locator('td')
    .nth(2)
    .click({ position: { x: 130, y: 20 } });
  await expect(panel).toBeVisible();
  await expect(editor).toBeFocused();
  await expect(editor).toHaveValue('Unsaved rename');
  // Controls in other rows still take their click: the blur-cancel re-render
  // must not detach the pressed node before mouseup.
  // （他の行のコントロールはクリックを受け取れること。フォーカス喪失（blur）による名前変更キャンセルの
  // 再描画が、mousedown された要素を mouseup より前に DOM から外してはならない。外れると click イベントが発生しない）
  const approveCheckbox = panel.getByRole('checkbox', {
    name: 'Select Approve fixture',
    exact: true,
  });
  await approveCheckbox.click();
  await expect(approveCheckbox).toBeChecked();
  await expect(editor).toHaveValue('Unsaved rename');
  await editor.press('Escape');
  await expect(editor).toHaveCount(0);
});

// 【補足】キーボードで開いた詳細ポップオーバーが、別のタイトルへのホバーで別の詳細に置き換わるとき、
// 古い詳細は閉じて同時に 1 つしか開かず、フォーカスは消えずにホバーしたタイトルへ移ること、
// マウスを離して詳細が閉じた後も Tab で次の要素（その行の PR リンク）へ自然に進めることを検証する。
test('reopened details yield focus when another title replaces them @smoke', async ({
  page,
}) => {
  const panel = page.locator('[data-web-shell-session-panel]');
  const detailsButton = panel.getByRole('button', {
    name: 'Details for Idle fixture',
  });
  const outgoing = page.getByRole('dialog', {
    name: 'Idle fixture',
    exact: true,
    includeHidden: true,
  });
  await detailsButton.click();
  await expect(outgoing).toBeVisible();
  await expect(
    outgoing.locator('[data-web-shell-session-id-copy]'),
  ).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(outgoing).toHaveCount(0);
  await expect(detailsButton).toBeFocused();
  await detailsButton.press('Enter');
  await expect(outgoing).toBeVisible();
  await expect(
    outgoing.locator('[data-web-shell-session-id-copy]'),
  ).toBeFocused();
  await panel
    .getByRole('button', { name: 'Approve fixture', exact: true })
    .hover();
  await expect(
    page.getByRole('dialog', { name: 'Approve fixture', exact: true }),
  ).toBeVisible();
  await expect(outgoing).toHaveCount(0);
  await expect(page.getByRole('dialog')).toHaveCount(1);
  await expect(
    page.getByRole('dialog', { name: 'Approve fixture', exact: true }),
  ).toHaveAttribute('data-state', 'open');
  const title = panel.getByRole('button', {
    name: 'Approve fixture',
    exact: true,
  });
  await expect(title).toBeFocused();
  await page.mouse.move(0, 0);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(title).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(
    panel
      .getByRole('row')
      .filter({
        has: page.getByRole('button', { name: 'Approve fixture', exact: true }),
      })
      .getByRole('link', { name: /#4567/ }),
  ).toBeFocused();
});

// 【補足】フッターが通常配置（static、高い画面）と画面下に固定（sticky、低い画面）の 2 パターンで、
// 名前変更の入力中にフッターの Archive ボタンを（下端ぎりぎり・上端付近の 2 か所で）クリックしたとき:
// - 名前変更はキャンセルされ、行の高さが変わらない（高さが変わるとボタンが動いてクリックが外れる）。
// - Archive のクリックは確実に届き、確認ダイアログ（alertdialog）が出る。
// - 未保存の名前は保存されない（PATCH /session/idle-session/metadata が 0 件）。
for (const footerPosition of ['static', 'sticky'] as const) {
  test(`keeps footer Archive clickable when canceling a rename with a ${footerPosition} footer @smoke`, async ({
    page,
  }) => {
    await page.setViewportSize({
      width: 1440,
      height: footerPosition === 'sticky' ? 420 : 1000,
    });
    const renameRequests: string[] = [];
    page.on('request', (request) => {
      if (
        request.method() === 'PATCH' &&
        new URL(request.url()).pathname.endsWith(
          '/session/idle-session/metadata',
        )
      ) {
        renameRequests.push(request.url());
      }
    });
    const panel = page.locator('[data-web-shell-session-panel]');
    const row = panel.getByRole('row', { includeHidden: true }).filter({
      has: page.getByRole('checkbox', {
        name: 'Select Idle fixture',
        exact: true,
        includeHidden: true,
      }),
    });
    await row.getByRole('checkbox').click();
    const footer = panel.locator('[data-web-shell-session-footer]');
    await expect(footer).toHaveCSS('position', footerPosition);
    const archive = footer.getByRole('button', {
      name: 'Archive',
      exact: true,
    });
    await expect(archive).toBeEnabled();

    // Preserve the fixture's resting density as well as rename stability.
    // （名前変更時の安定性だけでなく、フィクスチャの通常時の行の高さ（密度）も維持されていることを確認する）
    const restingRow = await row.boundingBox();
    expect(restingRow).not.toBeNull();
    expect(restingRow!.height).toBe(68.5);

    for (const edge of ['bottom', 'top']) {
      await row.getByRole('button', { name: 'Rename', exact: true }).click();
      const editor = panel.locator('input[aria-label="Rename: Idle fixture"]');
      await editor.fill('Unsaved rename');
      await expect(editor).toBeFocused();
      const editingRow = await row.boundingBox();
      expect(editingRow).not.toBeNull();
      const bounds = await archive.boundingBox();
      expect(bounds).not.toBeNull();
      await page.mouse.click(
        bounds!.x + bounds!.width / 2,
        edge === 'bottom' ? bounds!.y + bounds!.height - 1 : bounds!.y + 4,
      );
      await expect(editor).toHaveCount(0);
      const canceledRow = await row.boundingBox();
      expect(canceledRow).not.toBeNull();
      expect(canceledRow!.height).toBe(editingRow!.height);
      const confirmation = page.getByRole('alertdialog');
      await expect(confirmation).toBeVisible();
      await confirmation.getByRole('button', { name: /^cancel$/i }).click();
      await expect(confirmation).toHaveCount(0);
      expect(renameRequests).toEqual([]);
    }
  });
}

test.describe('sorting during rename', () => {
  // These tests boot the app twice — once in beforeEach and once with their
  // own scenario — so they need the same budget as the shadow-portal test.
  //
  // 日本語
  // これらのテストはアプリを 2 回起動する（beforeEach で 1 回、各テスト独自のシナリオでもう 1 回）ので、
  // shadow-portal のテストと同じ時間予算（120 秒）が必要。
  //
  // 【補足】検証内容: 名前変更の入力中に Time 列で並び替えると、入力はキャンセルされ、フォーカスは並び替えボタンに
  // 残り、Tab で表の最初のチェックボックスへ進めること。11 件（ページサイズ 10 を超えて 2 ページ目に回る）でも
  // 編集中だった行がページ外に移ってキーボード操作が壊れないことを確認する。
  // ページサイズは localStorage の 'qwen-web-shell-session-overview-page-size' で 10 に固定している。
  test.describe.configure({ timeout: 120_000 });

  for (const count of [4, 11]) {
    test(`sorting during rename preserves keyboard navigation with ${count} sessions @smoke`, async ({
      page,
    }, testInfo) => {
      const scenario = createWebShellDaemonScenario({
        workspaceCwd,
        sessionId: 'sort-0',
        sessions: Array.from({ length: count }, (_, index) => ({
          sessionId: `sort-${index}`,
          workspaceCwd,
          displayName: `Sort session ${index}`,
          updatedAt: new Date(Date.UTC(2026, 8, 20 - index)).toISOString(),
        })),
        capabilities: {
          features: [
            'session_events',
            'session_source_metadata',
            'workspace_session_metadata',
          ],
        },
      });
      await installMockDaemon(page, scenario, {
        baseURL: String(testInfo.project.use.baseURL),
      });
      await page.evaluate(() =>
        localStorage.setItem('qwen-web-shell-session-overview-page-size', '10'),
      );
      await page.goto('/');
      await page.getByRole('button', { name: 'More', exact: true }).click();
      await page
        .getByRole('button', { name: 'Session Overview', exact: true })
        .click();
      const panel = page.locator('[data-web-shell-session-panel]');
      await panel
        .getByRole('row')
        .filter({ hasText: 'Sort session 0' })
        .getByRole('button', { name: 'Rename', exact: true })
        .click();
      const editor = panel.getByRole('textbox', {
        name: 'Rename: Sort session 0',
        exact: true,
      });
      await editor.fill('Unsaved name');
      const sort = panel.getByRole('button', { name: 'Time', exact: true });
      await sort.click();
      await expect(
        panel.getByRole('columnheader', { name: 'Time', exact: true }),
      ).toHaveAttribute('aria-sort', 'ascending');
      await expect(editor).toHaveCount(0);
      await expect(sort).toBeFocused();
      await expect(
        panel.getByRole('button', { name: 'Sort session 0', exact: true }),
      ).toHaveCount(count === 4 ? 1 : 0);
      await page.keyboard.press('Tab');
      await expect(
        panel.locator('tbody').getByRole('checkbox').first(),
      ).toBeFocused();
    });
  }
});

// 【補足】検索欄にフォーカスがある状態でタイトルにホバーして詳細が出ても、フォーカスを奪わない
// （入力中の文字が詳細側に入ってしまわない）こと、入力を続けると詳細が閉じることを検証する。
test('hover details preserve a focused search field @smoke', async ({
  page,
}) => {
  const panel = page.locator('[data-web-shell-session-panel]');
  const search = panel.getByRole('textbox', {
    name: 'Search title, branch, PR or ID…',
  });
  await search.focus();
  await panel
    .getByRole('button', { name: 'Approve fixture', exact: true })
    .hover();
  await expect(
    page.getByRole('dialog', { name: 'Approve fixture', exact: true }),
  ).toBeVisible();
  await expect(search).toBeFocused();
  await search.fill('Running fixture');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(search).toBeFocused();
});

test.describe('shadow portal details', () => {
  // Boots the app twice (beforeEach on '/', then the shadow-DOM harness),
  // which one-core contention stretches past the suite's 60s ceiling.
  // describe-scoped so the 120s covers the beforeEach boot. #17063 raised it,
  // #17067 withdrew the raise when its failure proved to be a deterministic
  // More-locator timeout; this re-lands it for boot cost only. The budget buys
  // reaching the assertions, not their outcome under load: a background
  // refresh can remount the row and drop focus to <body>, and the copy button
  // can resolve outside the shadow root (#17547).
  //
  // 日本語
  // アプリを 2 回起動する（beforeEach で '/'、その後 Shadow DOM のハーネス）ため、CPU 1 コアでの競合下では
  // スイート既定の 60 秒上限を超えてしまう。beforeEach の起動も含めて 120 秒を適用するため describe 単位で設定する。
  // #17063 でこの延長を入れ、#17067 では失敗原因が More ロケーターの決定的なタイムアウトだと判明したため延長を取り下げた。
  // 今回は起動コストのためだけに再導入する。この時間予算は「アサーションに到達する」ためのもので、
  // 負荷下での結果を保証するものではない: バックグラウンドの再取得で行が再マウントされフォーカスが <body> に落ちたり、
  // コピーボタンが shadow root の外で解決されたりすることがある（#17547）。
  test.describe.configure({ timeout: 120_000 });

  // 【補足】Web Shell を Shadow DOM 内に埋め込んだハーネスページで、詳細ポップオーバーが shadow root 内の
  // ポータルに描画され（getRootNode() が ShadowRoot）、ホバーでの置き換えやフォーカスの扱いが
  // 通常ページと同じになることを検証する。
  test('shadow portal details keep focus in the overview after hover replacement @smoke', async ({
    page,
  }) => {
    await page.goto('/e2e/session-overview-shadow-dom.html');
    // A footer-only shell renders footer actions inline; there is no More menu.
    // （フッターだけのシェルではフッターの操作がその場に並ぶので、More メニューは無い）
    await page
      .getByRole('button', { name: 'Session Overview', exact: true })
      .click();
    const panel = page.locator('[data-web-shell-session-panel]');
    await panel
      .getByRole('button', { name: 'Details for Idle fixture' })
      .click();
    const copy = page.getByRole('button', { name: 'Copy session ID' });
    await expect(copy).toBeFocused();
    expect(
      await copy.evaluate(
        (element) => element.getRootNode() instanceof ShadowRoot,
      ),
    ).toBe(true);
    const title = panel.getByRole('button', {
      name: 'Approve fixture',
      exact: true,
    });
    await title.hover();
    await expect(page.getByRole('dialog')).toHaveCount(1);
    await expect(
      page.getByRole('dialog', { name: 'Approve fixture', exact: true }),
    ).toHaveAttribute('data-state', 'open');
    await expect(title).toBeFocused();
    await page.mouse.move(0, 0);
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(title).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(panel.getByRole('link', { name: /#4567/ })).toBeFocused();
    const search = panel.getByRole('textbox', {
      name: 'Search title, branch, PR or ID…',
    });
    await search.focus();
    await title.hover();
    await expect(
      page.getByRole('dialog', { name: 'Approve fixture', exact: true }),
    ).toHaveAttribute('data-state', 'open');
    await expect(search).toBeFocused();
  });
});

// 【補足】Web Shell のルート要素を固定位置・800x420px に縮めて「他ページへの埋め込み」を再現し、
// 詳細ポップオーバーがシェルの矩形からはみ出さず（誤差 1px まで許容）、Web Shell 専用のポータルルート
// （data-web-shell-portal-root）内に描画されることを検証する。ポータルが document.body 直下だと
// 埋め込み先ページのスタイルの影響を受けたり、シェルの外に表示されたりしてしまうため。
test('overview details stay inside an embedded shell @smoke', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  const shell = page.locator('[data-web-shell-root]');
  await shell.evaluate((element) =>
    Object.assign((element as HTMLElement).style, {
      position: 'fixed',
      inset: '140px auto auto 180px',
      width: '800px',
      height: '420px',
      minHeight: '0',
    }),
  );
  await page
    .getByRole('button', { name: 'Details for Question fixture', exact: true })
    .click();
  const dialog = page.getByRole('dialog', {
    name: 'Question fixture',
    exact: true,
  });
  await expect(dialog).toBeVisible();
  await expect
    .poll(async () => {
      const bounds = await shell.boundingBox();
      const details = await dialog.boundingBox();
      return (
        !!bounds &&
        !!details &&
        details.x >= bounds.x - 1 &&
        details.y >= bounds.y - 1 &&
        details.x + details.width <= bounds.x + bounds.width + 1 &&
        details.y + details.height <= bounds.y + bounds.height + 1
      );
    })
    .toBe(true);
  expect(
    await dialog.evaluate(
      (element) => element.closest('[data-web-shell-portal-root]') !== null,
    ),
  ).toBe(true);
});

// 【補足】幅 499px で表が横スクロールになるとき、左端に固定（pinned / sticky）されたタイトル列の
// 状態キュー（承認待ち・質問待ち・実行中）が、スクロール位置が左端でも右端でも見えていて、
// 他の列に覆われていない（elementFromPoint で自分自身が返る）ことを検証する。アイドルにはキューを出さない。
test('attention cues stay visible in the pinned title at narrow widths @smoke', async ({
  page,
}) => {
  await page.setViewportSize({ width: 499, height: 720 });
  const panel = page.locator('[data-web-shell-session-panel]');
  const scroller = panel.locator('[data-slot="table-container"]');
  for (const position of ['start', 'end'] as const) {
    await scroller.evaluate((element, position) => {
      element.scrollLeft = position === 'start' ? 0 : element.scrollWidth;
    }, position);
    if (position === 'start') {
      await expect
        .poll(() => scroller.evaluate((element) => element.scrollLeft))
        .toBe(0);
    } else {
      await expect
        .poll(() => scroller.evaluate((element) => element.scrollLeft))
        .toBeGreaterThan(0);
    }
    for (const [status, label] of [
      ['needsApproval', 'Needs approval'],
      ['askUserQuestion', 'User input needed'],
      ['running', 'Running'],
    ] as const) {
      const cue = panel.locator(
        `[data-web-shell-session-status-cue="${status}"]`,
      );
      await expect(cue).toBeVisible();
      await expect(cue).toHaveAttribute('title', label);
      await expect
        .poll(() =>
          cue.evaluate((element) => {
            const rect = element.getBoundingClientRect();
            return element.contains(
              document.elementFromPoint(
                rect.x + rect.width / 2,
                rect.y + rect.height / 2,
              ),
            );
          }),
        )
        .toBe(true);
    }
  }
  await expect(
    panel.locator('[data-web-shell-session-status-cue="idle"]'),
  ).toHaveCount(0);
});
