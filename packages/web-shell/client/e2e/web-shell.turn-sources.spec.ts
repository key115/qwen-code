import { expect, test, type Page, type TestInfo } from '@playwright/test';
import type {
  DaemonEvent,
  DaemonSessionAttachmentReference,
  SessionSource,
} from '@qwen-code/sdk/daemon';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  toolCallEvent,
  turnCompleteEvent,
  userTextEvent,
} from './utils/mockDaemon';

// 【補足】このファイルの役割: 各ターン（1 回の質問と応答）の末尾に表示される
// 「N sources（出典）」フッターとそのポップアップ一覧を検証する Playwright E2E テスト。
// - 出典（SessionSource）はエージェントが record_source ツールで登録したリンク等と、
//   ユーザーが添付したファイル（attachment）から作られる。
// - 検証の主眼: (1) 同じ出典を別ターンで再利用したら両方のターンで数える、
//   (2) Markdown の脚注（[^a]）は出典とは別物として扱う、(3) ターンと無関係な出典は混ぜない、
//   (4) 出典一覧の更新（source_changed イベント）で削除済みの項目が消える。
// - デーモンは ./utils/mockDaemon.ts のモック。/sources と /attachments は各テストで page.route() する。

// 【補足】モデル一覧 API を空で返しておく共通前処理。モデル取得が本テストの検証を邪魔しないようにする。
// GET 以外（モデル切替の POST 等）はモックデーモンへ fallback する。
test.beforeEach(async ({ page }) => {
  await page.route('**/workspace/models', async (route) => {
    if (route.request().method() === 'GET')
      await route.fulfill({ json: { models: [] } });
    else await route.fallback();
  });
});

// 【補足】テスト用の 3 つの出典。
// shared: 1 ターン目で登録し、2 ターン目で明示的に再利用する出典。
// current: 2 ターン目で新規登録する出典。
// unrelated: セッションには存在するが、どのターンのツール呼び出しにも現れない出典（混入してはならない）。
// `...shared` はスプレッド構文で、shared の全プロパティをコピーしてから一部を上書きする。
const shared: SessionSource = {
  id: 'a'.repeat(64),
  kind: 'link',
  title: 'Shared source',
  description: 'A source registered before this turn and reused explicitly.',
  locator: { type: 'url', url: 'https://example.test/shared' },
  createdAt: '2025-01-01T00:00:00Z',
  updatedAt: '2025-01-01T00:00:00Z',
};
const current: SessionSource = {
  ...shared,
  id: 'b'.repeat(64),
  title: 'Current source',
  description: 'The second source for this turn.',
  locator: { type: 'url', url: 'https://example.test/current' },
};
const unrelated: SessionSource = {
  ...shared,
  id: 'c'.repeat(64),
  title: 'Unassociated source',
  locator: { type: 'url', url: 'https://example.test/unassociated' },
};
// 【補足】footer: ターン下部の「N sources」ボタン、popup: それを開いたときの出典一覧。
const footer = '[data-web-shell-turn-sources-trigger]';
const popup = '[data-web-shell-turn-sources]';

// 【補足】2 ターン分の会話を用意してセッション画面を開く共通セットアップ。
// 1. record_source ツール呼び出しイベントで 1 ターン目に shared、2 ターン目に shared（再利用）と
//    current を登録する。2 ターン目の応答には脚注 [^a] も含める。
// 2. /sources API は可変の sources / revision を返すようモックする。
// 3. フッターが ['1 source', '2 sources'] と表示されるまで待つ。
// 戻り値の replace() は出典一覧を差し替え、source_changed イベントで UI に再取得させる。
// errors にはページ内の未捕捉例外（pageerror）を集め、各テストの最後に空であることを確認する。
async function openSources(page: Page, info: TestInfo) {
  let sources = [shared, current, unrelated];
  let revision = 1;
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const record = (id: string, source: SessionSource, eventId: number) =>
    toolCallEvent(
      id,
      'record_source',
      { title: source.title, locator: source.locator },
      { id: eventId, rawOutput: { text: `Reference added: ${source.id}` } },
    );
  const scenario = createWebShellDaemonScenario({
    events: [
      userTextEvent('First question', { id: 1 }),
      record('first-register', shared, 2),
      assistantTextEvent('First report without footnotes.', { id: 3 }),
      turnCompleteEvent('one', { id: 4 }),
      userTextEvent('Second question', { id: 5 }),
      record('reuse-shared', shared, 6),
      record('current-register', current, 7),
      assistantTextEvent(
        'Second report has one note[^a].\n\n[^a]: An explanatory footnote, separate from the source registry.',
        { id: 8 },
      ),
      turnCompleteEvent('two', { id: 9 }),
    ],
  });
  scenario.capabilities.features.push(
    'session_sources',
    'session_attachment_list',
  );
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(info.project.use.baseURL),
  });
  await page.route('**/session/*/sources*', async (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ revision, sources }),
    }),
  );
  await page.route('**/session/*/attachments', async (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ attachments: [] }),
    }),
  );
  await page.goto(`/session/${scenario.sessionId}?theme=dark&lang=en`);
  const connection = await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({
      sessionId: connection.sessionId,
      replayedCount: scenario.events.length,
    }),
  );
  await expect(page.getByText('First report without footnotes.')).toBeVisible();
  await expect(page.locator(footer)).toHaveText(['1 source', '2 sources']);
  return {
    errors,
    async replace(next: SessionSource[]) {
      sources = next;
      revision += 1;
      await daemon.sendEvent({
        v: 1,
        type: 'source_changed',
        data: { sessionId: scenario.sessionId, revision },
      });
    },
  };
}

// 【補足】2 ターン目の出典が「再利用した shared + 新規の current」の 2 件で、脚注や無関係な出典を
// 数えないことを検証する。あわせて、フッターがホバー前から不透明（opacity 1）で見えること、
// 一覧に横スクロールが出ないこと、キーボード（↓ → Enter）で出典プレビューを開き、
// ポップアップが閉じてフォーカスがボタンへ戻ることも確認する（アクセシビリティ）。
test('turn sources count explicit reuse independently of footnotes and open the existing preview', async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 1400, height: 1000 });
  const { errors } = await openSources(page, info);
  const button = page.locator(footer).last();
  await page.mouse.move(0, 0);
  await expect(button.locator('..')).toHaveCSS('opacity', '1');
  await button.hover();
  await expect(button.locator('..')).toHaveCSS('opacity', '1');
  const list = page.locator(popup);
  await expect(list).toBeVisible();
  await expect(list.locator('li')).toHaveCount(2);
  await expect(list).toContainText(shared.title);
  await expect(list).toContainText(current.title);
  await expect(list).not.toContainText(unrelated.title);
  expect(
    await list
      .locator('[tabindex="0"]')
      .evaluate((element) => element.scrollWidth - element.clientWidth),
  ).toBe(0);
  await expect(page.locator('[data-web-shell-footnote-trigger]')).toHaveCount(
    1,
  );
  await page.screenshot({
    path: info.outputPath('turn-sources-list.png'),
    fullPage: true,
    animations: 'disabled',
  });
  await button.focus();
  await button.press('ArrowDown');
  const row = list.getByRole('button', {
    name: 'Open source Shared source',
    exact: true,
  });
  await expect(row).toBeFocused();
  await row.press('Enter');
  await expect(button).toBeFocused();
  await expect(list).toHaveCount(0);
  await expect(
    page.getByRole('heading', { name: shared.title, exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText(shared.description!, { exact: true }),
  ).toBeVisible();
  expect(errors).toEqual([]);
});

// 【補足】mousedown の既定動作を止めて「クリックしてもボタンにフォーカスが移らない」状況
// （Safari などで起こりうる）を再現する。その場合でもクリックで開いたポップアップは、
// マウスが離れて 350ms 経っても閉じず、ページ外側のクリックで初めて閉じることを確認する。
// ホバーで開いた場合の自動クローズと区別できているかの回帰テスト。
test('click-opened turn sources stay open when clicking does not transfer focus', async ({
  page,
}, info) => {
  const { errors } = await openSources(page, info);
  const button = page.locator(footer).last();
  await page.evaluate(() => (document.activeElement as HTMLElement)?.blur());
  await button.evaluate((element) =>
    element.addEventListener('mousedown', (event) => event.preventDefault(), {
      once: true,
    }),
  );
  await button.click();
  await expect(button).not.toBeFocused();
  await expect(page.locator(popup)).toBeVisible();
  await page.mouse.move(0, 0);
  await page.waitForTimeout(350);
  await expect(page.locator(popup)).toBeVisible();
  await page.locator('body').click({ position: { x: 1, y: 1 } });
  await expect(page.locator(popup)).toHaveCount(0);
  expect(errors).toEqual([]);
});

// 【補足】出典一覧が更新されて current が削除されたら、2 ターン目は 1 件に減り、
// さらに shared も消えたらフッター自体が無くなることを検証する。このとき、残っている
// unrelated や脚注を「代わりに」数えてしまわないこと（借用しないこと）がポイント。
test('source refresh drops deleted entries without borrowing unassociated sources or footnotes', async ({
  page,
}, info) => {
  const { errors, replace } = await openSources(page, info);
  await page.locator(footer).last().click();
  await expect(page.locator(popup).locator('li')).toHaveCount(2);
  await replace([shared, unrelated]);
  await expect(page.locator(footer)).toHaveText(['1 source', '1 source']);
  await expect(page.locator(popup).locator('li')).toHaveCount(1);
  await expect(page.locator(popup)).not.toContainText(current.title);
  await replace([unrelated]);
  await expect(page.locator(footer)).toHaveCount(0);
  await expect(page.locator(popup)).toHaveCount(0);
  await expect(page.locator('[data-web-shell-footnote-trigger]')).toHaveCount(
    1,
  );
  expect(errors).toEqual([]);
});

// 【補足】Web Shell を部品として埋め込む「ホスト側」のデモページ（./footnote-citation-demo.tsx、
// 中国語 UI）で、ターンの出典一覧とホストのセッション出典パネルが同じ出典レコードを指すこと、
// 脚注は独立して表示されることを確認する。FOOTNOTE_BUILT=1（ビルド済み成果物で実行する
// 別ジョブ）のときはデモが別経路で動くのでスキップする。
test('host sources match the session panel while the report keeps independent footnotes', async ({
  page,
}, info) => {
  test.skip(
    process.env['FOOTNOTE_BUILT'] === '1',
    'Host demo runs through the separately built transcript consumer.',
  );
  await page.goto('/e2e/footnote-citation-demo.html');
  const button = page.locator(footer);
  await expect(button).toHaveText('4 个来源');
  await expect(page.locator('[data-web-shell-footnote-trigger]')).toHaveText([
    '2',
    '',
  ]);
  await button.hover();
  await expect(page.locator(popup).locator('li')).toHaveCount(4);
  await expect(page.locator(popup)).toContainText('订单样例.csv');
  await expect(page.locator(popup)).not.toContainText('上一轮背景资料.pdf');
  await page
    .locator(popup)
    .getByRole('button', { name: '打开来源 订单样例.csv', exact: true })
    .click();
  await expect(page.locator('[data-demo-source-panel]')).toContainText(
    'data/orders.csv',
  );
  await expect(page.locator('[data-demo-source-panel]')).toContainText(
    '与会话来源面板使用同一条来源记录',
  );
  await page.getByRole('button', { name: '会话来源 5', exact: true }).click();
  await expect(page.locator('[data-demo-sources-panel] li')).toHaveCount(5);
  await page.screenshot({
    path: info.outputPath('turn-sources-host-demo.png'),
    fullPage: true,
    animations: 'disabled',
  });
});

// 【補足】ユーザー添付ファイルも出典として数えられることを検証する。
// 1. 1 ターン目で first.txt を添付 → フッターは '1 source'。
// 2. ライブで 2 ターン目のイベントを流し、first（再利用）と second を添付 → '2 sources'。
// 3. 出典の読み込み・更新のために「環境（environment）パネル」を開く必要がないことも確認する
//    （添付一覧 API を直接使うため）。
test('attachment sources load and refresh without opening the environment panel', async ({
  page,
}, info) => {
  const attachment = (
    attachmentId: string,
  ): DaemonSessionAttachmentReference => ({
    type: 'resource',
    attachmentId,
    mimeType: 'text/plain',
    size: 5,
  });
  const first = attachment('first.txt');
  const second = attachment('second.txt');
  let attachments = [first];
  // 【補足】ユーザー発言として添付ファイル参照（resource）を流す session_update イベントを作る。
  const uploaded = (
    content: DaemonSessionAttachmentReference,
    id: number,
  ): DaemonEvent => ({
    id,
    v: 1,
    type: 'session_update',
    data: { update: { sessionUpdate: 'user_message_chunk', content } },
  });
  const scenario = createWebShellDaemonScenario({
    events: [
      userTextEvent('Read the first attachment', { id: 1 }),
      uploaded(first, 2),
      assistantTextEvent('The first attachment report.', { id: 3 }),
      turnCompleteEvent('one', { id: 4 }),
    ],
  });
  scenario.capabilities.features.push('session_attachment_list');
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(info.project.use.baseURL),
  });
  await page.route('**/session/*/attachments', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ attachments }),
    }),
  );
  await page.goto(`/session/${scenario.sessionId}?theme=dark&lang=en`);
  await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({
      sessionId: scenario.sessionId,
      replayedCount: scenario.events.length,
    }),
  );
  await expect(page.locator(footer)).toHaveText(['1 source']);
  await page.locator(footer).hover();
  await expect(page.locator(popup)).toContainText('first.txt');
  await page.keyboard.press('Escape');
  await expect(page.locator(popup)).toHaveCount(0);

  attachments = [first, second];
  await daemon.sendEvent(
    userTextEvent('Reuse the first and read the second', { id: 5 }),
  );
  await daemon.sendEvent(uploaded(first, 6));
  await daemon.sendEvent(uploaded(second, 7));
  await daemon.sendEvent(
    assistantTextEvent('Both attachments report.', { id: 8 }),
  );
  await daemon.sendEvent(turnCompleteEvent('two', { id: 9 }));
  await expect(page.locator(footer)).toHaveText(['1 source', '2 sources']);
  await page.locator(footer).last().hover();
  await expect(page.locator(popup).locator('li')).toHaveCount(2);
  await expect(page.locator(popup)).toContainText('second.txt');
  for (const panel of await page.getByTestId('environment-panel').all()) {
    await expect(panel).not.toBeVisible();
  }
  await page.screenshot({
    path: info.outputPath('turn-attachment-sources.png'),
    animations: 'disabled',
  });
});
