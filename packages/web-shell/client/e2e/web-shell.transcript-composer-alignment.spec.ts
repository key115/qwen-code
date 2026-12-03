import { expect, test, type Locator } from '@playwright/test';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
  permissionRequestEvent,
  replayCompleteEvent,
  turnCompleteEvent,
  userTextEvent,
} from './utils/mockDaemon';

// 【補足】このファイルの役割: チャット画面のレイアウト（会話履歴＝トランスクリプトと、下部の
// 入力欄＝コンポーザーの左右端が揃うこと、ターンナビゲーション（タイムライン）レールの表示位置・
// 表示/非表示の切り替え条件）を、さまざまなビューポート幅・高さで検証する Playwright の E2E テスト。
// - 「ターンナビゲーション」は履歴の左側に縦に並ぶ目盛り（tick）で、各ユーザー発言（ターン）へ
//   ジャンプできる UI。デーモンが session_turn_navigation 機能を持つ場合はサーバー由来の
//   `[data-global-turn-navigation]`、持たない場合はクライアント側の `session-timeline` が使われる。
// - レールは左側の余白（gutter）が十分にあるときだけ表示され、狭いと隠れる。
// デーモンは ./utils/mockDaemon.ts の installMockDaemon() で模擬し、/turn-index だけは
// 各テスト内で page.route() により固定 JSON を返す。

// 【補足】メッセージ行とコンポーザーの左端・右端の差の大きい方が 1px 以内であることを確認する。
// レイアウトはリサイズ後に非同期で確定するため、expect.poll で条件を満たすまで再評価する
// （要素が取れないときは Infinity を返して「まだ不合格」とする）。
async function expectSameEdges(message: Locator, composer: Locator) {
  await expect
    .poll(async () => {
      const messageBox = await message.boundingBox();
      const composerBox = await composer.boundingBox();
      if (!messageBox || !composerBox) return Infinity;
      return Math.max(
        Math.abs(messageBox.x - composerBox.x),
        Math.abs(
          messageBox.x + messageBox.width - composerBox.x - composerBox.width,
        ),
      );
    })
    .toBeLessThanOrEqual(1);
}

// 【補足】タイムラインレールの中身（目盛りのスクロール領域 `:scope > div` と、操作ボタン
// `:scope > button[title]`）を合わせた範囲の縦中心が、基準となる表示領域（viewport 引数）の
// 縦中心と 1px 以内で一致することを確認する。レールが上や下に寄って表示される不具合の検出用。
async function expectTimelineVerticallyCentered(
  rail: Locator,
  viewport: Locator,
) {
  const railViewport = rail.locator(':scope > div').first();
  const action = rail.locator(':scope > button[title]');
  await expect(action).toBeVisible();
  await expect
    .poll(async () => {
      const [viewportBox, railViewportBox, actionBox] = await Promise.all([
        viewport.boundingBox(),
        railViewport.boundingBox(),
        action.boundingBox(),
      ]);
      if (!viewportBox || !railViewportBox || !actionBox) return Infinity;
      const contentCenter =
        (Math.min(railViewportBox.y, actionBox.y) +
          Math.max(
            railViewportBox.y + railViewportBox.height,
            actionBox.y + actionBox.height,
          )) /
        2;
      return Math.abs(contentCenter - viewportBox.y - viewportBox.height / 2);
    })
    .toBeLessThanOrEqual(1);
}

// 【補足】ターンナビゲーション機能あり（true）/なし（false）の 2 通りで同じ検証を行う。
// テストの流れ（長いので段階ごとに要約）:
// 1. 6 ターン分の履歴（最後のアシスタント応答だけ 80 段落の長文）でシナリオを作り、
//    セッション画面を開いて SSE 接続後に replayComplete（履歴再生完了）を送る。
// 2. 上へスクロールしてレールが縦中央にあること、「最下部へスクロール」ボタンの見た目を確認。
// 3. 幅を 1600px〜390px まで段階的に変え、各幅で
//    - メッセージとコンポーザーの左右端が揃う
//    - メッセージ一覧の右端が履歴ビューポートの右端と揃う（スクロールバーの位置ずれ防止）
//    - メッセージ幅が CSS の計算式 min(利用可能幅, 1000, max(440, min(85%, 幅-128))) と一致
//    - 余白が 56px 以上かつ内容幅 440px 以上ならレール表示、そうでなければ非表示
// 4. 高さを変えてもレールが縦中央にあること。
// 5. サイドバー幅を固定した特定の画面サイズで、ビューポート幅・メッセージ幅の具体値と、
//    ホバー時の目盛り/ツールチップ（プレビュー）の位置関係を確認。
// 6. CSS 変数でコンテンツ幅を差し替え、「表示に必要な最小幅」のちょうど境界（-1/0/+1px）で
//    レールの表示/非表示が切り替わること。
// 7. ツールチップの内容・見た目、およびレールがメッセージ本文と重ならない（クリックを奪わない）こと。
// 8. 環境パネル（environment panel）をドッキング表示しても端が揃ったままであること。
for (const navigation of [true, false]) {
  test(`transcript matches composer edges with turn navigation ${navigation ? 'enabled' : 'unsupported'} @smoke`, async ({
    page,
    baseURL,
  }, testInfo) => {
    await page.setViewportSize({ width: 1600, height: 900 });
    const scenario = createWebShellDaemonScenario({
      events: Array.from({ length: 6 }, (_, index) => [
        userTextEvent('What is the weather?', { id: index * 3 + 1 }),
        assistantTextEvent(
          index < 5
            ? 'Earlier forecast.'
            : `the weather report is ready\n\n${Array.from(
                { length: 80 },
                (_, index) => `Forecast detail ${index + 1}.`,
              ).join('\n\n')}`,
          { id: index * 3 + 2 },
        ),
        turnCompleteEvent(`prompt-alignment-${index}`, { id: index * 3 + 3 }),
      ]).flat(),
    });
    // 【補足】機能フラグを足すと、クライアントはサーバーの /turn-index API からターン一覧を取得する。
    if (navigation)
      scenario.capabilities.features.push('session_turn_navigation');
    const daemon = await installMockDaemon(page, scenario, {
      baseURL: String(testInfo.project.use.baseURL),
    });
    // 【補足】/turn-index だけをこのテストで横取りし、6 ターン分のターン一覧を返す。
    // Playwright は後から登録した route ハンドラーを先に評価するので、ここで処理しない
    // リクエストは route.fallback() で installMockDaemon() のハンドラーへ回す。
    await page.route(`${baseURL}/**`, async (route) => {
      const url = new URL(route.request().url());
      if (!url.pathname.endsWith('/turn-index')) return route.fallback();
      await route.fulfill({
        json: {
          v: 1,
          sessionId: scenario.sessionId,
          snapshot: 'mock-snapshot',
          totalTurns: 6,
          start: 0,
          turns: Array.from({ length: 6 }, (_, ordinal) => ({
            ordinal,
            turnId: `record-${ordinal}`,
            kind: 'prompt',
            label: 'What is the weather?',
            detail: 'The weather report includes the weekly forecast.',
          })),
        },
      });
    });
    await page.goto(
      `/session/${encodeURIComponent(scenario.sessionId)}?theme=light`,
    );
    await expect(page.locator('[data-web-shell-root]')).toBeVisible();
    // 【補足】クライアントがイベントストリーム（SSE）に接続するのを待ち、履歴の再生が完了した
    // ことを通知する。これを送らないと画面が「Loading...」のまま履歴が確定しない。
    const connection = await daemon.sse.waitForConnection(scenario.sessionId);
    await daemon.sendEvent(
      replayCompleteEvent({
        sessionId: connection.sessionId,
        replayedCount: scenario.events.length,
      }),
    );
    await expect(page.getByText('Loading...')).toHaveCount(0);

    const rail = navigation
      ? page.locator('[data-global-turn-navigation]')
      : page.getByTestId('session-timeline');
    await expect(rail).toBeVisible();

    const viewport = page.locator('[data-history-viewport]');
    const messageList = page.locator('[data-web-shell-message-list]');
    const message = messageList
      .locator('[data-web-shell-message-row]')
      .filter({ hasText: 'the weather report is ready' });
    await expect(message).toBeVisible();
    const composer = page.locator('[data-web-shell-composer]');
    const sidebar = page.getByRole('complementary', {
      name: 'Workspace sidebar',
    });
    await expect(composer).toBeVisible();
    // 【補足】メッセージ一覧が実際にスクロール可能（内容が表示領域より高い）になるまで待つ。
    // その後 expect.soft で見出し行の下線を確認する。soft は失敗してもテストを止めず、最後にまとめて報告する。
    await expect
      .poll(() =>
        messageList.evaluate(
          (element) => element.scrollHeight - element.clientHeight,
        ),
      )
      .toBeGreaterThan(0);
    await expect
      .soft(page.locator('[class*="chatHeaderRow"]'))
      .toHaveCSS('border-bottom-width', '1px');
    // 【補足】マウスホイールで上へスクロールすると「最下部へスクロール」ボタンが現れる。
    // ラベルは英語/中国語のどちらのロケールでも一致するよう正規表現にしている。
    await messageList.hover();
    await page.mouse.wheel(0, -400);
    await expectTimelineVerticallyCentered(rail, viewport);
    const scrollToBottom = page.getByRole('button', {
      name: /Scroll to bottom|回到底部/,
    });
    await expect(scrollToBottom).toBeVisible();
    await expect.soft(scrollToBottom).toHaveCSS('border-top-width', '1px');
    await expect(scrollToBottom).toHaveCSS(
      'background-color',
      'color(srgb 1 1 1 / 0.96)',
    );
    await scrollToBottom.click();
    // 【補足】ブレークポイント付近（1444, 1116, 609/607, 599/575 など）を含む幅の一覧。
    // CSS の切り替わり境界の前後でレイアウトが崩れないことを確かめる。
    for (const width of [
      1600, 1500, 1444, 1400, 1300, 1116, 1000, 802, 700, 609, 607, 599, 575,
      390,
    ]) {
      await page.setViewportSize({ width, height: 900 });
      await expectSameEdges(message, composer);
      await expect
        .poll(async () => {
          const scrollBox = await messageList.boundingBox();
          const viewportBox = await viewport.boundingBox();
          if (!scrollBox || !viewportBox) return Infinity;
          return Math.abs(
            scrollBox.x + scrollBox.width - viewportBox.x - viewportBox.width,
          );
        })
        .toBeLessThanOrEqual(1);
      await expect
        .poll(async () => {
          const viewportBox = await viewport.boundingBox();
          const messageBox = await message.boundingBox();
          const availableWidth = await messageList.evaluate((element) => {
            const style = getComputedStyle(element);
            return (
              element.clientWidth -
              parseFloat(style.paddingLeft) -
              parseFloat(style.paddingRight)
            );
          });
          if (!viewportBox || !messageBox) return Infinity;
          return Math.abs(
            messageBox.width -
              Math.min(
                availableWidth,
                1000,
                Math.max(
                  440,
                  Math.min(viewportBox.width * 0.85, viewportBox.width - 128),
                ),
              ),
          );
        })
        .toBeLessThanOrEqual(1);
      // 【補足】左右の余白（gutter）の小さい方を求め、レールを出せる条件（余白 56px 以上かつ
      // 内容幅 440px 以上）と照らし合わせて、表示/非表示の期待値を切り替える。
      // 表示される場合は、レールの右端がメッセージの左端を越えない（重ならない）ことも確認する。
      const viewportBox = await viewport.boundingBox();
      const messageBox = await message.boundingBox();
      const gutter = Math.min(
        messageBox!.x - viewportBox!.x,
        viewportBox!.x + viewportBox!.width - messageBox!.x - messageBox!.width,
      );
      if (gutter >= 56 && messageBox!.width >= 440) {
        await expect(
          rail,
          `rail at ${width}px with ${gutter}px gutters and ${messageBox!.width}px content`,
        ).toBeVisible();
        await expectTimelineVerticallyCentered(rail, viewport);
        const railBox = await rail.boundingBox();
        expect(railBox!.x + railBox!.width).toBeLessThanOrEqual(
          messageBox!.x + 1,
        );
      } else {
        await expect(
          rail,
          `rail at ${width}px with ${gutter}px gutters`,
        ).toBeHidden();
      }
    }
    for (const height of [900, 640, 480]) {
      await page.setViewportSize({ width: 1600, height });
      await expectTimelineVerticallyCentered(rail, viewport);
    }
    // 【補足】サイドバー幅を 276px に固定し、具体的な画面サイズでの期待値（履歴ビューポート幅
    // 840/708/589px、メッセージ幅 712/580/461px）を確認するブロック。あわせてレールの目盛りを
    // ホバーしたとき、目盛りとメッセージの間に 16px 以上の間隔があり、プレビューのツールチップが
    // 目盛りの右 8px に出ることを確認する。`{ ... }` は変数名の衝突を避けるためのブロックスコープ。
    {
      await page.setViewportSize({ width: 1116, height: 743 });
      await sidebar.evaluate((element) => {
        element.style.setProperty('--web-shell-sidebar-width', '276px');
      });
      const viewport = page.locator('[data-history-viewport]');
      await expect
        .poll(async () => (await viewport.boundingBox())?.width ?? 0)
        .toBe(840);
      await expect(rail).toBeVisible();
      await expectSameEdges(message, composer);
      await expect
        .poll(async () => (await message.boundingBox())?.width ?? 0)
        .toBeCloseTo(712, 0);
      const button = rail.locator('button').first();
      const tick = button.locator(':scope > span').first();
      await button.hover();
      await expect
        .poll(async () => {
          const tickBox = await tick.boundingBox();
          const messageBox = await message.boundingBox();
          return tickBox && messageBox
            ? messageBox.x - tickBox.x - tickBox.width
            : -Infinity;
        })
        .toBeGreaterThanOrEqual(16);
      const preview = page.locator(
        navigation
          ? '[data-slot="tooltip-content"]'
          : '#session-timeline-detail-tooltip',
      );
      await expect(preview).toBeVisible();
      await expect
        .poll(async () => {
          const previewBox = await preview.boundingBox();
          const tickBox = await tick.boundingBox();
          return previewBox && tickBox
            ? Math.abs(previewBox.x - tickBox.x - tickBox.width - 8)
            : -Infinity;
        })
        .toBeLessThanOrEqual(1);
      await page.mouse.move(500, 10);
      await page.setViewportSize({ width: 984, height: 743 });
      await expect
        .poll(async () => (await viewport.boundingBox())?.width ?? 0)
        .toBe(708);
      await expect(rail).toBeVisible();
      await expectSameEdges(message, composer);
      await expect
        .poll(async () => (await message.boundingBox())?.width ?? 0)
        .toBeCloseTo(580, 0);
      await page.setViewportSize({ width: 865, height: 743 });
      await expect
        .poll(async () => (await viewport.boundingBox())?.width ?? 0)
        .toBe(589);
      await expect(rail).toBeVisible();
      await expectSameEdges(message, composer);
      await expect
        .poll(async () => (await message.boundingBox())?.width ?? 0)
        .toBeCloseTo(461, 0);
    }
    // 【補足】CSS 変数（--chat-content-width など）でコンテンツ幅を 800/1200/1000px に差し替え、
    // 「コンテンツ幅 + 両側余白 112px（56px×2）+ サイドバー幅」を境界として、
    // 1px 足りない（offset -1）ならレール非表示、ちょうど/1px 超えなら表示になることを検証する。
    // 最後に --chat-content-width を 100%（幅いっぱい）にすると余白が無くなりレールが消え、
    // 固定幅に戻すと再び表示されることも確認する。
    {
      await page.setViewportSize({ width: 1600, height: 900 });
      const shell = page.locator('[data-web-shell-root]');
      await expect(sidebar).toBeVisible();
      const sidebarWidth = (await sidebar.boundingBox())!.width;
      for (const minWidth of [800, 1200, 1000]) {
        await shell.evaluate((element, width) => {
          element.style.setProperty(
            '--chat-regular-content-width',
            `${width}px`,
          );
          element.style.setProperty('--chat-content-width', `${width}px`);
          element.style.setProperty(
            '--chat-responsive-content-width',
            `${width}px`,
          );
          element.style.setProperty('--chat-shell-width', `${width + 40}px`);
        }, minWidth);
        for (const offset of [-1, 0, 1]) {
          await page.setViewportSize({
            width: minWidth + 112 + sidebarWidth + offset,
            height: 900,
          });
          if (offset < 0) await expect(rail).toBeHidden();
          else {
            await expect(rail).toBeVisible();
            const button = rail.locator('button').first();
            const tick = button.locator(':scope > span').first();
            await button.hover();
            await expect
              .poll(async () => (await tick.boundingBox())?.width ?? 0)
              .toBeGreaterThan(27);
            await expect
              .poll(async () => {
                const tickBox = await tick.boundingBox();
                const messageBox = await message.boundingBox();
                return tickBox && messageBox
                  ? messageBox.x - tickBox.x - tickBox.width
                  : -Infinity;
              })
              .toBeGreaterThanOrEqual(16);
            await page.mouse.move(500, 10);
          }
        }
      }
      await page.setViewportSize({ width: 1112 + sidebarWidth, height: 900 });
      await shell.evaluate((element) => {
        element.style.setProperty('--chat-content-width', '100%');
      });
      await expect(rail).toBeHidden();
      await shell.evaluate((element) => {
        element.style.setProperty('--chat-content-width', '1000px');
        element.style.setProperty('--chat-shell-width', '1040px');
      });
      await expect(rail).toBeVisible();
    }
    // 【補足】広い画面でのツールチップの詳細検証:
    // - ホバーで目盛りが伸びても（幅 27px 超）、レールのスクロール領域からはみ出さない。
    // - ツールチップが目盛りの右 8px に表示され、ラベル（と機能ありなら detail）を含む。
    // - 角丸・余白などの見た目、矢印が非表示であること。
    // - ツールチップを pointer-events: none にした上で、メッセージ左端付近の点にある要素が
    //   レールではないこと（＝レールがメッセージ本文の上に被ってクリックを奪っていない）。
    // - マウスを離すとツールチップが消えること。
    for (const width of [1600, 1500]) {
      await page.setViewportSize({ width, height: 900 });
      const button = rail.locator('button').first();
      const tick = button.locator(':scope > span').first();
      await button.hover();
      await expect
        .poll(async () => (await tick.boundingBox())?.width ?? 0)
        .toBeGreaterThan(27);
      const tickBox = await tick.boundingBox();
      const railScrollBox = await rail.locator(':scope > div').boundingBox();
      expect(tickBox!.x + tickBox!.width).toBeLessThanOrEqual(
        railScrollBox!.x + railScrollBox!.width,
      );
      const preview = page.locator(
        navigation
          ? '[data-slot="tooltip-content"]'
          : '#session-timeline-detail-tooltip',
      );
      await expect(preview).toBeVisible();
      await expect
        .poll(async () => {
          const previewBox = await preview.boundingBox();
          return previewBox
            ? Math.abs(previewBox.x - tickBox!.x - tickBox!.width - 8)
            : -Infinity;
        })
        .toBeLessThanOrEqual(1);
      await expect(preview).toContainText('What is the weather?');
      if (navigation)
        await expect(preview).toContainText(
          'The weather report includes the weekly forecast.',
        );
      await expect(preview).toHaveCSS('border-radius', '14px');
      await expect(preview).toHaveCSS('padding', '12px 14px');
      await expect(preview.locator('[data-slot="tooltip-arrow"]')).toBeHidden();
      await preview.evaluate((element) => {
        element.style.pointerEvents = 'none';
      });
      const buttonBox = await button.boundingBox();
      expect(
        await message.evaluate(
          (element, y) =>
            Boolean(
              document
                .elementFromPoint(element.getBoundingClientRect().x + 5, y)
                ?.closest(
                  '[data-global-turn-navigation], [data-testid="session-timeline"]',
                ),
            ),
          buttonBox!.y + buttonBox!.height / 2,
        ),
      ).toBe(false);
      await page.mouse.move(500, 10);
      await expect(preview).toHaveCount(0);
    }
    await test.step('docked environment panel preserves composer alignment', async () => {
      // 1440 is the most common laptop width; the dock budget excludes the
      // rail's 56px so the panel still docks here.
      // 1440 は最も一般的なノート PC の幅。ドッキング可否の幅計算ではレールの 56px を除外しているので、
      // この幅でもパネルは（浮動表示ではなく）ドッキング表示される。
      // 【補足】data-floating="false" がドッキング表示の印。パネルの開閉前後でメッセージと
      // コンポーザーの端が揃ったままであることを確認する。
      await page.setViewportSize({ width: 1440, height: 900 });
      const toggle = page.locator('[data-web-shell-environment-toggle]');
      const panel = page.getByTestId('environment-panel');
      await toggle.click();
      await expect(panel).toBeVisible();
      await expect(panel).toHaveAttribute('data-floating', 'false');
      await expectSameEdges(message, composer);
      await toggle.click();
      await expect(panel).toBeHidden();
      await expectSameEdges(message, composer);
    });
  });
}

// 【補足】承認待ちパネルがコンポーザー上に出ている状態でも、タイムラインレールがチャット領域の
// 縦中央に保たれることを 3 種類の承認で検証する:
// - 'tool': 通常のツール実行許可リクエスト（permissionRequestEvent）
// - 'ask-user': ask_user_question ツールによるユーザーへの質問パネル
// - 'hooks': ワークスペースの hooks（SessionStart フックなど）の実行承認待ち。
//   これは SSE イベントではなく GET /hooks の応答（pendingApproval: true）で表現する。
// パネルが表示されると縦方向の利用可能領域が変わるため、中央揃えの計算が崩れないかを見る。
for (const approvalKind of ['tool', 'ask-user', 'hooks']) {
  test(`global timeline stays centered with a ${approvalKind} request @smoke`, async ({
    page,
    baseURL,
  }, testInfo) => {
    await page.setViewportSize({ width: 1600, height: 900 });
    const turnCount = 6;
    const scenario = createWebShellDaemonScenario({
      events: [
        ...Array.from({ length: turnCount }, (_, index) => [
          userTextEvent('What is the weather?', { id: index * 3 + 1 }),
          assistantTextEvent(
            index < turnCount - 1 ? 'Earlier forecast.' : 'Final forecast.',
            { id: index * 3 + 2 },
          ),
          turnCompleteEvent(`prompt-alignment-${index}`, { id: index * 3 + 3 }),
        ]).flat(),
        ...(approvalKind === 'hooks'
          ? []
          : [
              permissionRequestEvent('timeline-permission', {
                id: turnCount * 3 + 1,
                toolCall:
                  approvalKind === 'ask-user'
                    ? {
                        toolCallId: 'timeline-permission',
                        title: 'Ask user 1 question',
                        kind: 'think',
                        _meta: { toolName: 'ask_user_question' },
                        rawInput: {
                          questions: [
                            {
                              header: 'Continue',
                              question: 'Should I continue?',
                              options: [{ label: 'Yes' }, { label: 'No' }],
                            },
                          ],
                        },
                      }
                    : undefined,
              }),
            ]),
      ],
    });
    scenario.capabilities.features.push('session_turn_navigation');
    const daemon = await installMockDaemon(page, scenario, {
      baseURL: String(testInfo.project.use.baseURL),
    });
    if (approvalKind === 'hooks') {
      await page.route('**/hooks', async (route) => {
        await route.fulfill({
          json: {
            v: 1,
            workspaceCwd: scenario.workspaceCwd,
            initialized: true,
            pendingApproval: true,
            pendingApprovalHash: 'timeline-hooks',
            pendingApprovalHooks: ['SessionStart node marker.mjs'],
            hooks: [],
          },
        });
      });
    }
    await page.route(`${baseURL}/**`, async (route) => {
      const url = new URL(route.request().url());
      if (!url.pathname.endsWith('/turn-index')) return route.fallback();
      await route.fulfill({
        json: {
          v: 1,
          sessionId: scenario.sessionId,
          snapshot: 'mock-snapshot',
          totalTurns: turnCount,
          start: 0,
          turns: Array.from({ length: turnCount }, (_, ordinal) => ({
            ordinal,
            turnId: `record-${ordinal}`,
            kind: 'prompt',
            label: 'What is the weather?',
            detail: 'The weather report includes the weekly forecast.',
          })),
        },
      });
    });
    await page.goto(
      `/session/${encodeURIComponent(scenario.sessionId)}?theme=light`,
    );
    await expect(page.locator('[data-web-shell-root]')).toBeVisible();
    const connection = await daemon.sse.waitForConnection(scenario.sessionId);
    await daemon.sendEvent(
      replayCompleteEvent({
        sessionId: connection.sessionId,
        replayedCount: scenario.events.length,
      }),
    );
    await expect(page.getByText('Loading...')).toHaveCount(0);

    const rail = page.locator('[data-global-turn-navigation]');
    const approval = page.locator(
      approvalKind === 'ask-user'
        ? '[data-web-shell-ask-panel]'
        : '[data-web-shell-permission-panel]',
    );
    const chatLayout = page.locator('[class*="chatViewWrap"]');
    await expect(rail).toBeVisible();
    await expect(approval).toBeVisible();
    await expectTimelineVerticallyCentered(rail, chatLayout);
  });
}
