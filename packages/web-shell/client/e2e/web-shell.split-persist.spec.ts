import { expect, test, type Page, type TestInfo } from '@playwright/test';
import type { DaemonPermissionRequestEvent } from '@qwen-code/sdk/daemon';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  type MockDaemonController,
  type WebShellDaemonScenario,
} from './utils/mockDaemon';

// 【補足】このファイルの役割: 「分割表示（Split View）」の Playwright E2E テスト。
// Split View は複数のセッション（会話）を横並びのペイン（pane）で同時に表示する機能で、最大 6 ペイン。
// 主な検証内容:
// - サイドバーの「Add to Split View」でペインを追加しても、既存ペインの DOM や入力中の下書きが失われない
// - 分割状態はタブ単位の sessionStorage（キー STORAGE_KEY）に保存され、リロードで復元、別タブには引き継がない
// - `?split=a,b` のディープリンクで開き、パラメータは読み込み後に URL から消す
// - ペインの最大化/復元/閉じる、セッション詳細ポップオーバー、フォーカス移動
// - 非表示ペインの承認待ち（ツール許可・質問）へのジャンプボタンが、勝手に回答を送信しないこと
// デーモン API は ./utils/mockDaemon.ts でモックする。

const WORKSPACE_CWD = '/tmp/qwen-web-shell-e2e';
const MAIN_SESSION = 'split-main-session';
const SESSION_A = 'split-session-a';
const SESSION_B = 'split-session-b';
const STORAGE_KEY = 'qwen-webshell-split-sessions';

// 【補足】メインセッション + A + B の 3 セッションを持つ共通シナリオを作る。
// テストごとに新しいオブジェクトを返すので、各テストで capabilities や sessions を書き換えてよい。
function createSplitScenario(): WebShellDaemonScenario {
  const at = '2026-07-03T00:00:00.000Z';
  return createWebShellDaemonScenario({
    workspaceCwd: WORKSPACE_CWD,
    sessionId: MAIN_SESSION,
    sessions: [
      {
        sessionId: MAIN_SESSION,
        workspaceCwd: WORKSPACE_CWD,
        createdAt: at,
        updatedAt: at,
        displayName: 'Main Session',
        clientCount: 1,
        hasActivePrompt: false,
      },
      {
        sessionId: SESSION_A,
        workspaceCwd: WORKSPACE_CWD,
        createdAt: at,
        updatedAt: at,
        displayName: 'Session A',
        clientCount: 0,
        hasActivePrompt: false,
      },
      {
        sessionId: SESSION_B,
        workspaceCwd: WORKSPACE_CWD,
        createdAt: at,
        updatedAt: at,
        displayName: 'Session B',
        clientCount: 0,
        hasActivePrompt: false,
      },
    ],
  });
}

async function installScenario(
  page: Page,
  scenario: WebShellDaemonScenario,
  testInfo: TestInfo,
): Promise<MockDaemonController> {
  return installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
}

// 【補足】サイドバーでセッション名の行にホバーし、「More actions」メニューを開く。
// `.locator('..')` は XPath の親要素指定で、タイトル要素からその行（親）へ移動している。
async function openSessionMenu(page: Page, name: string): Promise<void> {
  const row = page
    .locator('[data-web-shell-session-title]', { hasText: name })
    .locator('..');
  await row.hover();
  await row.getByRole('button', { name: 'More actions', exact: true }).click();
}

test('adds sidebar sessions to split without losing existing panes or drafts @smoke', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1920, height: 1080 });
  const scenario = createSplitScenario();
  // 【補足】standalone_sessions_v1 を有効にすると、ペイン追加前にクライアントが
  // GET /standalone/sessions/<id> で「独立（standalone）セッションかどうか」を問い合わせる（分類 classification）。
  // ここでは 100ms 遅らせて 404（独立セッションではない＝通常セッション）を返す。
  scenario.capabilities.features.push('standalone_sessions_v1');
  await installScenario(page, scenario, testInfo);
  await page.route(/\/standalone\/sessions\/[^/?]+$/, async (route) => {
    // Classification is a network request on current daemons, not a microtask.
    // 現行のデーモンでは分類はネットワーク要求であり、マイクロタスク（即時完了）ではない。
    // 【補足】そのため人工的に遅延を入れ、非同期の待ち時間がある現実的な条件で検証する。
    await new Promise((resolve) => setTimeout(resolve, 100));
    await route.fulfill({
      status: 404,
      contentType: 'application/json',
      body: JSON.stringify({ code: 'standalone_session_not_found' }),
    });
  });
  await page.goto(`/session/${MAIN_SESSION}`);

  await openSessionMenu(page, 'Session A');
  await page
    .getByRole('menuitem', { name: 'Add to Split View', exact: true })
    .click();
  const split = page.getByTestId('split-view');
  const mainPane = page.locator(`[data-pane-session-id="${MAIN_SESSION}"]`);
  const paneA = page.locator(`[data-pane-session-id="${SESSION_A}"]`);
  const paneB = page.locator(`[data-pane-session-id="${SESSION_B}"]`);
  await expect(split).toBeVisible();
  await expect(split.getByTestId('chat-pane')).toHaveCount(2);
  await expect(mainPane).toBeVisible();
  await expect(paneA).toBeVisible();
  // 【補足】ペイン A の DOM 要素そのもの（ElementHandle）を保持しておき、後で isConnected で
  // 「同じ要素がまだ文書内にある＝再マウントされていない」ことを確認する。再マウントされると下書きが消えるため。
  // その後ペイン A に下書きを入れて最大化し、メインペインが隠れることを確認する。
  const existingPane = await paneA.elementHandle();
  expect(existingPane).not.toBeNull();
  await paneA.locator('.cm-content').fill('Keep this split draft');
  await paneA
    .getByRole('button', { name: 'Maximize pane', exact: true })
    .click();
  await expect(mainPane).toBeHidden();

  // 【補足】最大化中に B を追加すると: 最大化は解除されて 3 ペインが見え、追加した B がアクティブになり、
  // A の下書きと DOM 要素はそのまま残ること。
  await openSessionMenu(page, 'Session B');
  await page
    .getByRole('menuitem', { name: 'Add to Split View', exact: true })
    .click();
  await expect(split.getByTestId('chat-pane')).toHaveCount(3);
  await expect(mainPane).toBeVisible();
  await expect(paneA).toBeVisible();
  await expect(paneB).toBeVisible();
  await expect(paneB.getByTestId('chat-pane')).toHaveAttribute(
    'data-pane-active',
  );
  await expect(paneA.locator('.cm-content')).toHaveText(
    'Keep this split draft',
  );
  expect(await existingPane!.evaluate((element) => element.isConnected)).toBe(
    true,
  );

  await openSessionMenu(page, 'Session A');
  // Session A is already a pane: the split gate disables the action and the
  // title names the cause, so the spec asserts the disabled state instead of
  // a no-op click.
  // セッション A はすでにペインとして開いている: 分割表示のゲートがこの操作を無効化し、
  // title 属性に理由を示すので、「何も起きないクリック」を試す代わりに無効状態を検証する。
  // 【補足】最後に sessionStorage の内容が [メイン, A, B] の順で保存されていることも確認する。
  const reAdd = page.getByRole('menuitem', {
    name: 'Add to Split View',
    exact: true,
  });
  await expect(reAdd).toBeDisabled();
  await expect(reAdd).toHaveAttribute(
    'title',
    'This session is already open in Split View',
  );
  await expect(split.getByTestId('chat-pane')).toHaveCount(3);
  await expect(paneA.locator('.cm-content')).toHaveText(
    'Keep this split draft',
  );
  expect(await existingPane!.evaluate((element) => element.isConnected)).toBe(
    true,
  );
  await expect
    .poll(() =>
      page.evaluate((key) => sessionStorage.getItem(key), STORAGE_KEY),
    )
    .toBe(JSON.stringify([MAIN_SESSION, SESSION_A, SESSION_B]));
});

test('keeps consecutive sidebar additions while the first split is opening', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1920, height: 1080 });
  const scenario = createSplitScenario();
  scenario.capabilities.features.push('standalone_sessions_v1');
  await installScenario(page, scenario, testInfo);
  // 【補足】このテストは「最初の分割表示を開いている途中（分類要求が未完了）に続けて追加しても、
  // 2 回目の追加が失われない」ことを確認する（競合状態 race condition の回帰テスト）。
  // 1. 分類要求を Promise で止めておき（releaseClassification を呼ぶまで応答しない）、
  // 2. A と B を続けて追加し、それぞれの分類要求が出たことだけを確認する（まだ split-view は出ない）、
  // 3. finally で Promise を解決して応答を返し、最終的に 3 ペインすべてが表示されることを確認する。
  // `let x!: T` の `!` は「代入前に使わない」とコンパイラに約束する明確な代入アサーション（definite assignment）。
  // finally にしているのは、途中の expect が失敗しても route ハンドラを解放してテストを詰まらせないため。
  let releaseClassification!: () => void;
  const classification = new Promise<void>((resolve) => {
    releaseClassification = resolve;
  });
  const classifiedSessions: string[] = [];
  await page.route(/\/standalone\/sessions\/[^/?]+$/, async (route) => {
    classifiedSessions.push(new URL(route.request().url()).pathname);
    await classification;
    await route.fulfill({
      status: 404,
      contentType: 'application/json',
      body: JSON.stringify({ code: 'standalone_session_not_found' }),
    });
  });
  try {
    await page.goto(`/session/${MAIN_SESSION}`);
    for (const [name, id] of [
      ['Session A', SESSION_A],
      ['Session B', SESSION_B],
    ]) {
      await openSessionMenu(page, name);
      await page
        .getByRole('menuitem', { name: 'Add to Split View', exact: true })
        .click();
      await expect
        .poll(() => classifiedSessions.some((path) => path.endsWith(`/${id}`)))
        .toBe(true);
    }
    await expect(page.getByTestId('split-view')).toHaveCount(0);
  } finally {
    releaseClassification();
  }
  const split = page.getByTestId('split-view');
  await expect(split.getByTestId('chat-pane')).toHaveCount(3);
  for (const id of [MAIN_SESSION, SESSION_A, SESSION_B]) {
    await expect(split.locator(`[data-pane-session-id="${id}"]`)).toBeVisible();
  }
});

test('disables the sidebar split action when six panes are open', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1920, height: 1080 });
  const scenario = createSplitScenario();
  // 【補足】セッションを 4 件追加して計 7 件にし、A 以外の 6 件を `?split=` で開く（上限 6 ペイン）。
  // この状態で A の「Add to Split View」が無効化され、上限に達した理由が title に出ることを確認する。
  const extraSessions = ['c', 'd', 'e', 'f'].map((suffix) => ({
    ...scenario.sessions[1],
    sessionId: `split-session-${suffix}`,
    displayName: `Session ${suffix.toUpperCase()}`,
  }));
  scenario.sessions.push(...extraSessions);
  await installScenario(page, scenario, testInfo);
  const ids = scenario.sessions
    .filter((session) => session.sessionId !== SESSION_A)
    .map((session) => session.sessionId);
  await page.goto(`/?split=${ids.join(',')}`);
  const split = page.getByTestId('split-view');
  await expect(split.getByTestId('chat-pane')).toHaveCount(6);
  await openSessionMenu(page, 'Session A');
  const add = page.getByRole('menuitem', {
    name: 'Add to Split View',
    exact: true,
  });
  await expect(add).toBeDisabled();
  // The sidebar-specific capacity message (not the overview's "select at
  // most N"): it names the cause and the remedy.
  // サイドバー専用の上限メッセージ（概要画面の「最大 N 件まで選択」ではない）: 原因と対処法を示す。
  await expect(add).toHaveAttribute(
    'title',
    /Split View already shows 6 sessions/,
  );
  await expect(split.getByTestId('chat-pane')).toHaveCount(6);
});

test('restores the split across a reload and isolates it per tab @smoke', async ({
  page,
  context,
}, testInfo) => {
  // Wide viewport so the split stays unfolded (it folds below the large-screen
  // breakpoint).
  // 分割表示が折りたたまれないよう横幅を広くする（大画面のブレークポイント未満では折りたたまれる）。
  await page.setViewportSize({ width: 1440, height: 900 });

  const scenario = createSplitScenario();
  await installScenario(page, scenario, testInfo);

  // Open the split via the deep link — the exact URL "open in new tab" produces
  // (path reset to `/`, sessions in `?split=`).
  // ディープリンクで分割表示を開く — 「新しいタブで開く」が生成する URL そのもの
  // （パスは `/` に戻し、セッションは `?split=` に入れる）。
  await page.goto(`/?split=${SESSION_A},${SESSION_B}`);

  const split = page.locator('[data-testid="split-view"]');
  await expect(split).toBeVisible();
  await expect(page.locator('[data-testid="chat-pane"]')).toHaveCount(2);

  // The session set lands in per-tab storage…
  // セッションの組がタブごとのストレージ（sessionStorage）に保存され…
  await expect
    .poll(async () =>
      page.evaluate((key) => window.sessionStorage.getItem(key), STORAGE_KEY),
    )
    .toBe(JSON.stringify([SESSION_A, SESSION_B]));

  // …and the one-shot deep-link param is consumed so a bookmark isn't sticky.
  // …一度きりのディープリンクのパラメータは消費（URL から削除）され、ブックマークに残り続けない。
  await expect.poll(async () => new URL(page.url()).search).toBe('');

  // Reload (URL is now bare `/`): the split comes back from storage.
  // リロード（URL はただの `/`）: 分割表示はストレージから復元される。
  await page.reload();
  await expect(page.locator('[data-testid="split-view"]')).toBeVisible();
  await expect(page.locator('[data-testid="chat-pane"]')).toHaveCount(2);

  // A brand-new tab has its own sessionStorage, so it must NOT inherit tab 1's
  // split. (If persistence used localStorage, this tab would wrongly reopen it.)
  // 新しいタブは独自の sessionStorage を持つので、タブ 1 の分割表示を引き継いではならない。
  // （もし保存先が localStorage なら、このタブで誤って分割表示が再び開いてしまう。）
  // 【補足】page.route() はページ単位なので、新しいページ page2 にもモックデーモンを入れ直す。
  const page2 = await context.newPage();
  await page2.setViewportSize({ width: 1440, height: 900 });
  await installScenario(page2, scenario, testInfo);
  await page2.goto(`/session/${MAIN_SESSION}`);
  await expect(
    page2.locator('[data-web-shell-root]:not([data-web-shell-gate])'),
  ).toBeVisible();
  await expect(page2.locator('[data-testid="split-view"]')).toHaveCount(0);
});

test('leaving the split clears storage so a refresh does not restore it', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const scenario = createSplitScenario();
  await installScenario(page, scenario, testInfo);

  await page.goto(`/?split=${SESSION_A},${SESSION_B}`);
  await expect(page.locator('[data-testid="split-view"]')).toBeVisible();
  await expect
    .poll(async () =>
      page.evaluate((key) => window.sessionStorage.getItem(key), STORAGE_KEY),
    )
    .toBe(JSON.stringify([SESSION_A, SESSION_B]));

  // Leave via the split's back button.
  // 分割表示の戻るボタンで離脱する。
  // 【補足】離脱時に sessionStorage のキーが削除される（null になる）ことを確認する。
  // 削除されないと、リロードで意図せず分割表示が復活してしまう。
  await page
    .locator('[data-testid="split-view"] header button')
    .first()
    .click();
  await expect(page.locator('[data-testid="split-view"]')).toHaveCount(0);
  await expect
    .poll(async () =>
      page.evaluate((key) => window.sessionStorage.getItem(key), STORAGE_KEY),
    )
    .toBeNull();

  // A refresh now lands on the normal view, not the split.
  // これでリロードすると、分割表示ではなく通常の画面になる。
  await page.reload();
  await expect(
    page.locator('[data-web-shell-root]:not([data-web-shell-gate])'),
  ).toBeVisible();
  await expect(page.locator('[data-testid="split-view"]')).toHaveCount(0);
});

test('shows session details without moving focus and preserves drafts across pane controls @smoke', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1920, height: 1080 });
  await installScenario(page, createSplitScenario(), testInfo);
  await page.goto(`/?split=${SESSION_A},${SESSION_B}`);

  const split = page.getByTestId('split-view');
  const paneA = page.locator(`[data-pane-session-id="${SESSION_A}"]`);
  const paneB = page.locator(`[data-pane-session-id="${SESSION_B}"]`);
  const editorA = paneA.locator('.cm-content');
  const editorB = paneB.locator('.cm-content');
  const titleB = paneB.locator('[data-slot="popover-anchor"]');
  const details = page.getByRole('dialog', { name: 'Session B', exact: true });
  await expect(editorA).toBeEditable();
  await expect(editorB).toBeEditable();
  // 【補足】このテストの流れ:
  // 1. A に入力すると A がアクティブペインになる（ヘッダーに影 box-shadow が付き、B には付かない）。
  // 2. B のタイトルにホバーすると詳細ポップオーバー（セッション ID と作業ディレクトリ）が下側に出るが、
  //    フォーカスは A のエディタに残り、B はアクティブにならない。ポップオーバーはルート要素内に収まり、
  //    B のヘッダーの高さも変わらない。
  // 3. Escape で閉じた後、ボタンへのホバーではポップオーバーが出ない（タイトル以外では開かない）。
  // 4. ヘッダーのクリックや Tab キーでのフォーカス移動に合わせてアクティブペインが切り替わる。
  // 5. 最大化 → 復元でも A/B の下書きが残り、2 ペインの幅が等分（差 1px 未満）に戻る。
  // 6. 「Add session」でメインを追加 → 閉じても、アクティブペインは常に 1 つで、下書きは残る。
  await editorA.fill('Draft kept in session A');
  await expect(paneA.getByTestId('chat-pane')).toHaveAttribute(
    'data-pane-active',
  );
  await expect(paneA.locator('header')).not.toHaveCSS('box-shadow', 'none');
  await expect(paneB.locator('header')).toHaveCSS('box-shadow', 'none');
  const headerHeight = await paneB
    .locator('header')
    .evaluate((header) => header.getBoundingClientRect().height);

  await expect(editorA).toBeFocused();
  await titleB.hover();
  await expect(details).toBeVisible();
  await expect(details).toHaveAttribute('data-side', 'bottom');
  await expect(details.getByText(SESSION_B, { exact: true })).toBeVisible();
  await expect(details.getByText(WORKSPACE_CWD, { exact: true })).toBeVisible();
  await expect(editorA).toBeFocused();
  await expect(paneB.getByTestId('chat-pane')).not.toHaveAttribute(
    'data-pane-active',
  );
  const rootBounds = await page.locator('[data-web-shell-root]').boundingBox();
  const detailsBounds = await details.boundingBox();
  expect(rootBounds).not.toBeNull();
  expect(detailsBounds).not.toBeNull();
  expect(detailsBounds!.x).toBeGreaterThanOrEqual(rootBounds!.x);
  expect(detailsBounds!.x + detailsBounds!.width).toBeLessThanOrEqual(
    rootBounds!.x + rootBounds!.width,
  );
  expect(
    await paneB
      .locator('header')
      .evaluate((header) => header.getBoundingClientRect().height),
  ).toBe(headerHeight);
  await page.screenshot({ path: testInfo.outputPath('split-details.png') });

  // 【補足】350ms 待つのは、ホバーで開くポップオーバーの遅延表示時間を超えても開かないことを確かめるため【推測】。
  await page.keyboard.press('Escape');
  await expect(details).toHaveCount(0);
  await paneB
    .getByRole('button', { name: 'Maximize pane', exact: true })
    .hover();
  await page.waitForTimeout(350);
  await expect(details).toHaveCount(0);
  await paneB.locator('header').click({ position: { x: 5, y: 5 } });
  await expect(paneB.getByTestId('chat-pane')).toHaveAttribute(
    'data-pane-active',
  );
  await paneA.getByRole('button', { name: 'Close pane', exact: true }).focus();
  await page.keyboard.press('Tab');
  await expect(editorA).toBeFocused();
  await expect(paneA.getByTestId('chat-pane')).toHaveAttribute(
    'data-pane-active',
  );
  await editorB.fill('Draft kept in session B');
  await paneB
    .getByRole('button', { name: 'Maximize pane', exact: true })
    .click();
  await expect(paneA).toBeHidden();
  await paneB
    .getByRole('button', { name: 'Restore pane', exact: true })
    .click();
  await expect(editorA).toHaveText('Draft kept in session A');
  await expect(editorB).toHaveText('Draft kept in session B');
  const paneWidths = await split
    .locator('[data-pane-session-id]')
    .evaluateAll((panes) =>
      panes.map((pane) => pane.getBoundingClientRect().width),
    );
  expect(Math.abs(paneWidths[0] - paneWidths[1])).toBeLessThan(1);

  await split.getByRole('button', { name: 'Add session' }).click();
  await split
    .getByRole('button', { name: 'Main Session', exact: true })
    .click();
  const mainPane = page.locator(`[data-pane-session-id="${MAIN_SESSION}"]`);
  await expect(mainPane.getByTestId('chat-pane')).toHaveAttribute(
    'data-pane-active',
  );
  await mainPane
    .getByRole('button', { name: 'Close pane', exact: true })
    .click();
  await expect(mainPane).toHaveCount(0);
  await expect(split.locator('[data-pane-active]')).toHaveCount(1);
  await expect(editorA).toHaveText('Draft kept in session A');
  await expect(editorB).toHaveText('Draft kept in session B');
});

test('navigates hidden tool and question approvals without answering them @smoke', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  // 【補足】承認待ちナビゲーションのテスト。
  // セッション A には Bash ツールの実行許可要求（permission_request）、B には ask_user_question
  // （AI からユーザーへの質問）を最初から入れておく（B のイベントは scenario.branch で与える）。
  // ツールバーの「2 awaiting input」ボタンは、承認待ちのある次のセッションのペインへ移動するためのもの。
  // 最重要の検証点: ジャンプ直後にフォーカスがペインへ移っても、Enter や数字キーなどの
  // ショートカットで勝手に許可/回答が送信されない（daemon.permissionRequests() が常に 0 件）こと。
  // 誤操作で危険なコマンドを許可してしまうのを防ぐ安全性の確認。
  const scenario = createSplitScenario();
  const toolEvent: DaemonPermissionRequestEvent = {
    v: 1,
    id: 1,
    type: 'permission_request',
    data: {
      requestId: 'split-tool-permission',
      sessionId: SESSION_A,
      toolCall: { name: 'Bash', input: { command: 'printf web-shell-e2e' } },
      options: [
        { optionId: 'cancel', label: 'Reject', kind: 'reject_once' },
        {
          optionId: 'proceed_always_user',
          label: 'Always allow for user',
          kind: 'allow_always',
        },
        {
          optionId: 'proceed_always_project',
          label: 'Always allow for project',
          kind: 'allow_always',
        },
        { optionId: 'allow_once', label: 'Allow once', kind: 'allow_once' },
      ],
    },
  };
  scenario.events = [toolEvent];
  scenario.branch = {
    sessionId: SESSION_B,
    displayName: 'Session B',
    events: [
      {
        v: 1,
        id: 1,
        type: 'permission_request',
        data: {
          requestId: 'split-question-permission',
          sessionId: SESSION_B,
          toolCall: {
            name: 'ask_user_question',
            input: {
              questions: [
                {
                  question: 'Which behavior should be checked?',
                  header: 'Check',
                  options: [
                    { label: 'Focus', description: 'Check focus retention' },
                    { label: 'Drafts', description: 'Check draft retention' },
                  ],
                  multiSelect: false,
                },
              ],
            },
          },
          options: [
            { optionId: 'allow_once', label: 'Allow once', kind: 'allow_once' },
            { optionId: 'reject_once', label: 'Reject', kind: 'reject_once' },
          ],
        },
      },
    ],
  };
  const daemon = await installScenario(page, scenario, testInfo);
  await page.goto(`/?split=${SESSION_A},${SESSION_B}`);
  const split = page.getByTestId('split-view');
  const paneA = page.locator(`[data-pane-session-id="${SESSION_A}"]`);
  const paneB = page.locator(`[data-pane-session-id="${SESSION_B}"]`);
  const pending = split.getByRole('button', {
    name: '2 awaiting input — Go to the next session awaiting input',
    exact: true,
  });
  await expect(
    paneA.locator('[data-web-shell-permission-panel]'),
  ).toBeVisible();
  await expect(paneB.locator('[data-web-shell-ask-panel]')).toBeVisible();
  await expect(pending).toHaveText('2 awaiting input');
  const toolbarHeight = await split
    .locator(':scope > header')
    .evaluate((header) => header.getBoundingClientRect().height);
  // 【補足】A を最大化して B を隠し、承認待ちボタンで隠れた B へ移動 → B が表示されフォーカスされる。
  // そこで各種キーを押しても許可要求は送られないこと。Escape で最大化が解除され A も見える。
  await paneA
    .getByRole('button', { name: 'Maximize pane', exact: true })
    .click();
  await expect(paneB).toBeHidden();
  await expect(pending).toBeVisible();
  await pending.click();
  await expect(paneA).toBeHidden();
  await expect(paneB).toBeVisible();
  await expect(paneB).toBeFocused();
  for (const key of [
    'Enter',
    'Control+Enter',
    'Meta+Enter',
    '2',
    '3',
    'Escape',
  ]) {
    await page.keyboard.press(key);
    await page.waitForTimeout(50);
    expect(daemon.permissionRequests()).toHaveLength(0);
  }
  await expect(paneA).toBeVisible();
  // 【補足】B の質問パネルを折りたたんだ状態でジャンプしても、選択肢は展開されず、
  // Control+Enter でも送信されないこと。続いて B を最大化し、ボタンで隠れた A へ移る逆方向も確認する。
  await paneB.getByRole('button', { name: 'Collapse', exact: true }).click();
  await pending.click();
  await pending.click();
  await expect(paneB).toBeFocused();
  await expect(paneB.locator('[data-web-shell-ask-option]')).toHaveCount(0);
  await page.keyboard.press('Control+Enter');
  await page.waitForTimeout(50);
  expect(daemon.permissionRequests()).toHaveLength(0);
  await paneB
    .getByRole('button', { name: 'Maximize pane', exact: true })
    .click();
  await expect(paneB.getByTestId('chat-pane')).toHaveAttribute(
    'data-pane-active',
  );
  expect(daemon.permissionRequests()).toHaveLength(0);
  await pending.click();
  await expect(paneB).toBeHidden();
  await expect(paneA).toBeVisible();
  await expect(paneA).toBeFocused();
  for (const key of ['Enter', '2', '3', 'Escape']) {
    await page.keyboard.press(key);
    await page.waitForTimeout(50);
    expect(daemon.permissionRequests()).toHaveLength(0);
  }
  await expect(paneB).toBeVisible();
  await paneA
    .getByRole('button', { name: 'Maximize pane', exact: true })
    .click();
  await page.mouse.move(0, 0);
  expect(daemon.permissionRequests()).toHaveLength(0);
  await page.screenshot({ path: testInfo.outputPath('split-pending.png') });

  // 【補足】許可パネル内では矢印キーでボタン間のフォーカス移動だけができ、移動しても送信はされない。
  const reject = paneA.getByRole('button', { name: 'Reject', exact: true });
  const allowOnce = paneA.getByRole('button', {
    name: 'Yes, allow once',
    exact: true,
  });
  await reject.focus();
  await page.keyboard.press('ArrowDown');
  await expect(allowOnce).toBeFocused();
  expect(daemon.permissionRequests()).toHaveLength(0);

  // 【補足】デーモン側で承認が解決された（別クライアントが回答した等）ことを permission_resolved で通知する。
  // 1 件解決で「1 awaiting input」に減り、2 件目も解決するとボタンが消える。
  // フォーカス中のボタンが消えたときは、フォーカスが迷子にならないよう「back」ボタンへ移ることを確認する。
  // 最後にツールバーの高さが最初と同じ（ボタンの増減でレイアウトがずれない）ことも確認する。
  await daemon.sse.waitForConnection(SESSION_A);
  await daemon.sendEvent({
    v: 1,
    id: 2,
    type: 'permission_resolved',
    data: {
      requestId: 'split-tool-permission',
      outcome: { outcome: 'selected', optionId: 'allow_once' },
    },
  });
  const onePending = split.getByRole('button', {
    name: '1 awaiting input — Go to the next session awaiting input',
    exact: true,
  });
  await expect(onePending).toHaveText('1 awaiting input');
  await expect(paneB).toBeHidden();
  await onePending.focus();
  await daemon.sendEvent({
    v: 1,
    id: 3,
    type: 'permission_resolved',
    data: {
      requestId: 'split-question-permission',
      outcome: { outcome: 'selected', optionId: 'allow_once' },
    },
  });
  await expect(onePending).toHaveCount(0);
  await expect(split.locator(':scope > header [role="status"]')).toBeEmpty();
  await expect(
    split.getByRole('button', { name: 'back', exact: true }),
  ).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(paneB).toBeVisible();
  await paneB.getByRole('button', { name: 'Close pane', exact: true }).click();
  await expect(
    split.getByRole('button', {
      name: 'Go to the next session awaiting input',
    }),
  ).toHaveCount(0);
  await expect(paneA).toBeVisible();
  await expect(paneA.getByTestId('chat-pane')).toHaveAttribute(
    'data-pane-active',
  );
  expect(daemon.permissionRequests()).toHaveLength(0);
  expect(
    await split
      .locator(':scope > header')
      .evaluate((header) => header.getBoundingClientRect().height),
  ).toBe(toolbarHeight);
});

test('keeps title details inside narrow panes in an embedded shell @smoke', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1920, height: 1080 });
  await installScenario(page, createSplitScenario(), testInfo);
  await page.goto(`/?split=${SESSION_A},${SESSION_B},${MAIN_SESSION}`);
  // 【補足】埋め込み（embedded）シェルを模擬するため、ルート要素の幅を 1100px に縮め左に余白を付ける。
  // Web Shell は他のページに組み込まれて使われることがあり、その場合ビューポート全体ではなく
  // ルート要素の範囲が表示領域になる。3 ペインの狭いペインでも、詳細ポップオーバーが
  // ペインとルート要素の両方の左右端からはみ出さないことを確認する。
  const root = page.locator('[data-web-shell-root]');
  await expect(page.getByTestId('split-view')).toBeVisible();
  await root.evaluate((element) => {
    element.style.width = '1100px';
    element.style.marginLeft = '40px';
  });
  for (const [id, name] of [
    [SESSION_B, 'Session B'],
    [MAIN_SESSION, 'Main Session'],
  ]) {
    const pane = page.locator(`[data-pane-session-id="${id}"]`);
    await pane.locator('[data-slot="popover-anchor"]').hover();
    const details = page.getByRole('dialog', { name, exact: true });
    await expect(details).toBeVisible();
    await expect
      .poll(async () => {
        const bounds = await details.boundingBox();
        const paneBounds = await pane.boundingBox();
        const rootBounds = await root.boundingBox();
        return (
          bounds &&
          paneBounds &&
          rootBounds &&
          [paneBounds, rootBounds].every(
            (host) =>
              bounds.x >= host.x &&
              bounds.x + bounds.width <= host.x + host.width,
          )
        );
      })
      .toBe(true);
    await page.keyboard.press('Escape');
  }
});
