import { expect, test, type Page } from '@playwright/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  turnCompleteEvent,
  userTextEvent,
  type MockDaemonController,
  type WebShellDaemonScenario,
} from './utils/mockDaemon';

// 【補足】このファイルの役割: ユーザーが送ったメッセージ内の URL が、クリック可能なリンクとして
// 描画されることを検証する Playwright E2E テスト。
// - 新しいタブで開く（target="_blank"）こと、rel="noopener noreferrer" が付くこと
//   （開いた先のページから window.opener 経由で元ページを操作されるタブナビング攻撃を防ぐ）を確認する。
// - URL 直後の「,」がリンクに含まれず、前後の文章もそのまま残ることを確認する。

test('user message URLs render as clickable links @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario({
    events: [
      userTextEvent('see https://example.com/docs, then reply', { id: 1 }),
      turnCompleteEvent('prompt-links', { id: 2 }),
    ],
  });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await gotoSession(page, scenario, daemon);

  const bubble = page.locator('[data-web-shell-user-bubble]');
  const link = bubble.locator('a[href="https://example.com/docs"]');
  await expect(link).toHaveCount(1);
  await expect(link).toHaveText('https://example.com/docs');
  await expect(link).toHaveAttribute('target', '_blank');
  await expect(link).toHaveAttribute('rel', /noopener noreferrer/);
  await expect(bubble).toContainText('see ');
  await expect(bubble).toContainText(', then reply');
});

// 【補足】セッション画面を開き、ゲート（起動待ち画面）が消えて SSE が接続されたら
// 履歴再生完了イベントを送り、「Loading...」が消えるまで待つ共通処理。
// 関数宣言は巻き上げ（hoisting）されるので、test の後ろに定義していても test 内から呼べる。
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
    replayCompleteEvent({
      sessionId: connection.sessionId,
      replayedCount: scenario.events.length,
    }),
  );
  await expect(page.getByText('Loading...')).toHaveCount(0);
}
