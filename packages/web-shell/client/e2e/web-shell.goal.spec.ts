import { expect, test, type Page, type TestInfo } from '@playwright/test';
import {
  createWebShellDaemonScenario,
  assistantTextEvent,
  installMockDaemon,
  replayCompleteEvent,
  turnCompleteEvent,
  type MockDaemonController,
  type WebShellDaemonScenario,
} from './utils/mockDaemon';

// 【補足】このファイルの役割: 「Goal（ゴール）」機能の E2E テスト。Goal はエージェントに長期目標を与え、
// 達成まで自律的にターンを回し続けさせる仕組みで、`/goal <目標>` コマンドで作成し、入力欄上部の
// ステータスストリップ（goal-status-strip）で編集・一時停止・再開・クリアできる。
// デーモンへの操作は POST /session/:id/goal（action: create/edit/clear 等）として送られる。
// ここでは、作成・編集・一時停止・キュー（実行中ターンへの割り込みメッセージ）・達成状態の表示・
// エージェントが Goal を提案した時の承認カードのレイアウトを検証する。
//
// 【補足】まだ会話の無い新規タスク画面で `/goal ...` を送ると、
// 1. まずセッションを作成し（POST /session）、2. Goal 作成要求（action: create）を 1 回だけ送り、
// 3. 目標文を通常のプロンプトとしては送らない（promptRequests が 0）ことを検証する。
test('creates a Goal directly from a new task before any chat', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  await page.goto('/');
  await expect(
    page.locator('[data-web-shell-root]:not([data-web-shell-gate])'),
  ).toBeVisible();

  await submitComposer(page, '/goal start without a prior chat message');
  await expect
    .poll(
      () =>
        daemon.requests.some(
          (request) => request.method === 'POST' && request.path === '/session',
        ),
      { timeout: 10_000 },
    )
    .toBe(true);
  await expect.poll(() => goalControlRequests(daemon).length).toBe(1);

  expect(goalControlRequests(daemon)[0]?.body).toEqual({
    action: 'create',
    objective: 'start without a prior chat message',
  });
  expect(daemon.promptRequests()).toHaveLength(0);
  await expect(page.getByTestId('goal-status-strip')).toContainText(
    'start without a prior chat message',
  );
  // Re-check after the strip renders: a regression that forwards the objective
  // as a prompt AFTER the create resolves would land its POST past the
  // synchronous check above and still ship green.
  // ストリップの描画後にもう一度確認する: create の完了「後」に目標文をプロンプトとして転送してしまう回帰は、
  // その POST が上の同期的なチェックより後に届くため、上だけでは検出できずテストが通ってしまう。
  // 【補足】そのため expect.poll で 2 秒間 0 件のままであることを確かめる。
  await expect
    .poll(() => daemon.promptRequests().length, { timeout: 2_000 })
    .toBe(0);
});

// 【補足】Goal の代表的な操作の流れを通しで検証する:
// 1. /goal で作成 → ストリップに表示、create 要求、プロンプト要求は 0。
// 2. 「Edit goal」で編集 → edit 要求に expectedRevision: 1（楽観的排他制御。他者の更新との競合検出用）。
// 3. 一時停止（Paused）→ 再開（In progress）。
// 4. ターン実行中にメッセージを送ると、通常の prompt ではなく mid-turn-message（実行中ターンへの割り込み）
//    として送られ、キュー表示（Queued...）に入る。キューの幅はストリップと揃う（差 1px 未満）。
// 5. ターン完了後のメッセージは通常の prompt として送られる。
// 6. 「Clear goal」はブラウザの confirm ダイアログを出さずに clear 要求を送る。
// capabilities の session_mid_turn_message_* はデーモンが割り込みメッセージに対応していることを示す。
test('runs the canonical Goal and active-turn queue interaction chain @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario({
    capabilities: {
      features: [
        'session_events',
        'session_mid_turn_message_mutation',
        'session_mid_turn_message_query',
      ],
    },
  });
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoSession(page, scenario, daemon);
  await expect(
    page.getByText('Load goal failed:', { exact: false }),
  ).toHaveCount(0);

  await submitComposer(page, '/goal keep shipping until review passes');
  const strip = page.getByTestId('goal-status-strip');
  await expect(strip).toContainText('keep shipping until review passes');
  await expect.poll(() => goalControlRequests(daemon).length).toBe(1);
  expect(goalControlRequests(daemon).at(-1)?.body).toEqual({
    action: 'create',
    objective: 'keep shipping until review passes',
  });
  expect(daemon.promptRequests()).toHaveLength(0);
  await capture(page, testInfo, '01-goal-active.png');

  await strip.getByRole('button', { name: 'Edit goal' }).click();
  const editDialog = page.getByRole('dialog', { name: 'Edit goal' });
  await editDialog.getByRole('textbox').fill('ship after complete review');
  await editDialog.getByRole('button', { name: 'Save' }).click();
  await expect(strip).toContainText('ship after complete review');
  expect(goalControlRequests(daemon).at(-1)?.body).toMatchObject({
    action: 'edit',
    objective: 'ship after complete review',
    expectedRevision: 1,
  });

  await strip.getByRole('button', { name: 'Pause goal' }).click();
  await expect(strip).toContainText('Paused');
  await strip.getByRole('button', { name: 'Resume goal' }).click();
  await expect(strip).toContainText('In progress');

  await daemon.sendEvent(
    assistantTextEvent('Goal turn running', {
      id: 2,
      sessionId: scenario.sessionId,
    }),
  );
  await submitComposer(page, 'stay queued until I choose');
  const queue = page.locator('[data-web-shell-queued-prompts]');
  await expect(queue).toContainText('stay queued until I choose');
  expect(daemon.promptRequests()).toHaveLength(0);
  await expect.poll(() => midTurnRequests(daemon).length).toBe(1);
  expect(midTurnRequests(daemon)[0]?.body).toMatchObject({
    message: 'stay queued until I choose',
  });
  const [queueWidth, goalWidth] = await Promise.all([
    queue.evaluate((element) => element.getBoundingClientRect().width),
    strip.evaluate((element) => element.getBoundingClientRect().width),
  ]);
  expect(Math.abs(queueWidth - goalWidth)).toBeLessThan(1);
  await expect(queue).toContainText('Queued...');
  await capture(page, testInfo, '02-inserted-during-active-turn.png');
  await daemon.sendEvent(
    turnCompleteEvent('goal-turn-1', {
      id: 3,
      sessionId: scenario.sessionId,
    }),
  );

  await submitComposer(page, 'run while the goal stays active');
  await expect.poll(() => daemon.promptRequests().length).toBe(1);
  expect(midTurnRequests(daemon)).toHaveLength(1);
  await expect(queue).not.toContainText('run while the goal stays active');

  // 【補足】window.confirm などのネイティブダイアログが出たら記録して閉じる。出ないことを後で確認する。
  let confirmationOpened = false;
  page.on('dialog', async (dialog) => {
    confirmationOpened = true;
    await dialog.dismiss();
  });
  await strip.getByRole('button', { name: 'Clear goal' }).click();
  await expect(strip).toHaveCount(0);
  expect(confirmationOpened).toBe(false);
  expect(goalControlRequests(daemon).at(-1)?.body).toMatchObject({
    action: 'clear',
  });
  await capture(page, testInfo, '03-goal-cleared.png');
});

// 【補足】以下は共通ヘルパー（function 宣言は巻き上げられるので、上のテストから呼べる）。
async function installScenario(
  page: Page,
  scenario: WebShellDaemonScenario,
  testInfo: TestInfo,
): Promise<MockDaemonController> {
  return installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
}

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
    replayCompleteEvent({ sessionId: connection.sessionId, replayedCount: 0 }),
  );
  await expect(page.getByText('Loading...')).toHaveCount(0);
}

// 【補足】入力欄を全選択してテキストを入れ、送信ボタンを押す。
// keyboard.insertText は 1 文字ずつのキー入力ではなく一括挿入なので、`/` によるコマンド補完などの
// キーイベント起因の挙動に邪魔されにくい【推測】。
async function submitComposer(page: Page, text: string): Promise<void> {
  const editor = page.locator('[data-web-shell-composer-editor] .cm-content');
  await editor.click();
  await page.keyboard.press(
    process.platform === 'darwin' ? 'Meta+A' : 'Control+A',
  );
  await page.keyboard.insertText(text);
  await page.locator('[data-web-shell-composer-submit]').click();
}

// 【補足】POST /session/:id/goal（Goal 操作）の要求だけを取り出す。
function goalControlRequests(daemon: MockDaemonController) {
  return daemon.requests.filter(
    (request) =>
      request.method === 'POST' &&
      /\/session\/[^/]+\/goal\/?$/.test(request.path),
  );
}

// 【補足】/session/:id/mid-turn-message（実行中ターンへの割り込みメッセージ）の要求だけを取り出す。
function midTurnRequests(daemon: MockDaemonController) {
  return daemon.requests.filter((request) =>
    /\/session\/[^/]+\/mid-turn-message\/?$/.test(request.path),
  );
}

// 【補足】テスト結果ディレクトリにページ全体のスクリーンショットを保存する。
async function capture(
  page: Page,
  testInfo: TestInfo,
  name: string,
): Promise<void> {
  await page.screenshot({ path: testInfo.outputPath(name), fullPage: true });
}

// 【補足】Goal 達成状態（goalStatus.kind: 'achieved'）の表示を、デスクトップ幅とモバイル幅で検証する。
// - 折りたたみ時: 非常に長い目標文を 1 行プレビュー（text-overflow: ellipsis で省略）にし、
//   「Expand details」ボタンはプレビューの右側・画面内に置く。lastReason（達成理由）は隠す。
// - タイムスタンプはボタンのホバーでは出ず（ボタン位置も動かない）、プレビューのホバーで表示（opacity 1）。
// - 展開時: 目標全文と理由を表示し、高さは最大 6 行分でスクロール可能。スクロールしても
//   「Collapse details」ボタンの位置は変わらない。Space キーで折りたためる。
// goalStatus は agent_message_chunk の _meta に載って SSE で届く。
for (const width of [1280, 390]) {
  test(`goal status has a one-line preview and trailing details at ${width}px`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width, height: 900 });
    const scenario = createWebShellDaemonScenario();
    const daemon = await installScenario(page, scenario, testInfo);
    await gotoSession(page, scenario, daemon);
    const condition = `Generate current work ideas.\n${'Read current tasks and preserve the complete objective. '.repeat(240)}`;
    const lastReason = 'Verified the output by reading it back.';
    await daemon.sendEvent({
      id: 10,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: '' },
          _meta: {
            goalStatus: {
              kind: 'achieved',
              condition,
              iterations: 4,
              durationMs: 60_000,
              lastReason,
            },
          },
        },
      },
    });
    const toggle = page.getByRole('button', { name: 'Expand details' });
    await expect(toggle).toBeVisible();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    const row = toggle.locator('..');
    const preview = row.locator('span').last();
    const layout = await preview.evaluate((element) => {
      const style = getComputedStyle(element);
      return {
        height: element.getBoundingClientRect().height,
        lineHeight: parseFloat(style.lineHeight),
        overflow: element.scrollWidth > element.clientWidth,
        ellipsis: style.textOverflow,
      };
    });
    expect(layout.height).toBeLessThanOrEqual(layout.lineHeight + 1);
    expect(layout.overflow).toBe(true);
    expect(layout.ellipsis).toBe('ellipsis');
    const buttonBox = (await toggle.boundingBox())!;
    const previewBox = (await preview.boundingBox())!;
    expect(buttonBox.x).toBeGreaterThanOrEqual(previewBox.x + previewBox.width);
    expect(buttonBox.x + buttonBox.width).toBeLessThanOrEqual(width);
    await expect(page.getByText(lastReason, { exact: false })).toHaveCount(0);
    await capture(page, testInfo, 'goal-collapsed.png');

    const timestamp = page
      .locator('span[aria-hidden="true"]')
      .filter({ hasText: /^(?:\d{4}-\d{2}-\d{2} )?\d{2}:\d{2}:\d{2}$/ });
    await expect(timestamp).toHaveCount(1);
    await expect(timestamp).toHaveCSS('opacity', '0');
    await toggle.hover();
    await capture(page, testInfo, 'goal-collapsed-hover.png');
    expect(await toggle.boundingBox()).toEqual(buttonBox);
    await expect(timestamp).toHaveCSS('opacity', '0');
    await preview.hover();
    await expect(timestamp).toHaveCSS('opacity', '1');
    await page.mouse.move(0, 0);

    await toggle.click();
    const collapse = page.getByRole('button', { name: 'Collapse details' });
    await expect(collapse).toHaveAttribute('aria-expanded', 'true');
    const details = page.locator(
      `[id="${await collapse.getAttribute('aria-controls')}"]`,
    );
    expect(await details.locator(':scope > div').first().textContent()).toBe(
      condition,
    );
    await expect(details).toContainText(lastReason);
    const expandedLayout = await details.evaluate((element) => ({
      height: element.getBoundingClientRect().height,
      lineHeight: parseFloat(getComputedStyle(element).lineHeight),
      overflowing: element.scrollHeight > element.clientHeight,
    }));
    expect(expandedLayout.height).toBeLessThanOrEqual(
      expandedLayout.lineHeight * 6 + 1,
    );
    expect(expandedLayout.overflowing).toBe(true);
    await capture(page, testInfo, 'goal-expanded.png');
    await collapse.hover();
    await capture(page, testInfo, 'goal-expanded-hover.png');
    await expect(timestamp).toHaveCSS('opacity', '0');
    await page.mouse.move(0, 0);
    const beforeScroll = await collapse.boundingBox();
    await details.hover();
    await page.mouse.wheel(0, 800);
    await expect
      .poll(() => details.evaluate((element) => element.scrollTop))
      .toBeGreaterThan(0);
    expect(await collapse.boundingBox()).toEqual(beforeScroll);
    await collapse.press('Space');
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(page.getByText(lastReason, { exact: false })).toHaveCount(0);
  });
}

// 【補足】エージェントが propose_goal ツールで Goal を提案した時の承認カード（権限要求 permission_request として届く）を、
// 3 種類の画面サイズで検証する。長い本文をホバー・タブ切り替え（Full content）・スクロールしても、
// カードと「Set goal and continue」ボタンの位置が一切動かない（読んでいる最中に誤クリックしない）こと、
// ボタンを押すまで権限応答が送られず、押すと allow_once を選んだ応答が 1 件送られることを確認する。
for (const viewport of [
  { width: 1280, height: 720 },
  { width: 320, height: 568 },
  { width: 844, height: 390 },
]) {
  test(`goal approval keeps actions stable while reading ${viewport.width}x${viewport.height}`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize(viewport);
    const scenario = createWebShellDaemonScenario();
    const daemon = await installScenario(page, scenario, testInfo);
    await gotoSession(page, scenario, daemon);
    const objective = `Outcome: Review all open PRs. Done when: ${'Each PR has evidence. '.repeat(100)}Must not: Push or comment. Budget: 20 turns. On block: Report missing access. Context: Preserve this exact text.`;
    const content = `Replace the paused Goal and start working toward this objective?\n\n${objective}`;
    await daemon.sendEvent({
      id: 10,
      v: 1,
      type: 'permission_request',
      data: {
        requestId: 'goal-review',
        sessionId: scenario.sessionId,
        toolCall: {
          toolCallId: 'goal-review',
          title: `Propose Goal: ${objective}`,
          kind: 'other',
          rawInput: { objective },
          _meta: { toolName: 'propose_goal' },
          content: [
            { type: 'content', content: { type: 'text', text: content } },
          ],
        },
        options: [
          { optionId: 'allow_once', label: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject_once', label: 'Reject', kind: 'reject_once' },
        ],
      },
    });
    const card = page.locator('[data-web-shell-goal-approval]');
    await expect(card).toBeVisible();
    const approve = card.getByRole('radio', { name: 'Set goal and continue' });
    const beforeCard = await card.boundingBox();
    const beforeButton = await approve.boundingBox();
    expect(beforeCard).not.toBeNull();
    expect(beforeButton).not.toBeNull();
    expect(beforeButton!.y).toBeGreaterThanOrEqual(beforeCard!.y);
    expect(beforeButton!.y + beforeButton!.height).toBeLessThanOrEqual(
      Math.min(viewport.height, beforeCard!.y + beforeCard!.height),
    );
    await card.getByRole('tabpanel').hover();
    expect(await card.boundingBox()).toEqual(beforeCard);
    expect(await approve.boundingBox()).toEqual(beforeButton);
    await page.mouse.move(0, 0);
    expect(await card.boundingBox()).toEqual(beforeCard);
    await card.getByRole('tab', { name: 'Full content' }).click();
    const reading = card.getByRole('tabpanel');
    expect(await reading.textContent()).toBe(content);
    await reading.hover();
    await page.mouse.wheel(0, 800);
    await expect
      .poll(() => reading.evaluate((element) => element.scrollTop))
      .toBeGreaterThan(0);
    expect(await card.boundingBox()).toEqual(beforeCard);
    expect(await approve.boundingBox()).toEqual(beforeButton);
    expect(daemon.permissionRequests()).toHaveLength(0);
    await approve.click();
    await expect.poll(() => daemon.permissionRequests().length).toBe(1);
    expect(daemon.permissionRequests()[0].body).toEqual({
      outcome: { outcome: 'selected', optionId: 'allow_once' },
    });
  });
}
