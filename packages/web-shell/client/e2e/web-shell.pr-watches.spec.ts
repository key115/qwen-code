import { expect, test, type Page, type TestInfo } from '@playwright/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  type MockDaemonController,
  type WebShellDaemonScenario,
} from './utils/mockDaemon';

// 【補足】このファイルの役割: 「PR 監視（PR watches）」機能の Web Shell 表示を確かめる Playwright E2E テスト。
// PR 監視とは /autofix-pr コマンドで登録する仕組みで、スケジュールタスク（cron）が定期的に PR のレビュー・CI を
// 確認し、必要ならエージェントが自動修正を push する。ここでは監視一覧ページと、スケジュールタスクのカード上の
// 監視状態表示、および「Stop watch」で所有セッションへ停止コマンドが送られることを検証する。
// デーモンは utils/mockDaemon.ts のモックで、/autofix-pr/watches と /scheduled-tasks は page.route() で固定応答を返す。

// 【補足】モックデーモンが「対応している」と宣言する機能（capabilities.features）。autofix_pr_watches で
// PR 監視 UI が、scheduled_task_gate でスケジュールタスクのゲート（実行前判定）表示が有効になる。
const FEATURES = [
  'session_events',
  'permission_vote',
  'session_permission_vote',
  'session_scope_override',
  'session_source_metadata',
  'workspace_settings',
  'workspace_voice',
  'scheduled_task_gate',
  'autofix_pr_watches',
];

// 【補足】PR 監視 1 件分のテストデータを作る。既定は「PR #12、push 3/10 回、6 分前から修正中（fix）、
// 人間の判断待ち（needsHuman）1 件」の状態。over で一部のフィールドを上書きでき、
// 末尾の `...over`（スプレッド構文）が後勝ちで既定値を置き換える。
// Record<string, unknown> は「任意の文字列キー → 型不明の値」のマップ型（Java の Map<String, Object> に近い）。
function watch(sessionId: string, over: Record<string, unknown> = {}) {
  return {
    pr: 12,
    repo: 'acme/widgets',
    host: 'github.com',
    url: 'https://github.com/acme/widgets/pull/12',
    headRefName: 'feat/cache',
    headSha: 'a'.repeat(40),
    pushes: 3,
    maxPushes: 10,
    session: sessionId,
    preparedAt: '2026-10-27T08:00:00.000Z',
    lastCheck: new Date(Date.now() - 60_000).toISOString(),
    checkedRecently: true,
    lastRound: new Date(Date.now() - 9 * 60_000).toISOString(),
    stopped: null,
    watch: { every: 2, reply: true, instructions: '', task: 'feedc0ffee12' },
    ended: null,
    needsHuman: [
      {
        sha: 'a'.repeat(40),
        at: '2026-10-27T08:30:00.000Z',
        text: 'Should the cache key include the locale? The reviewer and the issue disagree.',
      },
    ],
    worktreeExists: true,
    fix: {
      attempt: '0123456789ab',
      startedAt: new Date(Date.now() - 6 * 60_000).toISOString(),
      fresh: true,
    },
    ...over,
  };
}

// 【補足】PR 監視に対応するスケジュールタスク 1 件のテストデータ。2 分ごとに /autofix-pr tick を実行し、
// gate のコマンド（autofix-pr snapshot --gate）で「新しい変化が無ければ実行しない」判定をする想定。
// gateStatus.lastOutcome: 'quiet' は前回のゲート判定で変化が無かったことを表す。
function task(sessionId: string) {
  return {
    id: 'watch-task',
    name: null,
    cron: '*/2 * * * *',
    prompt: 'Run /autofix-pr tick acme/widgets#12 --task feedc0ffee12',
    gate: '"${QWEN_CODE_CLI:-qwen}" autofix-pr snapshot 12 --gate --repo acme/widgets --host github.com --session web-shell-e2e-session --task feedc0ffee12',
    gateStatus: {
      lastAt: Date.now() - 60_000,
      lastOutcome: 'quiet',
      quietSinceDelivery: 4,
      lastDeliveredAt: Date.now() - 9 * 60_000,
      consecutiveFailures: 0,
    },
    recurring: true,
    enabled: true,
    createdAt: Date.now() - 3_600_000,
    lastFiredAt: Date.now() - 60_000,
    nextRunAt: Date.now() + 60_000,
    sessionId,
    sessionMode: 'persistent',
    modelServiceId: null,
    groupId: null,
    runs: [],
  };
}

// 【補足】モックデーモンを導入し、PR 監視一覧 API とスケジュールタスク API を固定応答で差し替える準備処理。
// 監視は 3 件: (1) このセッションが所有する PR #12 (2) Web Shell 外のセッション（ターミナル等）が所有する PR #40
// (3) マージ済みで停止した PR #7。
async function setup(
  page: Page,
  testInfo: TestInfo,
): Promise<{
  scenario: WebShellDaemonScenario;
  daemon: MockDaemonController;
}> {
  const scenario = createWebShellDaemonScenario({
    capabilities: { features: FEATURES },
  });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  const origin = new URL(String(testInfo.project.use.baseURL)).origin;
  // Registered after the mock daemon, so these answer first.
  // 日本語訳: モックデーモンの後に登録しているので、こちらのルートが先に応答する。
  // 【補足】Playwright の page.route() は後から登録したハンドラが優先される。
  await page.route(`${origin}/autofix-pr/watches`, (route) =>
    route.fulfill({
      json: {
        v: 1,
        available: true,
        root: scenario.capabilities.workspaceCwd,
        now: new Date().toISOString(),
        watches: [
          watch(scenario.sessionId),
          watch('a-terminal-session', {
            pr: 40,
            url: 'https://github.com/acme/widgets/pull/40',
            pushes: 0,
            needsHuman: [],
            fix: null,
            lastRound: null,
            watch: {
              every: 5,
              reply: true,
              instructions: '',
              task: 'abcdefabcdef',
            },
          }),
          watch('gone-session', {
            pr: 7,
            url: 'https://github.com/acme/widgets/pull/7',
            needsHuman: [],
            fix: null,
            stopped: 'merged',
            checkedRecently: false,
          }),
        ],
      },
    }),
  );
  await page.route(`${origin}/scheduled-tasks`, (route) =>
    route.fulfill({ json: { v: 1, tasks: [task(scenario.sessionId)] } }),
  );
  return { scenario, daemon };
}

// 【補足】セッション画面を開き、SSE 接続 → replay_complete 送信 → Loading 表示が消えるまで待つ共通準備処理。
async function gotoSession(
  page: Page,
  scenario: WebShellDaemonScenario,
  daemon: MockDaemonController,
): Promise<void> {
  await page.goto(`/session/${encodeURIComponent(scenario.sessionId)}`);
  await expect(
    page.locator('[data-web-shell-root]:not([data-web-shell-gate])'),
  ).toBeVisible();
  const connection = await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({ sessionId: connection.sessionId, replayedCount: 0 }),
  );
  await expect(page.getByText('Loading...')).toHaveCount(0);
}

// 【補足】PR 監視ページに 3 件が並び、修正中の経過時間・判断待ち件数・外部セッション所有・マージ済みの各状態が
// 表示されることを確認する。続けて「Stop watch」を押すと、監視を所有するセッションへ
// `/autofix-pr stop 12` というプロンプトが送られる（＝停止はエージェント経由で行う）ことを検証する。
test('lists the PR watches and stops one in the session that owns it', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  const { scenario, daemon } = await setup(page, testInfo);
  await gotoSession(page, scenario, daemon);

  await page.getByRole('button', { name: 'PR watches' }).first().click();
  const pageView = page.getByTestId('pr-watches-page');
  await expect(pageView).toBeVisible();
  const watches = pageView.getByTestId('autofix-pr-watch');
  await expect(watches).toHaveCount(3);
  await expect(watches.nth(0)).toContainText('acme/widgets#12');
  await expect(watches.nth(0)).toContainText(
    'Fixing in the background (6 min)',
  );
  await expect(watches.nth(0)).toContainText('Needs your decision (1)');
  await expect(watches.nth(1)).toContainText(
    'Owned by a session outside this Web Shell',
  );
  await expect(pageView).toContainText('PR merged');
  await watches.nth(0).getByText('Needs your decision (1)').click();
  await page.screenshot({
    path: testInfo.outputPath('01-pr-watches-page.png'),
    fullPage: true,
  });

  await watches.nth(0).getByRole('button', { name: 'Stop watch' }).click();
  await expect
    .poll(() =>
      daemon
        .promptRequests()
        .map((request) => JSON.stringify(request.body ?? null)),
    )
    .toEqual([expect.stringContaining('/autofix-pr stop 12')]);
  expect(daemon.promptRequests()[0]?.path).toContain(
    encodeURIComponent(scenario.sessionId),
  );
});

// 【補足】スケジュールタスク一覧側でも、PR 監視に紐づくタスクのカードに監視状態（PR 名・push 回数 3/10・
// Stop watch ボタン）が表示されることを検証する。カードは所有セッションのタスク 1 件分だけ出る。
test("shows a watch's state on its scheduled task's card", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 760 });
  const { scenario, daemon } = await setup(page, testInfo);
  await gotoSession(page, scenario, daemon);

  await page.getByRole('button', { name: 'Scheduled tasks' }).first().click();
  const card = page.getByTestId('autofix-pr-watch');
  await expect(card).toHaveCount(1);
  await expect(card).toContainText('acme/widgets#12');
  await expect(card).toContainText('Pushes 3/10');
  await expect(card.getByRole('button', { name: 'Stop watch' })).toBeVisible();
  await page.screenshot({
    path: testInfo.outputPath('02-scheduled-task-card.png'),
    fullPage: true,
  });
});
