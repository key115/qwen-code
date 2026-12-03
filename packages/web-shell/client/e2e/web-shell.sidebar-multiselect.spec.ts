import { expect, test } from '@playwright/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
} from './utils/mockDaemon';

// 【補足】このファイルの役割: サイドバーの「複数選択モード」の Playwright E2E テスト。
// 「Select sessions」トグルで行にチェックボックスを出し、選んだ複数セッションを
// まとめてアーカイブ（archive）する流れを検証する。
// - デーモン API は ./utils/mockDaemon.ts の installMockDaemon() でモック化し、
//   アーカイブ要求（POST .../sessions/archive）だけはこのテスト内の page.route() で横取りして中身を記録する。
// - 検証の観点: (1) モード切替でトグルボタンの位置・大きさが変わらない（レイアウトが跳ねない）、
//   (2) 選択件数がステータス表示に出る、(3) アーカイブは確認ダイアログなしで即実行され、
//   requireIdle: true（実行中のセッションはアーカイブしない安全策）付きで送られる。

test('sidebar selection preserves layout and archives without confirmation', async ({
  page,
}, testInfo) => {
  const cwd = '/tmp/sidebar-selection';
  const scenario = createWebShellDaemonScenario({
    workspaceCwd: cwd,
    sessionId: 'current',
    capabilities: {
      features: [
        'session_archive',
        'session_archive_idle_guard',
        'session_organization',
      ],
    },
    sessions: ['current', 'first', 'second'].map((id) => ({
      sessionId: id,
      workspaceCwd: cwd,
      displayName: `Selection ${id}`,
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
      clientCount: 0,
      hasActivePrompt: false,
    })),
  });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  // 【補足】アーカイブ要求ごとの sessionIds を溜める配列。後から ['first','second'] になったか確認する。
  // page.route() は installMockDaemon() より後に登録したものが優先されるため、モックの既定処理を上書きできる。
  // 【推測】Playwright の route は後勝ち（最後に登録したハンドラから評価）という仕様に依存している。
  const archives: string[][] = [];
  await page.route('**/sessions/archive', async (route) => {
    const body = route.request().postDataJSON();
    expect(body.requireIdle).toBe(true);
    archives.push(body.sessionIds);
    await route.fulfill({
      json: {
        archived: body.sessionIds,
        alreadyArchived: [],
        notFound: [],
        errors: [],
      },
    });
  });
  // 【補足】セッション画面を開き、SSE（Server-Sent Events: サーバーからの一方向ストリーム）の接続を待ってから
  // replay_complete を送る。これで「過去ログの再送が終わった＝画面が操作可能」な状態になる。
  await page.goto('/session/current');
  await daemon.sse.waitForConnection('current');
  await daemon.sendEvent(
    replayCompleteEvent({ sessionId: 'current', replayedCount: 0 }),
  );
  const toggle = page.getByRole('button', {
    name: 'Select sessions',
    exact: true,
  });
  await expect(toggle).toBeVisible();
  // 【補足】クリック前後で boundingBox（位置とサイズ）が完全一致することで、
  // トグル押下時にボタンが動いたり大きさが変わったりしない（レイアウトシフトがない）ことを確認する。
  const before = await toggle.boundingBox();
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  expect(await toggle.boundingBox()).toEqual(before);
  await page
    .getByRole('checkbox', { name: 'Select Selection first', exact: true })
    .first()
    .click();
  await page
    .getByRole('checkbox', { name: 'Select Selection second', exact: true })
    .first()
    .click();
  await expect(
    page.getByRole('status').filter({ hasText: '2 sessions selected' }),
  ).toBeVisible();
  // 【補足】スクリーンショットは検証ではなく、目視レビュー用の成果物（test-results 配下）として残す。
  await page.screenshot({
    path: testInfo.outputPath('sidebar-multiselect.png'),
  });
  // 【補足】一括アーカイブ実行後: 選択モードが解除され、確認ダイアログが出ておらず、
  // 選んだ 2 件だけが送信されたことを確認する（順序は問わないので sort してから比較）。
  await page
    .getByRole('button', { name: 'Archive', exact: true })
    .last()
    .click();
  await expect(toggle).toHaveAttribute('aria-pressed', 'false');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(archives.flat().sort()).toEqual(['first', 'second']);
});
