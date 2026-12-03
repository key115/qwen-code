import {
  expect,
  test,
  type Locator,
  type Page,
  type TestInfo,
} from '@playwright/test';
import { COLLAPSED_SESSION_SECTIONS_STORAGE_KEY } from '../components/sidebar/collapsedSessionSections';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  type MockDaemonController,
  type WebShellDaemonScenario,
} from './utils/mockDaemon';

// 【補足】このファイルの役割: サイドバーのセッション一覧に関する E2E テスト。
// 1. セッショングループ（例: "Backend"）を折りたたんだ状態が localStorage に保存され、
//    リロード後も復元されること（保存キーは components/sidebar/collapsedSessionSections.ts の
//    COLLAPSED_SESSION_SECTIONS_STORAGE_KEY）。
// 2. 非常に長いタイトル・パス・ID・ブランチ名を持つセッションの詳細ポップオーバーが、
//    狭い Web Shell の枠からはみ出さず、折り返して全文表示されること。
// utils/mockDaemon.ts のモックデーモンでセッション一覧/グループ情報を返し、実デーモン無しで動かす。

// 【補足】折り返し確認用の長いブランチ名。createOrganizedScenario() の現在セッションに設定される。
const longBranch =
  'feature/session-details-with-a-very-long-branch-name-for-constrained-viewports';

// 【補足】折りたたみ状態の永続化テスト:
// グループ見出しボタンの aria-expanded が true → クリックで false になり、中のセッションが隠れる。
// localStorage には ['group:<グループID>'] の JSON 配列が書かれ、リロード後も折りたたまれたまま。
// グループに属さない "Ungrouped" セクションは影響を受けないことも確認する。
test('persists collapsed session groups across reload @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createOrganizedScenario();
  const daemon = await installScenario(page, scenario, testInfo);

  await gotoSession(page, scenario, daemon);

  const backendSection = page.locator('section[aria-label="Backend"]');
  const backendHeader = backendSection.getByRole('button', {
    name: /^Backend/,
  });
  await expect(backendHeader).toHaveAttribute('aria-expanded', 'true');
  await expect(backendSection).toContainText('API review');

  await backendHeader.click();
  await expect(backendHeader).toHaveAttribute('aria-expanded', 'false');
  await expect(backendSection).not.toContainText('API review');
  // 【補足】expect.poll() は値が期待どおりになるまで関数を繰り返し呼ぶ（非同期な保存処理を待つため）。
  // page.evaluate() の第 2 引数はブラウザ側コールバックの引数として渡される。
  await expect
    .poll(async () =>
      page.evaluate(
        (key) => window.localStorage.getItem(key),
        COLLAPSED_SESSION_SECTIONS_STORAGE_KEY,
      ),
    )
    .toBe(JSON.stringify(['group:group-backend']));

  // 【補足】リロードで React の状態は消えるので、ここで折りたたまれていれば localStorage から復元されたと言える。
  // リロード後は SSE 接続が張り直されるので、もう一度 replay 完了イベントを送る必要がある。
  await page.reload();
  await expect(
    page.locator('[data-web-shell-root]:not([data-web-shell-gate])'),
  ).toBeVisible();
  await completeReplay(
    page,
    daemon,
    scenario.sessionId,
    scenario.events.length,
  );

  const backendAfterReload = page.locator('section[aria-label="Backend"]');
  const backendHeaderAfterReload = backendAfterReload.getByRole('button', {
    name: /^Backend/,
  });
  await expect(backendHeaderAfterReload).toHaveAttribute(
    'aria-expanded',
    'false',
  );
  await expect(backendAfterReload).not.toContainText('API review');
  await expect(page.locator('section[aria-label="Ungrouped"]')).toContainText(
    'Release notes',
  );
});

// 【補足】長いセッション詳細のレイアウトテスト:
// 1. 700x500 で開き、メニューを開いてセッションタイトルにホバーし、詳細ダイアログを表示する。
// 2. ダイアログが Web Shell ルート要素の矩形内に収まることを確認（expectDetailsInsideRoot）。
// 3. さらに狭い 620x400、520x320 でも収まり、「Copy session ID」ボタンへスクロールで到達できること。
// 4. タイトル/ワークスペース/セッション ID/ブランチの各要素が複数行に折り返し、縦横とも切れていないこと。
// 5. ダイアログのスクロール要素に overscroll-behavior-y: contain が付き、スクロールが背面に連鎖しないこと。
// 6. コピー操作後に "Session ID copied" が表示され、その後もはみ出さないこと。
test('keeps long session details inside a constrained WebShell @smoke', async ({
  page,
}, testInfo) => {
  const longTitle = 'longunbrokensessiontitle'.repeat(24);
  const scenario = createOrganizedScenario(longTitle);
  const daemon = await installScenario(page, scenario, testInfo);

  await page.setViewportSize({ width: 700, height: 500 });
  await gotoSession(page, scenario, daemon);

  const webShellRoot = page.locator(
    '[data-web-shell-root]:not([data-web-shell-gate])',
  );
  await page.getByRole('button', { name: 'Toggle menu' }).click();
  const sessionTitle = webShellRoot.getByText(longTitle, { exact: true });
  await expect(sessionTitle).toBeVisible();

  await sessionTitle.hover();
  const details = page.getByRole('dialog', { name: longTitle });
  const title = details.getByText(longTitle, { exact: true });
  const copyAction = details.getByRole('button', {
    name: 'Copy session ID',
  });
  await expect(details).toBeVisible();
  await expect(title).toHaveText(longTitle);
  await expect(copyAction).toBeVisible();
  await expect(
    details.getByText(scenario.sessionId, { exact: true }),
  ).toBeVisible();

  await expectDetailsInsideRoot(webShellRoot, details);

  for (const size of [
    { width: 620, height: 400 },
    { width: 520, height: 320 },
  ]) {
    await page.setViewportSize(size);
    // Close the details popover before re-hovering: at constrained sizes it
    // can flip to cover its own anchor row and intercept the hover.
    //
    // 日本語
    // 再ホバーの前に詳細ポップオーバーを閉じる。狭いサイズではポップオーバーが反転して
    // 自分のアンカー行（ホバー元の行）を覆い、ホバーを横取りしてしまうことがある。
    await page.mouse.move(0, 0);
    await expect(details).toBeHidden();
    await sessionTitle.hover();
    await expect(details).toBeVisible();
    await expectDetailsInsideRoot(webShellRoot, details);
    await copyAction.scrollIntoViewIfNeeded();
    await expect(copyAction).toBeInViewport();
    await expect(copyAction).toBeVisible();
  }

  // 【補足】Object.entries() でラベルと Locator の組を回し、test.step() でレポート上のステップに分ける。
  // 判定基準: clientHeight > lineHeight なら 2 行以上に折り返している。
  // scrollHeight/scrollWidth が client* 以下（+1px の誤差許容）なら内容が切れていない。
  for (const [name, value] of Object.entries({
    title,
    workspace: details.getByTitle(scenario.workspaceCwd, { exact: true }),
    sessionId: details.locator('[data-web-shell-session-id]'),
    branch: details.getByTitle(longBranch, { exact: true }),
  })) {
    await test.step(`${name} wraps without clipping`, async () => {
      await expect(value).toHaveCount(1);
      const metrics = await value.evaluate((element) => ({
        clientHeight: element.clientHeight,
        scrollHeight: element.scrollHeight,
        lineHeight: Number.parseFloat(getComputedStyle(element).lineHeight),
        clientWidth: element.clientWidth,
        scrollWidth: element.scrollWidth,
      }));
      expect(metrics.clientHeight, `${name} wraps`).toBeGreaterThan(
        metrics.lineHeight,
      );
      expect(metrics.scrollHeight, `${name} height`).toBeLessThanOrEqual(
        metrics.clientHeight + 1,
      );
      expect(metrics.scrollWidth, `${name} width`).toBeLessThanOrEqual(
        metrics.clientWidth + 1,
      );
    });
  }
  expect(
    await copyAction.evaluate((button) => {
      const scroller = button.closest('[role="dialog"]')!.firstElementChild!;
      return getComputedStyle(scroller).overscrollBehaviorY;
    }),
  ).toBe('contain');
  await copyAction.click();
  await expect(details).toContainText('Session ID copied');
  await expectDetailsInsideRoot(webShellRoot, details);
});

// 【補足】詳細ダイアログの矩形（boundingBox）が Web Shell ルートの矩形内に収まっているかを、
// 1px の誤差を許して判定する。ポップオーバーの位置計算は非同期に落ち着くので expect.poll で待つ。
// Promise.all は 2 つの非同期取得を並行に待つ（Java の CompletableFuture.allOf に近い）。
async function expectDetailsInsideRoot(
  root: Locator,
  details: Locator,
): Promise<void> {
  await expect
    .poll(async () => {
      const [rootBox, detailsBox] = await Promise.all([
        root.boundingBox(),
        details.boundingBox(),
      ]);
      if (!rootBox || !detailsBox) return false;
      const tolerance = 1;
      return (
        detailsBox.x >= rootBox.x - tolerance &&
        detailsBox.y >= rootBox.y - tolerance &&
        detailsBox.x + detailsBox.width <=
          rootBox.x + rootBox.width + tolerance &&
        detailsBox.y + detailsBox.height <=
          rootBox.y + rootBox.height + tolerance
      );
    })
    .toBe(true);
}

// 【補足】テスト用シナリオを作る。session_organization 機能（グループ分け）を有効にし、
// "Backend" グループ 1 つと、セッション 3 件（現在のセッション=未所属、"API review"=Backend 所属、
// "Release notes"=未所属）を用意する。ワークスペースパスとセッション ID は折り返し確認のため意図的に長い。
// 引数のデフォルト値は、長いタイトルのテストだけが上書きする。
function createOrganizedScenario(
  currentSessionDisplayName = 'E2E Harness Session',
): WebShellDaemonScenario {
  const workspaceCwd =
    '/tmp/qwen-web-shell-e2e/workspaces/feature-session-details/packages/web-shell/client/components/sidebar';
  const sessionId =
    'web-shell-e2e-session-with-a-long-id-that-wraps-across-multiple-lines';
  return createWebShellDaemonScenario({
    workspaceCwd,
    sessionId,
    capabilities: {
      features: [
        'session_events',
        'permission_vote',
        'session_permission_vote',
        'session_scope_override',
        'workspace_settings',
        'workspace_voice',
        'session_organization',
      ],
    },
    sessionGroups: [
      {
        id: 'group-backend',
        name: 'Backend',
        color: 'green',
        order: 0,
        createdAt: '2026-07-04T00:00:00.000Z',
        updatedAt: '2026-07-04T00:00:00.000Z',
      },
    ],
    sessions: [
      {
        sessionId,
        workspaceCwd,
        createdAt: '2026-07-03T00:00:00.000Z',
        updatedAt: '2026-07-03T00:00:00.000Z',
        displayName: currentSessionDisplayName,
        branch: {
          name: longBranch,
          baseBranch: 'main',
        },
        clientCount: 1,
        hasActivePrompt: false,
        groupId: null,
        color: null,
      },
      {
        sessionId: 'session-api-review',
        workspaceCwd,
        createdAt: '2026-07-03T00:00:00.000Z',
        updatedAt: '2026-07-03T00:00:00.000Z',
        displayName: 'API review',
        clientCount: 0,
        hasActivePrompt: false,
        groupId: 'group-backend',
        color: null,
      },
      {
        sessionId: 'session-release-notes',
        workspaceCwd,
        createdAt: '2026-07-03T00:00:00.000Z',
        updatedAt: '2026-07-03T00:00:00.000Z',
        displayName: 'Release notes',
        clientCount: 0,
        hasActivePrompt: false,
        groupId: null,
        color: null,
      },
    ],
  });
}

// 【補足】以下はこのファイル内の共通ヘルパー。installScenario はモックデーモンを登録し（page.goto より前に呼ぶ）、
// gotoSession はセッション画面を開いて履歴再生完了まで待つ。
async function installScenario(
  page: Page,
  scenario: WebShellDaemonScenario,
  testInfo: TestInfo,
): Promise<MockDaemonController> {
  return installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
}

async function gotoSession(
  page: Page,
  scenario: WebShellDaemonScenario,
  daemon: MockDaemonController,
): Promise<void> {
  await page.goto(`/session/${encodeURIComponent(scenario.sessionId)}`);
  await expect(
    page.locator('[data-web-shell-root]:not([data-web-shell-gate])'),
  ).toBeVisible();
  await completeReplay(
    page,
    daemon,
    scenario.sessionId,
    scenario.events.length,
  );
}

// 【補足】SSE 接続を待ってから replay 完了イベントを送り、"Loading..." 表示が消えるまで待つ。
// sessionId?: string の `?` は省略可能な引数（undefined になりうる）を表す。
async function completeReplay(
  page: Page,
  daemon: MockDaemonController,
  sessionId?: string,
  replayedCount = 0,
): Promise<void> {
  const connection = await daemon.sse.waitForConnection(sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({
      sessionId: connection.sessionId,
      replayedCount,
    }),
  );
  await expect(page.getByText('Loading...')).toHaveCount(0);
}
