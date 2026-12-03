/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: アシスタントの回答の下に出る評価ボタン（Satisfied / Not satisfied、
// いわゆる 👍/👎）の E2E テスト。押すとデーモンの /session/<id>/feedback に
// { promptId, rating: 'up' | 'down' } が送られる（品質改善用のテレメトリ）。
// 検証内容: 送信内容、取り消し時は送らない、切り替え時は新しい方向を送る、
// デーモンが 'session_turn_feedback' 機能を持たなければボタンを出さない、送信失敗でも表示は保つ。
import { expect, test, type Page, type TestInfo } from '@playwright/test';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  turnCompleteEvent,
  userTextEvent,
} from './utils/mockDaemon';

// 【補足】評価対象のターン（プロンプト）を識別する ID。送信されるフィードバックにこの ID が入ることを確認する。
const PROMPT_ID = 'prompt-feedback-e2e';

interface FeedbackRequest {
  promptId: string;
  rating: string;
}

// 【補足】1 往復分の会話を持つセッションを開く共通準備。
// opts.feature: false なら評価機能の capability を付けない、opts.failTelemetry: true なら送信 API を 500 にする。
// 戻り値の requests に送信されたフィードバックの body が記録される。
async function openFeedbackSession(
  page: Page,
  testInfo: TestInfo,
  opts: { feature?: boolean; failTelemetry?: boolean } = {},
): Promise<{ requests: FeedbackRequest[] }> {
  const scenario = createWebShellDaemonScenario({
    events: [
      userTextEvent('How do I mark an answer?', {
        id: 1,
        promptId: PROMPT_ID,
      }),
      assistantTextEvent('Use the marks below the answer.', { id: 2 }),
      turnCompleteEvent(PROMPT_ID, { id: 3 }),
    ],
  });
  if (opts.feature !== false) {
    scenario.capabilities.features.push('session_turn_feedback');
  }
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  const requests: FeedbackRequest[] = [];
  // Registered after the mock daemon so this route wins over any catch-all.
  // （訳）モックデーモンより後に登録することで、モック側の包括的なルートよりこちらが優先される。
  // 【補足】Playwright の page.route は後から登録したハンドラーが先に評価される。
  await page.route('**/session/*/feedback', (route) => {
    requests.push(route.request().postDataJSON() as FeedbackRequest);
    return route.fulfill({
      status: opts.failTelemetry ? 500 : 200,
      contentType: 'application/json',
      body: JSON.stringify(
        opts.failTelemetry ? { error: 'telemetry down' } : { recorded: true },
      ),
    });
  });
  await page.goto(`/session/${encodeURIComponent(scenario.sessionId)}?lang=en`);
  const connection = await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({
      sessionId: connection.sessionId,
      replayedCount: scenario.events.length,
    }),
  );
  await expect(page.getByText('Use the marks below the answer.')).toBeVisible();
  return { requests };
}

// 【補足】評価ボタンのロケーター。label はユニオン型（2 つの文字列のどちらか）で、誤った名前をコンパイル時に防ぐ。
function mark(page: Page, label: 'Satisfied' | 'Not satisfied') {
  return page.getByRole('button', { name: label, exact: true });
}

test('offers the marks and reports a satisfied mark', async ({
  page,
}, testInfo) => {
  // 【補足】満足を押すとボタンが押下状態（aria-pressed=true）になり、rating 'up' が 1 回送られる。
  const { requests } = await openFeedbackSession(page, testInfo);

  await mark(page, 'Satisfied').click();

  await expect(mark(page, 'Satisfied')).toHaveAttribute('aria-pressed', 'true');
  expect(requests).toEqual([{ promptId: PROMPT_ID, rating: 'up' }]);
});

// 【補足】不満を押すと rating 'down' が送られる。
test('reports a dissatisfied mark', async ({ page }, testInfo) => {
  const { requests } = await openFeedbackSession(page, testInfo);

  await mark(page, 'Not satisfied').click();

  await expect(mark(page, 'Not satisfied')).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  expect(requests).toEqual([{ promptId: PROMPT_ID, rating: 'down' }]);
});

// 【補足】同じボタンをもう一度押して評価を取り消しても、取り消しのリクエストは送らない（最初の 'up' だけ）。
test('clearing a lit mark sends nothing', async ({ page }, testInfo) => {
  const { requests } = await openFeedbackSession(page, testInfo);

  await mark(page, 'Satisfied').click();
  await mark(page, 'Satisfied').click();

  await expect(mark(page, 'Satisfied')).toHaveAttribute(
    'aria-pressed',
    'false',
  );
  expect(requests).toEqual([{ promptId: PROMPT_ID, rating: 'up' }]);
});

test('switching marks reports the new direction', async ({
  page,
}, testInfo) => {
  // 【補足】満足から不満へ切り替えると、表示が入れ替わり 'up' → 'down' の 2 件が送られる。
  const { requests } = await openFeedbackSession(page, testInfo);

  await mark(page, 'Satisfied').click();
  await mark(page, 'Not satisfied').click();

  await expect(mark(page, 'Satisfied')).toHaveAttribute(
    'aria-pressed',
    'false',
  );
  await expect(mark(page, 'Not satisfied')).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  expect(requests).toEqual([
    { promptId: PROMPT_ID, rating: 'up' },
    { promptId: PROMPT_ID, rating: 'down' },
  ]);
});

test('keeps the marks hidden without the capability', async ({
  page,
}, testInfo) => {
  // 【補足】デーモンが評価機能に未対応なら、送れないボタンを表示しない。
  await openFeedbackSession(page, testInfo, { feature: false });

  await expect(mark(page, 'Satisfied')).toHaveCount(0);
  await expect(mark(page, 'Not satisfied')).toHaveCount(0);
});

// 【補足】送信 API が 500 を返しても押下状態は維持する（テレメトリ失敗をユーザーに見せない設計）。
test('the mark stays lit when telemetry fails', async ({ page }, testInfo) => {
  const { requests } = await openFeedbackSession(page, testInfo, {
    failTelemetry: true,
  });

  await mark(page, 'Satisfied').click();

  await expect(mark(page, 'Satisfied')).toHaveAttribute('aria-pressed', 'true');
  expect(requests).toEqual([{ promptId: PROMPT_ID, rating: 'up' }]);
});
