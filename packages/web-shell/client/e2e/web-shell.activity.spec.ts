// 【補足】このファイルの役割: サイドバーの「Activity（アクティビティ）ビュー」の E2E テスト。
// Activity ビューは複数ワークスペースのセッションを横断して「対応が必要なもの」
// （ユーザー入力待ち・失敗・承認待ち・未読の完了結果・実行中など）を優先度順に並べる画面。
// 検証している主な観点:
// - 通常のセッション行と同じ見た目・寸法・選択表示を再利用しているか（レイアウトの一致）
// - 優先度の並び順、プレビュー（アシスタント発言のみで思考テキストは出さない）、ワークスペースごとの識別
// - 未読状態はメモリ上だけで管理しサーバーへ書き込まないこと、リロードで消えること
// - ピン留め/スケジュール済みの絞り込み、セクションの折りたたみ、一括アーカイブと取り消し（Undo）
// - 一部ワークスペースの取得失敗時の部分表示と再試行、表示件数の上限（10 行ずつ）
// - 中国語 UI・ダークテーマでの表示崩れが無いこと
// デーモンは ./utils/mockDaemon.ts のモックを使い、さらに page.route() で一部の REST API を
// このファイル独自の応答に差し替えている（activityFixture() 参照）。
import {
  expect,
  test,
  type Locator,
  type Page,
  type TestInfo,
} from '@playwright/test';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
  thoughtTextEvent,
  type DaemonRequestRecord,
} from './utils/mockDaemon';
import { completeReplay } from './visuals/harness';

// 【補足】テストで使う 2 つのワークスペース（作業ディレクトリ = cwd）。同じ sessionId が別ワークスペースに
// 存在するケースを作り、行がワークスペース単位で区別されることを検証するために 2 つ用意している。
const primary = '/tmp/activity-primary';
const secondary = '/tmp/activity-secondary';
type ActivitySession = DaemonSessionSummary;

// 【補足】Activity ビュー内の 1 行を [cwd, sessionId] の組で特定するロケーター。
// data-activity-key 属性には JSON 配列文字列（例: ["/tmp/activity-primary","unread-result"]）が入っているため、
// CSS 属性セレクターの値として埋め込めるよう JSON.stringify を 2 回かけて引用符をエスケープしている。
function row(page: Page, sessionId: string, cwd = primary) {
  return page
    .locator('[data-web-shell-activity]')
    .locator(
      `[data-activity-key=${JSON.stringify(JSON.stringify([cwd, sessionId]))}]`,
    );
}

// 【補足】行にマウスを乗せると現れる「More actions（…）」ボタンを押し、行のコンテキストメニューを開く。
async function openMoreMenu(row: Locator) {
  await row.hover();
  await row.getByRole('button', { name: 'More actions', exact: true }).click();
}

// 【補足】各テストの共通準備（フィクスチャ）。次の手順でテスト用の状態を作る:
// 1. 状態の異なるセッション群（入力待ち・承認待ち・失敗・未読・実行中・ピン留め・スケジュール実行・
//    子セッション・アーカイブ済み・古いもの・別ワークスペースの同名セッション）を用意する。
// 2. モックデーモンを組み込み、セッション一覧・ライブ状態・ピン留め・プレビュー（transcript）・
//    アーカイブ/復元の各 API を page.route() でこのファイル用の応答に差し替える。
//    送られたリクエストは配列に記録し、テスト側で「何が書き込まれたか」を検証できるようにする。
// 3. 一部セッションを「実行中」にした状態で Activity ビューを開き、実行中表示を確認したあと
//    実行完了に切り替える。アプリは「実行中→完了」の変化を観測したセッションだけを
//    「未読の完了結果（completed unread）」として扱うため、この手順で未読状態を作り出している。
// 4. ビューを閉じ、記録用配列を返す。
// options: language/theme（UI 言語とテーマ）、unavailableCwd（取得を 503 で失敗させるワークスペース）、
// extraRows（追加の未読セッション数）、noPreview（プレビュー本文を空にする）。
async function activityFixture(
  page: Page,
  testInfo: TestInfo,
  options: {
    language?: 'en' | 'zh-CN';
    theme?: 'light' | 'dark';
    unavailableCwd?: string;
    extraRows?: number;
    noPreview?: boolean;
  } = {},
) {
  // 【補足】stamp(n) は「n 分前」の ISO 時刻文字列、make() はセッション要約データの生成ヘルパー。
  const now = Date.now();
  const stamp = (minutes: number) =>
    new Date(now - minutes * 60_000).toISOString();
  const make = (
    sessionId: string,
    minutes: number,
    extra: Partial<ActivitySession> = {},
  ): ActivitySession => ({
    sessionId,
    workspaceCwd: primary,
    displayName: sessionId,
    createdAt: stamp(minutes + 10),
    updatedAt: stamp(minutes),
    sourceType: 'default',
    hasActivePrompt: false,
    clientCount: 1,
    ...extra,
  });
  const sessions: ActivitySession[] = [
    make('current-chat', 1),
    make('approval-needed', 60, { isWaitingForPermission: true }),
    make('input-needed', 30, { isWaitingForUserQuestion: true }),
    make('failed-task', 45, { hasTurnError: true }),
    make('unread-result', 5),
    make('running-task', 3, {
      hasActivePrompt: true,
    }),
    make('pinned-result', 10, { isPinned: true, pinnedAt: stamp(10) }),
    make('scheduled-result', 2, {
      sourceId: 'scheduled_task_run:activity-test',
    }),
    make('child-result', 1, { parentSessionId: 'unread-result' }),
    make('archived-result', 1, { isArchived: true }),
    make('old-read-result', 12 * 24 * 60),
    make('old-unread-result', 12 * 24 * 60),
    make('unread-result', 15, { workspaceCwd: secondary }),
    ...Array.from({ length: options.extraRows ?? 0 }, (_, index) =>
      make(`extra-result-${index}`, 20 + index),
    ),
  ];
  // 【補足】未読の完了結果にしたいセッション群。いったん hasActivePrompt=true（実行中）にしておき、
  // 後で false に戻すことで「完了した」とアプリに観測させる（上記手順 3）。
  const completed = sessions.filter(
    (session) =>
      ['unread-result', 'pinned-result', 'old-unread-result'].includes(
        session.sessionId,
      ) || session.sessionId.startsWith('extra-result-'),
  );
  for (const session of completed) session.hasActivePrompt = true;
  const scenario = createWebShellDaemonScenario({
    workspaceCwd: primary,
    sessionId: 'current-chat',
    displayName: 'current-chat',
    sessions,
    // 【補足】デーモンが対応する機能（feature フラグ）とワークスペース一覧。ライブ状態のポーリング間隔を
    // 250ms に短縮し、テスト中の状態変化（実行中→完了）を素早く画面に反映させる。
    capabilities: {
      sessionLiveStatePollIntervalMs: 250,
      features: [
        'session_events',
        'session_source_metadata',
        'session_organization',
        'workspace_qualified_rest_core',
        'workspace_session_live_state',
        'session_archive',
        'session_archive_idle_guard',
      ],
      workspaces: [
        { id: 'primary', cwd: primary, primary: true, trusted: true },
        { id: 'secondary', cwd: secondary, primary: false, trusted: true },
      ],
    },
  });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  const organizationWrites: DaemonRequestRecord[] = [];
  const archives: DaemonRequestRecord[] = [];
  const restores: DaemonRequestRecord[] = [];
  const previews: string[] = [];
  const catalogReads: Array<{ cwd: string; failed: boolean }> = [];
  const archiveFailures = new Set<string>();
  const unavailable = new Set<string>(
    options.unavailableCwd ? [options.unavailableCwd] : [],
  );
  // 【補足】カタログのリビジョン番号。セッションの状態を変えたら増やし、アプリに「一覧が変わった」と伝える。
  let revision = 1;
  // 【補足】ワークスペースごとのセッション一覧 API。unavailable に含まれる cwd は 503 を返して取得失敗を再現する。
  // クエリ archiveState=archived / group=pinned でアーカイブ済み・ピン留めのみの絞り込みも模倣する。
  await page.route(/\/workspaces?\/[^/]+\/sessions(?:\?|$)/, async (route) => {
    const url = new URL(route.request().url());
    const cwd = decodeURIComponent(url.pathname.split('/')[2]!);
    catalogReads.push({ cwd, failed: unavailable.has(cwd) });
    if (unavailable.has(cwd)) {
      await route.fulfill({
        status: 503,
        json: { error: 'Fixture unavailable' },
      });
      return;
    }
    const archived = url.searchParams.get('archiveState') === 'archived';
    const pinned = url.searchParams.get('group') === 'pinned';
    await route.fulfill({
      json: {
        sessions: sessions.filter(
          (session) =>
            session.workspaceCwd === cwd &&
            Boolean(session.isArchived) === archived &&
            (!pinned || session.isPinned),
        ),
      },
    });
  });
  // 【補足】ライブ状態 API（実行中かどうか等をポーリングで取得）。アーカイブ済みを除いたセッションを返す。
  await page.route(
    /\/workspaces\/[^/]+\/sessions\/live-state(?:\?|$)/,
    async (route) => {
      const cwd = decodeURIComponent(
        new URL(route.request().url()).pathname.split('/')[2]!,
      );
      await route.fulfill({
        json: {
          v: 1,
          catalogVersion: { generation: 'activity-fixture', revision },
          sessions: sessions.filter(
            (session) => session.workspaceCwd === cwd && !session.isArchived,
          ),
        },
      });
    },
  );
  await page.route(/\/workspace\/models$/, (route) =>
    route.fulfill({ json: { models: [] } }),
  );
  // 【補足】ピン留め（organization）書き込み API。リクエストを記録し、{ isPinned } だけの正しい書き込みなら
  // セッションを更新して成功を返す。想定外の書き込み（グループ変更など）は 500 にしてテストで気付けるようにする。
  // パスはワークスペース付き（/workspaces/<cwd>/session/<id>/...）と旧形式（/session/<id>/...）の両方に対応。
  await page.route(
    /\/(?:workspaces\/[^/]+\/)?session\/[^/]+\/organization$/,
    async (route) => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      const body = request.postDataJSON() as { isPinned?: boolean };
      organizationWrites.push({
        method: request.method(),
        path,
        body,
        headers: request.headers(),
      });
      const qualified = path.startsWith('/workspaces/');
      const parts = path.split('/');
      const cwd = qualified ? decodeURIComponent(parts[2]!) : primary;
      const id = decodeURIComponent(parts[qualified ? 4 : 2]!);
      const session = sessions.find(
        (item) => item.workspaceCwd === cwd && item.sessionId === id,
      );
      if (
        session &&
        typeof body.isPinned === 'boolean' &&
        Object.keys(body).length === 1
      ) {
        session.isPinned = body.isPinned;
        session.pinnedAt = body.isPinned ? new Date().toISOString() : undefined;
        revision++;
        await route.fulfill({
          json: {
            sessionId: id,
            isPinned: session.isPinned,
            pinnedAt: session.pinnedAt,
            groupId: null,
            color: null,
          },
        });
      } else {
        await route.fulfill({
          status: 500,
          json: { error: 'Unexpected organization write' },
        });
      }
    },
  );
  // 【補足】行のプレビュー用に会話履歴（transcript）の末尾を取得する API。思考テキスト（thought）と
  // アシスタント発言を返し、プレビューにはアシスタント発言だけが出ることを後で検証する。
  await page.route(
    /\/workspaces\/[^/]+\/session\/[^/]+\/transcript(?:\?|$)/,
    async (route) => {
      const url = new URL(route.request().url());
      const sessionId = decodeURIComponent(url.pathname.split('/')[4]!);
      previews.push(url.pathname + url.search);
      await route.fulfill({
        json: {
          v: 1,
          sessionId,
          hasMore: false,
          events: options.noPreview
            ? []
            : [
                thoughtTextEvent('Private analysis must not appear in preview'),
                assistantTextEvent(`Assistant preview for ${sessionId}`),
              ],
        },
      });
    },
  );
  // 【補足】一括アーカイブ/復元 API。archiveFailures に入っている ID はアーカイブ失敗として errors に返す。
  // アーカイブすると実行中フラグも落とす（実行中のセッションは停止してからアーカイブされる仕様の模倣）。
  await page.route(
    /\/workspaces\/[^/]+\/sessions\/(archive|unarchive)$/,
    async (route) => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      const cwd = decodeURIComponent(path.split('/')[2]!);
      const body = request.postDataJSON() as { sessionIds: string[] };
      const restoring = path.endsWith('/unarchive');
      (restoring ? restores : archives).push({
        method: request.method(),
        path,
        body,
        headers: request.headers(),
      });
      const succeeded: string[] = [];
      const errors: Array<{ sessionId: string; error: string }> = [];
      for (const sessionId of body.sessionIds) {
        const session = sessions.find(
          (item) => item.workspaceCwd === cwd && item.sessionId === sessionId,
        );
        if (!session || (!restoring && archiveFailures.has(sessionId))) {
          errors.push({ sessionId, error: 'Fixture archive failure' });
        } else {
          session.isArchived = !restoring;
          session.hasActivePrompt = false;
          succeeded.push(sessionId);
        }
      }
      revision++;
      await route.fulfill({
        json: restoring
          ? { unarchived: succeeded, alreadyActive: [], notFound: [], errors }
          : { archived: succeeded, alreadyArchived: [], notFound: [], errors },
      });
    },
  );
  await page.goto(
    `/session/current-chat?language=${options.language ?? 'en'}&theme=${options.theme ?? 'light'}`,
  );
  // 【補足】ここから手順 3: Activity ビューを開いて「実行中」表示を確認 → 完了に切り替え → 未読表示を確認。
  await completeReplay(page, daemon, 'current-chat');
  await expect(
    page.getByRole('button', {
      name: options.language === 'zh-CN' ? '查看活动' : 'View activity',
      exact: true,
    }),
  ).toBeVisible();
  await page
    .getByRole('button', {
      name: options.language === 'zh-CN' ? '查看活动' : 'View activity',
      exact: true,
    })
    .click();
  await expect(
    row(page, 'unread-result').locator('[data-web-shell-session-running]'),
  ).toBeVisible();
  for (const session of completed) session.hasActivePrompt = false;
  revision++;
  if (!options.unavailableCwd)
    await expect(
      row(page, 'unread-result').locator(
        '[data-web-shell-session-completed-unread]',
      ),
    ).toBeVisible();
  else
    await expect(
      row(page, 'unread-result').locator('[data-web-shell-session-running]'),
    ).toHaveCount(0);
  // 【補足】準備中に発生したプレビュー取得の記録は消し、テスト本体の操作分だけを検証できるようにする。
  await page.keyboard.press('Escape');
  previews.length = 0;
  return {
    sessions,
    organizationWrites,
    archives,
    restores,
    previews,
    archiveFailures,
    unavailable,
    catalogReads,
  };
}

// 【補足】「View activity」ボタンで Activity ビューを開き、行が描画されるまで待つ。
async function openActivity(page: Page) {
  await page
    .getByRole('button', { name: 'View activity', exact: true })
    .click();
  await expect(page.locator('[data-web-shell-activity]')).toBeVisible();
  await expect(row(page, 'input-needed')).toBeVisible();
}

// 【補足】Activity ビューの表示オプションメニュー（セクションの表示切替・一括操作など）を開く。
async function openOptions(page: Page) {
  await page
    .getByRole('button', { name: 'Activity options', exact: true })
    .click();
}

// 【補足】画面の高さ 3 通り（スクロール無し / 中間 / スクロール有り）で、通常のセッション一覧と
// Activity ビューとで「現在のセッション」行の寸法・位置・クラス名・背景色・選択マーカー（::before 疑似要素）・
// スクロールバー領域の確保（scrollbar-gutter: stable）が完全に一致することを検証する。
// ビューを切り替えたときに行がずれたり幅が変わったりする見た目の崩れを防ぐのが目的。
for (const height of [1200, 720, 420]) {
  test(`activity reuses normal session row geometry, selection and idle status at ${height}px`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width: 1280, height });
    await activityFixture(page, testInfo, { noPreview: true });
    const normalCurrent = page
      .locator('[data-web-shell-session-title]')
      .filter({ hasText: /^current-chat$/ })
      .locator('xpath=ancestor::*[@role="button"][1]')
      .first();
    await expect(normalCurrent).toBeVisible();
    await expect(normalCurrent).toHaveAttribute('aria-current', 'page');
    // 【補足】ブラウザ内で行の矩形・計算済みスタイルと、最も近いスクロールコンテナの情報を集める。
    // 分割代入 `{ scroll: beforeScroll, ...before }` で scroll だけを別変数に取り出し、残りを before にまとめる。
    const { scroll: beforeScroll, ...before } = await normalCurrent.evaluate(
      (element) => {
        const box = element.getBoundingClientRect();
        const sidebar = element.closest('aside')!.getBoundingClientRect();
        let scrollPort = element.parentElement!;
        while (
          !['auto', 'scroll'].includes(getComputedStyle(scrollPort).overflowY)
        )
          scrollPort = scrollPort.parentElement!;
        const style = getComputedStyle(scrollPort);
        return {
          className: element.className,
          height: box.height,
          x: box.x,
          width: box.width,
          right: box.right,
          sidebarRight: sidebar.right,
          rightGap: sidebar.right - box.right,
          background: getComputedStyle(element).backgroundColor,
          selectionMarker: getComputedStyle(element, '::before')
            .backgroundColor,
          scroll: {
            overflowing: scrollPort.scrollHeight > scrollPort.clientHeight,
            clientHeight: scrollPort.clientHeight,
            scrollHeight: scrollPort.scrollHeight,
            clientWidth: scrollPort.clientWidth,
            gutter: style.scrollbarGutter,
            paddingRight: style.paddingRight,
          },
        };
      },
    );
    const normalHeader = await page
      .getByRole('button', { name: 'Pinned', exact: true })
      .boundingBox();
    const newSession = await page
      .getByRole('button', { name: 'New session', exact: true })
      .filter({ hasText: 'New session' })
      .boundingBox();
    await page.screenshot({
      path: testInfo.outputPath(`activity-normal-row-baseline-${height}.png`),
      animations: 'disabled',
    });
    await openActivity(page);
    const current = row(page, 'current-chat')
      .locator('[role="button"]')
      .first();
    await expect(current).toHaveAttribute('aria-current', 'page');
    const { scroll: afterScroll, ...after } = await current.evaluate(
      (element) => {
        const box = element.getBoundingClientRect();
        const sidebar = element.closest('aside')!.getBoundingClientRect();
        let scrollPort = element.parentElement!;
        while (
          !['auto', 'scroll'].includes(getComputedStyle(scrollPort).overflowY)
        )
          scrollPort = scrollPort.parentElement!;
        const style = getComputedStyle(scrollPort);
        return {
          className: element.className,
          height: box.height,
          x: box.x,
          width: box.width,
          right: box.right,
          sidebarRight: sidebar.right,
          rightGap: sidebar.right - box.right,
          background: getComputedStyle(element).backgroundColor,
          selectionMarker: getComputedStyle(element, '::before')
            .backgroundColor,
          scroll: {
            overflowing: scrollPort.scrollHeight > scrollPort.clientHeight,
            clientHeight: scrollPort.clientHeight,
            scrollHeight: scrollPort.scrollHeight,
            clientWidth: scrollPort.clientWidth,
            gutter: style.scrollbarGutter,
            paddingRight: style.paddingRight,
          },
        };
      },
    );
    // 【補足】切り替え前後で行の見た目が完全一致すること。スクロールの有無は高さに応じて期待値を変える。
    expect(after).toEqual(before);
    expect(beforeScroll.gutter).toBe('stable');
    expect(afterScroll.gutter).toBe('stable');
    if (height === 1200) {
      expect(beforeScroll.overflowing).toBe(false);
      expect(afterScroll.overflowing).toBe(false);
    }
    if (height === 420) {
      expect(beforeScroll.overflowing).toBe(true);
      expect(afterScroll.overflowing).toBe(true);
    }
    // 【補足】待機中（idle）のセッションには状態ドットを出さず、同じワークスペース名も繰り返し表示しない。
    await expect(current.locator('[class*="sessionStatusDot"]')).toHaveCount(0);
    await expect(current.locator('[data-state="idle"]')).toHaveCount(0);
    await expect(current).not.toContainText('activity-primary');
    const activityHeader = await page
      .getByRole('button', { name: 'Priority', exact: true })
      .boundingBox();
    // 【補足】測定値を JSON としてテストレポートに添付（失敗時の調査用）。
    await testInfo.attach('shared-row-metrics', {
      body: JSON.stringify(
        {
          before,
          after,
          beforeScroll,
          afterScroll,
          normalHeader,
          activityHeader,
          newSession,
        },
        null,
        2,
      ),
      contentType: 'application/json',
    });
    expect(activityHeader!.x).toBe(normalHeader!.x);
    expect(
      (await page
        .getByRole('button', { name: 'New session', exact: true })
        .filter({ hasText: 'New session' })
        .boundingBox())!.x,
    ).toBe(newSession!.x);
    await page.screenshot({
      path: testInfo.outputPath(`activity-shared-row-parity-${height}.png`),
      animations: 'disabled',
    });
  });
}

test('activity rows share hover details, scoped pin actions and the normal session menu', async ({
  page,
}, testInfo) => {
  // 【補足】同じ sessionId 'unread-result' が 2 つのワークスペースにある状況で、
  // ホバー詳細（cwd とセッション ID）、ピン留めの書き込み先、メニュー項目が行ごとのワークスペースに
  // 正しく紐づくことを確認する。別ワークスペースのセッションを誤ってピン留めするような取り違えを防ぐ。
  const fixture = await activityFixture(page, testInfo);
  await openActivity(page);
  const primaryRow = row(page, 'unread-result');
  const secondaryRow = row(page, 'unread-result', secondary);
  await expect(
    primaryRow.locator('[class*="sessionSearchSnippet"]'),
  ).toContainText('Assistant preview for unread-result');
  await expect(primaryRow).not.toContainText('activity-primary');
  await primaryRow.locator('[data-web-shell-session-title]').hover();
  const details = page.locator('[data-web-shell-session-details-content]');
  await expect(details).toContainText(primary);
  await expect(details.locator('[data-web-shell-session-id]')).toHaveText(
    'unread-result',
  );
  await page.screenshot({
    path: testInfo.outputPath('activity-shared-hover-details.png'),
    animations: 'disabled',
  });
  await secondaryRow.locator('[data-web-shell-session-title]').hover();
  await expect(details).toContainText(secondary);
  await expect(details).not.toContainText(primary);
  await openMoreMenu(secondaryRow);
  await page.getByRole('menuitem', { name: 'Pin', exact: true }).click();
  await expect.poll(() => fixture.organizationWrites.length).toBe(1);
  expect(decodeURIComponent(fixture.organizationWrites[0]!.path)).toContain(
    secondary,
  );
  expect(fixture.organizationWrites[0]!.body).toEqual({ isPinned: true });
  await openMoreMenu(secondaryRow);
  await expect(
    page.getByRole('menuitem', { name: 'Unpin', exact: true }),
  ).toBeVisible();
  await page.keyboard.press('Escape');
  await openMoreMenu(primaryRow);
  await expect(
    page.getByRole('menuitem', { name: 'Pin', exact: true }),
  ).toBeVisible();
  await page.keyboard.press('Escape');
  await openMoreMenu(secondaryRow);
  await expect(
    page.getByRole('menuitem', { name: 'Archive', exact: true }),
  ).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu')).toHaveCount(0);
  // 【補足】Activity ビューを閉じた通常の一覧でも、ピン留めがピン留め一覧に反映されメニューが「Unpin」になること。
  await page
    .getByRole('button', { name: 'Close activity view', exact: true })
    .click();
  await expect(page.locator('[data-web-shell-activity]')).toHaveCount(0);
  const ordinaryPinned = page
    .locator('[class*="pinnedSessionList"]')
    .getByRole('button', { name: 'unread-result More actions', exact: true });
  await expect(ordinaryPinned).toHaveCount(1);
  await ordinaryPinned.hover();
  await ordinaryPinned
    .getByRole('button', { name: 'More actions', exact: true })
    .click();
  await expect(
    page.getByRole('menuitem', { name: 'Unpin', exact: true }),
  ).toBeVisible();
});

test('activity ranks attention, previews assistants and keeps source identities @smoke', async ({
  page,
}, testInfo) => {
  // 【補足】優先セクションの並び順が「入力待ち → 失敗 → 承認待ち → 未読結果（ピン留め含む）→ 実行中」に
  // なること、既読の古いもの・スケジュール実行・子セッション・アーカイブ済みは出ないこと、
  // プレビューは思考テキストを含まずアシスタント発言のみで limit=5 で取得していること、
  // 表示しただけではサーバーへの書き込みが発生しないことを確認する。
  const fixture = await activityFixture(page, testInfo);
  await expect(
    page.locator('[data-web-shell-session-completed-unread]').first(),
  ).toBeVisible();
  await openActivity(page);
  const activity = page.locator('[data-web-shell-activity]');
  const priority = activity.locator('[data-activity-section="priority"]');
  await expect(priority.locator('[data-activity-key]')).toHaveCount(8);
  expect(
    await priority
      .locator('[data-activity-key]')
      .evaluateAll((rows) =>
        rows.map(
          (element) =>
            JSON.parse(element.getAttribute('data-activity-key')!)[1],
        ),
      ),
  ).toEqual([
    'input-needed',
    'failed-task',
    'approval-needed',
    'unread-result',
    'pinned-result',
    'unread-result',
    'old-unread-result',
    'running-task',
  ]);
  await expect(row(page, 'unread-result', secondary)).toBeVisible();
  await expect(row(page, 'old-read-result')).toHaveCount(0);
  await expect(row(page, 'scheduled-result')).toHaveCount(0);
  await expect(row(page, 'child-result')).toHaveCount(0);
  await expect(row(page, 'archived-result')).toHaveCount(0);
  await expect(row(page, 'input-needed')).toContainText(
    'Assistant preview for input-needed',
  );
  await expect(activity).not.toContainText('Private analysis');
  expect(fixture.organizationWrites).toHaveLength(0);
  expect(
    fixture.previews.every(
      (url) => new URL(url, 'http://fixture').searchParams.get('limit') === '5',
    ),
  ).toBe(true);
  await openOptions(page);
  await expect(
    page.getByRole('menuitemcheckbox', {
      name: 'Priority section',
      exact: true,
    }),
  ).toBeChecked();
  await page.screenshot({
    path: testInfo.outputPath('activity-light-options.png'),
    animations: 'disabled',
  });
  await page.keyboard.press('Escape');
});

test('activity clears shared in-memory unread state without writes and keeps the open snapshot', async ({
  page,
}, testInfo) => {
  // 【補足】「すべて既読にする」はメモリ上の未読状態をクリアするだけでサーバーへ書き込まず、
  // 開いている間は行の並び（スナップショット）を変えないこと。「既読をクリア」で既読行が消え、
  // その結果はリロード後も（未読が復元されないため）同じ件数になることを確認する。
  const fixture = await activityFixture(page, testInfo);
  await openActivity(page);
  const priorityRows = page.locator(
    '[data-activity-section="priority"] [data-activity-key]',
  );
  const before = await priorityRows.evaluateAll((rows) =>
    rows.map((element) => element.getAttribute('data-activity-key')),
  );
  await openOptions(page);
  await page
    .getByRole('menuitem', { name: 'Mark all as read', exact: true })
    .click();
  await expect(
    row(page, 'unread-result').locator(
      '[data-web-shell-session-completed-unread]',
    ),
  ).toHaveCount(0);
  expect(fixture.organizationWrites).toHaveLength(0);
  expect(
    await priorityRows.evaluateAll((rows) =>
      rows.map((element) => element.getAttribute('data-activity-key')),
    ),
  ).toEqual(before);
  await openOptions(page);
  await page
    .getByRole('menuitem', { name: 'Clear read chats', exact: true })
    .click();
  await expect(priorityRows).toHaveCount(4);
  await expect(
    page.locator('[data-activity-section="priority"]'),
  ).not.toContainText('old-unread-result');
  await page
    .getByRole('button', { name: 'Close activity view', exact: true })
    .click();
  await expect(
    page.locator('[data-web-shell-session-completed-unread]'),
  ).toHaveCount(0);
  await page.reload();
  await openActivity(page);
  await expect(priorityRows).toHaveCount(4);
});

test('activity forgets unread completions after reload instead of treating history as unread', async ({
  page,
}, testInfo) => {
  // 【補足】未読状態は永続化されないので、リロード後は過去の完了済みセッションを未読扱いしないこと。
  // （履歴全体を未読として大量に表示してしまうのを防ぐ）
  const fixture = await activityFixture(page, testInfo);
  await openActivity(page);
  await expect(
    row(page, 'unread-result').locator(
      '[data-web-shell-session-completed-unread]',
    ),
  ).toBeVisible();
  await page.keyboard.press('Escape');
  await page.reload();
  await openActivity(page);
  await expect(
    page.locator('[data-activity-section="priority"] [data-activity-key]'),
  ).toHaveCount(4);
  await expect(
    row(page, 'unread-result').locator(
      '[data-web-shell-session-completed-unread]',
    ),
  ).toHaveCount(0);
  await expect(row(page, 'old-unread-result')).toHaveCount(0);
  expect(fixture.organizationWrites).toHaveLength(0);
});

test('activity filters pinned and scheduled rows and toggles with keyboard', async ({
  page,
}, testInfo) => {
  // 【補足】キーボードショートカット Ctrl+Alt+U で Activity ビューを開閉できること、
  // オプションで Pinned セクション（ピン留めを優先セクションから分離）と Scheduled tasks（スケジュール実行の
  // セッションを表示）を有効化でき、その設定が開き直しても保持されることを確認する。
  await activityFixture(page, testInfo);
  await page.keyboard.press('Control+Alt+u');
  await expect(page.locator('[data-web-shell-activity]')).toBeVisible();
  await openOptions(page);
  await page
    .getByRole('menuitemcheckbox', { name: 'Pinned', exact: true })
    .click();
  await expect(page.locator('[data-activity-section="pinned"]')).toContainText(
    'pinned-result',
  );
  await expect(
    page.locator('[data-activity-section="priority"]'),
  ).not.toContainText('pinned-result');
  await openOptions(page);
  await page
    .getByRole('menuitemcheckbox', { name: 'Scheduled tasks', exact: true })
    .click();
  await expect(row(page, 'scheduled-result')).toBeVisible();
  await expect(row(page, 'pinned-result')).toHaveCount(1);
  await page.screenshot({
    path: testInfo.outputPath('activity-pinned-scheduled.png'),
    animations: 'disabled',
  });
  await page.keyboard.press('Escape');
  await expect(page.locator('[data-web-shell-activity]')).toHaveCount(0);
  await page.keyboard.press('Control+Alt+u');
  await expect(row(page, 'scheduled-result')).toBeVisible();
});

test('activity shares the normal pinned fold state and keeps options on a folded section', async ({
  page,
}, testInfo) => {
  // 【補足】通常一覧の「Pinned」の折りたたみ状態を Activity ビューの Pinned セクションと共有すること、
  // セクションを折りたたんでもヘッダーのオプションボタンは残ることを確認する。
  await activityFixture(page, testInfo);
  const normalPinned = page.getByRole('button', {
    name: 'Pinned',
    exact: true,
  });
  await expect(normalPinned).toHaveAttribute('aria-expanded', 'true');
  await normalPinned.click();
  await openActivity(page);
  const activity = page.locator('[data-web-shell-activity]');
  await expect(
    activity.getByRole('heading', { name: 'Activity', exact: true }),
  ).toHaveCount(0);
  await openOptions(page);
  await page
    .getByRole('menuitemcheckbox', { name: 'Pinned', exact: true })
    .click();
  const pinned = activity.locator('[data-activity-section="pinned"]');
  await expect(
    pinned.getByRole('button', { name: 'Pinned', exact: true }),
  ).toHaveAttribute('aria-expanded', 'false');
  await expect(row(page, 'pinned-result')).toHaveCount(0);
  await pinned.getByRole('button', { name: 'Pinned', exact: true }).click();
  await expect(row(page, 'pinned-result')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(normalPinned).toHaveAttribute('aria-expanded', 'true');
  await normalPinned.click();
  await openActivity(page);
  await expect(
    pinned.getByRole('button', { name: 'Pinned', exact: true }),
  ).toHaveAttribute('aria-expanded', 'false');
  const priority = activity.locator('[data-activity-section="priority"]');
  await priority.getByRole('button', { name: 'Priority', exact: true }).click();
  await expect(
    priority.getByRole('button', { name: 'Priority', exact: true }),
  ).toHaveAttribute('aria-expanded', 'false');
  await expect(priority.locator('[data-activity-key]')).toHaveCount(0);
  await expect(
    priority.getByRole('button', { name: 'Activity options', exact: true }),
  ).toBeVisible();
  await page.screenshot({
    path: testInfo.outputPath('activity-folded-priority-pinned.png'),
    animations: 'disabled',
  });
});

test('activity moves options between section headers and resets with the header icon keyboard action', async ({
  page,
}, testInfo) => {
  // 【補足】オプションボタンは「表示中の先頭セクション」のヘッダーに移動すること
  // （priority → pinned → recent）、既定から変えたときだけ「表示オプションをリセット」アイコンが現れ、
  // キーボード（Enter）で実行するとメニューは開いたままフォーカスが先頭項目に移ることを確認する。
  await activityFixture(page, testInfo);
  await openActivity(page);
  const activity = page.locator('[data-web-shell-activity]');
  const options = { name: 'Activity options', exact: true };
  await expect(
    activity
      .locator('[data-activity-section="priority"]')
      .getByRole('button', options),
  ).toBeVisible();
  await openOptions(page);
  await expect(
    page.getByRole('menuitem', { name: 'Reset display options', exact: true }),
  ).toHaveCount(0);
  await page
    .getByRole('menuitemcheckbox', { name: 'Pinned', exact: true })
    .click();
  await openOptions(page);
  await page
    .getByRole('menuitemcheckbox', { name: 'Priority section', exact: true })
    .click();
  await expect(
    activity
      .locator('[data-activity-section="pinned"]')
      .getByRole('button', options),
  ).toBeVisible();
  await openOptions(page);
  await page
    .getByRole('menuitemcheckbox', { name: 'Pinned', exact: true })
    .click();
  await expect(
    activity
      .locator('[data-activity-section="recent"]')
      .first()
      .getByRole('button', options),
  ).toBeVisible();
  await openOptions(page);
  const reset = page.getByRole('menuitem', {
    name: 'Reset display options',
    exact: true,
  });
  await expect(reset).toHaveText('');
  await expect(reset.locator('..')).toContainText('Display');
  await page.screenshot({
    path: testInfo.outputPath('activity-reset-display-icon.png'),
    animations: 'disabled',
  });
  await reset.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('menu')).toBeVisible();
  await expect(reset).toHaveCount(0);
  await expect(
    page.getByRole('menuitemcheckbox', {
      name: 'Priority section',
      exact: true,
    }),
  ).toBeFocused();
  await expect(
    page.getByRole('menuitemcheckbox', {
      name: 'Priority section',
      exact: true,
    }),
  ).toBeChecked();
  await expect(
    page.getByRole('menuitemcheckbox', { name: 'Pinned', exact: true }),
  ).not.toBeChecked();
  await page.keyboard.press('Escape');
  await expect(
    activity
      .locator('[data-activity-section="priority"]')
      .getByRole('button', options),
  ).toBeVisible();
});

test('activity archives only priority, retains failures and supports undo', async ({
  page,
}, testInfo) => {
  // 【補足】一括アーカイブの検証:
  // - 対象は優先セクションのみ（Pinned セクションに分けたピン留めや現在のセッションは対象外）
  // - 実行中のものがあれば確認ダイアログ（Stop and archive）を経る
  // - アーカイブに失敗した行（failed-task）は残る、別ワークスペースにもリクエストが飛ぶ
  // - Undo で復元され、復元後は実行中ではない（停止済み）状態になる
  const fixture = await activityFixture(page, testInfo);
  fixture.archiveFailures.add('failed-task');
  await openActivity(page);
  await openOptions(page);
  await page
    .getByRole('menuitemcheckbox', { name: 'Pinned', exact: true })
    .click();
  await openOptions(page);
  await page
    .getByRole('menuitem', { name: 'Archive chats', exact: true })
    .click();
  const confirmation = page.getByRole('dialog');
  await expect(confirmation).toContainText('Recent');
  await confirmation
    .getByRole('button', { name: 'Stop and archive', exact: true })
    .click();
  await expect.poll(() => fixture.archives.length).toBeGreaterThan(0);
  await expect(row(page, 'running-task')).toHaveCount(0);
  await expect(row(page, 'failed-task')).toBeVisible();
  await expect(row(page, 'pinned-result')).toBeVisible();
  expect(
    fixture.archives.flatMap(
      (request) => (request.body as { sessionIds: string[] }).sessionIds,
    ),
  ).not.toContain('current-chat');
  expect(
    fixture.archives.flatMap(
      (request) => (request.body as { sessionIds: string[] }).sessionIds,
    ),
  ).not.toContain('pinned-result');
  expect(
    fixture.archives.some((request) =>
      decodeURIComponent(request.path).includes(secondary),
    ),
  ).toBe(true);
  await page.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(row(page, 'running-task')).toBeVisible();
  expect(
    fixture.sessions.find((session) => session.sessionId === 'running-task')
      ?.hasActivePrompt,
  ).toBe(false);
  expect(fixture.restores.length).toBeGreaterThan(0);
});

test('activity shows partial source failure and retries without losing healthy rows', async ({
  page,
}, testInfo) => {
  // 【補足】secondary ワークスペースの一覧取得だけ 503 で失敗させ、成功した primary 側の行は表示したまま
  // 警告（alert）を出すこと、Retry で再取得して回復すると行が現れ警告が消えることを確認する。
  const fixture = await activityFixture(page, testInfo, {
    unavailableCwd: secondary,
  });
  await openActivity(page);
  const activity = page.locator('[data-web-shell-activity]');
  await expect(activity.getByRole('alert')).toContainText(
    'Some conversations are unavailable.',
  );
  await expect(row(page, 'input-needed')).toBeVisible();
  await expect(row(page, 'unread-result', secondary)).toHaveCount(0);
  fixture.unavailable.clear();
  await activity.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect
    .poll(
      () =>
        fixture.catalogReads.filter(
          (read) => read.cwd === secondary && !read.failed,
        ).length,
    )
    .toBeGreaterThan(0);
  await expect(row(page, 'unread-result', secondary)).toBeVisible();
  await expect(activity.getByRole('alert')).toHaveCount(0);
});

test('activity uses one ten-row budget and previews only displayed rows', async ({
  page,
}, testInfo) => {
  // 【補足】全セクション合計で 10 行ずつ表示し（Show more で +10）、プレビュー取得も表示中の行に限ること。
  // 件数が多いときに全セッションのプレビューを一斉に取得して負荷をかけるのを防ぐための検証。
  const fixture = await activityFixture(page, testInfo, { extraRows: 15 });
  await openActivity(page);
  const activity = page.locator('[data-web-shell-activity]');
  await expect(activity.locator('[data-activity-key]')).toHaveCount(10);
  expect(new Set(fixture.previews).size).toBeLessThanOrEqual(10);
  await activity
    .getByRole('button', { name: 'Show more', exact: true })
    .click();
  await expect(activity.locator('[data-activity-key]')).toHaveCount(20);
  await activity
    .getByRole('button', { name: 'Show more', exact: true })
    .click();
  await expect(activity.locator('[data-activity-key]')).toHaveCount(24);
  await expect(
    activity.getByRole('button', { name: 'Show more', exact: true }),
  ).toHaveCount(0);
});

// 【補足】中国語 UI × light/dark テーマで、行とメニューが画面内（1280x1000）に収まり、
// 翻訳されたラベルで操作できることを確認する（スクリーンショットも保存）。
for (const theme of ['light', 'dark'] as const) {
  test(`activity Chinese ${theme} sidebar and menu remain usable`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width: 1280, height: 1000 });
    await activityFixture(page, testInfo, { language: 'zh-CN', theme });
    await page.getByRole('button', { name: '查看活动', exact: true }).click();
    const activity = page.locator('[data-web-shell-activity]');
    await expect(row(page, 'input-needed')).toContainText(
      'Assistant preview for input-needed',
    );
    await page.screenshot({
      path: testInfo.outputPath(`activity-${theme}-zh-CN-list.png`),
      animations: 'disabled',
    });
    await page.getByRole('button', { name: '活动选项', exact: true }).click();
    await expect(
      page.getByRole('menuitemcheckbox', { name: '优先处理分区', exact: true }),
    ).toBeChecked();
    await expect(
      page.getByRole('menuitem', { name: '归档优先处理聊天', exact: true }),
    ).toBeVisible();
    const activityBox = await activity
      .locator('[role="button"]')
      .first()
      .boundingBox();
    const menuBox = await page.getByRole('menu').boundingBox();
    expect(activityBox).not.toBeNull();
    expect(activityBox!.x).toBeGreaterThanOrEqual(0);
    expect(activityBox!.x + activityBox!.width).toBeLessThanOrEqual(1280);
    expect(menuBox).not.toBeNull();
    expect(menuBox!.x + menuBox!.width).toBeLessThanOrEqual(1280);
    expect(menuBox!.y + menuBox!.height).toBeLessThanOrEqual(1000);
    await page.screenshot({
      path: testInfo.outputPath(`activity-${theme}-zh-CN.png`),
      animations: 'disabled',
    });
    await page
      .getByRole('menuitemcheckbox', { name: '置顶', exact: true })
      .click();
    await page.getByRole('button', { name: '活动选项', exact: true }).click();
    const reset = page.getByRole('menuitem', {
      name: '恢复默认显示选项',
      exact: true,
    });
    await expect(reset).toBeVisible();
    await expect(reset.locator('..')).toContainText('显示');
    await page.screenshot({
      path: testInfo.outputPath(`activity-${theme}-zh-CN-reset.png`),
      animations: 'disabled',
    });
  });
}
