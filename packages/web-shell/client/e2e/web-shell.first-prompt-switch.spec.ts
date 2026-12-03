import { expect, test } from '@playwright/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
} from './utils/mockDaemon';

// 【補足】このファイルの役割: Web Shell（ブラウザ版 Qwen Code UI）の Playwright E2E テスト。
// 新規セッションの「最初のプロンプト」を送信した直後、セッション作成（POST /session）が
// まだ完了していないうちにユーザーがサイドバーで別セッションへ移動しても、送信済みプロンプトが
// 新しく作られたセッションへ確実に届くこと（取りこぼしが起きないこと）を検証する。
// daemon（バックエンド）は ./utils/mockDaemon.ts の installMockDaemon() で page.route() を使って
// ブラウザ内の HTTP/SSE 通信を横取りしたモックに置き換えている。

// Simulated daemon: this covers browser state, not real filesystem or Git operations.
// 模擬 daemon を使用: ここで検証するのはブラウザ側の状態であり、実際のファイルシステムや Git 操作ではない。
test('first prompt still runs when switching sessions during creation', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });

  // Hold the create response so the session switch lands while the first
  // prompt's session creation is still in flight.
  // セッション作成のレスポンスを意図的に保留し、最初のプロンプト用のセッション作成が
  // まだ処理中（in flight）のタイミングでセッション切り替えが起きるようにする。
  // 【補足】Promise の resolve 関数を外に取り出すことで「任意のタイミングで解放できるゲート」を作る
  // 定番パターン。`!:`（definite assignment assertion）は「後で必ず代入される」と TypeScript に伝える記法。
  // createSeen は「POST /session がブラウザから発行された」ことをテスト側が待つための合図。
  // route.fallback() は横取りを終えて次のハンドラ（ここでは installMockDaemon のモック）へ処理を委ねる。
  let releaseCreate!: () => void;
  const createHeld = new Promise<void>((resolve) => {
    releaseCreate = resolve;
  });
  let createObserved!: () => void;
  const createSeen = new Promise<void>((resolve) => {
    createObserved = resolve;
  });
  await page.route('**/session', async (route) => {
    if (route.request().method() !== 'POST') {
      await route.fallback();
      return;
    }
    createObserved();
    await createHeld;
    await route.fallback();
  });

  await page.setViewportSize({ width: 1920, height: 1080 });
  await page.goto('/?language=en');
  await page.locator('[data-web-shell-composer-editor] .cm-content').click();
  const promptText = 'Run me even if I switch away';
  await page.keyboard.type(promptText);
  await page.locator('[data-web-shell-composer-submit]').click();
  await createSeen;

  // Leave the draft while creation is in flight. Wait for the switch to
  // settle on the connection (SSE attaches after load publishes), not just
  // the optimistic URL change.
  // 作成処理中に下書き（draft）画面から離れる。URL の楽観的（optimistic）な変更だけでなく、
  // 切り替えが接続レベルで確定する（読み込み結果の反映後に SSE が接続される）まで待つ。
  // 【補足】SSE（Server-Sent Events）は daemon からのイベントを受け取るストリーム接続。
  // 切り替えが完全に終わってから releaseCreate() でセッション作成を完了させるのが、このテストの肝。
  const sidebar = page.locator('[data-sidebar-shell]');
  await sidebar.getByText('Previous Session', { exact: true }).click();
  await daemon.sse.waitForConnection('previous-session');
  await expect(page).toHaveURL(/\/session\/previous-session/);
  releaseCreate();

  // The submitted prompt must still reach the newly created session.
  // 送信済みプロンプトは、それでも新しく作成されたセッションに届かなければならない。
  // 【補足】expect.poll() は条件を満たすまで関数を繰り返し評価する（最大 10 秒）。
  // 失敗時は daemon が受けたリクエスト一覧を testInfo.attach() でレポートに添付し、原因調査を助ける。
  try {
    await expect
      .poll(() => daemon.promptRequests().length, { timeout: 10_000 })
      .toBe(1);
  } catch (error) {
    await testInfo.attach('daemon-requests-on-failure', {
      body: JSON.stringify(
        daemon.requests.map(({ method, path }) => ({ method, path })),
        null,
        2,
      ),
      contentType: 'application/json',
    });
    throw error;
  }
  const promptRequest = daemon.promptRequests()[0];
  expect(promptRequest.path).toBe(`/session/${scenario.sessionId}/prompt`);
  expect(JSON.stringify(promptRequest.body)).toContain(promptText);
  // The user's navigation is honored: they stay on the session they clicked.
  // ユーザーの画面遷移は尊重される: プロンプト送信先とは別に、クリックしたセッションに留まる。
  await expect(page).toHaveURL(/\/session\/previous-session/);
  await testInfo.attach('daemon-requests', {
    body: JSON.stringify(
      daemon.requests.map(({ method, path }) => ({ method, path })),
      null,
      2,
    ),
    contentType: 'application/json',
  });
});
