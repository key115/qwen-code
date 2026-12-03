/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import type {
  DaemonSessionScheduledTaskStatus,
  PromptRequest,
} from '@qwen-code/sdk/daemon';
import type { DaemonScheduledTask } from '../daemon/workspace/types';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
  promptIdFor,
  replayCompleteEvent,
  toolCallEvent,
  turnCompleteEvent,
  userTextEvent,
} from './utils/mockDaemon';

// 【補足】このファイルの役割: 1 つのセッションに紐づくスケジュールタスク（定期実行・遅延実行）が、
// ヘッダーのバッジ、入力欄（composer）上のチップ、環境パネル（Environment panel）の一覧に正しく表示され、
// 「Run now」「Disable」「Stop task」の操作が正しい API を呼ぶことを検証する Playwright E2E テスト。
// スケジュールタスクには 2 系統がある:
// - 永続タスク（durable）: デーモンに保存され、/scheduled-tasks API で管理（型 DaemonScheduledTask）。
// - セッション限定タスク（session-scoped）: エージェントが cron_create ツール等でそのセッション内に作るもの。
//   source が 'cron'（定期）や 'wakeup'（一度だけの遅延起動）で、/session/:id/tasks で取得・キャンセルする。
// ./utils/mockDaemon.ts の基本モックに加え、setupScheduledRoutes() でこれらの API をテスト専用に差し替える。
// 環境変数 CAPTURE_SESSION_SCHEDULED_DIR を指定するとドキュメント用のスクリーンショットも保存する。

const SESSION_ID = 'session-scheduled-1';

// 【補足】基準時刻 now からの相対時間でタスクを作る（実行タイミングに依存しない安定したテストにするため）。
// 永続タスク 1 件（毎朝 9 時の CI ダイジェスト）と、セッション限定タスク 2 件（5 分毎の cron と wakeup）を用意し、
// 会話イベントには「ユーザーの依頼 → cron_create ツール呼び出し → アシスタントの返答 → ターン完了」を入れる。
// 戻り値の 3 つはテスト内で状態として書き換えられる。
function buildScenario(now: number) {
  const durableTasks: DaemonScheduledTask[] = [
    {
      id: 'durable-standup',
      name: 'Daily CI digest',
      cron: '0 9 * * *',
      prompt: 'Summarize overnight CI results and open regressions.',
      recurring: true,
      enabled: true,
      createdAt: now - 3_600_000,
      lastFiredAt: now - 600_000,
      nextRunAt: now + 45 * 60_000,
      sessionId: SESSION_ID,
      sessionMode: 'persistent',
      runs: [],
    },
  ];
  const sessionTasks: DaemonSessionScheduledTaskStatus[] = [
    {
      id: 'cron-build-watch',
      source: 'cron',
      cronExpr: '*/5 * * * *',
      prompt: 'Check the release pipeline status and report any failed jobs.',
      recurring: true,
      createdAt: now - 120_000,
      expiresAt: now + 3_600_000,
      lastFiredAt: null,
      nextRunAt: now + 3 * 60_000,
    },
    {
      id: 'wakeup-deploy-check',
      source: 'wakeup',
      cronExpr: '@wakeup',
      prompt: 'Verify canary rollout metrics after the soak window.',
      recurring: false,
      createdAt: now - 60_000,
      expiresAt: null,
      lastFiredAt: null,
      nextRunAt: now + 8 * 60_000,
    },
  ];

  const scenario = createWebShellDaemonScenario({
    sessionId: SESSION_ID,
    events: [
      userTextEvent(
        'Watch the release pipeline every 5 minutes and follow up on canary metrics.',
        { id: 1 },
      ),
      toolCallEvent(
        'tool-cron-1',
        'cron_create',
        {
          cron: '*/5 * * * *',
          prompt:
            'Check the release pipeline status and report any failed jobs.',
          recurring: true,
          durable: false,
        },
        {
          id: 2,
          rawOutput: {
            returnDisplay:
              'Scheduled cron-build-watch (*/5 * * * *, recurring)',
            llmContent: 'Created scheduled task (id: cron-build-watch)',
          },
        },
      ),
      assistantTextEvent(
        'Scheduled the 5-minute pipeline check and armed a canary follow-up wakeup in this session.',
        { id: 3 },
      ),
      turnCompleteEvent('prompt-scheduled-1', { id: 4 }),
    ],
  });

  return { scenario, durableTasks, sessionTasks };
}

// 【補足】スケジュールタスク関連 API の簡易インメモリ実装を page.route で登録する。state はテストと共有され、
// 操作で呼ばれた内容（cancelledPayloads / patchedPayloads / manualRunTaskIds）を記録して後で検証する。
// 対応する API:
// - GET  /scheduled-tasks                    : 永続タスク一覧
// - POST /scheduled-tasks/:id/run            : 手動実行の記録（runs に kind: 'manual' を追加）
// - PATCH /scheduled-tasks/:id               : enabled の切り替え
// - GET  /session/:id/tasks                  : セッション限定タスク一覧（scheduledTasks に入る）
// - POST /session/:id/tasks/:taskId/cancel   : セッション限定タスクの停止（一覧から削除）
// それ以外は route.fallback() で基本のモックデーモンに渡す。
async function setupScheduledRoutes(
  page: Page,
  baseURL: string,
  state: {
    durableTasks: DaemonScheduledTask[];
    sessionTasks: DaemonSessionScheduledTaskStatus[];
    cancelledPayloads: Array<{ taskId: string; kind: unknown }>;
    patchedPayloads: Array<{ taskId: string; body: Record<string, unknown> }>;
    manualRunTaskIds: string[];
  },
) {
  const origin = new URL(baseURL).origin;
  await page.route(
    (url) =>
      url.origin === origin &&
      (url.pathname === '/scheduled-tasks' ||
        url.pathname.startsWith('/scheduled-tasks/') ||
        url.pathname === `/session/${SESSION_ID}/tasks` ||
        url.pathname.startsWith(`/session/${SESSION_ID}/tasks/`)),
    async (route) => {
      const url = new URL(route.request().url());
      const method = route.request().method();

      if (url.pathname === '/scheduled-tasks' && method === 'GET') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ tasks: state.durableTasks }),
        });
        return;
      }

      const runMatch = url.pathname.match(/^\/scheduled-tasks\/([^/]+)\/run$/);
      if (runMatch && method === 'POST') {
        const taskId = decodeURIComponent(runMatch[1]!);
        state.manualRunTaskIds.push(taskId);
        const task = state.durableTasks.find((item) => item.id === taskId);
        const at = Date.now();
        const updated = task && {
          ...task,
          lastFiredAt: at,
          runs: [
            ...task.runs,
            { at, kind: 'manual' as const, sessionId: SESSION_ID },
          ],
        };
        if (updated) {
          state.durableTasks = state.durableTasks.map((item) =>
            item.id === taskId ? updated : item,
          );
        }
        await route.fulfill({
          status: updated ? 200 : 404,
          contentType: 'application/json',
          body: JSON.stringify(updated ?? { error: 'not found' }),
        });
        return;
      }

      const patchMatch = url.pathname.match(/^\/scheduled-tasks\/([^/]+)$/);
      if (patchMatch && method === 'PATCH') {
        const taskId = decodeURIComponent(patchMatch[1]!);
        const body = (route.request().postDataJSON() ?? {}) as Record<
          string,
          unknown
        >;
        state.patchedPayloads.push({ taskId, body });
        state.durableTasks = state.durableTasks.map((task) =>
          task.id === taskId && typeof body['enabled'] === 'boolean'
            ? { ...task, enabled: body['enabled'] }
            : task,
        );
        const updated = state.durableTasks.find((task) => task.id === taskId);
        await route.fulfill({
          status: updated ? 200 : 404,
          contentType: 'application/json',
          body: JSON.stringify(updated ?? { error: 'not found' }),
        });
        return;
      }

      if (url.pathname === `/session/${SESSION_ID}/tasks` && method === 'GET') {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            v: 1,
            sessionId: SESSION_ID,
            now: Date.now(),
            tasks: [],
            scheduledTasks: state.sessionTasks,
          }),
        });
        return;
      }

      const cancelMatch = url.pathname.match(
        new RegExp(`^/session/${SESSION_ID}/tasks/([^/]+)/cancel$`),
      );
      if (cancelMatch && method === 'POST') {
        const taskId = decodeURIComponent(cancelMatch[1]!);
        const body = (route.request().postDataJSON() ?? {}) as Record<
          string,
          unknown
        >;
        state.cancelledPayloads.push({ taskId, kind: body['kind'] });
        const before = state.sessionTasks.length;
        state.sessionTasks = state.sessionTasks.filter(
          (task) => task.id !== taskId,
        );
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            cancelled: state.sessionTasks.length < before,
          }),
        });
        return;
      }

      await route.fallback();
    },
  );
}

// 【補足】1 本の長いシナリオで次の順に検証する:
// 1. 表示: ヘッダーのバッジに合計 3 件、composer のチップにセッション限定 2 件、環境パネルに 3 件
//    （Persistent / Session / Loop の種別表示付き）。
// 2. 狭い画面（430px）でも環境パネルを開けて、ページが横にはみ出さない。
// 3. 「Run now」: 記録用の API だけでなく、実際にそのプロンプトがセッションに送信される。
// 4. 「Disable」: PATCH で enabled: false が送られる。
// 5. 「Stop task」: セッション限定タスクを cancel API で停止し、停止済みの表示になる。
// 6. リロード後は 2 件に減り、停止済みタスクの作成カードは「作成時のスナップショット」表示になる。
test('@smoke surfaces durable and session-scoped scheduled tasks in header, composer chips, and environment panel', async ({
  page,
}, testInfo) => {
  const baseURL = testInfo.project.use.baseURL ?? 'http://127.0.0.1:5174';
  const now = Date.now();
  const { scenario, durableTasks, sessionTasks } = buildScenario(now);
  scenario.capabilities.features.push('scheduled_task_owner_selection');
  const state = {
    durableTasks,
    sessionTasks,
    cancelledPayloads: [] as Array<{ taskId: string; kind: unknown }>,
    patchedPayloads: [] as Array<{
      taskId: string;
      body: Record<string, unknown>;
    }>,
    manualRunTaskIds: [] as string[],
  };

  const daemon = await installMockDaemon(page, scenario, { baseURL });
  await setupScheduledRoutes(page, baseURL, state);

  await page.addInitScript(() => {
    window.localStorage.setItem('qwen-code-web-shell-language', 'en');
    window.localStorage.setItem('qwen-code-web-shell-theme', 'dark');
  });
  await page.setViewportSize({ width: 430, height: 780 });
  await page.goto(`${baseURL}/session/${SESSION_ID}?theme=dark`);
  // The daemon ends its initial snapshot replay with this sentinel. Without
  // it, a bound manual run correctly remains latched until replay completes.
  // （デーモンは初回スナップショットの再生（replay）をこの番兵イベントで締めくくる。これが無いと、
  // セッションに紐づいた手動実行は、再生完了まで正しく保留（ラッチ）されたままになってしまう）
  await daemon.sse.waitForConnection(SESSION_ID);
  await daemon.sendEvent(
    replayCompleteEvent({ sessionId: SESSION_ID, replayedCount: 0 }),
  );

  const headerEntry = page.locator('[data-web-shell-scheduled-tasks-entry]');
  await expect(headerEntry).toBeVisible();
  await expect(headerEntry).toHaveAttribute('data-active', 'true');
  await expect(headerEntry).toContainText('3');

  const composerChip = page.locator('[data-testid="composer-scheduled-chip"]');
  await expect(composerChip).toBeVisible();
  await expect(composerChip).toContainText('2 scheduled tasks');

  await headerEntry.click();
  const section = page.locator(
    '[data-testid="environment-scheduled-tasks-section"]',
  );
  await expect(section).toBeVisible();
  await expect(
    section.locator('[data-testid="environment-scheduled-task"]'),
  ).toHaveCount(3);
  await expect(section).toContainText('Daily CI digest');
  await expect(section).toContainText('Persistent');
  await expect(section).toContainText('Check the release pipeline status');
  await expect(section).toContainText('Session');
  await expect(section).toContainText('Verify canary rollout metrics');
  await expect(section).toContainText('Loop');
  await expect(
    page.locator('[data-scheduled-task-status="active"]'),
  ).toHaveCount(1);

  // 【補足】スクリーンショット撮影モード（任意）。ダーク/ライト両テーマで撮る。撮影前に blur() して
  // フォーカスリングが写り込まないようにしている。通常の CI 実行ではこのブロックは実行されない。
  const captureDir = process.env['CAPTURE_SESSION_SCHEDULED_DIR'];
  if (captureDir) {
    await mkdir(captureDir, { recursive: true });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.evaluate(() => {
      if (document.activeElement instanceof HTMLElement) {
        document.activeElement.blur();
      }
    });
    await page.screenshot({
      path: join(captureDir, 'session-scheduled-tasks-dark.png'),
      animations: 'disabled',
    });

    await page.evaluate(() => {
      window.localStorage.setItem('qwen-code-web-shell-theme', 'light');
    });
    await page.goto(`${baseURL}/session/${SESSION_ID}?theme=light`);
    await daemon.sse.waitForConnection(SESSION_ID);
    await daemon.sendEvent(
      replayCompleteEvent({ sessionId: SESSION_ID, replayedCount: 0 }),
    );
    await expect(headerEntry).toBeVisible();
    await expect(section).toBeVisible();
    await page.evaluate(() => {
      if (document.activeElement instanceof HTMLElement) {
        document.activeElement.blur();
      }
    });
    await page.screenshot({
      path: join(captureDir, 'session-scheduled-tasks-light.png'),
      animations: 'disabled',
    });
  }

  // Narrow Chromium viewport (not a claim of native mobile WebKit coverage):
  // the environment moves behind its reachable header entry rather than
  // keeping the desktop dock forced open, so explicitly reopen it here.
  // （狭い Chromium ビューポートでの確認であり、ネイティブのモバイル WebKit を網羅する主張ではない。
  // 狭い画面では環境パネルはデスクトップ用のドックを開きっぱなしにせず、到達可能なヘッダーの入口の奥に
  // 移るので、ここで明示的に開き直す）
  await page.setViewportSize({ width: 430, height: 780 });
  await expect(headerEntry).toBeVisible();
  await headerEntry.click();
  await expect(section).toBeVisible();
  const viewportMetrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  expect(viewportMetrics.scrollWidth).toBeLessThanOrEqual(
    viewportMetrics.clientWidth + 1,
  );
  if (captureDir) {
    await page.evaluate(() => {
      if (document.activeElement instanceof HTMLElement) {
        document.activeElement.blur();
      }
    });
    await page.screenshot({
      path: join(captureDir, 'session-scheduled-tasks-narrow-chromium.png'),
      animations: 'disabled',
    });
  }
  await page.setViewportSize({ width: 1440, height: 900 });

  const durableRow = section
    .locator('[data-testid="environment-scheduled-task"]')
    .filter({ hasText: 'Daily CI digest' });
  await durableRow
    .getByRole('button', { name: 'Run now', exact: true })
    .click();

  // The real EnvironmentPanel → App seam must submit the actual prompt, not
  // regress to a record-only POST /scheduled-tasks/:id/run.
  // （本物の EnvironmentPanel → App の接合部が実際のプロンプトを送信すること。記録だけの
  // POST /scheduled-tasks/:id/run に退行してはいけない。そこで、モックデーモンが受けたプロンプト要求の中に
  // タスクのプロンプト文と同じテキストがあるかを確認し、さらに run API も呼ばれたことを確認する）
  await expect
    .poll(() =>
      daemon.promptRequests().some((request) => {
        const body = request.body as {
          prompt?: readonly { type?: unknown; text?: unknown }[];
        };
        return body.prompt?.some(
          (part) =>
            part.type === 'text' && part.text === durableTasks[0]!.prompt,
        );
      }),
    )
    .toBe(true);
  await expect.poll(() => state.manualRunTaskIds).toEqual(['durable-standup']);

  // The intercepted daemon accepts a prompt but does not invent model output.
  // Finish that exact prompt so later reload/restore checks run from an idle session.
  // （横取りしたデーモンはプロンプトを受け付けるが、モデルの出力を勝手に作りはしない。
  // 後続のリロード・復元の確認がアイドル状態のセッションから始まるよう、そのプロンプトを明示的に完了させる。
  // promptIdFor() で最後の要求からプロンプト ID を求め、返答とターン完了イベントを SSE で流す）
  const manualPromptId = promptIdFor(
    daemon.promptRequests().at(-1)?.body as PromptRequest,
  );
  await daemon.burstEvents([
    assistantTextEvent('Manual run acknowledged in the mock daemon.', {
      sessionId: SESSION_ID,
    }),
    turnCompleteEvent(manualPromptId, { sessionId: SESSION_ID }),
  ]);
  await expect(
    page.getByText('Manual run acknowledged in the mock daemon.'),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'esc to cancel', exact: true }),
  ).toHaveCount(0);

  await durableRow
    .getByRole('button', { name: 'Disable', exact: true })
    .click();
  await expect
    .poll(() => state.patchedPayloads)
    .toEqual([{ taskId: 'durable-standup', body: { enabled: false } }]);
  await expect(durableRow).toHaveAttribute('data-enabled', 'false');

  // An explicit detail-page cancellation has a known result, unlike a task
  // merely disappearing from the poll after it fired or expired.
  // （詳細ページからの明示的な停止は結果が確定している。タスクが実行済み・期限切れでポーリング結果から
  // 単に消えた場合とは違うので、「もうアクティブではない」と言い切って表示できる）
  const creationCardButton = page.getByRole('button', {
    name: 'Open',
    exact: true,
  });
  await expect(creationCardButton).toHaveCount(1);
  await creationCardButton.click();
  await page.getByRole('button', { name: 'Stop task', exact: true }).click();
  await expect
    .poll(() => state.cancelledPayloads)
    .toEqual([{ taskId: 'cron-build-watch', kind: 'cron' }]);
  await expect(
    page.getByText('This session-scoped scheduled task is no longer active.'),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Stop task', exact: true }),
  ).toHaveCount(0);

  // 【補足】リロード後: 停止したタスクは一覧から消え（2 件）、会話中の作成カード（cron_create の結果）は残るが、
  // 実行中を示す状態表示（data-scheduled-task-status）の配下ではなくなる。環境パネルを閉じてから開いても、
  // 「作成時のスナップショット」として表示され、Stop task ボタンは出ない。
  await page.reload();
  await headerEntry.click();
  await expect(section).toBeVisible();
  await expect(
    section.locator('[data-testid="environment-scheduled-task"]'),
  ).toHaveCount(2);
  await expect(composerChip).toContainText('1 scheduled task');
  await expect(headerEntry).toContainText('2');
  await expect(creationCardButton).toBeVisible();
  await expect(
    creationCardButton.locator(
      'xpath=ancestor::div[@data-scheduled-task-status]',
    ),
  ).toHaveCount(0);

  await page
    .getByRole('button', {
      name: 'Toggle environment information',
      exact: true,
    })
    .click();
  await expect(
    page.locator('[data-testid="environment-panel"]'),
  ).not.toBeVisible();
  await creationCardButton.click();
  await expect(
    page.getByText(
      'This is a session-scoped scheduled task. Showing the snapshot from when it was created.',
      { exact: true },
    ),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Stop task', exact: true }),
  ).toHaveCount(0);
});
