import { expect, test } from '@playwright/test';
import type { DaemonSessionStatsStatus } from '@qwen-code/sdk/daemon';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  turnCompleteEvent,
  userTextEvent,
} from './utils/mockDaemon';

// 【補足】このファイルの役割: 入力欄の下に表示される使用量表示（[data-web-shell-composer-usage]）の E2E テスト。
// 表示例: "2 turns·26 tok/s · 4.2M tok·92% cache hit"（ターン数・出力速度・総トークン数・キャッシュヒット率）。
// - 値はデーモンの GET /session/:id/stats（DaemonSessionStatsStatus 型。@qwen-code/sdk/daemon で定義）から取得する。
//   テストでは page.route() でこの API を横取りし、任意の統計値やエラーを返す。
// - 検証内容: 言語/テーマ/幅ごとの表示、モデル応答の usage 更新時の再取得、取得失敗時の非表示（エラートーストも出さない）、
//   バックグラウンド処理中の追従と終了時の更新、過去セッションの読み込み完了までの取得待ち。
// - page.clock（Playwright の偽タイマー）で setTimeout/setInterval の時間を手動で進め、ポーリングを決定的に試す。

// 【補足】統計 API のレスポンスを組み立てる。prompt（入力トークン数）だけを変えられ、
// 出力 120,000 トークン、キャッシュ率 92% などは固定。総トークン = prompt + 120,000 として表示される。
function statsFor(
  sessionId: string,
  workspaceCwd: string,
  prompt: number,
): DaemonSessionStatsStatus {
  return {
    v: 1,
    sessionId,
    workspaceCwd,
    sessionStartTimeMs: 1_000,
    durationMs: 600_000,
    promptCount: 2,
    models: {
      'qwen3.8-max': {
        api: { totalRequests: 35, totalErrors: 0, totalLatencyMs: 300_000 },
        tokens: {
          prompt,
          candidates: 120_000,
          total: prompt + 120_000,
          cached: Math.round(prompt * 0.92),
          thoughts: 40_000,
        },
        generation: {
          timedRequests: 35,
          totalTtftMs: 42_000,
          totalGenerationDurationMs: 4_000_000,
          totalThroughputOutputTokens: 120_000,
          totalTimedGenerationDurationMs: 4_000_000,
          totalOutputSpeedTokens: 120_000,
          totalOutputSpeedDurationMs: 4_615_000,
        },
      },
    },
    tools: {
      totalCalls: 0,
      totalSuccess: 0,
      totalFail: 0,
      totalDurationMs: 0,
      byName: {},
    },
    files: { totalLinesAdded: 0, totalLinesRemoved: 0 },
  };
}

// 【補足】幅・言語・テーマの 3 通りで表示内容とレイアウトを検証する:
// 1. 言語とテーマは localStorage に事前設定する（addInitScript はページの JS より先に実行される）。
// 2. 期待される文言（中国語/英語）で表示され、画面幅からはみ出さない。390px 幅では各項目の文字が切れていない。
// 3. usage メタデータ付きのアシスタント応答チャンクが届くと stats を再取得し、新しい合計（8.12M tok）に更新される。
// 4. 表示をクリックするとトークン使用量パネル（token-usage-panel）が開く。
for (const { width, language, theme } of [
  { width: 1200, language: 'zh-CN', theme: 'dark' },
  { width: 1200, language: 'en', theme: 'light' },
  { width: 390, language: 'zh-CN', theme: 'light' },
]) {
  test(`composer usage reading ${width}px ${language} ${theme} @smoke`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width, height: 800 });
    await page.addInitScript(
      ({ language, theme }) => {
        localStorage.setItem('qwen-code-web-shell-language', language);
        localStorage.setItem('qwen-code-web-shell-theme', theme);
      },
      { language, theme },
    );
    const scenario = createWebShellDaemonScenario({
      events: [
        userTextEvent('Summarize the repository layout.', { id: 1 }),
        assistantTextEvent('The repository has core, cli and web-shell.', {
          id: 2,
        }),
        turnCompleteEvent('usage-1', { id: 3 }),
      ],
    });
    const daemon = await installMockDaemon(page, scenario, {
      baseURL: String(testInfo.project.use.baseURL),
    });
    // 【補足】stats は後で差し替えられるよう let で持ち、route ハンドラ（クロージャ）が最新値を返す。
    // reads は取得回数のカウンタで、再取得が起きたかの判定に使う。
    let stats = statsFor(scenario.sessionId, scenario.workspaceCwd, 4_080_000);
    let reads = 0;
    await page.route('**/session/*/stats', (route) => {
      reads++;
      return route.fulfill({ json: stats });
    });
    await page.goto(`/session/${encodeURIComponent(scenario.sessionId)}`);
    const connection = await daemon.sse.waitForConnection(scenario.sessionId);
    await daemon.sendEvent(
      replayCompleteEvent({
        sessionId: connection.sessionId,
        replayedCount: 3,
      }),
    );

    const zh = language === 'zh-CN';
    const bar = page.locator('[data-web-shell-composer-usage]');
    // 120,000 tok over 4,615 s; 92% of 4.08M input tokens cached.
    // （日本語）120,000 トークンを 4,615 秒で出力（≒26 tok/s）。入力 4.08M トークンの 92% がキャッシュ済み。
    await expect(bar).toHaveText(
      zh
        ? '2 轮·26 tok/s · 4.2M tok·缓存命中 92%'
        : '2 turns·26 tok/s · 4.2M tok·92% cache hit',
    );
    await page.screenshot({
      path: testInfo.outputPath(
        `composer-usage-${width}-${language}-${theme}.png`,
      ),
    });
    const box = await bar.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(width);
    if (width === 390) {
      const overflows = await bar
        .locator('[data-stat] > span')
        .evaluateAll((elements) =>
          elements.map((element) => element.scrollWidth - element.clientWidth),
        );
      expect(overflows).toHaveLength(2);
      expect(overflows.every((overflow) => overflow <= 0)).toBe(true);
    }

    // A usage update from a model response reads the stats again.
    // （日本語）モデル応答に含まれる使用量（usage）の更新を受けると、統計を再取得する。
    stats = statsFor(scenario.sessionId, scenario.workspaceCwd, 8_000_000);
    const before = reads;
    await daemon.sendEvent({
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: ' Done.' },
          _meta: { usage: { inputTokens: 52_000, outputTokens: 900 } },
        },
      },
    });
    await expect.poll(() => reads).toBeGreaterThan(before);
    await expect(bar).toContainText('8.12M tok');

    await bar.getByRole('button').click();
    await expect(page.getByTestId('token-usage-panel')).toBeVisible();
  });
}

// 【補足】stats API が 500 エラーを返した場合、使用量表示は出さず、"Load stats failed" のような
// エラートーストも表示しない（補助的な情報の取得失敗でユーザーを煩わせない）ことを確認する。
// waitForResponse で失敗レスポンスの受信完了を待ってから時計を 1 秒進め、エラー処理の描画を反映させる。
test('composer usage reading stays hidden and silent when stats fail @smoke', async ({
  page,
}, testInfo) => {
  await page.clock.install({ time: new Date('2026-11-10T00:00:00Z') });
  await page.clock.pauseAt(new Date('2026-11-10T01:00:00Z'));
  const scenario = createWebShellDaemonScenario({
    events: [
      userTextEvent('Hello', { id: 1 }),
      assistantTextEvent('Hi.', { id: 2 }),
      turnCompleteEvent('usage-fail', { id: 3 }),
    ],
  });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  const failedStats = page.waitForResponse(
    (response) =>
      response.url().endsWith(`/session/${scenario.sessionId}/stats`) &&
      response.status() === 500,
  );
  await page.route('**/session/*/stats', (route) => {
    return route.fulfill({ status: 500, json: { error: 'boom' } });
  });
  await page.goto(`/session/${encodeURIComponent(scenario.sessionId)}`);
  const connection = await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({ sessionId: connection.sessionId, replayedCount: 3 }),
  );
  await expect(page.getByText('Hi.', { exact: true })).toBeVisible();
  await (await failedStats).finished();
  // Let the rejection render without reaching the toast's 5 s dismissal.
  // （日本語）トーストの 5 秒の自動消去に達しない範囲で時間を進め、失敗（rejection）の結果を描画させる。
  await page.clock.runFor(1_000);
  expect(await page.locator('[data-web-shell-composer-usage]').count()).toBe(0);
  expect(await page.getByText(/Load stats failed/).count()).toBe(0);
});

// 【補足】バックグラウンドタスク（サブエージェントなど）が動いている間の使用量更新のテスト:
// 1. セッションの live-state API（1 秒間隔でポーリング）を横取りし、backgroundRunning 変数で状態を切り替える。
// 2. 子エージェント（parentToolCallId 付き）の usage 更新では即座には再取得しない（1 秒後も reads 不変）が、
//    バックグラウンド中の定期更新により数秒後には新しい値（8.12M）に追従する。
// 3. バックグラウンドが終わる（idle になる）と最終値（9.12M）を取得し、その後は再取得が止まる（無駄なポーリングをしない）。
test('composer usage follows background work and refreshes when it settles @smoke', async ({
  page,
}, testInfo) => {
  await page.clock.install({ time: new Date('2026-11-10T00:00:00Z') });
  await page.clock.pauseAt(new Date('2026-11-10T01:00:00Z'));
  const scenario = createWebShellDaemonScenario({
    capabilities: {
      features: [
        'session_events',
        'session_source_metadata',
        'workspace_session_live_state',
      ],
      sessionLiveStatePollIntervalMs: 1_000,
    },
    events: [
      userTextEvent('Continue investigating in the background.', { id: 1 }),
      assistantTextEvent('The background agent is still working.', { id: 2 }),
      turnCompleteEvent('usage-background', { id: 3 }),
    ],
  });
  // 【補足】スプレッド構文 `{ ...obj, key: value }` で既存のセッション情報をコピーしつつ一部を上書きする。
  let backgroundRunning = true;
  scenario.sessions[0] = {
    ...scenario.sessions[0],
    hasActivePrompt: false,
    hasRunningBackgroundTasks: true,
    activeWorkState: 'active',
  };
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await page.route(
    /\/workspaces\/.*\/sessions\/live-state(?:\?.*)?$/,
    (route) =>
      route.fulfill({
        json: {
          v: 1,
          catalogVersion: scenario.sessionCatalogVersion,
          sessions: [
            {
              sessionId: scenario.sessionId,
              clientCount: 1,
              hasActivePrompt: false,
              hasRunningBackgroundTasks: backgroundRunning,
              activeWorkState: backgroundRunning ? 'active' : 'idle',
              isWaitingForPermission: false,
              isWaitingForUserQuestion: false,
            },
          ],
        },
      }),
  );
  let stats = statsFor(scenario.sessionId, scenario.workspaceCwd, 4_080_000);
  let reads = 0;
  await page.route('**/session/*/stats', (route) => {
    reads++;
    return route.fulfill({ json: stats });
  });
  await page.goto(`/session/${encodeURIComponent(scenario.sessionId)}`);
  const connection = await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({ sessionId: connection.sessionId, replayedCount: 3 }),
  );
  const bar = page.locator('[data-web-shell-composer-usage]');
  const backgroundMarker = page.locator(
    '[data-web-shell-session-background-running]',
  );
  await expect(backgroundMarker).toBeVisible();
  await expect(bar).toContainText('4.2M tok');
  await page.clock.runFor(1_000);

  stats = statsFor(scenario.sessionId, scenario.workspaceCwd, 8_000_000);
  const beforeChildUsage = reads;
  await daemon.sendEvent({
    v: 1,
    type: 'session_update',
    data: {
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '' },
        _meta: {
          parentToolCallId: 'background-agent',
          usage: { inputTokens: 52_000, outputTokens: 900 },
        },
      },
    },
  });
  await page.clock.runFor(1_000);
  expect(reads).toBe(beforeChildUsage);
  await expect(bar).toContainText('4.2M tok');
  await page.clock.runFor(5_000);
  await expect(bar).toContainText('8.12M tok');

  stats = statsFor(scenario.sessionId, scenario.workspaceCwd, 9_000_000);
  backgroundRunning = false;
  await page.clock.runFor(1_000);
  await expect(backgroundMarker).toHaveCount(0);
  await page.clock.runFor(1_000);
  await expect(bar).toContainText('9.12M tok');
  const settledReads = reads;
  await page.clock.runFor(6_000);
  expect(reads).toBe(settledReads);
});

// 【補足】過去セッションへ切り替えたとき、そのセッションの読み込み（POST .../load）が完了するまで
// stats を取得しないことのテスト。読み込み前に取得すると 404（session_not_found）になり、無駄な要求やエラーになるため。
// 1. load の応答を loadGate（手動で解決する Promise）で止めておき、読み込み中の stats 要求を記録する。
// 2. 読み込み中に時間を進めても previous-session の stats 要求は 0 件であること。
// 3. 読み込みを解放（releaseLoad）し replay 完了後に、新しいセッションの値（8.12M）が表示され、
//    previous-session への要求はすべて ready=true 以降だったことを確認する。
test('composer usage waits for a historical session to finish loading @smoke', async ({
  page,
}, testInfo) => {
  await page.clock.install({ time: new Date('2026-11-10T00:00:00Z') });
  await page.clock.pauseAt(new Date('2026-11-10T01:00:00Z'));
  // 【補足】ラベル付きの 1 ターン分（質問・usage 付き回答・ターン完了）のイベント列を作るヘルパー。
  const replayFor = (label: string, id: number, sessionId?: string) => [
    userTextEvent(`${label} question`, { id, sessionId }),
    {
      ...assistantTextEvent(`${label} answer`, { id: id + 1, sessionId }),
      data: {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: `${label} answer` },
          _meta: { usage: { inputTokens: 100, outputTokens: 20 } },
        },
      },
    },
    turnCompleteEvent(`${label}-turn`, { id: id + 2, sessionId }),
  ];
  const scenario = createWebShellDaemonScenario({ events: replayFor('A', 1) });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  let ready = false;
  let loadStarted = false;
  // 【補足】`let x!: T` は「後で必ず代入される」と TypeScript に伝える確定代入アサーション。
  // Promise のコンストラクタ内で resolve 関数を外へ取り出し、テスト側から任意のタイミングで解決できるようにする。
  let releaseLoad!: () => void;
  const loadGate = new Promise<void>((resolve) => {
    releaseLoad = resolve;
  });
  const reads: boolean[] = [];
  await page.route('**/session/*/stats', (route) => {
    const id = new URL(route.request().url()).pathname.split('/').at(-2)!;
    if (id === 'previous-session') {
      reads.push(ready);
      if (!ready) {
        return route.fulfill({
          status: 404,
          json: { code: 'session_not_found', sessionId: id },
        });
      }
    }
    return route.fulfill({
      json: statsFor(
        id,
        scenario.workspaceCwd,
        id === 'previous-session' ? 8_000_000 : 4_080_000,
      ),
    });
  });
  await page.route('**/session/previous-session/load', async (route) => {
    loadStarted = true;
    await loadGate;
    ready = true;
    await route.fulfill({
      json: {
        sessionId: 'previous-session',
        workspaceCwd: scenario.workspaceCwd,
        attached: true,
        clientId: scenario.clientId,
        createdAt: new Date().toISOString(),
        hasActivePrompt: false,
        state: { ...scenario.state, displayName: 'Previous Session' },
        compactedReplay: replayFor('B', 101, 'previous-session'),
        liveJournal: [],
        lastEventId: 103,
      },
    });
  });

  await page.goto(`/session/${scenario.sessionId}?language=en`);
  await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({ sessionId: scenario.sessionId, replayedCount: 3 }),
  );
  const bar = page.locator('[data-web-shell-composer-usage]');
  await expect(bar).toContainText('4.2M tok');
  await page
    .locator('[data-sidebar-shell]')
    .getByText('Previous Session', { exact: true })
    .click();
  await expect.poll(() => loadStarted).toBe(true);
  await page.clock.runFor(1_500);
  const readsWhileLoading = [...reads];
  releaseLoad();
  await daemon.sse.waitForConnection('previous-session');
  await daemon.sendEvent(
    replayCompleteEvent({ sessionId: 'previous-session', replayedCount: 3 }),
  );
  await expect(page.getByText('B answer', { exact: true })).toBeVisible();
  await expect(page).toHaveURL(/\/session\/previous-session/);
  await page.clock.runFor(1_000);
  await expect(bar).toContainText('8.12M tok');
  expect(readsWhileLoading).toEqual([]);
  expect(reads.every(Boolean)).toBe(true);
});
