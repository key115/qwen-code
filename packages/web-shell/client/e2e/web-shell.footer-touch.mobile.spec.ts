import { expect, test } from '@playwright/test';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  turnCompleteEvent,
  userTextEvent,
} from './utils/mockDaemon';

// 【補足】このファイルの役割: タッチ端末（モバイル）で、メッセージ行のフッターにある
// タイムスタンプがホバー無しでも常に表示される（opacity: 1）ことを検証する Playwright E2E テスト。
// デスクトップではホバー時のみ表示する UI だが、タッチ端末にはホバーが無いため常時表示が必要。
// ファイル名の .mobile.spec.ts は、packages/web-shell/playwright.config.ts の testMatch により
// mobile-webkit / mobile-chromium（タッチ端末エミュレーション）プロジェクトでのみ実行される。daemon は ./utils/mockDaemon.ts のモックを使う。
//
// 【補足】テストの流れ:
//   1. 2 往復分の会話イベント（ユーザー発言 → アシスタント回答 → ターン完了）を用意する
//   2. セッション画面を開き、SSE 接続後に replayComplete イベントを送って履歴の再生完了を通知する
//   3. 最新回答の行の「Copy content」ボタンの兄弟要素である aria-hidden な span（タイムスタンプ）の
//      CSS opacity が 1 であることを確認する
test('keeps the footer timestamp visible without hover on touch devices @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario({
    events: [
      userTextEvent('Earlier question.', { id: 1 }),
      assistantTextEvent('Earlier answer.', { id: 2 }),
      turnCompleteEvent('earlier', { id: 3 }),
      userTextEvent('Latest question.', { id: 4 }),
      assistantTextEvent('Latest answer.', { id: 5 }),
      turnCompleteEvent('latest', { id: 6 }),
    ],
  });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await page.goto(`/session/${scenario.sessionId}?lang=en`);
  await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({
      sessionId: scenario.sessionId,
      replayedCount: scenario.events.length,
    }),
  );
  const row = page
    .locator('[data-web-shell-message-row]')
    .filter({ hasText: 'Latest answer.' });
  const copy = row.getByRole('button', { name: 'Copy content', exact: true });
  await expect(copy).toBeVisible();
  const timestamp = copy
    .locator('..')
    .locator(':scope > span[aria-hidden="true"]');
  await expect(timestamp).toHaveCSS('opacity', '1');
});
