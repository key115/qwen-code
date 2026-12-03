// 【補足】このファイルの役割: Managed モード（ManagedAgentWebShell）で、メッセージが 1 件も無い
// 空の会話画面（empty state）のレイアウトを実ブラウザーで E2E 検証する。
// 空状態では入力欄などを縦中央に寄せるが、セッションヘッダーは上端に残り、画面が低くても
// スクロールで必ず届くことを確認する。フィクスチャは fixtures/managed-empty-centering.html
// （シェル外にナビゲーション用の要素を置き、home レイアウトにするページ）。
import { expect, test } from '@playwright/test';
import type { JavaAgentSession } from '../components/managed/java-managed-agent-client';

// The empty-state rule is layout behavior: jsdom performs no layout, so the
// component suite can only pin the `data-managed-empty` attribute. These run in
// a real browser and measure the pane, which is what the centering claim is
// actually about — the header must stay at the top and stay reachable once the
// centered group is taller than the pane.
// 日本語
// 空状態のルールはレイアウトの振る舞いだ。jsdom はレイアウト計算をしないので、コンポーネントの
// テストでは `data-managed-empty` 属性を固定することしかできない。ここでは実ブラウザーで
// ペインを実測する。中央寄せの主張が本当に問題にしているのはそこで、ヘッダーは上端に留まり、
// 中央寄せのグループがペインより高くなってもヘッダーに届かなければならない。
test('managed empty state keeps the session header at the top and reachable @smoke', async ({
  page,
}) => {
  const session: JavaAgentSession = {
    sessionId: 'session-empty',
    title: 'Conversation with a deliberately long title to fill the header',
    agentId: 'agent-a',
    status: 'active',
    createdAt: 1,
    updatedAt: 1,
    lastSequence: 0,
    capabilities: {
      actions: false,
      artifacts: false,
      tasks: false,
      workspaceTurns: false,
    },
  };
  await page.route('**/api/agent/web-shell/v1/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    const body = route.request().postDataJSON();
    if (path.endsWith('/runtime-nodes/query'))
      return route.fulfill({ json: { supported: false, data: [] } });
    if (path.endsWith('/user-messages/query'))
      return route.fulfill({ json: { paused: false, messages: [] } });
    if (path.endsWith('/sessions/query'))
      return route.fulfill({ json: { data: [session], hasMore: false } });
    if (path.endsWith('/sessions/get')) return route.fulfill({ json: session });
    if (path.endsWith('/workspaces/query'))
      return route.fulfill({
        json: {
          data: [],
          hasMore: false,
          capabilities: { workspaceBinding: true },
        },
      });
    if (path.endsWith('/transcript/query'))
      return route.fulfill({
        json: {
          items: [],
          events: [],
          lastSequence: 0,
          coveredSequence: 0,
          hasMore: false,
        },
      });
    if (path.endsWith('/events/stream'))
      return route.fulfill({ contentType: 'text/event-stream', body: '' });
    // 【補足】上記以外の API は、要求本文をそのまま返す（このテストでは内容を問わないため）。
    return route.fulfill({ json: body ?? {} });
  });

  await page.goto(
    '/e2e/fixtures/managed-empty-centering.html?session=session-empty',
  );
  const pane = page.locator('[data-managed-home]');
  await expect(pane).toHaveAttribute('data-managed-empty', 'true');
  const header = pane.getByTestId('chat-context-header');
  await expect(header).toBeVisible();

  // 【補足】ペインに対するヘッダーの相対位置と、ペインの高さ・スクロール量を測る関数。
  const measure = () =>
    pane.evaluate((element) => {
      const headerBox = element
        .querySelector('[data-testid="chat-context-header"]')!
        .getBoundingClientRect();
      const paneBox = element.getBoundingClientRect();
      return {
        headerTop: headerBox.top - paneBox.top,
        paneHeight: paneBox.height,
        scrollHeight: element.scrollHeight,
        clientHeight: element.clientHeight,
      };
    });

  const roomy = await measure();
  // The header is the pane's first in-flow child, so centering must not push it
  // away from the top edge.
  // 日本語
  // ヘッダーはペインの最初の通常フロー（in-flow）の子要素なので、中央寄せでヘッダーが上端から
  // 押し下げられてはならない。
  expect(roomy.headerTop).toBeGreaterThanOrEqual(0);
  expect(roomy.headerTop).toBeLessThan(roomy.paneHeight / 2);

  // Now make the centered group taller than the pane. `justify-content: center`
  // would overflow symmetrically and clamp scrollTop at 0, putting the header
  // permanently out of reach; auto margins collapse instead.
  // 日本語
  // 次に、中央寄せのグループをペインより高くする。`justify-content: center` だと上下対称に
  // はみ出して scrollTop が 0 で頭打ちになり、ヘッダーに永久に届かなくなる。auto マージンなら
  // （余白が 0 に縮むので）そうならない。
  await page.setViewportSize({ width: 1280, height: 240 });
  await expect
    .poll(async () => {
      const { scrollHeight, clientHeight } = await measure();
      return scrollHeight > clientHeight;
    })
    .toBe(true);
  const cramped = await measure();
  expect(cramped.headerTop).toBeGreaterThanOrEqual(0);
  await expect(header).toBeInViewport();
});
