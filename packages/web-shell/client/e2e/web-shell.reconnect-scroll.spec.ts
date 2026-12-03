import { expect, test } from '@playwright/test';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  turnCompleteEvent,
  userTextEvent,
} from './utils/mockDaemon';

// 【補足】このファイルの役割: デーモンとの接続が回復（SSE 再接続・エポックリセット）した後も、
// メッセージ一覧のスクロール位置と「最下部への自動追従（scroll follow）」が正しく保たれることを確かめる
// Playwright E2E テスト。長い過去回答（100 段落）を持つセッションをモックデーモン（utils/mockDaemon.ts）で用意し、
// ユーザーが上にスクロールして読んでいる最中に回復が起きても、読書位置が最下部へ飛ばされないことを検証する。

// 【補足】Mod 行（session_mod_rows 機能。メッセージ一覧に差し込まれる拡張行）が有効なセッションで、
// デーモンから state_resync_required（epoch_reset = サーバー側状態の世代が変わった）が届き、
// 同じセッションを /load し直す間も、メッセージ一覧の DOM が作り直されない（アンマウントされない）ことを検証する。
// 作り直されるとスクロール位置が失われ、読書中のユーザーが最下部や先頭へ飛ばされてしまう。
// 手順:
// 1. /mod-row は unhooked を返すようモック、/load は holdLoad=true の間 loadGate で保留できるようにする
// 2. 初回表示後、ホイールで上へスクロールし（最下部から 1500px 超離れる）、一覧要素に目印属性 data-epoch-probe を付ける
// 3. 再同期イベントを送り、再ロード保留中も目印属性が残っていて（同じ DOM 要素のまま）スクロール位置も保たれることを確認
// 4. finally でロードを再開し、再接続・replay 完了後も同じ DOM 要素であることを確認
test('keeps the Mod-enabled transcript mounted during same-session epoch recovery', async ({
  page,
  baseURL,
}) => {
  const scenario = createWebShellDaemonScenario({
    events: [
      userTextEvent('Write a long response', { id: 1 }),
      assistantTextEvent(
        Array.from(
          { length: 100 },
          (_, index) => `Paragraph ${index + 1}: historical reading material.`,
        ).join('\n\n'),
        { id: 2 },
      ),
      turnCompleteEvent('initial-prompt', { id: 3 }),
    ],
  });
  scenario.capabilities.features.push('session_mod_rows');
  const daemon = await installMockDaemon(page, scenario, { baseURL });
  const modRowPath = `/session/${scenario.sessionId}/mod-row`;
  await page.route(`**${modRowPath}`, (route) =>
    route.fulfill({ json: { status: 'unhooked' } }),
  );
  let holdLoad = false;
  let reloadStarted = false;
  let resumeLoad = () => {};
  const loadGate = new Promise<void>((resolve) => {
    resumeLoad = resolve;
  });
  const loadPath = `/session/${scenario.sessionId}/load`;
  await page.route(`**${loadPath}`, async (route) => {
    if (holdLoad) {
      reloadStarted = true;
      await loadGate;
    }
    await route.fallback();
  });

  const initialModRow = page.waitForResponse((response) =>
    response.url().endsWith(modRowPath),
  );
  await page.goto(`/session/${scenario.sessionId}`);
  await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({ sessionId: scenario.sessionId }),
  );
  await initialModRow;
  const list = page.locator('[data-web-shell-message-list]');
  await list.hover();
  await page.mouse.wheel(0, -2000);
  // 【補足】最下部からの距離（px）= 全体の高さ − 表示領域の高さ − 現在のスクロール量。0 付近なら最下部にいる。
  const bottomDistance = () =>
    list.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop);
  await expect.poll(bottomDistance).toBeGreaterThan(1500);
  await list.evaluate((el) => el.setAttribute('data-epoch-probe', 'mounted'));

  holdLoad = true;
  try {
    await daemon.sendEvent({
      v: 1,
      type: 'state_resync_required',
      data: { reason: 'epoch_reset' },
    });
    await expect.poll(() => reloadStarted).toBe(true);
    await expect(list).toHaveAttribute('data-epoch-probe', 'mounted');
    await expect.poll(bottomDistance).toBeGreaterThan(1500);
  } finally {
    resumeLoad();
  }
  await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({ sessionId: scenario.sessionId }),
  );
  await expect(list).toHaveAttribute('data-epoch-probe', 'mounted');
});

// 【補足】SSE の通信エラーで再接続したときのスクロール追従を、ユーザーの読書状態 3 パターンで検証する。
// - before reconnect: 切断前に上へスクロールしていた
// - during replay: 再接続後、過去イベントの再生（replay）中に上へスクロールした
// - at bottom: ずっと最下部にいた
// 上にいた場合は、新しい出力が届いても位置を保ち、「Scroll to bottom」で最下部に戻った後は再び追従すること。
// 最下部にいた場合は、再接続後の新しい出力にも追従して最下部に留まること。
for (const reading of ['before reconnect', 'during replay', 'at bottom']) {
  test(`preserves scroll follow ${reading} after SSE recovery @smoke`, async ({
    page,
    baseURL,
  }) => {
    const scenario = createWebShellDaemonScenario({
      events: [
        userTextEvent('Write a long response', { id: 1 }),
        assistantTextEvent(
          Array.from(
            { length: 100 },
            (_, index) =>
              `Paragraph ${index + 1}: historical reading material.`,
          ).join('\n\n'),
          { id: 2 },
        ),
        turnCompleteEvent('initial-prompt', { id: 3 }),
      ],
    });
    const daemon = await installMockDaemon(page, scenario, { baseURL });
    await page.goto(`/session/${scenario.sessionId}`);
    await daemon.sse.waitForConnection(scenario.sessionId);
    const finishReplay = () =>
      daemon.sendEvent(
        replayCompleteEvent({
          sessionId: scenario.sessionId,
          replayedCount: 0,
        }),
      );
    await finishReplay();
    const list = page.locator('[data-web-shell-message-list]');
    const bottomDistance = () =>
      list.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop);
    await expect.poll(bottomDistance).toBeLessThan(5);
    const scrollUp = async () => {
      await list.hover();
      await page.mouse.wheel(0, -2000);
      await expect.poll(bottomDistance).toBeGreaterThan(1500);
    };
    if (reading === 'before reconnect') await scrollUp();

    // 【補足】モック SSE に通信エラーを起こさせ、クライアントの自動再接続を発生させる。
    await daemon.sse.error('Simulated transport failure');
    await daemon.sse.waitForConnection(scenario.sessionId);
    if (reading === 'during replay') await scrollUp();
    await finishReplay();
    await daemon.sendEvent(
      assistantTextEvent('\n\nOutput after reconnect.', { id: 4 }),
    );
    await expect(list).toContainText('Output after reconnect.');

    if (reading === 'at bottom') {
      await expect.poll(bottomDistance).toBeLessThan(5);
    } else {
      await expect.poll(bottomDistance).toBeGreaterThan(1500);
      await page
        .getByRole('button', { name: 'Scroll to bottom', exact: true })
        .click();
      await expect.poll(bottomDistance).toBeLessThan(5);
      await daemon.sendEvent(
        assistantTextEvent('\n\nOutput after returning to latest.', { id: 5 }),
      );
      await expect(list).toContainText('Output after returning to latest.');
      await expect.poll(bottomDistance).toBeLessThan(5);
    }
  });
}
