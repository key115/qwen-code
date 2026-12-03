// 【補足】このファイルの役割: 新規セッションの「自動タイトル付け」と最初のプロンプト送信が競合しないことの E2E テスト。
// 新規セッションで最初のプロンプトを送ると、Web Shell は (a) POST /session でセッションを作成し、
// (b) プロンプト本文をタイトルとして PATCH /session/<id>/metadata で保存し、(c) POST /session/<id>/prompt で送信する。
// テストでは (b) の自動タイトル保存（と場合により (a)）をわざと保留（hold）し、通信が遅いときでも
// - プロンプト送信がタイトル保存を待たずに進むこと
// - 作成中に別セッションへ移動しても、プロンプトは作成されたセッションへ送られること
// - 遅れて届いた自動タイトルが、ユーザーが手動で付けた名前を上書きしないこと
// を確認する。デーモンは ./utils/mockDaemon.ts のモック。
import { expect, test, type Page, type Request } from '@playwright/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
} from './utils/mockDaemon';

const promptText = 'Send before title is saved';
const manualTitle = 'My session title';
const previousSessionId = 'previous-session';

// 【補足】指定セッションのメタデータ更新（PATCH .../metadata）リクエストかを判定する。
function isMetadataPatch(request: Request, sessionId: string) {
  return (
    request.method() === 'PATCH' &&
    new URL(request.url()).pathname.endsWith(`/session/${sessionId}/metadata`)
  );
}

// 【補足】そのうち「自動タイトル」の更新か（タイトルがプロンプト本文と同じか）を判定する。
// 自動タイトルは initialDisplayName（【推測】未命名のときだけ適用される初期名）として送られる場合と
// displayName として送られる場合があるため、`??` でどちらか存在する方を見る。
function isAutoTitlePatch(request: Request, sessionId: string) {
  if (!isMetadataPatch(request, sessionId)) return false;
  const body = request.postDataJSON() as {
    initialDisplayName?: string;
    displayName?: string;
  };
  return (body.initialDisplayName ?? body.displayName) === promptText;
}

// 【補足】自動タイトルの PATCH をデーモンに届く手前で止めておく仕組み。
// 1. 外から resolve できる Promise（held）を作り、release に resolve 関数を保存する
//    （`let release!:` の `!` は「後で必ず代入される」と TypeScript に伝える明確な代入アサーション）。
// 2. page.route で該当リクエストを横取りし、held が解決されるまで await してから
//    route.fallback() で本来のハンドラー（モックデーモン）へ流す。
// 3. テストは requested()/responded() でリクエスト発生・応答到着を待ち、release() で保留を解除する。
async function holdAutoTitle(page: Page, sessionId: string) {
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/session/**/metadata', async (route) => {
    if (isAutoTitlePatch(route.request(), sessionId)) await held;
    await route.fallback();
  });
  return {
    release,
    requested: () =>
      page.waitForRequest((request) => isAutoTitlePatch(request, sessionId)),
    responded: () =>
      page.waitForResponse((response) =>
        isAutoTitlePatch(response.request(), sessionId),
      ),
  };
}

async function setup(page: Page, baseURL: string | undefined) {
  const scenario = createWebShellDaemonScenario();
  // The mock pre-seeds the row which POST /session will allocate.
  // （訳）モックは POST /session で割り当てられる予定のセッション行をあらかじめ用意している。
  // 【補足】その行の displayName を null にして「まだ名前が無い新規セッション」の状態にする。
  const newSession = scenario.sessions.find(
    ({ sessionId }) => sessionId === scenario.sessionId,
  )!;
  newSession.displayName = null;
  // 【補足】既存セッション（previous-session）を開いてから「New session」を押し、ホーム（/）の入力欄に
  // プロンプトを入れた状態で返す。送信ボタンは各テストで押す。
  const daemon = await installMockDaemon(page, scenario, { baseURL });
  const autoTitle = await holdAutoTitle(page, scenario.sessionId);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/session/${previousSessionId}?language=en`);
  await daemon.sse.waitForConnection(previousSessionId);
  await daemon.sendEvent(
    replayCompleteEvent({ sessionId: previousSessionId, replayedCount: 0 }),
  );
  const sidebar = page.locator('[data-sidebar-shell]');
  await sidebar
    .getByRole('button', { name: 'New session', exact: true })
    .first()
    .click();
  await expect(page).toHaveURL((url) => url.pathname === '/');
  await page
    .locator('[data-web-shell-composer-editor] .cm-content')
    .fill(promptText);
  return {
    autoTitle,
    daemon,
    sessionId: scenario.sessionId,
    savedTitle: () =>
      scenario.sessions.find(
        ({ sessionId }) => sessionId === scenario.sessionId,
      )?.displayName,
    sidebar,
  };
}

test('submits the first prompt while the automatic title is held @smoke', async ({
  page,
  baseURL,
}) => {
  // 【補足】自動タイトル保存を保留したままでも、プロンプト送信（202 Accepted）が完了すること。
  // Promise.all で「待ち受け開始」と「クリック」を同時に行い、イベントの取りこぼしを防ぐ。
  // 保留解除後はタイトルがプロンプト本文で保存される。finally で必ず解除し、テストがハングしないようにする。
  const { autoTitle, sessionId, savedTitle } = await setup(page, baseURL);
  try {
    const [, promptResponse] = await Promise.all([
      autoTitle.requested(),
      page.waitForResponse(
        (response) =>
          response.request().method() === 'POST' &&
          new URL(response.url()).pathname === `/session/${sessionId}/prompt`,
        { timeout: 10_000 },
      ),
      page.locator('[data-web-shell-composer-submit]').click(),
    ]);
    expect(promptResponse.status()).toBe(202);
    expect(promptResponse.request().postData()).toContain(promptText);
    const titleResponse = autoTitle.responded();
    autoTitle.release();
    expect((await titleResponse).ok()).toBe(true);
    expect(savedTitle()).toBe(promptText);
  } finally {
    autoTitle.release();
  }
});

test('sends to the allocated session when switching away during creation @smoke', async ({
  page,
  baseURL,
}) => {
  const { autoTitle, daemon, sessionId, savedTitle, sidebar } = await setup(
    page,
    baseURL,
  );
  // 【補足】セッション作成（POST /session）も保留し、その間にユーザーが別セッションへ移動するケースを再現する。
  // 作成完了後、プロンプトは移動先ではなく新しく作られたセッションへ 1 回だけ送られ、
  // 画面は移動先（previous-session）のまま維持されることを確認する。
  let releaseCreate!: () => void;
  const createHeld = new Promise<void>((resolve) => {
    releaseCreate = resolve;
  });
  await page.route('**/session', async (route) => {
    if (route.request().method() === 'POST') await createHeld;
    await route.fallback();
  });
  try {
    const createRequested = page.waitForRequest(
      (request) =>
        request.method() === 'POST' &&
        new URL(request.url()).pathname === '/session',
    );
    await page.locator('[data-web-shell-composer-submit]').click();
    await createRequested;
    await sidebar.getByText('Previous Session', { exact: true }).click();
    await daemon.sse.waitForConnection(previousSessionId);
    await expect(page).toHaveURL(
      (url) => url.pathname === `/session/${previousSessionId}`,
    );
    const titleRequested = autoTitle.requested();
    releaseCreate();
    await titleRequested;
    await expect
      .poll(() => daemon.promptRequests(), { timeout: 10_000 })
      .toHaveLength(1);
    expect(daemon.promptRequests()[0].path).toBe(
      `/session/${sessionId}/prompt`,
    );
    expect(JSON.stringify(daemon.promptRequests()[0].body)).toContain(
      promptText,
    );
    const titleResponse = autoTitle.responded();
    autoTitle.release();
    expect((await titleResponse).ok()).toBe(true);
    expect(savedTitle()).toBe(promptText);
    await expect(page).toHaveURL(
      (url) => url.pathname === `/session/${previousSessionId}`,
    );
    await expect(
      sidebar.getByText('Previous Session', { exact: true }),
    ).toBeVisible();
    expect(daemon.promptRequests()).toHaveLength(1);
  } finally {
    releaseCreate();
    autoTitle.release();
  }
});

test('keeps a manual rename when the delayed automatic title reaches the daemon @smoke', async ({
  page,
  baseURL,
}) => {
  const { autoTitle, sessionId, savedTitle, sidebar } = await setup(
    page,
    baseURL,
  );
  // 【補足】自動タイトルの保存がデーモンに届く前にユーザーが手動で名前を変えた場合、
  // 遅れて届いた自動タイトルで上書きされず、手動の名前が最終的に保存されていることを確認する。
  try {
    const titleRequested = autoTitle.requested();
    await page.locator('[data-web-shell-composer-submit]').click();
    await titleRequested;
    const row = sidebar
      .locator('[data-web-shell-session-title]', { hasText: promptText })
      .locator('..');
    await row.hover();
    await row.getByRole('button', { name: 'More actions' }).click();
    await page.getByRole('menuitem', { name: 'Rename', exact: true }).click();
    const editor = sidebar.getByRole('textbox', { name: /^Rename:/ });
    await editor.fill(manualTitle);
    const renamed = page.waitForResponse((response) => {
      const request = response.request();
      return (
        isMetadataPatch(request, sessionId) &&
        (request.postDataJSON() as { displayName?: string }).displayName ===
          manualTitle
      );
    });
    await editor.press('Enter');
    expect((await renamed).ok()).toBe(true);
    await expect(sidebar.getByText(manualTitle, { exact: true })).toBeVisible();
    const titleResponse = autoTitle.responded();
    autoTitle.release();
    expect((await titleResponse).ok()).toBe(true);
    expect(savedTitle()).toBe(manualTitle);
    await expect(sidebar.getByText(manualTitle, { exact: true })).toBeVisible();
  } finally {
    autoTitle.release();
  }
});
