import { expect, test, type Page } from '@playwright/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
} from './utils/mockDaemon';

// 【補足】このファイルの役割: サイドバーの「Continue（続行が必要）」バッジの表示/非表示を検証する E2E テスト。
// - 続行バッジ（continuation badge）: 実行途中で中断された（例: デーモン再起動で応答が途切れた）セッションに付く印。
//   デーモンのセッション一覧で needsContinuation: true のセッションに表示される。
// - サイドバーには 2 か所の表示がある:
//   (a) ワークスペースツリー: live-state（定期ポーリングされる実行状態）の更新を即座に反映する。
//   (b) Recent（最近のセッション）領域: 10 秒ごとにセッション一覧 API を生で読み直す。
// - それぞれの経路でバッジが正しく消えることを別々のテストで確かめる。
// - utils/mockDaemon.ts のモックデーモンを使い、一部 API は page.route() で応答を差し替える。

const workspaceCwd = '/tmp/continuation-primary';

// The workspace tree is the live-state-owned surface: its rows merge the
// live-state ticks (and the continuation watermark) through the catalog
// store. The cross-workspace Recent region re-reads raw pages on its own
// 10 s cadence and is asserted separately.
//
// 日本語
// ワークスペースツリーは live-state が管理する表示面である。各行は live-state の定期更新（tick）と
// 続行ウォーターマーク（continuation watermark）をカタログストア経由でマージする。
// 一方、ワークスペースをまたぐ Recent 領域は独自に 10 秒周期で生のページを読み直すため、別途検証する。
// 【補足】ウォーターマーク: 「この時刻より新しい活動があれば中断状態は解消済み」と判断するための時刻の目印。
// treeBadge / recentBadge はそれぞれツリー側・Recent 側のバッジ要素を探すロケーター（要素検索条件）を返す。
function treeBadge(page: Page) {
  return page
    .locator(`[data-sidebar-workspace="${workspaceCwd}"]`)
    .locator('[data-web-shell-session-continuation]');
}

function recentBadge(page: Page) {
  return page
    .getByTestId('recent-sessions')
    .locator('[data-web-shell-session-continuation]');
}

// 【補足】テスト用のセッション一覧。表示中の 'current-chat' と、
// needsContinuation: true（続行が必要）で接続クライアントが 0 の「冷えた（cold）中断セッション」'interrupted-chat' の 2 件。
function scenarioSessions() {
  return [
    {
      sessionId: 'current-chat',
      workspaceCwd,
      displayName: 'current-chat',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:05:00.000Z',
      clientCount: 1,
      hasActivePrompt: false,
    },
    {
      sessionId: 'interrupted-chat',
      workspaceCwd,
      displayName: 'interrupted-chat',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:01:00.000Z',
      clientCount: 0,
      hasActivePrompt: false,
      needsContinuation: true,
    },
  ];
}

// 【補足】モックデーモンが名乗る機能一覧（capabilities）。live-state のポーリング間隔を 250ms に短縮し、
// ワークスペース単位のセッション一覧や live-state API に対応していることをクライアントに知らせる。
// これらの feature が無いとクライアントは live-state を取りに行かず、ツリー側のバッジ更新を検証できない。
function scenarioCapabilities() {
  return {
    sessionLiveStatePollIntervalMs: 250,
    features: [
      'session_events',
      'session_source_metadata',
      'workspace_session_metadata',
      'workspace_session_live_state',
      'workspace_qualified_rest_core',
    ],
    workspaces: [
      { id: 'primary', cwd: workspaceCwd, primary: true, trusted: true },
    ],
  };
}

// 【補足】live-state API（/workspaces/:id/sessions/live-state）の応答を差し替えるヘルパー。
// 'interrupted-chat' について、実行中かどうか（hasActivePrompt）と最終更新時刻（updatedAt）を指定できる。
// `...(cond ? { updatedAt } : {})` は、条件が真のときだけプロパティを足すスプレッド構文の定番パターン。
async function installLiveStateOverride(
  page: Page,
  state: {
    hasActivePrompt?: boolean;
    updatedAt?: string;
  },
) {
  await page.route(
    /\/workspaces\/[^/]+\/sessions\/live-state\/?$/,
    async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          v: 1,
          catalogVersion: { generation: 'continuation-gen', revision: 1 },
          sessions: [
            {
              sessionId: 'interrupted-chat',
              clientCount: 1,
              hasActivePrompt: state.hasActivePrompt ?? false,
              isWaitingForPermission: false,
              isWaitingForUserQuestion: false,
              ...(state.updatedAt !== undefined
                ? { updatedAt: state.updatedAt }
                : {}),
            },
          ],
        }),
      });
    },
  );
}

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1200 });
});

test('sidebar marks a cold interrupted session and hides the badge while it runs', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario({
    workspaceCwd,
    sessionId: 'current-chat',
    displayName: 'current-chat',
    sessions: scenarioSessions(),
    sessionCatalogVersion: { generation: 'continuation-gen', revision: 1 },
    capabilities: scenarioCapabilities(),
  });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await page.goto(`/session/${scenario.sessionId}`);
  await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({ sessionId: scenario.sessionId, replayedCount: 0 }),
  );

  // The cold interrupted session carries the visible continuation badge in
  // the workspace tree and in the Recent region.
  //
  // 日本語
  // 冷えた中断セッションには、ワークスペースツリーと Recent 領域の両方に続行バッジが表示される。
  await expect(treeBadge(page)).toBeVisible();
  await expect(treeBadge(page)).toHaveText('Continue');
  await expect(treeBadge(page)).toHaveAttribute(
    'aria-label',
    'Continue execution needed',
  );
  await expect(recentBadge(page)).toBeVisible();

  // A live-state tick showing the prompt running hides the tree badge.
  // （訳）プロンプトが実行中であることを示す live-state の更新が来ると、ツリーのバッジは消える。
  // 【補足】実行中のセッションに「続行が必要」と出すのは誤りなので、代わりに実行中インジケーターが表示される。
  await installLiveStateOverride(page, { hasActivePrompt: true });
  await expect(treeBadge(page)).toHaveCount(0);
  await expect(
    page
      .locator(`[data-sidebar-workspace="${workspaceCwd}"]`)
      .locator('[data-web-shell-session-running]'),
  ).toBeVisible();
});

test('a newer live terminal watermark clears the tree badge ahead of any catalog re-read', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario({
    workspaceCwd,
    sessionId: 'current-chat',
    displayName: 'current-chat',
    sessions: scenarioSessions(),
    sessionCatalogVersion: { generation: 'continuation-gen', revision: 1 },
    capabilities: scenarioCapabilities(),
  });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await page.goto(`/session/${scenario.sessionId}`);
  await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({ sessionId: scenario.sessionId, replayedCount: 0 }),
  );
  await expect(treeBadge(page)).toBeVisible();

  // The continuation settled: the live watermark advances past the row's
  // persisted activity while the session is idle again. The raw catalog
  // fixture still carries the flag and the Recent region only re-reads every
  // 10 s, so clearing within 5 s proves the watermark path, not a re-read.
  //
  // 日本語
  // 続行処理が完了した状況を作る: セッションが再びアイドルになり、live のウォーターマーク（updatedAt）が
  // 行に保存されている活動時刻より新しくなる。生のカタログ（セッション一覧）のフィクスチャにはまだフラグが
  // 残っており、Recent 領域は 10 秒ごとにしか読み直さないので、5 秒以内に消えれば
  // 「読み直し」ではなく「ウォーターマーク経路」で消えたことの証明になる。
  await installLiveStateOverride(page, {
    hasActivePrompt: false,
    updatedAt: '2026-01-01T00:09:00.000Z',
  });
  await expect(treeBadge(page)).toHaveCount(0, { timeout: 5_000 });
});

test('the Recent region clears the badge on its raw catalog re-read', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario({
    workspaceCwd,
    sessionId: 'current-chat',
    displayName: 'current-chat',
    sessions: scenarioSessions(),
    sessionCatalogVersion: { generation: 'continuation-gen', revision: 1 },
    capabilities: scenarioCapabilities(),
  });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await page.goto(`/session/${scenario.sessionId}`);
  await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({ sessionId: scenario.sessionId, replayedCount: 0 }),
  );
  await expect(recentBadge(page)).toBeVisible();

  // The server stops reporting the flag (the continuation settled and the
  // ledger's last terminal is now completed). The Recent region re-reads raw
  // pages on its 10 s cadence and drops the badge without a page reload.
  //
  // 日本語
  // サーバーがフラグを返さなくなる（続行処理が落ち着き、台帳（ledger）上の最後の終了状態が completed になった）。
  // Recent 領域は 10 秒周期で生のページを読み直し、ページを再読み込みしなくてもバッジを消す。
  // 【補足】分割代入 `({ needsContinuation: _flag, ...session }) => session` で needsContinuation だけを取り除いた
  // セッション一覧を返している。待ち時間を 15 秒にしているのは 10 秒周期の読み直しを 1 回は挟むため。
  await page.route(/\/workspaces?\/[^/]+\/sessions(?:\?|$)/, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        sessions: scenarioSessions().map(
          ({ needsContinuation: _flag, ...session }) => session,
        ),
      }),
    });
  });
  await expect(recentBadge(page)).toHaveCount(0, { timeout: 15_000 });
});
